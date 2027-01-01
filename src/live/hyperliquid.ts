// Hyperliquid 实盘连接器（docs/native-spread.md《Hyperliquid 场所》）：原生跨所的 USDC 永续，主盘 1:1 加密合约与已核对的 HIP-3
// 股票 / ETF 合约。只发 IOC 限价单（Hyperliquid 没有市价单），按自编号（cloid）查单与撤单。
// 应答分类：发送前的任何失败是 not-sent；应答 `status: err`、单笔 `error`、HTTP 400/422/429 是明确拒绝；其余读不懂的应答、超时、
// 5xx 一律 uncertain，不重发（L039）。查单只有 `unknownOid` 才算查无；成交量由委托剩余量与逐笔成交两头核对（L093、L212）。
import { OrderOwnerConflict, VenueError, checkOrderOwner, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport, type OrderRequest, type OrderStatus, type PlaceOptions, type SendOptions, type VenueConnector } from '../connector.ts';
import type { AccountBinding, AccountSnapshot, Instrument, OpenOrder, Position, PositionSide, Quote } from '../contracts.ts';
import { parseQuote } from '../contracts.ts';
import { add, cmp, fromUnits, isMultiple, isZero, sub, units } from '../decimal.ts';
import { verifiedEquityTicker } from '../vendor/perpetual-equities.mjs';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { verifyHyperliquidAgent, HyperliquidAgentDenied, type HyperliquidKey } from './hyperliquid-account.ts';
import { HYPERLIQUID_DEXES, HYPERLIQUID_EQUITY_DEX, HYPERLIQUID_EXCHANGE_URL, HYPERLIQUID_XYZ_DEX, createHyperliquidMarket, hlXyzCoinOf, hyperliquidCoinOf, hyperliquidInstrument, hyperliquidMarketPrice, hyperliquidPriceValid, type HyperliquidAnyDex, type HyperliquidContract, type HyperliquidMarket } from './hyperliquid-market.ts';
import { cancelByCloidAction, floatToWire, iocOrderAction, iocOrderActionText, signL1Action, type PackValue } from './hyperliquid-signing.ts';
import { isNativeSymbol, verifiedEquityBase } from './native-symbols.ts';
import { PreflightError } from './permissions.ts';
import { ShapeError, amount, cashAmount, checkedOrderId, describe, identifier, list, millis, optionalCash, optionalPositiveCash, record } from './values.ts';

export interface HyperliquidConnectorOptions {
  /** 当前可用的凭据；null 表示未配置、已移除或授权过期。每次调用都重新取，连接器不留私钥。 */
  credentials: () => HyperliquidKey | null;
  market?: HyperliquidMarket;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** 单调毫秒，用来发现本机时钟在上次校对后被拨动；只注入 now 时两者共用（测试）。 */
  monotonic?: () => number;
  timeoutMs?: number;
}

/** 请求体里的 expiresAfter：发出后这么久交易所不再受理。 */
const EXPIRES_AFTER_MS = 30_000;
/** 执行器据此判断「未送达」：30 秒过期，加上至多 10 秒的时钟偏差和余量。 */
const REQUEST_VALIDITY_MS = 45_000;
const MAX_CLOCK_SKEW_MS = 10_000;
const CLOCK_CHECK_TTL_MS = 600_000;
const CLOCK_JUMP_MS = 1_000;
/** 校对时钟用的盘口：主盘最活跃的合约，时间戳随出块推进。 */
const CLOCK_COIN = 'BTC';
/** userFillsByTime 单次至多返回这么多条；满了就说明没读全。 */
const FILL_PAGE_LIMIT = 2_000;
const FILL_WINDOW_MARGIN_MS = 5_000;

/** 执行器的 `pa1-<24 位十六进制>-<腿>[r<n>]` 与 Hyperliquid 自编号（0x 加 32 位十六进制）互转；重启后仍能认出自己的单。 */
const EXECUTOR_ID = /^pa1-([0-9a-f]{24})-([01])(?:r(\d{1,3}))?$/;
const NATIVE_CLOID = /^0xa1([0-9a-f]{24})([01])(?:fffff|b(\d{1,3})f{1,3})$/;
const CLOID = /^0x[0-9a-f]{32}$/;
export const toCloid = (clientOrderId: string): string | null => {
  const match = EXECUTOR_ID.exec(clientOrderId);
  return match ? `0xa1${match[1]}${match[2]}${match[3] === undefined ? 'fffff' : `b${match[3]}`.padEnd(5, 'f')}` : null;
};
export const fromCloid = (cloid: string): string | null => {
  const match = CLOID.test(cloid) ? NATIVE_CLOID.exec(cloid) : null;
  return match ? `pa1-${match[1]}-${match[2]}${match[3] === undefined ? '' : `r${match[3]}`}` : null;
};

