// 预测型 Entropy ALO 挂单核心信号与报价模型（docs/dexspread.md 第 66.3 节，纯函数，无 I/O）：
// - Binance 微价格、一档失衡、短窗/长窗动量与 Cont-Kukanov-Stoikov 一档 OFI；
// - Entropy / Lighter 前 3 档 L2 深度倾斜与时间衰减 EWMA 真假基差拆分；
// - 固定手数（L208/L210）沿 Lighter L2 深度核算买卖 VWAP；
// - Hyperliquid 5 位有效数字 + priceDecimals 方向性取整与严格 Post-Only（ALO）不穿盘定挂；
// - 毒流保护撤单（立即触发，不受 minQuoteLifeMs 防抖节流）与常规改价防抖。
import type { TimedTopQuote } from './binance-scalp-feed.ts';
import type { DepthSnapshot } from './feeds.ts';
import type { MakerOrderRole, MakerPairParams, MakerSide } from './maker-types.ts';
import { IDENTITY_MAX_GAP_BPS, type MarketSpec } from './model.ts';
import { floorTo, roundHyperliquidPrice } from './plan.ts';

export interface BinanceTickSample {
  at: number;
  bid: number;
  ask: number;
  bidQty: number;
  askQty: number;
  micro: number;
  imb: number;
  ofiDelta: number;
  depthVol: number;
}

export interface BinanceFeatureSnapshot {
  at: number;
  src: number | null;
  bid: number;
  ask: number;
  microB: number;
  imbB: number;
  velShortBps: number;
  velLongBps: number;
  ofiScore: number;
}

const BINANCE_RING_LIMIT = 2048;
const BINANCE_RING_MASK = BINANCE_RING_LIMIT - 1;
const BINANCE_RING_MAX_AGE_MS = 20_000;
const DEFAULT_SHORT_WINDOW_MS = 300;
const DEFAULT_LONG_WINDOW_MS = 1_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5_000;

/** 单个 Binance 标的的零分配 TypedArray 环形领先特征窗口（O(1) 均摊推进 OFI、microB 与双窗动量）。 */
export class BinanceLeadTracker {
  private readonly atBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly bidBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly askBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly bidQtyBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly askQtyBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly microBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly imbBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly ofiBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly depthBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly prefOfiBuf = new Float64Array(BINANCE_RING_LIMIT);
  private readonly prefDepthBuf = new Float64Array(BINANCE_RING_LIMIT);
  private head = 0;
  private tail = 0;
  private cumOfi = 0;
  private cumDepth = 0;
  private sLower = 0;
  private sUpper = 0;
  private lLower = 0;
  private lUpper = 0;
  private qShortStart = -Infinity;
  private qLongStart = -Infinity;
  private qSLo = 0;
  private qSUp = 0;
  private qLLo = 0;
  private qLUp = 0;
  private winOfi = 0;
  private winDepth = 0;
  private driftCounter = 0;
  private latestSrc: number | null = null;

  private reanchorPrefixSums(): void {
    let cOfi = 0;
    let cDepth = 0;
    for (let k = this.head; k < this.tail; k++) {
      const ks = k & BINANCE_RING_MASK;
      cOfi += this.ofiBuf[ks]!;
      cDepth += this.depthBuf[ks]!;
      this.prefOfiBuf[ks] = cOfi;
      this.prefDepthBuf[ks] = cDepth;
    }
    this.cumOfi = cOfi;
    this.cumDepth = cDepth;
  }

  push(quote: TimedTopQuote): BinanceFeatureSnapshot | null {
    const { bid, ask, at } = quote;
    if (!(Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid && Number.isFinite(at))) {
      return null;
    }
    const hasPrev = this.tail > this.head;
    if (hasPrev) {
      const prevSlot = (this.tail - 1) & BINANCE_RING_MASK;
      const prevAt = this.atBuf[prevSlot]!;
      if (at < prevAt) return this.snapshot(prevAt);
    }

    const rawBidQty = quote.bidQty;
    const rawAskQty = quote.askQty;
    const bidQty = typeof rawBidQty === 'number' && Number.isFinite(rawBidQty) && rawBidQty >= 0 ? rawBidQty : 1;
    const askQty = typeof rawAskQty === 'number' && Number.isFinite(rawAskQty) && rawAskQty >= 0 ? rawAskQty : 1;
    const totalQty = bidQty + askQty;
    const micro = totalQty > 0 && Number.isFinite(totalQty) ? (bid * askQty + ask * bidQty) / totalQty : (bid + ask) * 0.5;
    const imb = totalQty > 0 ? (bidQty - askQty) / totalQty : 0;

    let ofiDelta = 0;
    if (hasPrev) {
      const prevSlot = (this.tail - 1) & BINANCE_RING_MASK;
      const prevBid = this.bidBuf[prevSlot]!;
      const prevAsk = this.askBuf[prevSlot]!;
      const prevBidQty = this.bidQtyBuf[prevSlot]!;
      const prevAskQty = this.askQtyBuf[prevSlot]!;
      const eBid = bid > prevBid ? bidQty : bid === prevBid ? bidQty - prevBidQty : -prevBidQty;
      const eAsk = ask < prevAsk ? askQty : ask === prevAsk ? askQty - prevAskQty : -prevAskQty;
      ofiDelta = eBid - eAsk;
    }

    if (typeof quote.src === 'number' && Number.isFinite(quote.src)) {
      this.latestSrc = quote.src;
    }

    const cutoff = at - BINANCE_RING_MAX_AGE_MS;
    while (
      this.tail - this.head >= BINANCE_RING_LIMIT
      || (this.tail - this.head >= 1 && this.atBuf[this.head & BINANCE_RING_MASK]! < cutoff)
    ) {
      if (this.head >= this.sLower) {
        const hSlot = this.head & BINANCE_RING_MASK;
        this.winOfi -= this.ofiBuf[hSlot]!;
        this.winDepth -= this.depthBuf[hSlot]!;
        this.sLower = this.head + 1;
      }
      this.head++;
    }

    const slot = this.tail & BINANCE_RING_MASK;
    this.atBuf[slot] = at;
    this.bidBuf[slot] = bid;
    this.askBuf[slot] = ask;
    this.bidQtyBuf[slot] = bidQty;
    this.askQtyBuf[slot] = askQty;
    this.microBuf[slot] = micro;
    this.imbBuf[slot] = imb;
    this.ofiBuf[slot] = ofiDelta;
    this.depthBuf[slot] = totalQty;
    this.cumOfi += ofiDelta;
    this.cumDepth += totalQty;
    this.prefOfiBuf[slot] = this.cumOfi;
    this.prefDepthBuf[slot] = this.cumDepth;
    this.tail++;

    this.winOfi += ofiDelta;
    this.winDepth += totalQty;

    const shortStart = at - DEFAULT_SHORT_WINDOW_MS;
    const longStart = at - DEFAULT_LONG_WINDOW_MS;
    while (this.sLower < this.tail && this.atBuf[this.sLower & BINANCE_RING_MASK]! < shortStart) {
      const sSlot = this.sLower & BINANCE_RING_MASK;
      this.winOfi -= this.ofiBuf[sSlot]!;
      this.winDepth -= this.depthBuf[sSlot]!;
      this.sLower++;
    }

    if (this.sLower === this.tail - 1) {
      this.winOfi = ofiDelta;
      this.winDepth = totalQty;
    }
    if ((++this.driftCounter & 0x3fff) === 0) {
      this.reanchorPrefixSums();
      if (this.sLower >= this.tail) {
        this.winOfi = 0;
        this.winDepth = 0;
      } else if (this.sLower <= this.head) {
        const hSlot = this.head & BINANCE_RING_MASK;
        this.winOfi = this.cumOfi - (this.prefOfiBuf[hSlot]! - this.ofiBuf[hSlot]!);
        this.winDepth = this.cumDepth - (this.prefDepthBuf[hSlot]! - this.depthBuf[hSlot]!);
      } else {
        const prevSlot = (this.sLower - 1) & BINANCE_RING_MASK;
        this.winOfi = this.cumOfi - this.prefOfiBuf[prevSlot]!;
        this.winDepth = this.cumDepth - this.prefDepthBuf[prevSlot]!;
      }
    }

    if (this.sUpper < this.sLower) this.sUpper = this.sLower;
    while (this.sUpper < this.tail && this.atBuf[this.sUpper & BINANCE_RING_MASK]! <= shortStart) {
      this.sUpper++;
    }
    if (this.lLower < this.head) this.lLower = this.head;
    while (this.lLower < this.tail && this.atBuf[this.lLower & BINANCE_RING_MASK]! < longStart) {
      this.lLower++;
    }
    if (this.lUpper < this.lLower) this.lUpper = this.lLower;
    while (this.lUpper < this.tail && this.atBuf[this.lUpper & BINANCE_RING_MASK]! <= longStart) {
      this.lUpper++;
    }

    const shortRefIdx = this.sUpper > this.head ? this.sUpper - 1 : this.head;
    const longRefIdx = this.lLower > this.head ? this.lLower - 1 : (this.lUpper > this.head ? this.lUpper - 1 : this.head);
    const shortMicro = this.microBuf[shortRefIdx & BINANCE_RING_MASK]!;
    const longMicro = this.microBuf[longRefIdx & BINANCE_RING_MASK]!;
    const velShortBps = shortMicro > 0 ? ((micro - shortMicro) / shortMicro) * 10_000 : 0;
    const velLongBps = longMicro > 0 ? ((micro - longMicro) / longMicro) * 10_000 : 0;
    const shortTransitions = this.tail - Math.max(this.head + 1, this.sLower);
    const sampleScale = Math.min(1, shortTransitions * 0.25);
    const ofiScore = this.winDepth > 0 ? Math.max(-1, Math.min(1, (this.winOfi / this.winDepth) * sampleScale)) : 0;

    return {
      at,
      src: this.latestSrc,
      bid,
      ask,
      microB: micro,
      imbB: imb,
      velShortBps,
      velLongBps,
      ofiScore,
    };
  }

