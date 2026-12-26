// 价差基线（docs/varlighter.md 第 4 节）：按时段分组的滚动中位数与稳健离散度，以及页面的基线统计。
// 模拟盘与回测共用 BaselineTracker，任何时刻的基线只用该时刻之前的样本（不看未来）。
import { midBasis, readSpreadBounds, regimesOf, type AssetKind, type BaselinePoint, type PriceSample, type Regime, type SizeBucket } from './model.ts';

/** 稳健离散度比例系数（正态分布下 MAD × 1.4826 ≈ σ）。 */
const MAD_SCALE = 1.4826;
/** 离散度每进这么多个样本重算一次（中位数按需实时算）。 */
const DISPERSION_EVERY = 10;
/** 分块有序表的单块分裂上限与目标大小。 */
const BLOCK_MAX = 128;
const BLOCK_SPLIT = 64;
/** 加权窗口重基准阈值：仅在相对权重逼近溢出边界时重归一化，避免常规滚动频繁全表重算。 */
const REBASE_WEIGHT_LIMIT = 1e100;

interface SortedBlock {
  vals: number[];
  seqs: number[];
  rws: number[];
  relWeightSum: number;
  removals: number;
}

export interface SerializedSortedBlock {
  vals: number[];
  seqs: number[];
  rws: number[];
  relWeightSum: number;
  removals: number;
}

export interface SerializedRollingWindow {
  times: number[];
  values: number[];
  seqs: number[];
  head: number;
  nextSeq: number;
  blocks: SerializedSortedBlock[];
  count: number;
  baseSeq: number;
  curRelWeight: number;
  pushes: number;
  cachedMedian: number | null;
  cachedSigma: number | null;
  windowMs: number;
  halfLifeSamples: number;
  decay: number;
  invDecay: number;
}

export interface SerializedBaselineTracker {
  kind: AssetKind;
  windowMs: number;
  minSamples: number;
  minGapMs: number;
  last: number;
  all: SerializedRollingWindow;
  l2All: SerializedRollingWindow;
  windows: Array<[Regime, SerializedRollingWindow]>;
}

/** 基线指数衰减半衰期（按窗口内活跃分钟样本数计）：24h 窗口对应 60 活跃分钟，限在 15 到 180 之间。 */
export const baselineHalfLifeSamples = (windowMs: number): number =>
  Math.min(180, Math.max(15, Math.round(windowMs / 3_600_000 * 2.5)));

/** l2_band 24/7 连续长周期中轴最短滚动窗口（72 小时）与指数衰减半衰期（72h 对应 720 活跃分钟 = 12 小时半衰期，上限 2880 = 48h）。 */
export const L2_BASELINE_WINDOW_HOURS = 72;
export const L2_BASELINE_WINDOW_MS = L2_BASELINE_WINDOW_HOURS * 3_600_000;
export const l2BaselineHalfLifeSamples = (windowMs: number): number =>
  Math.min(2_880, Math.max(360, Math.round(windowMs / 3_600_000 * 10)));

export function quantileOf(sorted: readonly number[], q: number): number | null {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * q, lower = Math.floor(position), upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/** 迭代三路 Quickselect（中位取三枢轴）：就地使 arr[lo..k-1] <= arr[k] <= arr[k+1..hi]。 */
function nthElement(arr: Float64Array, lo: number, hi: number, k: number): number {
  let left = lo, right = hi;
  while (left < right) {
    const mid = (left + right) >>> 1;
    const a = arr[left]!, b = arr[mid]!, c = arr[right]!;
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);
    let lt = left, i = left, gt = right;
    while (i <= gt) {
      const v = arr[i]!;
      if (v < pivot) {
        arr[i] = arr[lt]!; arr[lt] = v; lt++; i++;
      } else if (v > pivot) {
        arr[i] = arr[gt]!; arr[gt] = v; gt--;
      } else {
        i++;
      }
    }
    if (k < lt) right = lt - 1;
    else if (k > gt) left = gt + 1;
    else return arr[k]!;
  }
  return arr[k]!;
}

