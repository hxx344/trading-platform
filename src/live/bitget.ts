// Bitget 实盘连接器（docs/native-spread.md《Aster 与 Bitget 场所》）：经典账户 V2 与统一账户 V3 的 USDT-FUTURES，单向持仓、全仓，加密 1:1 合约与
// 已核对的股票 / ETF 合约。只发 IOC、Post-Only 限价单与市价单（可只减仓），按原号查撤；不做双向持仓和 WS。
// 应答分类：发送前的任何失败是 not-sent；凭据被拒、时间戳过期与参数类错误码是明确拒绝；限流、超时、断线、5xx、读不懂的应答与
// 其余错误码一律 uncertain，不重发（L039）。查单只有明确的查无错误码才算查无；成交量由委托详情与成交明细两头核对（L093、L212）。
import { OrderFillFloor, OrderOwnerConflict, VenueError, checkOrderOwner, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport, type OrderRequest, type OrderStatus, type PlaceOptions, type SendOptions, type VenueConnector } from '../connector.ts';
import { parseQuote, type AccountBinding, type AccountSnapshot, type Instrument, type OpenOrder, type Position, type PositionSide, type Quote } from '../contracts.ts';
import { cmp, fromUnits, isMultiple, isZero, mul, sub, units } from '../decimal.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { BITGET_DENIED_CODES, BitgetAccountDenied, maskBitget, verifyBitgetAccount, type BitgetKey, type BitgetReply, type BitgetSignedGet } from './bitget-account.ts';
import { bitgetDecimal, bitgetInstrument, bitgetSpecOf, bitgetSymbolOf, createBitgetMarket, type BitgetMarket, type BitgetSpec } from './bitget-market.ts';
import { UTA, UTA_CLIENT_ID, UTA_REJECTED, checkUtaCloseSide, checkUtaSettings, utaActiveOrders, utaOrder, utaOrderId, utaPage, utaPageParams, utaPlace } from './bitget-uta.ts';
import { createUtaPositionReader } from './bitget-positions.ts';
import { BITGET_HOST, BITGET_PRODUCT_TYPE, bitgetHeaders, bitgetQuery, type BitgetCredentials } from './bitget-signing.ts';
import { isDedicatedCommodityBase, isNativeSymbol, verifiedEquityBase, verifiedEquityUnderlyingOf } from './native-symbols.ts';
import { PreflightError } from './permissions.ts';
import { ShapeError, checkedOrderId, createPageCursorGuard, describe, firstTimestamp, identifier, isBitgetWriteRefusal, list, millis, optionalCash, optionalMillis, optionalPositiveCash, record } from './values.ts';

/** Bitget 只受理 ACCESS-TIMESTAMP 在服务器时间 30 秒内的请求（官方签名说明；过期答 40008）。 */
const TIMESTAMP_WINDOW_MS = 30_000;
/**
 * 执行器据此判断「未送达」：时间戳按最近校对过的服务器时间签出，校对误差至多为往返时间的一半（≤ 2.5 秒），发送前守卫又要求
 * 签名后 5 秒内发出，所以签名 30 + 2.5 秒后交易所必然拒收；再留余量取 40 秒。
 */
export const BITGET_REQUEST_VALIDITY_MS = 40_000;
const SIGN_FRESH_MS = 5_000;
const MAX_CLOCK_OFFSET_MS = 300_000;
const CLOCK_SYNC_TTL_MS = 600_000;
const CLOCK_JUMP_MS = 1_000;
const CLOCK_ROUND_TRIP_MS = 5_000;
const PAGE_SIZE = 100;
const MAX_ORDER_PAGES = 20;
const MAX_FILL_PAGES = 20;

/**
 * 执行器的 `pa1-<24 位十六进制>-<腿>[r<n>]` 去掉短横线后作为 clientOid（字母数字，至多 32 位），反向同样可还原：
 * 重启后仍能认出自己的单。Bitget 文档没写 clientOid 的字符集，只用字母数字最稳妥。
 */
const CLIENT_ID = /^[A-Za-z0-9]{1,32}$/;
const EXECUTOR_ID = /^pa1-([0-9a-f]{24})-([01])(r\d{1,3})?$/;
const NATIVE_ID = /^pa1([0-9a-f]{24})([01])(r\d{1,3})?$/;
export const toClientOid = (clientOrderId: string): string | null => { const match = EXECUTOR_ID.exec(clientOrderId); return match ? `pa1${match[1]}${match[2]}${match[3] ?? ''}` : null; };
export const fromClientOid = (clientOid: string): string | null => { const match = NATIVE_ID.exec(clientOid); return match ? `pa1-${match[1]}-${match[2]}${match[3] ?? ''}` : null; };

/** 时间戳无效、过期或超出撮合接收窗口：请求没有被执行。 */
const TIMESTAMP_CODES = new Set(['40005', '40008', '40078']);
/** 明确的查无：40109 订单数据不存在，43001 订单不存在。 */
const NOT_FOUND_CODES = new Set(['40109', '43001']);
/** clientOid 重复：同号的委托已经存在，结果要靠查单确认，不能当拒绝。 */
const DUPLICATE_CODES = new Set(['45034', '50060', '43118']);
/** 没有可撤的委托（已成交、已撤或不存在）。 */
const NOTHING_TO_CANCEL_CODES = new Set(['22001', '43004']);
/** 参数、余额与数量类错误：交易所没有受理这笔委托。 */
const REJECTED_CODES = new Set(['40017', '40020', '40304', '40305', '40402', '40762', '40924', '43011', '43012', '45110']);
const NOT_FOUND: unique symbol = Symbol('bitget-not-found');
const ORDER_STATES: Record<string, OrderStatus> = { live: 'new', partially_filled: 'partially-filled', filled: 'filled', canceled: 'canceled' };
const TERMINAL_STATES = new Set(['filled', 'canceled']);
const WORKING_STATES = new Set(['live', 'partially_filled']);
const bitgetForce = (request: OrderRequest) => request.timeInForce === 'gtx' ? 'post_only' : 'ioc';

// Only for fills scoped to one verified order. An empty response is never evidence of the order's status.
// The caller must still match the entire sequence to cumExecQty and avgPrice, including the zero-fill case.
function orderFillPage(data: unknown, page: number) {
  if (isRecord(data) && data.list == null && (data.cursor == null || data.cursor === '')
    && Object.keys(data).every(key => key === 'list' || key === 'cursor')) return { rows: [], next: undefined };
  try { return utaPage(data, 'fills'); }
  catch (error) {
    if (error instanceof ShapeError) throw new ShapeError(`成交明细第 ${page} 页：${error.message}`);
    throw error;
  }
}
/** 计划委托类型：普通计划委托、止盈止损、追踪委托，任意挂单均按外部活动委托隔离（P1-7）。 */
const PLAN_TYPES = ['normal_plan', 'profit_loss', 'track_plan'] as const;

