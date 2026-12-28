// Real Binance USDT-M connector (3.0b). Endpoints, the recvWindow and the list of codes that prove a refusal mirror the
// production client server/trading-execution-exchanges.mjs, which stays unchanged; only orders by client id are used here.
import { createHash } from 'node:crypto';
import { BINANCE_PEPE, PEPE_SIZE, PEPE_SYMBOL, binanceSymbol, perPepe } from './pepe-units.ts';
import { isDedicatedCommodityBase, isNativeSymbol, verifiedEquityBase } from './native-symbols.ts';
import { binanceSignedQuery } from '../vendor/binance.mjs';
import { VENUE_EXECUTION_SYMBOLS, VENUE_READ_SYMBOLS, accountKey, isBookSymbol, isOrderSymbol, type AccountBinding, type AccountSnapshot, type Instrument, type OpenOrder, type Position } from '../contracts.ts';
import { VenueError, checkOrderOwner, verifyZeroFillCancellation, nativePositionAssetClass, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type LedgerEntry, type LedgerKind, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport, type OrderRequest, type OrderStatus, type PlaceOptions, type PnlPosition, type PnlSnapshot, type SendOptions, type VenueConnector } from '../connector.ts';
import { add, cmp, isZero, mul, sub } from '../decimal.ts';
import type { BinanceLeverage } from '../connector.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { PreflightError, binanceIpProblem, binancePermissionProblem } from './permissions.ts';
import { ShapeError, amount, cacheBounded, checkedOrderId, describe, firstTimestamp, hedgeClose, identifier, list, maskAccountId, millis, optionalCash, optionalMillis, optionalPositiveCash, optionalPrice, record, isPlainCodeMsgRefusal, sameLiveCredentials, validCredentials, type LiveCredentials } from './values.ts';

export type { LiveCredentials } from './values.ts';
export interface BinanceConnectorOptions {
  nativeSpreads?: boolean;
  /** Optional opt-in for exact same-multiplier crypto USDT perpetuals (e.g. 1000SHIBUSDT). */
  allowMultiplierCrypto?: boolean;
  /** Optional opt-in for all Binance TRADIFI_PERPETUAL equity/ETF USDT contracts used by exdiv-arb. */
  allowTradfiPerpetual?: boolean;
  /** Resolves the key for one binding; a throw refuses the call before anything is sent. */
  credentials: (binding: AccountBinding) => LiveCredentials;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Per HTTP exchange; must stay well under the executor's callTimeoutMs (a timestamp retry makes three exchanges). */
  timeoutMs?: number;
  ruleTtlMs?: number;
}

const RECV_WINDOW = '5000';
const PUBLIC_HOST = 'https://fapi.binance.com';
const SPOT_HOST = 'https://api.binance.com';
const MAX_CLOCK_OFFSET_MS = 300_000;
const IDENTITY_TTL_MS = 60_000;
const MODE_TTL_MS = 60_000;
const CLIENT_ID = /^[.A-Z:/a-z0-9_-]{1,36}$/;
const TERMINAL: Record<string, OrderStatus> = { FILLED: 'filled', CANCELED: 'canceled', EXPIRED: 'expired', EXPIRED_IN_MATCH: 'expired', REJECTED: 'rejected' };
const WORKING: Record<string, OrderStatus> = { NEW: 'new', PARTIALLY_FILLED: 'partially-filled' };
/**
 * Only explicit parameter, permission, balance and limit refusals prove that nothing executed (copied from the production
 * client). Duplicate, processing, unknown-order and every other code stay uncertain for a write.
 */
const KNOWN_REJECTIONS = new Set([
  -1002, -1013, -1020, -1022,
  -1100, -1101, -1102, -1103, -1104, -1105, -1106, -1111, -1114, -1115, -1116, -1117, -1118, -1119, -1121, -1128, -1130,
  -2014, -2015, -2017, -2018, -2019, -2022, -2025, -2026, -2027,
  -4001, -4002, -4003, -4004, -4005, -4013, -4014, -4016, -4023, -4024, -4061, -4164, -5022,
]);
const TIMESTAMP_CODE = -1021;
const NOT_FOUND_CODE = -2013;
/** GTX is the venue's post-only: one that would take liquidity is refused with -5022 (a known rejection) and never rests. */
const timeInForceOf = (request: OrderRequest): string => request.timeInForce === 'fok' ? 'FOK' : request.timeInForce === 'ioc' ? 'IOC' : request.timeInForce === 'gtx' ? 'GTX' : 'GTC';

/**
 * Income types of one oil symbol (docs/oil.md section 9), copied from the workbench trades and funding ledgers (PR #345).
 * Any other type is refused by name rather than left out, so a ledger never reads as complete while missing cash flows.
 */
const INCOME_KINDS: Record<string, LedgerKind> = {
  FUNDING_FEE: 'funding', REALIZED_PNL: 'realized', COMMISSION: 'fee', INSURANCE_CLEAR: 'fee', COMMISSION_REBATE: 'fee', API_REBATE: 'fee',
};
const INCOME_LIMIT = 1000;
/** Requests one ledger read may make: a full page halves its window, so this bounds a window with very many rows. */
const INCOME_REQUESTS = 64;

type Mode = 'one-way' | 'hedge';
interface Endpoint { host: string; path: string; method: 'GET' | 'POST' | 'DELETE' }
function endpoints(accountMode: string) {
  const portfolio = accountMode === 'portfolio-margin';
  const host = portfolio ? 'https://papi.binance.com' : 'https://fapi.binance.com', prefix = portfolio ? '/papi/v1/um' : '/fapi/v1';
  const at = (path: string, method: Endpoint['method'] = 'GET', base = host): Endpoint => ({ host: base, path, method });
  return {
    identity: at('/api/v3/account', 'GET', SPOT_HOST),
    permissions: at('/sapi/v1/account/apiRestrictions', 'GET', SPOT_HOST),
    config: at(`${prefix}/accountConfig`),
    symbolConfig: at(`${prefix}/symbolConfig`),
    brackets: at(`${prefix}/leverageBracket`),
    leverage: at(`${prefix}/leverage`, 'POST'),
    account: at(portfolio ? '/papi/v1/account' : '/fapi/v3/account'),
    balance: at('/papi/v1/balance'),
    positions: at(portfolio ? `${prefix}/positionRisk` : '/fapi/v3/positionRisk'),
    openOrders: at(`${prefix}/openOrders`),
    openAlgoOrders: at(portfolio ? `${prefix}/algo/openAlgoOrders` : '/fapi/v1/openAlgoOrders'),
    place: at(`${prefix}/order`, 'POST'),
    query: at(`${prefix}/order`),
    cancel: at(`${prefix}/order`, 'DELETE'),
    income: at(`${prefix}/income`),
  };
}

const GATEWAY_UNCERTAIN_STATUS = new Set([403, 408, 418, 429]);
type Failure = { kind: 'timestamp' | 'not-found' | 'rejected' | 'unknown'; message: string; code?: number };
function classify(reply: HttpReply): Failure | null {
  const data = reply.data;
  const coded = data !== null && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, 'code');
  if (reply.status >= 200 && reply.status < 300 && !coded) return null;
  const raw = coded ? (data as { code: unknown }).code : undefined, code = Number.isSafeInteger(raw) ? raw as number : undefined;
  const detail = coded && typeof (data as { msg?: unknown }).msg === 'string' ? `：${(data as { msg: string }).msg.slice(0, 120)}` : '';
  const message = `Binance HTTP ${reply.status}${code === undefined ? '' : ` 错误码 ${code}`}${detail}`;
  if (reply.status >= 500 || GATEWAY_UNCERTAIN_STATUS.has(reply.status) || code === undefined) return { kind: 'unknown', message };
  if (code === TIMESTAMP_CODE) return { kind: 'timestamp', message };
  if (code === NOT_FOUND_CODE) return { kind: 'not-found', message };
  return { kind: KNOWN_REJECTIONS.has(code) ? 'rejected' : 'unknown', message, code };
}

