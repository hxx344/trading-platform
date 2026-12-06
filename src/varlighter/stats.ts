// 价差基线（docs/varlighter.md 第 4 节）：按时段分组的滚动中位数与稳健离散度，以及页面的基线统计。
// 模拟盘与回测共用 BaselineTracker，任何时刻的基线只用该时刻之前的样本（不看未来）。
import { midBasis, regimesOf, spreadOf, type AssetKind, type BaselinePoint, type PriceSample, type Regime, type SizeBucket } from './model.ts';

/** 稳健离散度比例系数（正态分布下 MAD × 1.4826 ≈ σ）。 */
const MAD_SCALE = 1.4826;
/** 离散度每进这么多个样本重算一次（中位数按需实时算）。 */
const DISPERSION_EVERY = 10;
/** 预计算指数衰减表上限：覆盖常见 24–72h 活跃分钟窗口，超出后即时计算幂次。 */
const POW_CACHE_LIMIT = 4096;

/** 基线指数衰减半衰期（按窗口内活跃分钟样本数计）：24h 窗口对应 60 活跃分钟，限在 15 到 180 之间。 */
export const baselineHalfLifeSamples = (windowMs: number): number =>
  Math.min(180, Math.max(15, Math.round(windowMs / 3_600_000 * 2.5)));