/** 已有结果的委托状态：filled、canceled、rejected、scheduledCancel 与各种 *Canceled / *Rejected。 */
const TERMINAL = /^(?:filled|canceled|rejected|scheduledCancel|[A-Za-z]{1,40}(?:Canceled|Rejected))$/;
const WORKING = new Set(['open', 'triggered']);
/** 交易所的文字只进错误说明：去掉控制字符，地址与长十六进制打码。 */
const scrub = (text: unknown): string => typeof text === 'string' && text ? text.replace(/[\x00-\x1f\x7f]/g, '').replace(/0x[0-9a-fA-F]{8,}/g, '0x…').slice(0, 120) : '未说明原因';
const positionSideOf = (side: 'buy' | 'sell', reduceOnly: boolean): PositionSide => (side === 'buy') !== reduceOnly ? 'long' : 'short';
const absolute = (value: string): string => cmp(value, '0') < 0 ? sub('0', value) : value;

/** `hl-xyz` 盘里归属专用商品模块的合约（原油 / 黄金），不纳入原生跨所持仓展示。 */
const HL_XYZ_EXCLUDED_COMMODITIES = new Set(['CL', 'BZ', 'XAU', 'BRENTOIL', 'WTI', 'GOLD']);

interface HyperliquidResolvedCoin {
  base: string;
  coin: string;
  dex: HyperliquidAnyDex;
  assetClass: 'crypto' | 'equity';
}

interface HyperliquidUniverseEntry {
  szDecimals: number;
  delisted: boolean;
  markPrice: string | null;
}

interface HyperliquidConnectorProfile {
  venue: 'hyperliquid' | 'hl-xyz';
  label: string;
  dexes: readonly HyperliquidAnyDex[];
  resolveCoin: (symbol: string) => HyperliquidResolvedCoin | null;
  loadContract: (market: HyperliquidMarket, symbol: string, signal: AbortSignal) => Promise<HyperliquidContract>;
  loadUniverse: (market: HyperliquidMarket, dex: HyperliquidAnyDex, signal: AbortSignal, maxAgeMs: number) => Promise<Map<string, HyperliquidUniverseEntry>>;
  classifyPosition: (dex: HyperliquidAnyDex, coin: string, listed: HyperliquidUniverseEntry | undefined) => {
    skip?: boolean;
    symbol: string;
    canonicalBase: string;
    assetClass: 'crypto' | 'equity' | 'other';
    tradableNative: boolean;
  };
  includeWithdrawable: (dex: HyperliquidAnyDex) => boolean;
}

