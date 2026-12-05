// 剥头皮全链路下单延时与链路延时遥测（docs/dexspread.md 第 57 节）：
// - 订单明细与汇总：保留 14 天，覆盖开仓/反手/平仓及零成交开仓单，按交易所实单 clientId 去重；
// - 链路延时（Binance 行情到达总延迟/币安内部/网络本机、Hyperliquid ping 往返）：按 1 分钟与 1 小时双分辨率
//   稀疏直方图聚合，支持 1 小时 – 14 天快速查询且合并内存未落盘当前分钟样本。
import type { LatencyDist } from './latency-window.ts';
import { IOC_MISS_TEXT } from './orders.ts';
import { chainTiming, type ScalpChainSummary } from './scalp-chain.ts';
import type { ScalpClosedTrade, ScalpLiveOrder, ScalpLivePosition, ScalpOpenMiss, ScalpOrderRole } from './scalp-live.ts';

export const SCALP_TELEMETRY_RETENTION_DAYS = 14;
export const SCALP_TELEMETRY_MAX_HOURS = SCALP_TELEMETRY_RETENTION_DAYS * 24;
export const SCALP_TELEMETRY_DEFAULT_HOURS = 24;
export const SCALP_TELEMETRY_DEFAULT_LIMIT = 40;
export const SCALP_TELEMETRY_MAX_LIMIT = 200;
export const SCALP_TELEMETRY_MAX_SCAN = 50_000;
export const SCALP_TELEMETRY_MINUTE_MS = 60_000;
export const SCALP_TELEMETRY_HOUR_MS = 3_600_000;
export const SCALP_TELEMETRY_PENDING_MAX_MINUTES = 10;
export const SCALP_TELEMETRY_ORDER_RETRY_MAX = 64;

export const SCALP_LINK_METRICS = [
  'feed_adj',
  'feed_raw',
  'feed_queue',
  'feed_wire_adj',
  'feed_wire_raw',
  'hl_ping',
] as const;
export type ScalpLinkMetric = typeof SCALP_LINK_METRICS[number];
export type ScalpLinkResolution = 60 | 3600;

export const floorMinute = (at: number): number => Math.floor(at / SCALP_TELEMETRY_MINUTE_MS) * SCALP_TELEMETRY_MINUTE_MS;
export const floorHour = (at: number): number => Math.floor(at / SCALP_TELEMETRY_HOUR_MS) * SCALP_TELEMETRY_HOUR_MS;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const round1 = (value: number): number => Math.round(value * 10) / 10;

// 固定分桶上界（单位 ms，238 条边界 → 239 桶），落盘后不得重排。
function buildHistEdges(): readonly number[] {
  const edges: number[] = [
    -600_000, -120_000, -30_000, -10_000, -5_000, -2_000, -1_000,
    -500, -300, -200, -100, -50, -30, -20, -10, -5, -2, -1, 0,
  ];
  for (let v = 5; v <= 100; v += 5) edges.push(v / 10);       // (0, 10] 步长 0.5ms
  for (let v = 11; v <= 30; v += 1) edges.push(v);           // (10, 30] 步长 1ms
  for (let v = 32; v <= 100; v += 2) edges.push(v);          // (30, 100] 步长 2ms
  for (let v = 105; v <= 300; v += 5) edges.push(v);         // (100, 300] 步长 5ms
  for (let v = 320; v <= 1_000; v += 20) edges.push(v);      // (300, 1000] 步长 20ms
  for (let v = 1_100; v <= 5_000; v += 100) edges.push(v);   // (1000, 5000] 步长 100ms
  for (let v = 6_000; v <= 30_000; v += 1_000) edges.push(v);// (5000, 30000] 步长 1000ms
  edges.push(60_000, 120_000, 300_000, 600_000);
  return edges;
}

export const SCALP_HIST_EDGES: readonly number[] = buildHistEdges();
export const SCALP_HIST_BIN_COUNT = SCALP_HIST_EDGES.length + 1;