type Outcome = 'ok' | 'rate' | 'denied' | 'timestamp' | 'not-found' | 'duplicate' | 'nothing-to-cancel' | 'rejected' | 'unknown';
function classify(reply: BitgetReply): Outcome {
  if (reply.status >= 500) return 'unknown';
  if (reply.status === 429 || reply.code === '429') return 'rate';
  if (reply.code === null) return 'unknown';
  if (reply.code === '00000') return reply.status === 200 ? 'ok' : 'unknown';
  if (Object.hasOwn(BITGET_DENIED_CODES, reply.code)) return 'denied';
  if (TIMESTAMP_CODES.has(reply.code)) return 'timestamp';
  if (NOT_FOUND_CODES.has(reply.code)) return 'not-found';
  if (DUPLICATE_CODES.has(reply.code)) return 'duplicate';
  if (NOTHING_TO_CANCEL_CODES.has(reply.code)) return 'nothing-to-cancel';
  return REJECTED_CODES.has(reply.code) ? 'rejected' : 'unknown';
}
/** 交易所的文字只进错误说明：去掉控制字符，长串（可能是密钥或签名）打码，截短。 */
const scrub = (text: unknown): string => typeof text === 'string' ? text.replace(/[\x00-\x1f\x7f]/g, '').replace(/[A-Za-z0-9_+/=-]{24,}/g, '…').slice(0, 120) : '';
function toBitgetReply(reply: HttpReply): BitgetReply {
  const body = isRecord(reply.data) ? reply.data : null;
  const code = typeof body?.code === 'string' && /^\d{1,8}$/.test(body.code) ? body.code : null;
  let requestTime: number | null = null;
  try { requestTime = body ? optionalMillis(body.requestTime, '服务器时间') : null; } catch { requestTime = null; }
  return { status: reply.status, code, msg: scrub(body?.msg), data: body?.data, requestTime, raw: reply.data };
}
const failureText = (reply: BitgetReply): string => `HTTP ${reply.status}${reply.code === null ? '' : ` 错误码 ${reply.code}`}${reply.msg ? `：${reply.msg}` : ''}`;
/** 写请求失败的归类：能证明没有执行且响应载荷无冲突委托/成交字段的是 rejected，其余一律 uncertain（P0-1/L039）。 */
function writeFailure(reply: BitgetReply, outcome: Outcome, what: string, allowedEcho?: { clientOid?: string; symbol?: string }): VenueError {
  const definite = outcome === 'denied' || outcome === 'timestamp' || outcome === 'rejected';
  if (definite && !isBitgetWriteRefusal(reply.raw, allowedEcho)) {
    return new VenueError('uncertain', `Bitget ${what}拒单回报与委托信息冲突`);
  }
  return new VenueError(definite ? 'rejected' : 'uncertain', `Bitget ${definite ? '拒绝' : '未确认'}${what}（${failureText(reply)}）`);
}
const positionSideOf = (side: 'buy' | 'sell', reduceOnly: boolean): PositionSide => (side === 'buy') !== reduceOnly ? 'long' : 'short';
const absolute = (value: string): string => cmp(value, '0') < 0 ? sub('0', value) : value;
const nonnegativeOrZero = (value: unknown, name: string): string => value === undefined || value === null || value === '' ? '0' : bitgetDecimal(value, name, 'nonnegative');

export interface BitgetRestOptions {
  market: BitgetMarket;
  fetchImpl: FetchLike;
  now: () => number;
  monotonic: () => number;
  timeoutMs: number;
}

/** 已签名的 REST 调用，带服务器时钟校对。写请求才传 beforeSend：它在 fetch 前同步执行，抛错即证明没有发出。 */
function createBitgetRest({ market, fetchImpl, now, monotonic, timeoutMs }: BitgetRestOptions) {
  let offset = 0, synced: { at: number; mono: number; server: number; sentMono: number } | null = null;
  async function syncClock(signal: AbortSignal): Promise<void> {
    const before = now(), sentMono = monotonic(), server = await market.serverTime(signal), after = now(), afterMono = monotonic();
    if (after < before || after - before > CLOCK_ROUND_TRIP_MS) throw new ShapeError('时钟校对的读取耗时过长');
    const next = Math.round(server - (before + after) / 2);
    if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_CLOCK_OFFSET_MS) throw new ShapeError(`本机时钟与 Bitget 相差约 ${Math.round(next / 1000)} 秒，超过上限`);
    offset = next;
    synced = { at: after, mono: afterMono, server, sentMono };
  }
  /** 从未校对、超过 10 分钟，或本机时钟相对单调时钟被拨动过，都要重新校对。 */
  const stale = (): boolean => {
    if (!synced) return true;
    const elapsed = now() - synced.at, elapsedMono = monotonic() - synced.mono;
    return elapsedMono < 0 || elapsedMono > CLOCK_SYNC_TTL_MS || Math.abs(elapsed - elapsedMono) > CLOCK_JUMP_MS;
  };
  async function signed(key: BitgetCredentials, method: 'GET' | 'POST', path: string, params: Record<string, string>, { signal, beforeSend, beforeRead }: { signal: AbortSignal; beforeSend?: () => void; beforeRead?: () => void }): Promise<BitgetReply> {
    const mutation = beforeSend !== undefined;
    const fail = (message: string): VenueError => new VenueError(mutation ? 'not-sent' : 'read-failed', message);
    if (signal.aborted) throw fail('请求已取消，未发送');
    if (stale()) {
      try { await syncClock(signal); } catch (error) { throw fail(`Bitget 时钟校对失败${mutation ? '，请求未发送' : ''}：${describe(error)}`); }
    }
    if (!mutation) beforeRead?.();
    const query = mutation ? '' : bitgetQuery(params, path), body = mutation ? JSON.stringify(params) : '';
    let headers: Record<string, string>, signedAt: number;
    try {
      signedAt = now() + offset;
      headers = bitgetHeaders(key, { timestamp: String(signedAt), method, requestPath: path, query, body });
    } catch (error) { throw fail(`Bitget 请求签名失败：${describe(error)}`); }
    // 非 JSON 的应答（网关 429/5xx 页面）也要按状态码归类，不能一律当成解析失败。
    const reply = toBitgetReply(await exchange(fetchImpl, timeoutMs, { url: `${BITGET_HOST}${path}${query ? `?${query}` : ''}`, method, headers, allowUnparsed: true, ...(mutation ? { body } : {}) }, {
      signal,
      ...(mutation ? {
        beforeSend: () => {
          if (now() + offset - signedAt > SIGN_FRESH_MS) throw new Error('签名已超过时效');
          beforeSend();
        },
      } : {}),
    }));
    // 时间戳被拒说明校对已不可信：下一次请求先重新校对。
    if (classify(reply) === 'timestamp') synced = null;
    return reply;
  }
  // 校时采样发生在请求发出和收到之间。只按单调耗时推算交易所时间，不使用签名的墙钟偏移。
  function serverWindow(startMono: number) {
    const endMono = monotonic();
    if (!synced || stale() || endMono < startMono || synced.mono < synced.sentMono
      || synced.mono - synced.sentMono > CLOCK_ROUND_TRIP_MS) return null;
    return {
      earliest: synced.server + Math.floor(Math.max(0, startMono - synced.mono)),
      latest: synced.server + Math.ceil(endMono - synced.sentMono),
    };
  }
  return { signed, serverWindow, invalidateClock: () => { synced = null; } };
}

export interface BitgetSignedGetOptions { market?: BitgetMarket; fetchImpl?: FetchLike; now?: () => number; monotonic?: () => number; timeoutMs?: number }
/** 账户保存时核对凭据用的已签名 GET（verifyBitgetAccount 的 request 参数）。失败抛 VenueError，由核对按「暂时无法核实」处理。 */
export function createBitgetSignedGet(options: BitgetSignedGetOptions = {}): BitgetSignedGet {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, monotonic = options.monotonic ?? (options.now ? options.now : () => performance.now()), timeoutMs = options.timeoutMs ?? 8_000;
  const rest = createBitgetRest({ market: options.market ?? createBitgetMarket({ fetchImpl, now, timeoutMs }), fetchImpl, now, monotonic, timeoutMs });
  return (key, path, params, signal) => rest.signed(key, 'GET', path, params, { signal });
}

