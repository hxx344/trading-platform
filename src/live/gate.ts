// Gate 实盘连接器（docs/native-spread.md）：经典 USDT 线性永续账户（APIv4），单向持仓，加密 1:1 合约与已核对股票 / ETF 合约。
// 只发 IOC 限价单与市价单（price='0', tif='ioc'，可只减仓），按 `quanto_multiplier` 换算整数张数；
// 客户订单号无损可逆压缩为 `t-a1<16-char base64url><0|1>[r<n>]`（≤25 字节，符合 Gate 28 字节上限）。
// 应答分类：发送前失败是 not-sent；HTTP 400/422 且明确拒单标签或鉴权拒绝是 rejected；429/5xx/超时/断线/不可解析/未知标签一律 uncertain（L039）。
// 成交量由委托详情（size - left）与分页成交明细（my_trades）两头核对（L093、L212）。
import {
  OrderOwnerConflict,
  VenueError,
  checkOrderOwner,
  type AccountBalanceSnapshot,
  type CallOptions,
  type ConnectorCapabilities,
  type NativePositionAssetClass,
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
import {
  parseQuote,
  type AccountBinding,
  type AccountSnapshot,
  type Instrument,
  type OpenOrder,
  type Position,
  type PositionSide,
  type Quote,
} from '../contracts.ts';
import { add, cmp, fromUnits, isMultiple, isZero, mul, sub, units } from '../decimal.ts';
import { gateAuthHeaders } from '../vendor/gate.mjs';
import {
  GATE_DENIED_LABELS,
  GateAccountDenied,
  maskGate,
  verifyGateAccount,
  type GateKey,
} from './gate-account.ts';
import {
  GATE_FUTURES_PREFIX,
  GATE_HOST,
  GATE_SIZE_HEADERS,
  createGateMarket,
  gateDecimal,
  gateInstrument,
  gateSpecOf,
  gateSymbolOf,
  optionalGateSecondsMs,
  parseGateSecondsMs,
  type GateMarket,
  type GateSpec,
} from './gate-market.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { isDedicatedCommodityBase, isNativeSymbol, verifiedEquityBase } from './native-symbols.ts';
import { PreflightError } from './permissions.ts';
import { ShapeError, checkedOrderId, describe, identifier, list, millis, optionalCash, optionalMillis, optionalPositiveCash, record } from './values.ts';

/** Gate APIv4 接受 ±60s 签名时间窗；未同步交易所时钟时，极端正向时钟偏差下原签名包最长约 120s 内仍可被受理，留 10s 余量取 130s。 */
export const GATE_REQUEST_VALIDITY_MS = 130_000;
const GATE_ID_KEYS = new Set(['id', 'order_id', 'user']);
const PAGE_SIZE = 100;
const MAX_ORDER_PAGES = 20;
const MAX_FILL_PAGES = 20;

const EXECUTOR_ID = /^pa1-([0-9a-f]{24})-([01])(r\d{1,3})?$/;
const COMPRESSED_ID = /^t-a1([A-Za-z0-9_-]{16})([01])(r\d{1,3})?$/;
const GATE_PASSTHROUGH_TEXT = /^t-[A-Za-z0-9_.-]{1,26}$/;
const GATE_TEXT_PATTERN = /^[\x21-\x7e]{1,28}$/;

/**
 * 无损可逆压缩客户订单号：
 * - 执行器 `pa1-<24 hex>-<0|1>[r<n>]` -> `t-a1<16-char base64url><0|1>[r<n>]`（21–25 字节 ≤ Gate 28 字节上限）；
 * - 其他已带 `t-` 前缀且 ≤28 字节的合法短 ID 透传；
 * - 超限或格式非法抛 `VenueError('not-sent', ...)`。
 */
export function encodeGateClientOrderId(clientOrderId: string): string {
  const match = EXECUTOR_ID.exec(clientOrderId);
  if (match) {
    const b64 = Buffer.from(match[1]!, 'hex').toString('base64url');
    const encoded = `t-a1${b64}${match[2]!}${match[3] ?? ''}`;
    if (Buffer.byteLength(encoded, 'utf8') > 28) {
      throw new VenueError('not-sent', 'Gate 客户订单号压缩后超过 28 字节上限');
    }
    return encoded;
  }
  if (GATE_PASSTHROUGH_TEXT.test(clientOrderId) && Buffer.byteLength(clientOrderId, 'utf8') <= 28) {
    return clientOrderId;
  }
  throw new VenueError('not-sent', 'Gate 客户订单号格式无效或超过 28 字节上限');
}

/** 将压缩后的 Gate `text` 无损还原为原执行器 `pa1-...` 客户订单号；非压缩格式返回 null。 */
export function decodeGateClientOrderId(text: string): string | null {
  const match = COMPRESSED_ID.exec(text);
  if (!match) return null;
  const bytes = Buffer.from(match[1]!, 'base64url');
  if (bytes.length !== 12 || bytes.toString('base64url') !== match[1]!) return null;
  return `pa1-${bytes.toString('hex')}-${match[2]!}${match[3] ?? ''}`;
}

/** 明确的请求过期标签：Gate 拒绝受理过期签名请求。 */
const TIMESTAMP_LABELS = new Set(['REQUEST_EXPIRED']);
/** 明确未找到目标委托。 */
const NOT_FOUND_LABELS = new Set(['ORDER_NOT_FOUND']);
/** 撤单时委托已结束或不存在，需通过查单确认终态。 */
const NOTHING_TO_CANCEL_LABELS = new Set(['ORDER_NOT_FOUND', 'ORDER_FINISHED', 'ORDER_CLOSED']);
/** 重复单号：同单可能已存在，不能按拒绝处理，须按 uncertain 查单确认。 */
const DUPLICATE_LABELS = new Set(['DUPLICATE_ORDER', 'ORDER_EXISTS', 'CLIENT_ORDER_ID_EXISTS']);
/** 明确瞬时异常标签：一律 uncertain。 */
const TRANSIENT_LABELS = new Set([
  'TOO_MANY_REQUESTS', 'TOO_BUSY', 'INTERNAL', 'SERVER_ERROR', 'INTERNAL_SERVER_ERROR', 'SERVER_TIMEOUT',
]);
const PRICE_REJECTIONS = new Set(['ORDER_PRICE_TOO_HIGH', 'ORDER_PRICE_TOO_LOW', 'PRICE_EXCEED_LIMIT', 'IOC_NOT_FILL']);
/** HTTP 400/422 下明确表示交易所未受理委托的参数/风控/余额类拒单标签。 */
const REJECTED_LABELS = new Set([
  'INVALID_PARAM_VALUE', 'INVALID_ARGUMENT', 'INVALID_PROTOCOL', 'INVALID_CONTENT_TYPE',
  'MISSING_REQUIRED_PARAM', 'BAD_REQUEST', 'CONTRACT_NOT_FOUND', 'CONTRACT_NO_COUNTER', 'CONTRACT_IN_DELISTING',
  'INSUFFICIENT_AVAILABLE', 'USER_BALANCE_NOT_ENOUGH', 'MARGIN_NOT_ENOUGH', 'BALANCE_NOT_ENOUGH',
  'POSITION_NOT_FOUND', 'POSITION_EMPTY', 'POSITION_CROSS_MARGIN', 'POSITION_IN_LIQUIDATION', 'POSITION_IN_CLOSE',
  'ORDER_SIZE_TOO_SMALL', 'ORDER_SIZE_TOO_LARGE', ...PRICE_REJECTIONS,
  'RISK_LIMIT_EXCEEDED', 'LEVERAGE_TOO_HIGH', 'REDUCE_ONLY_CONFLICT', 'INCREASE_POSITION',
  'LIQUIDATE_IMMEDIATELY', 'AUTO_SIZE_NOT_SUPPORTED', 'DUAL_MODE_REQUIRED', 'SINGLE_MODE_REQUIRED',
  'POC_FILL', 'ORDER_POC_IMMEDIATE', 'POST_ONLY_REJECT', 'ORDER_WOULD_TAKE', 'FOK_NOT_FILL',
]);

const KNOWN_FINISH_AS = new Set([
  'filled', 'cancelled', 'canceled', 'liquidated', 'ioc', 'auto_deleveraged',
  'reduce_only', 'position_closed', 'stp', 'reduce_out', 'poc',
]);

const NOT_FOUND: unique symbol = Symbol('gate-not-found');

interface ParsedReply {
  status: number;
  label: string | null;
  message: string;
  data: unknown;
}

type Outcome = 'ok' | 'rate' | 'denied' | 'timestamp' | 'not-found' | 'nothing-to-cancel' | 'duplicate' | 'rejected' | 'unknown';

const scrub = (text: unknown): string =>
  typeof text === 'string' ? text.replace(/[\x00-\x1f\x7f]/g, '').replace(/[A-Za-z0-9_+/=-]{24,}/g, '…').slice(0, 120) : '';

function parseReply(reply: HttpReply): ParsedReply {
  const body = isRecord(reply.data) ? reply.data : null;
  const label = typeof body?.label === 'string' && /^[A-Z0-9_]{1,64}$/.test(body.label) ? body.label : null;
  return { status: reply.status, label, message: scrub(body?.message ?? body?.detail ?? ''), data: reply.data };
}

function classify(reply: ParsedReply): Outcome {
  if (reply.status >= 200 && reply.status < 300) return reply.data !== undefined ? 'ok' : 'unknown';
  if (reply.status >= 500) return 'unknown';
  if (reply.status === 429) return 'rate';
  if (reply.label === null) return 'unknown';
  if (TRANSIENT_LABELS.has(reply.label)) return 'rate';
  if (TIMESTAMP_LABELS.has(reply.label)) return 'timestamp';
  if (Object.hasOwn(GATE_DENIED_LABELS, reply.label)) return 'denied';
  if (reply.status === 404 && NOT_FOUND_LABELS.has(reply.label)) return 'not-found';
  if ((reply.status === 400 || reply.status === 404 || reply.status === 422) && NOTHING_TO_CANCEL_LABELS.has(reply.label)) {
    return 'nothing-to-cancel';
  }
  if (DUPLICATE_LABELS.has(reply.label)) return 'duplicate';
  if ((reply.status === 400 || reply.status === 422) && REJECTED_LABELS.has(reply.label)) {
    return 'rejected';
  }
  return 'unknown';
}

const failureText = (reply: ParsedReply): string =>
  `HTTP ${reply.status}${reply.label ? ` ${reply.label}` : ''}${reply.message ? `：${reply.message}` : ''}`;

function isGateWriteRefusal(data: unknown, order?: { contract?: string; text?: string }): boolean {
  if (!isRecord(data) || typeof data.label !== 'string') return false;
  return Object.entries(data).every(([key, value]) =>
    key === 'label'
    || ((key === 'message' || key === 'detail') && typeof value === 'string')
    || (key === 'text' && (value === '' || (order?.text !== undefined && value === order.text)))
    || (key === 'contract' && (value === '' || (order?.contract !== undefined && value === order.contract))));
}

function writeFailure(reply: ParsedReply, outcome: Outcome, order?: { contract: string; text: string }, isPlace = false): VenueError {
  const what = isPlace ? '委托' : '撤单';
  const definite = outcome === 'denied' || outcome === 'timestamp' || outcome === 'rejected';
  const priceMoved = isPlace && reply.label !== null && PRICE_REJECTIONS.has(reply.label);
  // 全部明确拒单（含非价格拒单与撤单拒单）均须通过载荷白名单核验，有冲突或额外委托/成交字段一律降级 uncertain（P0-1/L039）。
  if (definite && (!isGateWriteRefusal(reply.data, order) || (priceMoved && outcome !== 'rejected'))) {
    return new VenueError('uncertain', `Gate ${what}拒单回报与委托信息冲突`);
  }
  return new VenueError(definite ? 'rejected' : 'uncertain', `Gate ${definite ? '拒绝' : '未确认'}${what}（${failureText(reply)}）`,
    definite && priceMoved ? { reasonCode: 'price_moved' } : undefined);
}

const positionSideOf = (side: 'buy' | 'sell', reduceOnly: boolean): PositionSide =>
  (side === 'buy') !== reduceOnly ? 'long' : 'short';

const absolute = (value: string): string => (cmp(value, '0') < 0 ? sub('0', value) : value);

/** 解析有符号十进制张数（支持 `X-Gate-Size-Decimal: 1` 字符串小数张与整张数值），返回定点 18 位小数整数（L208）。 */
function parseSignedContracts(value: unknown, name: string): bigint {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ShapeError(`${name}须为有限十进制数`);
    return units(gateDecimal(value, name, 'any'));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) throw new ShapeError(`${name}须为十进制张数`);
    return units(gateDecimal(trimmed, name, 'any'));
  }
  throw new ShapeError(`${name}缺失或无效`);
}