interface RuleCatalog { instruments: Map<string, Instrument>; failures: Map<string, unknown>; bySymbol: Map<string, unknown[]>; expiresAt: number }
/** Waits for a read another caller started, but no longer than this caller's own signal allows. */
function untilAborted<T>(flight: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new VenueError('read-failed', 'Binance 合约目录读取已取消'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    flight.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

const MULTIPLIER_CRYPTO_SYMBOL = /^(?:10{3,7}|1M)[A-Z0-9]{1,16}USDT$/;

export function createBinanceConnector(options: BinanceConnectorOptions): VenueConnector {
  const MAX_CACHED_RULES = 256;
  const nativeSpreads = options.nativeSpreads === true;
  const wireSymbol = (symbol: string) => nativeSpreads ? binanceSymbol(symbol) : symbol;
  const wireLimit = (symbol: string, price: string) => wireSymbol(symbol) === symbol ? price : mul(price, PEPE_SIZE);
  function unitPrice(symbol: string, price: string) {
    if (wireSymbol(symbol) === symbol) return price;
    try { return perPepe(price); }
    catch { throw new ShapeError('Binance 1000PEPE 单价无法精确换算'); }
  }
  const allowMultiplierCrypto = options.allowMultiplierCrypto === true;
  const allowTradfiPerpetual = options.allowTradfiPerpetual === true;
  const isMultiplierCrypto = (symbol: string): boolean => allowMultiplierCrypto && MULTIPLIER_CRYPTO_SYMBOL.test(symbol);
  const isExtraTradfi = (symbol: string): boolean => allowTradfiPerpetual && /^[A-Z0-9]{2,16}USDT$/.test(symbol);
  const canRead = (symbol: string): boolean => isBookSymbol('binance', symbol, nativeSpreads) || isMultiplierCrypto(symbol) || isExtraTradfi(symbol);
  const canOrder = (symbol: string): boolean => isOrderSymbol('binance', symbol, nativeSpreads) || isMultiplierCrypto(symbol) || isExtraTradfi(symbol);
  const pinnedReadSymbols = new Set<string>(VENUE_READ_SYMBOLS.binance);
  const knownDynamicSymbols: string[] = [];
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? 10_000, ruleTtlMs = options.ruleTtlMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 20_000) throw new Error('Binance 连接器单次请求超时须在 100–20000 毫秒之间');
  let offset = 0;
  const rules = new Map<string, { instrument: Instrument; expiresAt: number }>();
  let ruleFlight: { read: Promise<RuleCatalog>; owner: AbortSignal } | null = null;
  let catalogCache: { bySymbol: Map<string, unknown[]>; expiresAt: number } | null = null;
  const identities = new Map<string, { uid: string; at: number; apiKey: string }>();
  const modes = new Map<string, { mode: Mode; at: number; apiKey: string }>();
  const bindingKey = (binding: AccountBinding): string => `${accountKey(binding)}:${binding.credentialVersion}:${binding.accountMode}`;

  function credentialsOf(binding: AccountBinding, mutation: boolean): LiveCredentials {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== 'binance' || binding.environment !== 'mainnet') fail('Binance 实盘连接器只接受 mainnet 的 Binance 账户');
    if (binding.accountMode !== 'standard' && binding.accountMode !== 'portfolio-margin') fail(`Binance 账户模式 ${binding.accountMode} 无效`);
    let credentials: LiveCredentials;
    try { credentials = options.credentials(binding); } catch (error) { return fail(`Binance 凭据不可用：${describe(error)}`); }
    if (!validCredentials(credentials)) fail('Binance 凭据不完整或格式无效');
    return credentials;
  }

  async function syncClock(signal: AbortSignal): Promise<void> {
    const before = now();
    const reply = await exchange(fetchImpl, timeoutMs, { url: `${PUBLIC_HOST}/fapi/v1/time`, method: 'GET', maxBytes: 4096 }, { signal });
    const after = now(), serverTime = record(reply.data, '服务器时间').serverTime;
    if (classify(reply) || !Number.isSafeInteger(serverTime) || after - before > 5_000) throw new VenueError('read-failed', 'Binance 服务器时间读取失败');
    const next = Math.round((serverTime as number) - (before + after) / 2);
    if (Math.abs(next) > MAX_CLOCK_OFFSET_MS) throw new VenueError('read-failed', `本机时钟与 Binance 相差 ${next} 毫秒，超过上限`);
    offset = next;
  }

  /** Public reads; a refusal or unknown answer is a read failure. */
  async function publicRead(path: string, params: Record<string, string>, signal: AbortSignal, maxBytes?: number): Promise<unknown> {
    const query = new URLSearchParams(params).toString();
    const reply = await exchange(fetchImpl, timeoutMs, { url: `${PUBLIC_HOST}${path}${query ? `?${query}` : ''}`, method: 'GET', maxBytes }, { signal });
    const failure = classify(reply);
    if (failure) throw new VenueError('read-failed', failure.message);
    return reply.data;
  }

  /**
   * Signed request. A timestamp refusal proves the request did not execute, so it is sent once more with the same
   * parameters (the same client id) after a clock sync; beforeSend runs again right before the second transmission.
   * Returns null only for the venue's "no such order" answer to a read.
   */
  async function signed(binding: AccountBinding, endpoint: Endpoint, params: Record<string, string>,
    { signal, beforeSend, beforeClockRetry }: { signal: AbortSignal; beforeSend?: () => void; beforeClockRetry?: () => Promise<void> }): Promise<unknown> {
    const mutation = endpoint.method !== 'GET';
    const credentials = { ...credentialsOf(binding, mutation) };
    const checkSigner = () => {
      const current = credentialsOf(binding, mutation);
      if (!sameLiveCredentials(current, credentials)) {
        throw new VenueError(mutation ? 'not-sent' : 'read-failed', 'Binance 校时期间凭据已变更');
      }
    };
    const guard = () => {
      beforeSend?.();
      checkSigner();
    };
    const allowedEcho = {
      clientOrderId: params.newClientOrderId ?? params.origClientOrderId,
      symbol: params.symbol,
    };
    for (let attempt = 0; ; attempt++) {
      let request;
      try {
        if (!mutation && attempt > 0) checkSigner();
        const signedQuery = binanceSignedQuery({ apiKey: credentials.apiKey, apiSecret: credentials.apiSecret }, params, { timestamp: String(now() + offset), recvWindow: RECV_WINDOW });
        request = { url: `${endpoint.host}${endpoint.path}?${signedQuery.query}`, method: endpoint.method, headers: { ...signedQuery.headers } };
      } catch (error) { // A resend follows a refusal of the first transmission, so that refusal is the answer.
        if (error instanceof VenueError && !mutation) throw error;
        throw new VenueError(!mutation ? 'read-failed' : attempt > 0 ? 'rejected' : 'not-sent', `Binance 请求签名失败：${describe(error)}`); }
      let reply: HttpReply;
      try { reply = await exchange(fetchImpl, timeoutMs, request, { signal, ...(mutation ? { beforeSend: guard } : {}) }); }
      catch (error) {
        // The first transmission was already refused; a retry stopped before sending leaves that refusal as the answer.
        if (attempt > 0 && error instanceof VenueError && error.kind === 'not-sent') {
          throw new VenueError('rejected', `Binance 时间戳被拒后未重发：${error.message}`, error.reasonCode ? { reasonCode: error.reasonCode } : undefined);
        }
        throw error;
      }
      const failure = classify(reply);
      if (!failure) {
        if (!mutation && reply.data === null) throw new VenueError('read-failed', 'Binance 读取成功但应答为空，无法确认结果');
        return reply.data;
      }
      if (failure.kind === 'timestamp' && attempt === 0) {
        if (mutation && !isPlainCodeMsgRefusal(reply.data, allowedEcho)) {
          throw new VenueError('uncertain', 'Binance 时间戳拒单回报与委托信息冲突');
        }
        // The refused request did not execute. A failed sync leaves that refusal as the answer.
        try { await syncClock(signal); } catch (error) { throw new VenueError(mutation ? 'rejected' : 'read-failed', `${failure.message}；时钟同步失败：${describe(error)}`); }
        await beforeClockRetry?.();
        continue;
      }
      if (failure.kind === 'not-found' && reply.status === 400 && !mutation && isPlainCodeMsgRefusal(reply.data, allowedEcho)) return null;
      // USD-M -5021 is conclusive only for the FOK request itself. A 5xx
      // response or an echo with conflicting order evidence remains uncertain.
      const fokRejected = reply.status === 400 && endpoint.method === 'POST' && params.timeInForce === 'FOK' && failure.code === -5021;
      if (mutation && (failure.kind === 'rejected' || failure.kind === 'timestamp' || fokRejected)) {
        // 只认纯拒单应答。夹带订单号、成交信息或其他订单的标识时，仍须按原号核对（L039）。
        if (!isPlainCodeMsgRefusal(reply.data, allowedEcho)) {
          throw new VenueError('uncertain', 'Binance 拒单回报与委托信息冲突');
        }
        if (failure.kind === 'rejected' && failure.code === -4061) {
          modes.delete(bindingKey(binding));
        }
        const priceMoved = fokRejected || endpoint.method === 'POST' && failure.kind === 'rejected' && (failure.code === -4016 || failure.code === -4024);
        const positionLimit = reply.status === 400 && failure.code === -2027 && endpoint.method === 'POST'
          && endpoint.path.endsWith('/order') && !!params.newClientOrderId;
        throw new VenueError('rejected', failure.message, positionLimit ? { reasonCode: 'binance_position_limit' }
          : priceMoved ? { reasonCode: 'price_moved' } : undefined);
      }
      throw new VenueError(mutation ? 'uncertain' : 'read-failed', failure.message);
    }
  }

  async function readMode(binding: AccountBinding, signal: AbortSignal): Promise<Mode> {
    const config = record(await signed(binding, endpoints(binding.accountMode).config, {}, { signal }), '账户配置');
    if (typeof config.dualSidePosition !== 'boolean') throw new ShapeError('持仓模式缺失');
    const mode: Mode = config.dualSidePosition ? 'hedge' : 'one-way';
    modes.set(bindingKey(binding), { mode, at: now(), apiKey: credentialsOf(binding, false).apiKey });
    return mode;
  }
  async function readIdentity(binding: AccountBinding, signal: AbortSignal): Promise<string> {
    const key = bindingKey(binding), apiKey = credentialsOf(binding, false).apiKey, cached = identities.get(key), time = now();
    if (cached && cached.apiKey === apiKey && time >= cached.at && time - cached.at < IDENTITY_TTL_MS) return cached.uid;
    const account = record(await signed(binding, endpoints(binding.accountMode).identity, { omitZeroBalances: 'true' }, { signal }), '账户身份');
    const uid = identifier(account.uid, 'Binance UID');
    if (!/^[1-9]\d{0,39}$/.test(uid)) throw new ShapeError('Binance UID 无效');
    identities.set(key, { uid, at: now(), apiKey });
    return uid;
  }

  /** Every malformed or mismatched answer to a write is uncertain: the venue answered, but not in a way that settles anything. */
  function orderReport(value: unknown, request: OrderRequest, kind: 'uncertain' | 'read-failed', remoteId?: string | null, positionMode?: Mode): OrderReport {
    try {
      const row = record(value, '委托回报');
      // Binance assigns order IDs per symbol. Another symbol's row says nothing about this ID's owner.
      if (row.symbol !== wireSymbol(request.symbol)) throw new ShapeError('委托回报合约与请求不一致');
      const id = checkedOrderId(row.orderId, remoteId);
      checkOrderOwner(id, row.clientOrderId, remoteId, request.clientOrderId, kind, CLIENT_ID);
      if (row.clientOrderId !== request.clientOrderId) throw new ShapeError('委托回报的客户订单号与请求不一致');
      const side = row.side === 'BUY' ? 'buy' : row.side === 'SELL' ? 'sell' : null;
      if (side !== request.side) throw new ShapeError('委托回报方向与请求不一致');
      if (row.type !== (request.type === 'market' ? 'MARKET' : 'LIMIT')) throw new ShapeError('委托回报类型与请求不一致');
      if (request.type === 'limit') {
        if (row.timeInForce !== timeInForceOf(request) || request.limitPrice === null || cmp(amount(row.price, '委托价格'), wireLimit(request.symbol, request.limitPrice)) !== 0) throw new ShapeError('委托回报的价格或有效方式与请求不一致');
      }
      if (positionMode !== undefined && positionMode !== (row.positionSide === 'BOTH' ? 'one-way' : 'hedge')) throw new ShapeError('委托回报持仓模式与原委托不一致');
      if (row.positionSide === 'BOTH') { if (row.reduceOnly !== request.reduceOnly) throw new ShapeError('委托回报只减仓标记与请求不一致'); }
      else if (row.positionSide === 'LONG' || row.positionSide === 'SHORT') {
        if (row.positionSide !== (request.positionSide === 'long' ? 'LONG' : 'SHORT') || hedgeClose(request.side, request.positionSide) !== request.reduceOnly) throw new ShapeError('委托回报仓位方向与请求不一致');
      } else throw new ShapeError('委托回报仓位方向无效');
      const quantity = amount(row.origQty, '委托数量'), filledQuantity = amount(row.executedQty, '成交数量', 'nonnegative');
      if (cmp(quantity, request.quantity) !== 0 || cmp(filledQuantity, quantity) > 0) throw new ShapeError('委托回报数量无效');
      const status = typeof row.status === 'string' ? TERMINAL[row.status] ?? WORKING[row.status] : undefined;
      if (!status) throw new ShapeError(`委托状态 ${String(row.status).slice(0, 32)} 无法识别`);
      if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) throw new ShapeError('全部成交的委托成交数量不足');
      const averagePrice = isZero(filledQuantity) ? null : optionalPrice(row.avgPrice, '成交均价');
      if (!isZero(filledQuantity) && averagePrice === null) throw new ShapeError('有成交但没有成交均价');
      return {
        clientOrderId: request.clientOrderId, remoteId: id, symbol: request.symbol, side, quantity, filledQuantity,
        averagePrice: averagePrice === null ? null : unitPrice(request.symbol, averagePrice),
        status, terminal: Object.hasOwn(TERMINAL, row.status as string), updatedAt: millis(firstTimestamp(row.updateTime, row.time), '委托更新时间'),
        // EXPIRED_IN_MATCH 是自成交保护，普通 IOC 到期为 EXPIRED。
        ...(row.status === 'EXPIRED_IN_MATCH' && isZero(filledQuantity) ? { reasonCode: 'non_ioc' as const } : {}),
      };
    } catch (error) {
      if (error instanceof ShapeError) throw new VenueError(kind, `Binance 委托回报无法使用：${error.message}`);
      throw error;
    }
  }
  /** Wraps a read whose answer is parsed here: a malformed answer is a read failure, never a thrown shape error. */
  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Binance 应答无法使用：${error.message}`);
      throw error;
    }
  }

  function forgetDynamicSymbol(symbol: string): void {
    const index = knownDynamicSymbols.indexOf(symbol);
    if (index >= 0) knownDynamicSymbols.splice(index, 1);
  }

  function rememberDynamicSymbol(symbol: string): void {
    if (pinnedReadSymbols.has(symbol)) return;
    forgetDynamicSymbol(symbol);
    knownDynamicSymbols.push(symbol);
    const dynamicCap = Math.max(0, MAX_CACHED_RULES - pinnedReadSymbols.size);
    while (knownDynamicSymbols.length > dynamicCap) knownDynamicSymbols.shift();
  }

  function indexSymbols(info: unknown): Map<string, unknown[]> {
    const bySymbol = new Map<string, unknown[]>();
    for (const row of list(record(info, '合约目录').symbols, '合约目录')) {
      const name = (row as { symbol?: unknown })?.symbol;
      if (typeof name === 'string') {
        const group = bySymbol.get(name);
        if (group) group.push(row);
        else bySymbol.set(name, [row]);
      }
    }
    return bySymbol;
  }

  function storeCatalogSymbol(bySymbol: Map<string, unknown[]>, symbol: string, expiresAt: number, loaded?: RuleCatalog): Instrument {
    try {
      const instrument = parseInstrument(bySymbol, symbol);
      rememberDynamicSymbol(symbol);
      loaded?.instruments.set(symbol, instrument);
      cacheBounded(rules, symbol, { instrument, expiresAt }, now(), pinnedReadSymbols, MAX_CACHED_RULES);
      return instrument;
    } catch (error) {
      rules.delete(symbol);
      forgetDynamicSymbol(symbol);
      loaded?.failures.set(symbol, error);
      throw error;
    }
  }

  /**
   * One exchangeInfo answer lists every contract, so one read serves all readable symbols and callers arriving while it
   * is in flight wait for it. A symbol whose rules do not parse is not cached: its next read asks the venue again.
   */
  function loadRules(signal: AbortSignal): Promise<RuleCatalog> {
    const flight = (async (): Promise<RuleCatalog> => {
      const info = await publicRead('/fapi/v1/exchangeInfo', {}, signal, 16 * 1024 * 1024);
      const bySymbol = indexSymbols(info);
      const expiresAt = now() + ruleTtlMs;
      const loaded: RuleCatalog = { instruments: new Map(), failures: new Map(), bySymbol, expiresAt };
      catalogCache = { bySymbol, expiresAt };
      for (const symbol of [...pinnedReadSymbols, ...knownDynamicSymbols]) {
        try { storeCatalogSymbol(bySymbol, symbol, expiresAt, loaded); } catch { /* Recorded on loaded.failures. */ }
      }
      return loaded;
    })();
    const current = { read: flight, owner: signal };
    ruleFlight = current;
    const clear = (): void => { if (ruleFlight === current) ruleFlight = null; };
    flight.then(clear, clear);
    return flight;
  }

  async function readCatalog(signal: AbortSignal): Promise<Map<string, unknown[]>> {
    for (;;) {
      const time = now();
      if (catalogCache && time >= catalogCache.expiresAt - ruleTtlMs && time < catalogCache.expiresAt) return catalogCache.bySymbol;
      const joined = ruleFlight;
      let loaded: RuleCatalog;
      try { loaded = joined ? await untilAborted(joined.read, signal) : await loadRules(signal); }
      catch (error) {
        if (joined?.owner.aborted && !signal.aborted) continue;
        throw error;
      }
      return loaded.bySymbol;
    }
  }

  function parseInstrument(bySymbol: Map<string, unknown[]>, symbol: string): Instrument {
    const rawSymbol = wireSymbol(symbol);
    const scaled = rawSymbol !== symbol;
    if (scaled && bySymbol.has(symbol)) throw new ShapeError('Binance PEPE 合约名称冲突');
    const matches = bySymbol.get(rawSymbol) ?? [];
    if (matches.length !== 1) throw new ShapeError(`合约目录里没有唯一的 ${symbol}`);
    const row = record(matches[0], '合约');
    const base = rawSymbol.slice(0, -4);
    if (isDedicatedCommodityBase(base) && row.baseAsset !== base) throw new ShapeError(`${symbol} 的商品数量单位不符`);
    const isNative = isNativeSymbol(symbol) || isMultiplierCrypto(symbol) || isExtraTradfi(symbol);
    let assetClass: 'crypto' | 'equity' | undefined;
    if (isNative) {
      const allStringSubTypes = Array.isArray(row.underlyingSubType) && row.underlyingSubType.every(value => typeof value === 'string');
      const subTypes = allStringSubTypes
        ? (row.underlyingSubType as string[]).map(value => value.toLowerCase())
        : [];
      const noPreMarket = allStringSubTypes
        && subTypes.every(value => !/pre.?launch|pre.?market|pre.?ipo/i.test(value));
      const validDelivery = row.deliveryDate === 4_133_404_800_000 || row.deliveryDate === '4133404800000';
      const isCrypto = row.baseAsset === base
        && row.contractType === 'PERPETUAL'
        && row.underlyingType === 'COIN'
        && noPreMarket
        && subTypes.every(value => !['stock', 'etf', 'commodities', 'commodity', 'forex', 'index', 'indices', 'tradfi'].includes(value))
        && validDelivery;
      const isVerifiedEquity = (verifiedEquityBase('binance', symbol) === base || allowTradfiPerpetual)
        && row.baseAsset === base
        && row.contractType === 'TRADIFI_PERPETUAL'
        && ['EQUITY', 'HK_EQUITY', 'KR_EQUITY', 'CN_EQUITY'].includes(String(row.underlyingType))
        && noPreMarket
        && subTypes.every(value => !['commodities', 'commodity', 'forex', 'index', 'indices'].includes(value))
        && validDelivery;
      if (!isCrypto && (scaled || !isVerifiedEquity)) {
        throw new ShapeError(`${symbol} 基础币或永续合约身份不符`);
      }
      assetClass = isVerifiedEquity ? 'equity' : 'crypto';
    }
    if (row.status !== 'TRADING' || !['PERPETUAL', 'TRADIFI_PERPETUAL'].includes(row.contractType as string) || row.quoteAsset !== 'USDT' || row.marginAsset !== 'USDT') throw new ShapeError(`${symbol} 当前不可交易或不是 USDT 永续`);
    const orderTypes = list(row.orderTypes, '委托类型'), timeInForce = list(row.timeInForce, '有效方式');
    if (!orderTypes.includes('LIMIT') || !orderTypes.includes('MARKET') || !timeInForce.includes('GTC') || !timeInForce.includes('IOC')) throw new ShapeError(`${symbol} 不支持限价、市价或 IOC/GTC`);
    const filters = list(row.filters, '交易规则', 50);
    const filter = (name: string): Record<string, unknown> => {
      const found = filters.filter(item => (item as { filterType?: unknown })?.filterType === name);
      if (found.length !== 1) throw new ShapeError(`${symbol} 缺少 ${name}`);
      return record(found[0], name);
    };
    const price = filter('PRICE_FILTER'), lot = filter('LOT_SIZE'), market = filter('MARKET_LOT_SIZE'), notional = filter('MIN_NOTIONAL');
    const quantityStep = amount(lot.stepSize, '数量步长');
    // One step serves both order types, so a split sized for one fits the other.
    if (cmp(amount(market.stepSize, '市价数量步长'), quantityStep) !== 0) throw new ShapeError(`${symbol} 市价单与限价单数量步长不同`);
    const lotMin = amount(lot.minQty, '最小数量'), marketMin = amount(market.minQty, '市价最小数量');
    const fields = {
      tickSize: unitPrice(symbol, amount(price.tickSize, '价格步长')), quantityStep, minQuantity: cmp(marketMin, lotMin) > 0 ? marketMin : lotMin,
      maxQuantity: amount(lot.maxQty, '最大数量'), maxMarketQuantity: amount(market.maxQty, '市价最大数量'), minNotional: amount(notional.notional, '最小名义金额', 'nonnegative'),
    };
    const catalogVersion = `bn-${createHash('sha256').update(JSON.stringify(assetClass ? [assetClass, row.contractType, fields] : [row.contractType, fields])).digest('hex').slice(0, 16)}`;
    return { venue: 'binance', symbol, kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: scaled ? PEPE_SIZE : '1', ...fields,
      catalogVersion: scaled ? 'pepe-' + catalogVersion : catalogVersion, ...(timeInForce.includes('FOK') ? { supportsFok: true as const } : {}), ...(assetClass ? { assetClass } : {}) };
  }

  function checkOrder(request: OrderRequest): void {
    const refuse = (message: string): never => { throw new VenueError('not-sent', `Binance 委托未发送：${message}`); };
    if (!canOrder(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
    if (!CLIENT_ID.test(request.clientOrderId)) refuse('客户订单号格式无效');
    try { amount(request.quantity, '数量'); if (request.limitPrice !== null) amount(request.limitPrice, '限价'); } catch { refuse('数量或价格无效'); }
    if (request.timeInForce === 'fok' && request.type !== 'limit') refuse('FOK 必须指定限价');
    if (request.type === 'market' && (request.limitPrice !== null || request.timeInForce === 'gtc')) refuse('市价单不带限价，只能 IOC');
    if (request.type === 'limit' && request.limitPrice === null) refuse('限价单缺少价格');
    if (request.type === 'market' && request.timeInForce === 'gtx') refuse('市价单不能只挂单');
  }
  const orderParams = (request: OrderRequest, remoteId?: string | null): Record<string, string> =>
    remoteId == null ? { symbol: wireSymbol(request.symbol), origClientOrderId: request.clientOrderId } : { symbol: wireSymbol(request.symbol), orderId: remoteId };

  const capabilities: ConnectorCapabilities = {
    transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 36, postOnly: true,
    // The venue accepts a request only while its timestamp is within recvWindow (5 s) of its own clock and at most 1 s
    // ahead of it, so a request stops being accepted at most 6 s after it was signed; 10 s leaves room for scheduling.
    requestValidityMs: 10_000,
  };

  function leverageNumber(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1000) throw new ShapeError('杠杆倍数无效');
    return value;
  }
  function tierAmount(value: unknown, name: string): string {
    return amount(Number.isSafeInteger(value) ? String(value) : value, name, 'nonnegative');
  }
  function symbolRow(raw: unknown, symbol: string) {
    const rows = Array.isArray(raw) ? raw : [raw];
    const row = record(rows[0], '合约杠杆');
    if (rows.length !== 1 || row.symbol !== wireSymbol(symbol)) throw new ShapeError('合约杠杆与请求不一致');
    return row;
  }
  async function leverageConfig(binding: AccountBinding, symbol: string, signal: AbortSignal) {
    if (!nativeSpreads || !isNativeSymbol(symbol)) throw new ShapeError('只能读取原生跨所合约的杠杆');
    const [uid, raw] = await Promise.all([
      readIdentity(binding, signal),
      signed(binding, endpoints(binding.accountMode).symbolConfig, { symbol: wireSymbol(symbol) }, { signal }),
    ]);
    if (uid !== binding.accountId) throw new ShapeError('账户身份不符');
    const row = symbolRow(raw, symbol);
    if (row.marginType !== 'CROSSED' && row.marginType !== 'ISOLATED') throw new ShapeError('保证金模式无效');
    return { leverage: leverageNumber(row.leverage), maxNotional: tierAmount(row.maxNotionalValue, '最大名义额'), isolated: row.marginType === 'ISOLATED' };
  }
  const binanceLeverage: BinanceLeverage = {
    read: (binding, symbol, { signal }) => reading(async () => {
      if (!isNativeSymbol(symbol)) throw new ShapeError('原生跨所合约无效');
      const [config, mark] = await Promise.all([
        leverageConfig(binding, symbol, signal),
        publicRead('/fapi/v1/premiumIndex', { symbol: wireSymbol(symbol) }, signal),
      ]);
      const row = symbolRow(mark, symbol);
      const age = now() + offset - millis(row.time, '标记价格时间');
      if (age < -2000 || age > 10_000) throw new ShapeError('标记价格已失效');
      return { ...config, markPrice: unitPrice(symbol, amount(row.markPrice, '标记价格')) };
    }),
    tiers: (binding, symbol, { signal }) => reading(async () => {
      if (!isNativeSymbol(symbol)) throw new ShapeError('原生跨所合约无效');
      const raw = await signed(binding, endpoints(binding.accountMode).brackets, { symbol: wireSymbol(symbol) }, { signal });
      const rows = list(symbolRow(raw, symbol).brackets, '杠杆档位', 256);
      if (!rows.length) throw new ShapeError('杠杆档位为空');
      let previous = '0', previousLeverage = Infinity;
      // These are the account-specific caps. Do not multiply by notionalCoef again.
      return rows.map((item, index) => {
        const row = record(item, '杠杆档位');
        const cap = tierAmount(row.notionalCap, '档位上限'), leverage = leverageNumber(row.initialLeverage);
        if (row.bracket !== index + 1 || cmp(tierAmount(row.notionalFloor, '档位下限'), previous) !== 0 ||
            cmp(cap, previous) <= 0 || leverage > previousLeverage) throw new ShapeError('杠杆档位不连续');
        previous = cap;
        previousLeverage = leverage;
        return { cap, leverage };
      });
    }),
    async lower(binding, symbol, expected, target, { signal, beforeSend }) {
      if (!nativeSpreads || !isNativeSymbol(symbol) || !Number.isSafeInteger(target) || target < 1 || target >= expected.leverage) {
        throw new VenueError('not-sent', 'Binance 降杠杆目标无效');
      }
      const signer = { ...credentialsOf(binding, true) };
      const checkCurrent = async () => {
        const current = await reading(() => leverageConfig(binding, symbol, signal)).catch(() => {
          throw new VenueError('not-sent', 'Binance 调档前未能核实账户和当前杠杆');
        });
        if (current.leverage !== expected.leverage || current.isolated !== expected.isolated || cmp(current.maxNotional, expected.maxNotional) !== 0
            || !sameLiveCredentials(signer, credentialsOf(binding, true))) throw new VenueError('not-sent', 'Binance 杠杆、限额或账户已变化，未调档');
      };
      await checkCurrent();
      // The executor always observes the effective limit via a new signed read, even on a lost response.
      await signed(binding, endpoints(binding.accountMode).leverage, { symbol: wireSymbol(symbol), leverage: String(target) }, { signal, beforeSend, beforeClockRetry: checkCurrent });
    },
  };

  const connector: VenueConnector = {
    ...(nativeSpreads ? { binanceLeverage } : {}),
    venue: 'binance',
    capabilities,

    pnlPositions: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<PnlSnapshot> => {
      if (symbols.length === 0 || symbols.some(symbol => !VENUE_EXECUTION_SYMBOLS.binance.includes(symbol))) throw new VenueError('read-failed', '盈亏持仓的合约无效');
      const routes = endpoints(binding.accountMode), accountId = await readIdentity(binding, signal), positions: PnlPosition[] = [];
      for (const symbol of symbols) {
        const seen = new Set<string>();
        for (const item of list(await signed(binding, routes.positions, { symbol }, { signal }), '持仓', 20)) {
          const row = record(item, '持仓');
          if (row.symbol !== symbol || (Object.hasOwn(row, 'marginAsset') && row.marginAsset !== 'USDT')) throw new ShapeError('持仓合约或保证金币种与请求不一致');
          const positionSide = row.positionSide;
          if ((positionSide !== 'BOTH' && positionSide !== 'LONG' && positionSide !== 'SHORT') || seen.has(positionSide)) throw new ShapeError('持仓方向无效或重复');
          seen.add(positionSide);
          const signedAmount = amount(row.positionAmt, '持仓数量', 'any');
          if (isZero(signedAmount)) continue;
          const long = cmp(signedAmount, '0') > 0;
          if ((positionSide === 'LONG' && !long) || (positionSide === 'SHORT' && long)) throw new ShapeError('持仓数量符号与方向不一致');
          positions.push({ symbol, side: long ? 'long' : 'short', quantity: long ? signedAmount : sub('0', signedAmount), entryPrice: optionalPrice(row.entryPrice, '开仓均价'),
            markPrice: optionalPrice(row.markPrice, '标记价格'), unrealizedPnl: amount(row.unRealizedProfit, '未实现盈亏', 'any') });
        }
      }
      return { venue: 'binance', accountId, positions, receivedAt: now() };
    }),

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      if (!nativeSpreads) throw new VenueError('read-failed', '未启用原生跨所持仓读取');
      const restricted = symbols !== undefined;
      let wantedSet: Set<string> | null = null;
      if (restricted) {
        if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol) && !isMultiplierCrypto(symbol))) throw new VenueError('read-failed', '原生持仓的合约无效');
        wantedSet = new Set(symbols.map(wireSymbol));
        if (wantedSet.size !== new Set(symbols).size) throw new ShapeError('不能混用 Binance PEPE 的两种数量单位');
      }
      const routes = endpoints(binding.accountMode);
      const [accountId, rawRows] = await Promise.all([readIdentity(binding, signal), signed(binding, routes.positions, {}, { signal })]);
      const seen = new Set<string>();
      const matched: (NativePositionRow & { rawSymbol: string })[] = [];
      for (const item of list(rawRows, '持仓')) {
        const row = record(item, '持仓');
        const rawSymbol = typeof row.symbol === 'string' ? row.symbol : '';
        if (wantedSet) {
          if (!wantedSet.has(rawSymbol)) continue;
        } else {
          if (!rawSymbol.endsWith('USDT')) continue;
          const rawBase = rawSymbol.slice(0, -4);
          if (!rawBase || rawBase === 'USDT' || isDedicatedCommodityBase(rawBase)) continue;
        }
        if ((binding.accountMode === 'standard' && row.marginAsset !== 'USDT') || (Object.hasOwn(row, 'marginAsset') && row.marginAsset !== 'USDT')) {
          throw new ShapeError('持仓合约或保证金币种与请求不一致');
        }
        const positionSide = row.positionSide;
        if (positionSide !== 'BOTH' && positionSide !== 'LONG' && positionSide !== 'SHORT') throw new ShapeError('持仓方向无效');
        const dedupKey = `${rawSymbol}:${positionSide}`;
        if (seen.has(dedupKey)) throw new ShapeError('持仓记录重复');
        seen.add(dedupKey);
        const signedAmount = amount(row.positionAmt, '持仓数量', 'any');
        if (isZero(signedAmount)) continue;
        const long = cmp(signedAmount, '0') > 0;
        if ((positionSide === 'LONG' && !long) || (positionSide === 'SHORT' && long)) throw new ShapeError('持仓数量符号与方向不一致');
        const quantity = long ? signedAmount : sub('0', signedAmount);
        const markPrice = optionalPositiveCash(row.markPrice, '标记价格');
        const rawNotional = optionalCash(row.notional, '持仓名义价值');
        const absNotional = rawNotional === null ? null : cmp(rawNotional, '0') < 0 ? sub('0', rawNotional) : rawNotional;
        const notional = absNotional !== null && !isZero(absNotional) ? absNotional : (markPrice ? mul(quantity, markPrice) : null);
        const rawMargin = typeof row.marginType === 'string' ? row.marginType.toLowerCase() : '';
        const marginMode: 'cross' | 'isolated' | null = binding.accountMode === 'portfolio-margin'
          ? (rawMargin === 'isolated' ? 'isolated' : 'cross')
          : (rawMargin === 'cross' || rawMargin === 'crossed' ? 'cross' : rawMargin === 'isolated' ? 'isolated' : typeof row.isolated === 'boolean' ? (row.isolated ? 'isolated' : 'cross') : null);
        matched.push({
          rawSymbol, symbol: rawSymbol, side: long ? 'long' : 'short', quantity, contracts: quantity, contractSize: '1',
          entryPrice: optionalPositiveCash(row.entryPrice, '开仓均价'), markPrice, notional,
          unrealizedPnl: optionalCash(row.unRealizedProfit, '未实现盈亏'),
          leverage: optionalPositiveCash(row.leverage, '杠杆倍数'),
          liquidationPrice: optionalPositiveCash(row.liquidationPrice, '强平价'),
          updatedAt: optionalMillis(row.updateTime, '持仓更新时间'),
          quoteCurrency: 'USDT', marginMode,
        });
      }
      // 原生账户与委托按份，持仓面板按基础币。显式使用原始代码的独立调用保持原口径。
      const mapPepe = !restricted || symbols.includes(PEPE_SYMBOL);
      function pepePosition(row: NativePositionRow, instrument: Instrument): NativePositionRow {
        if (instrument.assetClass !== 'crypto' || instrument.contractSize !== PEPE_SIZE) throw new ShapeError('Binance PEPE 合约面值未确认');
        const price = (value: string | null | undefined) => value == null ? null : unitPrice(PEPE_SYMBOL, value);
        return {
          ...row, symbol: PEPE_SYMBOL, venueSymbol: BINANCE_PEPE, canonicalBase: 'PEPE', assetClass: 'crypto', tradableNative: true,
          contractSize: PEPE_SIZE, quantity: mul(row.contracts, PEPE_SIZE),
          entryPrice: price(row.entryPrice), markPrice: price(row.markPrice), liquidationPrice: price(row.liquidationPrice),
        };
      }
      if (matched.length === 0) return { venue: 'binance', accountId, positions: [], receivedAt: now() };
      if (restricted) {
        const uniqueSymbols = [...new Set(matched.map(item => item.rawSymbol))];
        const instruments = new Map<string, Instrument>();
        const skippedSymbols = new Set<string>();
        await Promise.all(uniqueSymbols.map(async symbol => {
          try {
            instruments.set(symbol, await connector.instrument(mapPepe && symbol === BINANCE_PEPE ? PEPE_SYMBOL : symbol, { signal }));
          } catch (error) {
            if (mapPepe && symbol === BINANCE_PEPE) throw error;
            const msg = error instanceof Error ? error.message : '';
            if (error instanceof VenueError && error.kind === 'read-failed' && (
              msg.includes('基础币或永续合约身份不符')
              || msg.includes('当前不可交易或不是 USDT 永续')
            )) {
              skippedSymbols.add(symbol);
              return;
            }
            throw error;
          }
        }));
        const positions: NativePositionRow[] = matched
          .filter(item => !skippedSymbols.has(item.rawSymbol))
          .map(({ rawSymbol, ...row }) => mapPepe && rawSymbol === BINANCE_PEPE ? pepePosition(row, instruments.get(rawSymbol)!) : ({
            ...row, venueSymbol: rawSymbol, canonicalBase: rawSymbol.slice(0, -4), assetClass: nativePositionAssetClass(instruments.get(rawSymbol)?.assetClass), tradableNative: true,
          }));
        return { venue: 'binance', accountId, positions, receivedAt: now() };
      }
      const bySymbol = await readCatalog(signal);
      const positions: NativePositionRow[] = matched.map(({ rawSymbol, ...row }) => {
        if (rawSymbol === BINANCE_PEPE || rawSymbol === PEPE_SYMBOL) {
          if (rawSymbol === BINANCE_PEPE) {
            try { return pepePosition(row, parseInstrument(bySymbol, PEPE_SYMBOL)); }
            catch { /* 保留原始份数。单独读取该合约时仍要求核验成功。 */ }
          }
          // ADL 仍按 PEPE 查找占位行，遇到不可交易的腿立即撤下该组基线，不能当成零仓。
          return { ...row, symbol: PEPE_SYMBOL, venueSymbol: rawSymbol, canonicalBase: rawSymbol.slice(0, -4),
            assetClass: 'other', tradableNative: false };
        }
        const candidates = bySymbol.get(rawSymbol) ?? [];
        const rawMeta = candidates.length === 1 && candidates[0] && typeof candidates[0] === 'object' && !Array.isArray(candidates[0])
          ? candidates[0] as Record<string, unknown>
          : null;
        const eqTicker = verifiedEquityBase('binance', rawSymbol);
        const subTypes = Array.isArray(rawMeta?.underlyingSubType)
          ? rawMeta.underlyingSubType.map(value => typeof value === 'string' ? value.toLowerCase() : '')
          : [];
        const isExplicitCoinPerp = rawMeta?.contractType === 'PERPETUAL'
          && rawMeta?.underlyingType === 'COIN'
          && !subTypes.some(value => value === 'stock' || value === 'etf');
        const isEquity = (!isExplicitCoinPerp && Boolean(eqTicker))
          || (rawMeta?.contractType === 'TRADIFI_PERPETUAL' && ['EQUITY', 'HK_EQUITY', 'KR_EQUITY', 'CN_EQUITY'].includes(String(rawMeta?.underlyingType)))
          || subTypes.some(value => value === 'stock' || value === 'etf');
        const metaBase = typeof rawMeta?.baseAsset === 'string' && rawMeta.baseAsset.trim() ? rawMeta.baseAsset.trim().toUpperCase() : '';
        if (isEquity) {
          const canonicalBase = eqTicker ?? (metaBase || rawSymbol.slice(0, -4));
          let tradableNative = false;
          if (rawSymbol === `${canonicalBase}USDT` && isNativeSymbol(rawSymbol)) {
            try {
              tradableNative = parseInstrument(bySymbol, rawSymbol).assetClass === 'equity';
            } catch {
              tradableNative = false;
            }
          }
          return {
            ...row,
            symbol: `${canonicalBase}USDT`,
            venueSymbol: rawSymbol,
            canonicalBase,
            assetClass: 'equity',
            tradableNative,
          };
        }
        let tradableNative = false;
        if (isNativeSymbol(rawSymbol)) {
          try {
            parseInstrument(bySymbol, rawSymbol);
            tradableNative = true;
          } catch {
            tradableNative = false;
          }
        }
        if (tradableNative) {
          return {
            ...row,
            symbol: rawSymbol,
            venueSymbol: rawSymbol,
            canonicalBase: rawSymbol.slice(0, -4),
            assetClass: 'crypto',
            tradableNative: true,
          };
        }
        const canonicalBase = metaBase || rawSymbol.slice(0, -4);
        return {
          ...row,
          symbol: rawSymbol,
          venueSymbol: rawSymbol,
          canonicalBase,
          assetClass: 'other',
          tradableNative: false,
        };
      });
      return { venue: 'binance', accountId, positions, receivedAt: now() };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const routes = endpoints(binding.accountMode);
      if (binding.accountMode === 'portfolio-margin') {
        const [accountId, acctRaw, balRaw] = await Promise.all([
          readIdentity(binding, signal),
          signed(binding, routes.account, {}, { signal }),
          signed(binding, routes.balance, {}, { signal }),
        ]);
        const acct = record(acctRaw, '统一账户信息');
        const equity = optionalCash(acct.actualEquity, '账户实际权益') ?? optionalCash(acct.accountEquity, '账户权益');
        if (equity === null) throw new ShapeError('账户权益缺失');
        const rows = list(balRaw, '统一账户资产');
        const usdtRow = rows.map(item => record(item, '资产')).find(row => row.asset === 'USDT');
        const wallet = usdtRow ? optionalCash(usdtRow.totalWalletBalance, 'USDT 钱包余额') : null;
        const upl = usdtRow ? optionalCash(usdtRow.umUnrealizedPNL, 'USDT 合约未实现盈亏') : null;
        const usdtEquity = wallet !== null && upl !== null ? add(wallet, upl) : wallet;
        return {
          venue: 'binance', accountId, currency: 'USD', equity,
          available: optionalCash(acct.totalAvailableBalance, '可用余额'), walletBalance: null, unrealizedPnl: null,
          initialMargin: optionalCash(acct.accountInitialMargin, '初始保证金'), maintMargin: optionalCash(acct.accountMaintMargin, '维持保证金'),
          usdt: usdtRow ? { equity: usdtEquity, walletBalance: wallet, available: null, unrealizedPnl: upl } : null,
          receivedAt: now(),
        };
      }
      const [accountId, acctRaw] = await Promise.all([readIdentity(binding, signal), signed(binding, routes.account, {}, { signal })]);
      const acct = record(acctRaw, '合约账户信息');
      const equity = optionalCash(acct.totalMarginBalance, '保证金权益');
      if (equity === null) throw new ShapeError('保证金权益缺失');
      const multi = acct.multiAssetsMargin === true;
      const assets = Array.isArray(acct.assets) ? acct.assets.map(item => record(item, '账户资产')) : [];
      const usdtRow = multi ? assets.find(row => row.asset === 'USDT') : undefined;
      const usdt = multi && usdtRow ? {
        equity: optionalCash(usdtRow.marginBalance, 'USDT 保证金权益'),
        walletBalance: optionalCash(usdtRow.walletBalance, 'USDT 钱包余额'),
        available: optionalCash(usdtRow.availableBalance, 'USDT 可用余额'),
        unrealizedPnl: optionalCash(usdtRow.unrealizedProfit, 'USDT 未实现盈亏'),
      } : null;
      return {
        venue: 'binance', accountId, currency: multi ? 'USD' : 'USDT', equity,
        available: optionalCash(acct.availableBalance, '可用余额'),
        walletBalance: optionalCash(acct.totalWalletBalance, '钱包余额'),
        unrealizedPnl: optionalCash(acct.totalUnrealizedProfit, '未实现盈亏'),
        initialMargin: optionalCash(acct.totalInitialMargin, '初始保证金'),
        maintMargin: optionalCash(acct.totalMaintMargin, '维持保证金'),
        usdt, receivedAt: now(),
      };
    }),

    ledger: (binding: AccountBinding, symbol: string, window: { from: number; to: number }, { signal }: CallOptions) => reading(async (): Promise<LedgerEntry[]> => {
      if (!VENUE_EXECUTION_SYMBOLS.binance.includes(symbol) || !Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to) || window.from < 0 || window.to <= window.from) throw new VenueError('read-failed', '账单读取的合约或时间窗无效');
      const route = endpoints(binding.accountMode).income, entries = new Map<string, LedgerEntry>();
      let requests = 0;
      // A full page may have left rows out whatever order the venue lists them in, so it is thrown away and its window
      // read again as two halves sharing the midpoint (endTime may or may not include its own millisecond; L093), the same
      // row read twice kept once; a window of at most 2 ms that still fills a page cannot be read in full.
      const read = async (from: number, to: number): Promise<void> => {
        if (++requests > INCOME_REQUESTS) throw new ShapeError(`账单超过 ${INCOME_REQUESTS} 次请求仍未读完`);
        const rows = list(await signed(binding, route, { symbol, startTime: String(from), endTime: String(to), limit: String(INCOME_LIMIT) }, { signal }), '账单', INCOME_LIMIT);
        if (rows.length === INCOME_LIMIT) {
          if (to - from <= 2) throw new ShapeError('2 毫秒内的账单超过一页，无法读全');
          const middle = from + Math.floor((to - from) / 2);
          await read(from, middle); await read(middle, to);
          return;
        }
        for (const item of rows) {
          const row = record(item, '账单');
          if (row.symbol !== symbol) throw new ShapeError('账单合约与请求不一致');
          const time = millis(row.time, '账单时间');
          if (time < from || time > to) throw new ShapeError('账单时间超出请求时间窗');
          const type = typeof row.incomeType === 'string' && /^[A-Z_]{1,40}$/.test(row.incomeType) ? row.incomeType : null;
          const kind = type === null ? undefined : INCOME_KINDS[type];
          if (!kind) throw new ShapeError(`账单类型 ${type ?? '无效'} 无法归类，暂不计入`);
          if (row.asset !== 'USDT') throw new ShapeError(`账单币种 ${typeof row.asset === 'string' ? row.asset.slice(0, 12) : '无效'} 不是 USDT（例如 BNB 抵扣手续费），无法计入`);
          const entry: LedgerEntry = { id: `${symbol}:${type}:${identifier(row.tranId, '账单编号')}`, time, symbol, kind, amount: amount(row.income, '账单金额', 'any') };
          const previous = entries.get(entry.id);
          if (previous && (previous.time !== entry.time || cmp(previous.amount, entry.amount) !== 0)) throw new ShapeError('同一账单编号出现不同内容');
          entries.set(entry.id, entry);
        }
      };
      await read(window.from, window.to);
      return [...entries.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
    }),

    preflight: (binding: AccountBinding, { signal }: CallOptions) => reading(async () => {
      const routes = endpoints(binding.accountMode);
      const restrictions = record(await signed(binding, routes.permissions, {}, { signal }), '密钥权限');
      const problem = binancePermissionProblem(restrictions, binding.accountMode) ?? binanceIpProblem(restrictions);
      if (problem) throw new PreflightError(`Binance 密钥权限不符合要求：${problem}`);
      if (record(await signed(binding, routes.config, {}, { signal }), '账户配置').canTrade !== true) throw new PreflightError('Binance 合约账户当前不可交易');
      await readMode(binding, signal);
      const uid = await readIdentity(binding, signal);
      if (uid !== binding.accountId) throw new PreflightError(`Binance 密钥属于 UID ${maskAccountId(uid)}，与配置的账户 ${maskAccountId(binding.accountId)} 不一致`);
    }),

    instrument: (symbol: string, { signal }: CallOptions) => reading(async () => {
      if (!canRead(symbol)) throw new VenueError('read-failed', `${symbol} 不在 Binance 可读合约内`);
      for (;;) {
        const cached = rules.get(symbol), time = now();
        if (cached && time >= cached.expiresAt - ruleTtlMs && time < cached.expiresAt) return { ...cached.instrument };
        const joined = ruleFlight;
        let loaded: RuleCatalog;
        try { loaded = joined ? await untilAborted(joined.read, signal) : await loadRules(signal); }
        catch (error) {
          // The read died with the signal of the caller that started it: this one reads for itself. A refusal by the
          // venue reaches every caller waiting for it, so a rate limit is not answered with more requests.
          if (joined?.owner.aborted && !signal.aborted) continue;
          throw error;
        }
        const failure = loaded.failures.get(symbol);
        if (failure) throw failure;
        const found = loaded.instruments.get(symbol);
        if (found) return { ...found };
        return { ...storeCatalogSymbol(loaded.bySymbol, symbol, loaded.expiresAt) };
      }
    }),

    quote: (symbol: string, { signal }: CallOptions) => reading(async () => {
      if (!canRead(symbol)) throw new VenueError('read-failed', `${symbol} 不在 Binance 可读合约内`);
      return (await import('./public-books.ts')).readPublicBook('binance', symbol, signal, fetchImpl, now, timeoutMs, { allowExtraSymbol: true });
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      const startedAt = now();
      if (symbols.length === 0 || symbols.some(symbol => !canRead(symbol))) throw new VenueError('read-failed', '账户快照的合约无效');
      const routes = endpoints(binding.accountMode);
      const [accountId, mode] = await Promise.all([readIdentity(binding, signal), readMode(binding, signal)]);
      const positions: Position[] = [], openOrders: OpenOrder[] = [], positionModes: Record<string, Mode> = {};
      for (const symbol of symbols) {
        const target = wireSymbol(symbol);
        positionModes[symbol] = mode;
        // Orders before positions: an order that fills between the two reads still shows up in the later position read.
        const [ordinary, conditional] = await Promise.all([signed(binding, routes.openOrders, { symbol: target }, { signal }), signed(binding, routes.openAlgoOrders, { symbol: target }, { signal })]);
        for (const item of list(ordinary, '活动委托')) {
          const row = record(item, '活动委托');
          if (row.symbol !== target) throw new ShapeError('活动委托合约与请求不一致');
          const clientOrderId = typeof row.clientOrderId === 'string' && /^[\x21-\x7e]{1,64}$/.test(row.clientOrderId) ? row.clientOrderId : null;
          openOrders.push({ symbol, clientOrderId, remoteId: identifier(row.orderId, '交易所订单号') });
        }
        // Conditional orders live apart from ordinary ones and never carry our client ids: any of them is foreign.
        for (const item of list(conditional, '条件委托')) {
          const row = record(item, '条件委托');
          if (row.symbol !== target) throw new ShapeError('条件委托合约与请求不一致');
          openOrders.push({ symbol, clientOrderId: null, remoteId: `algo-${identifier(row.algoId, '条件委托编号')}` });
        }
        const seen = new Set<string>();
        for (const item of list(await signed(binding, routes.positions, { symbol: target }, { signal }), '持仓', 20)) {
          const row = record(item, '持仓');
          if (row.symbol !== target || (binding.accountMode === 'standard' && row.marginAsset !== 'USDT') || (Object.hasOwn(row, 'marginAsset') && row.marginAsset !== 'USDT')) throw new ShapeError('持仓合约或保证金币种与请求不一致');
          const positionSide = row.positionSide;
          if (positionSide !== 'BOTH' && positionSide !== 'LONG' && positionSide !== 'SHORT') throw new ShapeError('持仓方向无效');
          if ((positionSide === 'BOTH') !== (mode === 'one-way') || seen.has(positionSide)) throw new ShapeError('持仓记录与持仓模式不一致');
          seen.add(positionSide);
          const signedAmount = amount(row.positionAmt, '持仓数量', 'any');
          if ((positionSide === 'LONG' && cmp(signedAmount, '0') < 0) || (positionSide === 'SHORT' && cmp(signedAmount, '0') > 0)) throw new ShapeError('持仓数量符号与方向不一致');
          if (isZero(signedAmount)) continue;
          positions.push({ symbol, side: cmp(signedAmount, '0') > 0 ? 'long' : 'short', quantity: cmp(signedAmount, '0') > 0 ? signedAmount : sub('0', signedAmount) });
        }
      }
      return { venue: 'binance', accountId, positionModes, positions, openOrders, receivedAt: startedAt };
    }),

    allOpenOrderSymbols: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<string[]> => {
      const routes = endpoints(binding.accountMode);
      const [ordinary, conditional] = await Promise.all([
        signed(binding, routes.openOrders, {}, { signal }),
        signed(binding, routes.openAlgoOrders, {}, { signal }),
      ]);
      const symbols = new Set<string>();
      for (const item of list(ordinary, '全部活动委托', 5_000)) {
        const row = record(item, '活动委托');
        if (typeof row.symbol === 'string' && row.symbol) symbols.add(row.symbol.toUpperCase());
      }
      for (const item of list(conditional, '全部条件委托', 5_000)) {
        const row = record(item, '条件委托');
        if (typeof row.symbol === 'string' && row.symbol) symbols.add(row.symbol.toUpperCase());
      }
      return [...symbols];
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode }: PlaceOptions): Promise<OrderReport> {
      checkOrder(request);
      // The venue takes positionSide in hedge mode and refuses reduceOnly there; the mode comes from a recent account read
      // or a fresh one. A wrong mode is refused by the venue (-4061), never executed with the other meaning.
      const cached = modes.get(bindingKey(binding)), time = now();
      let mode: Mode;
      if (cached && cached.apiKey === credentialsOf(binding, true).apiKey && time >= cached.at && time - cached.at < MODE_TTL_MS) mode = cached.mode;
      else {
        try { mode = await reading(() => readMode(binding, signal)); }
        catch (error) { throw new VenueError('not-sent', `Binance 持仓模式读取失败，委托未发送：${describe(error)}`); }
      }
      const positionSide = request.positionSide === 'long' ? 'LONG' : 'SHORT';
      if (positionMode !== undefined && positionMode !== mode) throw new VenueError('not-sent', 'Binance 持仓模式与已确认的委托不一致，委托未发送');
      if (mode === 'hedge' && hedgeClose(request.side, request.positionSide) !== request.reduceOnly) throw new VenueError('not-sent', 'Binance 双向持仓模式下只减仓标记与方向不一致，委托未发送');
      const params: Record<string, string> = {
        symbol: wireSymbol(request.symbol), side: request.side === 'buy' ? 'BUY' : 'SELL', type: request.type === 'market' ? 'MARKET' : 'LIMIT', quantity: request.quantity,
        ...(request.type === 'limit' ? { price: wireLimit(request.symbol, request.limitPrice as string), timeInForce: timeInForceOf(request) } : {}),
        ...(mode === 'hedge' ? { positionSide } : { positionSide: 'BOTH', reduceOnly: String(request.reduceOnly) }),
        newClientOrderId: request.clientOrderId, newOrderRespType: 'RESULT',
      };
      return orderReport(await signed(binding, endpoints(binding.accountMode).place, params, { signal, beforeSend }), request, 'uncertain', null, mode);
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId, positionMode }: OrderLookupOptions): Promise<OrderReport | null> {
      const row = await signed(binding, endpoints(binding.accountMode).query, orderParams(request, remoteId), { signal });
      return row === null ? null : orderReport(row, request, 'read-failed', remoteId, positionMode);
    },

    async cancel(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, remoteId, positionMode, onCancelEvidence }: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      if (!canOrder(request.symbol) || !CLIENT_ID.test(request.clientOrderId)) throw new VenueError('not-sent', 'Binance 撤单未发送：合约或客户订单号无效');
      const receipt = orderReport(await signed(binding, endpoints(binding.accountMode).cancel, orderParams(request, remoteId), { signal, beforeSend }), request, 'uncertain', remoteId, positionMode);
      return verifyZeroFillCancellation(receipt, id => connector.query(binding, request, { signal, remoteId: id, positionMode }), onCancelEvidence);
    },
  };
  return connector;
}

