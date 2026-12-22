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
import type { LighterKey, EntropyKey } from './livekeys.ts';
import type { LighterSigner } from './lighter-signer.ts';
import type { MarketSpec } from './model.ts';

export interface VenueOrder {
  market: MarketSpec; side: 'buy' | 'sell';
  /** 检查等待签名、nonce 或 WS 后，凭据仍属于本次实际发送。 */
  beforeSend?: () => void;
  /** 对旧意图作审计核对时，只接受包含原市场、自编号等字段的回报。 */
  verifyIdentity?: boolean;
  /** 数量与限价，已按该市场的精度取整。买单的限价是愿意付的最高价，卖单是最低价。 */ qty: number; limit: number;
  reduceOnly: boolean;
  /** 自编号：本进程内单调递增的正整数（小于 2^48），两个场所都用它查单。 */ clientId: number;
}
export interface BatchVenueOrder extends VenueOrder {
  /** 同交易所批量下单时显式指定该笔子单所属 Hyperliquid 子盘，缺省沿用 trader 默认盘。 */
  dex?: 'io' | 'xyz';
}
export type OrderConfirmSource = 'ws' | 'rest' | 'sync';
export type OrderSubmitTransport = 'ws' | 'http';
export type OrderOutcome =
  | {
      kind: 'done'; filledQty: number; /** 成交均价；交易所没给时为 null（上层按限价估）。 */ avgPrice: number | null; note: string;
      /** IOC 到达时没有可成交的对手价（正常的没对上，不是拒单）。只有交易所的同步应答明确这样说时才为 true；拒单、没有受理与查单得到的零成交都不带。 */ iocMiss?: boolean;
      /** 交易所同步明确拒绝或没有受理。查单确认的零成交、正常 IOC 未撮合和本地未发出都不带。 */ rejected?: true;
      /** 本地发单前即被拦截或准备失败，请求未离开本进程。 */ notSent?: true;
      ackAt?: number; confirmAt?: number; confirmSource?: OrderConfirmSource;
      prepMs?: number; httpMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    }
  | { kind: 'unknown'; reason: string; active?: true; conflict?: true; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport };
/** 查单结果：absent 是「这次读成功了，交易所没有这笔单的最终结果」（查无此单，或还没到终态）。 */
export type ResolveOutcome = OrderOutcome | { kind: 'absent'; reason: string };
export type AloPlaceOutcome =
  | {
      kind: 'resting'; oid: number | null; note: string;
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
  | {
      kind: 'unknown'; reason: string;
      sendAt?: number; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport;
    };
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
  | { kind: 'unknown'; reason: string };
export interface VenueTrader {
  place(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderOutcome>;
  /** 可选同所批量下单：在一次签名、一次请求内原子发多笔单并逐笔返回结果。 */
  placeBatch?(orders: readonly BatchVenueOrder[], signalFor: () => AbortSignal, beforeSend?: () => void): Promise<OrderOutcome[]>;
  /** 可选远价 Post-Only（ALO）挂单（供 Entropy 下单测速使用）。 */
  placeAlo?(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome>;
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
const unknown = (reason: string, meta?: { active?: true; conflict?: true; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport }): { kind: 'unknown'; reason: string; active?: true; conflict?: true; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport } =>
  meta ? { kind: 'unknown', reason, ...meta } : { kind: 'unknown', reason };
const absent = (reason: string): { kind: 'absent'; reason: string } => ({ kind: 'absent', reason });

/** 发一个请求并读回 JSON：返回 HTTP 状态与应答体（不是 JSON 时 body 为 null）。网络错误与超时照常抛出。 */
async function call(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const response = await fetchImpl(url, init);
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
    options?: { skipAgentVerify?: boolean },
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
      const wsRes = await execStream.postAction(payload, sendSignal, beforeSend);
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
      const response = call(fetchImpl, EXCHANGE_URL, request);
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
  async function submitOrders(orders: readonly BatchVenueOrder[], signalFor: () => AbortSignal, batchBeforeSend?: () => void): Promise<OrderOutcome[]> {
    if (orders.length === 0) return [];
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
    if (body.status === 'unknownOid') return { kind: 'absent', reason: '交易所查无此单' };
    const wrapper = isRecord(body.order) ? body.order : null, inner = wrapper && isRecord(wrapper.order) ? wrapper.order : null;
    if (body.status !== 'order' || !wrapper || !inner) return { kind: 'unknown', reason: '查单应答读不懂' };
    const original = numberOf(inner.origSz), remaining = numberOf(inner.sz);
    if (order.verifyIdentity && (inner.cloid !== cloidOf(order.clientId) || inner.coin !== (order.market.coin ?? `${dex}:${order.market.symbol}`)
      || inner.side !== (order.side === 'buy' ? 'B' : 'A') || original !== order.qty)) {
      return { kind: 'unknown', reason: '查单应答与原订单标的、自编号或委托不符' };
    }
    if (original === null || remaining === null || remaining < 0 || remaining > original) {
      return { kind: 'unknown', reason: '查单应答缺少数量' };
    }
    const status = typeof wrapper.status === 'string' ? wrapper.status : '';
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
    placeBatch(orders, signalFor, beforeSend) {
      return submitOrders(orders, signalFor, beforeSend);
    },
    placeAlo,
    cancelByCloid,
    queryOrderStatus,
    async resolve(order, _sentAt, signalFor) {
      let answer: { status: number; body: unknown };
      try { answer = await call(fetchImpl, ENTROPY_ENDPOINTS.info, jsonPost({ type: 'orderStatus', user: key.address, oid: cloidOf(order.clientId) }, signalFor())); }
      catch (error) { return unknown(`查单失败：${reasonOf(error)}`); }
      const body = answer.body;
      if (answer.status !== 200 || !isRecord(body)) return unknown(`查单应答读不懂（HTTP ${answer.status}）`);
      if (body.status === 'unknownOid') return absent('交易所查无此单');
      const wrapper = isRecord(body.order) ? body.order : null, inner = wrapper && isRecord(wrapper.order) ? wrapper.order : null;
      if (body.status !== 'order' || !wrapper || !inner) return unknown('查单应答读不懂');
      const original = numberOf(inner.origSz), remaining = numberOf(inner.sz);
      if (order.verifyIdentity && (inner.cloid !== cloidOf(order.clientId) || inner.coin !== (order.market.coin ?? `${dex}:${order.market.symbol}`)
        || inner.side !== (order.side === 'buy' ? 'B' : 'A') || original !== order.qty)) return unknown('查单应答与原订单标的、自编号或委托不符', { conflict: true });
      // 还挂着说明这笔单还活着、随时可能成交：不是「查不到」，保持不明，不进入判零。
      if (wrapper.status === 'open' || wrapper.status === 'triggered') return unknown('这笔单还挂着', { active: true });
      if (typeof wrapper.status !== 'string' || !/^(?:filled|canceled|rejected|scheduledCancel|[A-Za-z]+(?:Canceled|Rejected))$/.test(wrapper.status)) return unknown('交易所尚未确认订单终态', { active: true });
      if (original === null || remaining === null || remaining < 0 || remaining > original) return unknown('查单应答缺少数量');
      return done(original - remaining, null, `查单结果：${scrub(String(wrapper.status))}`, { confirmAt: now(), confirmSource: 'rest' });
    },
  };
}

// ---- Lighter（主网与 RH） ----
/** 订单已有最终结果的状态：filled 或各种 canceled-*。 */
export const lighterFinal = (status: unknown): status is string => typeof status === 'string' && (status === 'filled' || status.startsWith('canceled'));
/** Lighter 明确客户端拒单码白名单（HTTP 与 WS sendTx 共用口径，排除 408/499/5xx 与内部未分类错误，L039/L212）。 */
export const isLighterClientRejectCode = (code: number): boolean =>
  Number.isInteger(code) && ((code >= 20_000 && code < 29_000) || code === 400 || code === 422 || code === 429);

export function createLighterTrader({ venue, key, fetchImpl, now, monoNow, signer, privateStream = null, wsWaitMs = LIGHTER_WS_WAIT_MS, wsSendTx = false, pause = ms => new Promise<void>(resolve => { setTimeout(resolve, ms); }) }:
  { venue: 'lighter' | 'rh'; key: LighterKey; fetchImpl: FetchLike; now: () => number; monoNow?: () => number; signer: () => Promise<LighterSigner>; privateStream?: LighterPrivateStream | null; wsWaitMs?: number; wsSendTx?: boolean; pause?: (ms: number) => Promise<void> }): VenueTrader {
  const rest = LIGHTER_ENDPOINTS[venue].rest;
  const mono = () => (monoNow ? monoNow() : (now !== Date.now ? now() : performance.now()));
  let nonce: number | null = null, queue: Promise<unknown> = Promise.resolve();
  let auth: { token: string; monoAt: number } | null = null;
  /** 同一个 API 密钥的交易按 nonce 排队，一次只发一笔。 */
  const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => undefined); return next; };
  async function nextNonce(signal: AbortSignal): Promise<number> {
    if (nonce !== null) return nonce;
    const { status, body } = await call(fetchImpl, `${rest}/nextNonce?account_index=${key.accountIndex}&api_key_index=${key.apiKeyIndex}`, { headers: { accept: 'application/json' }, signal });
    const value = status === 200 && isRecord(body) && body.code === 200 ? body.nonce : null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('读不到下一个 nonce');
    return nonce = value;
  }
  async function token(): Promise<string> {
    const m = mono();
    if (auth) {
      const elapsed = m - auth.monoAt;
      if (elapsed >= 0 && elapsed < AUTH_RENEW_MS) return auth.token;
    }
    const value = (await signer()).createAuthToken(Math.floor(now() / 1000) + AUTH_TTL_SEC);
    auth = { token: value, monoAt: mono() };
    return value;
  }
  /** 按自编号查单：先核身份与查重，区分 done / absent（查无此单）/ unknown（非终态、身份冲突或重号）；没读成抛错。 */
  async function lookup(order: VenueOrder, signal: AbortSignal): Promise<ResolveOutcome> {
    const { status, body } = await call(fetchImpl, `${rest}/accountOrders?account_index=${key.accountIndex}&client_order_indexes=${order.clientId}`, { headers: { accept: 'application/json', authorization: await token() }, signal });
    if (status === 401 || status === 403) { auth = null; throw new Error(`查单鉴权失败（HTTP ${status}）`); }
    if (status !== 200 || !isRecord(body) || body.code !== 200 || !Array.isArray(body.orders)) throw new Error(`查单应答读不懂（HTTP ${status}）`);
    const matches: Record<string, unknown>[] = [];
    for (const item of body.orders as unknown[]) {
      if (!isRecord(item)) throw new Error('查单应答包含格式无效的订单记录');
      const cid = numberOf(item.client_order_index);
      if (cid === null || !Number.isSafeInteger(cid)) throw new Error('查单应答包含缺少自编号的订单记录');
      if (cid === order.clientId) matches.push(item);
    }
    if (matches.length === 0) return absent('交易所查无此单');
    if (matches.length > 1) return unknown('查单应答存在多笔同自编号订单', { conflict: true });
    const found = matches[0]!;
    if (order.verifyIdentity && (numberOf(found.market_index) !== order.market.id || numberOf(found.owner_account_index) !== key.accountIndex
      || found.is_ask !== (order.side === 'sell') || numberOf(found.initial_base_amount) !== order.qty)) {
      return unknown('查单应答与原账户、市场或委托不符', { conflict: true });
    }
    if (!lighterFinal(found.status)) {
      if (found.status === 'open' || found.status === 'pending' || found.status === 'in-progress') {
        return unknown('这笔单还挂着', { active: true });
      }
      return unknown('交易所尚未确认订单终态', { active: true });
    }
    const filled = numberOf(found.filled_base_amount), quote = numberOf(found.filled_quote_amount);
    if (filled === null || filled < 0) throw new Error('查单应答缺少成交数量');
    return done(filled, filled > 0 && quote !== null && quote > 0 ? quote / filled : null, found.status === 'filled' ? '已成交' : `交易所撤销：${scrub(found.status)}`);
  }
  /** 查几次：有最终结果或重号/身份冲突立即返回；曾观测到 active 反证时不被后续 absent 或临时错覆盖（L039/L093/L212）。 */
  async function poll(order: VenueOrder, signalFor: () => AbortSignal, tries: number, initialPauseMs = 0): Promise<ResolveOutcome> {
    let last: ResolveOutcome = unknown('还没有查');
    let sawActive: ResolveOutcome | null = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      const waitMs = attempt === 0 ? initialPauseMs : LIGHTER_POLL_MS;
      const sig = signalFor();
      if (sig.aborted) break;
      if (waitMs > 0) {
        await pause(waitMs);
        if (sig.aborted) break;
      }
      try {
        const outcome = await lookup(order, sig);
        if (outcome.kind === 'done') return { ...outcome, confirmAt: now(), confirmSource: 'rest' };
        if (outcome.kind === 'unknown' && outcome.conflict) return outcome;
        if (outcome.kind === 'unknown' && outcome.active) sawActive = outcome;
        last = outcome;
      } catch (error) { last = unknown(`查单失败：${reasonOf(error)}`); }
    }
    return sawActive ?? last;
  }
  return {
    warm: signalFor => serial(async () => {
      try { await signer(); } catch { /* 预热不报错 */ }
      try { await token(); } catch { /* 预热不报错 */ }
      try { await nextNonce(signalFor()); } catch { /* 预热不报错 */ }
    }),
    place: async (order, signalFor) => {
      const t0 = monoNow ? monoNow() : 0;
      type SerialSubmission =
        | { settled: OrderOutcome }
        | {
            waiter: ReturnType<LighterPrivateStream['prepareWait']> | null;
            ackAt: number;
            prepMs: number;
            httpMs: number;
            submitTransport: OrderSubmitTransport;
            includeTransport: boolean;
            wsStartedSubscribed: boolean;
          };
      // serial() 仅串行化 nextNonce -> 签名 -> sendTx -> 更新 nonce，确认等待移出队列消除队头阻塞（L084）。
      const submitted = await serial<SerialSubmission>(async () => {
        const includeTransport = Boolean(monoNow || wsSendTx);
        const sizeDecimals = order.market.sizeDecimals, priceDecimals = order.market.priceDecimals;
        if (
          sizeDecimals === null || sizeDecimals === undefined || !Number.isInteger(sizeDecimals) || sizeDecimals < 0 || sizeDecimals > 12
          || priceDecimals === null || priceDecimals === undefined || !Number.isInteger(priceDecimals) || priceDecimals < 0 || priceDecimals > 12
        ) {
          return { settled: notSent(new Error('市场缺少有效数量或价格精度'), t0, monoNow) };
        }
        const rawBaseAmount = order.qty * 10 ** sizeDecimals;
        const rawPrice = order.limit * 10 ** priceDecimals;
        const baseAmount = Math.round(rawBaseAmount);
        const price = Math.round(rawPrice);
        if (
          !Number.isSafeInteger(baseAmount) || baseAmount <= 0 || Math.abs(baseAmount - rawBaseAmount) > 1e-4
          || !Number.isSafeInteger(price) || price <= 0 || Math.abs(price - rawPrice) > 1e-4
        ) {
          return { settled: notSent(new Error('委托数量或限价偏离市场步长精度'), t0, monoNow) };
        }
        let used: number;
        let signedTxType: number, signedTxInfo: string;
        try {
          used = await nextNonce(signalFor());
          const signed = (await signer()).signCreateOrder({
            marketIndex: order.market.id, clientOrderIndex: order.clientId, baseAmount, price,
            isAsk: order.side === 'sell', orderType: 1, timeInForce: 0, reduceOnly: order.reduceOnly, triggerPrice: 0, orderExpiry: 0, nonce: used,
          });
          signedTxType = signed.txType;
          signedTxInfo = signed.txInfo;
        } catch (error) {
          nonce = null;
          return { settled: notSent(error, t0, monoNow) };
        }
        const waiter = privateStream?.prepareWait(order.clientId) ?? null;
        const cancelUnsent = (error: unknown): SerialSubmission => {
          waiter?.cancel();
          nonce = null;
          return { settled: notSent(error, t0, monoNow) };
        };
        let tSendStart: number | null = null;
        let sendStart = t0;
        let prepMs = 0;
        let accepted = false, submitTransport: OrderSubmitTransport = 'http', ackHttpEnd = t0;
        let rejectedResult: OrderOutcome | null = null, unknownResult: OrderOutcome | null = null;
        if (wsSendTx && privateStream) {
          if (privateStream.canSendTx()) {
            let signal: AbortSignal;
            try { signal = signalFor(); } catch (error) { return cancelUnsent(error); }
            const tPreWs = monoNow ? monoNow() : 0;
            const wsRes = await privateStream.sendTx(signedTxType, signedTxInfo, signal, () => {
              signal.throwIfAborted();
              order.beforeSend?.();
              signal.throwIfAborted();
              if (monoNow) tSendStart = monoNow();
            });
            if (wsRes.kind === 'notSent') return cancelUnsent(wsRes.reason);
            if (wsRes.kind !== 'unavailable') {
              submitTransport = 'ws';
              ackHttpEnd = monoNow ? monoNow() : 0;
              sendStart = tSendStart ?? tPreWs;
              prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
              if (wsRes.kind === 'accepted') {
                accepted = true;
              } else if (wsRes.kind === 'rejected') {
                waiter?.cancel();
                nonce = null;
                const ackAt = now();
                rejectedResult = {
                  ...done(0, null, `交易所拒绝（${wsRes.code}）：${scrub(wsRes.message)}`, {
                    ackAt, confirmAt: ackAt, confirmSource: 'sync',
                    ...(monoNow ? { prepMs, httpMs: elapsedMs(sendStart, ackHttpEnd), totalMs: elapsedMs(t0, ackHttpEnd) } : {}),
                    submitTransport: 'ws',
                  }),
                  rejected: true,
                };
              } else {
                waiter?.cancel();
                nonce = null;
                unknownResult = monoNow
                  ? unknown(wsRes.reason, { prepMs, totalMs: elapsedMs(t0, ackHttpEnd), submitTransport: 'ws' })
                  : unknown(wsRes.reason, { submitTransport: 'ws' });
              }
            }
          }
        }
        if (rejectedResult) return { settled: rejectedResult };
        if (unknownResult) return { settled: unknownResult };
        if (!accepted) {
          tSendStart = null;
          let request: RequestInit;
          try {
            const body = new URLSearchParams({ tx_type: String(signedTxType), tx_info: signedTxInfo }).toString();
            const signal = signalFor();
            request = { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body, signal };
            signal.throwIfAborted();
            order.beforeSend?.();
            signal.throwIfAborted();
            if (monoNow) tSendStart = monoNow();
          } catch (error) { return cancelUnsent(error); }
          sendStart = tSendStart ?? (monoNow ? monoNow() : 0);
          prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
          let answer: { status: number; body: unknown };
          try {
            const response = call(fetchImpl, `${rest}/sendTx`, request);
            if (wsSendTx) privateStream?.noteWsSendFallback();
            answer = await response;
          } catch (error) {
            waiter?.cancel(); nonce = null;
            if (monoNow) return { settled: unknown(`请求没有应答：${reasonOf(error)}`, { prepMs, totalMs: elapsedMs(t0, monoNow()), ...(includeTransport ? { submitTransport: 'http' } : {}) }) };
            return { settled: unknown(`请求没有应答：${reasonOf(error)}`, includeTransport ? { submitTransport: 'http' } : undefined) };
          }
          ackHttpEnd = monoNow ? monoNow() : 0;
          const body = answer.body;
          if (answer.status === 200 && isRecord(body) && body.code === 200) {
            accepted = true;
          } else {
            waiter?.cancel();
            nonce = null;
            // 仅白名单明确客户端拒单码且非 408/499 且未回传 tx_hash 时判定未执行，其余一律 unknown（L039/L212）。
            const hasTxHash = isRecord(body) && typeof body.tx_hash === 'string' && body.tx_hash.trim() !== '';
            if (
              answer.status >= 200 && answer.status < 500
              && answer.status !== 408 && answer.status !== 499
              && isRecord(body) && typeof body.code === 'number' && isLighterClientRejectCode(body.code)
              && !hasTxHash
            ) {
              const ackAt = now();
              const httpMs = monoNow ? elapsedMs(sendStart, ackHttpEnd) : 0;
              return {
                settled: {
                  ...done(0, null, `交易所拒绝（${body.code}）：${scrub(typeof body.message === 'string' ? body.message : '')}`, {
                    ackAt, confirmAt: ackAt, confirmSource: 'sync',
                    ...(monoNow ? { prepMs, httpMs, totalMs: elapsedMs(t0, ackHttpEnd) } : {}),
                    ...(includeTransport ? { submitTransport: 'http' } : {}),
                  }),
                  rejected: true,
                },
              };
            }
            return {
              settled: monoNow
                ? unknown(`应答读不懂（HTTP ${answer.status}）`, { prepMs, totalMs: elapsedMs(t0, ackHttpEnd), submitTransport: 'http' })
                : unknown(`应答读不懂（HTTP ${answer.status}）`, includeTransport ? { submitTransport: 'http' } : undefined),
            };
          }
        }
        const httpMs = monoNow ? elapsedMs(sendStart, ackHttpEnd) : 0;
        nonce = nonce === used ? used + 1 : null;
        return {
          waiter,
          ackAt: now(),
          prepMs,
          httpMs,
          submitTransport,
          includeTransport,
          wsStartedSubscribed: privateStream?.isSubscribed() === true,
        };
      });
      if ('settled' in submitted) return submitted.settled;
      const { waiter, ackAt, prepMs, httpMs, submitTransport, includeTransport, wsStartedSubscribed } = submitted;
      try {
        const wsEvent = waiter ? await waiter.wait(wsWaitMs, signalFor) : null;
        const wsIdentityOk = !order.verifyIdentity || (
          wsEvent !== null
          && wsEvent.marketId === order.market.id
          && wsEvent.ownerAccountIndex === key.accountIndex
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
        privateStream?.noteRestFallback();
        const wsCompletedWait = wsStartedSubscribed && privateStream?.isSubscribed() === true;
        const initialPauseMs = wsCompletedWait || now() - ackAt >= LIGHTER_FIRST_POLL_MS ? 0 : LIGHTER_FIRST_POLL_MS;
        // 交易被接受不等于成交：保证金不足、滑点超限时订单会被撤销，要查成交量。
        const polled = await poll(order, signalFor, LIGHTER_POLL_TRIES, initialPauseMs);
        if (polled.kind === 'done') {
          return {
            ...polled, ackAt, confirmAt: polled.confirmAt ?? now(), confirmSource: polled.confirmSource ?? 'rest',
            ...(monoNow ? { prepMs, httpMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
            ...(includeTransport ? { submitTransport } : {}),
          };
        }
        return monoNow
          ? unknown(`交易已被接受，还没查到成交结果（${polled.reason}）`, { prepMs, totalMs: elapsedMs(t0, monoNow()), submitTransport })
          : unknown(`交易已被接受，还没查到成交结果（${polled.reason}）`, includeTransport ? { submitTransport } : undefined);
      } finally {
        waiter?.cancel();
      }
    },
    async resolve(order, _sentAt, signalFor) {
      nonce = null;
      const wsEvent = order.verifyIdentity ? null : privateStream?.getRecent(order.clientId);
      if (wsEvent) return wsEvent.outcome;
      return poll(order, signalFor, 2, 0);
    },
  };
}