function insertSortedPair(values: number[], seqs: number[], value: number, seq: number): void {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const midVal = values[middle]!;
    if (midVal < value || (midVal === value && seqs[middle]! < seq)) low = middle + 1;
    else high = middle;
  }
  values.splice(low, 0, value);
  seqs.splice(low, 0, seq);
}
function removeSortedPair(values: number[], seqs: number[], value: number, seq: number): void {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const midVal = values[middle]!;
    if (midVal < value || (midVal === value && seqs[middle]! < seq)) low = middle + 1;
    else high = middle;
  }
  if (low < values.length && values[low] === value && seqs[low] === seq) {
    values.splice(low, 1);
    seqs.splice(low, 1);
  }
}
export function quantileOf(sorted: readonly number[], q: number): number | null {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * q, lower = Math.floor(position), upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/**
 * 时间窗口内数值的滚动分布：按时间先进先出，另存按 (value, seq) 排序的有序副本。
 * 当 halfLifeSamples > 0 时按窗口内活跃样本序号做指数衰减加权（半衰期 = halfLifeSamples 个有效样本），
 * 避免跨夜/休市后首条样本权重塌陷；默认 0 保留精确无权分位数与 MAD。
 */
export class RollingWindow {
  private readonly times: number[] = [];
  private readonly values: number[] = [];
  private readonly seqs: number[] = [];
  private head = 0;
  private nextSeq = 0;
  private readonly sortedValues: number[] = [];
  private readonly sortedSeqs: number[] = [];
  private pushes = 0;
  private cachedMedian: number | null = null;
  private cachedSigma: number | null = null;
  private readonly windowMs: number;
  private readonly halfLifeSamples: number;
  private readonly decay: number;
  private readonly powTable: number[];
  constructor(windowMs: number, halfLifeSamples = 0) {
    this.windowMs = windowMs;
    const finiteHalfLife = halfLifeSamples > 0 && Number.isFinite(halfLifeSamples) ? halfLifeSamples : 0;
    const rawDecay = finiteHalfLife > 0 ? Math.pow(0.5, 1 / finiteHalfLife) : 1;
    // 若传入极大 halfLifeSamples 导致 float64 舍入为 1，回退精确无权模式避免 1 - decay === 0。
    if (finiteHalfLife > 0 && rawDecay > 0 && rawDecay < 1) {
      this.halfLifeSamples = finiteHalfLife;
      this.decay = rawDecay;
      this.powTable = [1];
    } else {
      this.halfLifeSamples = 0;
      this.decay = 1;
      this.powTable = [];
    }
  }
  private weightOf(age: number): number {
    if (age <= 0 || this.halfLifeSamples === 0) return 1;
    if (age < this.powTable.length) return this.powTable[age]!;
    if (age < POW_CACHE_LIMIT) {
      let prev = this.powTable[this.powTable.length - 1]!;
      while (this.powTable.length <= age) {
        prev *= this.decay;
        this.powTable.push(prev);
      }
      return prev;
    }
    return Math.pow(this.decay, age);
  }
  push(time: number, value: number): void {
    if (!Number.isFinite(time) || !Number.isFinite(value)) return;
    const seq = this.nextSeq++;
    this.times.push(time); this.values.push(value); this.seqs.push(seq);
    insertSortedPair(this.sortedValues, this.sortedSeqs, value, seq);
    this.cachedMedian = null;
    if (++this.pushes % DISPERSION_EVERY === 0) this.cachedSigma = null;
    this.evict(time, true);
  }
  evict(now: number, fromPush = false): void {
    const cutoff = now - this.windowMs;
    let evicted = 0;
    while (this.head < this.times.length && this.times[this.head]! < cutoff) {
      removeSortedPair(this.sortedValues, this.sortedSeqs, this.values[this.head]!, this.seqs[this.head]!);
      this.head++;
      evicted++;
    }
    if (evicted > 0) {
      this.cachedMedian = null;
      if (evicted > 1 || !fromPush || this.sortedValues.length < 2) this.cachedSigma = null;
    }
    if (this.head > 4096 && this.head * 2 > this.times.length) {
      this.times.splice(0, this.head);
      this.values.splice(0, this.head);
      this.seqs.splice(0, this.head);
      this.head = 0;
    }
  }
  get size(): number { return this.sortedValues.length; }
  get oldest(): number | null { return this.head < this.times.length ? this.times[this.head]! : null; }
  private weightedQuantile(q: number): number | null {
    const n = this.sortedValues.length;
    if (!n) return null;
    if (n === 1) return this.sortedValues[0]!;
    const latest = this.nextSeq - 1;
    const total = (1 - this.weightOf(n)) / (1 - this.decay);
    const target = total * q;
    let cum = 0, prevMid = 0, prevVal = 0, seen = false, lastVal = this.sortedValues[n - 1]!;
    for (let i = 0; i < n; i++) {
      const w = this.weightOf(latest - this.sortedSeqs[i]!);
      if (w <= 0) continue;
      const val = this.sortedValues[i]!;
      lastVal = val;
      const mid = cum + 0.5 * w;
      if (mid >= target) {
        if (!seen || mid <= prevMid) return val;
        return prevVal + (val - prevVal) * ((target - prevMid) / (mid - prevMid));
      }
      prevMid = mid;
      prevVal = val;
      seen = true;
      cum += w;
    }
    return lastVal;
  }
  private weightedSigma(center: number): number | null {
    const n = this.sortedValues.length;
    if (n < 2) return null;
    const latest = this.nextSeq - 1;
    const total = (1 - this.weightOf(n)) / (1 - this.decay);
    const target = total * 0.5;
    let low = 0, high = n;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sortedValues[middle]! < center) low = middle + 1; else high = middle;
    }
    let left = low - 1, right = low;
    let cum = 0, prevMid = 0, prevDist = 0, seen = false, mad = 0;
    while (left >= 0 || right < n) {
      const dLeft = left >= 0 ? center - this.sortedValues[left]! : Infinity;
      const dRight = right < n ? this.sortedValues[right]! - center : Infinity;
      let d: number, seq: number;
      if (dLeft < dRight || (dLeft === dRight && this.sortedSeqs[left]! >= this.sortedSeqs[right]!)) {
        d = dLeft; seq = this.sortedSeqs[left--]!;
      } else {
        d = dRight; seq = this.sortedSeqs[right++]!;
      }
      const w = this.weightOf(latest - seq);
      if (w <= 0) continue;
      mad = d;
      const mid = cum + 0.5 * w;
      if (mid >= target) {
        mad = !seen || mid <= prevMid ? d : prevDist + (d - prevDist) * ((target - prevMid) / (mid - prevMid));
        return Math.max(0.5, mad * MAD_SCALE);
      }
      prevMid = mid;
      prevDist = d;
      seen = true;
      cum += w;
    }
    return Math.max(0.5, mad * MAD_SCALE);
  }
  median(): number | null {
    if (this.halfLifeSamples === 0) return quantileOf(this.sortedValues, 0.5);
    if (this.cachedMedian === null) this.cachedMedian = this.weightedQuantile(0.5);
    return this.cachedMedian;
  }
  quantile(q: number): number | null {
    return this.halfLifeSamples === 0 ? quantileOf(this.sortedValues, q) : this.weightedQuantile(q);
  }
  /** 稳健标准差：MAD × 1.4826，下限 0.5 基点（价差长时间不动时避免除以零）。 */
  sigma(): number | null {
    if (this.sortedValues.length < 2) return null;
    if (this.cachedSigma === null) {
      const center = this.median()!;
      if (this.halfLifeSamples > 0) {
        this.cachedSigma = this.weightedSigma(center);
      } else {
        const deviations = this.sortedValues.map(value => Math.abs(value - center)).sort((a, b) => a - b);
        this.cachedSigma = Math.max(0.5, quantileOf(deviations, 0.5)! * MAD_SCALE);
      }
    }
    return this.cachedSigma;
  }
}

