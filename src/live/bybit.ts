import { isDedicatedCommodityBase, isNativeSymbol, verifiedEquityBase, verifiedEquityUnderlyingOf } from './native-symbols.ts';
// Real Bybit V5 connector (3.0b): linear orders by orderLinkId and the native chase strategy (/v5/strategy/*). Endpoints
// and the codes that prove a refusal mirror the production client server/trading-execution-exchanges.mjs; the chase shapes
// follow the real-account report in docs/unified-platform-phase0-inventory.md item 47.
import { bybitAuthHeaders } from '../vendor/bybit.mjs';
import { createHash } from 'node:crypto';
import { VENUE_EXECUTION_SYMBOLS, accountKey, isOrderSymbol, type AccountBinding, type AccountSnapshot, type Instrument, type OpenOrder, type Position, type PositionSide } from '../contracts.ts';
import {
  STRATEGY_ID, VenueError, checkOrderOwner, nativePositionAssetClass, type AccountBalanceSnapshot, type CallOptions, type ChaseConnector, type ConnectorCapabilities, type LedgerEntry, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport, type PlaceOptions, type PnlPosition, type PnlSnapshot, type OrderRequest, type OrderStatus, type SendOptions,
  type StrategyAck, type StrategyReport, type StrategyRequest,
} from '../connector.ts';
import { add, cmp, isZero, mul, sub } from '../decimal.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { PreflightError, bybitAccountProblem, bybitIpProblem, bybitPermissionProblem } from './permissions.ts';
import { ShapeError, amount, cacheBounded, cashAmount, checkedOrderId, createPageCursorGuard, describe, firstTimestamp, hedgeClose, identifier, isBybitWriteRefusal, list, maskAccountId, millis, optionalCash, optionalMillis, optionalPositiveCash, optionalPrice, record, sameLiveCredentials, validCredentials, type LiveCredentials } from './values.ts';

export interface BybitConnectorOptions {
  nativeSpreads?: boolean;
  /** Resolves the key for one binding; a throw refuses the call before anything is sent. */
  credentials: (binding: AccountBinding) => LiveCredentials;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Per HTTP exchange; must stay well under the executor's callTimeoutMs (a create plus its follow-up read is two). */
  timeoutMs?: number;
  ruleTtlMs?: number;
}

const HOST = 'https://api.bybit.com';
const RECV_WINDOW = '5000';
const MAX_CLOCK_OFFSET_MS = 300_000;
const IDENTITY_TTL_MS = 60_000;
const MODE_TTL_MS = 60_000;
const MAX_PAGES = 40;
const PAGE_SIZE = 50;
/** The venue lists ended strategies for at most 7 days per query; segments leave 2 s for the widened whole-second bounds. */
const STRATEGY_SEGMENT_MS = 7 * 86_400_000 - 2_000;
const MAX_STRATEGY_WINDOW_MS = 366 * 86_400_000;
const MAX_REMEMBERED_STRATEGIES = 1_000;
const ORDER_LINK_ID = /^[A-Za-z0-9_-]{1,36}$/;
const ORDER_TERMINAL: Record<string, OrderStatus> = { Filled: 'filled', Cancelled: 'canceled', PartiallyFilledCanceled: 'canceled', Deactivated: 'canceled', Rejected: 'rejected' };
/** V5 合约的明确撤单原因。未知值和 EC_NoImmediateQtyToFill 不据此推断。 */
const NON_IOC_CANCEL_TYPES = new Set([
  'CancelByUser', 'CancelByReduceOnly', 'CancelByPrepareLiq', 'CancelAllBeforeLiq', 'CancelByPrepareAdl', 'CancelAllBeforeAdl',
  'CancelByAdmin', 'CancelBySettle', 'CancelByTpSlTsClear', 'CancelBySmp', 'CancelByDCP',
  'CancelByOCOTpCanceledBySlTriggered', 'CancelByOCOSlCanceledByTpTriggered',
]);
const ORDER_PENDING: Record<string, OrderStatus> = { Created: 'acknowledged', New: 'new', PartiallyFilled: 'partially-filled' };
function bybitNativeAssetClass(symbol: string, row: Record<string, unknown>): 'crypto' | 'equity' | null {
  const base = symbol.slice(0, -4);
  if (row.baseCoin !== base) return null;
  if (row.isPreListing !== undefined && row.isPreListing !== false) return null;
  if (row.deliveryTime !== '0' && row.deliveryTime !== 0) return null;
  const symType = typeof row.symbolType === 'string' ? row.symbolType.toLowerCase() : null;
  if (symType === null) return null;
  if (['', 'crypto', 'innovation'].includes(symType) && !row.marketRegion && !row.underlyingTicker) {
    return 'crypto';
  }
  const expectedUnderlying = verifiedEquityUnderlyingOf('bybit', symbol);
  if (
    verifiedEquityBase('bybit', symbol) === base
    && expectedUnderlying !== null
    && (symType === 'stock' || symType === 'etf')
    && Boolean(row.marketRegion)
    && row.underlyingTicker === expectedUnderlying
  ) {
    return 'equity';
  }
  return null;
}

/** Strategy status: 2 running, 3 and 4 ended, 5 and 6 paused by the venue. Child status 2 and 4 are still open. */
const STRATEGY_STATES = [2, 3, 4, 5, 6] as const;
const CHILD_STATES = [2, 3, 4, 5, 6, 7] as const;
/**
 * Only explicit parameter, permission, balance and limit refusals prove that nothing executed (copied from the production
 * client). 60081 (same-side chase exists) created nothing. 60062 (strategy terminated, also for an unknown id) and every
 * other code stay uncertain for a write.
 */
const KNOWN_REJECTIONS = new Set([
  10001, 10003, 10004, 10005, 10007, 10008, 10009, 10010, 10017, 10024, 10027, 100029,
  110003, 110004, 110007, 110009, 110012, 110016, 110017, 110020, 110021, 110022, 110032, 110094,
  60063, 60064, 60066, 60067, 60069, 60070, 60075, 60077, 60078, 60079, 60081,
]);
const TIMESTAMP_CODE = 10002;

/**
 * Transaction-log reads (docs/oil.md section 9): the venue answers at most 7 days per query, 50 rows a page. Types copied
 * from the workbench ledgers (PR #345); any other type on an oil contract is refused by name, never left out.
 */
const LEDGER_SEGMENT_MS = 7 * 86_400_000 - 2_000;
const LEDGER_MAX_PAGES = 200;
const LEDGER_TYPES = new Set(['SETTLEMENT', 'TRADE', 'LIQUIDATION', 'ADL']);
const BASE_COINS: Record<string, string> = { BZUSDT: 'BZ', CLUSDT: 'CL' };

const GATEWAY_UNCERTAIN_STATUS = new Set([403, 408, 418, 429]);
type Mode = 'one-way' | 'hedge';
type Failure = { kind: 'timestamp' | 'rejected' | 'unknown'; message: string; code?: number };
function classify(reply: HttpReply): Failure | null {
  const data = reply.data, raw = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as { retCode?: unknown }).retCode : undefined;
  const code = Number.isSafeInteger(raw) ? raw as number : undefined;
  if (reply.status >= 200 && reply.status < 300 && code === 0) return null;
  const text = (data as { retMsg?: unknown } | null)?.retMsg;
  const message = `Bybit HTTP ${reply.status}${code === undefined ? '' : ` 错误码 ${code}`}${typeof text === 'string' ? `：${text.slice(0, 120)}` : ''}`;
  if (reply.status >= 500 || GATEWAY_UNCERTAIN_STATUS.has(reply.status) || code === undefined) return { kind: 'unknown', message };
  if (code === TIMESTAMP_CODE) return { kind: 'timestamp', message };
  return { kind: KNOWN_REJECTIONS.has(code) ? 'rejected' : 'unknown', message, code };
}
// 写拒单空载荷校验已收敛至 src/live/values.ts (isBybitWriteRefusal)。
const sideText = (side: 'buy' | 'sell'): string => side === 'buy' ? 'Buy' : 'Sell';
const sideOf = (value: unknown): 'buy' | 'sell' => value === 'Buy' ? 'buy' : value === 'Sell' ? 'sell' : (() => { throw new ShapeError('方向无效'); })();
function numeric<T extends number>(value: unknown, allowed: readonly T[], name: string): T {
  const parsed = typeof value === 'string' && /^\d{1,2}$/.test(value) ? Number(value) : value;
  if (!allowed.includes(parsed as T)) throw new ShapeError(`${name} ${String(value).slice(0, 16)} 无法识别`);
  return parsed as T;
}
/** positionIdx: 0 one-way, 1 hedge long, 2 hedge short. */
const positionIdx = (mode: Mode, side: PositionSide): number => mode === 'one-way' ? 0 : side === 'long' ? 1 : 2;
/** The position a one-way order acts on follows from its side and reduceOnly; in hedge mode the two must agree with it. */
const positionSideOf = (side: 'buy' | 'sell', reduceOnly: boolean): PositionSide => (side === 'buy') !== reduceOnly ? 'long' : 'short';

