// DEX 价差实盘的下单连接器（docs/dexspread.md 第 13 节）：Entropy（Hyperliquid）与 Lighter（主网、RH）各一个，只发「立即成交、剩余撤销」的单。
// 每笔单的结局只有两种：`done`（交易所给了确定的结果，成交量可以是 0）或 `unknown`（发出去了但不知道结果）。
// `unknown` 的单绝不重发（L039、L093）：由 resolve 按自编号去查。查单有三种结果：有最终结果（done）、读成功但交易所没有这笔单的最终结果（absent）、
// 没读成（unknown）。连接器自己不凭「过了多久」认定没成交：absent 与 unknown 都交给上层，等订单过期后再读账户、持仓上没有痕迹才算没成交。
// 报错文案先去掉长的十六进制串与长数字（地址、账户编号），再给日志与页面。
import { addressOf, warmSecp256k1 } from '../aster/eip712.ts';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import type { EntropyExecStream } from './entropy-exec.ts';
import { ENTROPY_ENDPOINTS, LIGHTER_ENDPOINTS, readJson, type FetchLike } from './feeds.ts';
import { cancelByCloidAction, hip3Asset, iocOrderAction, signL1Action } from './hyperliquid.ts';
import type { LighterPrivateStream } from './lighter-private.ts';
import { lighterKeyAccountIndices, type LighterKey, type EntropyKey } from './livekeys.ts';
import type { LighterCancelOrderInput, LighterSignedTx, LighterSigner } from './lighter-signer.ts';
import type { MarketSpec } from './model.ts';

