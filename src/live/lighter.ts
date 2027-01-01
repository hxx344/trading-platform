// Lighter 主网（USDC）与 Lighter RH（USDG）实盘连接器（docs/native-spread.md）。
// 使用 Layer 0 的 WASM 签名器（src/core/lighter-signer.ts）签发 IOC 滑点保护市价单（orderType: 1, timeInForce: 0, orderExpiry: 0）；
// place() 与 query() 统一使用确定性 remoteId `coi:<clientOrderIndex>`，避免 sendTx 只返回 tx_hash 导致的 report_identity 冲突。
// 发送前失败记 not-sent；交易所明确拒单记 rejected；超时、5xx、429 或不可解析应答记 uncertain 并重置 nonce，不重发（L039）。
// 查单经 `/api/v1/accountOrders` 按 `client_order_indexes` 精确查单并核验身份，有成交时对 `/api/v1/trades` 按倒序时间窗交叉校验成交量与均价（L093、L212）。
import { createHash } from 'node:crypto';
import {
  VenueError,
  type AccountBalanceSnapshot,
  type CallOptions,
  type ConnectorCapabilities,
  type NativePositionRow,
  type NativePositionsOptions,
  type NativePositionsSnapshot,
  type OrderLookupOptions,
  type OrderReport,
  type OrderRequest,
  type OrderStatus,
  type PlaceOptions,
  type SendOptions,
  type VenueConnector,
} from '../connector.ts';
import type { AccountBinding, AccountSnapshot, Instrument, OpenOrder, Position, PositionSide, Quote } from '../contracts.ts';
import { parseQuote } from '../contracts.ts';
import { add, cmp, fromUnits, isZero, sub, units } from '../decimal.ts';
import {
  createLighterSigner,
  lighterSignerProblem,
  type LighterSigner,
  type LighterSignerConfig,
} from '../core/lighter-signer.ts';
import { exchange, isRecord, type FetchLike } from './http.ts';
import {
  LighterAccountDenied,
  verifyLighterAccount,
  type LighterKey,
  type LighterSignerFactory,
} from './lighter-account.ts';
import {
  LIGHTER_VENUES,
  createLighterMarket,
  lighterContractOf,
  lighterDecimal,
  lighterInstrument,
  lighterMarketPrice,
  lighterSymbolOf,
  normalizeLighterMillis,
  toLighterBaseAmount,
  toLighterPrice,
  type LighterContract,
  type LighterMarket,
  type LighterVenue,
} from './lighter-market.ts';
import { isDedicatedCommodityBase, isNativeSymbol, verifiedEquityBase } from './native-symbols.ts';
import { PreflightError } from './permissions.ts';
import { ShapeError, createPageCursorGuard, describe, identifier, list, optionalCash, optionalPositiveCash, record } from './values.ts';

export interface LighterConnectorOptions {
  venue: LighterVenue;
  /** 当前可用的凭据；null 表示未配置或已移除。每次调用都重新取（L207）。 */
  credentials: () => LighterKey | null;
  market?: LighterMarket;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  signerFactory?: LighterSignerFactory;
  signerProblem?: () => string | null;
}

const REQUEST_VALIDITY_MS = 11 * 60_000;
const AUTH_TTL_SEC = 3_600;
const AUTH_RENEW_MS = 50 * 60_000;
const PAGE_LIMIT = 100;
const MAX_TRADE_PAGES = 10;
const TRADE_WINDOW_MARGIN_MS = 5 * 60_000;
const MAX_KNOWN_COI = 256;

const WORKING_STATUSES = new Set(['open', 'in-progress', 'pending']);
/** Lighter 64 位整数编号字段：经 http.ts reviver 原样保真为十进制数字文本，避免超过 2^53-1 舍入失真。 */
const LIGHTER_ID_KEYS = new Set([
  'order_id', 'order_index', 'bid_id', 'ask_id', 'bid_order_id', 'ask_order_id',
  'bid_client_id', 'ask_client_id', 'trade_id', 'client_order_index',
  'account_index', 'owner_account_index', 'bid_account_id', 'ask_account_id',
]);
/** 明确的 pre-execution 拒单码白名单（不含限流 23000、内部错误与未知码）；仅在不含 tx_hash 时判定 rejected（L039/L212）。 */
const LIGHTER_REJECTED_CODES = new Set([
  20001,
  21100, 21104, 21105, 21109, 21120,
  21500, 21501, 21502, 21503, 21504,
  21600, 21601, 21602,
  21700, 21701, 21702, 21703, 21704, 21705, 21706, 21707, 21708,
]);
const positionSideOf = (side: 'buy' | 'sell', reduceOnly: boolean): PositionSide => (side === 'buy') !== reduceOnly ? 'long' : 'short';
const absolute = (value: string): string => cmp(value, '0') < 0 ? sub('0', value) : value;
const scrub = (value: unknown): string => typeof value === 'string' && value.trim()
  ? value.replace(/[\x00-\x1f\x7f]/g, '').replace(/0x[0-9a-fA-F]{8,}/g, '0x…').replace(/[0-9a-fA-F]{24,}/g, '…').slice(0, 120)
  : '未说明原因';