/** 在 [lo..hi] 内计算总长度为 n 的分位数 q（要求 lo <= floor((n-1)*q) 且 ceil((n-1)*q) <= hi）。 */
function selectQuantile(arr: Float64Array, lo: number, hi: number, n: number, q: number): { value: number; lower: number } {
  const pos = (n - 1) * q;
  const lower = Math.floor(pos), upper = Math.ceil(pos);
  const vLow = nthElement(arr, lo, hi, lower);
  if (lower === upper) return { value: vLow, lower };
  let vHigh = arr[lower + 1]!;
  for (let i = lower + 2; i <= hi; i++) {
    const v = arr[i]!;
    if (v < vHigh) vHigh = v;
  }
  return { value: vLow + (vHigh - vLow) * (pos - lower), lower };
}

function quantileTyped(sorted: Float64Array, n: number, q: number): number | null {
  if (!n) return null;
  const pos = (n - 1) * q, lower = Math.floor(pos), upper = Math.ceil(pos);
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (pos - lower);
}

// 复用型工作缓冲，避免在高频回测与参数演化中重复分配大数组。
let scratchRawMids = new Float64Array(512);
let scratchVals = new Float64Array(512);
let scratchDevs = new Float64Array(512);
let scratchCosts = new Float64Array(512);
const spreadBoundsBuf = new Float64Array(2);
function ensureScratch(len: number): void {
  if (len <= scratchRawMids.length) return;
  let cap = scratchRawMids.length;
  while (cap < len) cap *= 2;
  scratchRawMids = new Float64Array(cap);
  scratchVals = new Float64Array(cap);
  scratchDevs = new Float64Array(cap);
  scratchCosts = new Float64Array(cap);
}

/**
 * 时间窗口内数值的滚动分布：按时间先进先出，另以分块有序表存按 (value, seq) 排序的副本（块内 <= 128 元素，
 * 每块维护相对衰减权重和），将插入、淘汰和加权分位数从 O(W) 降到 O(√W)。
 * 当 halfLifeSamples > 0 时按窗口内活跃样本序号做指数衰减加权（半衰期 = halfLifeSamples 个有效样本），
 * 避免跨夜/休市后首条样本权重塌陷；默认 0 保留精确无权分位数与 MAD。
 */