/** 独立策略按自己的账户绑定核仓。只提供 UTA 持仓读取，单独校时，不共用原生凭据或缓存。 */
export function createBitgetUtaPositionLookup(options: BitgetSignedGetOptions) {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, monotonic = options.monotonic ?? (() => performance.now());
  const timeoutMs = options.timeoutMs ?? 8_000;
  const market = options.market ?? createBitgetMarket({ fetchImpl, now, timeoutMs: Math.min(15_000, Math.max(100, timeoutMs)) });
  const rest = createBitgetRest({ market, fetchImpl, now, monotonic, timeoutMs });
  const read = createUtaPositionReader(rest, monotonic, TIMESTAMP_WINDOW_MS);
  return async (key: BitgetCredentials, binding: string, signal: AbortSignal, checkBinding: () => void) => {
    const assertCurrent = () => {
      if (signal.aborted) throw new ShapeError('Bitget 统一账户持仓读取已取消');
      checkBinding();
    };
    const result = await read({
      // 传输阶段结束后上层会释放 signal。交付时仍须独立复核账户与实仓，取消由所在操作检查。
      binding, assertCurrent: checkBinding,
      async get(path, params) {
        const reply = await rest.signed(key, 'GET', path, params, { signal, beforeRead: assertCurrent });
        signal.throwIfAborted();
        if (classify(reply) !== 'ok') throw new ShapeError(`Bitget 持仓核验失败（HTTP ${reply.status}，错误码 ${reply.code ?? '未知'}）`);
        return reply;
      },
    });
    signal.throwIfAborted();
    result.confirm();
    return result;
  };
}

export interface BitgetConnectorOptions {
  /** 当前可用的凭据；null 表示未配置或已移除。每次调用都重新取，连接器不留密钥。 */
  credentials: () => BitgetKey | null;
  market?: BitgetMarket;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** 单调毫秒，用来发现本机时钟在上次校对后被拨动；只注入 now 时两者共用（测试）。 */
  monotonic?: () => number;
  timeoutMs?: number;
}

interface PositionLine { row: Record<string, unknown>; venueSymbol: string; side: PositionSide; quantity: string; marginMode: 'cross' | 'isolated' }