function gateOrderTimeMs(row: Record<string, unknown>, name: string): number {
  const msCandidate = row.finish_time_ms ?? row.update_time_ms ?? row.create_time_ms;
  if (msCandidate !== undefined && msCandidate !== null && msCandidate !== '' && msCandidate !== 0 && msCandidate !== '0') {
    return millis(msCandidate, name);
  }
  const secCandidate = row.finish_time ?? row.update_time ?? row.create_time;
  if (secCandidate !== undefined && secCandidate !== null && secCandidate !== '' && secCandidate !== 0 && secCandidate !== '0') {
    return parseGateSecondsMs(secCandidate, name);
  }
  throw new ShapeError(`${name}缺失`);
}

function optionalGateTimeMs(msVal: unknown, secVal: unknown): number | null {
  if (msVal !== undefined && msVal !== null && msVal !== '' && msVal !== 0 && msVal !== '0') {
    try { return optionalMillis(msVal, '时间'); } catch { return null; }
  }
  return optionalGateSecondsMs(secVal);
}

/** 将基础币数量按 `quanto_multiplier` 换算为精确整数张数（买为正、卖为负）。 */
function baseQtyToSignedContracts(quantity: string, side: 'buy' | 'sell', quantoMultiplier: string): number {
  const qtyU = units(quantity);
  const multU = units(quantoMultiplier);
  if (multU <= 0n || qtyU <= 0n) throw new ShapeError('数量或合约乘数无效');
  if (qtyU % multU !== 0n) throw new ShapeError('数量不是合约乘数的整数倍');
  const contracts = qtyU / multU;
  if (contracts <= 0n) throw new ShapeError('换算后的张数须为正整数');
  const signed = side === 'buy' ? contracts : -contracts;
  const numeric = Number(signed);
  if (!Number.isSafeInteger(numeric) || BigInt(numeric) !== signed) {
    throw new ShapeError('换算后的张数超出整数范围');
  }
  return numeric;
}