export class RollingWindow {
  private readonly times: number[] = [];
  private readonly values: number[] = [];
  private readonly seqs: number[] = [];
  private head = 0;
  private nextSeq = 0;
  private readonly blocks: SortedBlock[] = [];
  private count = 0;
  private baseSeq = 0;
  private curRelWeight = 1;
  private pushes = 0;
  private cachedMedian: number | null = null;
  private cachedSigma: number | null = null;
  private readonly windowMs: number;
  private readonly halfLifeSamples: number;
  private decay: number;
  private invDecay: number;
  constructor(windowMs: number, halfLifeSamples = 0) {
    this.windowMs = windowMs;
    const finiteHalfLife = halfLifeSamples > 0 && Number.isFinite(halfLifeSamples) ? halfLifeSamples : 0;
    const rawDecay = finiteHalfLife > 0 ? Math.pow(0.5, 1 / finiteHalfLife) : 1;
    // 若传入极大 halfLifeSamples 导致 float64 舍入为 1，回退精确无权模式避免 1 - decay === 0。
    if (finiteHalfLife > 0 && rawDecay > 0 && rawDecay < 1) {
      this.halfLifeSamples = finiteHalfLife;
      this.decay = rawDecay;
      this.invDecay = 1 / rawDecay;
    } else {
      this.halfLifeSamples = 0;
      this.decay = 1;
      this.invDecay = 1;
    }
  }
  private recomputeBlockWeight(block: SortedBlock): void {
    if (this.halfLifeSamples === 0) { block.relWeightSum = 0; block.removals = 0; return; }
    let sum = 0;
    const rws = block.rws;
    for (let i = 0; i < rws.length; i++) sum += rws[i]!;
    block.relWeightSum = sum;
    block.removals = 0;
  }
  private rebase(newBaseSeq: number): void {
    this.baseSeq = newBaseSeq;
    this.curRelWeight = 1;
    for (let bi = 0; bi < this.blocks.length; bi++) {
      const block = this.blocks[bi]!;
      const seqs = block.seqs, rws = block.rws;
      let sum = 0;
      for (let i = 0; i < seqs.length; i++) {
        const rw = Math.pow(this.decay, newBaseSeq - seqs[i]!);
        rws[i] = rw;
        sum += rw;
      }
      block.relWeightSum = sum;
      block.removals = 0;
    }
  }
  private findBlock(value: number, seq: number): number {
    let lo = 0, hi = this.blocks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const b = this.blocks[mid]!;
      const lastIdx = b.vals.length - 1;
      const lastVal = b.vals[lastIdx]!;
      if (lastVal < value || (lastVal === value && b.seqs[lastIdx]! < seq)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  private insertBlock(value: number, seq: number): void {
    let rw = 0;
    if (this.halfLifeSamples > 0) {
      const diff = seq - this.baseSeq;
      if (diff === 0) {
        this.curRelWeight = 1;
      } else {
        // 每 1024 步直接用幂次对齐一次，消除连续乘法的漂移；仅超阈值时全表重基准。
        this.curRelWeight = (diff & 1023) === 0 ? Math.pow(this.invDecay, diff) : this.curRelWeight * this.invDecay;
        if (!Number.isFinite(this.curRelWeight) || this.curRelWeight > REBASE_WEIGHT_LIMIT) {
          this.rebase(seq);
        }
      }
      rw = this.curRelWeight;
    }
    if (this.blocks.length === 0) {
      this.blocks.push({ vals: [value], seqs: [seq], rws: [rw], relWeightSum: rw, removals: 0 });
      this.count = 1;
      return;
    }
    const bIdx = this.findBlock(value, seq);
    const block = this.blocks[bIdx]!;
    const vals = block.vals, seqs = block.seqs, rws = block.rws;
    let lo = 0, hi = vals.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const mv = vals[mid]!;
      if (mv < value || (mv === value && seqs[mid]! < seq)) lo = mid + 1;
      else hi = mid;
    }
    vals.splice(lo, 0, value);
    seqs.splice(lo, 0, seq);
    rws.splice(lo, 0, rw);
    block.relWeightSum += rw;
    this.count++;
    if (vals.length > BLOCK_MAX) {
      const rightVals = vals.splice(BLOCK_SPLIT);
      const rightSeqs = seqs.splice(BLOCK_SPLIT);
      const rightRws = rws.splice(BLOCK_SPLIT);
      const rightBlock: SortedBlock = { vals: rightVals, seqs: rightSeqs, rws: rightRws, relWeightSum: 0, removals: 0 };
      this.recomputeBlockWeight(block);
      this.recomputeBlockWeight(rightBlock);
      this.blocks.splice(bIdx + 1, 0, rightBlock);
    }
  }
  private removeBlock(value: number, seq: number): void {
    if (this.blocks.length === 0) return;
    const bIdx = this.findBlock(value, seq);
    const block = this.blocks[bIdx]!;
    const vals = block.vals, seqs = block.seqs, rws = block.rws;
    let lo = 0, hi = vals.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const mv = vals[mid]!;
      if (mv < value || (mv === value && seqs[mid]! < seq)) lo = mid + 1;
      else hi = mid;
    }
    if (lo < vals.length && vals[lo] === value && seqs[lo] === seq) {
      const removedRw = rws[lo]!;
      vals.splice(lo, 1);
      seqs.splice(lo, 1);
      rws.splice(lo, 1);
      this.count--;
      if (vals.length === 0) {
        this.blocks.splice(bIdx, 1);
      } else if (this.halfLifeSamples > 0) {
        block.relWeightSum -= removedRw;
        block.removals++;
        if (block.removals >= 64 || block.relWeightSum < 0) this.recomputeBlockWeight(block);
      }
    }
  }
  private valueAt(index: number): number {
    let rem = index;
    for (let bi = 0; bi < this.blocks.length; bi++) {
      const vals = this.blocks[bi]!.vals;
      if (rem < vals.length) return vals[rem]!;
      rem -= vals.length;
    }
    const last = this.blocks[this.blocks.length - 1]!.vals;
    return last[last.length - 1]!;
  }
  private unweightedQuantile(q: number): number | null {
    if (!this.count) return null;
    const pos = (this.count - 1) * q, lower = Math.floor(pos), upper = Math.ceil(pos);
    const vLow = this.valueAt(lower);
    if (lower === upper) return vLow;
    const vHigh = this.valueAt(upper);
    return vLow + (vHigh - vLow) * (pos - lower);
  }
  private locateCenter(center: number): { lb: number; li: number; rb: number; ri: number } {
    let lo = 0, hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const vals = this.blocks[mid]!.vals;
      if (vals[vals.length - 1]! < center) lo = mid + 1;
      else hi = mid;
    }
    let rb = lo, ri = 0;
    if (rb < this.blocks.length) {
      const vals = this.blocks[rb]!.vals;
      let a = 0, b = vals.length;
      while (a < b) {
        const m = (a + b) >>> 1;
        if (vals[m]! < center) a = m + 1;
        else b = m;
      }
      ri = a;
      if (ri >= vals.length) { rb++; ri = 0; }
    }
    let lb = rb, li = ri - 1;
    if (li < 0) {
      lb--;
      li = lb >= 0 ? this.blocks[lb]!.vals.length - 1 : -1;
    }
    return { lb, li, rb, ri };
  }
  private unweightedSigma(center: number): number | null {
    const n = this.count;
    if (n < 2) return null;
    const pos = (n - 1) * 0.5, lower = Math.floor(pos), upper = Math.ceil(pos);
    let { lb, li, rb, ri } = this.locateCenter(center);
    let dLow = 0, dHigh = 0;
    for (let k = 0; k <= upper; k++) {
      const dLeft = lb >= 0 ? center - this.blocks[lb]!.vals[li]! : Infinity;
      const dRight = rb < this.blocks.length ? this.blocks[rb]!.vals[ri]! - center : Infinity;
      let d: number;
      if (dLeft <= dRight) {
        d = dLeft;
        li--;
        if (li < 0) { lb--; li = lb >= 0 ? this.blocks[lb]!.vals.length - 1 : -1; }
      } else {
        d = dRight;
        ri++;
        if (ri >= this.blocks[rb]!.vals.length) { rb++; ri = 0; }
      }
      if (k === lower) dLow = d;
      if (k === upper) dHigh = d;
    }
    const mad = dLow + (dHigh - dLow) * (pos - lower);
    return Math.max(0.5, mad * MAD_SCALE);
  }
  push(time: number, value: number): void {
    if (!Number.isFinite(time) || !Number.isFinite(value)) return;
    const seq = this.nextSeq++;
    this.times.push(time); this.values.push(value); this.seqs.push(seq);
    this.insertBlock(value, seq);
    this.cachedMedian = null;
    if (++this.pushes % DISPERSION_EVERY === 0) this.cachedSigma = null;
    this.evict(time, true);
  }
  evict(now: number, fromPush = false): void {
    const cutoff = now - this.windowMs;
    let evicted = 0;
    while (this.head < this.times.length && this.times[this.head]! < cutoff) {
      this.removeBlock(this.values[this.head]!, this.seqs[this.head]!);
      this.head++;
      evicted++;
    }
    if (evicted > 0) {
      this.cachedMedian = null;
      if (evicted > 1 || !fromPush || this.count < 2) this.cachedSigma = null;
    }
    if (this.head > 256 && this.head * 2 > this.times.length) {
      this.times.splice(0, this.head);
      this.values.splice(0, this.head);
      this.seqs.splice(0, this.head);
      this.head = 0;
    }
  }
  get size(): number { return this.count; }
  get oldest(): number | null { return this.head < this.times.length ? this.times[this.head]! : null; }
  private weightedQuantile(q: number): number | null {
    const n = this.count;
    if (!n) return null;
    if (n === 1) return this.blocks[0]!.vals[0]!;
    let totalRel = 0;
    for (let bi = 0; bi < this.blocks.length; bi++) totalRel += this.blocks[bi]!.relWeightSum;
    const target = totalRel * q;
    let cum = 0, prevMid = 0, prevVal = 0, seen = false;
    const lastBlock = this.blocks[this.blocks.length - 1]!;
    let lastVal = lastBlock.vals[lastBlock.vals.length - 1]!;
    for (let bi = 0; bi < this.blocks.length; bi++) {
      const block = this.blocks[bi]!;
      const bWeight = block.relWeightSum;
      if (bi + 1 < this.blocks.length && cum + bWeight * (1 + 1e-12) < target) {
        const bVals = block.vals, bRws = block.rws;
        for (let k = bVals.length - 1; k >= 0; k--) {
          const w = bRws[k]!;
          if (w > 0) {
            prevVal = bVals[k]!;
            prevMid = (cum + bWeight) - 0.5 * w;
            seen = true;
            break;
          }
        }
        cum += bWeight;
        continue;
      }
      const bVals = block.vals, bRws = block.rws;
      for (let i = 0; i < bVals.length; i++) {
        const w = bRws[i]!;
        if (w <= 0) continue;
        const val = bVals[i]!;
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
    }
    return lastVal;
  }
  private weightedSigma(center: number): number | null {
    const n = this.count;
    if (n < 2) return null;
    let totalRel = 0;
    for (let bi = 0; bi < this.blocks.length; bi++) totalRel += this.blocks[bi]!.relWeightSum;
    const target = totalRel * 0.5;
    let { lb, li, rb, ri } = this.locateCenter(center);
    let cum = 0, prevMid = 0, prevDist = 0, seen = false, mad = 0;
    while (lb >= 0 || rb < this.blocks.length) {
      const lBlock = lb >= 0 ? this.blocks[lb]! : null;
      const rBlock = rb < this.blocks.length ? this.blocks[rb]! : null;
      const dLeft = lBlock !== null ? center - lBlock.vals[li]! : Infinity;
      const dRight = rBlock !== null ? rBlock.vals[ri]! - center : Infinity;
      let d: number, w: number;
      if (dLeft < dRight || (dLeft === dRight && lBlock!.seqs[li]! >= rBlock!.seqs[ri]!)) {
        d = dLeft; w = lBlock!.rws[li]!;
        li--;
        if (li < 0) { lb--; li = lb >= 0 ? this.blocks[lb]!.vals.length - 1 : -1; }
      } else {
        d = dRight; w = rBlock!.rws[ri]!;
        ri++;
        if (ri >= rBlock!.vals.length) { rb++; ri = 0; }
      }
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
    if (this.halfLifeSamples === 0) return this.unweightedQuantile(0.5);
    if (this.cachedMedian === null) this.cachedMedian = this.weightedQuantile(0.5);
    return this.cachedMedian;
  }
  quantile(q: number): number | null {
    return this.halfLifeSamples === 0 ? this.unweightedQuantile(q) : this.weightedQuantile(q);
  }
  /** 稳健标准差：MAD × 1.4826，下限 0.5 基点（价差长时间不动时避免除以零）。 */
  sigma(): number | null {
    if (this.count < 2) return null;
    if (this.cachedSigma === null) {
      const center = this.median()!;
      this.cachedSigma = this.halfLifeSamples > 0 ? this.weightedSigma(center) : this.unweightedSigma(center);
    }
    return this.cachedSigma;
  }
  snapshot(): SerializedRollingWindow {
    const head = this.head;
    return {
      times: head > 0 ? this.times.slice(head) : [...this.times],
      values: head > 0 ? this.values.slice(head) : [...this.values],
      seqs: head > 0 ? this.seqs.slice(head) : [...this.seqs],
      head: 0,
      nextSeq: this.nextSeq,
      blocks: this.blocks.map(block => ({
        vals: [...block.vals],
        seqs: [...block.seqs],
        rws: [...block.rws],
        relWeightSum: block.relWeightSum,
        removals: block.removals,
      })),
      count: this.count,
      baseSeq: this.baseSeq,
      curRelWeight: this.curRelWeight,
      pushes: this.pushes,
      cachedMedian: this.cachedMedian,
      cachedSigma: this.cachedSigma,
      windowMs: this.windowMs,
      halfLifeSamples: this.halfLifeSamples,
      decay: this.decay,
      invDecay: this.invDecay,
    };
  }
  static fromSnapshot(state: SerializedRollingWindow): RollingWindow {
    const window = new RollingWindow(state.windowMs, state.halfLifeSamples);
    const start = state.head > 0 ? state.head : 0;
    for (let i = start; i < state.times.length; i++) window.times.push(state.times[i]!);
    for (let i = start; i < state.values.length; i++) window.values.push(state.values[i]!);
    for (let i = start; i < state.seqs.length; i++) window.seqs.push(state.seqs[i]!);
    window.head = 0;
    window.nextSeq = state.nextSeq;
    for (let i = 0; i < state.blocks.length; i++) {
      const block = state.blocks[i]!;
      window.blocks.push({
        vals: [...block.vals],
        seqs: [...block.seqs],
        rws: [...block.rws],
        relWeightSum: block.relWeightSum,
        removals: block.removals,
      });
    }
    window.count = state.count;
    window.baseSeq = state.baseSeq;
    window.curRelWeight = state.curRelWeight;
    window.pushes = state.pushes;
    window.cachedMedian = state.cachedMedian;
    window.cachedSigma = state.cachedSigma;
    window.decay = state.decay;
    window.invDecay = state.invDecay;
    return window;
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
  private all: RollingWindow;
  private l2All: RollingWindow;
  readonly kind: AssetKind;
  private readonly minSamples: number;
  private readonly minGapMs: number;
  private last = -Infinity;
  /** minGapMs：两次计入基线的最短间隔。两腿都是行情流的配对每 5 秒或 20 秒采一次，按约一分钟抽一个，最少样本数与有 Var 的配对同样是「分钟」。 */
  constructor(kind: AssetKind, windowMs: number, minSamples: number, minGapMs = 0, halfLifeSamples = baselineHalfLifeSamples(windowMs)) {
    this.kind = kind; this.minSamples = minSamples; this.minGapMs = minGapMs;
    this.all = new RollingWindow(windowMs, halfLifeSamples);
    const l2WindowMs = Math.max(windowMs, L2_BASELINE_WINDOW_MS);
    this.l2All = new RollingWindow(l2WindowMs, l2BaselineHalfLifeSamples(l2WindowMs));
    for (const regime of regimesOf(kind)) if (regime !== 'all') this.windows.set(regime, new RollingWindow(windowMs, halfLifeSamples));
  }
  /** 返回这条有没有计入：基差算不出，或离上一条计入的不足 minGapMs 时不计。 */
  push(sample: BaselinePoint): boolean {
    const value = midBasis(sample);
    if (!Number.isFinite(value)) return false;
    // 墙钟向后回拨时重置 last，防止回拨窗口内拒绝一切新样本（L100）。
    if (sample.t < this.last) this.last = -Infinity;
    if (sample.t - this.last < this.minGapMs) return false;
    this.last = sample.t;
    this.all.push(sample.t, value);
    this.l2All.push(sample.t, value);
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
  /** l2_band 专用 24/7 连续长周期中轴：不分美股时段避免跨盘跳变，采满 minSamples 起平滑过渡至 72h+ / 12h+ 半衰期稳态。 */
  valueForL2(now: number): Baseline | null {
    this.l2All.evict(now);
    if (this.l2All.size < this.minSamples) return null;
    return {
      regime: 'all',
      median: this.l2All.median()!,
      sigma: this.l2All.sigma()!,
      samples: this.l2All.size,
      since: this.l2All.oldest,
      fallback: false,
    };
  }
  snapshot(windowMs: number): SerializedBaselineTracker {
    const windows: Array<[Regime, SerializedRollingWindow]> = [];
    for (const [regime, win] of this.windows) {
      windows.push([regime, win.snapshot()]);
    }
    return {
      kind: this.kind,
      windowMs,
      minSamples: this.minSamples,
      minGapMs: this.minGapMs,
      last: this.last,
      all: this.all.snapshot(),
      l2All: this.l2All.snapshot(),
      windows,
    };
  }
  static fromSnapshot(state: SerializedBaselineTracker): BaselineTracker {
    const tracker = new BaselineTracker(
      state.kind,
      state.windowMs,
      state.minSamples,
      state.minGapMs,
      state.all.halfLifeSamples,
    );
    tracker.last = state.last;
    tracker.all = RollingWindow.fromSnapshot(state.all);
    tracker.l2All = RollingWindow.fromSnapshot(state.l2All);
    for (const [regime, winState] of state.windows) {
      if (!tracker.windows.has(regime)) {
        throw new Error(`BaselineTracker 目标结构不兼容：缺少时段 ${regime}`);
      }
      tracker.windows.set(regime, RollingWindow.fromSnapshot(winState));
    }
    return tracker;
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

function computeRegimeStats(
  regime: Regime,
  samples: readonly PriceSample[],
  entryBps: number,
  bucket: SizeBucket,
  startIdx: number,
  filterRegime: Regime | null,
): RegimeStats {
  const span = samples.length - startIdx;
  if (span > 0) ensureScratch(span);
  const rawMids = scratchRawMids;
  const vals = scratchVals;
  const devs = scratchDevs;
  const costs = scratchCosts;

  let vLen = 0, sum = 0;
  let sCount = 0;
  for (let i = startIdx; i < samples.length; i++) {
    const sample = samples[i]!;
    if (filterRegime !== null && sample.regime !== filterRegime) continue;
    const m = midBasis(sample);
    rawMids[sCount++] = m;
    if (Number.isFinite(m)) {
      vals[vLen++] = m;
      sum += m;
    }
  }

  let median: number | null = null;
  let p05: number | null = null, p25: number | null = null, p75: number | null = null, p95: number | null = null;
  if (vLen > 0) {
    if (vLen < 32) {
      const sub = vals.subarray(0, vLen);
      sub.sort();
      median = quantileTyped(sub, vLen, 0.5);
      p05 = quantileTyped(sub, vLen, 0.05);
      p25 = quantileTyped(sub, vLen, 0.25);
      p75 = quantileTyped(sub, vLen, 0.75);
      p95 = quantileTyped(sub, vLen, 0.95);
    } else {
      const q50 = selectQuantile(vals, 0, vLen - 1, vLen, 0.5);
      median = q50.value;
      const q25 = selectQuantile(vals, 0, q50.lower, vLen, 0.25);
      p25 = q25.value;
      p05 = selectQuantile(vals, 0, q25.lower, vLen, 0.05).value;
      const q75 = selectQuantile(vals, q50.lower, vLen - 1, vLen, 0.75);
      p75 = q75.value;
      p95 = selectQuantile(vals, q75.lower, vLen - 1, vLen, 0.95).value;
    }
  }

  const mean = vLen ? sum / vLen : null;
  let sqSum = 0;
  if (mean !== null && median !== null) {
    for (let i = 0; i < vLen; i++) {
      const v = vals[i]!;
      const dm = v - mean;
      sqSum += dm * dm;
      devs[i] = Math.abs(v - median);
    }
  }
  const std = mean !== null && vLen > 1 ? Math.sqrt(sqSum / (vLen - 1)) : null;

  let sigma: number | null = null;
  let deviation75: number | null = null, deviation90: number | null = null, deviation95: number | null = null;
  if (median !== null && vLen > 0) {
    if (vLen < 32) {
      const sub = devs.subarray(0, vLen);
      sub.sort();
      if (vLen >= 2) sigma = Math.max(0.5, quantileTyped(sub, vLen, 0.5)! * MAD_SCALE);
      deviation75 = quantileTyped(sub, vLen, 0.75);
      deviation90 = quantileTyped(sub, vLen, 0.90);
      deviation95 = quantileTyped(sub, vLen, 0.95);
    } else {
      const d50 = selectQuantile(devs, 0, vLen - 1, vLen, 0.5);
      sigma = Math.max(0.5, d50.value * MAD_SCALE);
      const d75 = selectQuantile(devs, d50.lower, vLen - 1, vLen, 0.75);
      deviation75 = d75.value;
      const d90 = selectQuantile(devs, d75.lower, vLen - 1, vLen, 0.90);
      deviation90 = d90.value;
      deviation95 = selectQuantile(devs, d90.lower, vLen - 1, vLen, 0.95).value;
    }
  }

  let cLen = 0, opportunities = 0, priced = 0;
  let sxy = 0, sxx = 0, pairs = 0, crossings = 0, spanMs = 0, gapSum = 0;
  let prevTime = -Infinity, prevMid = NaN, hasPrev = false;
  let mIdx = 0;
  for (let i = startIdx; i < samples.length; i++) {
    const sample = samples[i]!;
    if (filterRegime !== null && sample.regime !== filterRegime) continue;
    const m = rawMids[mIdx++]!;
    if (readSpreadBounds(sample, bucket, spreadBoundsBuf)) {
      const sellA = spreadBoundsBuf[0]!, buyA = spreadBoundsBuf[1]!;
      priced++;
      costs[cLen++] = buyA - sellA;
      if (median !== null && (sellA - median >= entryBps || median - buyA >= entryBps)) opportunities++;
    }
    if (median !== null) {
      if (!Number.isFinite(m)) {
        hasPrev = false;
      } else {
        if (hasPrev) {
          const gap = sample.t - prevTime;
          if (gap > 0 && gap <= CONTIGUOUS_MS) {
            const x0 = prevMid - median, x1 = m - median;
            sxy += x0 * x1; sxx += x0 * x0; pairs++; gapSum += gap; spanMs += gap;
            if (x0 !== 0 && x1 !== 0 && Math.sign(x0) !== Math.sign(x1)) crossings++;
          }
        }
        prevTime = sample.t;
        prevMid = m;
        hasPrev = true;
      }
    }
  }

  let costMedian: number | null = null;
  if (cLen > 0) {
    if (cLen < 32) {
      const sub = costs.subarray(0, cLen);
      sub.sort();
      costMedian = quantileTyped(sub, cLen, 0.5);
    } else {
      costMedian = selectQuantile(costs, 0, cLen - 1, cLen, 0.5).value;
    }
  }

  let halfLifeMin: number | null = null;
  if (pairs >= 30 && sxx > 0) {
    const phi = sxy / sxx, stepMin = gapSum / pairs / 60_000;
    if (phi > 0 && phi < 1) halfLifeMin = -Math.log(2) / Math.log(phi) * stepMin;
  }
  return {
    regime, samples: vLen, median, mean, sigma, std,
    p05, p25, p75, p95,
    costMedian, halfLifeMin,
    crossingsPerDay: spanMs >= 3_600_000 ? crossings / (spanMs / 86_400_000) : null,
    opportunityShare: priced ? opportunities / priced : null,
    deviation75, deviation90, deviation95,
  };
}

export function regimeStats(regime: Regime, samples: readonly PriceSample[], entryBps: number, bucket: SizeBucket = '1k'): RegimeStats {
  return computeRegimeStats(regime, samples, entryBps, bucket, 0, null);
}

/** 仅计算当前时段与全天（all）统计，避免自适应回测与演化循环重复计算未使用的其他时段。 */
export function targetRegimeStats(
  kind: AssetKind,
  samples: readonly PriceSample[],
  entryBps: number,
  bucket: SizeBucket,
  targetRegime: Regime,
  startIdx = 0,
): { regimeStats: RegimeStats | null; allStats: RegimeStats } {
  const allStats = computeRegimeStats('all', samples, entryBps, bucket, startIdx, null);
  if (targetRegime === 'all') return { regimeStats: allStats, allStats };
  const groups = regimesOf(kind);
  if (!groups.includes(targetRegime)) return { regimeStats: null, allStats };
  return {
    regimeStats: computeRegimeStats(targetRegime, samples, entryBps, bucket, startIdx, targetRegime),
    allStats,
  };
}

/** 一个标的在各时段与全天的统计；全天排在最后。 */
export function symbolStats(kind: AssetKind, samples: readonly PriceSample[], entryBps: number, bucket: SizeBucket = '1k'): RegimeStats[] {
  const groups = regimesOf(kind);
  const result: RegimeStats[] = [];
  for (const regime of groups) {
    if (regime !== 'all') result.push(computeRegimeStats(regime, samples, entryBps, bucket, 0, regime));
  }
  result.push(computeRegimeStats('all', samples, entryBps, bucket, 0, null));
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