  private lowerBoundRing(target: number): number {
    let lo = this.head;
    let hi = this.tail;
    while (lo < hi) {
      const mid = lo + ((hi - lo) >> 1);
      if (this.atBuf[mid & BINANCE_RING_MASK]! < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private upperBoundRing(target: number): number {
    let lo = this.head;
    let hi = this.tail;
    while (lo < hi) {
      const mid = lo + ((hi - lo) >> 1);
      if (this.atBuf[mid & BINANCE_RING_MASK]! <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  snapshot(nowMs: number, shortWindowMs = DEFAULT_SHORT_WINDOW_MS, longWindowMs = DEFAULT_LONG_WINDOW_MS): BinanceFeatureSnapshot | null {
    if (this.tail <= this.head) return null;
    const lastIdx = this.tail - 1;
    const lastSlot = lastIdx & BINANCE_RING_MASK;
    const latestAt = this.atBuf[lastSlot]!;
    const latestMicro = this.microBuf[lastSlot]!;
    const shortStart = nowMs - shortWindowMs;
    const longStart = nowMs - longWindowMs;

    if (nowMs === latestAt && shortWindowMs === DEFAULT_SHORT_WINDOW_MS && longWindowMs === DEFAULT_LONG_WINDOW_MS) {
      const shortRefIdx = this.sUpper > this.head ? this.sUpper - 1 : this.head;
      const longRefIdx = this.lLower > this.head ? this.lLower - 1 : (this.lUpper > this.head ? this.lUpper - 1 : this.head);
      const shortMicro = this.microBuf[shortRefIdx & BINANCE_RING_MASK]!;
      const longMicro = this.microBuf[longRefIdx & BINANCE_RING_MASK]!;
      const velShortBps = shortMicro > 0 ? ((latestMicro - shortMicro) / shortMicro) * 10_000 : 0;
      const velLongBps = longMicro > 0 ? ((latestMicro - longMicro) / longMicro) * 10_000 : 0;
      const shortTransitions = this.tail - Math.max(this.head + 1, this.sLower);
      const sampleScale = Math.min(1, shortTransitions * 0.25);
      const ofiScore = this.winDepth > 0 ? Math.max(-1, Math.min(1, (this.winOfi / this.winDepth) * sampleScale)) : 0;
      return {
        at: latestAt,
        src: this.latestSrc,
        bid: this.bidBuf[lastSlot]!,
        ask: this.askBuf[lastSlot]!,
        microB: latestMicro,
        imbB: this.imbBuf[lastSlot]!,
        velShortBps,
        velLongBps,
        ofiScore,
      };
    }

    let shortRefSlot = lastSlot;
    let longRefSlot = lastSlot;
    let sumOfi = 0;
    let sumDepth = 0;
    let shortTransitions = 0;

    if (shortStart >= longStart) {
      let sLo: number;
      if (shortStart >= this.qShortStart) {
        sLo = this.qSLo > this.head ? this.qSLo : this.head;
        while (sLo < this.tail && this.atBuf[sLo & BINANCE_RING_MASK]! < shortStart) sLo++;
      } else {
        sLo = this.lowerBoundRing(shortStart);
      }
      let sUp: number;
      if (sLo >= this.tail || this.atBuf[sLo & BINANCE_RING_MASK]! > shortStart) {
        sUp = sLo;
      } else if (shortStart >= this.qShortStart) {
        sUp = this.qSUp > sLo ? this.qSUp : sLo + 1;
        while (sUp < this.tail && this.atBuf[sUp & BINANCE_RING_MASK]! <= shortStart) sUp++;
      } else {
        sUp = this.upperBoundRing(shortStart);
      }
      this.qShortStart = shortStart;
      this.qSLo = sLo;
      this.qSUp = sUp;

      if (sLo < this.tail) {
        const shortRefIdx = sUp > this.head ? sUp - 1 : this.head;
        shortRefSlot = shortRefIdx & BINANCE_RING_MASK;
        shortTransitions = this.tail - Math.max(this.head + 1, sLo);
        if (sLo === this.sLower) {
          sumOfi = this.winOfi;
          sumDepth = this.winDepth;
        } else if (sLo <= this.head) {
          const hSlot = this.head & BINANCE_RING_MASK;
          sumOfi = this.cumOfi - (this.prefOfiBuf[hSlot]! - this.ofiBuf[hSlot]!);
          sumDepth = this.cumDepth - (this.prefDepthBuf[hSlot]! - this.depthBuf[hSlot]!);
        } else {
          const prevSlot = (sLo - 1) & BINANCE_RING_MASK;
          sumOfi = this.cumOfi - this.prefOfiBuf[prevSlot]!;
          sumDepth = this.cumDepth - this.prefDepthBuf[prevSlot]!;
        }
      }
      if (latestAt >= longStart) {
        let lLo: number;
        if (longStart >= this.qLongStart) {
          lLo = this.qLLo > this.head ? this.qLLo : this.head;
          while (lLo < this.tail && this.atBuf[lLo & BINANCE_RING_MASK]! < longStart) lLo++;
        } else {
          lLo = this.lowerBoundRing(longStart);
        }
        if (lLo > this.head) {
          this.qLUp = lLo;
          longRefSlot = (lLo - 1) & BINANCE_RING_MASK;
        } else if (this.atBuf[this.head & BINANCE_RING_MASK]! > longStart) {
          this.qLUp = this.head;
          longRefSlot = this.head & BINANCE_RING_MASK;
        } else {
          let lUp: number;
          if (longStart >= this.qLongStart && this.qLUp > this.head) {
            lUp = this.qLUp;
            while (lUp < this.tail && this.atBuf[lUp & BINANCE_RING_MASK]! <= longStart) lUp++;
          } else {
            lUp = this.upperBoundRing(longStart);
          }
          this.qLUp = lUp;
          const longRefIdx = lUp > this.head ? lUp - 1 : this.head;
          longRefSlot = longRefIdx & BINANCE_RING_MASK;
        }
        this.qLongStart = longStart;
        this.qLLo = lLo;
      }
    } else {
      let shortPredSlot = -1;
      let longPredSlot = -1;
      for (let k = lastIdx; k >= this.head; k--) {
        const ks = k & BINANCE_RING_MASK;
        const itemAt = this.atBuf[ks]!;
        if (itemAt >= shortStart) {
          shortRefSlot = ks;
          if (itemAt === shortStart && shortPredSlot < 0) shortPredSlot = ks;
          sumOfi += this.ofiBuf[ks]!;
          sumDepth += this.depthBuf[ks]!;
          if (k > this.head) shortTransitions++;
        } else if (shortPredSlot < 0) {
          shortPredSlot = ks;
        }
        if (itemAt >= longStart) {
          longRefSlot = ks;
          if (itemAt === longStart && longPredSlot < 0) longPredSlot = ks;
        } else {
          longPredSlot = ks;
          break;
        }
      }
      if (latestAt >= shortStart && shortPredSlot >= 0) shortRefSlot = shortPredSlot;
      if (latestAt >= longStart && longPredSlot >= 0) longRefSlot = longPredSlot;
    }

    const shortMicro = this.microBuf[shortRefSlot]!;
    const longMicro = this.microBuf[longRefSlot]!;
    const velShortBps = shortMicro > 0 ? ((latestMicro - shortMicro) / shortMicro) * 10_000 : 0;
    const velLongBps = longMicro > 0 ? ((latestMicro - longMicro) / longMicro) * 10_000 : 0;
    const sampleScale = Math.min(1, shortTransitions * 0.25);
    const ofiScore = sumDepth > 0 ? Math.max(-1, Math.min(1, (sumOfi / sumDepth) * sampleScale)) : 0;

    return {
      at: latestAt,
      src: this.latestSrc,
      bid: this.bidBuf[lastSlot]!,
      ask: this.askBuf[lastSlot]!,
      microB: latestMicro,
      imbB: this.imbBuf[lastSlot]!,
      velShortBps,
      velLongBps,
      ofiScore,
    };
  }

  clear(): void {
    this.head = 0;
    this.tail = 0;
    this.cumOfi = 0;
    this.cumDepth = 0;
    this.sLower = 0;
    this.sUpper = 0;
    this.lLower = 0;
    this.lUpper = 0;
    this.qShortStart = -Infinity;
    this.qLongStart = -Infinity;
    this.qSLo = 0;
    this.qSUp = 0;
    this.qLLo = 0;
    this.qLUp = 0;
    this.winOfi = 0;
    this.winDepth = 0;
    this.driftCounter = 0;
    this.latestSrc = null;
  }
}

export function computeMicroprice(bid: number, ask: number, bidQty: number, askQty: number): number {
  const denom = bidQty + askQty;
  if (!(denom > 0) || !Number.isFinite(denom)) return (bid + ask) / 2;
  return (bid * askQty + ask * bidQty) / denom;
}

function lowerBoundSamples(samples: readonly BinanceTickSample[], target: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]!.at < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundSamples(samples: readonly BinanceTickSample[], target: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]!.at <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function computeBinanceFeatures(
  samples: readonly BinanceTickSample[],
  nowMs: number,
  src: number | null,
  shortWindowMs: number,
  longWindowMs: number,
): BinanceFeatureSnapshot | null {
  const n = samples.length;
  if (n === 0) return null;
  const latest = samples[n - 1]!;

  const shortStart = nowMs - shortWindowMs;
  const longStart = nowMs - longWindowMs;
  let shortRef = latest;
  let longRef = latest;
  let sumOfi = 0;
  let sumDepth = 0;
  let shortTransitions = 0;

  if (shortStart >= longStart) {
    const sLo = lowerBoundSamples(samples, shortStart);
    if (sLo < n) {
      const sUp = upperBoundSamples(samples, shortStart);
      shortRef = samples[sUp > 0 ? sUp - 1 : 0]!;
      shortTransitions = n - Math.max(1, sLo);
      for (let i = sLo; i < n; i++) {
        const item = samples[i]!;
        sumOfi += item.ofiDelta;
        sumDepth += item.depthVol;
      }
    }
    if (latest.at >= longStart) {
      const lLo = lowerBoundSamples(samples, longStart);
      if (lLo > 0) {
        longRef = samples[lLo - 1]!;
      } else {
        const lUp = upperBoundSamples(samples, longStart);
        longRef = samples[lUp > 0 ? lUp - 1 : 0]!;
      }
    }
  } else {
    let shortPredecessor: BinanceTickSample | null = null;
    let longPredecessor: BinanceTickSample | null = null;
    for (let i = n - 1; i >= 0; i--) {
      const item = samples[i]!;
      if (item.at >= shortStart) {
        shortRef = item;
        if (item.at === shortStart && shortPredecessor === null) shortPredecessor = item;
        sumOfi += item.ofiDelta;
        sumDepth += item.depthVol;
        if (i > 0) shortTransitions++;
      } else if (shortPredecessor === null) {
        shortPredecessor = item;
      }
      if (item.at >= longStart) {
        longRef = item;
        if (item.at === longStart && longPredecessor === null) longPredecessor = item;
      } else {
        longPredecessor = item;
        break;
      }
    }
    if (latest.at >= shortStart && shortPredecessor !== null) shortRef = shortPredecessor;
    if (latest.at >= longStart && longPredecessor !== null) longRef = longPredecessor;
  }

  const velShortBps = shortRef.micro > 0 ? ((latest.micro - shortRef.micro) / shortRef.micro) * 10_000 : 0;
  const velLongBps = longRef.micro > 0 ? ((latest.micro - longRef.micro) / longRef.micro) * 10_000 : 0;
  // 少样本防脉冲衰减：短窗内 1~3 次跳变按 shortTransitions/4 收缩，避免 1-tick 噪点打满 ±1.0 误触毒流撤单。
  const sampleScale = Math.min(1, shortTransitions / 4);
  const ofiScore = sumDepth > 0 ? Math.max(-1, Math.min(1, (sumOfi / sumDepth) * sampleScale)) : 0;

  return {
    at: latest.at,
    src,
    bid: latest.bid,
    ask: latest.ask,
    microB: latest.micro,
    imbB: latest.imb,
    velShortBps,
    velLongBps,
    ofiScore,
  };
}

/** 计算 L2 前 N 档深度倾斜 (bidVol - askVol) / (bidVol + askVol)。 */
export function computeDepthImbalance(snapshot: Pick<DepthSnapshot, 'bids' | 'asks'> | null | undefined, levels = 3): number {
  if (!snapshot?.bids?.length || !snapshot.asks?.length) return 0;
  let bidVol = 0;
  let askVol = 0;
  for (const [, size] of snapshot.bids.slice(0, levels)) bidVol += size;
  for (const [, size] of snapshot.asks.slice(0, levels)) askVol += size;
  const total = bidVol + askVol;
  return total > 0 ? (bidVol - askVol) / total : 0;
}

export const BASIS_FAST_HALF_LIFE_MS = 60_000;
export const BASIS_STRUCTURAL_HALF_LIFE_MS = 1_800_000;
export const BASIS_STRUCTURAL_WARMUP_MS = 300_000;
export const MAX_OPEN_BASIS_SUBSIDY_BPS = 15;

/** 双时间尺度滚动 EWMA 基差拆解（快窗 60s 供 predFairE，慢窗 30min 供跨所结构基差 basisEL，单位 bps）。 */
export class BasisDecompositionTracker {
  basisEbBps = 0;
  basisLbBps = 0;
  slowBasisEbBps = 0;
  slowBasisLbBps = 0;
  ebCount = 0;
  lbCount = 0;
  private firstEbAt: number | null = null;
  private firstLbAt: number | null = null;
  private lastEbAt: number | null = null;
  private lastLbAt: number | null = null;
  private readonly halfLifeMs: number;
  private readonly structuralHalfLifeMs: number;

  constructor(halfLifeMs = BASIS_FAST_HALF_LIFE_MS, structuralHalfLifeMs = BASIS_STRUCTURAL_HALF_LIFE_MS) {
    this.halfLifeMs = Math.max(1_000, halfLifeMs);
    this.structuralHalfLifeMs = Math.max(this.halfLifeMs, structuralHalfLifeMs);
  }

  updateEntropy(at: number, midE: number, microB: number): number {
    if (!(Number.isFinite(at) && Number.isFinite(midE) && Number.isFinite(microB) && midE > 0 && microB > 0)) return this.basisEbBps;
    const rawBps = ((midE - microB) / microB) * 10_000;
    if (this.lastEbAt === null) {
      this.ebCount++;
      this.firstEbAt = at;
      this.basisEbBps = rawBps;
      this.slowBasisEbBps = rawBps;
      this.lastEbAt = at;
      return this.basisEbBps;
    }
    if (at <= this.lastEbAt) return this.basisEbBps;
    this.ebCount++;
    const dt = at - this.lastEbAt;
    const alpha = 1 - Math.exp(-dt / this.halfLifeMs);
    this.basisEbBps += alpha * (rawBps - this.basisEbBps);
    const elapsed = Math.max(0, at - (this.firstEbAt ?? at));
    const effSlowHalfLife = Math.max(5_000, Math.min(elapsed, this.structuralHalfLifeMs));
    const slowAlpha = 1 - Math.exp(-dt / effSlowHalfLife);
    this.slowBasisEbBps += slowAlpha * (rawBps - this.slowBasisEbBps);
    this.lastEbAt = at;
    return this.basisEbBps;
  }

  updateLighter(at: number, midL: number, microB: number): number {
    if (!(Number.isFinite(at) && Number.isFinite(midL) && Number.isFinite(microB) && midL > 0 && microB > 0)) return this.basisLbBps;
    const rawBps = ((midL - microB) / microB) * 10_000;
    if (this.lastLbAt === null) {
      this.lbCount++;
      this.firstLbAt = at;
      this.basisLbBps = rawBps;
      this.slowBasisLbBps = rawBps;
      this.lastLbAt = at;
      return this.basisLbBps;
    }
    if (at <= this.lastLbAt) return this.basisLbBps;
    this.lbCount++;
    const dt = at - this.lastLbAt;
    const alpha = 1 - Math.exp(-dt / this.halfLifeMs);
    this.basisLbBps += alpha * (rawBps - this.basisLbBps);
    const elapsed = Math.max(0, at - (this.firstLbAt ?? at));
    const effSlowHalfLife = Math.max(5_000, Math.min(elapsed, this.structuralHalfLifeMs));
    const slowAlpha = 1 - Math.exp(-dt / effSlowHalfLife);
    this.slowBasisLbBps += slowAlpha * (rawBps - this.slowBasisLbBps);
    this.lastLbAt = at;
    return this.basisLbBps;
  }

  /** 慢窗跨所结构基差 basisEL = slowBasisEb - slowBasisLb（预热满 minSamples 笔后生效，支持冷启动线性预热与 ±maxAbsBps 限幅）。 */
  effectiveBasisElBps(minSamples = 5, maxAbsBps = 30, warmupMs = 0): number {
    if (this.ebCount < minSamples || this.lbCount < minSamples) return 0;
    const raw = this.slowBasisEbBps - this.slowBasisLbBps;
    if (!Number.isFinite(raw)) return 0;
    let clamped = Math.max(-maxAbsBps, Math.min(maxAbsBps, raw));
    if (warmupMs > 0 && this.firstEbAt !== null && this.firstLbAt !== null && this.lastEbAt !== null && this.lastLbAt !== null) {
      const ebElapsed = Math.max(0, this.lastEbAt - this.firstEbAt);
      const lbElapsed = Math.max(0, this.lastLbAt - this.firstLbAt);
      const scale = Math.min(1, Math.min(ebElapsed, lbElapsed) / warmupMs);
      clamped *= scale;
    }
    return clamped;
  }
}

export function predictEntropyFairPrice(
  microB: number,
  basisEbBps: number,
  ofiScore: number,
  velBps: number,
  kOfiBps: number,
  kVel: number,
): number {
  const basisFactor = 1 + basisEbBps / 10_000;
  const predFactor = 1 + (kOfiBps * ofiScore + kVel * velBps) / 10_000;
  return microB * basisFactor * predFactor;
}

/**
 * 沿给定深度档位按固定基础数量 qty（L208/L210）计算可执行 VWAP。深度不足返回 null。
 */
export function vwapByQty(levels: readonly (readonly [number, number])[] | undefined, targetQty: number): number | null {
  if (!levels?.length || !(targetQty > 0) || !Number.isFinite(targetQty)) return null;
  let filled = 0;
  let quote = 0;
  for (const [px, sz] of levels) {
    if (!(px > 0 && sz > 0)) continue;
    const take = Math.min(sz, targetQty - filled);
    quote += take * px;
    filled += take;
    if (filled + 1e-12 >= targetQty) return quote / filled;
  }
  return null;
}

/**
 * 按 L208 将名义金额换算为 Entropy 与 Lighter 共同合法的整手数量（取两腿最小步长向下对齐，并核对最小数量与最小金额）。
 */
export function alignMakerQty(
  notionalUsd: number,
  refMid: number,
  entropy: Pick<MarketSpec, 'sizeDecimals' | 'minBase' | 'minQuote'>,
  lighter: Pick<MarketSpec, 'sizeDecimals' | 'minBase' | 'minQuote'>,
): { ok: true; qty: number } | { ok: false; reason: string } {
  if (!(Number.isFinite(notionalUsd) && Number.isFinite(refMid) && notionalUsd > 0 && refMid > 0)) return { ok: false, reason: '名义金额或参考价无效' };
  const decE = entropy.sizeDecimals ?? 2;
  const decL = lighter.sizeDecimals ?? 2;
  const sharedDec = Math.min(decE, decL);
  const qty = floorTo(notionalUsd / refMid, sharedDec);
  if (!(qty > 0)) return { ok: false, reason: '按共享数量精度取整后为 0' };
  if (qty < entropy.minBase) return { ok: false, reason: `低于 Entropy 最小手数 ${entropy.minBase}` };
  if (qty < lighter.minBase) return { ok: false, reason: `低于 Lighter 最小手数 ${lighter.minBase}` };
  const notional = qty * refMid;
  if (entropy.minQuote > 0 && notional < entropy.minQuote) {
    return { ok: false, reason: `低于 Entropy 最小下单额 $${entropy.minQuote}` };
  }
  if (lighter.minQuote > 0 && notional < lighter.minQuote) {
    return { ok: false, reason: `低于 Lighter 最小下单额 $${lighter.minQuote}` };
  }
  return { ok: true, qty };
}

/** Hyperliquid 在价格 price 处的最小合法跳动步长（同时满足 priceDecimals 与 5 位有效数字）。 */
export function hyperliquidTickAt(price: number, priceDecimals: number): number {
  if (!(price > 0) || !Number.isFinite(price)) return 10 ** -Math.max(0, priceDecimals);
  const exp = Number(price.toExponential().split('e')[1]);
  const effDec = Math.max(0, Math.min(priceDecimals, 4 - exp));
  return 10 ** -effDec;
}

/**
 * 按 Hyperliquid 5 位有效数字 + priceDecimals 方向性取整，并强制严格不穿过 Entropy 对手盘一档（ALO 安全）。
 */
export function roundEntropyPostOnlyPrice(
  targetPrice: number,
  side: MakerSide,
  bidE: number,
  askE: number,
  priceDecimals: number,
): number | null {
  if (!(targetPrice > 0 && bidE > 0 && askE > bidE)) return null;
  let px = roundHyperliquidPrice(targetPrice, priceDecimals, side === 'sell');
  if (side === 'buy' && px >= askE) {
    // 买单退避落在 askE 下方，10^k 整数关口（如 10/100/1000）下方有效步长比关口上方细 10 倍
    const step = hyperliquidTickAt(askE * (1 - 1e-12), priceDecimals);
    px = roundHyperliquidPrice(askE - step, priceDecimals, false);
    if (px >= askE) px = roundHyperliquidPrice(askE - step * 2, priceDecimals, false);
  } else if (side === 'sell' && px <= bidE) {
    const step = hyperliquidTickAt(bidE, priceDecimals);
    px = roundHyperliquidPrice(bidE + step, priceDecimals, true);
    if (px <= bidE) px = roundHyperliquidPrice(bidE + step * 2, priceDecimals, true);
  }
  if (!(px > 0) || (side === 'buy' && px >= askE) || (side === 'sell' && px <= bidE)) return null;
  return px;
}

export interface MakerSignalInput {
  now: number;
  params: MakerPairParams;
  maxQuoteAgeMs: number;
  maxEntropyLagMs: number;
  binance: BinanceFeatureSnapshot | null;
  /** Binance 领先流当前连接段存活证明时刻（可选；未传时退回 binance.at）。 */
  binanceStreamAliveAt?: number | null;
  entropyDepth: DepthSnapshot | null;
  entropySrcMs: number | null;
  /** Entropy WS 滚动中位滞后（毫秒，可选）；静默盘口超过 maxQuoteAgeMs 后用于持续监控全流拥堵。 */
  entropyMedianLagMs?: number | null;
  /** Entropy 行情流当前连接段存活证明时刻（可选；避免 l2Book 盘口不变时被误判过期，断流仍 fail-closed）。 */
  entropyStreamAliveAt?: number | null;
  lighterDepth: DepthSnapshot | null;
  /** Lighter 行情流当前连接段存活证明时刻（可选；避免 order_book 盘口不变时被误判过期，断流仍 fail-closed）。 */
  lighterStreamAliveAt?: number | null;
  basisEbBps: number;
  /** 慢窗跨所结构基差（slowBasisEb - slowBasisLb，单位 bps，默认 0）。 */
  basisElBps?: number;
  /** 跨所基差抖动观测（bps，默认 0），用于收缩开仓补贴侧置信下界，防止短期噪点触发负价差逆向开仓。 */
  basisElVolBps?: number;
  entropySpec: MarketSpec;
  lighterSpec: MarketSpec;
  /** Entropy Maker 净费率（bps，含 130% 返佣时可为负值）。 */
  entropyMakerNetFeeBps: number;
  /** Lighter 对冲 IOC Taker 费率（bps）。 */
  lighterTakerFeeBps: number;
  /** 当前持仓方向、锁定数量与可选开仓成本锚；空仓时传 null。 */
  openPosition: {
    side: MakerSide;
    qty: number;
    entryPriceE?: number;
    entryPriceL?: number;
    openedAt?: number;
    hedgePending?: boolean;
  } | null;
}

/**
 * 计算行情有效新鲜时刻：连接段存活证明时刻（不晚于 now 且不早于盘口自身接收时刻）可证明“盘口未变化而非断流”，
 * 连接断开或静默假死时 streamAliveAt 为 null 或停滞，仍严格按 maxQuoteAgeMs fail-closed。
 */
export function effectiveFreshAt(quoteAt: number, streamAliveAt: number | null | undefined, now: number): number {
  if (typeof streamAliveAt === 'number' && Number.isFinite(streamAliveAt) && streamAliveAt >= quoteAt) {
    return Math.min(now, streamAliveAt);
  }
  return quoteAt;
}

/**
 * 计算 Entropy 实时行情传输滞后（毫秒）：
 * - 单条 l2Book 快照的真实网络/撮合滞后是 `entropyDepth.at - entropySrcMs`，而非 `now - entropySrcMs`
 *   （后者会把 Hyperliquid 盘口静默未变动的空闲时长误算成滞后）；
 * - 快照处于近期窗口（`now - entropyDepth.at <= maxQuoteAgeMs`）内时，取单快照滞后与全流中位滞后的较大值，
 *   既拦截单标的突发滞后，也拦截整条 WS 拥堵；
 * - 盘口已静默超过 `maxQuoteAgeMs`（由存活证明确认连接健康）时，单快照的历史到达抖动不再代表当前状态，
 *   改以全流中位滞后为准（缺失时回退单快照滞后）。
 */
export function computeEntropyLagMs(
  now: number,
  entropyDepthAt: number,
  entropySrcMs: number | null,
  entropyMedianLagMs: number | null | undefined,
  maxQuoteAgeMs: number,
): number | null {
  const snapLag = entropySrcMs !== null && Number.isFinite(entropySrcMs) ? entropyDepthAt - entropySrcMs : null;
  const medLag = typeof entropyMedianLagMs === 'number' && Number.isFinite(entropyMedianLagMs) ? entropyMedianLagMs : null;
  if (now - entropyDepthAt <= maxQuoteAgeMs) {
    if (snapLag !== null && medLag !== null) return Math.max(snapLag, medLag);
    return snapLag ?? medLag;
  }
  return medLag ?? snapLag;
}

export interface MakerQuoteCandidate {
  side: MakerSide;
  role: 'open' | 'close';
  qty: number;
  quotePrice: number;
  hedgeExpectedPx: number;
  expectedEdgeBps: number;
  offsetFromOppositeBps: number;
  offsetFromSameBps: number;
}

export interface MakerToxicCheck {
  toxic: boolean;
  reason: string | null;
}

export interface MakerSignalEvaluation {
  ready: boolean;
  blockReason: string | null;
  predFairE: number | null;
  depthImbE: number;
  depthImbL: number;
  vwapBuyL: number | null;
  vwapSellL: number | null;
  buyQuote: MakerQuoteCandidate | null;
  sellQuote: MakerQuoteCandidate | null;
  buyRejectReason: string | null;
  sellRejectReason: string | null;
  globalCancelReason: string | null;
}

export function computeToxicFairBufferBps(params: Pick<MakerPairParams, 'safetySkewBps'>, tickBps = 0): number {
  const safeTick = Number.isFinite(tickBps) && tickBps > 0 ? tickBps : 0;
  return Math.max(0.3, Math.min(5.0, Math.max(0.5, 0.5 * safeTick, 0.5 * params.safetySkewBps)));
}

/** 开仓非对称基差核算：惩罚侧（消除幽灵边际）100% 计入；补贴侧扣除 1.5x 基差抖动并限幅，防止短窗噪声诱发负价差逆向开仓。 */
export function effectiveOpenBasisBps(side: MakerSide, basisElBps: number, basisElVolBps: number): number {
  const clampedBasis = Number.isFinite(basisElBps) ? Math.max(-30, Math.min(30, basisElBps)) : 0;
  const safeVol = Number.isFinite(basisElVolBps) && basisElVolBps > 0 ? basisElVolBps : 0;
  if (side === 'buy') {
    if (clampedBasis <= 0) return clampedBasis;
    return Math.min(MAX_OPEN_BASIS_SUBSIDY_BPS, Math.max(0, clampedBasis - 1.5 * safeVol));
  }
  if (clampedBasis >= 0) return clampedBasis;
  return -Math.min(MAX_OPEN_BASIS_SUBSIDY_BPS, Math.max(0, -clampedBasis - 1.5 * safeVol));
}

export interface MakerOpenVenueScoreInput {
  expectedEdgeBps: number;
  offsetFromSameBps: number;
  spreadLBps: number;
  basisElVolBps: number;
  lighterTakerFeeBps: number;
}

/**
 * 同标的跨对冲场所开仓综合评分（bps）：
 * - 先以 `expectedEdgeBps - offsetFromSameBps` 剥离高 `minEdgeBps` 退远挂单制造的虚高边际（还原至 Entropy 同侧一档真实可执行边际）；
 * - 再扣除后排挂单成交率衰减（`0.25 * max(0, offset)`）、平仓必付对冲腿半点差与手续费（`0.5 * spreadL + lighterTakerFeeBps`）及跨所基差抖动惩罚（`0.25 * basisElVolBps`）；
 * - 非有限输入统一安全清洗并限幅，确保排序比较器恒满足严格弱序。
 */
export function computeOpenVenueScoreBps(input: MakerOpenVenueScoreInput): number {
  const edge = Number.isFinite(input.expectedEdgeBps) ? input.expectedEdgeBps : -1_000;
  const offset = Number.isFinite(input.offsetFromSameBps) ? input.offsetFromSameBps : 0;
  const sprL = Number.isFinite(input.spreadLBps) && input.spreadLBps > 0 ? Math.min(40, input.spreadLBps) : 0;
  const elVol = Number.isFinite(input.basisElVolBps) && input.basisElVolBps > 0 ? Math.min(20, input.basisElVolBps) : 0;
  const exitFeeL = Number.isFinite(input.lighterTakerFeeBps) && input.lighterTakerFeeBps > 0 ? Math.min(50, input.lighterTakerFeeBps) : 0;
  const touchEdgeBps = edge - offset;
  const passivePenaltyBps = 0.25 * Math.max(0, offset);
  const closeFrictionBps = 0.5 * sprL + exitFeeL;
  const basisRiskBps = 0.25 * elVol;
  return touchEdgeBps - passivePenaltyBps - closeFrictionBps - basisRiskBps;
}

/** 平仓阶段目标毛利：前 25% 持仓满额守成平台期，25%–75% 线性回落至 0 保本，75%–100% 精确毛保本，软超时后在 1x–2x maxHoldSec 内有限让利（严格低于双边吃盘强平成本）。 */
export function closeTargetPnlBps(holdRatio: number, exitEdgeBps: number, spreadEBps: number): number {
  const safeHold = Number.isFinite(holdRatio) && holdRatio > 0 ? holdRatio : 0;
  const safeSpread = Number.isFinite(spreadEBps) && spreadEBps > 0 ? spreadEBps : 0;
  const profitTarget = Math.max(0.2, Number.isFinite(exitEdgeBps) ? exitEdgeBps : 0);
  if (safeHold <= 0.25) return profitTarget;
  if (safeHold < 0.75) return profitTarget * (1 - (safeHold - 0.25) / 0.5);
  if (safeHold < 1.0) return 0;
  const maxConcession = Math.min(3.0, Math.max(1.0, 0.5 * safeSpread));
  return -maxConcession * Math.min(1, safeHold - 1.0);
}

/** 对冲腿实时边际失效即时撤单缓冲（bps）：兼顾 1-tick 盘口抖动与快速止血。 */
export function computeHedgeEdgeBufferBps(tickBps = 0): number {
  const safeTick = Number.isFinite(tickBps) && tickBps > 0 ? tickBps : 0;
  return Math.max(0.25, Math.min(1.0, 0.35 * safeTick));
}

export interface MakerHedgeEdgeCheckInput {
  side: MakerSide;
  role: MakerOrderRole;
  quotePrice: number;
  vwapL: number | null;
  netCostBps: number;
  basisElBps: number;
  basisElVolBps: number;
  params: Pick<MakerPairParams, 'minEdgeBps' | 'exitEdgeBps'>;
  tickBps?: number;
  spreadEBps?: number;
  openPosition?: {
    entryPriceE: number;
    entryPriceL: number;
    holdRatio: number;
    hedgePending?: boolean;
  } | null;
}

export interface MakerHedgeEdgeCheck {
  cancel: boolean;
  liveEdgeBps: number | null;
  floorBps: number | null;
  reason: string | null;
}

/**
 * 监控对冲腿（Lighter / RH）盘口漂移：当已挂出订单的实时预期净边际跌破底线减去缓冲时立即撤单，
 * 不受 minQuoteLifeMs 与平仓 1.5x 被动防抖节流，与 evaluateMakerSignal 严格同源复用定价公式。
 */
export function checkHedgeEdgeCancelForOrder(input: MakerHedgeEdgeCheckInput): MakerHedgeEdgeCheck {
  const { side, role, quotePrice, vwapL, netCostBps, basisElBps, basisElVolBps, params } = input;
  if (vwapL === null || !(vwapL > 0) || !Number.isFinite(vwapL) || !(quotePrice > 0) || !Number.isFinite(quotePrice)) {
    return { cancel: true, liveEdgeBps: null, floorBps: null, reason: '对冲腿深度不足，触发即时撤单' };
  }
  const edgeBufferBps = computeHedgeEdgeBufferBps(input.tickBps ?? 0);
  if (role === 'open') {
    const appliedBasis = effectiveOpenBasisBps(side, basisElBps, basisElVolBps);
    const adjVwapL = vwapL * (1 + appliedBasis / 10_000);
    const liveEdgeBps = ((side === 'buy' ? adjVwapL - quotePrice : quotePrice - adjVwapL) / adjVwapL) * 10_000 - netCostBps;
    const openFloorBps = params.minEdgeBps <= 0
      ? params.minEdgeBps
      : Math.max(0, params.minEdgeBps - Math.max(1.0, 0.5 * params.minEdgeBps));
    if (liveEdgeBps < openFloorBps - edgeBufferBps) {
      return {
        cancel: true,
        liveEdgeBps,
        floorBps: openFloorBps,
        reason: `对冲腿漂移致开仓实时边际 ${liveEdgeBps.toFixed(2)} bps < 底线 ${openFloorBps.toFixed(2)} bps（缓冲 ${edgeBufferBps.toFixed(2)} bps）`,
      };
    }
    return { cancel: false, liveEdgeBps, floorBps: openFloorBps, reason: null };
  }

  const pos = input.openPosition;
  const hasCostAnchor = Boolean(
    pos
    && !pos.hedgePending
    && Number.isFinite(pos.entryPriceE) && pos.entryPriceE > 0
    && Number.isFinite(pos.entryPriceL) && pos.entryPriceL > 0,
  );
  if (hasCostAnchor && pos) {
    const roundTripCostFloorBps = Math.max(0, 2 * netCostBps);
    const costAnchorBreakeven = vwapL + (pos.entryPriceE - pos.entryPriceL);
    const liveNetBps = ((side === 'buy' ? costAnchorBreakeven - quotePrice : quotePrice - costAnchorBreakeven) / pos.entryPriceE) * 10_000 - roundTripCostFloorBps;
    const targetPnl = closeTargetPnlBps(pos.holdRatio, params.exitEdgeBps, input.spreadEBps ?? 0);
    const closeFloorBps = targetPnl <= 0
      ? targetPnl
      : Math.max(0, targetPnl - Math.max(0.5, 0.4 * targetPnl));
    if (liveNetBps < closeFloorBps - edgeBufferBps) {
      return {
        cancel: true,
        liveEdgeBps: liveNetBps,
        floorBps: closeFloorBps,
        reason: `对冲腿漂移致平仓实时净利 ${liveNetBps.toFixed(2)} bps < 底线 ${closeFloorBps.toFixed(2)} bps（缓冲 ${edgeBufferBps.toFixed(2)} bps）`,
      };
    }
    return { cancel: false, liveEdgeBps: liveNetBps, floorBps: closeFloorBps, reason: null };
  }

  const clampedBasis = Number.isFinite(basisElBps) ? Math.max(-30, Math.min(30, basisElBps)) : 0;
  const adjVwapL = vwapL * (1 + clampedBasis / 10_000);
  const liveEdgeBps = ((side === 'buy' ? adjVwapL - quotePrice : quotePrice - adjVwapL) / adjVwapL) * 10_000 - netCostBps;
  const closeFloorBps = params.exitEdgeBps <= 0
    ? params.exitEdgeBps
    : Math.max(0, params.exitEdgeBps - Math.max(0.5, 0.4 * params.exitEdgeBps));
  if (liveEdgeBps < closeFloorBps - edgeBufferBps) {
    return {
      cancel: true,
      liveEdgeBps,
      floorBps: closeFloorBps,
      reason: `对冲腿漂移致平仓实时边际 ${liveEdgeBps.toFixed(2)} bps < 底线 ${closeFloorBps.toFixed(2)} bps（缓冲 ${edgeBufferBps.toFixed(2)} bps）`,
    };
  }
  return { cancel: false, liveEdgeBps, floorBps: closeFloorBps, reason: null };
}

export function checkToxicCancelForOrder(
  side: MakerSide,
  quotePrice: number,
  predFairE: number,
  binance: BinanceFeatureSnapshot,
  params: MakerPairParams,
  fairBufferBps?: number,
  opts?: { role?: 'open' | 'close'; holdRatio?: number; tickBps?: number },
): MakerToxicCheck {
  const baseBuf = Math.max(0, Math.min(5.0, fairBufferBps !== undefined && Number.isFinite(fairBufferBps) ? fairBufferBps : computeToxicFairBufferBps(params)));
  const isClose = opts?.role === 'close';
  const holdRatio = isClose && typeof opts?.holdRatio === 'number' && Number.isFinite(opts.holdRatio) ? Math.max(0, opts.holdRatio) : 0;
  const tickBps = typeof opts?.tickBps === 'number' && Number.isFinite(opts.tickBps) && opts.tickBps > 0 ? opts.tickBps : 0;
  const buf = isClose
    ? Math.min(10.0, holdRatio >= 0.75 ? Math.max(baseBuf * 2, 2.0) : Math.max(baseBuf, params.safetySkewBps + 0.5 * tickBps))
    : baseBuf;
  const moveThreshold = isClose ? params.toxicMoveBps * 1.5 : params.toxicMoveBps;
  if (side === 'buy') {
    if (binance.velShortBps <= -moveThreshold) {
      return { toxic: true, reason: `Binance 急跌 ${binance.velShortBps.toFixed(1)} bps 触发毒流撤买` };
    }
    if (binance.ofiScore <= -params.toxicOfiThreshold) {
      return { toxic: true, reason: `Binance 卖压 OFI ${binance.ofiScore.toFixed(2)} 触发毒流撤买` };
    }
    const triggerBuy = quotePrice * (1 - buf / 10_000);
    if (predFairE < triggerBuy) {
      return { toxic: true, reason: `预测公允价 ${predFairE.toPrecision(6)} 跌破买挂 ${quotePrice}（缓冲 ${buf.toFixed(2)} bps）` };
    }
  } else {
    if (binance.velShortBps >= moveThreshold) {
      return { toxic: true, reason: `Binance 急涨 +${binance.velShortBps.toFixed(1)} bps 触发毒流撤卖` };
    }
    if (binance.ofiScore >= params.toxicOfiThreshold) {
      return { toxic: true, reason: `Binance 买压 OFI +${binance.ofiScore.toFixed(2)} 触发毒流撤卖` };
    }
    const triggerSell = quotePrice * (1 + buf / 10_000);
    if (predFairE > triggerSell) {
      return { toxic: true, reason: `预测公允价 ${predFairE.toPrecision(6)} 突破卖挂 ${quotePrice}（缓冲 ${buf.toFixed(2)} bps）` };
    }
  }
  return { toxic: false, reason: null };
}

export function shouldRequote(
  activePrice: number,
  targetPrice: number,
  restingAt: number,
  now: number,
  params: MakerPairParams,
  priceDecimals: number,
  book?: { bidE: number; askE: number } | null,
  opts?: { role?: 'open' | 'close'; side?: MakerSide },
): boolean {
  if (now - restingAt < params.minQuoteLifeMs) return false;
  const tick = hyperliquidTickAt(activePrice, priceDecimals);
  if (Math.abs(targetPrice - activePrice) < tick * 0.9) return false;
  const tickBps = activePrice > 0 ? (tick / activePrice) * 10_000 : 0;
  const spreadBps = book && book.bidE > 0 && book.askE >= book.bidE
    ? ((book.askE - book.bidE) / ((book.bidE + book.askE) / 2)) * 10_000
    : 0;
  let effectiveDriftBps = Math.max(params.requoteDriftBps, 1.5 * tickBps, 0.35 * spreadBps);
  // 减仓单非对称防抖：目标价往远离盘口方向退让时提高门槛 1.5x，避免无意义撤单排回队尾；向盘口逼近保持灵敏追平。
  if (opts?.role === 'close' && opts.side) {
    const movingPassive = opts.side === 'buy' ? targetPrice < activePrice : targetPrice > activePrice;
    if (movingPassive) effectiveDriftBps *= 1.5;
  }
  const driftBps = Math.abs(targetPrice - activePrice) / activePrice * 10_000;
  return driftBps >= effectiveDriftBps;
}

export function evaluateMakerSignal(input: MakerSignalInput): MakerSignalEvaluation {
  const { now, params, binance, entropyDepth, lighterDepth, entropySpec, lighterSpec } = input;
  const depthImbE = computeDepthImbalance(entropyDepth, 3);
  const depthImbL = computeDepthImbalance(lighterDepth, 3);

  const empty = (reason: string, globalCancelReason: string | null = reason): MakerSignalEvaluation => ({
    ready: false,
    blockReason: reason,
    predFairE: null,
    depthImbE,
    depthImbL,
    vwapBuyL: null,
    vwapSellL: null,
    buyQuote: null,
    sellQuote: null,
    buyRejectReason: reason,
    sellRejectReason: reason,
    globalCancelReason,
  });

  const binanceAgeMs = binance ? now - effectiveFreshAt(binance.at, input.binanceStreamAliveAt, now) : Number.POSITIVE_INFINITY;
  if (!binance || !Number.isFinite(binanceAgeMs) || binanceAgeMs > input.maxQuoteAgeMs || binanceAgeMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return empty('Binance 领先流未就绪或过期');
  }
  const entropyAgeMs = entropyDepth ? now - effectiveFreshAt(entropyDepth.at, input.entropyStreamAliveAt, now) : Number.POSITIVE_INFINITY;
  if (!entropyDepth || !Number.isFinite(entropyAgeMs) || entropyAgeMs > input.maxQuoteAgeMs || entropyAgeMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return empty('Entropy L2 盘口未就绪或过期');
  }
  const lighterAgeMs = lighterDepth ? now - effectiveFreshAt(lighterDepth.at, input.lighterStreamAliveAt, now) : Number.POSITIVE_INFINITY;
  if (!lighterDepth || !Number.isFinite(lighterAgeMs) || lighterAgeMs > input.maxQuoteAgeMs || lighterAgeMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return empty('Lighter L2 盘口未就绪或过期');
  }

  const entropyLagMs = computeEntropyLagMs(now, entropyDepth.at, input.entropySrcMs, input.entropyMedianLagMs, input.maxQuoteAgeMs);
  if (entropyLagMs !== null && entropyLagMs > input.maxEntropyLagMs) {
    return empty(`Entropy 行情滞后 ${Math.round(entropyLagMs)} ms > ${input.maxEntropyLagMs} ms`);
  }

  const bidE = entropyDepth.bid;
  const askE = entropyDepth.ask;
  if (!(Number.isFinite(bidE) && Number.isFinite(askE) && bidE > 0 && askE > bidE)) {
    return empty('Entropy L2 盘口异常或倒挂');
  }
  const bidL = lighterDepth.bid;
  const askL = lighterDepth.ask;
  if (!(Number.isFinite(bidL) && Number.isFinite(askL) && bidL > 0 && askL > bidL)) {
    return empty('Lighter L2 盘口异常或倒挂');
  }
  const midE = (bidE + askE) / 2;
  const midL = (bidL + askL) / 2;
  if (!(Number.isFinite(binance.microB) && binance.microB > 0)) {
    return empty('Binance 领先价无效');
  }
  if (
    Math.abs(binance.microB - midE) / Math.min(binance.microB, midE) * 10_000 > IDENTITY_MAX_GAP_BPS
    || Math.abs(midL - midE) / Math.min(midL, midE) * 10_000 > IDENTITY_MAX_GAP_BPS
  ) {
    return empty('行情价格偏差过大');
  }
  const predFairE = predictEntropyFairPrice(
    binance.microB,
    input.basisEbBps,
    binance.ofiScore,
    binance.velShortBps,
    params.kOfiBps,
    params.kVel,
  );

  // 开仓按设定名义锁定统一整手，减仓严格用已有持仓锁定数量（L210）。
  let qty: number;
  if (input.openPosition) {
    qty = input.openPosition.qty;
  } else {
    const sized = alignMakerQty(params.notionalUsd, midE, entropySpec, lighterSpec);
    if (!sized.ok) return empty(sized.reason);
    qty = sized.qty;
  }

  const vwapBuyL = vwapByQty(lighterDepth.asks, qty);
  const vwapSellL = vwapByQty(lighterDepth.bids, qty);
  const edgeBps = input.openPosition ? params.exitEdgeBps : params.minEdgeBps;
  const priceDecimalsE = entropySpec.priceDecimals ?? 4;
  const tickE = hyperliquidTickAt(midE, priceDecimalsE);
  const tickBps = midE > 0 ? (tickE / midE) * 10_000 : 0;
  const spreadEBps = midE > 0 && askE >= bidE ? ((askE - bidE) / midE) * 10_000 : 0;
  const fairBufferBps = computeToxicFairBufferBps(params, tickBps);
  const netCostBps = input.entropyMakerNetFeeBps + input.lighterTakerFeeBps;
  const basisElBps = typeof input.basisElBps === 'number' && Number.isFinite(input.basisElBps)
    ? Math.max(-30, Math.min(30, input.basisElBps))
    : 0;
  const basisElVolBps = typeof input.basisElVolBps === 'number' && Number.isFinite(input.basisElVolBps) && input.basisElVolBps > 0
    ? input.basisElVolBps
    : 0;
  const basisElFactor = 1 + basisElBps / 10_000;
  const holdRatio = input.openPosition && typeof input.openPosition.openedAt === 'number' && Number.isFinite(input.openPosition.openedAt) && params.maxHoldSec > 0
    ? Math.max(0, (now - input.openPosition.openedAt) / (params.maxHoldSec * 1_000))
    : 0;
  const hasCostAnchor = Boolean(
    input.openPosition
    && typeof input.openPosition.entryPriceE === 'number' && Number.isFinite(input.openPosition.entryPriceE) && input.openPosition.entryPriceE > 0
    && typeof input.openPosition.entryPriceL === 'number' && Number.isFinite(input.openPosition.entryPriceL) && input.openPosition.entryPriceL > 0,
  );

  const evalSide = (side: MakerSide): { quote: MakerQuoteCandidate | null; reject: string | null } => {
    if (input.openPosition) {
      if (input.openPosition.hedgePending) {
        return { quote: null, reject: '开仓对冲尚未结算，暂不挂减仓单' };
      }
      const exitSide: MakerSide = input.openPosition.side === 'buy' ? 'sell' : 'buy';
      if (side !== exitSide) return { quote: null, reject: '持仓期间只允许减仓方向挂单' };
    }
    const role: 'open' | 'close' = input.openPosition ? 'close' : 'open';
    const effectiveSkewBps = role === 'close'
      ? params.safetySkewBps * (holdRatio >= 1.0 ? 0 : holdRatio >= 0.75 ? 0.35 : 0.7)
      : params.safetySkewBps;
    const effectiveMinOffsetBps = role === 'close' ? 0 : params.minQuoteOffsetBps;

    if (side === 'buy') {
      // 在 Entropy 买一侧挂买单，成后将在 Lighter 卖出对冲（吃 Lighter 买盘 vwapSellL）
      if (vwapSellL === null) return { quote: null, reject: 'Lighter 买盘深度不足以对冲' };
      let hedgeFloor: number;
      let edgeBasePx = vwapSellL;
      let costAnchorBreakeven: number | null = null;
      if (role === 'close' && hasCostAnchor) {
        const entryE = input.openPosition!.entryPriceE!;
        const entryL = input.openPosition!.entryPriceL!;
        const roundTripCostFloorBps = Math.max(0, 2 * netCostBps);
        const targetPnl = closeTargetPnlBps(holdRatio, params.exitEdgeBps, spreadEBps);
        costAnchorBreakeven = vwapSellL + (entryE - entryL);
        hedgeFloor = costAnchorBreakeven - (entryE * (targetPnl + roundTripCostFloorBps)) / 10_000;
      } else {
        const appliedBasis = role === 'open' ? effectiveOpenBasisBps('buy', basisElBps, basisElVolBps) : basisElBps;
        const adjVwapSellL = vwapSellL * (role === 'open' ? (1 + appliedBasis / 10_000) : basisElFactor);
        edgeBasePx = adjVwapSellL;
        hedgeFloor = adjVwapSellL * (1 - (edgeBps + netCostBps) / 10_000);
      }
      const fairFloor = predFairE * (1 - effectiveSkewBps / 10_000);
      const bookCeiling = askE - tickE;
      const rawTarget = Math.min(bookCeiling, hedgeFloor, fairFloor);
      const quotePrice = roundEntropyPostOnlyPrice(rawTarget, 'buy', bidE, askE, priceDecimalsE);
      if (quotePrice === null) return { quote: null, reject: '无法在 Post-Only 边界内算出合法买价' };
      if (role === 'open') {
        if (entropySpec.minQuote > 0 && qty * quotePrice < entropySpec.minQuote) {
          return { quote: null, reject: `低于 Entropy 最小下单额 $${entropySpec.minQuote}` };
        }
        if (lighterSpec.minQuote > 0 && qty * vwapSellL < lighterSpec.minQuote) {
          return { quote: null, reject: `低于 Lighter 最小下单额 $${lighterSpec.minQuote}` };
        }
      }

      const offsetFromOppositeBps = ((askE - quotePrice) / askE) * 10_000;
      const offsetFromSameBps = ((bidE - quotePrice) / bidE) * 10_000;
      if (offsetFromOppositeBps < effectiveMinOffsetBps) {
        return { quote: null, reject: `买挂距卖一 ${offsetFromOppositeBps.toFixed(2)} bps < 最小偏移 ${effectiveMinOffsetBps}` };
      }
      if (offsetFromSameBps > params.maxQuoteOffsetBps) {
        return { quote: null, reject: `买挂距买一 ${offsetFromSameBps.toFixed(2)} bps > 最大偏移 ${params.maxQuoteOffsetBps}` };
      }
      const toxic = checkToxicCancelForOrder('buy', quotePrice, predFairE, binance, params, fairBufferBps, { role, holdRatio, tickBps });
      if (toxic.toxic) return { quote: null, reject: toxic.reason };

      const expectedEdgeBps = costAnchorBreakeven !== null
        ? ((costAnchorBreakeven - quotePrice) / input.openPosition!.entryPriceE!) * 10_000 - 2 * netCostBps
        : ((edgeBasePx - quotePrice) / edgeBasePx) * 10_000 - netCostBps;
      return {
        quote: { side, role, qty, quotePrice, hedgeExpectedPx: vwapSellL, expectedEdgeBps, offsetFromOppositeBps, offsetFromSameBps },
        reject: null,
      };
    }

    // 在 Entropy 卖一侧挂卖单，成后将在 Lighter 买入对冲（吃 Lighter 卖盘 vwapBuyL）
    if (vwapBuyL === null) return { quote: null, reject: 'Lighter 卖盘深度不足以对冲' };
    let hedgeCeil: number;
    let edgeBasePx = vwapBuyL;
    let costAnchorBreakeven: number | null = null;
    if (role === 'close' && hasCostAnchor) {
      const entryE = input.openPosition!.entryPriceE!;
      const entryL = input.openPosition!.entryPriceL!;
      const roundTripCostFloorBps = Math.max(0, 2 * netCostBps);
      const targetPnl = closeTargetPnlBps(holdRatio, params.exitEdgeBps, spreadEBps);
      costAnchorBreakeven = vwapBuyL + (entryE - entryL);
      hedgeCeil = costAnchorBreakeven + (entryE * (targetPnl + roundTripCostFloorBps)) / 10_000;
    } else {
      const appliedBasis = role === 'open' ? effectiveOpenBasisBps('sell', basisElBps, basisElVolBps) : basisElBps;
      const adjVwapBuyL = vwapBuyL * (role === 'open' ? (1 + appliedBasis / 10_000) : basisElFactor);
      edgeBasePx = adjVwapBuyL;
      hedgeCeil = adjVwapBuyL * (1 + (edgeBps + netCostBps) / 10_000);
    }
    const fairCeil = predFairE * (1 + effectiveSkewBps / 10_000);
    const bookFloor = bidE + tickE;
    const rawTarget = Math.max(bookFloor, hedgeCeil, fairCeil);
    const quotePrice = roundEntropyPostOnlyPrice(rawTarget, 'sell', bidE, askE, priceDecimalsE);
    if (quotePrice === null) return { quote: null, reject: '无法在 Post-Only 边界内算出合法卖价' };
    if (role === 'open') {
      if (entropySpec.minQuote > 0 && qty * quotePrice < entropySpec.minQuote) {
        return { quote: null, reject: `低于 Entropy 最小下单额 $${entropySpec.minQuote}` };
      }
      if (lighterSpec.minQuote > 0 && qty * vwapBuyL < lighterSpec.minQuote) {
        return { quote: null, reject: `低于 Lighter 最小下单额 $${lighterSpec.minQuote}` };
      }
    }

    const offsetFromOppositeBps = ((quotePrice - bidE) / bidE) * 10_000;
    const offsetFromSameBps = ((quotePrice - askE) / askE) * 10_000;
    if (offsetFromOppositeBps < effectiveMinOffsetBps) {
      return { quote: null, reject: `卖挂距买一 ${offsetFromOppositeBps.toFixed(2)} bps < 最小偏移 ${effectiveMinOffsetBps}` };
    }
    if (offsetFromSameBps > params.maxQuoteOffsetBps) {
      return { quote: null, reject: `卖挂距卖一 ${offsetFromSameBps.toFixed(2)} bps > 最大偏移 ${params.maxQuoteOffsetBps}` };
    }
    const toxic = checkToxicCancelForOrder('sell', quotePrice, predFairE, binance, params, fairBufferBps, { role, holdRatio, tickBps });
    if (toxic.toxic) return { quote: null, reject: toxic.reason };

    const expectedEdgeBps = costAnchorBreakeven !== null
      ? ((quotePrice - costAnchorBreakeven) / input.openPosition!.entryPriceE!) * 10_000 - 2 * netCostBps
      : ((quotePrice - edgeBasePx) / edgeBasePx) * 10_000 - netCostBps;
    return {
      quote: { side, role, qty, quotePrice, hedgeExpectedPx: vwapBuyL, expectedEdgeBps, offsetFromOppositeBps, offsetFromSameBps },
      reject: null,
    };
  };

  const buyEval = evalSide('buy');
  const sellEval = evalSide('sell');

  const noLighterBookForPair = input.openPosition
    ? (input.openPosition.side === 'buy' ? vwapBuyL === null : vwapSellL === null)
    : (vwapBuyL === null && vwapSellL === null);

  return {
    ready: true,
    blockReason: null,
    predFairE,
    depthImbE,
    depthImbL,
    vwapBuyL,
    vwapSellL,
    buyQuote: buyEval.quote,
    sellQuote: sellEval.quote,
    buyRejectReason: buyEval.reject,
    sellRejectReason: sellEval.reject,
    globalCancelReason: noLighterBookForPair ? 'Lighter 深度不足覆盖当前挂单数量' : null,
  };
}