export function createBitgetConnector(options: BitgetConnectorOptions): VenueConnector {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, monotonic = options.monotonic ?? (options.now ? options.now : () => performance.now()), timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) throw new Error('Bitget 连接器单次请求超时须在 100–15000 毫秒之间');
  const market = options.market ?? createBitgetMarket({ fetchImpl, now, timeoutMs });
  const rest = createBitgetRest({ market, fetchImpl, now, monotonic, timeoutMs });
  /**
   * 交易所最近一次明确拒绝这组凭据的本机时刻（按 API Key 与凭据版本）。之后不再下单，直到一次在拒绝之后才开始的完整核对
   * （preflight）通过（L209）：拒绝之前发出、之后才到的成功应答不能解除拒绝。
   */
  let denial: { apiKey: string; credentialVersion: number; at: number } | null = null;
  const deniedFor = (key: BitgetKey): boolean => denial !== null && denial.apiKey === key.apiKey && denial.credentialVersion === key.credentialVersion;

  function credentialsOf(binding: AccountBinding, mutation: boolean): BitgetKey {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== 'bitget' || binding.environment !== 'mainnet' || binding.accountMode !== 'one-way') fail('Bitget 实盘连接器只接受 mainnet 的 Bitget 单向持仓账户');
    let key: BitgetKey | null;
    try { key = options.credentials(); } catch { return fail('Bitget 凭据不可用'); }
    if (!key) return fail('Bitget 账户未配置或已移除');
    if (key.userId !== binding.accountId || key.credentialVersion !== binding.credentialVersion) fail('Bitget 账户已更换，与本次操作绑定的账户不一致');
    if (mutation && deniedFor(key)) fail('Bitget 曾明确拒绝这组凭据，须重新通过启动核对后才能下单');
    return key;
  }

  async function call(key: BitgetKey, method: 'GET' | 'POST', path: string, params: Record<string, string>, signal: AbortSignal, beforeRequest?: () => void): Promise<{ reply: BitgetReply; outcome: Outcome }> {
    const reply = await rest.signed(key, method, path, params, { signal, ...(method === 'GET' ? { beforeRead: beforeRequest } : { beforeSend: beforeRequest }) });
    const outcome = key.uta && reply.code === '25204' && [200, 400, 404].includes(reply.status) ? 'not-found'
      : key.uta && reply.code && UTA_REJECTED.has(reply.code) && [200, 400].includes(reply.status) ? 'rejected' : classify(reply);
    if (outcome === 'denied') denial = { apiKey: key.apiKey, credentialVersion: key.credentialVersion, at: now() };
    return { reply, outcome };
  }
  // 仅查单允许明确的查无错误码，成功应答里 data 为空不是查无（L039）。
  async function readReply(key: BitgetKey, path: string, params: Record<string, string>, signal: AbortSignal, { allowNotFound, beforeRead }: { allowNotFound?: boolean; beforeRead?: () => void } = {}): Promise<BitgetReply> {
    const { reply, outcome } = await call(key, 'GET', path, params, signal, beforeRead);
    if (outcome === 'ok') return reply;
    if (outcome === 'not-found' && allowNotFound && [200, 400, 404].includes(reply.status)
      && (!key.uta || reply.code === '25204') && isBitgetWriteRefusal(reply.raw, { clientOid: params.clientOid, symbol: params.symbol })) {
      return { ...reply, data: NOT_FOUND };
    }
    throw new VenueError('read-failed', `Bitget 读取失败（${failureText(reply)}）`);
  }
  async function read(key: BitgetKey, path: string, params: Record<string, string>, signal: AbortSignal, allowNotFound = false, beforeRead?: () => void): Promise<unknown> {
    return (await readReply(key, path, params, signal, { allowNotFound, beforeRead })).data;
  }
  const sameBitgetKey = (a: BitgetKey, b: BitgetKey): boolean =>
    Boolean(a.uta) === Boolean(b.uta)
    && a.apiKey === b.apiKey
    && a.apiSecret === b.apiSecret
    && a.passphrase === b.passphrase;
  /** 发送前最后一刻再核对一次凭据文件（L207），再交给执行器的守卫。 */
  const guard = (binding: AccountBinding, key: BitgetKey, beforeSend: () => void) => (): void => {
    const current = credentialsOf(binding, true);
    if (!sameBitgetKey(current, key)) throw new Error('Bitget 凭据已更换');
    beforeSend();
  };

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Bitget 应答无法使用：${error.message}`);
      throw error;
    }
  }

  /** 一笔委托的全部成交：按 endId 翻页，合计数量与按最小单位加权的均价；游标不前进或超过页数上限都按读取失败。 */
  async function fillsOf(key: BitgetKey, venueSymbol: string, orderId: string, clientOid: string, request: OrderRequest, signal: AbortSignal, expected: string,
    getPage: (params: Record<string, string>) => Promise<unknown>, first?: PromiseSettledResult<unknown>, beforeRead?: () => void): Promise<{ quantity: string; averagePrice: string | null }> {
    let size = 0n, value = 0n, cursor: string | undefined;
    const seen = new Set<string>();
    const checkCursor = createPageCursorGuard('成交明细翻页不前进');
    let byOrderOnly = false;
    for (let page = 0; page < MAX_FILL_PAGES; page++) {
      const params = byOrderOnly ? { orderId, ...(cursor ? { cursor } : {}) } : { ...utaPageParams(cursor), orderId };
      if (page === 0 && first?.status === 'rejected') throw first.reason;
      let uta = key.uta ? orderFillPage(page === 0 && first?.status === 'fulfilled' ? first.value : await getPage(params), page + 1) : null;
      // A positive order detail cannot be settled from an empty first page. Retry once with Bitget's
      // orderId-only query and keep the same filter on subsequent pages. Never merge two result sets.
      if (uta && page === 0 && !uta.rows.length && !isZero(expected)) {
        byOrderOnly = true;
        uta = orderFillPage(await getPage({ orderId }), 1);
      }
      const data = uta ? { fillList: uta.rows, endId: uta.next } : record(await read(key, '/api/v2/mix/order/fills', { productType: BITGET_PRODUCT_TYPE, symbol: venueSymbol, orderId, limit: String(PAGE_SIZE), ...(cursor ? { idLessThan: cursor } : {}) }, signal, false, beforeRead), '成交明细');
      const rows = data.fillList === null || data.fillList === undefined ? [] : list(data.fillList, '成交明细', PAGE_SIZE);
      for (const item of rows) {
        const row = record(item, '成交明细');
        if (identifier(row.orderId, '成交的委托编号') !== orderId || row.symbol !== venueSymbol) throw new ShapeError('成交明细的委托或合约与请求不一致');
        if (uta && row.clientOid !== undefined && row.clientOid !== clientOid) throw new ShapeError('成交明细的客户订单号与请求不一致');
        if (row.side !== undefined && row.side !== request.side) throw new ShapeError('成交明细的方向与委托不一致');
        if (uta) checkUtaCloseSide(row.tradeSide, request);
        const tradeId = identifier(row.tradeId, '成交编号');
        if (seen.has(tradeId)) throw new ShapeError('成交编号重复');
        seen.add(tradeId);
        const quantity = units(bitgetDecimal(row.baseVolume, '成交数量'));
        size += quantity; value += quantity * units(bitgetDecimal(row.price, '成交价格'));
      }
      if (uta ? !uta.next : rows.length < PAGE_SIZE) return { quantity: fromUnits(size), averagePrice: size === 0n ? null : fromUnits(value / size) };
      const next = identifier(data.endId, '分页游标');
      checkCursor(next);
      cursor = next;
    }
    throw new ShapeError(`成交明细超过 ${MAX_FILL_PAGES} 页，无法确认读全`);
  }

  /**
   * 按交易所编号（没有时按 clientOid）读原单。null 只在交易所答明确的查无错误码时返回。成交量取委托详情的 baseVolume，并要求与成交
   * 明细的合计一致；两头对不上（含索引滞后）、满页或读不懂都按读取失败，等下一次再读，不采信任何一边。均价取逐笔加权，
   * 与详情里的 priceAvg 相差超过一个价格步长视为矛盾。
   */
  async function findOrder(binding: AccountBinding, key: BitgetKey, request: OrderRequest, signal: AbortSignal, kind: 'read-failed' | 'uncertain', remoteId?: string | null): Promise<OrderReport | null> {
    const clientOid = toClientOid(request.clientOrderId);
    if (!clientOid || !bitgetSymbolOf(request.symbol)) throw new VenueError('read-failed', 'Bitget 查单：合约或客户订单号无效');
    const byId = remoteId != null && /^\d{1,30}$/.test(remoteId);
    let observed = 0n, claimed = 0n, expectedId = byId ? remoteId! : null, observedAt = 0;
    try {
      const spec = await market.spec(request.symbol, signal);
      const lookup: Record<string, string> = byId ? { orderId: remoteId! } : { clientOid };
      const beforeRead = () => {
        const current = credentialsOf(binding, false);
        if (!sameBitgetKey(current, key) || signal.aborted) throw new VenueError('read-failed', 'Bitget 核单中账户已更换或请求已取消');
      };
      const seenFills = new Set<string>();
      const getPage = async (params: Record<string, string>) => {
        const page = (await readReply(key, UTA.fills, params, signal, { beforeRead })).data;
        // A different owner of the exact ID vetoes cancellation even if detail failed or a sibling row is bad.
        if (isRecord(page) && Array.isArray(page.list) && expectedId) {
          const sameId = (value: unknown) => value === expectedId || (Number.isSafeInteger(value) && String(value) === expectedId);
          for (const row of page.list) if (isRecord(row) && sameId(row.orderId)) {
            checkOrderOwner(expectedId, row.clientOid, expectedId, clientOid, kind, UTA_CLIENT_ID);
          }
          for (const row of page.list) {
            if (!isRecord(row) || !sameId(row.orderId) || row.symbol !== spec.venueSymbol || row.category !== BITGET_PRODUCT_TYPE
              || row.side !== request.side || (row.clientOid !== undefined && row.clientOid !== clientOid)) continue;
            // Evidence collection is independent per row. The strict parser below still rejects a bad page.
            try {
              const execId = identifier(row.execId, '成交编号'), quantity = units(bitgetDecimal(row.execQty, '成交数量'));
              if (seenFills.has(execId)) continue;
              seenFills.add(execId);
              observed += quantity;
            } catch (error) { if (!(error instanceof ShapeError)) throw error; }
          }
        }
        return page;
      };
      const detail = key.uta ? readReply(key, UTA.detail, lookup, signal, { allowNotFound: true, beforeRead }).then(r => r.data)
        : read(key, '/api/v2/mix/order/detail', { symbol: spec.venueSymbol, productType: BITGET_PRODUCT_TYPE, ...lookup }, signal, true, beforeRead);
      // Overlap one read for an exact exchange ID only. Let ownership conflicts take precedence over page errors.
      let data: unknown, first: PromiseSettledResult<unknown> | undefined;
      if (key.uta && byId) {
        const [info, page] = await Promise.allSettled([detail, getPage({ ...utaPageParams(), ...lookup })]);
        if (page.status === 'rejected' && page.reason instanceof OrderOwnerConflict) throw page.reason;
        if (info.status === 'rejected') throw info.reason;
        data = info.value;
        first = page;
      } else data = await detail;
      if (data === NOT_FOUND) {
        if (first?.status === 'rejected') throw first.reason;
        if (first && orderFillPage(first.value, 1).rows.length) throw new ShapeError('委托查无但存在成交明细，稍后重读');
        beforeRead();
        return null;
      }
      // 同号异主必须先于品种、状态和持仓模式判定，否则普通读错可能触发对异单的撤单。
      const raw = record(data, '委托详情');
      const id = checkedOrderId(raw.orderId, byId ? remoteId : null);
      checkOrderOwner(id, raw.clientOid, byId ? remoteId : null, clientOid, kind, key.uta ? UTA_CLIENT_ID : CLIENT_ID);
      expectedId = id;
      const row = key.uta ? utaOrder(raw, request) : raw;
      if (row.symbol !== spec.venueSymbol) throw new ShapeError('委托的合约与请求不一致');
      if (row.clientOid !== clientOid || row.side !== request.side) throw new ShapeError('委托的客户订单号或方向与请求不一致');
      if (row.orderType !== request.type) throw new ShapeError('委托类型与请求不一致');
      if (row.marginMode !== 'crossed' || (row.marginCoin !== undefined && String(row.marginCoin).toUpperCase() !== 'USDT')) throw new ShapeError('委托的保证金模式或币种与请求不一致');
      if ((row.posMode !== undefined && row.posMode !== 'one_way_mode') || (row.posSide !== undefined && row.posSide !== '' && row.posSide !== 'net')) throw new ShapeError('委托不是单向持仓委托');
      if (row.reduceOnly !== (request.reduceOnly ? 'YES' : 'NO')) throw new ShapeError('委托的只减仓标记与请求不一致');
      if (request.type === 'limit') {
        if (cmp(bitgetDecimal(row.price, '委托价格'), request.limitPrice!) !== 0) throw new ShapeError('委托价格与请求不一致');
        if (typeof row.force !== 'string' || row.force.toLowerCase() !== bitgetForce(request)) {
          throw new ShapeError(request.timeInForce === 'gtx' ? '委托不是 Post-Only' : '委托不是 IOC');
        }
      }
      const quantity = bitgetDecimal(row.size, '委托数量'), filled = nonnegativeOrZero(row.baseVolume, '成交数量');
      if (cmp(quantity, request.quantity) !== 0) throw new ShapeError('委托数量与请求不一致');
      if (cmp(filled, quantity) > 0) throw new ShapeError('成交数量超过委托数量');
      const state = typeof row.state === 'string' ? row.state : typeof row.status === 'string' ? row.status : '';
      if (!Object.hasOwn(ORDER_STATES, state)) throw new ShapeError(`委托状态 ${state.slice(0, 32) || '缺失'} 无法识别`);
      const terminal = TERMINAL_STATES.has(state);
      if (state === 'filled' && cmp(filled, quantity) !== 0) throw new ShapeError('全部成交的委托成交数量不足');
      const updatedAt = millis(firstTimestamp(row.uTime, row.cTime), '委托更新时间');
      observedAt = updatedAt;
      claimed = units(filled);
      const fills = await fillsOf(key, spec.venueSymbol, id, clientOid, request, signal, filled, getPage, first, beforeRead);
      beforeRead();
      if (key.uta) {
        // Preserve the verified ID's timestamp and positive quantity even if tradeSide conflicts.
        checkUtaCloseSide(row.tradeSide, request);
      }
      if (cmp(fills.quantity, filled) !== 0) throw new ShapeError('委托的成交量与成交明细合计不一致，稍后重读');
      const listed = row.priceAvg === undefined || row.priceAvg === null || row.priceAvg === '' ? null : bitgetDecimal(row.priceAvg, '成交均价', 'nonnegative');
      const averagePrice = fills.averagePrice;
      if (averagePrice === null && listed !== null && !isZero(listed)) throw new ShapeError('零成交委托有非零均价，稍后重读');
      if (averagePrice !== null && listed !== null && !isZero(listed) && cmp(absolute(sub(averagePrice, listed)), spec.tickSize) > 0) throw new ShapeError('委托的成交均价与成交明细不一致');
      let status: OrderStatus = ORDER_STATES[state]!;
      if (!terminal) status = isZero(filled) ? 'new' : 'partially-filled';
      return {
        clientOrderId: request.clientOrderId, remoteId: id, symbol: request.symbol, side: request.side, quantity, filledQuantity: filled, averagePrice,
        status, terminal, updatedAt,
      };
    } catch (error) {
      if (error instanceof OrderOwnerConflict) throw error;
      const floor = observed > claimed ? observed : claimed;
      if (key.uta && expectedId && floor > 0n) {
        throw new OrderFillFloor(kind, `Bitget 委托回报无法使用：${describe(error)}`, expectedId, { updatedAt: observedAt, filledQuantity: fromUnits(floor) });
      }
      if (error instanceof ShapeError) throw new VenueError(kind, `Bitget 委托回报无法使用：${error.message}`);
      if (error instanceof VenueError && error.kind === 'read-failed' && kind === 'uncertain' && error.constructor === VenueError) throw new VenueError('uncertain', error.message);
      throw error;
    }
  }

  const readUtaPositions = createUtaPositionReader(rest, monotonic, TIMESTAMP_WINDOW_MS);

  const assertCurrentKey = (binding: AccountBinding, key: BitgetKey, signal: AbortSignal) => (): void => {
    const current = credentialsOf(binding, false);
    if (!sameBitgetKey(current, key) || deniedFor(key) || signal.aborted) {
      throw new VenueError('read-failed', 'Bitget 持仓复核中止，账户已更换、不可用或请求已取消');
    }
  };

  /** 全部 USDT 保证金持仓（该接口不分页，一次给全）。 */
  async function allPositions(key: BitgetKey, signal: AbortSignal, binding: AccountBinding) {
    const assertCurrent = assertCurrentKey(binding, key, signal);
    const uta = key.uta ? await readUtaPositions({
      binding: key.userId + ':' + key.credentialVersion,
      assertCurrent,
      get: (path, params) => readReply(key, path, params, signal, { beforeRead: assertCurrent }),
    }) : null;
    const rows = uta ? uta.rows
      : list(await read(key, '/api/v2/mix/position/all-position', { productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT' }, signal, false, assertCurrent), '持仓列表', 2_000);
    if (!uta) assertCurrent();
    const lines = rows.map((item): PositionLine => {
      const row = record(item, '持仓');
      if (typeof row.symbol !== 'string' || (!key.uta && !/^[A-Z0-9]{1,40}$/.test(row.symbol))) throw new ShapeError('持仓合约名无效');
      if (row.marginCoin !== undefined && String(row.marginCoin).toUpperCase() !== 'USDT') throw new ShapeError('持仓保证金币种不是 USDT');
      if (row.holdSide !== 'long' && row.holdSide !== 'short') throw new ShapeError('持仓方向无法识别');
      if (row.posMode !== undefined && row.posMode !== 'one_way_mode') throw new ShapeError(row.posMode === 'hedge_mode' ? 'Bitget 账户是双向持仓，只支持单向持仓' : '持仓模式无法识别');
      if (row.marginMode !== 'crossed' && row.marginMode !== 'isolated') throw new ShapeError('持仓保证金模式无法识别');
      return { row, venueSymbol: row.symbol, side: row.holdSide, quantity: bitgetDecimal(row.total, '持仓数量', 'nonnegative'), marginMode: row.marginMode === 'crossed' ? 'cross' as const : 'isolated' as const };
    });
    return { lines, confirm: uta?.confirm };
  }

  const capabilities: ConnectorCapabilities = {
    // 执行器的 34 位客户订单号去掉短横线后作为 clientOid 发出（至多 32 位）。
    transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 34,
    requestValidityMs: BITGET_REQUEST_VALIDITY_MS, postOnly: true,
  };

  const connector: VenueConnector = {
    venue: 'bitget',
    capabilities,
    available: () => { try { const key = options.credentials(); return key !== null && !deniedFor(key); } catch { return false; } },
    matchesBinding: (binding: AccountBinding) => {
      try { const key = options.credentials(); return key !== null && !deniedFor(key) && key.userId === binding.accountId && key.credentialVersion === binding.credentialVersion; } catch { return false; }
    },

    preflight: async (binding: AccountBinding, { signal }: CallOptions) => {
      const key = credentialsOf(binding, false), startedAt = now();
      let verified: { userId: string };
      try { verified = await verifyBitgetAccount(async (_credentials, path, params, inner) => (await call(key, 'GET', path, params, inner)).reply, key, signal, key.uta ? 'uta' : 'classic'); }
      catch (error) {
        if (error instanceof BitgetAccountDenied) throw new PreflightError(error.message);
        throw new VenueError('read-failed', describe(error));
      }
      if (verified.userId !== binding.accountId) throw new PreflightError(`Bitget 密钥属于用户 ${maskBitget(verified.userId)}，与配置的账户不一致`);
      if (denial && deniedFor(key) && startedAt > denial.at) denial = null;
    },

    instrument: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Instrument> => bitgetInstrument(await market.spec(symbol, signal))),

    quote: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Quote> => {
      const book = await market.book(symbol, signal);
      return parseQuote({ venue: 'bitget', symbol, bid: book.bids[0]!.price, ask: book.asks[0]!.price, sourceTime: book.sourceTime, receivedAt: book.receivedAt, connectionGeneration: 0, sequence: null, complete: true }, 'bitget', symbol);
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      // 快照的时效从开始取样算：之后读到的每一项都不早于这一刻。
      const startedAt = now(), key = credentialsOf(binding, false);
      const assertCurrent = assertCurrentKey(binding, key, signal);
      if (symbols.length === 0 || symbols.some(symbol => !bitgetSymbolOf(symbol))) throw new VenueError('read-failed', '账户快照的合约无效');
      const wanted = new Map(symbols.map(symbol => [bitgetSymbolOf(symbol)!.venueSymbol, symbol]));
      const positions: Position[] = [], openOrders: OpenOrder[] = [], positionModes: Record<string, 'one-way'> = {};
      if (key.uta) {
        checkUtaSettings(await read(key, UTA.settings, {}, signal, false, assertCurrent), key.userId, [...wanted.keys()]);
        for (const symbol of wanted.values()) positionModes[symbol] = 'one-way';
        const { orders, plans } = await utaActiveOrders((path, params) => read(key, path, params, signal, false, assertCurrent));
        const seen = new Set<string>();
        for (const [rows, plan] of [[orders, false], [plans, true]] as const) {
          for (const row of rows) {
            const symbol = wanted.get(String(row.symbol));
            if (!symbol) continue;
            const id = (plan ? 'plan-' : '') + identifier(row.orderId, '委托编号');
            if (seen.has(id)) throw new ShapeError('Bitget 统一账户挂单重复');
            seen.add(id);
            const oid = !plan && typeof row.clientOid === 'string' && UTA_CLIENT_ID.test(row.clientOid) ? row.clientOid : null;
            openOrders.push({ symbol, remoteId: id, clientOrderId: oid ? fromClientOid(oid) ?? oid : null });
          }
        }
      } else for (const [venueSymbol, symbol] of wanted) {
        const settings = record(await read(key, '/api/v2/mix/account/account', { symbol: venueSymbol, productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT' }, signal, false, assertCurrent), '合约账户');
        if (settings.posMode !== 'one_way_mode') throw new VenueError('read-failed', settings.posMode === 'hedge_mode' ? 'Bitget 合约账户是双向持仓，只支持单向持仓' : 'Bitget 持仓模式无法确认');
        if (settings.marginMode !== 'crossed') throw new VenueError('read-failed', settings.marginMode === 'isolated' ? `Bitget ${venueSymbol} 是逐仓模式，只支持全仓` : `Bitget ${venueSymbol} 的保证金模式无法确认`);
        positionModes[symbol] = 'one-way';
        // 先委托后持仓：两次读取之间成交的委托，仍会出现在后读的持仓里。
        const seenOrders = new Set<string>();
        const checkCursor = createPageCursorGuard('活动委托翻页不前进');
        let cursor: string | undefined;
        for (let page = 0; ; page++) {
          if (page >= MAX_ORDER_PAGES) throw new ShapeError(`活动委托超过 ${MAX_ORDER_PAGES} 页`);
          const data = record(await read(key, '/api/v2/mix/order/orders-pending', { productType: BITGET_PRODUCT_TYPE, symbol: venueSymbol, limit: String(PAGE_SIZE), ...(cursor ? { idLessThan: cursor } : {}) }, signal, false, assertCurrent), '活动委托');
          const rows = data.entrustedList === null || data.entrustedList === undefined ? [] : list(data.entrustedList, '活动委托', PAGE_SIZE);
          for (const item of rows) {
            const row = record(item, '活动委托');
            if (row.symbol !== venueSymbol) throw new ShapeError('活动委托合约与请求不一致');
            const id = identifier(row.orderId, '交易所订单号');
            if (row.state !== undefined && row.status !== undefined && row.state !== row.status) throw new ShapeError('活动委托状态字段不一致');
            const state = typeof row.state === 'string' ? row.state : typeof row.status === 'string' ? row.status : '';
            if (!WORKING_STATES.has(state)) throw new ShapeError(`活动委托状态 ${state.slice(0, 32) || '缺失'} 无法识别`);
            if (seenOrders.has(id)) throw new ShapeError('活动委托重复（翻页不前进）');
            seenOrders.add(id);
            const clientOid = typeof row.clientOid === 'string' && /^[\x21-\x7e]{1,64}$/.test(row.clientOid) ? row.clientOid : null;
            openOrders.push({ symbol, clientOrderId: clientOid === null ? null : fromClientOid(clientOid) ?? clientOid, remoteId: id });
          }
          if (rows.length < PAGE_SIZE) break;
          const next = identifier(data.endId, '分页游标');
          checkCursor(next);
          cursor = next;
        }
        // 计划委托（条件单/止盈止损/追踪委托）随时可能触发成交，分页纳入外部活动委托（P1-7）。
        const seenPlanOrders = new Set<string>();
        for (const planType of PLAN_TYPES) {
          const checkPlanCursor = createPageCursorGuard('计划委托翻页不前进');
          const seenInPlanType = new Set<string>();
          let planCursor: string | undefined;
          for (let page = 0; ; page++) {
            if (page >= MAX_ORDER_PAGES) throw new ShapeError(`计划委托超过 ${MAX_ORDER_PAGES} 页`);
            const data = record(await read(key, '/api/v2/mix/order/orders-plan-pending', {
              productType: BITGET_PRODUCT_TYPE, symbol: venueSymbol, planType, limit: String(PAGE_SIZE), ...(planCursor ? { idLessThan: planCursor } : {}),
            }, signal, false, assertCurrent), '计划委托');
            const rows = data.entrustedList === null || data.entrustedList === undefined ? [] : list(data.entrustedList, '计划委托', PAGE_SIZE);
            for (const item of rows) {
              const row = record(item, '计划委托');
              if (row.symbol !== venueSymbol) throw new ShapeError('计划委托合约与请求不一致');
              const id = identifier(row.orderId, '计划委托编号');
              if (seenInPlanType.has(id)) throw new ShapeError('计划委托重复（翻页不前进）');
              seenInPlanType.add(id);
              if (seenPlanOrders.has(id)) continue;
              seenPlanOrders.add(id);
              openOrders.push({ symbol, clientOrderId: null, remoteId: `plan-${id}` });
            }
            if (rows.length < PAGE_SIZE) break;
            const next = identifier(data.endId, '计划委托分页游标');
            checkPlanCursor(next);
            planCursor = next;
          }
        }
      }
      const seen = new Set<string>();
      const { lines, confirm } = await allPositions(key, signal, binding);
      confirm?.();
      assertCurrent();
      for (const line of lines) {
        const symbol = wanted.get(line.venueSymbol);
        if (symbol === undefined || isZero(line.quantity)) continue;
        if (line.marginMode !== 'cross') throw new VenueError('read-failed', `Bitget ${line.venueSymbol} 有逐仓持仓，只支持全仓`);
        if (seen.has(symbol)) throw new ShapeError('同一合约的持仓重复');
        seen.add(symbol);
        positions.push({ symbol, side: line.side, quantity: line.quantity });
      }
      return { venue: 'bitget', accountId: key.userId, positionModes, positions, openOrders, receivedAt: startedAt };
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode, expectedAssetClass, ackOnly }: PlaceOptions): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `Bitget 委托未发送：${message}`); };
      const clientOid = toClientOid(request.clientOrderId);
      if (!clientOid) return refuse('客户订单号格式无效');
      if (!bitgetSymbolOf(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      try { bitgetDecimal(request.quantity, '数量'); if (request.limitPrice !== null) bitgetDecimal(request.limitPrice, '限价'); } catch { refuse('数量或价格无效'); }
      if (request.type === 'market' ? request.limitPrice !== null || (request.timeInForce !== undefined && request.timeInForce !== 'ioc')
        : request.type !== 'limit' || request.limitPrice === null || (request.timeInForce !== 'ioc' && request.timeInForce !== 'gtx')) {
        refuse('限价单须带价格并标明 IOC 或 Post-Only，市价单不带价格');
      }
      if (positionMode !== undefined && positionMode !== 'one-way') refuse('持仓模式与已确认的委托不一致');
      if (positionSideOf(request.side, request.reduceOnly) !== request.positionSide) refuse('仓位方向与买卖方向、只减仓标记不一致');
      const key = credentialsOf(binding, true);
      let spec: BitgetSpec;
      try {
        spec = await market.spec(request.symbol, signal);
        if (expectedAssetClass !== undefined && spec.assetClass !== expectedAssetClass) throw new ShapeError('合约类别与预览时不一致');
        if (!isMultiple(request.quantity, spec.quantityStep)) throw new ShapeError('数量不是数量步长的整数倍');
        if (cmp(request.quantity, spec.minQuantity) < 0) throw new ShapeError('数量低于最小下单量');
        if (cmp(request.quantity, request.type === 'market' ? spec.maxMarketQuantity : spec.maxQuantity) > 0) throw new ShapeError('数量超过单笔上限');
        if (request.type === 'limit' && !isMultiple(request.limitPrice!, spec.tickSize)) throw new ShapeError('限价不是价格步长的整数倍');
      } catch (error) { return refuse(describe(error)); }
      // 单向持仓不传 tradeSide；全仓、USDT 保证金。
      const body: Record<string, string> = {
        symbol: spec.venueSymbol, productType: BITGET_PRODUCT_TYPE, marginMode: 'crossed', marginCoin: 'USDT', size: request.quantity, side: request.side,
        orderType: request.type, ...(request.type === 'limit' ? { price: request.limitPrice!, force: bitgetForce(request) } : {}), clientOid, reduceOnly: request.reduceOnly ? 'YES' : 'NO',
      };
      const { reply, outcome } = await call(key, 'POST', key.uta ? UTA.place : '/api/v2/mix/order/place-order', key.uta ? utaPlace(body) : body, signal, guard(binding, key, beforeSend));
      if (outcome !== 'ok') throw writeFailure(reply, outcome, '委托', { clientOid, symbol: spec.venueSymbol });
      let orderId: string | null;
      try {
        const data = record(reply.data, '下单回执');
        if (data.clientOid !== undefined && data.clientOid !== null && data.clientOid !== clientOid) throw new ShapeError('下单回执的客户订单号与请求不一致');
        // 单向持仓下最新的只减仓单可能不带 orderId（官方说明），按 clientOid 查单补上。
        orderId = data.orderId === undefined || data.orderId === null || data.orderId === '' ? null : identifier(data.orderId, '交易所订单号');
      } catch (error) { throw new VenueError('uncertain', `Bitget 下单回执无法使用：${describe(error)}`); }
      const ack: OrderReport | null = orderId === null ? null : {
        clientOrderId: request.clientOrderId, remoteId: orderId, symbol: request.symbol, side: request.side, quantity: request.quantity,
        filledQuantity: '0', averagePrice: null, status: 'acknowledged', terminal: false, updatedAt: now(),
      };
      if (ackOnly && ack) return ack;
      // 受理应答不带成交信息（含 IOC 部分成交）：成交量一律由查单与成交明细确认。
      let report: OrderReport | null;
      try { report = await findOrder(binding, key, request, signal, 'read-failed', orderId); }
      catch (error) {
        if (error instanceof OrderOwnerConflict) throw new OrderOwnerConflict('uncertain', error.message);
        if (error instanceof OrderFillFloor && !ack) throw new OrderFillFloor('uncertain', error.message, error.remoteId, error.floor);
        if (error instanceof VenueError && error.kind === 'read-failed') {
          if (ack) return ack;
          throw new VenueError('uncertain', `Bitget 委托已受理但应答没有交易所订单号，查单也失败：${describe(error)}`);
        }
        throw error;
      }
      if (report) return report;
      if (ack) return ack;
      throw new VenueError('uncertain', 'Bitget 委托已受理但应答没有交易所订单号，暂时也查不到该委托');
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId }: OrderLookupOptions): Promise<OrderReport | null> {
      return findOrder(binding, credentialsOf(binding, false), request, signal, 'read-failed', remoteId);
    },

    async cancel(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, remoteId, onCancelEvidence }: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      const clientOid = toClientOid(request.clientOrderId), resolved = bitgetSymbolOf(request.symbol);
      if (!clientOid || !resolved) throw new VenueError('not-sent', 'Bitget 撤单未发送：合约或客户订单号无效');
      const key = credentialsOf(binding, true);
      const byId = remoteId != null && /^\d{1,30}$/.test(remoteId);
      const body = { symbol: resolved.venueSymbol, productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT', ...(byId ? { orderId: remoteId! } : { clientOid }) };
      const { reply, outcome } = await call(key, 'POST', key.uta ? UTA.cancel : '/api/v2/mix/order/cancel-order', key.uta ? { category: BITGET_PRODUCT_TYPE, ...utaOrderId(body) } : body, signal, guard(binding, key, beforeSend));
      // 撤单应答只说明是否受理（已成交或已撤的单答「无单可撤」）；委托的结局一律以查单为准。
      let refused: string | null = null;
      if (outcome === 'nothing-to-cancel' || outcome === 'not-found') {
        if (!isBitgetWriteRefusal(reply.raw, { clientOid, symbol: resolved.venueSymbol })) {
          throw new VenueError('uncertain', 'Bitget 撤单拒单回报与委托信息冲突');
        }
        refused = failureText(reply);
      } else if (outcome !== 'ok') throw writeFailure(reply, outcome, '撤单', { clientOid, symbol: resolved.venueSymbol });
      else {
        const data = isRecord(reply.data) ? reply.data : null;
        if (!data) throw new VenueError('uncertain', 'Bitget 撤单应答读不懂');
        let canceledId: string;
        try { canceledId = checkedOrderId(data.orderId, byId ? remoteId : null); }
        catch { throw new VenueError('uncertain', 'Bitget 撤单应答读不懂'); }
        // 泛化校验前先核对归属，避免把他人订单的 clientOid 降级成普通 uncertain（P1-6）。
        checkOrderOwner(canceledId, data.clientOid, byId ? remoteId : null, clientOid, 'uncertain', key.uta ? UTA_CLIENT_ID : CLIENT_ID);
        if (data.clientOid !== undefined && data.clientOid !== null && data.clientOid !== '' && data.clientOid !== clientOid) {
          throw new VenueError('uncertain', 'Bitget 撤单应答读不懂');
        }
      }
      let report: OrderReport | null;
      try { report = await findOrder(binding, key, request, signal, 'uncertain', remoteId); }
      catch (error) {
        if (error instanceof OrderOwnerConflict || error instanceof OrderFillFloor) throw error;
        throw new VenueError('uncertain', `Bitget 撤单${refused === null ? '已受理' : '被拒'}，委托回报读取失败：${describe(error)}`);
      }
      if (report === null) throw new VenueError('uncertain', `Bitget 撤单${refused === null ? '已受理' : '被拒'}，但查不到该委托`);
      if (refused !== null && !report.terminal) {
        onCancelEvidence?.(report);
        throw new VenueError('rejected', `Bitget 拒绝撤单（${refused}）`);
      }
      return report;
    },

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      const startedAt = now(), key = credentialsOf(binding, false);
      const assertCurrent = assertCurrentKey(binding, key, signal);
      let wanted: Set<string> | null = null;
      if (symbols !== undefined) {
        if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol))) throw new VenueError('read-failed', '原生持仓的合约无效');
        wanted = new Set(symbols);
      }
      const [{ lines, confirm }, catalog] = await Promise.all([allPositions(key, signal, binding), market.catalog(signal)]);
      confirm?.();
      assertCurrent();
      const positions: NativePositionRow[] = [], seen = new Set<string>();
      for (const line of lines) {
        if (isZero(line.quantity)) continue;
        const meta = catalog.get(line.venueSymbol), verified = verifiedEquityBase('bitget', line.venueSymbol);
        const underlying = verified === null ? null : verifiedEquityUnderlyingOf('bitget', line.venueSymbol);
        const verifiedMatches = verified !== null && underlying !== null && meta?.baseCoin === underlying;
        const isEquity = verifiedMatches || meta?.isRwa === 'YES';
        const listedBase = typeof meta?.baseCoin === 'string' && /^[A-Z0-9.]{1,20}$/.test(meta.baseCoin) ? meta.baseCoin : null;
        const canonicalBase = verifiedMatches ? verified : listedBase ?? (line.venueSymbol.endsWith('USDT') && line.venueSymbol.length > 4 ? line.venueSymbol.slice(0, -4) : line.venueSymbol);
        if (!wanted && (canonicalBase === 'USDT' || isDedicatedCommodityBase(canonicalBase))) continue;
        const symbol = `${canonicalBase}USDT`;
        let tradableNative = false;
        if (meta && isNativeSymbol(symbol) && bitgetSymbolOf(symbol)?.venueSymbol === line.venueSymbol) {
          try { bitgetSpecOf(symbol, meta, startedAt); tradableNative = true; } catch { tradableNative = false; }
        }
        if (wanted && (!tradableNative || !wanted.has(symbol))) continue;
        const dedupKey = `${line.venueSymbol}:${line.side}:${line.marginMode}`;
        if (seen.has(dedupKey)) throw new ShapeError('同一方向和保证金模式的持仓重复');
        seen.add(dedupKey);
        const markPrice = optionalPositiveCash(line.row.markPrice, '标记价格');
        positions.push({
          symbol, venueSymbol: line.venueSymbol, canonicalBase, assetClass: isEquity ? 'equity' : tradableNative ? 'crypto' : 'other', tradableNative,
          side: line.side, quantity: line.quantity, contracts: line.quantity, contractSize: '1',
          entryPrice: optionalPositiveCash(line.row.openPriceAvg, '开仓均价'), markPrice, notional: markPrice ? mul(line.quantity, markPrice) : null,
          unrealizedPnl: optionalCash(line.row.unrealizedPL, '未实现盈亏'), leverage: optionalPositiveCash(line.row.leverage, '杠杆倍数'),
          liquidationPrice: optionalPositiveCash(line.row.liquidationPrice, '强平价'), updatedAt: optionalMillis(line.row.uTime, '持仓更新时间'),
          quoteCurrency: 'USDT', marginMode: line.marginMode,
        });
      }
      return { venue: 'bitget', accountId: key.userId, positions, receivedAt: startedAt };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const startedAt = now(), key = credentialsOf(binding, false);
      const assertCurrent = assertCurrentKey(binding, key, signal);
      if (key.uta) {
        const data = record(await read(key, UTA.assets, {}, signal, false, assertCurrent), '统一账户资产');
        assertCurrent();
        const usdt = list(data.assets, '统一账户币种').map(row => record(row, '账户资产')).filter(row => row.coin === 'USDT');
        if (usdt.length > 1) throw new ShapeError('Bitget 统一账户 USDT 资产重复');
        const coin = usdt[0], available = optionalCash(coin?.available, 'USDT 可用余额');
        // 顶层权益包含其他抵押品。imr、mmr 为 USD 金额，不能混入 USDT 快照。
        return {
          venue: 'bitget', accountId: key.userId, currency: 'USDT', equity: bitgetDecimal(data.usdtEquity, 'USDT 折算权益', 'any'),
          unrealizedPnl: optionalCash(data.usdtUnrealisedPnl, 'USDT 折算未实现盈亏'), available: null, walletBalance: null,
          initialMargin: null, maintMargin: null, receivedAt: startedAt,
          usdt: { equity: optionalCash(coin?.equity, 'USDT 权益'), walletBalance: optionalCash(coin?.balance, 'USDT 余额'), available, unrealizedPnl: null },
        };
      }
      const rows = list(await read(key, '/api/v2/mix/account/accounts', { productType: BITGET_PRODUCT_TYPE }, signal, false, assertCurrent), '合约账户', 50).map(item => record(item, '合约账户'));
      assertCurrent();
      const usdt = rows.filter(row => typeof row.marginCoin === 'string' && row.marginCoin.toUpperCase() === 'USDT');
      if (usdt.length !== 1) throw new ShapeError('没有唯一的 USDT 保证金账户');
      const row = usdt[0]!;
      const accountEquity = bitgetDecimal(row.accountEquity, '账户权益', 'any');
      const equity = row.usdtEquity === undefined || row.usdtEquity === null || row.usdtEquity === '' ? accountEquity : bitgetDecimal(row.usdtEquity, 'USDT 折算权益', 'any');
      const available = optionalCash(row.available, '可用余额'), unrealizedPnl = optionalCash(row.unrealizedPL, '未实现盈亏');
      return {
        venue: 'bitget', accountId: key.userId, currency: 'USDT', equity, available: optionalCash(row.crossedMaxAvailable, '全仓最大可用') ?? available,
        walletBalance: null, unrealizedPnl, initialMargin: optionalCash(row.crossedMargin, '全仓占用保证金'), maintMargin: null,
        usdt: { equity: accountEquity, walletBalance: null, available, unrealizedPnl }, receivedAt: startedAt,
      };
    }),
  };
  return connector;
}

/** 测试与接线用：签名时间戳的有效窗口。 */
export const BITGET_TIMESTAMP_WINDOW_MS = TIMESTAMP_WINDOW_MS;
