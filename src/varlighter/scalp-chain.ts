// 剥头皮订单的上链时刻（docs/dexspread.md 第 65 节）：成交的订单取本地成交明细里最早一条成交的区块时间，
// 没成交的订单按自编号查 Hyperliquid 的 orderStatus。只读、只用账户地址，不参与任何下单判断。
import { ENTROPY_ENDPOINTS, readJson, type FetchLike } from './feeds.ts';
import type { LatencyDist } from './latency-window.ts';
import { cloidOf } from './orders.ts';

/** 主循环里两轮之间的间隔；请求失败或没有待查订单时改用 SCALP_CHAIN_BACKOFF_MS。 */
export const SCALP_CHAIN_POLL_MS = 30_000;
export const SCALP_CHAIN_BACKOFF_MS = 300_000;
/** 一轮最多看多少笔待查订单、其中最多发多少次 orderStatus。 */
export const SCALP_CHAIN_SCAN_MAX = 200;
export const SCALP_CHAIN_QUERY_MAX = 5;
/** 查无或还没到终态的订单最多查几次、两次之间至少隔多久。 */
export const SCALP_CHAIN_MAX_TRIES = 3;
export const SCALP_CHAIN_RETRY_MS = 600_000;
/** 发单后至少过这么久才查：留给订单结果落库与交易所索引。 */
export const SCALP_CHAIN_SETTLE_MS = 10_000;
/** 成交的订单先等成交明细同步（成交后约 8 秒、此后每 5 分钟一次），超过这么久还对不上才发请求。 */
export const SCALP_CHAIN_FILL_WAIT_MS = 600_000;
/** 上链时刻须落在发单时刻之前、之后的这个范围内（含本机与交易所的时钟差），之外不采用。 */
export const SCALP_CHAIN_BEFORE_MS = 5_000;
export const SCALP_CHAIN_AFTER_MS = 60_000;
/** 成交明细的起点比最早的发单时刻再往前留的余量（同第 53.3 节）。 */
export const SCALP_CHAIN_FILL_SLACK_MS = 60_000;
export const SCALP_CHAIN_FILL_MAX = 10_000;
export const SCALP_CHAIN_STATUS_LIMIT = 64 * 1024;

export type ScalpChainSource = 'fill' | 'status';

export interface StoredScalpChain {
  clientId: number;
  /** 上链（撮合或被拒）的区块时间；查不到为 null。 */
  chainAt: number | null;
  source: ScalpChainSource;
  /** 交易所给的订单状态，或本地的结论（unknownOid、no_time、out_of_range）；来自成交明细时为 null。 */
  status: string | null;
  tries: number;
  checkedAt: number;
}

export interface ScalpChainTodo { clientId: number; sentAt: number; filledQty: number; tries: number }

export type OrderChainAnswer =
  | { kind: 'found'; at: number; status: string }
  /** 这次读成功了，但没有可用的时刻：查无此单、还挂着，或终态不带时刻。 */
  | { kind: 'none'; status: string }
  /** 应答读不懂或不是这笔单：这一笔计一次（记为 unreadable），继续查下一笔。 */
  | { kind: 'bad'; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const stamp = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
const label = (value: string): string => value.replace(/[^A-Za-z0-9_]/g, '').slice(0, 48) || 'unknown';

/** 解析 orderStatus 的应答；cloid 是请求里的自编号，应答里的不一致就不采用。 */
export function parseOrderChainTime(body: unknown, cloid: string): OrderChainAnswer {
  if (!isRecord(body)) return { kind: 'bad', reason: '查单应答读不懂' };
  if (body.status === 'unknownOid') return { kind: 'none', status: 'unknownOid' };
  const wrapper = isRecord(body.order) ? body.order : null;
  const inner = wrapper && isRecord(wrapper.order) ? wrapper.order : null;
  if (body.status !== 'order' || !wrapper || !inner || typeof wrapper.status !== 'string') return { kind: 'bad', reason: '查单应答读不懂' };
  if (typeof inner.cloid !== 'string' || inner.cloid.toLowerCase() !== cloid.toLowerCase()) return { kind: 'bad', reason: '查单应答的自编号与请求不符' };
  const status = label(wrapper.status);
  if (status === 'open' || status === 'triggered') return { kind: 'none', status };
  const at = stamp(wrapper.statusTimestamp) ?? stamp(inner.timestamp);
  return at === null ? { kind: 'none', status: 'no_time' } : { kind: 'found', at, status };
}

export const chainTimeInRange = (sentAt: number, at: number): boolean => at >= sentAt - SCALP_CHAIN_BEFORE_MS && at <= sentAt + SCALP_CHAIN_AFTER_MS;

export async function fetchOrderStatus(fetchImpl: FetchLike, address: string, cloid: string, signal: AbortSignal): Promise<unknown> {
  return readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, SCALP_CHAIN_STATUS_LIMIT, {}, { type: 'orderStatus', user: address, oid: cloid });
}

export interface ScalpChainStore {
  scalpChainTodo(from: number, sentBefore: number, retryBefore: number, maxTries: number, limit: number): ScalpChainTodo[];
  saveScalpChain(rows: readonly StoredScalpChain[]): void;
  entropyFirstFillTimes(accountHash: string, from: number, limit: number): { cloid: string; time: number }[];
}

export interface ScalpChainRound {
  /** 这一轮看到的待查订单数；0 表示没有积压。 */
  todo: number;
  written: number;
  queried: number;
  /** 请求失败（网络、HTTP 非 200、应答不是 JSON）时的原因；这一轮就此停下，调用方按 SCALP_CHAIN_BACKOFF_MS 推后。 */
  failed: string | null;
}