export function createBybitConnector(options: BybitConnectorOptions): ChaseConnector {
  const nativeSpreads = options.nativeSpreads === true;
  const canOrder = (symbol: string): boolean => isOrderSymbol('bybit', symbol, nativeSpreads);
  const pinnedReadSymbols = new Set<string>(VENUE_EXECUTION_SYMBOLS.bybit);
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? 10_000, ruleTtlMs = options.ruleTtlMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) throw new Error('Bybit 连接器单次请求超时须在 100–15000 毫秒之间');
  let offset = 0;
  const rules = new Map<string, { instrument: Instrument; expiresAt: number }>();
  const portfolioMeta = new Map<string, { row: Record<string, unknown> | null; expiresAt: number }>();
  const identities = new Map<string, { uid: string; at: number; apiKey: string }>();
  const modes = new Map<string, { mode: Mode; at: number; apiKey: string }>();
  /** Symbol of each strategy created here; a strategy id from elsewhere (a restart, a person) is looked up on every symbol. */
  const strategySymbols = new Map<string, string>();
  const bindingKey = (binding: AccountBinding, symbol = ''): string => `${accountKey(binding)}:${binding.credentialVersion}:${symbol}`;

  function credentialsOf(binding: AccountBinding, mutation: boolean): LiveCredentials {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== 'bybit' || binding.environment !== 'mainnet' || binding.accountMode !== 'unified') fail('Bybit 实盘连接器只接受 mainnet 的 Bybit 统一账户');
    let credentials: LiveCredentials;
    try { credentials = options.credentials(binding); } catch (error) { return fail(`Bybit 凭据不可用：${describe(error)}`); }
    if (!validCredentials(credentials)) fail('Bybit 凭据不完整或格式无效');
    return credentials;
  }

  async function syncClock(signal: AbortSignal): Promise<void> {
    const before = now();
    const reply = await exchange(fetchImpl, timeoutMs, { url: `${HOST}/v5/market/time`, method: 'GET', maxBytes: 4096 }, { signal });
    const after = now();
    const nano = classify(reply) ? undefined : (record(record(reply.data, '服务器时间').result, '服务器时间').timeNano);
    if (typeof nano !== 'string' || !/^\d{1,25}$/.test(nano) || after - before > 5_000) throw new VenueError('read-failed', 'Bybit 服务器时间读取失败');
    const next = Math.round(Number(BigInt(nano) / 1_000_000n) - (before + after) / 2);
    if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_CLOCK_OFFSET_MS) throw new VenueError('read-failed', `本机时钟与 Bybit 相差 ${next} 毫秒，超过上限`);
    offset = next;
  }

  async function publicRead(path: string, params: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const reply = await exchange(fetchImpl, timeoutMs, { url: `${HOST}${path}?${new URLSearchParams(params)}`, method: 'GET' }, { signal });
    const failure = classify(reply);
    if (failure) throw new VenueError('read-failed', failure.message);
    return record(record(reply.data, '应答').result, '应答结果');
  }

  /**
   * Signed request answering the V5 result object. A timestamp refusal (10002) proves the request did not execute, so it is
   * sent once more with the same body after a clock sync; beforeSend runs again right before the second transmission.
   */
  async function signed(binding: AccountBinding, method: 'GET' | 'POST', path: string, params: Record<string, unknown>, { signal, beforeSend }: { signal: AbortSignal; beforeSend?: () => void }): Promise<Record<string, unknown>> {
    const mutation = method === 'POST';
    const credentials = { ...credentialsOf(binding, mutation) };
    const checkSigner = () => {
      const current = credentialsOf(binding, mutation);
      if (!sameLiveCredentials(current, credentials)) {
        throw new VenueError(mutation ? 'not-sent' : 'read-failed', 'Bybit 校时期间凭据已变更');
      }
    };
    const guard = () => {
      beforeSend?.();
      checkSigner();
    };
    const query = mutation ? '' : new URLSearchParams(params as Record<string, string>).toString(), body = mutation ? JSON.stringify(params) : undefined;
    for (let attempt = 0; ; attempt++) {
      let headers: Record<string, string>;
      try {
        if (!mutation && attempt > 0) checkSigner();
        headers = { ...bybitAuthHeaders(credentials, { timestamp: String(now() + offset), recvWindow: RECV_WINDOW, payload: body ?? query }), ...(mutation ? { 'Content-Type': 'application/json' } : {}) };
      }
      catch (error) { // A resend follows a refusal of the first transmission, so that refusal is the answer.
        if (error instanceof VenueError && !mutation) throw error;
        throw new VenueError(!mutation ? 'read-failed' : attempt > 0 ? 'rejected' : 'not-sent', `Bybit 请求签名失败：${describe(error)}`); }
      let reply: HttpReply;
      try { reply = await exchange(fetchImpl, timeoutMs, { url: `${HOST}${path}${query ? `?${query}` : ''}`, method, headers, ...(body === undefined ? {} : { body }) }, { signal, ...(mutation ? { beforeSend: guard } : {}) }); }
      catch (error) {
        // The first transmission was already refused; a retry stopped before sending leaves that refusal as the answer.
        if (attempt > 0 && error instanceof VenueError && error.kind === 'not-sent') {
          throw new VenueError('rejected', `Bybit 时间戳被拒后未重发：${error.message}`, error.reasonCode ? { reasonCode: error.reasonCode } : undefined);
        }
        throw error;
      }
      const failure = classify(reply);
      if (!failure) {
        try { return record(record(reply.data, '应答').result, '应答结果'); }
        catch (error) { throw new VenueError(mutation ? 'uncertain' : 'read-failed', `Bybit 应答无法使用：${describe(error)}`); }
      }
      if (failure.kind === 'timestamp' && attempt === 0) {
        if (mutation && !isBybitWriteRefusal(reply.data, params.orderLinkId)) {
          throw new VenueError('uncertain', 'Bybit 时间戳拒单回报与委托信息冲突');
        }
        try { await syncClock(signal); } catch (error) { throw new VenueError(mutation ? 'rejected' : 'read-failed', `${failure.message}；时钟同步失败：${describe(error)}`); }
        continue;
      }
      if (mutation && (failure.kind === 'rejected' || failure.kind === 'timestamp')) {
        if (!isBybitWriteRefusal(reply.data, params.orderLinkId)) {
          throw new VenueError('uncertain', 'Bybit 拒单回报与委托信息冲突');
        }
        if (failure.kind === 'rejected' && failure.code === 10001 && typeof params.symbol === 'string') {
          modes.delete(bindingKey(binding, params.symbol));
        }
        const priceMoved = path === '/v5/order/create' && failure.kind === 'rejected' && failure.code === 110003;
        throw new VenueError('rejected', failure.message, priceMoved ? { reasonCode: 'price_moved' } : undefined);
      }
      throw new VenueError(mutation ? 'uncertain' : 'read-failed', failure.message);
    }
  }

  /**
   * Every page of a listing. A cursor that repeats, a page beyond the limit or a non-string cursor is a read failure; an
   * absent cursor ends the listing only on a short page (the order-list outer keys are not verified on a real account).
   */
  async function pages(binding: AccountBinding, path: string, params: Record<string, string>, cursorField: string, signal: AbortSignal, category?: string): Promise<unknown[]> {
    const rows: unknown[] = [], checkCursor = createPageCursorGuard('分页游标重复或空页仍有下一页', '分页游标重复或空页仍有下一页');
    let cursor = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await signed(binding, 'GET', path, { ...params, ...(cursor ? { cursor } : {}) }, { signal });
      if (category !== undefined && result.category !== category) throw new ShapeError('列表分类与请求不一致');
      const items = list(result.list, '列表', PAGE_SIZE);
      rows.push(...items);
      if (!Object.hasOwn(result, cursorField)) { if (items.length < PAGE_SIZE) return rows; throw new ShapeError('满页列表没有分页游标'); }
      const next = result[cursorField];
      if (typeof next !== 'string' || next.length > 2000 || /[\r\n\0]/.test(next)) throw new ShapeError('分页游标无效');
      if (!next) return rows;
      checkCursor(next, items.length);
      cursor = next;
    }
    throw new ShapeError(`列表超过 ${MAX_PAGES} 页`);
  }

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Bybit 应答无法使用：${error.message}`);
      throw error;
    }
  }

  async function readLinearMeta(symbol: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const time = now(), cached = portfolioMeta.get(symbol);
    if (cached && time >= cached.expiresAt - ruleTtlMs && time < cached.expiresAt) return cached.row;
    const result = await publicRead('/v5/market/instruments-info', { category: 'linear', symbol }, signal);
    if (result.category !== 'linear') throw new ShapeError('合约目录分类与请求不一致');
    const rows = list(result.list, '合约目录', 2);
    const exact = rows.filter((item): item is Record<string, unknown> => isRecord(item) && item.symbol === symbol);
    const row = exact.length === 1 ? exact[0]! : exact.length === 0 && rows.length === 1 && isRecord(rows[0]) ? rows[0] : null;
    cacheBounded(portfolioMeta, symbol, { row, expiresAt: now() + ruleTtlMs }, now(), pinnedReadSymbols);
    return row;
  }

  /** Position rows of one symbol on one page: exactly index 0 (one-way) or exactly 1 and 2 (hedge). */
  async function readPositions(binding: AccountBinding, symbol: string, signal: AbortSignal): Promise<{ mode: Mode; positions: Position[] }> {
    const result = await signed(binding, 'GET', '/v5/position/list', { category: 'linear', symbol, limit: '200' }, { signal });
    if (result.category !== 'linear') throw new ShapeError('持仓分类与请求不一致');
    const positions: Position[] = [], indices = new Set<number>();
    for (const item of list(result.list, '持仓', 200)) {
      const row = record(item, '持仓');
      if (row.symbol !== symbol) throw new ShapeError('持仓合约与请求不一致');
      const idx = numeric(row.positionIdx, [0, 1, 2] as const, '持仓方向编号');
      if (indices.has(idx)) throw new ShapeError(`持仓方向编号 ${idx} 重复`);
      indices.add(idx);
      const quantity = amount(row.size, '持仓数量', 'nonnegative');
      if (isZero(quantity)) {
        if (!['', 'Buy', 'Sell', 'None'].includes(row.side as string) || (idx === 1 && row.side === 'Sell') || (idx === 2 && row.side === 'Buy')) throw new ShapeError('空仓记录方向无效');
        continue;
      }
      const side = sideOf(row.side);
      if ((idx === 1 && side !== 'buy') || (idx === 2 && side !== 'sell')) throw new ShapeError('持仓方向与编号不一致');
      positions.push({ symbol, side: side === 'buy' ? 'long' : 'short', quantity });
    }
    const mode: Mode | null = indices.size === 1 && indices.has(0) ? 'one-way' : indices.size === 2 && indices.has(1) && indices.has(2) ? 'hedge' : null;
    if (!mode) throw new ShapeError(`${symbol} 的持仓记录不完整，无法确定持仓模式`);
    modes.set(bindingKey(binding, symbol), { mode, at: now(), apiKey: credentialsOf(binding, false).apiKey });
    return { mode, positions };
  }
  async function modeFor(binding: AccountBinding, symbol: string, signal: AbortSignal): Promise<Mode> {
    const cached = modes.get(bindingKey(binding, symbol)), time = now();
    if (cached && cached.apiKey === credentialsOf(binding, true).apiKey && time >= cached.at && time - cached.at < MODE_TTL_MS) return cached.mode;
    try { return (await reading(() => readPositions(binding, symbol, signal))).mode; }
    catch (error) { throw new VenueError('not-sent', `Bybit 持仓模式读取失败，委托未发送：${describe(error)}`); }
  }
  async function readIdentity(binding: AccountBinding, signal: AbortSignal): Promise<string> {
    const key = bindingKey(binding), apiKey = credentialsOf(binding, false).apiKey, cached = identities.get(key), time = now();
    if (cached && cached.apiKey === apiKey && time >= cached.at && time - cached.at < IDENTITY_TTL_MS) return cached.uid;
    const uid = identifier((await signed(binding, 'GET', '/v5/user/query-api', {}, { signal })).userID, 'Bybit 用户编号');
    if (!/^[1-9]\d{0,39}$/.test(uid)) throw new ShapeError('Bybit 用户编号无效');
    identities.set(key, { uid, at: now(), apiKey });
    return uid;
  }

  function orderReport(value: unknown, request: OrderRequest, kind: 'uncertain' | 'read-failed', remoteId?: string | null, positionMode?: Mode): OrderReport {
    try {
      const row = record(value, '委托回报');
      if (row.symbol !== request.symbol) throw new ShapeError('委托回报合约与请求不一致');
      const id = checkedOrderId(row.orderId, remoteId);
      checkOrderOwner(id, row.orderLinkId, remoteId, request.clientOrderId, kind, ORDER_LINK_ID);
      if (row.orderLinkId !== request.clientOrderId || sideOf(row.side) !== request.side) throw new ShapeError('委托回报的客户订单号或方向与请求不一致');
      if (row.orderType !== (request.type === 'market' ? 'Market' : 'Limit')) throw new ShapeError('委托回报类型与请求不一致');
      if (request.type === 'limit' && (row.timeInForce !== (request.timeInForce === 'fok' ? 'FOK' : request.timeInForce === 'ioc' ? 'IOC' : 'GTC') || request.limitPrice === null || cmp(amount(row.price, '委托价格'), request.limitPrice) !== 0)) throw new ShapeError('委托回报的价格或有效方式与请求不一致');
      const idx = numeric(row.positionIdx, [0, 1, 2] as const, '持仓方向编号');
      if (positionMode !== undefined && positionMode !== (idx === 0 ? 'one-way' : 'hedge')) throw new ShapeError('委托回报持仓模式与原委托不一致');
      if (typeof row.reduceOnly !== 'boolean' || row.reduceOnly !== request.reduceOnly || (idx !== 0 && idx !== (request.positionSide === 'long' ? 1 : 2))) throw new ShapeError('委托回报仓位方向或只减仓标记与请求不一致');
      const quantity = amount(row.qty, '委托数量'), filledQuantity = amount(row.cumExecQty, '成交数量', 'nonnegative');
      if (cmp(quantity, request.quantity) !== 0 || cmp(filledQuantity, quantity) > 0) throw new ShapeError('委托回报数量无效');
      const statusText = row.orderStatus as string, status = ORDER_TERMINAL[statusText] ?? ORDER_PENDING[statusText];
      if (typeof statusText !== 'string' || !status) throw new ShapeError(`委托状态 ${String(statusText).slice(0, 32)} 无法识别`);
      if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) throw new ShapeError('全部成交的委托成交数量不足');
      const averagePrice = isZero(filledQuantity) ? null : optionalPrice(row.avgPrice, '成交均价');
      if (!isZero(filledQuantity) && averagePrice === null) throw new ShapeError('有成交但没有成交均价');
      const nonIoc = (typeof row.cancelType === 'string' && NON_IOC_CANCEL_TYPES.has(row.cancelType))
        || row.rejectReason === 'EC_BySelfMatch' || row.rejectReason === 'EC_StopBySelfMatch' || row.rejectReason === 'EC_CancelByMMP';
      return {
        clientOrderId: request.clientOrderId, remoteId: id, symbol: request.symbol, side: request.side, quantity, filledQuantity, averagePrice,
        status, terminal: Object.hasOwn(ORDER_TERMINAL, statusText), updatedAt: millis(firstTimestamp(row.updatedTime, row.createdTime), '委托更新时间'),
        ...(status === 'canceled' && isZero(filledQuantity) && nonIoc ? { reasonCode: 'non_ioc' as const } : {}),
      };
    } catch (error) {
      if (error instanceof ShapeError) throw new VenueError(kind, `Bybit 委托回报无法使用：${error.message}`);
      throw error;
    }
  }
  /** Recent orders (open or closed) come from realtime, older ones from history; both are keyed by orderLinkId. */
  /** A working order on this symbol and side that a chase placed, or that carries no client id (an unattributed one counts too). */
  async function chaseOrderOpen(binding: AccountBinding, symbol: string, side: 'buy' | 'sell', signal: AbortSignal): Promise<boolean> {
    for (const item of await pages(binding, '/v5/order/realtime', { category: 'linear', symbol, openOnly: '0', limit: String(PAGE_SIZE) }, 'nextPageCursor', signal, 'linear')) {
      const row = record(item, '活动委托');
      if (row.symbol !== symbol) throw new ShapeError('活动委托合约与请求不一致');
      if (Object.hasOwn(ORDER_TERMINAL, row.orderStatus as string) || sideOf(row.side) !== side) continue;
      if (row.createType === 'CreateByChaseOrder' || typeof row.orderLinkId !== 'string' || row.orderLinkId === '') return true;
    }
    return false;
  }
  const orderKey = (request: OrderRequest, remoteId?: string | null): Record<string, string> => remoteId == null ? { orderLinkId: request.clientOrderId } : { orderId: remoteId };
  async function findOrder(binding: AccountBinding, request: OrderRequest, signal: AbortSignal, remoteId?: string | null): Promise<unknown | null> {
    const params = { category: 'linear', symbol: request.symbol, ...orderKey(request, remoteId), limit: String(PAGE_SIZE) };
    let rows = await reading(() => pages(binding, '/v5/order/realtime', params, 'nextPageCursor', signal, 'linear'));
    if (rows.length === 0) rows = await reading(() => pages(binding, '/v5/order/history', params, 'nextPageCursor', signal, 'linear'));
    if (rows.length > 1) throw new VenueError('read-failed', 'Bybit 同一客户订单号返回了多笔委托');
    if (rows.length === 1 && !isRecord(rows[0])) throw new VenueError('read-failed', 'Bybit 查单应答含无效委托记录');
    return rows.length === 0 ? null : rows[0];
  }

  function strategyReport(value: unknown, children: unknown[] | null): StrategyReport {
    const row = record(value, '策略');
    if (!VENUE_EXECUTION_SYMBOLS.bybit.includes(row.symbol as string) || row.category !== 'UTA_USDT' || row.strategyType !== 'chaseOrder' || typeof row.reduceOnly !== 'boolean') throw new ShapeError('策略的合约、分类或类型无效');
    const strategyId = typeof row.strategyId === 'string' && STRATEGY_ID.test(row.strategyId) ? row.strategyId : (() => { throw new ShapeError('策略编号无效'); })();
    const side = sideOf(row.side), positionSide = positionSideOf(side, row.reduceOnly);
    const state = numeric(row.status, STRATEGY_STATES, '策略状态');
    const quantity = amount(row.size, '策略数量'), filledQuantity = amount(row.executedSize, '策略成交数量', 'nonnegative');
    if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('策略成交数量超过策略数量');
    const averagePrice = isZero(filledQuantity) ? null : optionalPrice(row.executedAvgPrice, '策略成交均价');
    if (!isZero(filledQuantity) && averagePrice === null) throw new ShapeError('策略有成交但没有成交均价');
    // Status 4 is still ending and may have a resting order, so only status 3 can settle.
    const terminal = state === 3 || state === 4, createdAt = millis(row.createdTimeE3, '策略创建时间') - offset;
    let childrenSettled = false;
    if (children) {
      const known = new Map<string, { fingerprint: string; filled: string }>();
      let open = false;
      for (const item of children) {
        const child = record(item, '子单');
        if (child.strategyId !== strategyId || child.symbol !== row.symbol || sideOf(child.side) !== side || (Object.hasOwn(child, 'category') && child.category !== 'UTA_USDT')) throw new ShapeError('子单的策略、合约或方向与策略不一致');
        const idx = numeric(child.positionIdx, [0, 1, 2] as const, '子单持仓方向编号');
        if (idx !== 0 && idx !== (positionSide === 'long' ? 1 : 2)) throw new ShapeError('子单仓位方向与策略不一致');
        const childState = numeric(child.status, CHILD_STATES, '子单状态');
        const size = amount(child.size, '子单数量'), filled = amount(child.executedSize, '子单成交数量', 'nonnegative');
        // The venue reports the text UNKNOWN for a chase child (documented as 1 market, 2 limit).
        if ((child.orderType !== 'UNKNOWN' && numeric(child.orderType, [1, 2] as const, '子单类型') !== 2) || cmp(filled, size) > 0 || (childState === 5 && cmp(filled, size) !== 0)) throw new ShapeError('子单类型或数量无效');
        const id = identifier(child.orderId, '子单编号'), fingerprint = JSON.stringify([idx, childState, size, filled]);
        const seen = known.get(id);
        if (seen) { if (seen.fingerprint !== fingerprint) throw new ShapeError('同一子单在分页中前后不一致'); continue; }
        known.set(id, { fingerprint, filled });
        if (childState === 2 || childState === 4) open = true;
      }
      const childFilled = add('0', ...[...known.values()].map(item => item.filled));
      if (cmp(childFilled, quantity) > 0) throw new ShapeError('子单成交合计超过策略数量');
      // REST snapshots race: release only when the strategy has ended, no child is open and the totals agree.
      childrenSettled = state === 3 && !open && cmp(childFilled, filledQuantity) === 0;
    }
    return {
      strategyId, symbol: row.symbol as string, side, positionSide, reduceOnly: row.reduceOnly, quantity, filledQuantity, averagePrice,
      status: terminal ? 'terminal' : state === 2 ? 'working' : 'paused', maxChasePrice: amount(row.maxChasePrice, '最高追价'), childrenSettled,
      createdAt, updatedAt: row.updatedTimeE3 === undefined ? createdAt : millis(row.updatedTimeE3, '策略更新时间') - offset,
    };
  }
  const strategyQuery = (symbol: string, extra: Record<string, string>) => ({ category: 'UTA_USDT', symbol, strategyType: 'chaseOrder', pageSize: String(PAGE_SIZE), ...extra });

  async function sideChecked(binding: AccountBinding, symbol: string, side: 'buy' | 'sell', positionSide: PositionSide, reduceOnly: boolean, signal: AbortSignal): Promise<number> {
    const mode = await modeFor(binding, symbol, signal);
    if (mode === 'hedge' && hedgeClose(side, positionSide) !== reduceOnly) throw new VenueError('not-sent', 'Bybit 双向持仓模式下只减仓标记与仓位方向不一致，未发送');
    if (mode === 'one-way' && positionSideOf(side, reduceOnly) !== positionSide) throw new VenueError('not-sent', 'Bybit 单向持仓模式下仓位方向与买卖方向、只减仓标记不一致，未发送');
    return positionIdx(mode, positionSide);
  }

  const capabilities: ConnectorCapabilities = {
    transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 36,
    // Bybit accepts a request while server time - recv_window <= timestamp < server time + 1000 ms, so at most about 6 s
    // after it was signed; 10 s leaves room for scheduling.
    requestValidityMs: 10_000,
    chase: true,
  };

  const connector: ChaseConnector = {
    venue: 'bybit',
    capabilities,

    pnlPositions: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<PnlSnapshot> => {
      if (symbols.length === 0 || symbols.some(symbol => !VENUE_EXECUTION_SYMBOLS.bybit.includes(symbol))) throw new VenueError('read-failed', '盈亏持仓的合约无效');
      const accountId = await readIdentity(binding, signal), positions: PnlPosition[] = [];
      for (const symbol of symbols) {
        const result = await signed(binding, 'GET', '/v5/position/list', { category: 'linear', symbol, limit: '200' }, { signal });
        if (result.category !== 'linear') throw new ShapeError('持仓分类与请求不一致');
        const indices = new Set<unknown>();
        for (const item of list(result.list, '持仓', 200)) {
          const row = record(item, '持仓');
          if (row.symbol !== symbol || indices.has(row.positionIdx)) throw new ShapeError('持仓合约与请求不一致或方向编号重复');
          indices.add(row.positionIdx);
          const quantity = amount(row.size, '持仓数量', 'nonnegative');
          if (isZero(quantity)) continue;
          positions.push({ symbol, side: sideOf(row.side) === 'buy' ? 'long' : 'short', quantity, entryPrice: optionalPrice(row.avgPrice, '开仓均价'), markPrice: optionalPrice(row.markPrice, '标记价格'),
            unrealizedPnl: cashAmount(row.unrealisedPnl, '未实现盈亏') });
        }
      }
      return { venue: 'bybit', accountId, positions, receivedAt: now() };
    }),

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      if (!nativeSpreads) throw new VenueError('read-failed', '未启用原生跨所持仓读取');
      const restricted = symbols !== undefined;
      let wantedSet: Set<string> | null = null;
      if (restricted) {
        if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol))) throw new VenueError('read-failed', '原生持仓的合约无效');
        wantedSet = new Set(symbols);
      }
      const [accountId, items] = await Promise.all([
        readIdentity(binding, signal),
        pages(binding, '/v5/position/list', { category: 'linear', settleCoin: 'USDT', limit: String(PAGE_SIZE) }, 'nextPageCursor', signal, 'linear'),
      ]);
      const seen = new Set<string>(), matched: (NativePositionRow & { rawSymbol: string })[] = [];
      for (const item of items) {
        const row = record(item, '持仓');
        const rawSymbol = typeof row.symbol === 'string' ? row.symbol : '';
        if (wantedSet) {
          if (!wantedSet.has(rawSymbol)) continue;
        } else {
          if (!rawSymbol.endsWith('USDT')) continue;
          const rawBase = rawSymbol.slice(0, -4);
          if (!rawBase || rawBase === 'USDT' || isDedicatedCommodityBase(rawBase)) continue;
        }
        const idx = numeric(row.positionIdx, [0, 1, 2] as const, '持仓方向编号');
        const dedupKey = `${rawSymbol}:${idx}`;
        if (seen.has(dedupKey)) throw new ShapeError(`持仓方向编号 ${idx} 重复`);
        seen.add(dedupKey);
        const quantity = amount(row.size, '持仓数量', 'nonnegative');
        if (isZero(quantity)) continue;
        const side = sideOf(row.side);
        if ((idx === 1 && side !== 'buy') || (idx === 2 && side !== 'sell')) throw new ShapeError('持仓方向与编号不一致');
        const markPrice = optionalPositiveCash(row.markPrice, '标记价格');
        const marginMode: 'cross' | 'isolated' | null = row.tradeMode === 1 || row.tradeMode === '1' || row.isIsolated === true
          ? 'isolated'
          : row.tradeMode === 0 || row.tradeMode === '0' || row.isIsolated === false
            ? 'cross'
            : null;
        matched.push({
          rawSymbol, symbol: rawSymbol, side: side === 'buy' ? 'long' : 'short', quantity, contracts: quantity, contractSize: '1',
          entryPrice: optionalPositiveCash(row.avgPrice, '开仓均价'), markPrice,
          notional: markPrice ? mul(quantity, markPrice) : optionalPositiveCash(row.positionValue, '仓位名义价值'),
          unrealizedPnl: optionalCash(row.unrealisedPnl, '未实现盈亏'),
          leverage: optionalPositiveCash(row.leverage, '杠杆倍数'),
          liquidationPrice: optionalPositiveCash(row.liqPrice, '强平价'),
          updatedAt: optionalMillis(row.updatedTime, '持仓更新时间'),
          quoteCurrency: 'USDT', marginMode: marginMode ?? 'cross',
        });
      }
      if (matched.length === 0) return { venue: 'bybit', accountId, positions: [], receivedAt: now() };
      const uniqueSymbols = [...new Set(matched.map(item => item.rawSymbol))];
      if (restricted) {
        const instruments = new Map<string, Instrument>();
        const skippedSymbols = new Set<string>();
        await Promise.all(uniqueSymbols.map(async symbol => {
          try {
            instruments.set(symbol, await connector.instrument(symbol, { signal }));
          } catch (error) {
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
          .map(({ rawSymbol, ...row }) => ({
            ...row, venueSymbol: rawSymbol, canonicalBase: rawSymbol.slice(0, -4), assetClass: nativePositionAssetClass(instruments.get(rawSymbol)?.assetClass), tradableNative: true,
          }));
        return { venue: 'bybit', accountId, positions, receivedAt: now() };
      }
      const metaMap = new Map<string, Record<string, unknown> | null>();
      await Promise.all(uniqueSymbols.map(async symbol => {
        metaMap.set(symbol, await readLinearMeta(symbol, signal));
      }));
      const positions: NativePositionRow[] = matched.map(({ rawSymbol, ...row }) => {
        const meta = metaMap.get(rawSymbol) ?? null;
        const eqTicker = verifiedEquityBase('bybit', rawSymbol);
        const symType = typeof meta?.symbolType === 'string' ? meta.symbolType.toLowerCase() : '';
        const underlying = typeof meta?.underlyingTicker === 'string' ? meta.underlyingTicker.trim() : '';
        const baseCoin = typeof meta?.baseCoin === 'string' ? meta.baseCoin.trim().toUpperCase() : '';
        const isTradableBase = isNativeSymbol(rawSymbol) && meta !== null
          && meta.symbol === rawSymbol
          && meta.status === 'Trading'
          && meta.contractType === 'LinearPerpetual'
          && meta.quoteCoin === 'USDT'
          && meta.settleCoin === 'USDT'
          && meta.unifiedMarginTrade === true;
        const nativeClass = isTradableBase ? bybitNativeAssetClass(rawSymbol, meta!) : null;
        const isExplicitCryptoType = symType === 'crypto' || symType === 'innovation';
        const isEquity = ['stock', 'etf', 'xstocks', 'mstocks'].includes(symType)
          || (Boolean(meta?.marketRegion) && Boolean(underlying))
          || (!isExplicitCryptoType && Boolean(eqTicker));
        if (isEquity) {
          const stripped = rawSymbol.endsWith('STOCKUSDT')
            ? (baseCoin.endsWith('STOCK') ? baseCoin.slice(0, -5) : baseCoin) || rawSymbol.slice(0, -'STOCKUSDT'.length)
            : '';
          const canonicalBase = eqTicker
            ?? (/^[A-Z][A-Z0-9._-]{0,19}$/i.test(underlying) ? underlying.toUpperCase() : stripped || baseCoin || rawSymbol.slice(0, -4));
          const tradableNative = nativeClass === 'equity' && rawSymbol === `${canonicalBase}USDT`;
          return {
            ...row,
            symbol: `${canonicalBase}USDT`,
            venueSymbol: rawSymbol,
            canonicalBase,
            assetClass: 'equity',
            tradableNative,
          };
        }
        if (nativeClass === 'crypto') {
          return {
            ...row,
            symbol: rawSymbol,
            venueSymbol: rawSymbol,
            canonicalBase: rawSymbol.slice(0, -4),
            assetClass: 'crypto',
            tradableNative: true,
          };
        }
        return {
          ...row,
          symbol: rawSymbol,
          venueSymbol: rawSymbol,
          canonicalBase: baseCoin || rawSymbol.slice(0, -4),
          assetClass: 'other',
          tradableNative: false,
        };
      });
      return { venue: 'bybit', accountId, positions, receivedAt: now() };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const [accountId, wallet] = await Promise.all([
        readIdentity(binding, signal),
        signed(binding, 'GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED', coin: 'USDT' }, { signal }),
      ]);
      const unified = list(wallet.list, '钱包余额', 20).map(item => record(item, '统一账户')).find(row => row.accountType === 'UNIFIED');
      if (!unified) throw new ShapeError('Bybit 未返回统一账户余额');
      const equity = optionalCash(unified.totalEquity, '统一账户总权益');
      if (equity === null) throw new ShapeError('统一账户总权益缺失');
      const coins = Array.isArray(unified.coin) ? unified.coin.map(item => record(item, '币种余额')) : [];
      const usdtRow = coins.find(item => item.coin === 'USDT');
      const usdt = usdtRow ? {
        equity: optionalCash(usdtRow.equity, 'USDT 权益'),
        walletBalance: optionalCash(usdtRow.walletBalance, 'USDT 钱包余额'),
        available: null,
        unrealizedPnl: optionalCash(usdtRow.unrealisedPnl, 'USDT 未实现盈亏'),
      } : null;
      return {
        venue: 'bybit', accountId, currency: 'USD', equity,
        available: optionalCash(unified.totalAvailableBalance, '可用保证金'),
        walletBalance: optionalCash(unified.totalWalletBalance, '钱包余额'),
        unrealizedPnl: optionalCash(unified.totalPerpUPL, '永续未实现盈亏'),
        initialMargin: optionalCash(unified.totalInitialMargin, '初始保证金'),
        maintMargin: optionalCash(unified.totalMaintenanceMargin, '维持保证金'),
        usdt, receivedAt: now(),
      };
    }),

    ledger: (binding: AccountBinding, symbol: string, window: { from: number; to: number }, { signal }: CallOptions) => reading(async (): Promise<LedgerEntry[]> => {
      const baseCoin = BASE_COINS[symbol];
      if (!baseCoin || !Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to) || window.from < 0 || window.to <= window.from || window.to - window.from > MAX_STRATEGY_WINDOW_MS) throw new VenueError('read-failed', '账单读取的合约或时间窗无效');
      const entries = new Map<string, LedgerEntry>();
      // Absent or empty means none: a trade row carries no funding, a settlement no fee.
      const cash = (value: unknown, name: string): string => value === undefined || value === null || value === '' ? '0' : cashAmount(value, name);
      for (let from = window.from; from < window.to; from += LEDGER_SEGMENT_MS) {
        const to = Math.min(window.to, from + LEDGER_SEGMENT_MS), cursors = new Set<string>();
        let cursor = '', page = 0;
        do {
          if (++page > LEDGER_MAX_PAGES) throw new ShapeError(`账单超过 ${LEDGER_MAX_PAGES} 页仍未读完`);
          const result = await signed(binding, 'GET', '/v5/account/transaction-log', { accountType: 'UNIFIED', category: 'linear', baseCoin, currency: 'USDT', startTime: String(from), endTime: String(to), limit: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) }, { signal });
          const rows = list(result.list, '账单', PAGE_SIZE);
          for (const item of rows) {
            const row = record(item, '账单');
            // The base coin filter may list another contract of the same coin; only this symbol's rows count here.
            if (row.symbol !== symbol) continue;
            const time = millis(row.transactionTime, '账单时间');
            // endTime may or may not include its own millisecond; a row at the end is read again by the next segment (same id).
            if (time < from || time > to) throw new ShapeError('账单时间超出请求时间窗');
            if (row.category !== 'linear') throw new ShapeError('账单分类与请求不一致');
            const type = typeof row.type === 'string' && /^[A-Z_]{1,40}$/.test(row.type) ? row.type : null;
            if (type === null || !LEDGER_TYPES.has(type)) throw new ShapeError(`账单类型 ${type ?? '无效'} 无法归类，暂不计入`);
            if (row.currency !== 'USDT') throw new ShapeError('账单币种不是 USDT，无法计入');
            const id = typeof row.id === 'string' && /^[\x21-\x7e]{1,100}$/.test(row.id) ? row.id : identifier(row.id, '账单编号');
            // Unified account: change = cashFlow + funding − fee; a row that does not add up is not read with a guessed sign.
            const realized = cash(row.cashFlow, '平仓盈亏'), funding = cash(row.funding, '资金费'), fee = sub('0', cash(row.fee, '手续费'));
            if (row.change !== undefined && row.change !== '' && cmp(cash(row.change, '变动'), add(realized, funding, fee)) !== 0) throw new ShapeError('账单变动与平仓盈亏、资金费、手续费之和不一致');
            for (const [kind, value] of [['realized', realized], ['funding', funding], ['fee', fee]] as const) {
              if (isZero(value)) continue;
              const entry: LedgerEntry = { id: `${id}:${kind}`, time, symbol, kind, amount: value }, previous = entries.get(entry.id);
              if (previous && (previous.time !== time || cmp(previous.amount, value) !== 0)) throw new ShapeError('同一账单编号出现不同内容');
              entries.set(entry.id, entry);
            }
          }
          if (!Object.hasOwn(result, 'nextPageCursor') || result.nextPageCursor === undefined) {
            if (rows.length < PAGE_SIZE) { cursor = ''; continue; }
            throw new ShapeError('满页账单没有分页游标');
          }
          const next = result.nextPageCursor;
          if (typeof next !== 'string' || next.length > 2000 || /[\r\n\0]/.test(next)) throw new ShapeError('账单分页游标无效');
          if (!next) { cursor = ''; continue; }
          if (rows.length === 0 || cursors.has(next)) throw new ShapeError('账单分页游标重复或空页仍有下一页');
          cursors.add(next); cursor = next;
        } while (cursor);
      }
      return [...entries.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
    }),

    preflight: (binding: AccountBinding, { signal }: CallOptions) => reading(async () => {
      const info = await signed(binding, 'GET', '/v5/user/query-api', {}, { signal });
      const problem = bybitPermissionProblem(info) ?? bybitIpProblem(info);
      if (problem) throw new PreflightError(`Bybit 密钥权限不符合要求：${problem}`);
      const accountProblem = bybitAccountProblem((await signed(binding, 'GET', '/v5/account/info', {}, { signal })).unifiedMarginStatus);
      if (accountProblem) throw new PreflightError(accountProblem);
      const uid = await readIdentity(binding, signal);
      if (uid !== binding.accountId) throw new PreflightError(`Bybit 密钥属于用户 ${maskAccountId(uid)}，与配置的账户 ${maskAccountId(binding.accountId)} 不一致`);
    }),

    instrument: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Instrument> => {
      if (!canOrder(symbol)) throw new VenueError('read-failed', `${symbol} 不在 Bybit 可读合约内`);
      const cached = rules.get(symbol), time = now();
      if (cached && time >= cached.expiresAt - ruleTtlMs && time < cached.expiresAt) return { ...cached.instrument };
      const result = await publicRead('/v5/market/instruments-info', { category: 'linear', symbol }, signal);
      const rows = list(result.list, '合约目录', 2);
      if (result.category !== 'linear' || rows.length !== 1) throw new ShapeError(`合约目录里没有唯一的 ${symbol}`);
      const row = record(rows[0], '合约');
      const base = symbol.slice(0, -4);
      if (isDedicatedCommodityBase(base) && row.baseCoin !== base) throw new ShapeError(`${symbol} 的商品数量单位不符`);
      let assetClass: 'crypto' | 'equity' | undefined;
      if (isNativeSymbol(symbol)) {
        const parsedClass = bybitNativeAssetClass(symbol, row);
        if (!parsedClass) throw new ShapeError(`${symbol} 基础币或永续合约身份不符`);
        assetClass = parsedClass;
      }
      if (row.symbol !== symbol || row.status !== 'Trading' || row.contractType !== 'LinearPerpetual' || row.quoteCoin !== 'USDT' || row.settleCoin !== 'USDT' || row.unifiedMarginTrade !== true) throw new ShapeError(`${symbol} 当前不可交易或不是 USDT 永续`);
      const price = record(row.priceFilter, '价格规则'), lot = record(row.lotSizeFilter, '数量规则');
      const fields = {
        tickSize: amount(price.tickSize, '价格步长'), quantityStep: amount(lot.qtyStep, '数量步长'), minQuantity: amount(lot.minOrderQty, '最小数量'), maxQuantity: amount(lot.maxOrderQty, '最大数量'),
        maxMarketQuantity: amount(lot.maxMktOrderQty, '市价最大数量'), minNotional: amount(lot.minNotionalValue, '最小名义金额', 'nonnegative'),
      };
      const instrument: Instrument = {
        supportsFok: true,
        venue: 'bybit',
        symbol,
        kind: 'linear-perpetual',
        settleAsset: 'USDT',
        contractSize: '1',
        ...fields,
        catalogVersion: `by-${createHash('sha256').update(JSON.stringify(assetClass ? [assetClass, fields] : fields)).digest('hex').slice(0, 16)}`,
        ...(assetClass ? { assetClass } : {}),
      };
      cacheBounded(rules, symbol, { instrument, expiresAt: now() + ruleTtlMs }, now(), pinnedReadSymbols);
      return { ...instrument };
    }),

    quote: (symbol: string, { signal }: CallOptions) => reading(async () => {
      if (!canOrder(symbol)) throw new VenueError('read-failed', `${symbol} 不在 Bybit 可读合约内`);
      return (await import('./public-books.ts')).readPublicBook('bybit', symbol, signal, fetchImpl, now, timeoutMs);
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      const startedAt = now();
      if (symbols.length === 0 || symbols.some(symbol => !canOrder(symbol))) throw new VenueError('read-failed', '账户快照的合约无效');
      const accountId = await readIdentity(binding, signal);
      const positions: Position[] = [], openOrders: OpenOrder[] = [], positionModes: Record<string, Mode> = {}, seenOrders = new Set<string>(), seenStrategies = new Set<string>();
      for (const symbol of symbols) {
        // Orders and strategies before positions: one that fills between the reads still shows up in the later position read.
        for (const item of await pages(binding, '/v5/order/realtime', { category: 'linear', symbol, openOnly: '0', limit: String(PAGE_SIZE) }, 'nextPageCursor', signal, 'linear')) {
          const row = record(item, '活动委托');
          if (row.symbol !== symbol) throw new ShapeError('活动委托合约与请求不一致');
          const id = identifier(row.orderId, '交易所订单号'), status = row.orderStatus as string;
          if (!Object.hasOwn(ORDER_TERMINAL, status) && !Object.hasOwn(ORDER_PENDING, status) && status !== 'Untriggered' && status !== 'Triggered') throw new ShapeError(`委托状态 ${String(status).slice(0, 32)} 无法识别`);
          if (seenOrders.has(id)) throw new ShapeError('活动委托重复');
          seenOrders.add(id);
          // A chase's resting order has an empty orderLinkId (createType CreateByChaseOrder) and counts as foreign.
          if (!Object.hasOwn(ORDER_TERMINAL, status)) openOrders.push({ symbol, clientOrderId: typeof row.orderLinkId === 'string' && /^[\x21-\x7e]{1,64}$/.test(row.orderLinkId) ? row.orderLinkId : null, remoteId: id });
        }
        // A running or paused chase may place orders at any time, and one ending (4) may still have orders (as in the
        // production client), so every one of them counts as foreign activity.
        for (const status of ['2', '4', '5', '6']) {
          for (const item of await pages(binding, '/v5/strategy/list', strategyQuery(symbol, { status }), 'nextCursor', signal)) {
            // Only the id and symbol are needed here; a strategy created elsewhere may lack fields the executor's own need.
            const strategy = record(item, '策略');
            if (strategy.symbol !== symbol || typeof strategy.strategyId !== 'string' || !STRATEGY_ID.test(strategy.strategyId)) throw new ShapeError('策略合约或编号无效');
            // A strategy can move between status buckets during this snapshot.
            if (seenStrategies.has(strategy.strategyId)) continue;
            seenStrategies.add(strategy.strategyId);
            openOrders.push({ symbol, clientOrderId: null, remoteId: `chase-${strategy.strategyId}` });
          }
        }
        const read = await readPositions(binding, symbol, signal);
        positionModes[symbol] = read.mode;
        positions.push(...read.positions);
      }
      return { venue: 'bybit', accountId, positionModes, positions, openOrders, receivedAt: startedAt };
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, ackOnly, positionMode }: PlaceOptions): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `Bybit 委托未发送：${message}`); };
      if (!canOrder(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      if (!ORDER_LINK_ID.test(request.clientOrderId)) refuse('客户订单号格式无效');
      try { amount(request.quantity, '数量'); if (request.limitPrice !== null) amount(request.limitPrice, '限价'); } catch { refuse('数量或价格无效'); }
      if (request.type === 'market' && (request.limitPrice !== null || request.timeInForce === 'gtc')) refuse('市价单不带限价，只能 IOC');
      if (request.timeInForce === 'fok' && request.type !== 'limit') refuse('FOK 必须指定限价');
      // Not declared in capabilities.postOnly; sending it as GTC would let it take liquidity.
      if (request.timeInForce === 'gtx') refuse('本连接器不支持只挂单');
      if (request.type === 'limit' && request.limitPrice === null) refuse('限价单缺少价格');
      credentialsOf(binding, true);
      const idx = await sideChecked(binding, request.symbol, request.side, request.positionSide, request.reduceOnly, signal);
      const mode = idx === 0 ? 'one-way' : 'hedge';
      if (positionMode !== undefined && positionMode !== mode) refuse('持仓模式与已确认的委托不一致');
      const body = {
        category: 'linear', symbol: request.symbol, side: sideText(request.side), orderType: request.type === 'market' ? 'Market' : 'Limit', qty: request.quantity,
        ...(request.type === 'limit' ? { price: request.limitPrice, timeInForce: request.timeInForce === 'fok' ? 'FOK' : request.timeInForce === 'ioc' ? 'IOC' : 'GTC' } : {}),
        positionIdx: idx, reduceOnly: request.reduceOnly, orderLinkId: request.clientOrderId,
      };
      const ack = await signed(binding, 'POST', '/v5/order/create', body, { signal, beforeSend });
      let remoteId: string;
      try {
        if (ack.orderLinkId !== request.clientOrderId) throw new ShapeError('下单回执的客户订单号与请求不一致');
        remoteId = identifier(ack.orderId, '交易所订单号');
      } catch (error) { throw new VenueError('uncertain', `Bybit 下单回执无法使用：${describe(error)}`); }
      const receipt: OrderReport = { clientOrderId: request.clientOrderId, remoteId, symbol: request.symbol, side: request.side, quantity: request.quantity, filledQuantity: '0', averagePrice: null, status: 'acknowledged', terminal: false, updatedAt: now() + offset };
      if (ackOnly) return receipt;
      let row: unknown = null;
      try { row = await findOrder(binding, request, signal, remoteId); }
      catch (error) { if (!(error instanceof VenueError && error.kind === 'read-failed')) throw error; }
      return row === null ? receipt : orderReport(row, request, 'uncertain', remoteId, mode);
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId, positionMode }: OrderLookupOptions): Promise<OrderReport | null> {
      if (!canOrder(request.symbol)) throw new VenueError('read-failed', `${request.symbol} 不是可执行合约`);
      const row = await findOrder(binding, request, signal, remoteId);
      return row === null ? null : orderReport(row, request, 'read-failed', remoteId, positionMode);
    },

    async cancel(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, remoteId, positionMode }: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      if (!canOrder(request.symbol) || !ORDER_LINK_ID.test(request.clientOrderId)) throw new VenueError('not-sent', 'Bybit 撤单未发送：合约或客户订单号无效');
      const ack = await signed(binding, 'POST', '/v5/order/cancel', { category: 'linear', symbol: request.symbol, ...orderKey(request, remoteId) }, { signal, beforeSend });
      let canceledId: string;
      try { canceledId = checkedOrderId(ack.orderId, remoteId); }
      catch (error) { throw new VenueError('uncertain', `Bybit 撤单回执无法使用：${describe(error)}`); }
      checkOrderOwner(canceledId, ack.orderLinkId, remoteId, request.clientOrderId, 'uncertain', ORDER_LINK_ID);
      if (ack.orderLinkId !== request.clientOrderId) throw new VenueError('uncertain', 'Bybit 撤单回执的客户订单号与请求不一致');
      // The cancel answers only an acknowledgement; without a readable order the outcome stays open and is read again later.
      let row: unknown;
      try { row = await findOrder(binding, request, signal, canceledId); } catch (error) { throw new VenueError('uncertain', `Bybit 撤单已受理，委托回报读取失败：${describe(error)}`); }
      if (row === null) throw new VenueError('uncertain', 'Bybit 撤单已受理，但查不到该委托');
      return orderReport(row, request, 'uncertain', canceledId, positionMode);
    },

    async placeChase(binding: AccountBinding, request: StrategyRequest, { signal, beforeSend }: SendOptions): Promise<StrategyAck> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `Bybit 追价策略未发送：${message}`); };
      if (!VENUE_EXECUTION_SYMBOLS.bybit.includes(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      try { amount(request.quantity, '数量'); amount(request.maxChasePrice, '最高追价'); } catch { refuse('数量或最高追价无效'); }
      credentialsOf(binding, true);
      const idx = await sideChecked(binding, request.symbol, request.side, request.positionSide, request.reduceOnly, signal);
      // chasePercentE4 0 chases at the best price; chaseDistance "0" is refused by the venue (10001).
      const body = {
        category: 'UTA_USDT', symbol: request.symbol, side: sideText(request.side), size: request.quantity, strategyType: 'chaseOrder',
        positionIdx: idx, reduceOnly: request.reduceOnly, chasePercentE4: 0, maxChasePrice: request.maxChasePrice,
      };
      const ack = await signed(binding, 'POST', '/v5/strategy/create', body, { signal, beforeSend });
      if (ack.result !== null || typeof ack.strategyId !== 'string' || !STRATEGY_ID.test(ack.strategyId)) throw new VenueError('uncertain', 'Bybit 追价策略回执无法使用');
      strategySymbols.set(ack.strategyId, request.symbol);
      // Bounded: a forgotten id is found again by trying every execution symbol.
      if (strategySymbols.size > MAX_REMEMBERED_STRATEGIES) strategySymbols.delete(strategySymbols.keys().next().value!);
      return { strategyId: ack.strategyId };
    },

    queryStrategy: (binding: AccountBinding, strategyId: string, { signal, symbol: hint }: CallOptions & { symbol?: string }) => reading(async (): Promise<StrategyReport | null> => {
      if (!STRATEGY_ID.test(strategyId)) throw new VenueError('read-failed', '策略编号格式无效');
      if (hint !== undefined && !VENUE_EXECUTION_SYMBOLS.bybit.includes(hint)) throw new VenueError('read-failed', `${hint} 不是可执行合约`);
      const known = strategySymbols.get(strategyId) ?? hint;
      // An unknown id answers an empty list, so trying each execution symbol is a complete search. The caller's contract
      // limits it to that one, so an oil reconcile never depends on how the venue answers for the hynix contracts.
      for (const symbol of known ? [known] : VENUE_EXECUTION_SYMBOLS.bybit) {
        const rows = await pages(binding, '/v5/strategy/list', strategyQuery(symbol, { strategyId }), 'nextCursor', signal);
        if (rows.length === 0) continue;
        if (rows.length !== 1) throw new ShapeError('同一策略编号返回了多条记录');
        const children = await pages(binding, '/v5/strategy/order-list', { strategyId, symbol, strategyType: 'chaseOrder', pageSize: String(PAGE_SIZE) }, 'nextCursor', signal);
        const report = strategyReport(rows[0], children);
        if (report.strategyId !== strategyId || report.symbol !== symbol) throw new ShapeError('策略记录的编号或合约与查询不一致');
        // While a chase rests its order is listed only in realtime, never as a child (inventory item 47), and it may
        // linger there after the strategy ends: any working chase-created order on this side holds the release.
        if (report.childrenSettled && await chaseOrderOpen(binding, symbol, report.side, signal)) return { ...report, childrenSettled: false };
        return report;
      }
      return null;
    }),

    async stopStrategy(binding: AccountBinding, strategyId: string, { signal, beforeSend }: SendOptions): Promise<StrategyAck> {
      if (!STRATEGY_ID.test(strategyId)) throw new VenueError('not-sent', 'Bybit 停止策略未发送：策略编号格式无效');
      const ack = await signed(binding, 'POST', '/v5/strategy/stop', { strategyId }, { signal, beforeSend });
      if (ack.strategyId !== strategyId) throw new VenueError('uncertain', 'Bybit 停止回执的策略编号与请求不一致');
      return { strategyId };
    },

    /**
     * Running and paused strategies whatever their age, plus ended ones created in the window. The venue filters by creation
     * time in whole seconds and an end may be exclusive, so the query starts a second early and the rows are filtered again.
     * Listing reports never read children: childrenSettled is always false here.
     */
    listStrategies: (binding: AccountBinding, symbol: string, window: { from: number; to: number }, { signal }: CallOptions) => reading(async (): Promise<StrategyReport[]> => {
      if (!VENUE_EXECUTION_SYMBOLS.bybit.includes(symbol)) throw new VenueError('read-failed', `${symbol} 不是可执行合约`);
      if (!Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to) || window.from < 0 || window.to < window.from || window.to - window.from > MAX_STRATEGY_WINDOW_MS) throw new VenueError('read-failed', '策略查询时间窗无效');
      const found = new Map<string, StrategyReport>();
      const keep = (report: StrategyReport): void => {
        if (report.symbol !== symbol) throw new ShapeError('策略合约与请求不一致');
        const seen = found.get(report.strategyId);
        // A strategy can move between buckets while they are read; a running state anywhere wins.
        if (!seen || (seen.status === 'terminal' && report.status !== 'terminal')) found.set(report.strategyId, report);
      };
      const inWindow = (report: StrategyReport): boolean => report.status !== 'terminal' || (report.createdAt >= window.from && report.createdAt <= window.to);
      // Active buckets have no time filter (status 4 is an ending strategy that may still have orders); ended ones (3) are
      // read for the window only, starting a second early because the venue's bounds may be exclusive.
      for (const status of ['2', '4', '5', '6']) {
        for (const item of await pages(binding, '/v5/strategy/list', strategyQuery(symbol, { status }), 'nextCursor', signal)) {
          const report = strategyReport(item, null);
          if (inWindow(report)) keep(report);
        }
      }
      for (let from = window.from; from <= window.to; from += STRATEGY_SEGMENT_MS) {
        const to = Math.min(from + STRATEGY_SEGMENT_MS, window.to);
        const range = { beginTimeE0: String(Math.floor((from + offset) / 1000) - 1), endTimeE0: String(Math.floor((to + offset) / 1000) + 1) };
        for (const item of await pages(binding, '/v5/strategy/list', strategyQuery(symbol, { status: '3', ...range }), 'nextCursor', signal)) {
          const report = strategyReport(item, null);
          if (inWindow(report)) keep(report);
        }
        if (to === window.to) break;
      }
      return [...found.values()];
    }),
  };
  return connector;
}