export interface Baseline { regime: Regime; median: number; sigma: number; samples: number; since: number | null; fallback: boolean }

/** 两腿都是行情流的配对计入基线的最短间隔（约一分钟抽一个，留 5 秒余量）。 */
export const LIVE_BASELINE_GAP_MS = 55_000;

/**
 * 一个标的的基线：每个时段一个滚动窗口，另有一个不分时段的窗口。当前时段样本不足时退回全天窗口（标 fallback），
 * 全天窗口也不足时没有基线。滚动窗口默认启用按活跃样本序号的指数衰减加权。
 */
export class BaselineTracker {
  private readonly windows = new Map<Regime, RollingWindow>();
  private readonly all: RollingWindow;
  readonly kind: AssetKind;
  private readonly minSamples: number;
  private readonly minGapMs: number;
  private last = -Infinity;
  /** minGapMs：两次计入基线的最短间隔。两腿都是行情流的配对每 5 秒或 20 秒采一次，按约一分钟抽一个，最少样本数与有 Var 的配对同样是「分钟」。 */
  constructor(kind: AssetKind, windowMs: number, minSamples: number, minGapMs = 0, halfLifeSamples = baselineHalfLifeSamples(windowMs)) {
    this.kind = kind; this.minSamples = minSamples; this.minGapMs = minGapMs;
    this.all = new RollingWindow(windowMs, halfLifeSamples);
    for (const regime of regimesOf(kind)) if (regime !== 'all') this.windows.set(regime, new RollingWindow(windowMs, halfLifeSamples));
  }
  /** 返回这条有没有计入：基差算不出，或离上一条计入的不足 minGapMs 时不计。 */
  push(sample: BaselinePoint): boolean {
    const value = midBasis(sample);
    if (!Number.isFinite(value) || sample.t - this.last < this.minGapMs) return false;
    this.last = sample.t;
    this.all.push(sample.t, value);
    this.windows.get(sample.regime)?.push(sample.t, value);
    return true;
  }
  value(regime: Regime, now: number): Baseline | null {
    const own = this.windows.get(regime);
    for (const window of own ? [own, this.all] : [this.all]) {
      window.evict(now);
      if (window.size >= this.minSamples) return { regime: window === this.all ? 'all' : regime, median: window.median()!, sigma: window.sigma()!, samples: window.size, since: window.oldest, fallback: window === this.all && own !== undefined };
    }
    return null;
  }
}

// ---- 页面的基线统计 ----
export interface RegimeStats {
  regime: Regime;
  samples: number;
  /** 中间价基差的分布（基点）。 */ median: number | null; mean: number | null; sigma: number | null; std: number | null;
  p05: number | null; p25: number | null; p75: number | null; p95: number | null;
  /** 1k 档往返成本（买 A 价差 − 卖 A 价差）的中位数，基点。 */ costMedian: number | null;
  /** 偏离中位数的 AR(1) 半衰期（分钟），不回归时为 null。 */ halfLifeMin: number | null;
  /** 每天穿越中位数的次数。 */ crossingsPerDay: number | null;
  /** 卖 A 或买 A 的可成交价差偏离中位数至少 entryBps 的样本占比。 */ opportunityShare: number | null;
  /** 中间价偏离中位数绝对值的分位数（基点）。 */ deviation75?: number | null; deviation90?: number | null; deviation95: number | null;
}

/** 相邻样本间隔超过这个值时不当作连续（半衰期回归与穿越计数都跳过）。 */
const CONTIGUOUS_MS = 3 * 60_000;