export function histBinOf(value: number): number {
  let lo = 0;
  let hi = SCALP_HIST_EDGES.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (value <= SCALP_HIST_EDGES[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export interface ScalpLinkBucket {
  n: number;
  min: number;
  max: number;
  bins: Map<number, number>;
}

export interface StoredScalpLinkHistRow {
  res: ScalpLinkResolution;
  bucketAt: number;
  metric: ScalpLinkMetric;
  n: number;
  minVal: number;
  maxVal: number;
  bins: string;
}

export function createLinkBucket(): ScalpLinkBucket {
  return { n: 0, min: Infinity, max: -Infinity, bins: new Map() };
}

export function addLinkSample(bucket: ScalpLinkBucket, value: number): void {
  if (!finite(value)) return;
  const bin = histBinOf(value);
  bucket.n++;
  if (value < bucket.min) bucket.min = value;
  if (value > bucket.max) bucket.max = value;
  bucket.bins.set(bin, (bucket.bins.get(bin) ?? 0) + 1);
}

export function encodeHistBins(bins: ReadonlyMap<number, number>): string {
  const entries = [...bins.entries()].filter(([, cnt]) => cnt > 0).sort((a, b) => a[0] - b[0]);
  const flat: number[] = new Array(entries.length * 2);
  for (let i = 0; i < entries.length; i++) {
    flat[i * 2] = entries[i]![0];
    flat[i * 2 + 1] = entries[i]![1];
  }
  return JSON.stringify(flat);
}

export function decodeHistBins(raw: string): [number, number][] | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length % 2 !== 0) return null;
  const out: [number, number][] = [];
  for (let i = 0; i < parsed.length; i += 2) {
    const idx = parsed[i];
    const cnt = parsed[i + 1];
    if (
      typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= SCALP_HIST_BIN_COUNT
      || typeof cnt !== 'number' || !Number.isInteger(cnt) || cnt <= 0
    ) {
      return null;
    }
    out.push([idx, cnt]);
  }
  return out;
}

/** 将既有落盘行与增量桶合并为新的落盘行；若既有行损坏则安全丢弃旧行仅保留有效增量。 */
export function mergeStoredLinkHist(
  res: ScalpLinkResolution,
  bucketAt: number,
  metric: ScalpLinkMetric,
  existing: StoredScalpLinkHistRow | null,
  delta: ScalpLinkBucket,
): StoredScalpLinkHistRow {
  const merged = new Map<number, number>();
  let n = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  if (existing && finite(existing.minVal) && finite(existing.maxVal) && existing.minVal <= existing.maxVal) {
    const pairs = decodeHistBins(existing.bins);
    if (pairs && pairs.length > 0) {
      let existingN = 0;
      for (const [idx, cnt] of pairs) {
        merged.set(idx, (merged.get(idx) ?? 0) + cnt);
        existingN += cnt;
      }
      if (existingN > 0) {
        n += existingN;
        minVal = existing.minVal;
        maxVal = existing.maxVal;
      }
    }
  }
  if (delta.n > 0 && finite(delta.min) && finite(delta.max)) {
    for (const [idx, cnt] of delta.bins) {
      if (cnt > 0 && idx >= 0 && idx < SCALP_HIST_BIN_COUNT) {
        merged.set(idx, (merged.get(idx) ?? 0) + cnt);
        n += cnt;
      }
    }
    if (delta.min < minVal) minVal = delta.min;
    if (delta.max > maxVal) maxVal = delta.max;
  }
  return {
    res,
    bucketAt,
    metric,
    n,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 0,
    bins: encodeHistBins(merged),
  };
}

export interface HistAccumulator {
  counts: Float64Array;
  n: number;
  min: number;
  max: number;
}

export function createHistAccumulator(): HistAccumulator {
  return { counts: new Float64Array(SCALP_HIST_BIN_COUNT), n: 0, min: Infinity, max: -Infinity };
}

export function addStoredHistRow(acc: HistAccumulator, row: Pick<StoredScalpLinkHistRow, 'minVal' | 'maxVal' | 'bins'>): boolean {
  if (!finite(row.minVal) || !finite(row.maxVal) || row.minVal > row.maxVal) return false;
  const pairs = decodeHistBins(row.bins);
  if (!pairs || !pairs.length) return false;
  let added = 0;
  for (const [idx, cnt] of pairs) {
    acc.counts[idx] = acc.counts[idx]! + cnt;
    added += cnt;
  }
  if (added <= 0) return false;
  acc.n += added;
  if (row.minVal < acc.min) acc.min = row.minVal;
  if (row.maxVal > acc.max) acc.max = row.maxVal;
  return true;
}

export function addMemoryBucket(acc: HistAccumulator, bucket: ScalpLinkBucket): boolean {
  if (bucket.n <= 0 || !finite(bucket.min) || !finite(bucket.max) || bucket.min > bucket.max) return false;
  let added = 0;
  for (const [idx, cnt] of bucket.bins) {
    if (cnt > 0 && idx >= 0 && idx < SCALP_HIST_BIN_COUNT) {
      acc.counts[idx] = acc.counts[idx]! + cnt;
      added += cnt;
    }
  }
  if (added <= 0) return false;
  acc.n += added;
  if (bucket.min < acc.min) acc.min = bucket.min;
  if (bucket.max > acc.max) acc.max = bucket.max;
  return true;
}

function quantileFromHist(acc: HistAccumulator, p: number): number | null {
  if (acc.n <= 0 || !finite(acc.min) || !finite(acc.max)) return null;
  const target = Math.min(acc.n - 1, Math.floor(p * acc.n));
  let cum = 0;
  const lastEdgeIdx = SCALP_HIST_EDGES.length;
  for (let i = 0; i < SCALP_HIST_BIN_COUNT; i++) {
    const cnt = acc.counts[i]!;
    if (cnt <= 0) continue;
    if (cum + cnt > target) {
      const edgeLo = i === 0 ? acc.min : SCALP_HIST_EDGES[i - 1]!;
      const edgeHi = i === lastEdgeIdx ? acc.max : SCALP_HIST_EDGES[i]!;
      const lo = Math.max(edgeLo, acc.min);
      const hi = Math.min(edgeHi, acc.max);
      if (hi <= lo) return round1(lo);
      const frac = (target - cum + 0.5) / cnt;
      return round1(lo + Math.max(0, Math.min(1, frac)) * (hi - lo));
    }
    cum += cnt;
  }
  return round1(acc.max);
}

export function histToDist(acc: HistAccumulator): LatencyDist {
  if (acc.n <= 0 || !finite(acc.min) || !finite(acc.max)) {
    return { n: 0, min: null, p50: null, p90: null, max: null };
  }
  return {
    n: acc.n,
    min: round1(acc.min),
    p50: quantileFromHist(acc, 0.5),
    p90: quantileFromHist(acc, 0.9),
    max: round1(acc.max),
  };
}

/** 将 [from, to] 切分为互斥的分钟/整点查询段：整点跨越不足 2 个时只查分钟表，跨多小时/多天时中间走整点表。 */
export interface LinkHistSegments {
  fromMin: number;
  toMin: number;
  minuteRanges: readonly [start: number, endInclusive: number][];
  hourRange: readonly [start: number, endExclusive: number] | null;
}

export function planLinkHistSegments(from: number, to: number): LinkHistSegments {
  const fromMin = floorMinute(from);
  const toMin = Math.max(fromMin, floorMinute(to));
  const firstFullHour = fromMin % SCALP_TELEMETRY_HOUR_MS === 0
    ? fromMin
    : floorHour(fromMin) + SCALP_TELEMETRY_HOUR_MS;
  const lastFullHour = floorHour(toMin);
  if (firstFullHour >= lastFullHour) {
    return { fromMin, toMin, minuteRanges: [[fromMin, toMin]], hourRange: null };
  }
  const minuteRanges: [number, number][] = [];
  if (fromMin < firstFullHour) minuteRanges.push([fromMin, firstFullHour - SCALP_TELEMETRY_MINUTE_MS]);
  minuteRanges.push([lastFullHour, toMin]);
  return { fromMin, toMin, minuteRanges, hourRange: [firstFullHour, lastFullHour] };
}

/** 内存未落盘增量收集器：按分钟累加，flush 成功后移出 pending，保证重启与重试都不重复计数。 */
export class PendingLinkHist {
  private readonly minutes = new Map<number, Map<ScalpLinkMetric, ScalpLinkBucket>>();
  private readonly maxMinutes: number;

  constructor(maxMinutes = SCALP_TELEMETRY_PENDING_MAX_MINUTES) {
    this.maxMinutes = Math.max(2, maxMinutes);
  }

  add(at: number, metric: ScalpLinkMetric, value: number): void {
    if (!finite(at) || !finite(value)) return;
    const minAt = floorMinute(at);
    let byMetric = this.minutes.get(minAt);
    if (!byMetric) {
      byMetric = new Map();
      this.minutes.set(minAt, byMetric);
      this.trim();
    }
    let bucket = byMetric.get(metric);
    if (!bucket) {
      bucket = createLinkBucket();
      byMetric.set(metric, bucket);
    }
    addLinkSample(bucket, value);
  }

  private trim(): void {
    if (this.minutes.size <= this.maxMinutes) return;
    const sorted = [...this.minutes.keys()].sort((a, b) => a - b);
    while (sorted.length > this.maxMinutes) {
      this.minutes.delete(sorted.shift()!);
    }
  }

  /** 取出待落盘的分钟增量（includeCurrent=false 只取已结束的分钟，停服时传 true）。 */
  readyToFlush(nowMs: number, includeCurrent: boolean): { minuteAt: number; metric: ScalpLinkMetric; bucket: ScalpLinkBucket }[] {
    const currentMin = floorMinute(nowMs);
    const items: { minuteAt: number; metric: ScalpLinkMetric; bucket: ScalpLinkBucket }[] = [];
    for (const [minuteAt, byMetric] of this.minutes) {
      if (!includeCurrent && minuteAt >= currentMin) continue;
      for (const [metric, bucket] of byMetric) {
        if (bucket.n > 0) items.push({ minuteAt, metric, bucket });
      }
    }
    items.sort((a, b) => a.minuteAt - b.minuteAt);
    return items;
  }

  /** 事务提交成功后，移除已落盘的那批分钟增量。 */
  ackFlushed(flushed: readonly { minuteAt: number; metric: ScalpLinkMetric; bucket: ScalpLinkBucket }[]): void {
    for (const item of flushed) {
      const byMetric = this.minutes.get(item.minuteAt);
      if (!byMetric) continue;
      if (byMetric.get(item.metric) === item.bucket) byMetric.delete(item.metric);
      if (byMetric.size === 0) this.minutes.delete(item.minuteAt);
    }
  }

  /** 将 [fromMin, toMin] 内的未落盘增量叠加进各指标累加器，并返回该窗口内最早的分钟时刻。 */
  mergeInto(
    fromMin: number,
    toMin: number,
    accs: Record<ScalpLinkMetric, HistAccumulator>,
  ): { firstFeedAt: number | null; firstExecAt: number | null; earliestFeedAt: number | null; earliestExecAt: number | null } {
    let firstFeedAt: number | null = null;
    let firstExecAt: number | null = null;
    let earliestFeedAt: number | null = null;
    let earliestExecAt: number | null = null;
    for (const [minuteAt, byMetric] of this.minutes) {
      for (const [metric, bucket] of byMetric) {
        if (bucket.n <= 0) continue;
        const isExec = metric === 'hl_ping';
        if (isExec) earliestExecAt = earliestExecAt === null ? minuteAt : Math.min(earliestExecAt, minuteAt);
        else earliestFeedAt = earliestFeedAt === null ? minuteAt : Math.min(earliestFeedAt, minuteAt);
        if (minuteAt < fromMin || minuteAt > toMin) continue;
        if (addMemoryBucket(accs[metric], bucket)) {
          if (isExec) firstExecAt = firstExecAt === null ? minuteAt : Math.min(firstExecAt, minuteAt);
          else firstFeedAt = firstFeedAt === null ? minuteAt : Math.min(firstFeedAt, minuteAt);
        }
      }
    }
    return { firstFeedAt, firstExecAt, earliestFeedAt, earliestExecAt };
  }

  hasPending(): boolean {
    return this.minutes.size > 0;
  }
}

// ---- 订单全链路遥测 ----

export interface StoredScalpOrder {
  clientId: number;
  pairKey: string;
  role: string;
  side: 'buy' | 'sell';
  qty: number;
  filledQty: number;
  expectedPrice: number;
  limitPrice: number;
  avgPrice: number | null;
  slippageBps: number | null;
  leadMoveBps: number;
  signalAt: number;
  sentAt: number;
  ackAt: number | null;
  confirmAt: number;
  confirmSource: string;
  status: string;
  prepMs: number | null;
  httpMs: number | null;
  totalMs: number | null;
  submitTransport: string | null;
  iocMiss: boolean;
}

/** 读出时带上的上链时刻（第 65 节，来自 scalp_order_chain）；没查到为 null。 */
export type StoredScalpOrderWithChain = StoredScalpOrder & { chainAt: number | null; chainSource: string | null };

export interface ScalpOrderSummaryRow {
  role: string;
  filledQty: number;
  slippageBps: number | null;
  sentAt: number;
  confirmAt: number;
  prepMs: number | null;
  httpMs: number | null;
  totalMs: number | null;
  iocMiss: boolean;
  status: string;
  ackAt?: number | null;
  /** 上链时刻（第 65 节）；没查到为 null。 */
  chainAt?: number | null;
}

export interface ScalpTelemetryOrderSummary {
  sent: number;
  filled: number;
  iocMiss: number;
  otherZero: number;
  fillRate: number | null;
  byRole: Record<ScalpOrderRole, { sent: number; filled: number }>;
  totalMs: LatencyDist;
  prepMs: LatencyDist;
  httpMs: LatencyDist;
  slippageBps: LatencyDist & { mean: number | null };
  /** 发单到上链、上链到应答的分布与覆盖（第 65 节）。 */
  chain: ScalpChainSummary;
  earliestSentAt: number | null;
  latestSentAt: number | null;
  truncated: boolean;
}

const VALID_ROLES = new Set<string>(['open', 'close', 'flip']);
const asRole = (role: unknown): string => {
  if (typeof role === 'string') {
    const trimmed = role.trim();
    if (trimmed) return trimmed.slice(0, 24);
  }
  return 'unknown';
};

export function toStoredScalpOrder(pairKey: string, order: ScalpLiveOrder): StoredScalpOrder | null {
  if (!pairKey || typeof pairKey !== 'string' || !order || typeof order !== 'object') return null;
  if (!finite(order.clientId) || !Number.isSafeInteger(order.clientId) || !finite(order.sentAt) || !finite(order.confirmAt)) return null;
  if (!finite(order.qty) || order.qty < 0 || !finite(order.filledQty) || order.filledQty < 0) return null;
  const filled = order.filledQty > 0;
  const status = typeof order.status === 'string' ? order.status.slice(0, 200) : '';
  const iocMiss = !filled && (order.iocMiss === true || IOC_MISS_TEXT.test(status));
  return {
    clientId: order.clientId,
    pairKey,
    role: asRole(order.role),
    side: order.side === 'sell' ? 'sell' : 'buy',
    qty: order.qty,
    filledQty: order.filledQty,
    expectedPrice: finite(order.expectedPrice) ? order.expectedPrice : 0,
    limitPrice: finite(order.limitPrice) ? order.limitPrice : 0,
    avgPrice: filled && finite(order.avgPrice) ? order.avgPrice : null,
    slippageBps: filled && finite(order.slippageBps) ? order.slippageBps : null,
    leadMoveBps: finite(order.leadMoveBps) ? order.leadMoveBps : 0,
    signalAt: finite(order.signalAt) ? order.signalAt : order.sentAt,
    sentAt: order.sentAt,
    ackAt: finite(order.ackAt) ? order.ackAt : null,
    confirmAt: order.confirmAt,
    confirmSource: typeof order.confirmSource === 'string' ? order.confirmSource.slice(0, 32) : 'sync',
    status,
    prepMs: finite(order.prepMs) && order.prepMs >= 0 ? order.prepMs : null,
    httpMs: finite(order.httpMs) && order.httpMs >= 0 ? order.httpMs : null,
    totalMs: finite(order.totalMs) && order.totalMs >= 0 ? order.totalMs : null,
    submitTransport: typeof order.submitTransport === 'string' ? order.submitTransport.slice(0, 16) : null,
    iocMiss,
  };
}

/**
 * 启动一次性幂等回填：从既有的在途持仓、成交历史和零成交开仓单还原规范实单记录。
 * 同一 clientId 的 flip 拆单在持仓/成交间合并 qty 与 filledQty，与实盘发单口径一致。
 */
export function collectBackfillScalpOrders(
  active: readonly Pick<ScalpLivePosition, 'pairKey' | 'orders'>[],
  history: readonly Pick<ScalpClosedTrade, 'pairKey' | 'orders'>[],
  openMisses: readonly ScalpOpenMiss[],
  cutoffMs: number,
): StoredScalpOrder[] {
  const byId = new Map<number, StoredScalpOrder>();
  const addMerged = (pairKey: string, orders: unknown) => {
    if (!Array.isArray(orders)) return;
    for (const raw of orders as ScalpLiveOrder[]) {
      const rec = toStoredScalpOrder(pairKey, raw);
      if (!rec || rec.sentAt < cutoffMs) continue;
      const prev = byId.get(rec.clientId);
      if (!prev) {
        byId.set(rec.clientId, rec);
        continue;
      }
      const qty = prev.qty + rec.qty;
      const filledQty = prev.filledQty + rec.filledQty;
      const filled = filledQty > 0;
      byId.set(rec.clientId, {
        ...prev,
        role: prev.role === 'flip' || rec.role === 'flip' ? 'flip' : prev.role,
        qty,
        filledQty,
        avgPrice: filled ? (prev.avgPrice ?? rec.avgPrice) : null,
        slippageBps: filled ? (prev.slippageBps ?? rec.slippageBps) : null,
        sentAt: Math.min(prev.sentAt, rec.sentAt),
        confirmAt: Math.max(prev.confirmAt, rec.confirmAt),
        ackAt: prev.ackAt ?? rec.ackAt,
        prepMs: prev.prepMs ?? rec.prepMs,
        httpMs: prev.httpMs ?? rec.httpMs,
        totalMs: prev.totalMs ?? rec.totalMs,
        submitTransport: prev.submitTransport ?? rec.submitTransport,
        iocMiss: !filled && (prev.iocMiss || rec.iocMiss),
      });
    }
  };
  for (const pos of active) addMerged(pos.pairKey, pos.orders);
  for (const trade of history) addMerged(trade.pairKey, trade.orders);
  for (const miss of openMisses) {
    if (!miss || typeof miss.pairKey !== 'string' || !miss.order) continue;
    const rec = toStoredScalpOrder(miss.pairKey, miss.order);
    if (!rec || rec.sentAt < cutoffMs || byId.has(rec.clientId)) continue;
    byId.set(rec.clientId, rec);
  }
  return [...byId.values()].sort((a, b) => a.sentAt - b.sentAt || a.clientId - b.clientId);
}

function exactDist(values: number[], round = round1): LatencyDist {
  if (!values.length) return { n: 0, min: null, p50: null, p90: null, max: null };
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  const at = (p: number) => round(sorted[Math.min(n - 1, Math.floor(p * n))]!);
  return { n, min: round(sorted[0]!), p50: at(0.5), p90: at(0.9), max: round(sorted[n - 1]!) };
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

export function summarizeScalpOrders(rows: readonly ScalpOrderSummaryRow[], truncated: boolean): ScalpTelemetryOrderSummary {
  const byRole: Record<ScalpOrderRole, { sent: number; filled: number }> = {
    open: { sent: 0, filled: 0 },
    flip: { sent: 0, filled: 0 },
    close: { sent: 0, filled: 0 },
  };
  const unknownRole = { sent: 0, filled: 0 };
  const totals: number[] = [];
  const preps: number[] = [];
  const https: number[] = [];
  const slips: number[] = [];
  const toChain = { filled: [] as number[], miss: [] as number[] };
  const toAck = { filled: [] as number[], miss: [] as number[] };
  const coverage = { filled: { n: 0, of: 0 }, miss: { n: 0, of: 0 } };
  let filled = 0;
  let iocMiss = 0;
  let otherZero = 0;
  let earliestSentAt: number | null = null;
  let latestSentAt: number | null = null;

  for (const row of rows) {
    const bucket = VALID_ROLES.has(row.role) ? byRole[row.role as ScalpOrderRole] : unknownRole;
    bucket.sent++;
    if (finite(row.sentAt)) {
      earliestSentAt = earliestSentAt === null ? row.sentAt : Math.min(earliestSentAt, row.sentAt);
      latestSentAt = latestSentAt === null ? row.sentAt : Math.max(latestSentAt, row.sentAt);
    }
    const total = row.totalMs !== null && finite(row.totalMs) && row.totalMs >= 0
      ? row.totalMs
      : (finite(row.confirmAt) && finite(row.sentAt) && row.confirmAt >= row.sentAt ? row.confirmAt - row.sentAt : null);
    if (total !== null) totals.push(total);
    if (row.prepMs !== null && finite(row.prepMs) && row.prepMs >= 0) preps.push(row.prepMs);
    if (row.httpMs !== null && finite(row.httpMs) && row.httpMs >= 0) https.push(row.httpMs);
    const kind = row.filledQty > 0 ? 'filled' : 'miss';
    const timing = chainTiming(row);
    coverage[kind].of++;
    if (timing.sendToChainMs !== null) { coverage[kind].n++; toChain[kind].push(timing.sendToChainMs); }
    if (timing.chainToAckMs !== null) toAck[kind].push(timing.chainToAckMs);
    if (row.filledQty > 0) {
      filled++;
      bucket.filled++;
      if (row.slippageBps !== null && finite(row.slippageBps)) slips.push(row.slippageBps);
    } else if (row.iocMiss || IOC_MISS_TEXT.test(row.status)) {
      iocMiss++;
    } else {
      otherZero++;
    }
  }

  const slipDist = exactDist(slips, round2);
  const slipMean = slips.length ? round2(slips.reduce((s, v) => s + v, 0) / slips.length) : null;
  const sent = rows.length;
  return {
    sent,
    filled,
    iocMiss,
    otherZero,
    fillRate: sent > 0 ? filled / sent : null,
    byRole,
    totalMs: exactDist(totals),
    prepMs: exactDist(preps),
    httpMs: exactDist(https),
    slippageBps: { ...slipDist, mean: slipMean },
    chain: {
      sendToChainMs: { all: exactDist([...toChain.filled, ...toChain.miss]), filled: exactDist(toChain.filled), miss: exactDist(toChain.miss) },
      chainToAckMs: { all: exactDist([...toAck.filled, ...toAck.miss]), filled: exactDist(toAck.filled), miss: exactDist(toAck.miss) },
      coverage,
    },
    earliestSentAt,
    latestSentAt,
    truncated,
  };
}