export interface GateConnectorOptions {
  /** 当前可用的凭据；null 表示未配置或已移除。每次调用都重新取，连接器不留密钥。 */
  credentials: () => GateKey | null;
  market?: GateMarket;
  fetchImpl?: FetchLike;
  host?: string;
  now?: () => number;
  timeoutMs?: number;
}

export function createGateConnector(options: GateConnectorOptions): VenueConnector {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const host = options.host ?? GATE_HOST;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) {
    throw new Error('Gate 连接器单次请求超时须在 100–15000 毫秒之间');
  }
  const market = options.market ?? createGateMarket({ fetchImpl, host, now, timeoutMs });
  /**
   * 交易所最近一次明确拒绝这组凭据的本机时刻（按 API Key 与凭据版本）。之后不再下单，直到一次在拒绝之后才开始的完整核对
   * （preflight）通过（L209）。
   */
  let denial: { apiKey: string; credentialVersion: number; at: number } | null = null;
  const deniedFor = (key: GateKey): boolean =>
    denial !== null && denial.apiKey === key.apiKey && denial.credentialVersion === key.credentialVersion;

  function credentialsOf(binding: AccountBinding, mutation: boolean): GateKey {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== 'gate' || binding.environment !== 'mainnet' || binding.accountMode !== 'one-way') {
      fail('Gate 实盘连接器只接受 mainnet 的 Gate 单向持仓账户');
    }
    let key: GateKey | null;
    try { key = options.credentials(); } catch { return fail('Gate 凭据不可用'); }
    if (!key) return fail('Gate 账户未配置或已移除');
    if (key.userId !== binding.accountId || key.credentialVersion !== binding.credentialVersion) {
      fail('Gate 账户已更换，与本次操作绑定的账户不一致');
    }
    if (mutation && deniedFor(key)) fail('Gate 曾明确拒绝这组凭据，须重新通过启动核对后才能下单');
    return key;
  }

  /** 发送前最后一刻再核对一次凭据文件（L207），再交给执行器的守卫。 */
  const guard = (binding: AccountBinding, key: GateKey, beforeSend: () => void) => (): void => {
    const current = credentialsOf(binding, true);
    if (current.apiKey !== key.apiKey || current.apiSecret !== key.apiSecret) {
      throw new Error('Gate 凭据已更换');
    }
    beforeSend();
  };

  const assertReadKey = (binding: AccountBinding, key: GateKey, signal: AbortSignal, checkDenied = false) => (): void => {
    const current = credentialsOf(binding, false);
    if (current.apiKey !== key.apiKey || current.apiSecret !== key.apiSecret || (checkDenied && deniedFor(key)) || signal.aborted) {
      throw new VenueError('read-failed', 'Gate 读取期间账户已更换、不可用或请求已取消');
    }
  };

  async function call(
    key: GateKey,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    query: string,
    bodyObj: unknown,
    signal: AbortSignal,
    beforeSend?: () => void,
    beforeRead?: () => void,
  ): Promise<{ reply: ParsedReply; outcome: Outcome }> {
    const mutation = beforeSend !== undefined;
    const fail = (message: string): VenueError => new VenueError(mutation ? 'not-sent' : 'read-failed', message);
    if (signal.aborted) throw fail('请求已取消，未发送');
    beforeRead?.();
    const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
    let headers: Record<string, string>;
    try {
      const ts = String(Math.floor(now() / 1000));
      headers = {
        Accept: 'application/json',
        ...GATE_SIZE_HEADERS,
        ...(body !== '' ? { 'Content-Type': 'application/json' } : {}),
        ...gateAuthHeaders(key, { method, path, query, body, timestamp: ts }),
      };
    } catch (error) {
      throw fail(`Gate 请求签名失败：${describe(error)}`);
    }
    const url = `${host}${path}${query ? `?${query}` : ''}`;
    const raw = await exchange(
      fetchImpl,
      timeoutMs,
      { url, method, headers, ...(body !== '' ? { body } : {}), idKeys: GATE_ID_KEYS, allowUnparsed: true },
      { signal, ...(beforeSend ? { beforeSend } : {}) },
    );
    const reply = parseReply(raw);
    const outcome = classify(reply);
    if (outcome === 'denied') {
      denial = { apiKey: key.apiKey, credentialVersion: key.credentialVersion, at: now() };
    }
    return { reply, outcome };
  }

  async function read(key: GateKey, path: string, query: string, signal: AbortSignal, allowNotFound = false, beforeRead?: () => void): Promise<unknown> {
    const { reply, outcome } = await call(key, 'GET', path, query, undefined, signal, undefined, beforeRead);
    if (outcome === 'ok') return reply.data;
    if (outcome === 'not-found' && allowNotFound && isGateWriteRefusal(reply.data)) return NOT_FOUND;
    throw new VenueError('read-failed', `Gate 读取失败（${failureText(reply)}）`);
  }

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Gate 应答无法使用：${error.message}`);
      throw error;
    }
  }

  /**
   * 读取一笔委托的全部成交明细（`/my_trades`）：分页上限 20 页，满页（100 条）多读一页确认结束；
   * 校验每笔成交属于本合约与本委托且无重复成交号、方向一致，汇总累计张数与加权均价（L093）。
   */
  async function fillsOf(
    key: GateKey,
    venueSymbol: string,
    orderId: string,
    side: 'buy' | 'sell',
    signal: AbortSignal,
    beforeRead?: () => void,
  ): Promise<{ contracts: bigint; averagePrice: string | null }> {
    let totalContracts = 0n;
    let totalValue = 0n;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_FILL_PAGES; page++) {
      const offset = page * PAGE_SIZE;
      const query = `contract=${encodeURIComponent(venueSymbol)}&order_id=${encodeURIComponent(orderId)}&limit=${PAGE_SIZE}&offset=${offset}`;
      const rows = list(await read(key, `${GATE_FUTURES_PREFIX}/my_trades`, query, signal, false, beforeRead), '成交明细', PAGE_SIZE);
      for (const item of rows) {
        const row = record(item, '成交明细');
        if (row.contract !== venueSymbol) throw new ShapeError('成交明细的合约与请求不一致');
        if (identifier(row.order_id, '成交的委托编号') !== orderId) throw new ShapeError('成交明细的委托编号与请求不一致');
        const tradeId = identifier(row.id, '成交编号');
        if (seen.has(tradeId)) throw new ShapeError('成交编号重复');
        seen.add(tradeId);
        const signedContracts = parseSignedContracts(row.size, '成交张数');
        if (signedContracts === 0n) throw new ShapeError('成交张数为零');
        const tradeSide: 'buy' | 'sell' = signedContracts > 0n ? 'buy' : 'sell';
        if (tradeSide !== side) throw new ShapeError('成交明细的方向与委托不一致');
        const absContracts = signedContracts > 0n ? signedContracts : -signedContracts;
        const priceUnits = units(gateDecimal(row.price, '成交价格', 'positive'));
        totalContracts += absContracts;
        totalValue += absContracts * priceUnits;
      }
      if (rows.length < PAGE_SIZE) {
        return {
          contracts: totalContracts,
          averagePrice: totalContracts === 0n ? null : fromUnits(totalValue / totalContracts),
        };
      }
    }
    throw new ShapeError(`成交明细超过 ${MAX_FILL_PAGES} 页，无法确认读全`);
  }

  /**
   * 按交易所订单号（没有时按压缩后的 clientOrderId）查单。
   * 只有 HTTP 404 且 `label === 'ORDER_NOT_FOUND'` 才返回 null；
   * 累计成交张数（`size - left`）须与 `/my_trades` 汇总一致，不一致按读取失败稍后重读（L093）。
   */
  async function findOrder(
    binding: AccountBinding,
    key: GateKey,
    request: OrderRequest,
    signal: AbortSignal,
    kind: 'read-failed' | 'uncertain',
    remoteId?: string | null,
    original?: OrderLookupOptions['expectedGateSpec'],
  ): Promise<OrderReport | null> {
    let encodedText: string;
    try { encodedText = encodeGateClientOrderId(request.clientOrderId); }
    catch { throw new VenueError('read-failed', 'Gate 查单：客户订单号无效'); }
    const resolved = gateSymbolOf(request.symbol);
    if (!resolved) throw new VenueError('read-failed', 'Gate 查单：合约无效');
    const byId = remoteId != null && /^\d{1,30}$/.test(remoteId);
    const lookupKey = byId ? remoteId! : encodedText;
    const beforeRead = assertReadKey(binding, key, signal);
    try {
      // Both generations stored request.quantity in base units and quantityStep
      // as the original multiplier. A replacement catalog must not reprice fills.
      const spec = original ?? await market.spec(request.symbol, signal);
      const data = await read(key, `${GATE_FUTURES_PREFIX}/orders/${encodeURIComponent(lookupKey)}`, '', signal, true, beforeRead);
      if (data === NOT_FOUND) {
        beforeRead();
        return null;
      }
      const row = record(data, '委托详情');
      if (row.contract !== resolved.venueSymbol) throw new ShapeError('委托合约与请求不一致');
      const id = checkedOrderId(row.id, byId ? remoteId : null);
      checkOrderOwner(id, row.text, byId ? remoteId : null, encodedText, kind, GATE_TEXT_PATTERN);
      if (row.text !== encodedText) throw new ShapeError('委托的客户订单号与请求不一致');

      const sizeContracts = parseSignedContracts(row.size, '委托张数');
      if (sizeContracts === 0n) throw new ShapeError('委托张数为零');
      const orderSide: 'buy' | 'sell' = sizeContracts > 0n ? 'buy' : 'sell';
      if (orderSide !== request.side) throw new ShapeError('委托方向与请求不一致');
      const absSizeContracts = sizeContracts > 0n ? sizeContracts : -sizeContracts;
      const quantity = mul(fromUnits(absSizeContracts), spec.quantityStep);
      if (cmp(quantity, '0') <= 0) throw new ShapeError('委托数量无效');
      if (cmp(quantity, request.quantity) !== 0) throw new ShapeError('委托数量与请求不一致');

      const leftContracts = parseSignedContracts(row.left, '剩余张数');
      if (leftContracts !== 0n && (leftContracts > 0n) !== (sizeContracts > 0n)) {
        throw new ShapeError('剩余张数方向与委托不一致');
      }
      const absLeftContracts = leftContracts > 0n ? leftContracts : -leftContracts;
      if (absLeftContracts > absSizeContracts) throw new ShapeError('剩余张数超过委托张数');
      const filledContracts = absSizeContracts - absLeftContracts;
      const filledQuantity = filledContracts === 0n ? '0' : mul(fromUnits(filledContracts), spec.quantityStep);
      if (filledContracts > 0n && cmp(filledQuantity, '0') <= 0) throw new ShapeError('成交数量无效');

      if (row.is_reduce_only !== undefined && row.is_reduce_only !== request.reduceOnly) {
        throw new ShapeError('委托的只减仓标记与请求不一致');
      }
      if (row.tif !== undefined && row.tif !== 'ioc') {
        throw new ShapeError('委托不是 IOC');
      }
      if (request.type === 'limit') {
        if (cmp(gateDecimal(row.price, '委托价格', 'positive'), request.limitPrice!) !== 0) {
          throw new ShapeError('委托价格与请求不一致');
        }
      }

      const rawStatus = typeof row.status === 'string' ? row.status : '';
      const finishAs = typeof row.finish_as === 'string' ? row.finish_as : '';
      let status: OrderStatus;
      let terminal: boolean;
      if (rawStatus === 'open') {
        terminal = false;
        status = filledContracts === 0n ? 'new' : 'partially-filled';
      } else if (rawStatus === 'finished') {
        terminal = true;
        if (finishAs !== '' && !KNOWN_FINISH_AS.has(finishAs)) {
          throw new ShapeError(`委托结束原因 ${finishAs.slice(0, 32)} 无法识别`);
        }
        if (finishAs === 'filled' && filledContracts !== absSizeContracts) {
          throw new ShapeError('全部成交的委托成交张数不足');
        }
        if (filledContracts === absSizeContracts) status = 'filled';
        else if (finishAs === 'ioc' && filledContracts === 0n) status = 'expired';
        else status = 'canceled';
      } else {
        throw new ShapeError(`委托状态 ${rawStatus.slice(0, 32) || '缺失'} 无法识别`);
      }

      const fills = await fillsOf(key, resolved.venueSymbol, id, request.side, signal, beforeRead);
      beforeRead();
      if (fills.contracts !== filledContracts) {
        throw new ShapeError('委托的成交张数与成交明细合计不一致，稍后重读');
      }
      const listedFillPrice = row.fill_price === undefined || row.fill_price === null || row.fill_price === ''
        ? null
        : gateDecimal(row.fill_price, '成交均价', 'nonnegative');
      const averagePrice = fills.averagePrice;
      if (averagePrice !== null && listedFillPrice !== null && !isZero(listedFillPrice)
        && cmp(absolute(sub(averagePrice, listedFillPrice)), spec.tickSize) > 0) {
        throw new ShapeError('委托的成交均价与成交明细不一致');
      }

      return {
        clientOrderId: request.clientOrderId,
        remoteId: id,
        symbol: request.symbol,
        side: request.side,
        quantity,
        filledQuantity,
        averagePrice,
        status,
        terminal,
        ...(status === 'canceled' && filledContracts === 0n && finishAs !== '' ? { reasonCode: 'non_ioc' as const } : {}),
        updatedAt: gateOrderTimeMs(row, '委托更新时间'),
      };
    } catch (error) {
      if (error instanceof ShapeError) throw new VenueError(kind, `Gate 委托回报无法使用：${error.message}`);
      if (error instanceof VenueError && error.kind === 'read-failed' && kind === 'uncertain' && error.constructor === VenueError) {
        throw new VenueError('uncertain', error.message);
      }
      throw error;
    }
  }

  const capabilities: ConnectorCapabilities = {
    transport: 'live',
    clientOrderId: true,
    queryByClientOrderId: true,
    cancelByClientOrderId: true,
    maxClientOrderIdLength: 34,
    requestValidityMs: GATE_REQUEST_VALIDITY_MS,
  };

  const connector: VenueConnector = {
    venue: 'gate',
    capabilities,

    available: () => {
      try {
        const key = options.credentials();
        return key !== null && !deniedFor(key);
      } catch {
        return false;
      }
    },

    matchesBinding: (binding: AccountBinding) => {
      try {
        const key = options.credentials();
        return key !== null && !deniedFor(key) && key.userId === binding.accountId && key.credentialVersion === binding.credentialVersion;
      } catch {
        return false;
      }
    },

    preflight: async (binding: AccountBinding, { signal }: CallOptions) => {
      const key = credentialsOf(binding, false);
      const startedAt = now();
      let verified: { userId: string };
      try {
        verified = await verifyGateAccount(key, signal, { fetchImpl, host, now, timeoutMs });
      } catch (error) {
        if (error instanceof GateAccountDenied) throw new PreflightError(error.message);
        throw new VenueError('read-failed', describe(error));
      }
      if (verified.userId !== binding.accountId) {
        throw new PreflightError(`Gate 密钥属于用户 ${maskGate(verified.userId)}，与配置的账户不一致`);
      }
      if (denial && deniedFor(key) && startedAt > denial.at) denial = null;
    },

    instrument: (symbol, { signal, refresh }) =>
      // Only the pre-send checks force a refresh inside the ordinary catalog TTL.
      reading(async (): Promise<Instrument> => gateInstrument(await market.spec(symbol, signal, refresh ? 0 : undefined))),

    quote: (symbol: string, { signal }: CallOptions) =>
      reading(async (): Promise<Quote> => {
        const book = await market.book(symbol, signal);
        return parseQuote(
          {
            venue: 'gate',
            symbol,
            bid: book.bids[0]!.price,
            ask: book.asks[0]!.price,
            sourceTime: book.sourceTime,
            receivedAt: book.receivedAt,
            connectionGeneration: 0,
            sequence: book.id,
            complete: true,
          },
          'gate',
          symbol,
        );
      }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) =>
      reading(async (): Promise<AccountSnapshot> => {
        const startedAt = now();
        const key = credentialsOf(binding, false);
        const beforeRead = assertReadKey(binding, key, signal, true);
        if (symbols.length === 0 || symbols.some(symbol => !gateSymbolOf(symbol))) {
          throw new VenueError('read-failed', '账户快照的合约无效');
        }
        const wanted = new Map(symbols.map(symbol => [gateSymbolOf(symbol)!.venueSymbol, symbol]));

        const accountRow = record(await read(key, `${GATE_FUTURES_PREFIX}/accounts`, '', signal, false, beforeRead), '合约账户');
        if (accountRow.in_dual_mode === true) {
          throw new VenueError('read-failed', 'Gate 合约账户是双向持仓，只支持单向持仓');
        }
        if (typeof accountRow.in_dual_mode !== 'boolean') {
          throw new VenueError('read-failed', 'Gate 持仓模式无法确认');
        }
        if (accountRow.enable_credit === true) {
          throw new VenueError('read-failed', 'Gate 账户已开启统一账户模式，只支持经典合约账户');
        }
        if (accountRow.user !== undefined && String(accountRow.user).trim() !== key.userId) {
          throw new ShapeError('合约账户用户编号与绑定不一致');
        }

        const positionModes: Record<string, 'one-way'> = {};
        const openOrders: OpenOrder[] = [];
        for (const [venueSymbol, symbol] of wanted) {
          positionModes[symbol] = 'one-way';
          // 先读活动委托再读持仓：两次读取之间成交的委托仍会出现在后读的持仓里。
          const seenOrders = new Set<string>();
          for (let page = 0; ; page++) {
            if (page >= MAX_ORDER_PAGES) throw new ShapeError(`活动委托超过 ${MAX_ORDER_PAGES} 页`);
            const query = `contract=${encodeURIComponent(venueSymbol)}&status=open&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`;
            const rows = list(await read(key, `${GATE_FUTURES_PREFIX}/orders`, query, signal, false, beforeRead), '活动委托', PAGE_SIZE);
            for (const item of rows) {
              const row = record(item, '活动委托');
              if (row.contract !== venueSymbol) throw new ShapeError('活动委托合约与请求不一致');
              if (row.status !== undefined && row.status !== 'open') throw new ShapeError('活动委托状态不是 open');
              const id = identifier(row.id, '交易所订单号');
              if (seenOrders.has(id)) throw new ShapeError('活动委托重复（翻页不前进）');
              seenOrders.add(id);
              const rawText = typeof row.text === 'string' && /^[\x21-\x7e]{1,64}$/.test(row.text) ? row.text : null;
              openOrders.push({
                symbol,
                clientOrderId: rawText === null ? null : decodeGateClientOrderId(rawText) ?? rawText,
                remoteId: id,
              });
            }
            if (rows.length < PAGE_SIZE) break;
          }
          // 外部条件单/止盈止损（price_orders）可能在执行窗内触发成交，同样按活动委托纳入隔离（P1-7）。
          const seenPriceOrders = new Set<string>();
          for (let page = 0; ; page++) {
            if (page >= MAX_ORDER_PAGES) throw new ShapeError(`条件委托超过 ${MAX_ORDER_PAGES} 页`);
            const query = `contract=${encodeURIComponent(venueSymbol)}&status=open&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`;
            const rows = list(await read(key, `${GATE_FUTURES_PREFIX}/price_orders`, query, signal, false, beforeRead), '条件委托', PAGE_SIZE);
            for (const item of rows) {
              const row = record(item, '条件委托');
              const initial = isRecord(row.initial) ? row.initial : null;
              const contract = typeof initial?.contract === 'string' ? initial.contract : row.contract;
              if (contract !== venueSymbol) throw new ShapeError('条件委托合约与请求不一致');
              if (row.status !== undefined && row.status !== 'open') throw new ShapeError('条件委托状态不是 open');
              const id = identifier(row.id, '条件委托编号');
              if (seenPriceOrders.has(id)) throw new ShapeError('条件委托重复（翻页不前进）');
              seenPriceOrders.add(id);
              openOrders.push({ symbol, clientOrderId: null, remoteId: `price-${id}` });
            }
            if (rows.length < PAGE_SIZE) break;
          }
        }

        const [rawPositions, catalog] = await Promise.all([
          read(key, `${GATE_FUTURES_PREFIX}/positions`, '', signal, false, beforeRead),
          market.catalog(signal),
        ]);
        beforeRead();
        const posRows = list(rawPositions, '持仓列表', 2_000);
        const positions: Position[] = [];
        const seenPositions = new Set<string>();
        for (const item of posRows) {
          const row = record(item, '持仓');
          if (typeof row.contract !== 'string' || row.contract === '') throw new ShapeError('持仓合约名无效');
          const symbol = wanted.get(row.contract);
          if (symbol === undefined) continue;
          if (row.mode === 'dual_long' || row.mode === 'dual_short') {
            throw new VenueError('read-failed', 'Gate 账户是双向持仓，只支持单向持仓');
          }
          const sizeContracts = parseSignedContracts(row.size, '持仓张数');
          if (sizeContracts === 0n) continue;
          const meta = catalog.get(row.contract);
          if (!meta) throw new ShapeError(`缺少合约 ${row.contract} 的规格信息`);
          const contractSize = gateDecimal(meta.quanto_multiplier, '合约乘数', 'positive');
          const absContracts = fromUnits(sizeContracts > 0n ? sizeContracts : -sizeContracts);
          const quantity = mul(absContracts, contractSize);
          if (cmp(quantity, '0') <= 0) throw new ShapeError('持仓数量无效');
          if (seenPositions.has(symbol)) throw new ShapeError('同一合约的持仓重复');
          seenPositions.add(symbol);
          positions.push({ symbol, side: sizeContracts > 0n ? 'long' : 'short', quantity });
        }

        return { venue: 'gate', accountId: key.userId, positionModes, positions, openOrders, receivedAt: startedAt };
      }),

    async place(
      binding: AccountBinding,
      request: OrderRequest,
      { signal, beforeSend, positionMode, expectedAssetClass, expectedGateSpec, ackOnly }: PlaceOptions,
    ): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `Gate 委托未发送：${message}`); };
      const encodedText = encodeGateClientOrderId(request.clientOrderId);
      if (!gateSymbolOf(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      try {
        gateDecimal(request.quantity, '数量', 'positive');
        if (request.limitPrice !== null) gateDecimal(request.limitPrice, '限价', 'positive');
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
      let spec: GateSpec;
      let signedSize: number;
      try {
        spec = await market.spec(request.symbol, signal);
        if (expectedGateSpec && cmp(expectedGateSpec.quantityStep, spec.contractSize) !== 0) {
          throw new ShapeError('合约乘数与预览时不一致');
        }
        if (expectedAssetClass !== undefined && spec.assetClass !== expectedAssetClass) {
          throw new ShapeError('合约类别与预览时不一致');
        }
        signedSize = baseQtyToSignedContracts(request.quantity, request.side, spec.contractSize);
        if (cmp(request.quantity, spec.minQuantity) < 0) throw new ShapeError('数量低于最小下单量');
        if (cmp(request.quantity, request.type === 'market' ? spec.maxMarketQuantity : spec.maxQuantity) > 0) {
          throw new ShapeError('数量超过单笔上限');
        }
        if (request.type === 'limit' && !isMultiple(request.limitPrice!, spec.tickSize)) {
          throw new ShapeError('限价不是价格步长的整数倍');
        }
      } catch (error) {
        return refuse(describe(error));
      }

      const body = {
        contract: spec.venueSymbol,
        size: String(signedSize),
        price: request.type === 'market' ? '0' : request.limitPrice!,
        tif: 'ioc',
        reduce_only: request.reduceOnly,
        text: encodedText,
      };
      const { reply, outcome } = await call(
        key,
        'POST',
        `${GATE_FUTURES_PREFIX}/orders`,
        '',
        body,
        signal,
        guard(binding, key, beforeSend),
      );
      if (outcome !== 'ok') throw writeFailure(reply, outcome, body, true);

      let orderId: string;
      try {
        const data = record(reply.data, '下单回执');
        if (data.contract !== undefined && data.contract !== spec.venueSymbol) {
          throw new ShapeError('下单回执的合约与请求不一致');
        }
        if (data.text !== encodedText) {
          throw new ShapeError('下单回执的客户订单号与请求不一致');
        }
        orderId = identifier(data.id, '交易所订单号');
      } catch (error) {
        throw new VenueError('uncertain', `Gate 下单回执无法使用：${describe(error)}`);
      }

      const ack: OrderReport = {
        clientOrderId: request.clientOrderId,
        remoteId: orderId,
        symbol: request.symbol,
        side: request.side,
        quantity: request.quantity,
        filledQuantity: '0',
        averagePrice: null,
        status: 'acknowledged',
        terminal: false,
        updatedAt: now(),
      };
      if (ackOnly) return ack;

      // 成交量与均价一律由查单及分页成交明细两头核对确认，不直接采信下单回执（同 Bitget）。
      let report: OrderReport | null;
      try {
        report = await findOrder(binding, key, request, signal, 'read-failed', orderId, spec);
      } catch (error) {
        if (error instanceof OrderOwnerConflict) throw new OrderOwnerConflict('uncertain', error.message);
        if (error instanceof VenueError && error.kind === 'read-failed') return ack;
        throw error;
      }
      return report ?? ack;
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId, expectedGateSpec }: OrderLookupOptions): Promise<OrderReport | null> {
      return findOrder(binding, credentialsOf(binding, false), request, signal, 'read-failed', remoteId, expectedGateSpec);
    },

    async cancel(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, remoteId, expectedGateSpec }: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      const encodedText = encodeGateClientOrderId(request.clientOrderId);
      const resolved = gateSymbolOf(request.symbol);
      if (!resolved) throw new VenueError('not-sent', 'Gate 撤单未发送：合约无效');
      const key = credentialsOf(binding, true);
      const byId = remoteId != null && /^\d{1,30}$/.test(remoteId);
      const lookupKey = byId ? remoteId! : encodedText;

      const { reply, outcome } = await call(
        key,
        'DELETE',
        `${GATE_FUTURES_PREFIX}/orders/${encodeURIComponent(lookupKey)}`,
        '',
        undefined,
        signal,
        guard(binding, key, beforeSend),
      );
      let refused: string | null = null;
      if (outcome === 'nothing-to-cancel' || outcome === 'not-found') {
        if (!isGateWriteRefusal(reply.data, { contract: resolved.venueSymbol, text: encodedText })) {
          throw new VenueError('uncertain', 'Gate 撤单拒单回报与委托信息冲突');
        }
        refused = failureText(reply);
      } else if (outcome !== 'ok') {
        throw writeFailure(reply, outcome, { contract: resolved.venueSymbol, text: encodedText }, false);
      } else {
        const data = isRecord(reply.data) ? reply.data : null;
        if (!data) throw new VenueError('uncertain', 'Gate 撤单应答读不懂');
        let canceledId: string;
        try { canceledId = checkedOrderId(data.id, byId ? remoteId : null); }
        catch { throw new VenueError('uncertain', 'Gate 撤单应答读不懂'); }
        // 泛化校验前先核对归属，避免把他人订单的 text 降级成普通 uncertain（P1-6）。
        checkOrderOwner(canceledId, data.text, byId ? remoteId : null, encodedText, 'uncertain', GATE_TEXT_PATTERN);
        if (data.text !== undefined && data.text !== null && data.text !== '' && data.text !== encodedText) {
          throw new VenueError('uncertain', 'Gate 撤单应答读不懂');
        }
      }

      let report: OrderReport | null;
      try {
        report = await findOrder(binding, key, request, signal, 'uncertain', remoteId, expectedGateSpec);
      } catch (error) {
        if (error instanceof OrderOwnerConflict) throw error;
        throw new VenueError('uncertain', `Gate 撤单${refused === null ? '已受理' : '被拒'}，委托回报读取失败：${describe(error)}`);
      }
      if (report === null) {
        throw new VenueError('uncertain', `Gate 撤单${refused === null ? '已受理' : '被拒'}，但查不到该委托`);
      }
      if (refused !== null && !report.terminal) {
        throw new VenueError('rejected', `Gate 拒绝撤单（${refused}）`);
      }
      return report;
    },

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) =>
      reading(async (): Promise<NativePositionsSnapshot> => {
        const startedAt = now();
        const key = credentialsOf(binding, false);
        const beforeRead = assertReadKey(binding, key, signal, true);
        let wanted: Set<string> | null = null;
        if (symbols !== undefined) {
          if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol))) {
            throw new VenueError('read-failed', '原生持仓的合约无效');
          }
          wanted = new Set(symbols);
        }

        const [rawPositions, catalog] = await Promise.all([
          read(key, `${GATE_FUTURES_PREFIX}/positions`, '', signal, false, beforeRead),
          market.catalog(signal),
        ]);
        beforeRead();
        const rows = list(rawPositions, '持仓列表', 2_000);
        const positions: NativePositionRow[] = [];
        const seen = new Set<string>();

        for (const item of rows) {
          const row = record(item, '持仓');
          if (typeof row.contract !== 'string' || row.contract.trim() === '') throw new ShapeError('持仓合约名无效');
          const venueSymbol = row.contract;
          const sizeContracts = parseSignedContracts(row.size, '持仓张数');
          if (sizeContracts === 0n) continue;
          if (row.mode === 'dual_long' || row.mode === 'dual_short') {
            throw new ShapeError('Gate 账户是双向持仓，只支持单向持仓');
          }
          const side: PositionSide = sizeContracts > 0n ? 'long' : 'short';
          const absContracts = fromUnits(sizeContracts > 0n ? sizeContracts : -sizeContracts);
          const verified = verifiedEquityBase('gate', venueSymbol);
          const rawBase = venueSymbol.endsWith('_USDT') && venueSymbol.length > 5 ? venueSymbol.slice(0, -5) : venueSymbol;
          const canonicalBase = verified ?? rawBase;
          if (!wanted && (canonicalBase === 'USDT' || isDedicatedCommodityBase(canonicalBase))) continue;
          const symbol = `${canonicalBase}USDT`;
          if (wanted && !wanted.has(symbol)) continue;

          const meta = catalog.get(venueSymbol);
          // 指定合约查询时缺目录必须报错（防伪造空仓，P2-15）；全量视图跳过交割/目录外非标合约以免拖垮视图。
          if (!meta) {
            if (wanted !== null) throw new ShapeError(`缺少合约 ${venueSymbol} 的规格信息`);
            continue;
          }
          const contractSize = gateDecimal(meta.quanto_multiplier, '合约乘数', 'positive');
          const quantity = mul(absContracts, contractSize);
          if (cmp(quantity, '0') <= 0) throw new ShapeError('持仓数量无效');

          let tradableNative = false;
          let resolvedClass: 'crypto' | 'equity' | null = null;
          if (isNativeSymbol(symbol) && gateSymbolOf(symbol)?.venueSymbol === venueSymbol) {
            try {
              resolvedClass = gateSpecOf(symbol, meta, startedAt).assetClass;
              tradableNative = true;
            } catch {
              tradableNative = false;
            }
          }
          if (wanted && !tradableNative) continue;

          const isEquity = resolvedClass === 'equity'
            || (typeof meta.contract_type === 'string' && meta.contract_type.trim().toLowerCase() === 'stocks')
            || verified !== null;
          const assetClass: NativePositionAssetClass = isEquity ? 'equity' : tradableNative ? 'crypto' : 'other';

          const isCross = row.leverage === '0' || row.leverage === 0;
          const marginMode: 'cross' | 'isolated' | null = isCross
            ? 'cross'
            : (row.leverage !== undefined && row.leverage !== null && row.leverage !== '' ? 'isolated' : null);
          const dedupKey = `${venueSymbol}:${side}:${marginMode ?? 'unknown'}`;
          if (seen.has(dedupKey)) throw new ShapeError('同一方向和保证金模式的持仓重复');
          seen.add(dedupKey);

          const markPrice = optionalPositiveCash(row.mark_price, '标记价格');
          positions.push({
            symbol,
            venueSymbol,
            canonicalBase,
            assetClass,
            tradableNative,
            side,
            quantity,
            contracts: absContracts,
            contractSize,
            entryPrice: optionalPositiveCash(row.entry_price, '开仓均价'),
            markPrice,
            notional: markPrice ? mul(quantity, markPrice) : null,
            unrealizedPnl: optionalCash(row.unrealised_pnl, '未实现盈亏'),
            leverage: isCross
              ? optionalPositiveCash(row.cross_leverage_limit, '全仓杠杆倍数')
              : optionalPositiveCash(row.leverage, '杠杆倍数'),
            liquidationPrice: optionalPositiveCash(row.liq_price, '强平价'),
            updatedAt: optionalGateTimeMs(row.update_time_ms, row.update_time),
            quoteCurrency: 'USDT',
            marginMode,
          });
        }

        return { venue: 'gate', accountId: key.userId, positions, receivedAt: startedAt };
      }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) =>
      reading(async (): Promise<AccountBalanceSnapshot> => {
        const startedAt = now();
        const key = credentialsOf(binding, false);
        const beforeRead = assertReadKey(binding, key, signal, true);
        const row = record(await read(key, `${GATE_FUTURES_PREFIX}/accounts`, '', signal, false, beforeRead), '合约账户');
        beforeRead();
        if (row.in_dual_mode === true) {
          throw new VenueError('read-failed', 'Gate 合约账户是双向持仓，只支持单向持仓');
        }
        if (row.enable_credit === true) {
          throw new VenueError('read-failed', 'Gate 账户已开启统一账户模式，只支持经典合约账户');
        }
        const walletBalance = optionalCash(row.total, '钱包余额');
        const available = optionalCash(row.available, '可用余额');
        const unrealizedPnl = optionalCash(row.unrealised_pnl, '未实现盈亏');
        const crossBalance = optionalCash(row.cross_margin_balance, '全仓保证金余额');
        // 经典合约逐仓仓位下 cross_margin_balance 不含逐仓保证金，总权益优先取 wallet + upnl（L228）。
        const equity = (walletBalance !== null && unrealizedPnl !== null ? add(walletBalance, unrealizedPnl) : null)
          ?? walletBalance
          ?? crossBalance
          ?? gateDecimal(row.total, '账户权益', 'any');

        const maxDecimal = (a: string | null, b: string | null): string | null =>
          a === null ? b : b === null ? a : (cmp(a, b) >= 0 ? a : b);
        const posMargin = optionalCash(row.position_margin, '持仓保证金');
        const orderMargin = optionalCash(row.order_margin, '委托保证金');
        const isolatedInit = posMargin !== null && orderMargin !== null ? add(posMargin, orderMargin) : (posMargin ?? orderMargin);
        const crossInit = optionalCash(row.cross_initial_margin, '全仓初始保证金');
        const initialMargin = maxDecimal(crossInit, isolatedInit);
        const crossMaint = optionalCash(row.cross_maintenance_margin, '全仓维持保证金');
        const directMaint = optionalCash(row.maintenance_margin, '维持保证金');
        const rawMaint = maxDecimal(crossMaint, directMaint);
        const isolatedOnly = directMaint === null
          && crossMaint !== null && isZero(crossMaint)
          && (crossInit === null || isZero(crossInit))
          && isolatedInit !== null && cmp(isolatedInit, '0') > 0;
        const maintMargin = isolatedOnly ? null : rawMaint;

        return {
          venue: 'gate',
          accountId: key.userId,
          currency: 'USDT',
          equity,
          available,
          walletBalance,
          unrealizedPnl,
          initialMargin,
          maintMargin,
          usdt: { equity, walletBalance, available, unrealizedPnl },
          receivedAt: startedAt,
        };
      }),
  };

  return connector;
}