function buildHyperliquidConnector(options: HyperliquidConnectorOptions, profile: HyperliquidConnectorProfile): VenueConnector {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, monotonic = options.monotonic ?? (options.now ? options.now : () => performance.now()), timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) throw new Error(`${profile.label} 连接器单次请求超时须在 100–15000 毫秒之间`);
  const market = options.market ?? createHyperliquidMarket({ fetchImpl, now, timeoutMs });
  let lastNonce = 0, clock: { mono: number; wall: number } | null = null;

  function credentialsOf(binding: AccountBinding, mutation: boolean): HyperliquidKey {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== profile.venue || binding.environment !== 'mainnet' || binding.accountMode !== 'one-way') fail(`${profile.label} 实盘连接器只接受 mainnet 的 ${profile.label} 账户`);
    let key: HyperliquidKey | null;
    try { key = options.credentials(); } catch { return fail(`${profile.label} 凭据不可用`); }
    if (!key) return fail(`${profile.label} 账户未配置、已移除或 API 钱包授权已过期`);
    if (key.address !== binding.accountId || key.credentialVersion !== binding.credentialVersion) fail(`${profile.label} 账户已更换，与本次操作绑定的账户不一致`);
    return key;
  }

  const assertReadKey = (binding: AccountBinding, key: HyperliquidKey, signal: AbortSignal) => (): void => {
    const current = credentialsOf(binding, false);
    if (current.privateKey !== key.privateKey || current.address !== key.address || signal.aborted) {
      throw new VenueError('read-failed', `${profile.label} 读取期间账户已更换、移除或请求已取消`);
    }
  };

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `${profile.label} 应答无法使用：${error.message}`);
      throw error;
    }
  }

  /** 本机时钟与交易所相差过大时不发单：expiresAfter 按本机时钟签出，偏差会让「30 秒后不再受理」失真。 */
  async function ensureClock(signal: AbortSignal): Promise<void> {
    const mono = monotonic(), wall = now();
    if (clock && mono >= clock.mono && mono - clock.mono < CLOCK_CHECK_TTL_MS && Math.abs((wall - clock.wall) - (mono - clock.mono)) <= CLOCK_JUMP_MS) return;
    const before = now(), book = await market.book(CLOCK_COIN, signal), after = now();
    if (after < before || after - before > 5_000) throw new ShapeError('时钟校对的读取耗时过长');
    const skew = Math.round(book.sourceTime - (before + after) / 2);
    if (!Number.isSafeInteger(skew) || Math.abs(skew) > MAX_CLOCK_SKEW_MS) throw new ShapeError(`本机时钟与 ${profile.label} 相差约 ${Math.round(skew / 1000)} 秒，超过 ${MAX_CLOCK_SKEW_MS / 1000} 秒上限`);
    clock = { mono: monotonic(), wall: after };
  }

  /** 签名并发送一个动作。签名失败与发送前守卫是 not-sent；发出后的失败由 exchange 记为 uncertain。 */
  async function send(binding: AccountBinding, key: HyperliquidKey, action: { [key: string]: PackValue }, { signal, beforeSend }: SendOptions): Promise<HttpReply> {
    let body: string, expiresAfter: number;
    try {
      const nonce = lastNonce = Math.max(lastNonce + 1, now());
      expiresAfter = nonce + EXPIRES_AFTER_MS;
      // 子账户：签名里的金库标记与请求体的 vaultAddress 都是子账户地址，签名者是主账户授权的 API 钱包。
      const vault = key.master !== undefined ? key.address : undefined;
      body = JSON.stringify({ action, nonce, signature: signL1Action(action, nonce, key.privateKey, true, vault, expiresAfter), vaultAddress: vault ?? null, expiresAfter });
    } catch { throw new VenueError('not-sent', `${profile.label} 请求签名失败，未发送`); }
    return exchange(fetchImpl, timeoutMs, {
      url: HYPERLIQUID_EXCHANGE_URL, method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body, maxBytes: 256 * 1024, idKeys: ['oid', 'tid'], allowUnparsed: true,
    }, {
      signal,
      beforeSend: () => {
        // 发送前最后一刻再核对一次凭据文件（L207）和签名时效。
        const current = credentialsOf(binding, true);
        if (current.privateKey !== key.privateKey) throw new Error(`${profile.label} 凭据已更换`);
        if (now() >= expiresAfter - EXPIRES_AFTER_MS / 2) throw new Error('签名已临近过期');
        beforeSend();
      },
    });
  }

  /** 动作应答里的状态列表；明确拒绝抛 rejected，读不懂抛 uncertain。 */
  function statusesOf(reply: HttpReply, type: 'order' | 'cancel', what: string): unknown[] {
    const body = isRecord(reply.data) ? reply.data : null;
    const explicitError = body?.status === 'err' && typeof body.response === 'string' && !!body.response.trim() && Object.keys(body).length === 2;
    if (reply.status === 200 && explicitError) {
      throw new VenueError('rejected', `${profile.label} 拒绝${what}：${scrub(body.response)}`);
    }
    const response = body?.status === 'ok' && isRecord(body.response) ? body.response : null, data = response && isRecord(response.data) ? response.data : null;
    if (reply.status === 200 && body && response?.type === type && data && Array.isArray(data.statuses) && data.statuses.length === 1) {
      const status = data.statuses[0];
      // A single refusal cannot prove zero fills if another result accompanies it at any level.
      if (isRecord(status) && 'error' in status && (Object.keys(body).length !== 2 || Object.keys(response).length !== 2 ||
        Object.keys(data).length !== 1 || Object.keys(status).length !== 1)) {
        throw new VenueError('uncertain', `${profile.label} ${what}拒绝与其他回报冲突`);
      }
      return data.statuses;
    }
    // HTTP 429 限流与未解析的非 JSON 400/422/429（含代理/CDN HTML 或坏 JSON）一律按结果未知 uncertain（P1-2/L039/L212）。
    const refusal = explicitError || (body !== null && typeof body.error === 'string' && Object.keys(body).length === 1);
    if (refusal && (reply.status === 400 || reply.status === 422)) throw new VenueError('rejected', `${profile.label} 没有受理${what}（HTTP ${reply.status}）`);
    throw new VenueError('uncertain', `${profile.label} ${what}应答读不懂（HTTP ${reply.status}）`);
  }

  function requireContract(symbol: string): HyperliquidResolvedCoin {
    const resolved = isNativeSymbol(symbol) ? profile.resolveCoin(symbol) : null;
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 ${profile.label} 没有已核对的 1:1 永续合约`);
    return resolved;
  }

  /** 一笔委托在时间窗内的全部成交：合计数量与按最小单位加权的均价。满页说明没读全，按读取失败。 */
  async function fillsOf(key: HyperliquidKey, coin: string, oid: string, window: { from: number; to: number }, signal: AbortSignal): Promise<{ quantity: string; averagePrice: string | null }> {
    const rows = list(await market.info({ type: 'userFillsByTime', user: key.address, startTime: window.from, endTime: window.to, aggregateByTime: false }, signal, 4 * 1024 * 1024), '成交记录', FILL_PAGE_LIMIT);
    if (rows.length >= FILL_PAGE_LIMIT) throw new ShapeError('成交记录达到单页上限，无法确认读全');
    let size = 0n, value = 0n;
    const seen = new Set<string>();
    for (const item of rows) {
      const row = record(item, '成交记录');
      if (identifier(row.oid, '成交的委托编号') !== oid) continue;
      if (row.coin !== coin) throw new ShapeError('成交记录的合约与委托不一致');
      const tid = identifier(row.tid, '成交编号');
      if (seen.has(tid)) throw new ShapeError('成交编号重复');
      seen.add(tid);
      const quantity = units(amount(row.sz, '成交数量'));
      size += quantity; value += quantity * units(amount(row.px, '成交价格'));
    }
    return { quantity: fromUnits(size), averagePrice: size === 0n ? null : fromUnits(value / size) };
  }

  /**
   * 按交易所编号（没有时按自编号）读原单。null 只在交易所答 `unknownOid` 时返回。成交量取「委托量 − 剩余量」，并要求与逐笔成交
   * 的合计一致：两头对不上（含成交索引滞后）按读取失败，等下一次再读，不采信任何一边。
   */
  async function findOrder(binding: AccountBinding, key: HyperliquidKey, request: OrderRequest, signal: AbortSignal, kind: 'read-failed' | 'uncertain', remoteId?: string | null): Promise<OrderReport | null> {
    const cloid = toCloid(request.clientOrderId), resolved = requireContract(request.symbol);
    if (!cloid) throw new VenueError('read-failed', `${profile.label} 查单：客户订单号格式无效`);
    const byId = remoteId != null && /^[1-9]\d{0,15}$/.test(remoteId) && Number.isSafeInteger(Number(remoteId));
    const beforeRead = assertReadKey(binding, key, signal);
    try {
      beforeRead();
      const body = record(await market.info({ type: 'orderStatus', user: key.address, oid: byId ? Number(remoteId) : cloid }, signal, 64 * 1024), '查单应答');
      if (body.status === 'unknownOid') {
        if (Object.keys(body).some(key => key !== 'status' && !(key === 'order' && body.order === null))) {
          throw new ShapeError('查无委托的应答带有其他信息，无法确认结果');
        }
        beforeRead();
        return null;
      }
      if (body.status !== 'order') throw new ShapeError('查单应答状态无法识别');
      const wrapper = record(body.order, '委托'), inner = record(wrapper.order, '委托');
      const id = checkedOrderId(inner.oid, byId ? remoteId : null);
      checkOrderOwner(id, inner.cloid, byId ? remoteId : null, cloid, kind, CLOID);
      if (inner.cloid !== cloid || inner.coin !== resolved.coin || inner.side !== (request.side === 'buy' ? 'B' : 'A')) throw new ShapeError('委托的自编号、合约或方向与请求不一致');
      if (inner.reduceOnly !== undefined && (typeof inner.reduceOnly !== 'boolean' || inner.reduceOnly !== request.reduceOnly)) {
        throw new ShapeError('委托的只减仓标记与请求不一致');
      }
      if (request.type === 'limit' && request.limitPrice !== null && inner.limitPx !== undefined) {
        if (cmp(amount(inner.limitPx, '委托价格'), request.limitPrice) !== 0) throw new ShapeError('委托的限价与请求不一致');
      }
      if (inner.tif !== undefined && inner.tif !== null) {
        if (request.timeInForce === 'gtx') {
          if (inner.tif !== 'Alo') throw new ShapeError('委托的有效方式不是 Alo');
        } else if (inner.tif !== 'Ioc' && inner.tif !== 'FrontendMarket') {
          throw new ShapeError('委托的有效方式不是 IOC');
        }
      }
      const quantity = amount(inner.origSz, '委托数量'), remaining = amount(inner.sz, '剩余数量', 'nonnegative');
      if (cmp(quantity, request.quantity) !== 0 || cmp(remaining, quantity) > 0) throw new ShapeError('委托数量与请求不一致');
      const state = typeof wrapper.status === 'string' ? wrapper.status : '';
      const terminal = TERMINAL.test(state);
      if (!terminal && !WORKING.has(state)) throw new ShapeError(`委托状态 ${state.slice(0, 32) || '缺失'} 无法识别`);
      const placedAt = millis(inner.timestamp, '委托时间'), updatedAt = millis(wrapper.statusTimestamp, '委托状态时间');
      const filledQuantity = sub(quantity, remaining);
      beforeRead();
      const fills = await fillsOf(key, resolved.coin, id, { from: placedAt - FILL_WINDOW_MARGIN_MS, to: Math.max(placedAt, updatedAt) + FILL_WINDOW_MARGIN_MS }, signal);
      beforeRead();
      if (cmp(fills.quantity, filledQuantity) !== 0) throw new ShapeError('委托的成交量与逐笔成交合计不一致，稍后重读');
      let status: OrderStatus;
      if (!terminal) status = isZero(filledQuantity) ? 'new' : 'partially-filled';
      else if (isZero(remaining)) status = 'filled';
      else if (state === 'filled') throw new ShapeError('全部成交的委托仍有剩余数量');
      else status = isZero(filledQuantity) && /Rejected$|^rejected$/.test(state) ? 'rejected' : 'canceled';
      return { clientOrderId: request.clientOrderId, remoteId: id, symbol: request.symbol, side: request.side, quantity, filledQuantity, averagePrice: fills.averagePrice, status, terminal, updatedAt,
        ...(status === 'rejected' && (state === 'iocCancelRejected' || state === 'badAloPxRejected' || state === 'aloPxRejected') ? { reasonCode: 'price_moved' as const }
          : status === 'canceled' && state !== 'canceled' && isZero(filledQuantity) ? { reasonCode: 'non_ioc' as const } : {}) };
    } catch (error) {
      if (error instanceof ShapeError) throw new VenueError(kind, `${profile.label} 委托回报无法使用：${error.message}`);
      if (error instanceof VenueError && error.kind === 'read-failed' && kind === 'uncertain' && error.constructor === VenueError) throw new VenueError('uncertain', error.message);
      throw error;
    }
  }

  /** 一个盘上的账户状态。 */
  async function clearinghouse(key: HyperliquidKey, dex: HyperliquidAnyDex, signal: AbortSignal): Promise<{ state: Record<string, unknown>; positions: Record<string, unknown>[] }> {
    const state = record(await market.info({ type: 'clearinghouseState', user: key.address, ...(dex ? { dex } : {}) }, signal), '账户状态');
    const positions = list(state.assetPositions, '持仓列表').map(item => record(record(item, '持仓').position, '持仓'));
    const seen = new Set<string>();
    for (const position of positions) {
      if (typeof position.coin !== 'string' || !/^[\x21-\x7e]{1,40}$/.test(position.coin) || seen.has(position.coin)) throw new ShapeError('持仓合约名无效或重复');
      if (dex ? !position.coin.startsWith(`${dex}:`) : position.coin.includes(':')) throw new ShapeError('持仓所在的盘与请求不一致');
      seen.add(position.coin);
    }
    return { state, positions };
  }

  const capabilities: ConnectorCapabilities = {
    // 执行器的 34 位客户订单号可逆地压进 32 位十六进制的自编号。
    transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 34,
    postOnly: true, requestValidityMs: REQUEST_VALIDITY_MS,
  };

  const connector: VenueConnector = {
    venue: profile.venue,
    capabilities,
    available: () => { try { return options.credentials() !== null; } catch { return false; } },
    matchesBinding: (binding: AccountBinding) => {
      try { const key = options.credentials(); return binding.venue === profile.venue && key !== null && key.address === binding.accountId && key.credentialVersion === binding.credentialVersion; } catch { return false; }
    },

    preflight: async (binding: AccountBinding, { signal }: CallOptions) => {
      const key = credentialsOf(binding, false);
      try { await verifyHyperliquidAgent(market.info, key, signal, now); }
      catch (error) {
        if (error instanceof HyperliquidAgentDenied) throw new PreflightError(error.message);
        throw new VenueError('read-failed', describe(error));
      }
    },

    instrument: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Instrument> => {
      requireContract(symbol);
      return hyperliquidInstrument(await profile.loadContract(market, symbol, signal), profile.venue);
    }),

    quote: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Quote> => {
      const book = await market.book(requireContract(symbol).coin, signal);
      return parseQuote({ venue: profile.venue, symbol, bid: book.bids[0]!.price, ask: book.asks[0]!.price, sourceTime: book.sourceTime, receivedAt: book.receivedAt, connectionGeneration: 0, sequence: null, complete: true }, profile.venue, symbol);
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      const startedAt = now();
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      if (symbols.length === 0) throw new VenueError('read-failed', '账户快照的合约无效');
      const wanted = new Map(symbols.map(symbol => [requireContract(symbol).coin, symbol]));
      const dexes = [...new Set(symbols.map(symbol => requireContract(symbol).dex))];
      const positions: Position[] = [], openOrders: OpenOrder[] = [], positionModes: Record<string, 'one-way'> = {};
      for (const symbol of symbols) positionModes[symbol] = 'one-way';
      for (const dex of dexes) {
        beforeRead();
        // 先委托后持仓：两次读取之间成交的委托，仍会出现在后读的持仓里。
        const orders = list(await market.info({ type: 'frontendOpenOrders', user: key.address, ...(dex ? { dex } : {}) }, signal), '活动委托');
        const seenOrders = new Set<string>();
        for (const item of orders) {
          const row = record(item, '活动委托');
          if (typeof row.coin !== 'string') throw new ShapeError('活动委托缺少合约');
          const symbol = wanted.get(row.coin);
          if (symbol === undefined) continue;
          const id = identifier(row.oid, '交易所订单号');
          if (seenOrders.has(id)) throw new ShapeError('活动委托重复');
          seenOrders.add(id);
          const cloid = typeof row.cloid === 'string' && CLOID.test(row.cloid) ? row.cloid : null;
          openOrders.push({ symbol, clientOrderId: cloid === null ? null : fromCloid(cloid) ?? cloid, remoteId: id });
        }
        beforeRead();
        for (const position of (await clearinghouse(key, dex, signal)).positions) {
          const symbol = wanted.get(position.coin as string);
          if (symbol === undefined) continue;
          const size = cashAmount(position.szi, '持仓数量');
          if (!isZero(size)) positions.push({ symbol, side: cmp(size, '0') > 0 ? 'long' : 'short', quantity: absolute(size) });
        }
      }
      beforeRead();
      return { venue: profile.venue, accountId: key.address, positionModes, positions, openOrders, receivedAt: startedAt };
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode, expectedAssetClass }: PlaceOptions): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `${profile.label} 委托未发送：${message}`); };
      const cloid = toCloid(request.clientOrderId);
      if (!cloid) return refuse('客户订单号格式无效');
      if (!isNativeSymbol(request.symbol) || !profile.resolveCoin(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      try { amount(request.quantity, '数量'); if (request.limitPrice !== null) amount(request.limitPrice, '限价'); } catch { refuse('数量或价格无效'); }
      const postOnly = request.type === 'limit' && request.timeInForce === 'gtx';
      if (request.type === 'market'
        ? request.limitPrice !== null || (request.timeInForce !== undefined && request.timeInForce !== 'ioc')
        : request.limitPrice === null || (request.timeInForce !== 'ioc' && request.timeInForce !== 'gtx')) {
        refuse('只支持 IOC 或 Alo 只挂单：限价单须带价格并标明 IOC/GTX，市价单不带价格');
      }
      if (positionMode !== undefined && positionMode !== 'one-way') refuse('持仓模式与已确认的委托不一致');
      if (positionSideOf(request.side, request.reduceOnly) !== request.positionSide) refuse('仓位方向与买卖方向、只减仓标记不一致');
      const key = credentialsOf(binding, true);
      let contract: HyperliquidContract, price: string;
      try {
        await ensureClock(signal);
        contract = await profile.loadContract(market, request.symbol, signal);
        if (expectedAssetClass !== undefined && contract.assetClass !== expectedAssetClass) throw new ShapeError('合约类别与预览时不一致');
        if (!isMultiple(request.quantity, hyperliquidInstrument(contract, profile.venue).quantityStep)) throw new ShapeError('数量不是数量步长的整数倍');
        if (request.type === 'limit') {
          price = request.limitPrice!;
          if (!hyperliquidPriceValid(price, contract.szDecimals)) throw new ShapeError('限价不符合 Hyperliquid 的价格精度规则（最多 5 位有效数字）');
        } else {
          // 没有市价单：读一次盘口，按对手价外加 5% 保护发 IOC 限价。
          const book = await market.book(contract.coin, signal);
          price = hyperliquidMarketPrice(request.side, request.side === 'buy' ? book.asks[0]!.price : book.bids[0]!.price, contract.szDecimals);
          if (!hyperliquidPriceValid(price, contract.szDecimals)) throw new ShapeError('保护限价不符合价格精度规则');
        }
      } catch (error) { return refuse(describe(error)); }
      let action: { [key: string]: PackValue };
      try {
        if (postOnly) {
          const wireText = /^(?:0|[1-9]\d*)(?:\.\d{0,7}[1-9])?$/;
          const numPrice = Number(price), numSize = Number(request.quantity);
          if (!wireText.test(price) || !wireText.test(request.quantity) || /^0(?:\.0*)?$/.test(price) || /^0(?:\.0*)?$/.test(request.quantity)
            || floatToWire(numPrice) !== price || floatToWire(numSize) !== request.quantity) {
            throw new RangeError('Alo 价格或数量文本无效');
          }
          action = iocOrderAction([{ asset: contract.asset, isBuy: request.side === 'buy', price: numPrice, size: numSize, reduceOnly: request.reduceOnly, cloid }], 'Alo');
        } else {
          action = iocOrderActionText({ asset: contract.asset, isBuy: request.side === 'buy', price, size: request.quantity, reduceOnly: request.reduceOnly, cloid });
        }
      }
      catch { return refuse('委托参数无法编码'); }
      const status = statusesOf(await send(binding, key, action, { signal, beforeSend }), 'order', '委托')[0];
      const base = { clientOrderId: request.clientOrderId, symbol: request.symbol, side: request.side, quantity: request.quantity };
      try {
        if (!isRecord(status) || Object.keys(status).length !== 1) throw new ShapeError('委托应答缺失或包含冲突状态');
        if (typeof status.error === 'string') {
          const miss = 'Order could not immediately match against any resting orders.';
          const asset = /\basset=(\d+)\b/.exec(status.error);
          if (!status.error.trim() || (asset && asset[1] !== String(contract.asset))) throw new ShapeError('拒单原因缺失或合约不一致');
          const aloMiss = postOnly && (/^Post[- ]only order would have immediately matched\b/i.test(status.error) || /^(?:badAloPxRejected|aloPxRejected)\b/i.test(status.error));
          const priceMoved = status.error === miss || status.error === `${miss} asset=${contract.asset}` || aloMiss;
          throw new VenueError('rejected', `${profile.label} 拒绝委托：${scrub(status.error)}`, priceMoved ? { reasonCode: 'price_moved' } : undefined);
        }
        if (isRecord(status.filled)) {
          const remoteId = identifier(status.filled.oid, '交易所订单号'), filled = amount(status.filled.totalSz, '成交数量', 'nonnegative');
          if (cmp(filled, request.quantity) > 0) throw new ShapeError('成交数量超过委托数量');
          // 全部成交的应答直接采信；部分成交只记受理，成交量由查单与逐笔成交确认。
          if (cmp(filled, request.quantity) === 0) return { ...base, remoteId, filledQuantity: filled, averagePrice: amount(status.filled.avgPx, '成交均价'), status: 'filled', terminal: true, updatedAt: now() };
          return { ...base, remoteId, filledQuantity: '0', averagePrice: null, status: 'acknowledged', terminal: false, updatedAt: now() };
        }
        if (isRecord(status.resting)) return { ...base, remoteId: identifier(status.resting.oid, '交易所订单号'), filledQuantity: '0', averagePrice: null, status: 'acknowledged', terminal: false, updatedAt: now() };
        throw new ShapeError('委托状态无法识别');
      } catch (error) {
        if (error instanceof ShapeError) throw new VenueError('uncertain', `${profile.label} 委托应答无法使用：${error.message}`);
        throw error;
      }
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId }: OrderLookupOptions): Promise<OrderReport | null> {
      return findOrder(binding, credentialsOf(binding, false), request, signal, 'read-failed', remoteId);
    },

    async cancel(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, remoteId }: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      const cloid = toCloid(request.clientOrderId), resolved = isNativeSymbol(request.symbol) ? profile.resolveCoin(request.symbol) : null;
      if (!cloid || !resolved) throw new VenueError('not-sent', `${profile.label} 撤单未发送：合约或客户订单号无效`);
      const key = credentialsOf(binding, true);
      let action: { [key: string]: PackValue };
      try {
        // 撤单是减险路径（L084）：仅解析 asset 序号，不因 BTC l2Book 时钟校对、下架或缺少标记价阻断撤单。
        action = cancelByCloidAction(await market.assetIndex(resolved.dex, resolved.coin, signal), cloid);
      } catch (error) { throw new VenueError('not-sent', `${profile.label} 撤单未发送：${describe(error)}`); }
      const status = statusesOf(await send(binding, key, action, { signal, beforeSend }), 'cancel', '撤单')[0];
      // 撤单应答只说明是否受理（已成交或已撤的单会答 error）；委托的结局一律以查单为准。
      const refused = isRecord(status) && typeof status.error === 'string' ? scrub(status.error) : null;
      if (refused === null && status !== 'success') throw new VenueError('uncertain', `${profile.label} 撤单应答读不懂`);
      let report: OrderReport | null;
      try { report = await findOrder(binding, key, request, signal, 'uncertain', remoteId); }
      catch (error) {
        if (error instanceof OrderOwnerConflict) throw error;
        throw new VenueError('uncertain', `${profile.label} 撤单${refused === null ? '已受理' : '被拒'}，委托回报读取失败：${describe(error)}`);
      }
      if (report === null) throw new VenueError('uncertain', `${profile.label} 撤单${refused === null ? '已受理' : '被拒'}，但查不到该委托`);
      if (refused !== null && !report.terminal) throw new VenueError('rejected', `${profile.label} 拒绝撤单：${refused}`);
      return report;
    },

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      let wanted: Set<string> | null = null;
      if (symbols !== undefined) {
        if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol))) throw new VenueError('read-failed', '原生持仓的合约无效');
        wanted = new Set(symbols);
      }
      const positions: NativePositionRow[] = [];
      for (const dex of profile.dexes) {
        beforeRead();
        const [{ positions: rows }, universe] = await Promise.all([clearinghouse(key, dex, signal), profile.loadUniverse(market, dex, signal, 10_000)]);
        for (const row of rows) {
          const coin = row.coin as string, size = cashAmount(row.szi, '持仓数量');
          if (isZero(size)) continue;
          const listed = universe.get(coin);
          const classified = profile.classifyPosition(dex, coin, listed);
          if (classified.skip) continue;
          if (wanted && (!classified.tradableNative || !wanted.has(classified.symbol))) continue;
          const leverage = isRecord(row.leverage) ? row.leverage : null, quantity = absolute(size);
          const notional = optionalCash(row.positionValue, '持仓价值');
          positions.push({
            symbol: classified.symbol, venueSymbol: coin, canonicalBase: classified.canonicalBase, assetClass: classified.assetClass, tradableNative: classified.tradableNative,
            side: cmp(size, '0') > 0 ? 'long' : 'short', quantity, contracts: quantity, contractSize: '1',
            entryPrice: optionalPositiveCash(row.entryPx, '开仓均价'), markPrice: listed?.markPrice ?? null,
            notional: notional === null ? null : absolute(notional), unrealizedPnl: optionalCash(row.unrealizedPnl, '未实现盈亏'),
            leverage: leverage ? optionalPositiveCash(leverage.value, '杠杆倍数') : null, liquidationPrice: optionalPositiveCash(row.liquidationPx, '强平价'), updatedAt: null,
            quoteCurrency: 'USDC', marginMode: leverage?.type === 'cross' ? 'cross' : leverage?.type === 'isolated' ? 'isolated' : null,
          });
        }
      }
      beforeRead();
      return { venue: profile.venue, accountId: key.address, positions, receivedAt: now() };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      let equity = '0', unrealizedPnl = '0', initialMargin: string | null = '0', maintMargin: string | null = '0', available: string | null = null;
      for (const dex of profile.dexes) {
        beforeRead();
        const { state, positions } = await clearinghouse(key, dex, signal);
        const summary = record(state.marginSummary, '保证金汇总');
        equity = add(equity, cashAmount(summary.accountValue, '账户权益'));
        const im = optionalCash(summary.totalMarginUsed, '已用保证金');
        const mm = optionalCash(state.crossMaintenanceMarginUsed, '维持保证金');
        initialMargin = initialMargin !== null && im !== null ? add(initialMargin, im) : null;
        maintMargin = maintMargin !== null && mm !== null ? add(maintMargin, mm) : null;
        for (const position of positions) unrealizedPnl = add(unrealizedPnl, optionalCash(position.unrealizedPnl, '未实现盈亏') ?? '0');
        if (profile.includeWithdrawable(dex)) available = optionalCash(state.withdrawable, '可提金额');
      }
      beforeRead();
      return { venue: profile.venue, accountId: key.address, currency: 'USDC', equity, available, walletBalance: null, unrealizedPnl, initialMargin, maintMargin, usdt: null, receivedAt: now() };
    }),
  };
  return connector;
}

const HYPERLIQUID_MAIN_PROFILE: HyperliquidConnectorProfile = {
  venue: 'hyperliquid',
  label: 'Hyperliquid',
  dexes: HYPERLIQUID_DEXES,
  resolveCoin: hyperliquidCoinOf,
  loadContract: (market, symbol, signal) => market.contract(symbol, signal),
  loadUniverse: (market, dex, signal, maxAgeMs) => market.universe(dex as '' | typeof HYPERLIQUID_EQUITY_DEX, signal, maxAgeMs),
  classifyPosition: (dex, coin, listed) => {
    const rawBase = dex ? coin.slice(dex.length + 1) : coin;
    const equityTicker = dex === HYPERLIQUID_EQUITY_DEX ? verifiedEquityTicker('entropy', coin) : null;
    const canonicalBase = equityTicker ?? rawBase, symbol = `${canonicalBase}USDT`;
    const tradableNative = listed !== undefined && !listed.delisted && hyperliquidCoinOf(symbol)?.coin === coin;
    return { symbol, canonicalBase, assetClass: equityTicker ? 'equity' : tradableNative ? 'crypto' : 'other', tradableNative };
  },
  // 可用余额只报主盘的可提金额：各盘的保证金互不通用。
  includeWithdrawable: dex => dex === '',
};

const HL_XYZ_PROFILE: HyperliquidConnectorProfile = {
  venue: 'hl-xyz',
  label: 'Hyperliquid XYZ',
  dexes: [HYPERLIQUID_XYZ_DEX],
  resolveCoin: hlXyzCoinOf,
  loadContract: (market, symbol, signal) => market.xyzContract(symbol, signal),
  loadUniverse: (market, _dex, signal, maxAgeMs) => market.xyzUniverse(signal, maxAgeMs),
  classifyPosition: (_dex, coin, listed) => {
    const rawBase = coin.slice(HYPERLIQUID_XYZ_DEX.length + 1);
    if (HL_XYZ_EXCLUDED_COMMODITIES.has(rawBase.toUpperCase())) {
      return { skip: true, symbol: `${rawBase}USDT`, canonicalBase: rawBase, assetClass: 'other', tradableNative: false };
    }
    const verified = verifiedEquityBase('hl-xyz', coin);
    const isVerifiedEquity = verified !== null && verified === rawBase;
    const canonicalBase = isVerifiedEquity ? verified : rawBase;
    const symbol = `${canonicalBase}USDT`;
    const tradableNative = isVerifiedEquity && listed !== undefined && !listed.delisted && hlXyzCoinOf(symbol)?.coin === coin;
    return {
      symbol,
      canonicalBase,
      assetClass: isVerifiedEquity ? 'equity' : 'other',
      tradableNative,
    };
  },
  includeWithdrawable: () => true,
};

export function createHyperliquidConnector(options: HyperliquidConnectorOptions): VenueConnector {
  return buildHyperliquidConnector(options, HYPERLIQUID_MAIN_PROFILE);
}

export function createHlXyzConnector(options: HyperliquidConnectorOptions): VenueConnector {
  return buildHyperliquidConnector(options, HL_XYZ_PROFILE);
}