/**
 * 将任意客户订单号确定性映射为 Lighter 48-bit 正整数 `client_order_index`：
 * 取 SHA-256 前 6 字节，最高位（第 48 位）置 1，稳定落入 `[2^47, 2^48 - 1]`。
 */
export function clientOrderIndexOf(clientOrderId: string): number {
  const digest = createHash('sha256').update(clientOrderId, 'utf8').digest();
  const raw = (BigInt(digest[0]!) << 40n)
    | (BigInt(digest[1]!) << 32n)
    | (BigInt(digest[2]!) << 24n)
    | (BigInt(digest[3]!) << 16n)
    | (BigInt(digest[4]!) << 8n)
    | BigInt(digest[5]!);
  return Number(0x800000000000n | (raw & 0x7fffffffffffn));
}

/** `place()` 与 `query()` 共用的确定性 `remoteId`，避免 `sendTx` 只返回 `tx_hash` 引发身份冲突。 */
export const lighterRemoteIdOf = (clientOrderIndex: number): string => `coi:${clientOrderIndex}`;

function sameKey(a: LighterKey, b: LighterKey): boolean {
  return a.venue === b.venue
    && a.accountIndex === b.accountIndex
    && a.apiKeyIndex === b.apiKeyIndex
    && a.credentialVersion === b.credentialVersion
    && a.privateKey === b.privateKey;
}

function leverageFromImf(value: unknown): string | null {
  const imf = optionalPositiveCash(value, '初始保证金率');
  if (imf === null) return null;
  const imfUnits = units(imf);
  if (imfUnits <= 0n) return null;
  // 100 / imf 保留两位小数（BigInt 精确换算，无浮点）。
  const scaled100 = (100n * 10n ** 18n * 100n) / imfUnits;
  if (scaled100 <= 0n) return null;
  return fromUnits(scaled100 * 10n ** 16n);
}

function orderIdString(value: unknown): string | null {
  if (typeof value === 'string' && /^[0-9A-Za-z_.:-]{1,64}$/.test(value.trim())) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function consistentOrderId(candidates: readonly unknown[], name: string): string | null {
  let matched: string | null = null;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const parsed = orderIdString(candidate);
    if (parsed === null) throw new ShapeError(`${name}无效`);
    if (matched !== null && matched !== parsed) throw new ShapeError(`${name}字段不一致`);
    matched = parsed;
  }
  return matched;
}

function hasNonEmptyCursor(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== 'string' || value.trim() !== '';
}

function exactInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^\d{1,16}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export function createLighterConnector(options: LighterConnectorOptions): VenueConnector {
  const venue = options.venue;
  const config = LIGHTER_VENUES[venue];
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) {
    throw new Error(`${config.name} 连接器单次请求超时须在 100–15000 毫秒之间`);
  }
  const market = options.market ?? createLighterMarket({ venue, fetchImpl, now, timeoutMs });
  const signerFactory = options.signerFactory ?? createLighterSigner;
  const signerProblem = options.signerProblem ?? lighterSignerProblem;

  // 按当前凭据实例缓存签名器、鉴权令牌与串行 nonce；凭据更换时立即销毁旧签名器并重置状态。
  let activeKey: LighterKey | null = null;
  let signerState: { key: LighterKey; promise: Promise<LighterSigner>; instance: LighterSigner | null } | null = null;
  let authCache: { key: LighterKey; token: string; at: number } | null = null;
  let nonceCache: { key: LighterKey; next: number } | null = null;
  let sendQueue: Promise<unknown> = Promise.resolve();
  const knownClientIds = new Map<number, string>();

  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const next = sendQueue.then(job, job);
    sendQueue = next.catch(() => undefined);
    return next;
  };

  function rememberClientOrderId(coi: number, clientOrderId: string): void {
    if (knownClientIds.has(coi)) knownClientIds.delete(coi);
    knownClientIds.set(coi, clientOrderId);
    if (knownClientIds.size > MAX_KNOWN_COI) {
      const oldest = knownClientIds.keys().next().value;
      if (oldest !== undefined) knownClientIds.delete(oldest);
    }
  }

  function resetSignerState(nextKey: LighterKey | null): void {
    if (signerState?.instance) {
      try { signerState.instance.close?.(); } catch { /* ignore */ }
    }
    signerState = null;
    authCache = null;
    nonceCache = null;
    activeKey = nextKey;
  }

  function credentialsOf(binding: AccountBinding, mutation: boolean): LighterKey {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== venue || binding.environment !== 'mainnet' || binding.accountMode !== 'one-way') {
      fail(`${config.name} 实盘连接器只接受 mainnet 的 ${config.name} 单向持仓账户`);
    }
    let key: LighterKey | null;
    try { key = options.credentials(); } catch { return fail(`${config.name} 凭据不可用`); }
    if (!key) return fail(`${config.name} 账户未配置或已移除`);
    if (key.venue !== venue || key.accountId !== binding.accountId || key.credentialVersion !== binding.credentialVersion) {
      fail(`${config.name} 账户已更换，与本次操作绑定的账户不一致`);
    }
    if (activeKey && !sameKey(activeKey, key)) resetSignerState(key);
    else if (!activeKey) activeKey = key;
    return key;
  }

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `${config.name} 应答无法使用：${error.message}`);
      throw error;
    }
  }

  async function getSigner(key: LighterKey): Promise<LighterSigner> {
    const problem = signerProblem();
    if (problem !== null) throw new Error(problem);
    if (signerState && sameKey(signerState.key, key)) {
      return signerState.promise;
    }
    resetSignerState(key);
    let entry!: { key: LighterKey; promise: Promise<LighterSigner>; instance: LighterSigner | null };
    const promise = signerFactory({
      chainId: config.chainId,
      privateKey: key.privateKey,
      apiKeyIndex: key.apiKeyIndex,
      accountIndex: key.accountIndex,
    }).then(instance => {
      if (signerState !== entry) {
        try { instance.close?.(); } catch { /* ignore */ }
        return instance;
      }
      entry.instance = instance;
      return instance;
    }, error => {
      if (signerState === entry) signerState = null;
      throw error;
    });
    entry = { key, instance: null, promise };
    signerState = entry;
    return promise;
  }

  async function getAuthToken(key: LighterKey, forceRefresh = false): Promise<string> {
    const currentNow = now();
    if (!forceRefresh && authCache && sameKey(authCache.key, key) && currentNow >= authCache.at && currentNow - authCache.at < AUTH_RENEW_MS) {
      return authCache.token;
    }
    const signer = await getSigner(key);
    const token = signer.createAuthToken(Math.floor(now() / 1000) + AUTH_TTL_SEC);
    if (typeof token !== 'string' || !token.trim() || /[\r\n\0]/.test(token)) {
      throw new ShapeError('签名器未能签发有效的鉴权令牌');
    }
    authCache = { key, token, at: now() };
    return token;
  }

  const assertReadKey = (binding: AccountBinding, key: LighterKey, signal: AbortSignal) => (): void => {
    const current = credentialsOf(binding, false);
    if (!sameKey(current, key) || signal.aborted) {
      throw new VenueError('read-failed', `${config.name} 读取期间账户已更换、移除或请求已取消`);
    }
  };

  async function authedGet(key: LighterKey, path: string, signal: AbortSignal, maxBytes = 2 * 1024 * 1024, beforeRead?: () => void): Promise<Record<string, unknown>> {
    beforeRead?.();
    const token = await getAuthToken(key);
    beforeRead?.();
    const reply = await exchange(fetchImpl, timeoutMs, {
      url: `${config.host}${path}`,
      method: 'GET',
      headers: { accept: 'application/json', authorization: token },
      maxBytes,
      idKeys: LIGHTER_ID_KEYS,
      allowUnparsed: true,
    }, { signal });
    if (reply.status === 401 || reply.status === 403) {
      authCache = null;
      throw new VenueError('read-failed', `${config.name} 接口鉴权失败（HTTP ${reply.status}）`);
    }
    const body = isRecord(reply.data) ? reply.data : null;
    if (reply.status !== 200 || body?.code !== 200) {
      throw new VenueError('read-failed', `${config.name} 读取失败（HTTP ${reply.status}）`);
    }
    return body;
  }

  async function fetchAccountRaw(key: LighterKey, signal: AbortSignal, beforeRead?: () => void): Promise<Record<string, unknown>> {
    beforeRead?.();
    const reply = await exchange(fetchImpl, timeoutMs, {
      url: `${config.host}/api/v1/account?by=index&value=${key.accountIndex}`,
      method: 'GET',
      headers: { accept: 'application/json' },
      maxBytes: 2 * 1024 * 1024,
      idKeys: LIGHTER_ID_KEYS,
    }, { signal });
    const body = isRecord(reply.data) ? reply.data : null;
    if (reply.status !== 200 || body?.code !== 200 || !Array.isArray(body.accounts) || body.accounts.length !== 1) {
      throw new VenueError('read-failed', `${config.name} 账户读取失败（HTTP ${reply.status}）`);
    }
    const acct = record(body.accounts[0], '账户');
    if (exactInt(acct.account_index) !== key.accountIndex) throw new ShapeError('账户应答与请求的账户不一致');
    return acct;
  }

  async function fetchNextNonce(key: LighterKey, signal: AbortSignal): Promise<number> {
    if (nonceCache && sameKey(nonceCache.key, key)) return nonceCache.next;
    const body = await authedGet(
      key,
      `/api/v1/nextNonce?account_index=${key.accountIndex}&api_key_index=${key.apiKeyIndex}`,
      signal,
      64 * 1024,
    );
    const value = body.nonce;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new ShapeError('读不到有效的下一个 nonce');
    }
    nonceCache = { key, next: value };
    return value;
  }

  /** 分页读取该市场下的逐笔成交，按 `bid_id`/`ask_id`（兼容 `*_str`/`*_order_id`）并核验 `*_client_id` 汇总成交量与精确加权均价（L093）；按倒序时间窗有界早停。 */
  async function fillsForOrder(
    key: LighterKey,
    marketId: number,
    orderId: string,
    clientOrderIndex: number,
    side: 'buy' | 'sell',
    orderAnchorMs: number | null,
    signal: AbortSignal,
    beforeRead?: () => void,
  ): Promise<{ filledQuantity: string; averagePrice: string | null }> {
    let cursor = '';
    const checkCursor = createPageCursorGuard('成交分页游标循环，无法确认读全', '成交分页游标循环或空页仍有下一页，无法确认读全');
    const seenTrades = new Set<string>();
    let totalSizeUnits = 0n;
    let totalNotionalUnits = 0n;
    const stopBeforeMs = orderAnchorMs !== null ? orderAnchorMs - TRADE_WINDOW_MARGIN_MS : null;
    let prevTradeMs: number | null = null;
    let descending = true;
    let sawStrictDescent = false;

    for (let page = 0; page < MAX_TRADE_PAGES; page++) {
      const qs = `account_index=${key.accountIndex}&market_id=${marketId}&sort_by=timestamp&sort_dir=desc&limit=${PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const body = await authedGet(key, `/api/v1/trades?${qs}`, signal, 2 * 1024 * 1024, beforeRead);
      const trades = list(body.trades, '成交列表', 1_000);
      for (const item of trades) {
        const row = record(item, '成交记录');
        const tradeMs = normalizeLighterMillis(row.timestamp);
        if (tradeMs !== null) {
          if (prevTradeMs !== null) {
            if (tradeMs > prevTradeMs) descending = false;
            else if (tradeMs < prevTradeMs) sawStrictDescent = true;
          }
          prevTradeMs = tradeMs;
        } else {
          descending = false;
        }
        const tradeMarket = row.market_id === undefined ? marketId : exactInt(row.market_id);
        if (tradeMarket !== marketId) continue;
        const matchOrderId = consistentOrderId(
          side === 'buy' ? [row.bid_id_str, row.bid_id, row.bid_order_id] : [row.ask_id_str, row.ask_id, row.ask_order_id],
          '成交委托编号',
        );
        if (matchOrderId !== orderId) continue;
        const ownerAccount = side === 'buy' ? row.bid_account_id : row.ask_account_id;
        if (ownerAccount !== undefined && ownerAccount !== null && exactInt(ownerAccount) !== key.accountIndex) continue;
        const rawClientId = side === 'buy' ? row.bid_client_id : row.ask_client_id;
        if (rawClientId !== undefined && rawClientId !== null && rawClientId !== '') {
          const tradeCoi = exactInt(rawClientId);
          if (tradeCoi === null || tradeCoi !== clientOrderIndex) {
            throw new ShapeError('成交记录的客户订单序号与委托不一致');
          }
        }

        const tid = consistentOrderId([row.trade_id_str, row.trade_id], '成交编号');
        if (!tid) throw new ShapeError('成交记录缺少成交编号');
        if (seenTrades.has(tid)) continue;
        seenTrades.add(tid);

        const sizeStr = lighterDecimal(row.size, '成交数量', 'nonnegative');
        const sizeUnits = units(sizeStr);
        if (sizeUnits === 0n) continue;
        const priceStr = lighterDecimal(row.price, '成交价格', 'positive');
        totalSizeUnits += sizeUnits;
        totalNotionalUnits += sizeUnits * units(priceStr);
      }
      if (body.next_cursor !== undefined && body.next_cursor !== null && typeof body.next_cursor !== 'string') {
        throw new ShapeError('成交分页游标格式无效');
      }
      const nextCursor = typeof body.next_cursor === 'string' ? body.next_cursor.trim() : '';
      if (!nextCursor || (descending && sawStrictDescent && stopBeforeMs !== null && prevTradeMs !== null && prevTradeMs < stopBeforeMs)) {
        return {
          filledQuantity: fromUnits(totalSizeUnits),
          averagePrice: totalSizeUnits === 0n ? null : fromUnits(totalNotionalUnits / totalSizeUnits),
        };
      }
      checkCursor(nextCursor, trades.length);
      cursor = nextCursor;
    }
    throw new ShapeError('成交记录达到分页上限，无法确认读全');
  }

  /** 经 `/api/v1/accountOrders` 按 `client_order_indexes` 精确查单，全量扫描校验唯一性与无分页截断。 */
  async function findRawOrder(
    key: LighterKey,
    clientOrderIndex: number,
    signal: AbortSignal,
    beforeRead?: () => void,
  ): Promise<Record<string, unknown> | null> {
    const body = await authedGet(
      key,
      `/api/v1/accountOrders?account_index=${key.accountIndex}&client_order_indexes=${clientOrderIndex}`,
      signal,
      1024 * 1024,
      beforeRead,
    );
    if (hasNonEmptyCursor(body.next_cursor)) {
      throw new ShapeError('委托查询被分页截断，无法确认唯一性');
    }
    const orders = list(body.orders, '委托列表', 200);
    let matched: Record<string, unknown> | null = null;
    for (const item of orders) {
      const row = record(item, '委托');
      if (exactInt(row.client_order_index) !== clientOrderIndex) throw new ShapeError('精确查单返回的客户订单序号缺失或与原号不符');
      if (matched !== null) throw new ShapeError('同一 client_order_index 返回多笔委托');
      matched = row;
    }
    return matched;
  }

  function requireContractSymbol(symbol: string): NonNullable<ReturnType<typeof lighterSymbolOf>> {
    const resolved = lighterSymbolOf(venue, symbol);
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 ${config.name} 没有已核对的 1:1 永续合约`);
    return resolved;
  }

  const capabilities: ConnectorCapabilities = {
    transport: 'live',
    clientOrderId: true,
    queryByClientOrderId: true,
    cancelByClientOrderId: false,
    maxClientOrderIdLength: 48,
    requestValidityMs: REQUEST_VALIDITY_MS,
    cancelable: false,
  };

  const connector: VenueConnector = {
    venue,
    capabilities,
    available: () => {
      try { return options.credentials() !== null && signerProblem() === null; } catch { return false; }
    },
    matchesBinding: (binding: AccountBinding) => {
      try {
        const key = options.credentials();
        return key !== null
          && key.venue === venue
          && key.accountId === binding.accountId
          && key.credentialVersion === binding.credentialVersion;
      } catch {
        return false;
      }
    },

    preflight: async (binding: AccountBinding, { signal }: CallOptions) => {
      const key = credentialsOf(binding, false);
      try {
        await verifyLighterAccount({
          venue,
          key,
          signal,
          fetchImpl,
          now,
          timeoutMs,
          signerFactory,
          signerProblem,
        });
      } catch (error) {
        if (error instanceof LighterAccountDenied) throw new PreflightError(error.message);
        throw new VenueError('read-failed', describe(error));
      }
    },

    instrument: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Instrument> => {
      requireContractSymbol(symbol);
      return lighterInstrument(await market.contract(symbol, signal));
    }),

    quote: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Quote> => {
      requireContractSymbol(symbol);
      const book = await market.book(symbol, signal);
      return parseQuote({
        venue,
        symbol,
        bid: book.bids[0]!.price,
        ask: book.asks[0]!.price,
        sourceTime: book.rawSourceTime,
        receivedAt: book.receivedAt,
        connectionGeneration: 0,
        sequence: null,
        complete: true,
      }, venue, symbol);
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      const startedAt = now();
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      if (symbols.length === 0) throw new VenueError('read-failed', '账户快照的合约无效');
      const specs = await Promise.all(symbols.map(symbol => market.contract(symbol, signal)));
      const byMarketId = new Map<number, LighterContract>();
      const byVenueSymbol = new Map<string, string>();
      const positionModes: Record<string, 'one-way'> = {};
      for (const spec of specs) {
        byMarketId.set(spec.marketId, spec);
        byVenueSymbol.set(spec.venueSymbol, spec.symbol);
        positionModes[spec.symbol] = 'one-way';
      }

      // 先委托后持仓：两次读取之间成交的委托仍会体现在后读的持仓中。
      const openOrders: OpenOrder[] = [];
      for (const spec of byMarketId.values()) {
        const activeBody = await authedGet(
          key,
          `/api/v1/accountActiveOrders?account_index=${key.accountIndex}&market_id=${spec.marketId}`,
          signal,
          1024 * 1024,
          beforeRead,
        );
        if (hasNonEmptyCursor(activeBody.next_cursor)) {
          throw new ShapeError('活动委托列表被分页截断，无法确认读全');
        }
        const rows = list(activeBody.orders, '活动委托列表', 2_000);
        const seenMarketOrders = new Set<string>();
        for (const item of rows) {
          const row = record(item, '活动委托');
          if (row.market_index !== undefined && exactInt(row.market_index) !== spec.marketId) {
            throw new ShapeError('活动委托市场与请求不一致');
          }
          const coi = exactInt(row.client_order_index);
          const fallbackId = consistentOrderId([row.order_id, row.order_index], '交易所订单号');
          const remoteId = coi !== null && coi > 0
            ? lighterRemoteIdOf(coi)
            : fallbackId ?? identifier(row.order_id ?? row.order_index, '交易所订单号');
          if (seenMarketOrders.has(remoteId)) throw new ShapeError('同一市场出现重复活动委托');
          seenMarketOrders.add(remoteId);
          const clientOrderId = coi !== null ? (knownClientIds.get(coi) ?? null) : null;
          openOrders.push({ symbol: spec.symbol, clientOrderId, remoteId });
        }
      }

      const acct = await fetchAccountRaw(key, signal, beforeRead);
      beforeRead();
      const rawPositions = list(acct.positions, '持仓列表', 2_000);
      const positions: Position[] = [];
      const seenPositions = new Set<string>();
      for (const item of rawPositions) {
        const row = record(item, '持仓');
        if (typeof row.symbol !== 'string') throw new ShapeError('持仓缺少合约名');
        const symbol = byVenueSymbol.get(row.symbol.trim());
        if (symbol === undefined) continue;
        const size = lighterDecimal(row.position, '持仓数量', 'any');
        if (isZero(size)) continue;
        if (row.sign !== 1 && row.sign !== -1) throw new ShapeError('持仓方向无效');
        if (seenPositions.has(symbol)) throw new ShapeError('同一合约的持仓重复');
        seenPositions.add(symbol);
        positions.push({ symbol, side: row.sign === 1 ? 'long' : 'short', quantity: absolute(size) });
      }
      return { venue, accountId: key.accountId, positionModes, positions, openOrders, receivedAt: startedAt };
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode, expectedAssetClass }: PlaceOptions): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `${config.name} 委托未发送：${message}`); };
      if (!request.clientOrderId || request.clientOrderId.length > capabilities.maxClientOrderIdLength) {
        refuse('客户订单号格式无效');
      }
      if (!lighterSymbolOf(venue, request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      try {
        lighterDecimal(request.quantity, '数量', 'positive');
        if (request.limitPrice !== null) lighterDecimal(request.limitPrice, '限价', 'positive');
      } catch {
        refuse('数量或价格无效');
      }
      if (
        request.type === 'market'
          ? request.limitPrice !== null || (request.timeInForce !== undefined && request.timeInForce !== 'ioc')
          : request.limitPrice === null || request.timeInForce !== 'ioc'
      ) {
        refuse('只支持 IOC：限价单须带价格并标明 IOC，市价单不带价格');
      }
      if (positionMode !== undefined && positionMode !== 'one-way') refuse('持仓模式与已确认的委托不一致');
      if (positionSideOf(request.side, request.reduceOnly) !== request.positionSide) {
        refuse('仓位方向与买卖方向、只减仓标记不一致');
      }

      const key = credentialsOf(binding, true);
      const problem = signerProblem();
      if (problem !== null) refuse(problem);

      let spec: LighterContract;
      let baseAmount: number;
      let priceInt: number;
      try {
        spec = await market.contract(request.symbol, signal);
        if (expectedAssetClass !== undefined && spec.assetClass !== expectedAssetClass) {
          throw new ShapeError('合约类别与预览时不一致');
        }
        baseAmount = toLighterBaseAmount(request.quantity, spec.sizeDecimals);
        let limitPriceStr: string;
        if (request.type === 'limit') {
          limitPriceStr = request.limitPrice!;
        } else {
          const book = await market.book(request.symbol, signal);
          const touch = request.side === 'buy' ? book.asks[0]!.price : book.bids[0]!.price;
          limitPriceStr = lighterMarketPrice(request.side, touch, spec.tickSize);
        }
        priceInt = toLighterPrice(limitPriceStr, spec.priceDecimals, request.side);
      } catch (error) {
        return refuse(describe(error));
      }

      const clientOrderIndex = clientOrderIndexOf(request.clientOrderId);
      const remoteId = lighterRemoteIdOf(clientOrderIndex);
      rememberClientOrderId(clientOrderIndex, request.clientOrderId);

      return serial(async (): Promise<OrderReport> => {
        if (signal.aborted) refuse('请求已取消');
        const currentKey = credentialsOf(binding, true);
        if (!sameKey(currentKey, key)) refuse('账户凭据已更换');

        let usedNonce: number;
        let formBody: string;
        try {
          usedNonce = await fetchNextNonce(key, signal);
          const signer = await getSigner(key);
          const signed = signer.signCreateOrder({
            marketIndex: spec.marketId,
            clientOrderIndex,
            baseAmount,
            price: priceInt,
            isAsk: request.side === 'sell',
            orderType: 1,
            timeInForce: 0,
            reduceOnly: request.reduceOnly,
            triggerPrice: 0,
            orderExpiry: 0,
            nonce: usedNonce,
          });
          formBody = new URLSearchParams({
            tx_type: String(signed.txType),
            tx_info: signed.txInfo,
            price_protection: 'true',
          }).toString();
        } catch (error) {
          nonceCache = null;
          return refuse(describe(error));
        }

        let reply: { status: number; data: unknown };
        try {
          reply = await exchange(fetchImpl, timeoutMs, {
            url: `${config.host}/api/v1/sendTx`,
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: formBody,
            maxBytes: 256 * 1024,
            idKeys: LIGHTER_ID_KEYS,
            allowUnparsed: true,
          }, {
            signal,
            beforeSend: () => {
              // 发送前最后一刻再核对凭据身份（L207）。
              const latest = credentialsOf(binding, true);
              if (!sameKey(latest, key)) throw new Error(`${config.name} 凭据已更换`);
              beforeSend();
            },
          });
        } catch (error) {
          nonceCache = null;
          throw error;
        }

        const body = isRecord(reply.data) ? reply.data : null;
        if (reply.status === 200 && body?.code === 200) {
          nonceCache = { key, next: usedNonce + 1 };
          return {
            clientOrderId: request.clientOrderId,
            remoteId,
            symbol: request.symbol,
            side: request.side,
            quantity: request.quantity,
            filledQuantity: '0',
            averagePrice: null,
            status: 'acknowledged',
            terminal: false,
            updatedAt: now(),
          };
        }

        nonceCache = null;
        const hasTxHash = body !== null && body.tx_hash !== undefined && body.tx_hash !== null && body.tx_hash !== '';
        if (
          reply.status < 500
          && reply.status !== 408
          && reply.status !== 429
          && reply.status !== 499
          && body !== null
          && !hasTxHash
          && typeof body.code === 'number'
          && Number.isSafeInteger(body.code)
          && LIGHTER_REJECTED_CODES.has(body.code)
        ) {
          throw new VenueError('rejected', `${config.name} 拒绝委托（${body.code}）：${scrub(body.message)}`);
        }
        throw new VenueError('uncertain', `${config.name} 委托应答无法确认（HTTP ${reply.status}）`);
      });
    },

    query: (binding: AccountBinding, request: OrderRequest, { signal, remoteId }: OrderLookupOptions) => reading(async (): Promise<OrderReport | null> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      requireContractSymbol(request.symbol);
      const spec = await market.contract(request.symbol, signal);
      const clientOrderIndex = clientOrderIndexOf(request.clientOrderId);
      const expectedRemoteId = lighterRemoteIdOf(clientOrderIndex);
      if (remoteId != null && remoteId !== expectedRemoteId) {
        throw new VenueError('read-failed', '回报与原交易所委托编号不一致');
      }
      rememberClientOrderId(clientOrderIndex, request.clientOrderId);

      const row = await findRawOrder(key, clientOrderIndex, signal, beforeRead);
      if (!row) {
        beforeRead();
        return null;
      }

      if (exactInt(row.market_index) !== spec.marketId) throw new ShapeError('委托市场与请求不一致');
      if (row.owner_account_index !== undefined && exactInt(row.owner_account_index) !== key.accountIndex) {
        throw new ShapeError('委托所属账户与当前账户不一致');
      }
      if (typeof row.is_ask !== 'boolean' || row.is_ask !== (request.side === 'sell')) {
        throw new ShapeError('委托方向与请求不一致');
      }
      if (row.reduce_only !== undefined && (typeof row.reduce_only !== 'boolean' || row.reduce_only !== request.reduceOnly)) {
        throw new ShapeError('委托只减仓标记与请求不一致');
      }
      if (row.type !== undefined) {
        const typeStr = typeof row.type === 'string' ? row.type.trim().toLowerCase() : null;
        if (typeStr !== 'market' && row.type !== 1) throw new ShapeError('委托类型与请求不一致');
      }
      if (row.time_in_force !== undefined) {
        const tifStr = typeof row.time_in_force === 'string' ? row.time_in_force.trim().toLowerCase() : null;
        if (tifStr !== 'immediate-or-cancel' && tifStr !== 'ioc' && row.time_in_force !== 0) {
          throw new ShapeError('委托有效方式不是 IOC');
        }
      }
      if (request.type === 'limit' && request.limitPrice !== null && row.price !== undefined) {
        const expectedPriceInt = toLighterPrice(request.limitPrice, spec.priceDecimals, request.side);
        const expectedPrice = fromUnits(BigInt(expectedPriceInt) * (10n ** BigInt(18 - spec.priceDecimals)));
        if (cmp(lighterDecimal(row.price, '委托价格', 'positive'), expectedPrice) !== 0) {
          throw new ShapeError('委托限价与请求不一致');
        }
      }
      const quantity = lighterDecimal(row.initial_base_amount, '委托数量', 'positive');
      if (cmp(quantity, request.quantity) !== 0) throw new ShapeError('委托数量与请求不一致');
      const filledQuantity = lighterDecimal(row.filled_base_amount, '已成交数量', 'nonnegative');
      if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('成交数量超过委托数量');
      if (row.remaining_base_amount !== undefined && row.remaining_base_amount !== null && row.remaining_base_amount !== '') {
        const remaining = lighterDecimal(row.remaining_base_amount, '剩余数量', 'nonnegative');
        if (cmp(add(filledQuantity, remaining), quantity) !== 0) throw new ShapeError('已成交与剩余数量之和与委托数量不一致');
      }

      const rawStatus = typeof row.status === 'string' ? row.status : '';
      let status: OrderStatus;
      let terminal: boolean;
      if (rawStatus === 'filled') {
        if (cmp(filledQuantity, quantity) !== 0) throw new ShapeError('已全部成交状态与成交数量不一致');
        status = 'filled';
        terminal = true;
      } else if (rawStatus === 'canceled' || rawStatus.startsWith('canceled-')) {
        status = 'canceled';
        terminal = true;
      } else if (rawStatus === 'rejected') {
        status = isZero(filledQuantity) ? 'rejected' : 'canceled';
        terminal = true;
      } else if (WORKING_STATUSES.has(rawStatus)) {
        status = isZero(filledQuantity) ? 'new' : 'partially-filled';
        terminal = false;
      } else {
        throw new ShapeError(`委托状态 ${rawStatus.slice(0, 32) || '缺失'} 无法识别`);
      }

      const orderId = consistentOrderId([row.order_id, row.order_index], '交易所订单号');
      if (!orderId) throw new ShapeError('委托缺少交易所序号');

      const orderAnchorMs = normalizeLighterMillis(row.created_at ?? row.timestamp ?? row.updated_at);
      let averagePrice: string | null = null;
      if (!isZero(filledQuantity)) {
        // L093：有成交时按 market_id 倒序翻页核对 trades 中归属本委托的逐笔成交，成交量不一致时按 read-failed 拒绝采信。
        const fills = await fillsForOrder(key, spec.marketId, orderId, clientOrderIndex, request.side, orderAnchorMs, signal, beforeRead);
        if (cmp(fills.filledQuantity, filledQuantity) !== 0) {
          throw new ShapeError('委托成交量与逐笔成交合计不一致，稍后重读');
        }
        if (fills.averagePrice === null) {
          throw new ShapeError('成交均价与成交数量不一致');
        }
        averagePrice = fills.averagePrice;
      }
      beforeRead();

      const updatedAt = normalizeLighterMillis(row.timestamp ?? row.updated_at ?? row.created_at) ?? now();
      // 滑点/普通 IOC 未成交撤单以外的 canceled-*（如保证金不足、只减仓冲突、自成交、风控）按 non_ioc 归因（P2-16）。
      const iocOrPlainCancel = rawStatus === 'canceled' || rawStatus === 'canceled-too-much-slippage' || rawStatus === 'canceled-ioc' || rawStatus === 'canceled-fok';
      const nonIoc = status === 'canceled' && isZero(filledQuantity) && rawStatus.startsWith('canceled-') && !iocOrPlainCancel;
      return {
        clientOrderId: request.clientOrderId,
        remoteId: expectedRemoteId,
        symbol: request.symbol,
        side: request.side,
        quantity,
        filledQuantity,
        averagePrice,
        status,
        terminal,
        updatedAt,
        ...(nonIoc ? { reasonCode: 'non_ioc' as const } : {}),
      };
    }),

    async cancel(binding: AccountBinding, request: OrderRequest, options: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      const report = await connector.query(binding, request, options);
      if (report?.terminal) return report;
      throw new VenueError('not-sent', `${config.name} 市价 IOC 委托不支持撤单，请等待查单核对`);
    },

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      let wanted: Set<string> | null = null;
      if (symbols !== undefined) {
        if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol))) {
          throw new VenueError('read-failed', '原生持仓的合约无效');
        }
        wanted = new Set(symbols);
      }
      const [acct, catalog] = await Promise.all([fetchAccountRaw(key, signal, beforeRead), market.catalog(signal, 10_000)]);
      beforeRead();
      const receivedAt = now();
      const rawPositions = list(acct.positions, '持仓列表', 2_000);
      const positions: NativePositionRow[] = [];
      for (const item of rawPositions) {
        const row = record(item, '持仓');
        if (typeof row.symbol !== 'string' || !row.symbol.trim()) throw new ShapeError('持仓缺少合约名');
        const venueSymbol = row.symbol.trim();
        const size = lighterDecimal(row.position, '持仓数量', 'any');
        if (isZero(size)) continue;
        if (row.sign !== 1 && row.sign !== -1) throw new ShapeError('持仓方向无效');
        // 排除专用原油/黄金商品合约（CL/BZ/XAU）。
        if (isDedicatedCommodityBase(venueSymbol)) continue;

        const equityTicker = verifiedEquityBase(venue, venueSymbol);
        const canonicalBase = equityTicker ?? venueSymbol;
        const symbol = `${canonicalBase}USDT`;
        const catalogRow = catalog.get(venueSymbol);
        let tradableNative = false;
        if (catalogRow) {
          try {
            lighterContractOf(venue, symbol, catalogRow, receivedAt);
            tradableNative = true;
          } catch {
            tradableNative = false;
          }
        }
        if (wanted && (!tradableNative || !wanted.has(symbol))) continue;

        const quantity = absolute(size);
        const notional = optionalCash(row.position_value, '持仓价值');
        positions.push({
          symbol,
          venueSymbol,
          canonicalBase,
          assetClass: equityTicker ? 'equity' : tradableNative ? 'crypto' : 'other',
          tradableNative,
          side: row.sign === 1 ? 'long' : 'short',
          quantity,
          contracts: quantity,
          contractSize: '1',
          entryPrice: optionalPositiveCash(row.avg_entry_price, '开仓均价'),
          markPrice: catalogRow ? optionalPositiveCash(catalogRow.mark_price, '标记价') : null,
          notional: notional === null ? null : absolute(notional),
          unrealizedPnl: optionalCash(row.unrealized_pnl, '未实现盈亏'),
          leverage: leverageFromImf(row.initial_margin_fraction),
          liquidationPrice: optionalPositiveCash(row.liquidation_price, '强平价'),
          updatedAt: null,
          quoteCurrency: config.settleAsset,
          marginMode: row.margin_mode === 0 ? 'cross' : row.margin_mode === 1 ? 'isolated' : null,
        });
      }
      return { venue, accountId: key.accountId, positions, receivedAt };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      const acct = await fetchAccountRaw(key, signal, beforeRead);
      beforeRead();
      const walletBalance = lighterDecimal(acct.collateral, '保证金', 'any');
      const available = optionalCash(acct.available_balance, '可用余额');
      const rawPositions = list(acct.positions, '持仓列表', 2_000);
      let unrealizedPnl: string | null = '0';
      let initialMargin: string | null = '0';
      for (const item of rawPositions) {
        const row = record(item, '持仓');
        const size = lighterDecimal(row.position, '持仓数量', 'any');
        if (isZero(size)) continue;
        const upnl = optionalCash(row.unrealized_pnl, '未实现盈亏');
        unrealizedPnl = unrealizedPnl !== null && upnl !== null ? add(unrealizedPnl, upnl) : null;
        const allocated = optionalCash(row.allocated_margin, '已分配保证金');
        initialMargin = initialMargin !== null && allocated !== null ? add(initialMargin, allocated) : null;
      }
      const totalAssetValue = optionalCash(acct.total_asset_value, '账户权益');
      const equity = totalAssetValue ?? (unrealizedPnl !== null ? add(walletBalance, unrealizedPnl) : walletBalance);
      return {
        venue,
        accountId: key.accountId,
        currency: config.settleAsset,
        equity,
        available,
        walletBalance,
        unrealizedPnl,
        initialMargin,
        maintMargin: null,
        usdt: null,
        receivedAt: now(),
      };
    }),
  };

  return connector;
}