/**
 * 跑一轮：先对本地成交明细，对不上的再逐笔查单。retentionMs 是订单遥测的保留期。
 * readStatus 抛错即请求失败。结果一次事务写入；读库、写库抛错由调用方接住。
 */
export async function syncScalpChain(deps: {
  store: ScalpChainStore;
  readStatus: (cloid: string) => Promise<unknown>;
  accountHash: string;
  now: () => number;
  retentionMs: number;
  stopped?: () => boolean;
}): Promise<ScalpChainRound> {
  const { store, readStatus, accountHash, now, retentionMs, stopped = () => false } = deps;
  const time = now();
  const todo = store.scalpChainTodo(time - retentionMs, time - SCALP_CHAIN_SETTLE_MS, time - SCALP_CHAIN_RETRY_MS, SCALP_CHAIN_MAX_TRIES, SCALP_CHAIN_SCAN_MAX);
  const round: ScalpChainRound = { todo: todo.length, written: 0, queried: 0, failed: null };
  if (!todo.length) return round;
  let earliest = Infinity;
  for (const item of todo) if (item.sentAt < earliest) earliest = item.sentAt;
  const fills = new Map<string, number>();
  for (const row of store.entropyFirstFillTimes(accountHash, earliest - SCALP_CHAIN_FILL_SLACK_MS, SCALP_CHAIN_FILL_MAX)) {
    if (typeof row.cloid === 'string' && Number.isFinite(row.time)) fills.set(row.cloid.toLowerCase(), row.time);
  }
  const rows: StoredScalpChain[] = [];
  const settle = (item: ScalpChainTodo, at: number, source: ScalpChainSource, status: string | null, checkedAt: number): void => {
    rows.push(chainTimeInRange(item.sentAt, at)
      ? { clientId: item.clientId, chainAt: at, source, status, tries: item.tries, checkedAt }
      : { clientId: item.clientId, chainAt: null, source, status: 'out_of_range', tries: SCALP_CHAIN_MAX_TRIES, checkedAt });
  };
  const ask: ScalpChainTodo[] = [];
  for (const item of todo) {
    const fillAt = fills.get(cloidOf(item.clientId));
    if (fillAt !== undefined) settle(item, fillAt, 'fill', null, time);
    else if (item.filledQty > 0 && time - item.sentAt < SCALP_CHAIN_FILL_WAIT_MS) continue;
    else if (ask.length < SCALP_CHAIN_QUERY_MAX) ask.push(item);
  }
  for (const item of ask) {
    if (stopped()) break;
    const cloid = cloidOf(item.clientId);
    let answer: OrderChainAnswer;
    try { answer = parseOrderChainTime(await readStatus(cloid), cloid); }
    catch (error) { round.failed = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200); break; }
    round.queried++;
    if (answer.kind === 'found') settle(item, answer.at, 'status', answer.status, now());
    else rows.push({ clientId: item.clientId, chainAt: null, source: 'status', status: answer.kind === 'bad' ? 'unreadable' : answer.status, tries: item.tries + 1, checkedAt: now() });
  }
  if (rows.length) store.saveScalpChain(rows);
  round.written = rows.length;
  return round;
}

/**
 * 补查的调度：平时每 SCALP_CHAIN_POLL_MS 一轮；没有积压时推后，有新订单落库时提前；
 * 请求失败后的退避单独记，新订单不能把它提前。时钟回拨到退避期之外时退避作废。
 */
export function createScalpChainSchedule(now: () => number) {
  let next = now() + SCALP_CHAIN_POLL_MS, notBefore = -Infinity;
  return {
    due(time: number): boolean {
      if (notBefore - time > SCALP_CHAIN_BACKOFF_MS) notBefore = -Infinity;
      if (next - time > SCALP_CHAIN_BACKOFF_MS) next = time;
      return time >= next && time >= notBefore;
    },
    started(time: number): void { next = time + SCALP_CHAIN_POLL_MS; },
    orderRecorded(): void { next = Math.min(next, now() + SCALP_CHAIN_SETTLE_MS + 5_000); },
    idle(): void { next = Math.max(next, now() + SCALP_CHAIN_BACKOFF_MS); },
    failed(): void { notBefore = now() + SCALP_CHAIN_BACKOFF_MS; },
  };
}

export interface ScalpChainDistGroup { all: LatencyDist; filled: LatencyDist; miss: LatencyDist }
export interface ScalpChainSummary {
  /** 上链时刻减本机发单时刻，含两边时钟的偏差。miss 是零成交的订单。 */
  sendToChainMs: ScalpChainDistGroup;
  /** 本机收到应答的时刻减上链时刻（应答回程）。 */
  chainToAckMs: ScalpChainDistGroup;
  /** 有上链时刻的订单数 n 与这一类的订单数 of。 */
  coverage: { filled: { n: number; of: number }; miss: { n: number; of: number } };
}

/** 单笔订单的两段延时；没有上链时刻时都是 null。 */
export function chainTiming(order: { sentAt: number; ackAt?: number | null; chainAt?: number | null }): { sendToChainMs: number | null; chainToAckMs: number | null } {
  const at = order.chainAt;
  if (typeof at !== 'number' || !Number.isFinite(at)) return { sendToChainMs: null, chainToAckMs: null };
  return {
    sendToChainMs: Number.isFinite(order.sentAt) ? at - order.sentAt : null,
    chainToAckMs: typeof order.ackAt === 'number' && Number.isFinite(order.ackAt) ? order.ackAt - at : null,
  };
}