export function regimeStats(regime: Regime, samples: readonly PriceSample[], entryBps: number, bucket: SizeBucket = '1k'): RegimeStats {
  const values = samples.map(midBasis).filter(Number.isFinite);
  const sorted = [...values].sort((a, b) => a - b);
  const median = quantileOf(sorted, 0.5);
  const mean = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const std = mean !== null && values.length > 1 ? Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)) : null;
  const deviations = median === null ? [] : values.map(value => Math.abs(value - median)).sort((a, b) => a - b);
  const sigma = median === null || values.length < 2 ? null : Math.max(0.5, quantileOf(deviations, 0.5)! * MAD_SCALE);
  const costs: number[] = [];
  let opportunities = 0, priced = 0;
  for (const sample of samples) {
    const spread = spreadOf(sample, bucket);
    if (!spread) continue;
    priced++;
    costs.push(spread.buyA - spread.sellA);
    if (median !== null && (spread.sellA - median >= entryBps || median - spread.buyA >= entryBps)) opportunities++;
  }
  costs.sort((a, b) => a - b);
  // 半衰期：x(t) = φ·x(t−1) + ε，只用相邻且连续的样本对；按两样本实际间隔换算成每分钟的 φ。
  let sxy = 0, sxx = 0, pairs = 0, crossings = 0, spanMs = 0, gapSum = 0;
  if (median !== null) {
    for (let index = 1; index < samples.length; index++) {
      const previous = samples[index - 1], current = samples[index], gap = current.t - previous.t;
      if (gap <= 0 || gap > CONTIGUOUS_MS) continue;
      const x0 = midBasis(previous) - median, x1 = midBasis(current) - median;
      sxy += x0 * x1; sxx += x0 * x0; pairs++; gapSum += gap; spanMs += gap;
      if (x0 !== 0 && x1 !== 0 && Math.sign(x0) !== Math.sign(x1)) crossings++;
    }
  }
  let halfLifeMin: number | null = null;
  if (pairs >= 30 && sxx > 0) {
    const phi = sxy / sxx, stepMin = gapSum / pairs / 60_000;
    if (phi > 0 && phi < 1) halfLifeMin = -Math.log(2) / Math.log(phi) * stepMin;
  }
  return {
    regime, samples: values.length, median, mean, sigma, std,
    p05: quantileOf(sorted, 0.05), p25: quantileOf(sorted, 0.25), p75: quantileOf(sorted, 0.75), p95: quantileOf(sorted, 0.95),
    costMedian: quantileOf(costs, 0.5), halfLifeMin,
    crossingsPerDay: spanMs >= 3_600_000 ? crossings / (spanMs / 86_400_000) : null,
    opportunityShare: priced ? opportunities / priced : null,
    deviation75: quantileOf(deviations, 0.75),
    deviation90: quantileOf(deviations, 0.90),
    deviation95: quantileOf(deviations, 0.95),
  };
}

/** 一个标的在各时段与全天的统计；全天排在最后。 */
export function symbolStats(kind: AssetKind, samples: readonly PriceSample[], entryBps: number, bucket: SizeBucket = '1k'): RegimeStats[] {
  const groups = regimesOf(kind);
  const result = groups.filter(regime => regime !== 'all').map(regime => regimeStats(regime, samples.filter(sample => sample.regime === regime), entryBps, bucket));
  result.push(regimeStats('all', samples, entryBps, bucket));
  return result;
}

/**
 * 参数建议（只作参考）：入场阈值是可成交价差对基线的偏离，可成交价差比中间价多付半个往返成本，所以取「中间价偏离的
 * 95 分位 − 半个往返成本」，即历史上约 5% 的时间能触发；不足 5 基点按 5 基点。出场取基线（0）。
 */
export function suggestedEntryBps(stats: RegimeStats): number | null {
  if (stats.costMedian === null || stats.deviation95 === null) return null;
  return Math.max(5, Math.round(stats.deviation95 - stats.costMedian / 2));
}

/** 按时间等分成不超过 limit 格：每格中间价取均值，卖 A 价差取最大、买 A 价差取最小（保留机会的极值），基线取格内最后一个。 */
export function downsample<T extends { t: number; mid: number; sellA: number | null; buyA: number | null; median: number | null; sigma: number | null; gapBefore?: boolean }>(points: T[], limit: number): T[] {
  if (points.length <= limit) return points;
  const first = points[0].t, span = points.at(-1)!.t - first + 1, result: T[] = [];
  let index = 0;
  for (let cell = 0; cell < limit && index < points.length; cell++) {
    const end = first + span * (cell + 1) / limit;
    while (index < points.length && points[index].t < end) {
      const start = index;
      let mid = 0, sellA: number | null = null, buyA: number | null = null;
      do {
        const point = points[index++];
        mid += point.mid;
        if (point.sellA !== null) sellA = sellA === null ? point.sellA : Math.max(sellA, point.sellA);
        if (point.buyA !== null) buyA = buyA === null ? point.buyA : Math.min(buyA, point.buyA);
      } while (index < points.length && points[index].t < end && !points[index].gapBefore);
      result.push({ ...points[index - 1], ...(points[start].gapBefore ? { gapBefore: true } : {}),
        mid: mid / (index - start), sellA, buyA });
    }
  }
  return result;
}