export interface VenueOrder {
  market: MarketSpec; side: 'buy' | 'sell';
  /** 检查等待签名、nonce 或 WS 后，凭据仍属于本次实际发送。 */
  beforeSend?: () => void;
  /** 传输层实际发出后立即同步调用（WS `socket.send` 返回后或 HTTP `fetchImpl` 发起后、等待回包前）；抛错会被隔离。 */
  onDispatched?: () => void;
  /** 同号查单出现活动或冲突证据，下一次请求前同步保存在途订单。 */
  onUnconfirmed?: (outcome: UnconfirmedOrder) => void;
  /** 对旧意图作审计核对时，只接受包含原市场、自编号等字段的回报。 */
  verifyIdentity?: boolean;
  /** 数量与限价，已按该市场的精度取整。买单的限价是愿意付的最高价，卖单是最低价。 */ qty: number; limit: number;
  reduceOnly: boolean;
  /** 自编号：本进程内单调递增的正整数（小于 2^48），两个场所都用它查单。 */ clientId: number;
  /** 可选指定 Lighter 分片子账户编号（减仓/撤单/原号对账时定向路由至绑定分片）。 */
  accountIndex?: number;
}
export interface BatchVenueOrder extends VenueOrder {
  /** 同交易所批量下单时显式指定该笔子单所属 Hyperliquid 子盘，缺省沿用 trader 默认盘。 */
  dex?: 'io' | 'xyz';
}
export type OrderConfirmSource = 'ws' | 'rest' | 'sync';
export type OrderSubmitTransport = 'ws' | 'http';
export type UnconfirmedOrder = {
  kind: 'unknown'; reason: string; active?: true; conflict?: true;
  /** 同号已见累计成交下界，核清终态前不入账。 */
  observedFilledQty?: number;
  prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
};
export type OrderOutcome =
  | {
      kind: 'done'; filledQty: number; /** 成交均价；交易所没给时为 null（上层按限价估）。 */ avgPrice: number | null; note: string;
      /** IOC 到达时没有可成交的对手价（正常的没对上，不是拒单）。只有交易所的同步应答明确这样说时才为 true；拒单、没有受理与查单得到的零成交都不带。 */ iocMiss?: boolean;
      /** 交易所同步明确拒绝或没有受理。查单确认的零成交、正常 IOC 未撮合和本地未发出都不带。 */ rejected?: true;
      /** 本地发单前即被拦截或准备失败，请求未离开本进程。 */ notSent?: true;
      ackAt?: number; confirmAt?: number; confirmSource?: OrderConfirmSource;
      prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | UnconfirmedOrder;
/** absent 仅表示本次成功查无，活动单与有矛盾的回报保留为 unknown。 */
export type ResolveOutcome = OrderOutcome | { kind: 'absent'; reason: string };
export type AloPlaceOutcome =
  | {
      kind: 'resting'; oid: number | null; note: string; observedFilledQty?: number;
      sendAt?: number; ackAt?: number; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | {
      kind: 'filled'; filledQty: number; avgPrice: number | null; oid: number | null; note: string;
      sendAt?: number; ackAt?: number; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | {
      kind: 'rejected'; note: string; aloRejected?: boolean; rateLimited?: boolean; notSent?: boolean;
      sendAt?: number; ackAt?: number; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | (UnconfirmedOrder & { sendAt?: number });
export type CancelOutcome =
  | {
      kind: 'canceled'; note: string;
      sendAt?: number; ackAt?: number; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | {
      kind: 'rejected'; note: string; rateLimited?: boolean; notSent?: boolean;
      sendAt?: number; ackAt?: number; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | {
      kind: 'unknown'; reason: string;
      sendAt?: number; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    };
export type OrderStatusInspect =
  | {
      kind: 'order';
      status: string;
      working: boolean;
      terminalCanceled: boolean;
      filledQty: number;
      origQty: number;
      oid: number | null;
      placeChainAt: number | null;
      statusChainAt: number | null;
      note: string;
    }
  | { kind: 'absent'; reason: string }
  | UnconfirmedOrder;
export interface VenueTrader {
  place(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderOutcome>;
  /** 可选同所批量下单：在一次签名、一次请求内原子发多笔单并逐笔返回结果。 */
  placeBatch?(orders: readonly BatchVenueOrder[], signalFor: () => AbortSignal, beforeSend?: () => void, onDispatched?: () => void): Promise<OrderOutcome[]>;
  /** 可选远价 Post-Only（ALO）挂单（供 Entropy 下单测速使用）。 */
  placeAlo?(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome>;
  /** 被动挂单签名里写入的有效期；没有签名期限的场所不提供。 */
  readonly postOnlyExpiryMs?: number;
  /** 可选按自编号撤单（cancelByCloid，供 Entropy 下单测速使用）。 */
  cancelByCloid?(order: Pick<VenueOrder, 'market' | 'clientId' | 'beforeSend'>, signalFor: () => AbortSignal): Promise<CancelOutcome>;
  /** 可选详细查单：返回订单当前状态、成交量及链上挂单/终态时间戳。 */
  queryOrderStatus?(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderStatusInspect>;
  /** 查一笔结果未知的单。`sentAt` 是发出的时刻。 */
  resolve(order: VenueOrder, sentAt: number, signalFor: () => AbortSignal): Promise<ResolveOutcome>;
  /** 预热签名表、目录序号、nonce 与鉴权令牌（冷启动免首单额外阻塞）。 */
  warm?(signalFor: () => AbortSignal): Promise<void>;
}

const EXCHANGE_URL = 'https://api.hyperliquid.xyz/exchange';
const RESPONSE_LIMIT = 256 * 1024;
/** Hyperliquid 系交易所对 IOC 到达时没有对手价的回报文字；发单侧与剥头皮统计共用这一份。 */
export const IOC_MISS_TEXT = /could not immediately match/i;
/** Hyperliquid 系交易所对 Post-Only（ALO）触价即成被拒的回报文字。 */
export const ALO_REJECT_TEXT = /post\s*only.*would have immediately matched/i;
/** Hyperliquid 系交易所对请求频率或配额限流的回报文字。 */
const RATE_LIMIT_TEXT = /too many.*requests|rate\s*limit/i;
/** 一笔单发出后过这么久就不可能再被执行：Lighter 的交易 10 分钟后过期，在那之前都可能被打包；Entropy 的请求是同步受理的，留一分钟。
 * 上层在这之后读账户、持仓上没有痕迹，才认定没有成交。 */
export const ORDER_EXPIRY_MS = { entropy: 60_000, xyz: 60_000, lighter: 11 * 60_000, rh: 11 * 60_000 } as const;
const LIGHTER_FIRST_POLL_MS = 320, LIGHTER_POLL_TRIES = 10, LIGHTER_POLL_MS = 200, LIGHTER_WS_WAIT_MS = 1_500;
export const AUTH_TTL_SEC = 3600, AUTH_RENEW_MS = 50 * 60_000;

export const scrub = (text: string): string =>
  redactClientAddresses(redactDiagnostic(text)).replace(/0x[0-9a-fA-F]{8,}/g, '0x…').replace(/[0-9a-fA-F]{24,}/g, '…').replace(/\d{5,}/g, '…').slice(0, 160);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const numberOf = (value: unknown): number | null => { const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : NaN; return Number.isFinite(number) ? number : null; };
const reasonOf = (error: unknown) => scrub(error instanceof Error ? error.message : String(error));
const done = (filledQty: number, avgPrice: number | null, note: string, meta?: { ackAt?: number; confirmAt?: number; confirmSource?: OrderConfirmSource; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport }): Extract<OrderOutcome, { kind: 'done' }> =>
  meta ? { kind: 'done', filledQty, avgPrice, note, ...meta } : { kind: 'done', filledQty, avgPrice, note };
const unknown = (reason: string, meta?: Omit<UnconfirmedOrder, 'kind' | 'reason'>): UnconfirmedOrder =>
  meta ? { kind: 'unknown', reason, ...meta } : { kind: 'unknown', reason };
const absent = (reason: string): { kind: 'absent'; reason: string } => ({ kind: 'absent', reason });

/** An unknownOid carrying an order cannot be used as evidence of absence. */
export function inspectUnknownOid(body: Record<string, unknown>) {
  return Object.keys(body).every(key => key === 'status' || (key === 'order' && body.order === null))
    ? absent('交易所查无此单')
    : unknown('查无委托的应答带有其他信息，无法确认结果', { conflict: true });
}

function notifyDispatched(callback?: () => void): void {
  if (!callback) return;
  try { callback(); } catch { /* 观测回调绝不抛入发包主链路 */ }
}

/** 发一个请求并读回 JSON：返回 HTTP 状态与应答体（不是 JSON 时 body 为 null）。网络错误与超时照常抛出。 */
async function call(fetchImpl: FetchLike, url: string, init: RequestInit, onDispatched?: () => void): Promise<{ status: number; body: unknown }> {
  const responsePromise = fetchImpl(url, init);
  notifyDispatched(onDispatched);
  const response = await responsePromise;
  try {
    const body = await readJsonResponse(response, { maxBytes: RESPONSE_LIMIT, ...(init.signal ? { signal: init.signal } : {}) });
    return { status: response.status, body };
  } catch (error) {
    if (error instanceof ExchangeResponseError) {
      if (error.code === 'invalid_data') return { status: response.status, body: null };
      if (error.code === 'response_limit') throw new Error('响应过大');
    }
    throw error;
  }
}
const jsonPost = (body: unknown, signal: AbortSignal): RequestInit => ({ method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body), signal });

const elapsedMs = (start: number, end: number) => Math.max(0, Math.round(end - start));

function notSent(error: unknown, started: number, monoNow?: () => number): OrderOutcome {
  const note = `没有发出：${reasonOf(error)}`;
  if (!monoNow) return { ...done(0, null, note), notSent: true };
  const totalMs = elapsedMs(started, monoNow());
  return { ...done(0, null, note, { prepMs: totalMs, totalMs }), notSent: true };
}

// ---- Entropy（Hyperliquid HIP-3 io 盘） ----
export const cloidOf = (clientId: number): string => '0x' + clientId.toString(16).padStart(32, '0');

/** 交易所明确报告归属不符、撤销或过期。网络和应答结构错误只能表示暂时无法核实。 */
export class EntropyAgentDenied extends Error {}

/** 返回与这次授权绑定的同步检查，签名排队或传输回退后仍须通过。 */
export async function verifyEntropyAgent(key: EntropyKey, fetchImpl: FetchLike, signal: AbortSignal, now: () => number = Date.now): Promise<() => void> {
  const agent = addressOf(key.privateKey).toLowerCase();
  // 子账户没有自己的 API 钱包：授权归属与有效期都按所属主账户核对，另外确认子账户确实挂在这个主账户名下。
  const owner = (key.master ?? key.address).toLowerCase();
  if (agent === key.address.toLowerCase() || agent === owner) throw new EntropyAgentDenied('Entropy 要求使用主账户授权的 API 钱包');
  let role: unknown;
  try { role = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 64 * 1024, {}, { type: 'userRole', user: agent }); }
  catch { throw new Error('暂时无法向 Entropy 核实 API 钱包授权'); }
  if (!isRecord(role) || typeof role.role !== 'string' || !['agent', 'user', 'vault', 'subAccount', 'missing'].includes(role.role)) throw new Error('暂时无法向 Entropy 核实 API 钱包归属');
  if (role.role !== 'agent') throw new EntropyAgentDenied('Entropy 未确认该 API 钱包属于所填主账户');
  if (!isRecord(role.data) || typeof role.data.user !== 'string') throw new Error('暂时无法向 Entropy 核实 API 钱包归属');
  if (role.data.user.toLowerCase() !== owner) throw new EntropyAgentDenied('Entropy 未确认该 API 钱包属于所填主账户');
  if (key.master !== undefined) {
    if (key.address.toLowerCase() === owner) throw new EntropyAgentDenied('Entropy 子账户地址不能与所属主账户相同');
    let sub: unknown;
    try { sub = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 64 * 1024, {}, { type: 'userRole', user: key.address }); }
    catch { throw new Error('暂时无法向 Entropy 核实子账户归属'); }
    if (!isRecord(sub) || typeof sub.role !== 'string' || !['agent', 'user', 'vault', 'subAccount', 'missing'].includes(sub.role)) throw new Error('暂时无法向 Entropy 核实子账户归属');
    if (sub.role !== 'subAccount') throw new EntropyAgentDenied('Entropy 未确认所填地址是子账户');
    if (!isRecord(sub.data) || typeof sub.data.master !== 'string') throw new Error('暂时无法向 Entropy 核实子账户归属');
    if (sub.data.master.toLowerCase() !== owner) throw new EntropyAgentDenied('Entropy 未确认该子账户属于所填主账户');
  }
  // userRole 只有归属。具名 agent 的有效期在 extraAgents，默认 agent 在原主账户 webData2 中。
  let expires: unknown;
  try {
    const agents = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 64 * 1024, {}, { type: 'extraAgents', user: owner });
    if (!Array.isArray(agents)) throw new Error();
    const named = agents.find(a => isRecord(a) && typeof a.address === 'string' && a.address.toLowerCase() === agent);
    if (named) expires = named.validUntil;
    else {
      const main = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 6 * 1024 * 1024, {}, { type: 'webData2', user: owner });
      if (!isRecord(main) || typeof main.user !== 'string' || main.user.toLowerCase() !== owner) throw new Error();
      if (typeof main.agentAddress !== 'string' || main.agentAddress.toLowerCase() !== agent) throw new EntropyAgentDenied('Entropy API 钱包授权缺失或已过期');
      expires = main.agentValidUntil;
    }
  } catch (error) {
    if (error instanceof EntropyAgentDenied) throw error;
    throw new Error('暂时无法向 Entropy 核实 API 钱包有效期');
  }
  if (typeof expires !== 'number' || !Number.isSafeInteger(expires)) throw new Error('暂时无法向 Entropy 核实 API 钱包有效期');
  const validUntil = expires;
  const requireValid = () => { if (now() >= validUntil) throw new EntropyAgentDenied('Entropy API 钱包授权缺失或已过期'); };
  requireValid();
  return requireValid;
}

export function createEntropyTrader({ key, dex = 'io', nextNonce, fetchImpl, now, monoNow, execStream = null, verifyAgent = (key, signal) => verifyEntropyAgent(key, fetchImpl, signal, now) }: { key: EntropyKey; dex?: 'io' | 'xyz'; nextNonce?: () => number; fetchImpl: FetchLike; now: () => number; monoNow?: () => number; execStream?: EntropyExecStream | null; verifyAgent?: (key: EntropyKey, signal: AbortSignal) => Promise<() => void> }): VenueTrader {
  const dexIndices = new Map<string, number>();
  let lastNonce = 0;
  let dexesInFlight: Promise<Map<string, number>> | null = null;
  const dexLabelOf = (target: 'io' | 'xyz') => target === 'xyz' ? 'XYZ' : 'Entropy';
  /** HIP-3 盘在 perpDexs 里的序号（第 0 项是主盘，为 null）：单次请求缓存全部已命名子盘，不写死。 */
  async function indexOfDex(targetDex: 'io' | 'xyz', signal: AbortSignal): Promise<number> {
    const cached = dexIndices.get(targetDex);
    if (cached !== undefined) return cached;
    while (dexesInFlight) {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
      const pending = dexesInFlight;
      await new Promise<void>(resolve => {
        const doneWait = () => {
          signal.removeEventListener('abort', doneWait);
          resolve();
        };
        signal.addEventListener('abort', doneWait, { once: true });
        void pending.then(doneWait, doneWait);
      });
      const hit = dexIndices.get(targetDex);
      if (hit !== undefined) return hit;
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
      if (dexesInFlight === pending) break;
    }
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
    const loading = (async () => {
      const { status, body } = await call(fetchImpl, ENTROPY_ENDPOINTS.info, jsonPost({ type: 'perpDexs' }, signal));
      if (status === 200 && Array.isArray(body)) {
        for (let i = 1; i < body.length; i++) {
          const item = body[i];
          if (isRecord(item) && typeof item.name === 'string') dexIndices.set(item.name, i);
        }
      }
      if (!dexIndices.has(targetDex)) throw new Error(`读不到 ${dexLabelOf(targetDex)} 所在盘的序号`);
      return dexIndices;
    })();
    dexesInFlight = loading;
    try { return (await loading).get(targetDex)!; }
    finally { if (dexesInFlight === loading) dexesInFlight = null; }
  }
  type OutcomeMeta = { ackAt?: number; confirmAt?: number; confirmSource?: OrderConfirmSource; prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport };
  type UnknownMeta = { prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport };
  type ActionTimings = { prepMs: number; httpMs: number; totalMs: number };
  type L1SendResult =
    | { kind: 'notSent'; error: unknown; prepMs?: number; totalMs?: number }
    | { kind: 'response'; body: unknown; httpStatus: number | null; sendAt: number; ackAt: number; timings?: ActionTimings; submitTransport?: OrderSubmitTransport }
    | { kind: 'wsError'; message: string; sendAt: number; ackAt: number; timings?: ActionTimings; submitTransport: 'ws' }
    | { kind: 'transportError'; reason: string; sendAt?: number; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport };
  const rejected = (note: string, meta: OutcomeMeta): OrderOutcome => ({ ...done(0, null, note, meta), rejected: true });
  const isHttpOk = (httpStatus: number | null) => httpStatus === null || httpStatus === 200;
  const isHttpClientReject = (httpStatus: number | null) => httpStatus === null || httpStatus === 200 || httpStatus === 400 || httpStatus === 422 || httpStatus === 429;
  const hasOrderLiveTrace = (body: unknown): boolean => {
    if (!isRecord(body)) return false;
    if (body.status === 'ok') return true;
    const response = isRecord(body.response) ? body.response : null;
    const data = response && isRecord(response.data) ? response.data : null;
    const statuses = data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
    if (!statuses) return false;
    return statuses.some(item => item === 'success' || (isRecord(item) && (item.filled !== undefined || item.resting !== undefined)));
  };
  function parseStatusItem(item: unknown, meta: OutcomeMeta): OrderOutcome | null {
    if (!isRecord(item)) return null;
    const hasError = typeof item.error === 'string';
    const hasFilled = item.filled !== undefined;
    const hasResting = item.resting !== undefined;
    // 矛盾状态项（error 与 filled/resting 并存，或 filled 与 resting 并存）一律按 unknown 交上层核对（L039/L212）。
    if ((hasError && (hasFilled || hasResting)) || (hasFilled && hasResting)) return null;
    if (hasError) {
      const errorText = item.error as string;
      const note = `未成交：${scrub(errorText)}`;
      return IOC_MISS_TEXT.test(errorText) ? { ...done(0, null, note, meta), iocMiss: true } : rejected(note, meta);
    }
    if (isRecord(item.filled)) {
      const size = numberOf(item.filled.totalSz), price = numberOf(item.filled.avgPx);
      return size !== null && size >= 0 ? done(size, price !== null && price > 0 ? price : null, '已成交', meta) : null;
    }
    // IOC 单不会挂着；真出现了按结果未知处理，由上层去查。
    return null;
  }
  function parseBatchStatuses(body: unknown, httpStatus: number | null, count: number, ackAt: number, timings: ActionTimings | undefined, submitTransport: OrderSubmitTransport | undefined, unknownReason: string, unknownMeta: UnknownMeta | undefined): OrderOutcome[] | null {
    if (!isRecord(body)) return null;
    const meta: OutcomeMeta = { ackAt, confirmAt: ackAt, confirmSource: 'sync', ...(timings ?? {}), ...(submitTransport ? { submitTransport } : {}) };
    if (body.status === 'err') {
      // 仅允许 WS 或 HTTP 200/400/422/429 的确定拒单；408/499/5xx 等中间层或服务端异常一律 unknown（L039/L212）。
      if (!isHttpClientReject(httpStatus) || hasOrderLiveTrace(body)) return null;
      const note = `交易所拒绝：${scrub(typeof body.response === 'string' ? body.response : '未说明原因')}`;
      return Array.from({ length: count }, () => rejected(note, meta));
    }
    if (!isHttpOk(httpStatus)) return null;
    const response = isRecord(body.response) ? body.response : null, data = response && isRecord(response.data) ? response.data : null;
    if (response && response.type !== undefined && response.type !== 'order') return null;
    const statuses = body.status === 'ok' && data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
    if (!statuses || statuses.length !== count) return null;
    const parsed = statuses.map(item => parseStatusItem(item, meta));
    if (parsed.every(item => item === null)) return null;
    return parsed.map(item => item ?? unknown(unknownReason, unknownMeta));
  }
  async function sendL1Action(
    targetDexes: readonly ('io' | 'xyz')[],
    buildAction: (dexMap: Map<string, number>) => Parameters<typeof signL1Action>[0],
    signalFor: () => AbortSignal,
    extraBeforeSend?: () => void,
    options?: { skipAgentVerify?: boolean; onDispatched?: () => void },
  ): Promise<L1SendResult> {
    const t0 = monoNow ? monoNow() : 0;
    const includeTransport = Boolean(monoNow || execStream);
    let payload: { action: unknown; nonce: number; signature: unknown; vaultAddress: string | null };
    let sendSignal: AbortSignal;
    let requireAgent: () => void;
    try {
      const uniqueDexes = [...new Set(targetDexes)];
      const dexMap = new Map<string, number>();
      for (const target of uniqueDexes) {
        const cached = dexIndices.get(target);
        dexMap.set(target, cached !== undefined ? cached : await indexOfDex(target, signalFor()));
      }
      requireAgent = options?.skipAgentVerify ? () => {} : await verifyAgent(key, signalFor());
      const action = buildAction(dexMap);
      const nonce = nextNonce ? nextNonce() : (lastNonce = Math.max(lastNonce + 1, now()));
      // 子账户：签名里的金库标记与请求体的 vaultAddress 都是子账户地址，签名者仍是主账户授权的 API 钱包。
      const vault = key.master !== undefined ? key.address : undefined;
      payload = { action, nonce, signature: signL1Action(action, nonce, key.privateKey, true, vault), vaultAddress: vault ?? null };
      sendSignal = signalFor();
    } catch (error) {
      if (!monoNow) return { kind: 'notSent', error };
      const totalMs = elapsedMs(t0, monoNow());
      return { kind: 'notSent', error, prepMs: totalMs, totalMs };
    }
    let tSendStart: number | null = null;
    let sendWallAt: number | null = null;
    const beforeSend = () => {
      sendSignal.throwIfAborted();
      requireAgent();
      extraBeforeSend?.();
      requireAgent();
      sendSignal.throwIfAborted();
      if (monoNow) tSendStart = monoNow();
      sendWallAt = now();
    };
    if (execStream && execStream.isReady()) {
      const tPreWs = monoNow ? monoNow() : 0;
      const wsRes = await execStream.postAction(payload, sendSignal, beforeSend, options?.onDispatched);
      if (wsRes.kind === 'notSent') {
        if (!monoNow) return { kind: 'notSent', error: wsRes.reason };
        const totalMs = elapsedMs(t0, monoNow());
        return { kind: 'notSent', error: wsRes.reason, prepMs: totalMs, totalMs };
      }
      if (wsRes.kind !== 'unavailable') {
        const tWsEnd = monoNow ? monoNow() : 0;
        const ackAt = now();
        const sendAt = sendWallAt ?? ackAt;
        const sendStart = tSendStart ?? tPreWs;
        const prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
        const totalMs = monoNow ? elapsedMs(t0, tWsEnd) : 0;
        const timings = monoNow ? { prepMs, httpMs: elapsedMs(sendStart, tWsEnd), totalMs } : undefined;
        if (wsRes.kind === 'action') {
          return { kind: 'response', body: wsRes.payload, httpStatus: null, sendAt, ackAt, timings, submitTransport: 'ws' };
        }
        if (wsRes.kind === 'error') {
          if (/unknown\s*method|unsupported|invalid\s*request/i.test(wsRes.message)) {
            execStream.tripCircuitBreaker(5 * 60_000, wsRes.message);
          }
          return { kind: 'wsError', message: wsRes.message, sendAt, ackAt, timings, submitTransport: 'ws' };
        }
        return {
          kind: 'transportError',
          reason: wsRes.reason,
          sendAt,
          ...(monoNow ? { prepMs, totalMs } : {}),
          submitTransport: 'ws',
        };
      }
    }
    tSendStart = null;
    sendWallAt = null;
    let request: RequestInit;
    try {
      const bodyText = JSON.stringify(payload);
      request = { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: bodyText, signal: sendSignal };
      beforeSend();
    } catch (error) {
      if (!monoNow) return { kind: 'notSent', error };
      const totalMs = elapsedMs(t0, monoNow());
      return { kind: 'notSent', error, prepMs: totalMs, totalMs };
    }
    const sendStart = tSendStart ?? (monoNow ? monoNow() : 0);
    const sendAt = sendWallAt ?? now();
    const prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
    let answer: { status: number; body: unknown };
    try {
      const response = call(fetchImpl, EXCHANGE_URL, request, options?.onDispatched);
      execStream?.noteHttpFallback();
      answer = await response;
    } catch (error) {
      return {
        kind: 'transportError',
        reason: `请求没有应答：${reasonOf(error)}`,
        sendAt,
        ...(monoNow ? { prepMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
        ...(includeTransport ? { submitTransport: 'http' } : {}),
      };
    }
    const tHttpEnd = monoNow ? monoNow() : 0;
    const ackAt = now();
    const timings = monoNow ? { prepMs, httpMs: elapsedMs(sendStart, tHttpEnd), totalMs: elapsedMs(t0, tHttpEnd) } : undefined;
    return {
      kind: 'response',
      body: answer.body,
      httpStatus: answer.status,
      sendAt,
      ackAt,
      timings,
      ...(includeTransport ? { submitTransport: 'http' } : {}),
    };
  }
  async function submitOrders(orders: readonly BatchVenueOrder[], signalFor: () => AbortSignal, batchBeforeSend?: () => void, batchOnDispatched?: () => void): Promise<OrderOutcome[]> {
    if (orders.length === 0) return [];
    const onDispatched = batchOnDispatched || orders.some(order => order.onDispatched)
      ? () => {
          notifyDispatched(batchOnDispatched);
          for (const order of orders) notifyDispatched(order.onDispatched);
        }
      : undefined;
    const sent = await sendL1Action(
      orders.map(order => order.dex ?? dex),
      dexMap => iocOrderAction(orders.map(order => ({
        asset: hip3Asset(dexMap.get(order.dex ?? dex)!, order.market.id),
        isBuy: order.side === 'buy',
        price: order.limit,
        size: order.qty,
        reduceOnly: order.reduceOnly,
        cloid: cloidOf(order.clientId),
      }))),
      signalFor,
      () => {
        batchBeforeSend?.();
        for (const order of orders) order.beforeSend?.();
      },
      { onDispatched },
    );
    if (sent.kind === 'notSent') {
      const note = `没有发出：${reasonOf(sent.error)}`;
      const meta = sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : undefined;
      return orders.map(() => ({ ...done(0, null, note, meta), notSent: true }));
    }
    if (sent.kind === 'transportError') {
      const meta: UnknownMeta | undefined = sent.totalMs !== undefined
        ? { prepMs: sent.prepMs, totalMs: sent.totalMs, ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}) }
        : (sent.submitTransport ? { submitTransport: sent.submitTransport } : undefined);
      return orders.map(() => unknown(sent.reason, meta));
    }
    if (sent.kind === 'wsError') {
      const wsUnknownMeta: UnknownMeta = sent.timings
        ? { prepMs: sent.timings.prepMs, totalMs: sent.timings.totalMs, submitTransport: 'ws' }
        : { submitTransport: 'ws' };
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(sent.message)) {
        return orders.map(() => unknown(`WS 下单不被支持（${sent.message}）`, wsUnknownMeta));
      }
      if (/^\s*(400|422|429)\b/.test(sent.message)) {
        const note = `交易所没有受理（WS ${scrub(sent.message)}）`;
        const meta: OutcomeMeta = { ackAt: sent.ackAt, confirmAt: sent.ackAt, confirmSource: 'sync', ...(sent.timings ?? {}), submitTransport: 'ws' };
        return orders.map(() => rejected(note, meta));
      }
      return orders.map(() => unknown(`WS 下单返回错误（${sent.message}）`, wsUnknownMeta));
    }
    const unknownReason = sent.httpStatus !== null ? `应答读不懂（HTTP ${sent.httpStatus}）` : 'WS 下单应答读不懂';
    const unknownMeta: UnknownMeta | undefined = sent.timings
      ? { prepMs: sent.timings.prepMs, totalMs: sent.timings.totalMs, ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}) }
      : (sent.submitTransport ? { submitTransport: sent.submitTransport } : undefined);
    const outcomes = parseBatchStatuses(sent.body, sent.httpStatus, orders.length, sent.ackAt, sent.timings, sent.submitTransport, unknownReason, unknownMeta);
    if (outcomes) return outcomes;
    // 400、422（格式）、429（限流）在响应体不含 status='ok'/filled/resting 痕迹时才是交易所明确未受理；其余（含 408、499、5xx）按未知处理。
    if ((sent.httpStatus === 400 || sent.httpStatus === 422 || sent.httpStatus === 429) && !hasOrderLiveTrace(sent.body)) {
      const note = `交易所没有受理（HTTP ${sent.httpStatus}）`;
      const meta: OutcomeMeta = { ackAt: sent.ackAt, confirmAt: sent.ackAt, confirmSource: 'sync', ...(sent.timings ?? {}), ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}) };
      return orders.map(() => rejected(note, meta));
    }
    return orders.map(() => unknown(unknownReason, unknownMeta));
  }
  async function placeAlo(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome> {
    const sent = await sendL1Action(
      [dex],
      dexMap => iocOrderAction([{
        asset: hip3Asset(dexMap.get(dex)!, order.market.id),
        isBuy: order.side === 'buy',
        price: order.limit,
        size: order.qty,
        reduceOnly: order.reduceOnly,
        cloid: cloidOf(order.clientId),
      }], 'Alo'),
      signalFor,
      order.beforeSend,
      { onDispatched: order.onDispatched },
    );
    if (sent.kind === 'notSent') {
      return {
        kind: 'rejected',
        note: `没有发出：${reasonOf(sent.error)}`,
        notSent: true,
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
      };
    }
    if (sent.kind === 'transportError') {
      return {
        kind: 'unknown',
        reason: sent.reason,
        ...(sent.sendAt !== undefined ? { sendAt: sent.sendAt } : {}),
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
        ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
      };
    }
    const commonMeta = {
      sendAt: sent.sendAt,
      ackAt: sent.ackAt,
      ...(sent.timings ?? {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    const unknownMeta = {
      sendAt: sent.sendAt,
      ...(sent.timings ? { prepMs: sent.timings.prepMs, totalMs: sent.timings.totalMs } : {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    if (sent.kind === 'wsError') {
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(sent.message)) {
        return { kind: 'unknown', reason: `WS 下单不被支持（${sent.message}）`, ...unknownMeta };
      }
      if (/^\s*(400|422|429)\b/.test(sent.message)) {
        return {
          kind: 'rejected',
          note: `交易所没有受理（WS ${scrub(sent.message)}）`,
          rateLimited: /^\s*429\b/.test(sent.message),
          ...commonMeta,
        };
      }
      return { kind: 'unknown', reason: `WS 下单返回错误（${sent.message}）`, ...unknownMeta };
    }
    const body = sent.body;
    if (isRecord(body)) {
      if (body.status === 'err') {
        if (isHttpClientReject(sent.httpStatus) && !hasOrderLiveTrace(body)) {
          const rawResp = typeof body.response === 'string' ? body.response : '未说明原因';
          const rateLimited = sent.httpStatus === 429 || RATE_LIMIT_TEXT.test(rawResp);
          const note = `交易所拒绝：${scrub(rawResp)}`;
          return { kind: 'rejected', note, ...(rateLimited ? { rateLimited: true } : {}), ...commonMeta };
        }
      } else if (isHttpOk(sent.httpStatus) && body.status === 'ok') {
        const response = isRecord(body.response) ? body.response : null;
        const data = response && isRecord(response.data) ? response.data : null;
        const typeOk = !response || response.type === undefined || response.type === 'order';
        const statuses = typeOk && data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
        if (statuses && statuses.length === 1 && isRecord(statuses[0])) {
          const item = statuses[0];
          const hasError = typeof item.error === 'string';
          const hasResting = item.resting !== undefined;
          const hasFilled = item.filled !== undefined;
          const contradictory = (hasError && (hasResting || hasFilled)) || (hasResting && hasFilled);
          if (!contradictory) {
            if (hasError) {
              const errorText = item.error as string;
              const rateLimited = RATE_LIMIT_TEXT.test(errorText);
              return {
                kind: 'rejected',
                note: `未挂入簿：${scrub(errorText)}`,
                aloRejected: ALO_REJECT_TEXT.test(errorText),
                ...(rateLimited ? { rateLimited: true } : {}),
                ...commonMeta,
              };
            }
            if (isRecord(item.resting)) {
              return { kind: 'resting', oid: numberOf(item.resting.oid), note: '已挂入簿', ...commonMeta };
            }
            if (isRecord(item.filled)) {
              const size = numberOf(item.filled.totalSz), price = numberOf(item.filled.avgPx);
              if (size !== null && size >= 0) {
                return {
                  kind: 'filled',
                  filledQty: size,
                  avgPrice: price !== null && price > 0 ? price : null,
                  oid: numberOf(item.filled.oid),
                  note: '意外成交',
                  ...commonMeta,
                };
              }
            }
          }
        }
      }
    }
    if ((sent.httpStatus === 400 || sent.httpStatus === 422 || sent.httpStatus === 429) && !hasOrderLiveTrace(body)) {
      return {
        kind: 'rejected',
        note: `交易所没有受理（HTTP ${sent.httpStatus}）`,
        rateLimited: sent.httpStatus === 429,
        ...commonMeta,
      };
    }
    const reason = sent.httpStatus !== null ? `应答读不懂（HTTP ${sent.httpStatus}）` : 'WS 下单应答读不懂';
    return { kind: 'unknown', reason, ...unknownMeta };
  }
  async function cancelByCloid(order: Pick<VenueOrder, 'market' | 'clientId' | 'beforeSend'>, signalFor: () => AbortSignal): Promise<CancelOutcome> {
    // 撤单属纯减险操作（L084）：跳过 /info 侧 verifyAgent 门禁，避免优雅停服保护窗或 /info 限流阻断撤单；仍执行 order.beforeSend 凭据指纹与信号校验。
    const sent = await sendL1Action(
      [dex],
      dexMap => cancelByCloidAction(hip3Asset(dexMap.get(dex)!, order.market.id), cloidOf(order.clientId)),
      signalFor,
      order.beforeSend,
      { skipAgentVerify: true },
    );
    if (sent.kind === 'notSent') {
      return {
        kind: 'rejected',
        note: `撤单没有发出：${reasonOf(sent.error)}`,
        notSent: true,
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
      };
    }
    if (sent.kind === 'transportError') {
      return {
        kind: 'unknown',
        reason: sent.reason,
        ...(sent.sendAt !== undefined ? { sendAt: sent.sendAt } : {}),
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
        ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
      };
    }
    const commonMeta = {
      sendAt: sent.sendAt,
      ackAt: sent.ackAt,
      ...(sent.timings ?? {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    const unknownMeta = {
      sendAt: sent.sendAt,
      ...(sent.timings ? { prepMs: sent.timings.prepMs, totalMs: sent.timings.totalMs } : {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    if (sent.kind === 'wsError') {
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(sent.message)) {
        return { kind: 'unknown', reason: `WS 撤单不被支持（${sent.message}）`, ...unknownMeta };
      }
      if (/^\s*(400|422|429)\b/.test(sent.message)) {
        return {
          kind: 'rejected',
          note: `撤单未受理（WS ${scrub(sent.message)}）`,
          rateLimited: /^\s*429\b/.test(sent.message),
          ...commonMeta,
        };
      }
      return { kind: 'unknown', reason: `WS 撤单返回错误（${sent.message}）`, ...unknownMeta };
    }
    const body = sent.body;
    if (isRecord(body)) {
      if (body.status === 'err') {
        if (isHttpClientReject(sent.httpStatus) && !hasOrderLiveTrace(body)) {
          const rawResp = typeof body.response === 'string' ? body.response : '未说明原因';
          const rateLimited = sent.httpStatus === 429 || RATE_LIMIT_TEXT.test(rawResp);
          const note = `撤单被拒绝：${scrub(rawResp)}`;
          return { kind: 'rejected', note, ...(rateLimited ? { rateLimited: true } : {}), ...commonMeta };
        }
      } else if (isHttpOk(sent.httpStatus) && body.status === 'ok') {
        const response = isRecord(body.response) ? body.response : null;
        const data = response && isRecord(response.data) ? response.data : null;
        const typeOk = !response || response.type === undefined || response.type === 'cancel';
        const statuses = typeOk && data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
        if (statuses && statuses.length === 1) {
          const item = statuses[0];
          if (item === 'success') {
            return { kind: 'canceled', note: '已撤单', ...commonMeta };
          }
          if (isRecord(item) && typeof item.error === 'string' && item.success === undefined) {
            const rateLimited = RATE_LIMIT_TEXT.test(item.error);
            return { kind: 'rejected', note: `撤单失败：${scrub(item.error)}`, ...(rateLimited ? { rateLimited: true } : {}), ...commonMeta };
          }
        }
      }
    }
    if ((sent.httpStatus === 400 || sent.httpStatus === 422 || sent.httpStatus === 429) && !hasOrderLiveTrace(body)) {
      return {
        kind: 'rejected',
        note: `撤单未受理（HTTP ${sent.httpStatus}）`,
        rateLimited: sent.httpStatus === 429,
        ...commonMeta,
      };
    }
    const reason = sent.httpStatus !== null ? `撤单应答读不懂（HTTP ${sent.httpStatus}）` : 'WS 撤单应答读不懂';
    return { kind: 'unknown', reason, ...unknownMeta };
  }
  async function queryOrderStatus(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderStatusInspect> {
    let answer: { status: number; body: unknown };
    try { answer = await call(fetchImpl, ENTROPY_ENDPOINTS.info, jsonPost({ type: 'orderStatus', user: key.address, oid: cloidOf(order.clientId) }, signalFor())); }
    catch (error) { return { kind: 'unknown', reason: `查单失败：${reasonOf(error)}` }; }
    const body = answer.body;
    if (answer.status !== 200 || !isRecord(body)) return { kind: 'unknown', reason: `查单应答读不懂（HTTP ${answer.status}）` };
    if (body.status === 'unknownOid') return inspectUnknownOid(body);
    const wrapper = isRecord(body.order) ? body.order : null, inner = wrapper && isRecord(wrapper.order) ? wrapper.order : null;
    if (body.status !== 'order' || !wrapper || !inner) return { kind: 'unknown', reason: '查单应答读不懂' };
    const original = numberOf(inner.origSz), remaining = numberOf(inner.sz);
    if (order.verifyIdentity && (inner.cloid !== cloidOf(order.clientId) || inner.coin !== (order.market.coin ?? `${dex}:${order.market.symbol}`)
      || inner.side !== (order.side === 'buy' ? 'B' : 'A') || original !== order.qty)) {
      return unknown('查单应答与原订单标的、自编号或委托不符', { conflict: true });
    }
    if (original === null || original <= 0 || remaining === null || remaining < 0 || remaining > original) {
      return unknown('查单应答缺少合法数量', { conflict: true });
    }
    const status = typeof wrapper.status === 'string' ? wrapper.status : '';
    if ((status === 'filled' && remaining !== 0) || (/^(?:rejected|[A-Za-z]+Rejected)$/.test(status) && remaining !== original)) {
      return unknown('查单应答状态与剩余或已成数量矛盾', { conflict: true });
    }
    const terminalCanceled = /^(?:canceled|[A-Za-z]+Canceled|scheduledCancel)$/.test(status);
    const terminalDone = /^(?:filled|canceled|rejected|scheduledCancel|[A-Za-z]+(?:Canceled|Rejected))$/.test(status);
    // 未识别状态按 working: true（fail-closed）处理，避免在簿挂单漏发防御性补撤（L039/L212）。
    const working = !terminalDone;
    const rawPlaceAt = numberOf(inner.timestamp);
    const rawStatusAt = numberOf(wrapper.statusTimestamp);
    return {
      kind: 'order',
      status,
      working,
      terminalCanceled,
      filledQty: original - remaining,
      origQty: original,
      oid: numberOf(inner.oid),
      placeChainAt: rawPlaceAt !== null && rawPlaceAt > 0 ? rawPlaceAt : null,
      statusChainAt: rawStatusAt !== null && rawStatusAt > 0 ? rawStatusAt : null,
      note: `查单结果：${scrub(status || '未知')}`,
    };
  }
  return {
    async warm(signalFor) {
      warmSecp256k1();
      try { await indexOfDex(dex, signalFor()); } catch { /* 预热失败留待下单再取 */ }
    },
    async place(order, signalFor) {
      return (await submitOrders([order], signalFor))[0]!;
    },
    placeBatch(orders, signalFor, beforeSend, onDispatched) {
      return submitOrders(orders, signalFor, beforeSend, onDispatched);
    },
    placeAlo,
    cancelByCloid,
    queryOrderStatus,
    async resolve(order, _sentAt, signalFor) {
      const inspected = await queryOrderStatus(order, signalFor);
      if (inspected.kind === 'absent') return inspected;
      if (inspected.kind === 'unknown') return unknown(inspected.reason, inspected.conflict ? { conflict: true } : undefined);
      if (inspected.working) {
        return unknown(inspected.status === 'open' || inspected.status === 'triggered' ? '这笔单还挂着' : '交易所尚未确认订单终态',
          { active: true, ...(inspected.filledQty > 0 ? { observedFilledQty: inspected.filledQty } : {}) });
      }
      return done(inspected.filledQty, null, inspected.note, { confirmAt: now(), confirmSource: 'rest' });
    },
  };
}

// ---- Lighter（主网与 RH） ----
/** 订单已有最终结果的状态：filled 或各种 canceled-*。 */
export const lighterFinal = (status: unknown): status is string => typeof status === 'string' && (status === 'filled' || status.startsWith('canceled'));
/** IOC and PostOnly share the same cumulative quantity contract over WS and REST. */
export function lighterQuantityConflict(status: string, filled: number, quote: number | null, original: number | null): boolean {
  return (original !== null && (original <= 0 || filled > original))
    || (status === 'filled' && (filled <= 0 || (original !== null && filled !== original)))
    || (status === 'rejected' && filled > 0)
    || ((lighterFinal(status) || status === 'rejected') && filled === 0 && quote !== null && quote !== 0);
}
/** Lighter 明确客户端拒单码白名单（HTTP 与 WS sendTx 共用口径，排除 408/499/5xx 与内部未分类错误，L039/L212）。 */
export const isLighterClientRejectCode = (code: number): boolean =>
  Number.isInteger(code) && ((code >= 20_000 && code < 29_000) || code === 400 || code === 422 || code === 429);

/** Lighter standard 免费零费率档位单子账户每分钟 sendTx 上限（4 子号合计 160 tx/min）。 */
export const LIGHTER_STANDARD_TX_PER_MIN = 40;
export const LIGHTER_RATE_WINDOW_MS = 60_000;
export const LIGHTER_POST_ONLY_EXPIRY_MS = 24 * 3_600_000;
const MAX_BOUND_ORDERS = 16_384;
const MAX_CACHED_OIDS = 4_096;

export type { LighterCancelOrderInput };
export interface LighterOrderSigner extends LighterSigner {
  signCancelOrder?(cancel: LighterCancelOrderInput): LighterSignedTx;
}
export interface LighterShardStats {
  shardSlot: number;
  accountIndex: number;
  limitPerMin: number | null;
  usedInWindow: number;
  availableInWindow: number | null;
  inFlight: number;
  dispatched: number;
  rateLimited: number;
}
type LighterCancelOrder = Pick<VenueOrder, 'market' | 'clientId' | 'beforeSend' | 'accountIndex'>
  & Partial<Pick<VenueOrder, 'side' | 'qty' | 'verifyIdentity' | 'onUnconfirmed'>>;
export interface LighterShardedTrader extends VenueTrader {
  readonly accountIndices: readonly number[];
  boundAccountOf(clientId: number): number | null;
  shardStats(): LighterShardStats[];
  placePostOnly(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome>;
  placeAlo(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome>;
  cancelByCloid(order: LighterCancelOrder, signalFor: () => AbortSignal): Promise<CancelOutcome>;
  queryOrderStatus(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderStatusInspect>;
}
export interface LighterTraderOptions {
  venue: 'lighter' | 'rh';
  key: LighterKey;
  fetchImpl: FetchLike;
  now: () => number;
  monoNow?: () => number;
  signer?: () => Promise<LighterOrderSigner>;
  signerForAccount?: (accountIndex: number) => Promise<LighterOrderSigner>;
  privateStream?: LighterPrivateStream | null;
  privateStreamForAccount?: (accountIndex: number) => LighterPrivateStream | null;
  wsWaitMs?: number;
  wsSendTx?: boolean;
  /** 单分片每分钟 sendTx 令牌上限；配置了 accountIndices 分片或使用 createShardedLighterTrader 时默认 40（4 子号 = 160 tx/min），传 null 关闭本地限频。 */
  txPerMinutePerShard?: number | null;
  /** 被动 Post-Only 限价挂单有效期（毫秒，默认 24h）。 */
  postOnlyExpiryMs?: number;
  /** 发单前同步落盘 clientId -> accountIndex 绑定（抛错即中止发单，L095/L212）。 */
  onBindOrderAccount?: (clientId: number, accountIndex: number) => void;
  /** 读取已落盘的 clientId -> accountIndex 绑定（进程重启恢复后查撤路由回原分片，L039/L212）。 */
  resolveOrderAccount?: (clientId: number) => number | null | undefined;
  pause?: (ms: number) => Promise<void>;
}

class LighterRateBucket {
  private readonly limit: number | null;
  private readonly stamps: number[] = [];
  private throttledCount = 0;

  constructor(limitPerMin: number | null) {
    this.limit = limitPerMin !== null && Number.isFinite(limitPerMin) && limitPerMin > 0
      ? Math.floor(limitPerMin)
      : null;
  }

  private prune(nowMono: number): void {
    while (this.stamps.length > 0) {
      const head = this.stamps[0]!;
      if (nowMono < head) {
        this.stamps[0] = nowMono;
        break;
      }
      if (nowMono - head >= LIGHTER_RATE_WINDOW_MS) this.stamps.shift();
      else break;
    }
  }

  limitPerMin(): number | null {
    return this.limit;
  }

  used(nowMono: number): number {
    this.prune(nowMono);
    return this.stamps.length;
  }

  available(nowMono: number): number | null {
    if (this.limit === null) return null;
    this.prune(nowMono);
    return Math.max(0, this.limit - this.stamps.length);
  }

  canAcquire(nowMono: number): boolean {
    if (this.limit === null) return true;
    this.prune(nowMono);
    return this.stamps.length < this.limit;
  }

  noteRateLimited(): void {
    this.throttledCount++;
  }

  rateLimited(): number {
    return this.throttledCount;
  }

  tryAcquire(nowMono: number): (() => void) | null {
    if (!this.canAcquire(nowMono)) {
      this.throttledCount++;
      return null;
    }
    const stamp = nowMono;
    this.stamps.push(stamp);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const idx = this.stamps.lastIndexOf(stamp);
      if (idx >= 0) this.stamps.splice(idx, 1);
    };
  }
}

export function createShardedLighterTrader(options: LighterTraderOptions): LighterShardedTrader {
  return createLighterTrader({
    ...options,
    txPerMinutePerShard: options.txPerMinutePerShard === undefined ? LIGHTER_STANDARD_TX_PER_MIN : options.txPerMinutePerShard,
  });
}

export function createLighterTrader({
  venue,
  key,
  fetchImpl,
  now,
  monoNow,
  signer,
  signerForAccount,
  privateStream = null,
  privateStreamForAccount,
  wsWaitMs = LIGHTER_WS_WAIT_MS,
  wsSendTx = false,
  txPerMinutePerShard,
  postOnlyExpiryMs = LIGHTER_POST_ONLY_EXPIRY_MS,
  onBindOrderAccount,
  resolveOrderAccount,
  pause = ms => new Promise<void>(resolve => { setTimeout(resolve, ms); }),
}: LighterTraderOptions): LighterShardedTrader {
  if (!signer && !signerForAccount) throw new Error('Lighter 下单连接器需要提供 signer 或 signerForAccount');
  // 单一 signer 只按凭据主账户编号签名：未注入按分片签名的 signerForAccount 时只启用主分片，绝不让主账户签名器替其他子账户签单（防串号）。
  const accountIndices = signerForAccount ? lighterKeyAccountIndices(key) : [key.accountIndex];
  if (accountIndices.length === 0) throw new Error('Lighter 凭据缺少有效子账户');
  const effectiveLimit = txPerMinutePerShard !== undefined
    ? txPerMinutePerShard
    : accountIndices.length > 1
      ? LIGHTER_STANDARD_TX_PER_MIN
      : null;
  const rest = LIGHTER_ENDPOINTS[venue].rest;
  const mono = () => (monoNow ? monoNow() : (now !== Date.now ? now() : performance.now()));
  const boundAccounts = new Map<number, number>();
  const signedPostOnlyExpiryMs = Math.max(60_000, Math.floor(postOnlyExpiryMs));

  interface ShardRuntime {
    readonly slot: number;
    readonly accountIndex: number;
    readonly bucket: LighterRateBucket;
    readonly stream: LighterPrivateStream | null;
    readonly oidByClientId: Map<number, number>;
    nonce: number | null;
    inFlight: number;
    dispatched: number;
    auth: { token: string; monoAt: number } | null;
    serial<T>(job: () => Promise<T>): Promise<T>;
    getSigner(): Promise<LighterOrderSigner>;
    nextNonce(signal: AbortSignal): Promise<number>;
    token(): Promise<string>;
    rememberOid(clientId: number, oid: number | null): void;
  }

  const shards: ShardRuntime[] = accountIndices.map((accountIndex, slot) => {
    let queue: Promise<unknown> = Promise.resolve();
    const oidByClientId = new Map<number, number>();
    const stream = privateStreamForAccount
      ? privateStreamForAccount(accountIndex)
      : (slot === 0 ? privateStream : null);
    const shard: ShardRuntime = {
      slot,
      accountIndex,
      bucket: new LighterRateBucket(effectiveLimit),
      stream,
      oidByClientId,
      nonce: null,
      inFlight: 0,
      dispatched: 0,
      auth: null,
      serial<T>(job: () => Promise<T>): Promise<T> {
        shard.inFlight++;
        const run = async () => {
          try { return await job(); }
          finally { shard.inFlight = Math.max(0, shard.inFlight - 1); }
        };
        const next = queue.then(run, run);
        queue = next.catch(() => undefined);
        return next;
      },
      getSigner(): Promise<LighterOrderSigner> {
        if (signerForAccount) return signerForAccount(accountIndex);
        return signer!();
      },
      async nextNonce(signal: AbortSignal): Promise<number> {
        if (shard.nonce !== null) return shard.nonce;
        const { status, body } = await call(fetchImpl, `${rest}/nextNonce?account_index=${accountIndex}&api_key_index=${key.apiKeyIndex}`, { headers: { accept: 'application/json' }, signal });
        const value = status === 200 && isRecord(body) && body.code === 200 ? body.nonce : null;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('读不到下一个 nonce');
        return shard.nonce = value;
      },
      async token(): Promise<string> {
        const m = mono();
        if (shard.auth) {
          const elapsed = m - shard.auth.monoAt;
          if (elapsed >= 0 && elapsed < AUTH_RENEW_MS) return shard.auth.token;
        }
        const value = (await shard.getSigner()).createAuthToken(Math.floor(now() / 1000) + AUTH_TTL_SEC);
        shard.auth = { token: value, monoAt: mono() };
        return value;
      },
      rememberOid(clientId: number, oid: number | null): void {
        if (oid === null || !Number.isSafeInteger(oid) || oid < 0) return;
        if (oidByClientId.has(clientId)) oidByClientId.delete(clientId);
        oidByClientId.set(clientId, oid);
        while (oidByClientId.size > MAX_CACHED_OIDS) {
          const oldest = oidByClientId.keys().next().value;
          if (oldest === undefined) break;
          oidByClientId.delete(oldest);
        }
      },
    };
    return shard;
  });

  const shardByAccount = new Map<number, ShardRuntime>(shards.map(s => [s.accountIndex, s]));
  let rrCursor = 0;

  function recordBinding(clientId: number, accountIndex: number, invokeCallback: boolean): void {
    const existing = boundAccounts.get(clientId) ?? resolveOrderAccount?.(clientId) ?? null;
    if (existing !== null && existing !== accountIndex) {
      throw new Error('同一自编号已绑定另一 Lighter 子账户分片，禁止串号发单');
    }
    if (invokeCallback) onBindOrderAccount?.(clientId, accountIndex);
    if (boundAccounts.has(clientId)) boundAccounts.delete(clientId);
    boundAccounts.set(clientId, accountIndex);
    while (boundAccounts.size > MAX_BOUND_ORDERS) {
      const oldest = boundAccounts.keys().next().value;
      if (oldest === undefined) break;
      boundAccounts.delete(oldest);
    }
  }

  function boundAccountOf(clientId: number): number | null {
    const mem = boundAccounts.get(clientId);
    if (mem !== undefined) return mem;
    const ext = resolveOrderAccount?.(clientId);
    if (ext !== null && ext !== undefined) return ext;
    return shards.length === 1 ? shards[0]!.accountIndex : null;
  }

  function resolveBoundShard(clientId: number, explicitAccountIndex?: number):
    | { kind: 'ok'; shard: ShardRuntime }
    | { kind: 'conflict'; reason: string }
    | { kind: 'unbound'; reason: string } {
    const bound = boundAccounts.get(clientId) ?? resolveOrderAccount?.(clientId) ?? null;
    if (explicitAccountIndex !== undefined) {
      if (bound !== null && bound !== explicitAccountIndex) {
        return { kind: 'conflict', reason: '请求的 Lighter 子账户分片与原委托绑定分片冲突' };
      }
      const shard = shardByAccount.get(explicitAccountIndex);
      if (!shard) return { kind: 'conflict', reason: '请求的 Lighter 子账户分片不在当前配置中' };
      return { kind: 'ok', shard };
    }
    if (bound !== null) {
      const shard = shardByAccount.get(bound);
      if (!shard) return { kind: 'conflict', reason: '原委托绑定的 Lighter 子账户分片已不在当前配置中' };
      return { kind: 'ok', shard };
    }
    if (shards.length === 1) return { kind: 'ok', shard: shards[0]! };
    return { kind: 'unbound', reason: '多分片模式下未找到原委托绑定的 Lighter 子账户分片' };
  }

  function acquireShardForPlace(order: VenueOrder):
    | { kind: 'acquired'; shard: ShardRuntime; releaseToken: () => void; newlyBound: boolean }
    | { kind: 'error'; error: Error; rateLimited?: boolean } {
    if (!Number.isSafeInteger(order.clientId) || order.clientId <= 0) {
      return { kind: 'error', error: new Error('委托自编号无效') };
    }
    const existingBound = boundAccounts.get(order.clientId) ?? resolveOrderAccount?.(order.clientId) ?? null;
    const nowMono = mono();
    // L084：reduceOnly 紧急减仓/平仓单豁免本地开仓分片令牌桶拦截，桶有余量时正常记账，桶满时放行不拒发。
    const acquireBucketOrReduceExempt = (shard: ShardRuntime): (() => void) | null =>
      shard.bucket.tryAcquire(nowMono) ?? (order.reduceOnly ? () => {} : null);
    if (order.accountIndex !== undefined) {
      if (existingBound !== null && existingBound !== order.accountIndex) {
        return { kind: 'error', error: new Error('委托指定的子账户与已绑定的原子账户冲突') };
      }
      const shard = shardByAccount.get(order.accountIndex);
      if (!shard) return { kind: 'error', error: new Error('指定的 Lighter 子账户不在已配置分片内') };
      const release = acquireBucketOrReduceExempt(shard);
      if (!release) return { kind: 'error', error: new Error('指定 Lighter 子账户分片本分钟发单限额已满'), rateLimited: true };
      try {
        recordBinding(order.clientId, shard.accountIndex, existingBound === null);
      } catch (error) {
        release();
        return { kind: 'error', error: error instanceof Error ? error : new Error(String(error)) };
      }
      return { kind: 'acquired', shard, releaseToken: release, newlyBound: existingBound === null };
    }
    if (existingBound !== null) {
      const shard = shardByAccount.get(existingBound);
      if (!shard) return { kind: 'error', error: new Error('委托已绑定的 Lighter 子账户不在已配置分片内') };
      const release = acquireBucketOrReduceExempt(shard);
      if (!release) return { kind: 'error', error: new Error('绑定 Lighter 子账户分片本分钟发单限额已满'), rateLimited: true };
      return { kind: 'acquired', shard, releaseToken: release, newlyBound: false };
    }
    let chosen: ShardRuntime | null = null;
    // 第一轮优先挑令牌充足且当前 serial 队列空闲的分片，彻底消除跨分片 Nonce 串行排队阻塞。
    for (let offset = 0; offset < shards.length; offset++) {
      const candidate = shards[(rrCursor + offset) % shards.length]!;
      if (candidate.inFlight === 0 && candidate.bucket.canAcquire(nowMono)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      let minInFlight = Infinity;
      for (let offset = 0; offset < shards.length; offset++) {
        const candidate = shards[(rrCursor + offset) % shards.length]!;
        if (candidate.bucket.canAcquire(nowMono) && candidate.inFlight < minInFlight) {
          chosen = candidate;
          minInFlight = candidate.inFlight;
        }
      }
    }
    if (!chosen && order.reduceOnly) {
      let minInFlight = Infinity;
      for (let offset = 0; offset < shards.length; offset++) {
        const candidate = shards[(rrCursor + offset) % shards.length]!;
        if (candidate.inFlight < minInFlight) {
          chosen = candidate;
          minInFlight = candidate.inFlight;
        }
      }
    }
    if (!chosen) {
      for (const s of shards) s.bucket.noteRateLimited();
      return { kind: 'error', error: new Error('所有 Lighter 子账户分片本分钟发单配额已满'), rateLimited: true };
    }
    const release = acquireBucketOrReduceExempt(chosen);
    if (!release) return { kind: 'error', error: new Error('所有 Lighter 子账户分片本分钟发单配额已满'), rateLimited: true };
    try {
      recordBinding(order.clientId, chosen.accountIndex, true);
    } catch (error) {
      release();
      return { kind: 'error', error: error instanceof Error ? error : new Error(String(error)) };
    }
    // 只有绑定落盘成功才推进轮转游标，落盘失败的尝试不占用轮转位次。
    rrCursor = (chosen.slot + 1) % shards.length;
    return { kind: 'acquired', shard: chosen, releaseToken: release, newlyBound: true };
  }

  type RawShardLookup =
    | { kind: 'absent'; reason: string }
    | { kind: 'conflict'; reason: string; observedFilledQty?: number }
    | {
        kind: 'found';
        status: string;
        working: boolean;
        terminalCanceled: boolean;
        filledQty: number;
        origQty: number | null;
        avgPrice: number | null;
        oid: number | null;
        placeChainAt: number | null;
        statusChainAt: number | null;
      };

  async function lookupRawOnShard(shard: ShardRuntime, order: Pick<VenueOrder, 'market' | 'side' | 'qty' | 'clientId' | 'verifyIdentity'>, signal: AbortSignal): Promise<RawShardLookup> {
    const { status, body } = await call(
      fetchImpl,
      `${rest}/accountOrders?account_index=${shard.accountIndex}&client_order_indexes=${order.clientId}`,
      { headers: { accept: 'application/json', authorization: await shard.token() }, signal },
    );
    if (status === 401 || status === 403) { shard.auth = null; throw new Error(`查单鉴权失败（HTTP ${status}）`); }
    if (status !== 200 || !isRecord(body) || body.code !== 200 || !Array.isArray(body.orders)) throw new Error(`查单应答读不懂（HTTP ${status}）`);
    // 即使整页不可用于结算，也先收集有效的本单反证。不能抛成普通网络错误，再被空页覆盖。
    let pageProblem = body.next_cursor != null && body.next_cursor !== '' ? '按原号查单的订单列表尚未完整返回' : null;
    const matches: Record<string, unknown>[] = [];
    for (const item of body.orders as unknown[]) {
      if (!isRecord(item)) { pageProblem = '查单应答包含格式无效的订单记录'; continue; }
      const cid = numberOf(item.client_order_index);
      if (cid === null || !Number.isSafeInteger(cid)) { pageProblem = '查单应答包含缺少自编号的订单记录'; continue; }
      if (cid === order.clientId) matches.push(item);
      else if (order.verifyIdentity) pageProblem = '按原号查单返回与原委托自编号不符的订单';
    }
    if (matches.length === 0 && pageProblem) return { kind: 'conflict', reason: pageProblem };
    if (matches.length === 0) return { kind: 'absent', reason: '交易所查无此单' };
    if (matches.length > 1) return { kind: 'conflict', reason: '查单应答存在多笔同自编号订单' };
    const found = matches[0]!;
    const ownerAcc = found.owner_account_index === undefined ? shard.accountIndex : numberOf(found.owner_account_index);
    if (ownerAcc !== shard.accountIndex) {
      return { kind: 'conflict', reason: '查单应答所属子账户与绑定分片不符' };
    }
    if (order.verifyIdentity && (numberOf(found.market_index) !== order.market.id
      || found.is_ask !== (order.side === 'sell') || numberOf(found.initial_base_amount) !== order.qty)) {
      return { kind: 'conflict', reason: '查单应答与原账户、市场或委托不符' };
    }
    const statusText = typeof found.status === 'string' ? found.status : '';
    const terminalDone = lighterFinal(statusText) || statusText === 'rejected';
    const terminalCanceled = statusText.startsWith('canceled');
    const working = !terminalDone;
    const filled = numberOf(found.filled_base_amount);
    const quote = numberOf(found.filled_quote_amount);
    const origQty = numberOf(found.initial_base_amount);
    if (!working && (filled === null || filled < 0)) return { kind: 'conflict', reason: '查单应答缺少成交数量' };
    const filledQty = filled !== null && filled >= 0 ? filled : 0;
    if (lighterQuantityConflict(statusText, filledQty, quote, origQty)) {
      return { kind: 'conflict', reason: '查单应答状态、委托量与累计成交矛盾' };
    }
    if (pageProblem) return { kind: 'conflict', reason: pageProblem, ...(filledQty > 0 ? { observedFilledQty: filledQty } : {}) };
    const avgPrice = filledQty > 0 && quote !== null && quote > 0 ? quote / filledQty : null;
    const rawOid = numberOf(found.order_index ?? found.order_id);
    const oid = rawOid !== null && Number.isSafeInteger(rawOid) && rawOid >= 0 ? rawOid : null;
    shard.rememberOid(order.clientId, oid);
    const rawPlaceAt = numberOf(found.created_at ?? found.timestamp);
    const rawStatusAt = numberOf(found.updated_at ?? found.timestamp);
    return {
      kind: 'found',
      status: statusText,
      working,
      terminalCanceled,
      filledQty,
      origQty,
      avgPrice,
      oid,
      placeChainAt: rawPlaceAt !== null && rawPlaceAt > 0 ? rawPlaceAt : null,
      statusChainAt: rawStatusAt !== null && rawStatusAt > 0 ? rawStatusAt : null,
    };
  }

  /** 按自编号在绑定分片查单：先核身份与查重，区分 done / absent（查无此单）/ unknown（非终态、身份冲突或重号）；没读成抛错。 */
  async function lookup(shard: ShardRuntime, order: VenueOrder, signal: AbortSignal): Promise<ResolveOutcome> {
    const res = await lookupRawOnShard(shard, order, signal);
    if (res.kind === 'absent') return absent(res.reason);
    if (res.kind === 'conflict') return unknown(res.reason, { conflict: true, ...(res.observedFilledQty ? { observedFilledQty: res.observedFilledQty } : {}) });
    if (res.working) {
      const working = res.status === 'open' || res.status === 'pending' || res.status === 'in-progress';
      return unknown(working ? '这笔单还挂着' : '交易所尚未确认订单终态',
        { active: true, ...(res.filledQty > 0 ? { observedFilledQty: res.filledQty } : {}) });
    }
    return done(res.filledQty, res.avgPrice, res.status === 'filled' ? '已成交' : `交易所撤销：${scrub(res.status)}`);
  }

  /** 查几次：有最终结果或重号/身份冲突立即返回；曾观测到 active 反证时不被后续 absent 或临时错覆盖（L039/L093/L212）。 */
  async function poll(shard: ShardRuntime, order: VenueOrder, signalFor: () => AbortSignal, tries: number, initialPauseMs = 0): Promise<ResolveOutcome> {
    let last: ResolveOutcome = unknown('还没有查');
    let sawActive: UnconfirmedOrder | null = null;
    let observed = 0;
    for (let attempt = 0; attempt < tries; attempt++) {
      const waitMs = attempt === 0 ? initialPauseMs : LIGHTER_POLL_MS;
      const sig = signalFor();
      if (sig.aborted) break;
      if (waitMs > 0) {
        await pause(waitMs);
        if (sig.aborted) break;
      }
      let outcome: ResolveOutcome;
      try { outcome = await lookup(shard, order, sig); }
      catch (error) { last = unknown(`查单失败：${reasonOf(error)}`); continue; }
      if (outcome.kind === 'done') {
        if (outcome.filledQty < observed) return unknown('原单累计成交低于已见数量，继续核实', { conflict: true, observedFilledQty: observed });
        return { ...outcome, confirmAt: now(), confirmSource: 'rest' };
      }
      if (outcome.kind === 'unknown' && (outcome.active || outcome.conflict)) {
        observed = Math.max(observed, outcome.observedFilledQty ?? 0);
        if (observed > 0) outcome = { ...outcome, observedFilledQty: observed };
        order.onUnconfirmed?.(outcome);
        if (outcome.conflict) return outcome;
        sawActive = outcome;
      }
      last = outcome;
    }
    return sawActive ?? last;
  }

  function validateOrderUnits(order: VenueOrder): { ok: true; baseAmount: number; price: number } | { ok: false; error: Error } {
    const sizeDecimals = order.market.sizeDecimals, priceDecimals = order.market.priceDecimals;
    if (
      sizeDecimals === null || sizeDecimals === undefined || !Number.isInteger(sizeDecimals) || sizeDecimals < 0 || sizeDecimals > 12
      || priceDecimals === null || priceDecimals === undefined || !Number.isInteger(priceDecimals) || priceDecimals < 0 || priceDecimals > 12
    ) {
      return { ok: false, error: new Error('市场缺少有效数量或价格精度') };
    }
    const rawBaseAmount = order.qty * 10 ** sizeDecimals;
    const rawPrice = order.limit * 10 ** priceDecimals;
    const baseAmount = Math.round(rawBaseAmount);
    const price = Math.round(rawPrice);
    if (
      !Number.isSafeInteger(baseAmount) || baseAmount <= 0 || Math.abs(baseAmount - rawBaseAmount) > 1e-4
      || !Number.isSafeInteger(price) || price <= 0 || Math.abs(price - rawPrice) > 1e-4
    ) {
      return { ok: false, error: new Error('委托数量或限价偏离市场步长精度') };
    }
    return { ok: true, baseAmount, price };
  }

  async function submitSignedTxOnShard(
    shard: ShardRuntime,
    t0: number,
    signWithNonce: (s: LighterOrderSigner, usedNonce: number) => LighterSignedTx,
    signalFor: () => AbortSignal,
    beforeSend: (() => void) | undefined,
    prepareWaiter?: (stream: LighterPrivateStream) => { cancel(): void },
    onDispatched?: () => void,
  ): Promise<
    | { kind: 'notSent'; error: unknown; prepMs: number; totalMs: number }
    | { kind: 'rejected'; code: number; message: string; sendAt: number; ackAt: number; prepMs: number; httpMs: number; totalMs: number; submitTransport: OrderSubmitTransport; includeTransport: boolean }
    | { kind: 'unknown'; reason: string; sendAt: number; prepMs: number; totalMs: number; submitTransport: OrderSubmitTransport; includeTransport: boolean }
    | { kind: 'accepted'; waiter: { cancel(): void } | null; sendAt: number; ackAt: number; prepMs: number; httpMs: number; totalMs: number; submitTransport: OrderSubmitTransport; includeTransport: boolean; wsStartedSubscribed: boolean }
  > {
    return shard.serial(async () => {
      const includeTransport = Boolean(monoNow || wsSendTx);
      const stream = shard.stream;
      let used: number;
      let signedTxType: number, signedTxInfo: string;
      try {
        used = await shard.nextNonce(signalFor());
        const signed = signWithNonce(await shard.getSigner(), used);
        signedTxType = signed.txType;
        signedTxInfo = signed.txInfo;
      } catch (error) {
        shard.nonce = null;
        const totalMs = monoNow ? elapsedMs(t0, monoNow()) : 0;
        return { kind: 'notSent', error, prepMs: totalMs, totalMs };
      }
      const waiter = stream && prepareWaiter ? prepareWaiter(stream) : null;
      let tSendStart: number | null = null;
      let sendWallAt: number | null = null;
      let sendStart = t0;
      let prepMs = 0;
      let accepted = false, submitTransport: OrderSubmitTransport = 'http', ackHttpEnd = t0;
      if (wsSendTx && stream && stream.canSendTx()) {
        let signal: AbortSignal;
        try { signal = signalFor(); } catch (error) {
          waiter?.cancel();
          shard.nonce = null;
          const totalMs = monoNow ? elapsedMs(t0, monoNow()) : 0;
          return { kind: 'notSent', error, prepMs: totalMs, totalMs };
        }
        const tPreWs = monoNow ? monoNow() : 0;
        const wsRes = await stream.sendTx(signedTxType, signedTxInfo, signal, () => {
          signal.throwIfAborted();
          beforeSend?.();
          signal.throwIfAborted();
          if (monoNow) tSendStart = monoNow();
          sendWallAt = now();
        }, onDispatched);
        if (wsRes.kind === 'notSent') {
          waiter?.cancel();
          shard.nonce = null;
          const totalMs = monoNow ? elapsedMs(t0, monoNow()) : 0;
          return { kind: 'notSent', error: wsRes.reason, prepMs: totalMs, totalMs };
        }
        if (wsRes.kind !== 'unavailable') {
          submitTransport = 'ws';
          ackHttpEnd = monoNow ? monoNow() : 0;
          const ackAt = now();
          const sendAt = sendWallAt ?? ackAt;
          sendStart = tSendStart ?? tPreWs;
          prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
          const httpMs = monoNow ? elapsedMs(sendStart, ackHttpEnd) : 0;
          const totalMs = monoNow ? elapsedMs(t0, ackHttpEnd) : 0;
          if (wsRes.kind === 'accepted') {
            accepted = true;
            shard.dispatched++;
            shard.nonce = shard.nonce === used ? used + 1 : null;
            return { kind: 'accepted', waiter, sendAt, ackAt, prepMs, httpMs, totalMs, submitTransport, includeTransport, wsStartedSubscribed: stream.isSubscribed() };
          }
          waiter?.cancel();
          shard.nonce = null;
          if (wsRes.kind === 'rejected') {
            return { kind: 'rejected', code: wsRes.code, message: wsRes.message, sendAt, ackAt, prepMs, httpMs, totalMs, submitTransport, includeTransport };
          }
          return { kind: 'unknown', reason: wsRes.reason, sendAt, prepMs, totalMs, submitTransport, includeTransport };
        }
      }
      if (!accepted) {
        tSendStart = null;
        sendWallAt = null;
        let request: RequestInit;
        try {
          const body = new URLSearchParams({ tx_type: String(signedTxType), tx_info: signedTxInfo }).toString();
          const signal = signalFor();
          request = { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body, signal };
          signal.throwIfAborted();
          beforeSend?.();
          signal.throwIfAborted();
          if (monoNow) tSendStart = monoNow();
          sendWallAt = now();
        } catch (error) {
          waiter?.cancel();
          shard.nonce = null;
          const totalMs = monoNow ? elapsedMs(t0, monoNow()) : 0;
          return { kind: 'notSent', error, prepMs: totalMs, totalMs };
        }
        sendStart = tSendStart ?? (monoNow ? monoNow() : 0);
        const sendAt = sendWallAt ?? now();
        prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
        let answer: { status: number; body: unknown };
        try {
          const response = call(fetchImpl, `${rest}/sendTx`, request, onDispatched);
          if (wsSendTx) stream?.noteWsSendFallback();
          answer = await response;
        } catch (error) {
          waiter?.cancel();
          shard.nonce = null;
          const totalMs = monoNow ? elapsedMs(t0, monoNow()) : 0;
          return { kind: 'unknown', reason: `请求没有应答：${reasonOf(error)}`, sendAt, prepMs, totalMs, submitTransport: 'http', includeTransport };
        }
        ackHttpEnd = monoNow ? monoNow() : 0;
        const ackAt = now();
        const httpMs = monoNow ? elapsedMs(sendStart, ackHttpEnd) : 0;
        const totalMs = monoNow ? elapsedMs(t0, ackHttpEnd) : 0;
        const body = answer.body;
        if (answer.status === 200 && isRecord(body) && body.code === 200) {
          shard.dispatched++;
          shard.nonce = shard.nonce === used ? used + 1 : null;
          return { kind: 'accepted', waiter, sendAt, ackAt, prepMs, httpMs, totalMs, submitTransport: 'http', includeTransport, wsStartedSubscribed: stream?.isSubscribed() === true };
        }
        waiter?.cancel();
        shard.nonce = null;
        // 仅白名单明确客户端拒单码且非 408/499 且未回传 tx_hash 时判定未执行，其余一律 unknown（L039/L212）。
        const hasTxHash = isRecord(body) && typeof body.tx_hash === 'string' && body.tx_hash.trim() !== '';
        if (
          answer.status >= 200 && answer.status < 500
          && answer.status !== 408 && answer.status !== 499
          && isRecord(body) && typeof body.code === 'number' && isLighterClientRejectCode(body.code)
          && !hasTxHash
        ) {
          return {
            kind: 'rejected',
            code: body.code,
            message: typeof body.message === 'string' ? body.message : '',
            sendAt, ackAt, prepMs, httpMs, totalMs, submitTransport: 'http', includeTransport,
          };
        }
        return { kind: 'unknown', reason: `应答读不懂（HTTP ${answer.status}）`, sendAt, prepMs, totalMs, submitTransport: 'http', includeTransport };
      }
      waiter?.cancel();
      const totalMs = monoNow ? elapsedMs(t0, monoNow()) : 0;
      return { kind: 'unknown', reason: '未知发送分支', sendAt: now(), prepMs, totalMs, submitTransport, includeTransport };
    });
  }

  async function placePostOnly(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome> {
    const t0 = monoNow ? monoNow() : 0;
    const unitsCheck = validateOrderUnits(order);
    if (!unitsCheck.ok) {
      const totalMs = monoNow ? elapsedMs(t0, monoNow()) : undefined;
      return {
        kind: 'rejected',
        note: `没有发出：${reasonOf(unitsCheck.error)}`,
        notSent: true,
        ...(totalMs !== undefined ? { prepMs: totalMs, totalMs } : {}),
      };
    }
    const acquired = acquireShardForPlace(order);
    if (acquired.kind === 'error') {
      const totalMs = monoNow ? elapsedMs(t0, monoNow()) : undefined;
      return {
        kind: 'rejected',
        note: `没有发出：${reasonOf(acquired.error)}`,
        notSent: true,
        ...(acquired.rateLimited ? { rateLimited: true } : {}),
        ...(totalMs !== undefined ? { prepMs: totalMs, totalMs } : {}),
      };
    }
    const { shard, releaseToken, newlyBound } = acquired;
    let liveWaiter: ReturnType<LighterPrivateStream['prepareLiveWait']> | null = null;
    const submitted = await submitSignedTxOnShard(
      shard,
      t0,
      (s, used) => s.signCreateOrder({
        marketIndex: order.market.id,
        clientOrderIndex: order.clientId,
        baseAmount: unitsCheck.baseAmount,
        price: unitsCheck.price,
        isAsk: order.side === 'sell',
        orderType: 0,
        timeInForce: 2,
        reduceOnly: order.reduceOnly,
        triggerPrice: 0,
        orderExpiry: now() + signedPostOnlyExpiryMs,
        nonce: used,
      }),
      signalFor,
      order.beforeSend,
      s => (liveWaiter = s.prepareLiveWait(order.clientId)),
      order.onDispatched,
    );
    if (submitted.kind === 'notSent') {
      releaseToken();
      if (newlyBound) boundAccounts.delete(order.clientId);
      return {
        kind: 'rejected',
        note: `没有发出：${reasonOf(submitted.error)}`,
        notSent: true,
        ...(monoNow ? { prepMs: submitted.prepMs, totalMs: submitted.totalMs } : {}),
      };
    }
    if (submitted.kind === 'rejected') {
      const rateLimited = submitted.code === 429 || submitted.code === 23000;
      return {
        kind: 'rejected',
        note: `交易所拒绝（${submitted.code}）：${scrub(submitted.message)}`,
        ...(rateLimited ? { rateLimited: true } : {}),
        sendAt: submitted.sendAt,
        ackAt: submitted.ackAt,
        ...(monoNow ? { prepMs: submitted.prepMs, httpMs: submitted.httpMs, totalMs: submitted.totalMs } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
    }
    if (submitted.kind === 'unknown') {
      return {
        kind: 'unknown',
        reason: submitted.reason,
        sendAt: submitted.sendAt,
        ...(monoNow ? { prepMs: submitted.prepMs, totalMs: submitted.totalMs } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
    }

    const activeWaiter = liveWaiter as ReturnType<LighterPrivateStream['prepareLiveWait']> | null;
    try {
      const commonMeta = {
        sendAt: submitted.sendAt,
        ackAt: submitted.ackAt,
        ...(monoNow ? { prepMs: submitted.prepMs, httpMs: submitted.httpMs } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
      const wsLive = activeWaiter ? await activeWaiter.wait(wsWaitMs, signalFor) : null;
      const wsIdentityOk = wsLive !== null && (!order.verifyIdentity || (
        wsLive.marketId === order.market.id
        && wsLive.ownerAccountIndex === shard.accountIndex
        && wsLive.isAsk === (order.side === 'sell')
        && wsLive.origQty === order.qty
      ));
      if (wsLive && wsIdentityOk) {
        shard.rememberOid(order.clientId, wsLive.orderIndex);
        const totalMeta = monoNow ? { totalMs: elapsedMs(t0, monoNow()) } : {};
        if (wsLive.working) {
          return { kind: 'resting', oid: wsLive.orderIndex, note: '已挂入簿', ...commonMeta, ...totalMeta,
            ...(wsLive.filledQty > 0 ? { observedFilledQty: wsLive.filledQty } : {}) };
        }
        if (wsLive.filledQty > 0) {
          return {
            kind: 'filled',
            filledQty: wsLive.filledQty,
            avgPrice: wsLive.avgPrice,
            oid: wsLive.orderIndex,
            note: wsLive.status === 'filled' ? '已成交' : `部分成交后撤销：${scrub(wsLive.status)}`,
            ...commonMeta,
            ...totalMeta,
          };
        }
        const aloRejected = /post[-_ ]?only/i.test(wsLive.status);
        return {
          kind: 'rejected',
          aloRejected,
          note: aloRejected ? '未挂入簿：Post-Only 触价被撤' : `未挂入簿：${scrub(wsLive.status)}`,
          ...commonMeta,
          ...totalMeta,
        };
      }

      shard.stream?.noteRestFallback();
      const wsCompletedWait = submitted.wsStartedSubscribed && shard.stream?.isSubscribed() === true;
      const initialPauseMs = wsCompletedWait || now() - submitted.ackAt >= LIGHTER_FIRST_POLL_MS ? 0 : LIGHTER_FIRST_POLL_MS;
      let lastReason = '尚未查询到订单状态';
      for (let attempt = 0; attempt < LIGHTER_POLL_TRIES; attempt++) {
        const sig = signalFor();
        if (sig.aborted) { lastReason = '查询已中止'; break; }
        const waitMs = attempt === 0 ? initialPauseMs : LIGHTER_POLL_MS;
        if (waitMs > 0) {
          await pause(waitMs);
          if (sig.aborted) { lastReason = '查询已中止'; break; }
        }
        try {
          const inspected = await lookupRawOnShard(shard, order, sig);
          if (inspected.kind === 'conflict') {
            return {
              kind: 'unknown',
              reason: inspected.reason,
              conflict: true,
              ...(inspected.observedFilledQty ? { observedFilledQty: inspected.observedFilledQty } : {}),
              sendAt: submitted.sendAt,
              ...(monoNow ? { prepMs: submitted.prepMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
              ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
            };
          }
          if (inspected.kind === 'found') {
            const totalMeta = monoNow ? { totalMs: elapsedMs(t0, monoNow()) } : {};
            if (inspected.working) {
              return { kind: 'resting', oid: inspected.oid, note: '已挂入簿', ...commonMeta, ...totalMeta,
                ...(inspected.filledQty > 0 ? { observedFilledQty: inspected.filledQty } : {}) };
            }
            if (inspected.filledQty > 0) {
              return {
                kind: 'filled',
                filledQty: inspected.filledQty,
                avgPrice: inspected.avgPrice,
                oid: inspected.oid,
                note: inspected.status === 'filled' ? '已成交' : `部分成交后撤销：${scrub(inspected.status)}`,
                ...commonMeta,
                ...totalMeta,
              };
            }
            const aloRejected = /post[-_ ]?only/i.test(inspected.status);
            return {
              kind: 'rejected',
              aloRejected,
              note: aloRejected ? '未挂入簿：Post-Only 触价被撤' : `未挂入簿：${scrub(inspected.status)}`,
              ...commonMeta,
              ...totalMeta,
            };
          }
          lastReason = inspected.reason;
        } catch (error) {
          lastReason = `查单失败：${reasonOf(error)}`;
        }
      }
      return {
        kind: 'unknown',
        reason: `挂单交易已被接受，尚未确认状态（${lastReason}）`,
        sendAt: submitted.sendAt,
        ...(monoNow ? { prepMs: submitted.prepMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
    } finally {
      activeWaiter?.cancel();
    }
  }

  async function queryOrderStatus(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderStatusInspect> {
    const target = resolveBoundShard(order.clientId, order.accountIndex);
    if (target.kind !== 'ok') return { kind: 'unknown', reason: target.reason };
    const { shard } = target;
    try {
      const inspected = await lookupRawOnShard(shard, order, signalFor());
      if (inspected.kind === 'absent') return { kind: 'absent', reason: inspected.reason };
      if (inspected.kind === 'conflict') return { kind: 'unknown', reason: inspected.reason, conflict: true,
        ...(inspected.observedFilledQty ? { observedFilledQty: inspected.observedFilledQty } : {}) };
      if (inspected.origQty === null) return { kind: 'unknown', reason: '查单应答缺少原始委托数量' };
      return {
        kind: 'order',
        status: inspected.status,
        working: inspected.working,
        terminalCanceled: inspected.terminalCanceled,
        filledQty: inspected.filledQty,
        origQty: inspected.origQty,
        oid: inspected.oid,
        placeChainAt: inspected.placeChainAt,
        statusChainAt: inspected.statusChainAt,
        note: `查单结果：${scrub(inspected.status || '未知')}`,
      };
    } catch (error) {
      return { kind: 'unknown', reason: `查单失败：${reasonOf(error)}` };
    }
  }

  async function cancelByCloid(
    order: LighterCancelOrder,
    signalFor: () => AbortSignal,
  ): Promise<CancelOutcome> {
    const t0 = monoNow ? monoNow() : 0;
    const target = resolveBoundShard(order.clientId, order.accountIndex);
    if (target.kind !== 'ok') {
      // 多分片下找不到原绑定分片或分片冲突时严禁盲撤其他子账户，保持 unknown 交上层核对（L039/L212）。
      return { kind: 'unknown', reason: target.reason };
    }
    const { shard } = target;
    const verifyIdentity = !!order.verifyIdentity && order.side !== undefined && order.qty !== undefined;
    const original = { market: order.market, side: order.side ?? 'buy', qty: order.qty ?? 0, clientId: order.clientId, verifyIdentity };
    const observe = (qty: number | undefined, reason = '撤单核对期间已见本单成交', conflict = false) => {
      if (verifyIdentity && (conflict || (qty ?? 0) > 0)) {
        order.onUnconfirmed?.({ kind: 'unknown', reason, ...(conflict ? { conflict: true } : {}), observedFilledQty: qty });
      }
    };
    let orderIndex = shard.oidByClientId.get(order.clientId) ?? null;
    const liveCached = shard.stream?.getLiveOrder(order.clientId);
    if (liveCached && verifyIdentity) {
      if (liveCached.ownerAccountIndex !== shard.accountIndex || liveCached.marketId !== original.market.id
        || liveCached.isAsk !== (original.side === 'sell') || liveCached.origQty !== original.qty) {
        const reason = '撤单前缓存与原账户、市场或委托不符';
        observe(undefined, reason, true);
        return { kind: 'unknown', reason };
      }
      observe(liveCached.filledQty);
    }
    if (orderIndex === null && liveCached?.orderIndex !== null && liveCached?.orderIndex !== undefined) {
      orderIndex = liveCached.orderIndex;
      shard.rememberOid(order.clientId, orderIndex);
    }
    if (orderIndex === null) {
      let pre: RawShardLookup;
      try {
        pre = await lookupRawOnShard(shard, original, signalFor());
      } catch (error) {
        return { kind: 'unknown', reason: `撤单前核单失败：${reasonOf(error)}` };
      }
      if (pre.kind === 'conflict') {
        observe(pre.observedFilledQty, pre.reason, true);
        return { kind: 'unknown', reason: pre.reason };
      }
      if (pre.kind === 'absent') {
        // 撤单前查无此单不能直接认定已撤或未成交（可能仍在打包队列），必须保留 unknown 待核（L212）。
        return { kind: 'unknown', reason: '撤单前交易所查无此单，保留待核状态' };
      }
      observe(pre.filledQty);
      if (!pre.working) {
        if (pre.terminalCanceled && pre.filledQty === 0) {
          return { kind: 'canceled', note: `已处于撤销终态：${scrub(pre.status)}` };
        }
        return { kind: 'rejected', note: `委托已达终态（${scrub(pre.status)}，已成 ${pre.filledQty}），请按原号复核成交量` };
      }
      orderIndex = pre.oid;
    }
    if (orderIndex === null) {
      // 撤单前未能拿到交易所真实 order_index 时严禁拿 48-bit clientOrderIndex 冒充 order_index，保留 unknown 待核（L039/L212）。
      return { kind: 'unknown', reason: '撤单前未能取得交易所订单编号（order_index），保留待核状态' };
    }
    const cancelTargetIndex = orderIndex;
    let waiter: ReturnType<LighterPrivateStream['prepareWait']> | null = null;
    // 撤单属纯减险操作（L084）：不占开仓每分钟令牌桶配额，直接进入对应分片签名队列。
    const submitted = await submitSignedTxOnShard(
      shard,
      t0,
      (s, used) => {
        if (typeof s.signCancelOrder !== 'function') {
          throw new Error('当前签名器不支持 signCancelOrder');
        }
        return s.signCancelOrder({
          marketIndex: order.market.id,
          orderIndex: cancelTargetIndex,
          nonce: used,
        });
      },
      signalFor,
      order.beforeSend,
      s => (waiter = s.prepareWait(order.clientId)),
    );
    if (submitted.kind === 'notSent') {
      return {
        kind: 'rejected',
        note: `撤单没有发出：${reasonOf(submitted.error)}`,
        notSent: true,
        ...(monoNow ? { prepMs: submitted.prepMs, totalMs: submitted.totalMs } : {}),
      };
    }
    if (submitted.kind === 'rejected') {
      const rateLimited = submitted.code === 429 || submitted.code === 23000;
      return {
        kind: 'rejected',
        note: `撤单被拒绝（${submitted.code}）：${scrub(submitted.message)}`,
        ...(rateLimited ? { rateLimited: true } : {}),
        sendAt: submitted.sendAt,
        ackAt: submitted.ackAt,
        ...(monoNow ? { prepMs: submitted.prepMs, httpMs: submitted.httpMs, totalMs: submitted.totalMs } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
    }
    if (submitted.kind === 'unknown') {
      return {
        kind: 'unknown',
        reason: submitted.reason,
        sendAt: submitted.sendAt,
        ...(monoNow ? { prepMs: submitted.prepMs, totalMs: submitted.totalMs } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
    }

    const activeWaiter = waiter as ReturnType<LighterPrivateStream['prepareWait']> | null;
    try {
      const commonMeta = {
        sendAt: submitted.sendAt,
        ackAt: submitted.ackAt,
        ...(monoNow ? { prepMs: submitted.prepMs, httpMs: submitted.httpMs } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
      const wsEvent = activeWaiter ? await activeWaiter.wait(wsWaitMs, signalFor) : null;
      if (wsEvent && (wsEvent.ownerAccountIndex === null || wsEvent.ownerAccountIndex === shard.accountIndex)) {
        if (verifyIdentity && (wsEvent.ownerAccountIndex !== shard.accountIndex || wsEvent.marketId !== original.market.id
          || wsEvent.isAsk !== (original.side === 'sell') || wsEvent.initialBaseAmount !== original.qty)) {
          const reason = '撤单回报与原账户、市场或委托不符';
          observe(undefined, reason, true);
          return { kind: 'unknown', reason };
        }
        observe(wsEvent.outcome.filledQty);
        const totalMeta = monoNow ? { totalMs: elapsedMs(t0, monoNow()) } : {};
        if (wsEvent.outcome.note === '已成交') {
          return { kind: 'rejected', note: '撤单到达前委托已全部成交', ...commonMeta, ...totalMeta };
        }
        return { kind: 'canceled', note: wsEvent.outcome.filledQty > 0 ? `已撤余单（撤前已成 ${wsEvent.outcome.filledQty}）` : '已撤单', ...commonMeta, ...totalMeta };
      }

      shard.stream?.noteRestFallback();
      const wsCompletedWait = submitted.wsStartedSubscribed && shard.stream?.isSubscribed() === true;
      const initialPauseMs = wsCompletedWait || now() - submitted.ackAt >= LIGHTER_FIRST_POLL_MS ? 0 : LIGHTER_FIRST_POLL_MS;
      for (let attempt = 0; attempt < LIGHTER_POLL_TRIES; attempt++) {
        const sig = signalFor();
        if (sig.aborted) break;
        const waitMs = attempt === 0 ? initialPauseMs : LIGHTER_POLL_MS;
        if (waitMs > 0) {
          await pause(waitMs);
          if (sig.aborted) break;
        }
        let post: RawShardLookup;
        try { post = await lookupRawOnShard(shard, original, sig); }
        catch { continue; }
        if (post.kind === 'conflict') {
          observe(post.observedFilledQty, post.reason, true);
          return { kind: 'unknown', reason: post.reason, sendAt: submitted.sendAt };
        }
        // 查无不是已撤；在下轮请求之前先存同号反证，写入失败不能当成网络故障。
        if (post.kind === 'absent') continue;
        observe(post.filledQty);
        if (!post.working) {
          const totalMeta = monoNow ? { totalMs: elapsedMs(t0, monoNow()) } : {};
          if (post.terminalCanceled) {
            return { kind: 'canceled', note: post.filledQty > 0 ? `已撤余单（撤前已成 ${post.filledQty}）` : '已撤单', ...commonMeta, ...totalMeta };
          }
          return { kind: 'rejected', note: `撤单到达前委托已终结（${scrub(post.status)}）`, ...commonMeta, ...totalMeta };
        }
      }
      return {
        kind: 'unknown',
        reason: '撤单交易已提交，尚未确认终态（查无或仍在簿），保留待核',
        sendAt: submitted.sendAt,
        ...(monoNow ? { prepMs: submitted.prepMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
        ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
      };
    } finally {
      activeWaiter?.cancel();
    }
  }

  return {
    accountIndices,
    boundAccountOf,
    shardStats: () => {
      const m = mono();
      return shards.map(shard => ({
        shardSlot: shard.slot,
        accountIndex: shard.accountIndex,
        limitPerMin: shard.bucket.limitPerMin(),
        usedInWindow: shard.bucket.used(m),
        availableInWindow: shard.bucket.available(m),
        inFlight: shard.inFlight,
        dispatched: shard.dispatched,
        rateLimited: shard.bucket.rateLimited(),
      }));
    },
    warm: async signalFor => {
      await Promise.all(shards.map(shard => shard.serial(async () => {
        try { await shard.getSigner(); } catch { /* 预热不报错 */ }
        try { await shard.token(); } catch { /* 预热不报错 */ }
        try { await shard.nextNonce(signalFor()); } catch { /* 预热不报错 */ }
      })));
    },
    place: async (order, signalFor) => {
      const t0 = monoNow ? monoNow() : 0;
      const unitsCheck = validateOrderUnits(order);
      if (!unitsCheck.ok) return notSent(unitsCheck.error, t0, monoNow);
      const acquired = acquireShardForPlace(order);
      if (acquired.kind === 'error') return notSent(acquired.error, t0, monoNow);
      const { shard, releaseToken, newlyBound } = acquired;
      let waiter: ReturnType<LighterPrivateStream['prepareWait']> | null = null;
      // shard.serial() 仅串行化本分片 nextNonce -> 签名 -> sendTx -> 更新 nonce，分片间完全并行且确认等待移出队列消除队头阻塞（L084）。
      const submitted = await submitSignedTxOnShard(
        shard,
        t0,
        (s, used) => s.signCreateOrder({
          marketIndex: order.market.id,
          clientOrderIndex: order.clientId,
          baseAmount: unitsCheck.baseAmount,
          price: unitsCheck.price,
          isAsk: order.side === 'sell',
          orderType: 1,
          timeInForce: 0,
          reduceOnly: order.reduceOnly,
          triggerPrice: 0,
          orderExpiry: 0,
          nonce: used,
        }),
        signalFor,
        order.beforeSend,
        s => (waiter = s.prepareWait(order.clientId)),
        order.onDispatched,
      );
      if (submitted.kind === 'notSent') {
        releaseToken();
        if (newlyBound) boundAccounts.delete(order.clientId);
        return notSent(submitted.error, t0, monoNow);
      }
      if (submitted.kind === 'rejected') {
        return {
          ...done(0, null, `交易所拒绝（${submitted.code}）：${scrub(submitted.message)}`, {
            ackAt: submitted.ackAt,
            confirmAt: submitted.ackAt,
            confirmSource: 'sync',
            ...(monoNow ? { prepMs: submitted.prepMs, httpMs: submitted.httpMs, totalMs: submitted.totalMs } : {}),
            ...(submitted.includeTransport ? { submitTransport: submitted.submitTransport } : {}),
          }),
          rejected: true,
        };
      }
      if (submitted.kind === 'unknown') {
        return monoNow
          ? unknown(submitted.reason, { prepMs: submitted.prepMs, totalMs: submitted.totalMs, submitTransport: submitted.submitTransport })
          : unknown(submitted.reason, submitted.includeTransport ? { submitTransport: submitted.submitTransport } : undefined);
      }

      const activeWaiter = waiter as ReturnType<LighterPrivateStream['prepareWait']> | null;
      try {
        const { ackAt, prepMs, httpMs, submitTransport, includeTransport, wsStartedSubscribed } = submitted;
        const wsEvent = activeWaiter ? await activeWaiter.wait(wsWaitMs, signalFor) : null;
        const wsIdentityOk = !order.verifyIdentity || (
          wsEvent !== null
          && wsEvent.marketId === order.market.id
          && wsEvent.ownerAccountIndex === shard.accountIndex
          && wsEvent.isAsk === (order.side === 'sell')
          && wsEvent.initialBaseAmount === order.qty
        );
        if (wsEvent && wsIdentityOk) {
          return {
            ...wsEvent.outcome, ackAt, confirmAt: wsEvent.confirmAt, confirmSource: 'ws',
            ...(monoNow ? { prepMs, httpMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
            ...(includeTransport ? { submitTransport } : {}),
          };
        }
        shard.stream?.noteRestFallback();
        const wsCompletedWait = wsStartedSubscribed && shard.stream?.isSubscribed() === true;
        const initialPauseMs = wsCompletedWait || now() - ackAt >= LIGHTER_FIRST_POLL_MS ? 0 : LIGHTER_FIRST_POLL_MS;
        // 交易被接受不等于成交：保证金不足、滑点超限时订单会被撤销，要查成交量。
        const polled = await poll(shard, order, signalFor, LIGHTER_POLL_TRIES, initialPauseMs);
        if (polled.kind === 'done') {
          return {
            ...polled, ackAt, confirmAt: polled.confirmAt ?? now(), confirmSource: polled.confirmSource ?? 'rest',
            ...(monoNow ? { prepMs, httpMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
            ...(includeTransport ? { submitTransport } : {}),
          };
        }
        return unknown(`交易已被接受，还没查到成交结果（${polled.reason}）`, {
          ...(polled.kind === 'unknown' && polled.active ? { active: true } : {}),
          ...(polled.kind === 'unknown' && polled.conflict ? { conflict: true } : {}),
          ...(polled.kind === 'unknown' && polled.observedFilledQty ? { observedFilledQty: polled.observedFilledQty } : {}),
          ...(monoNow ? { prepMs, totalMs: elapsedMs(t0, monoNow()), submitTransport } : includeTransport ? { submitTransport } : {}),
        });
      } finally {
        activeWaiter?.cancel();
      }
    },
    placeAlo: placePostOnly,
    postOnlyExpiryMs: signedPostOnlyExpiryMs,
    placePostOnly,
    cancelByCloid,
    queryOrderStatus,
    async resolve(order, _sentAt, signalFor) {
      const target = resolveBoundShard(order.clientId, order.accountIndex);
      if (target.kind !== 'ok') {
        return unknown(target.reason, target.kind === 'conflict' ? { conflict: true } : undefined);
      }
      const { shard } = target;
      shard.nonce = null;
      const wsEvent = order.verifyIdentity ? null : shard.stream?.getRecent(order.clientId);
      if (wsEvent && (wsEvent.ownerAccountIndex === null || wsEvent.ownerAccountIndex === shard.accountIndex)) return wsEvent.outcome;
      return poll(shard, order, signalFor, 2, 0);
    },
  };
}
