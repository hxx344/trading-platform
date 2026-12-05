// Pure Deribit IV analytics: Black-76 delta estimation, historical DVOL percentile / IV rank,
// realized volatility premium, ATM term structure & 25D skew, long-dated (60-210 DTE) candidates
// & ATM straddles, and interpretable market regime signals. Zero market / service / DOM imports.

export const IV_CURRENCIES = ['BTC', 'ETH'] as const;
export type IvCurrency = (typeof IV_CURRENCIES)[number];
export const IV_WINDOWS = ['7d', '30d', '90d', '365d'] as const;
export type IvWindow = (typeof IV_WINDOWS)[number];
export type IvTermShape = 'contango' | 'flat' | 'backwardation' | 'unknown';
export type IvRegime = 'low_vol_window' | 'vol_spike' | 'backwardation' | 'iv_discount' | 'neutral';
export type IvCandidateBucket = 'atm' | 'otm25' | 'tail';

export interface IvDvolCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface IvRvPoint {
  time: number;
  value: number;
}

export interface IvBookRow {
  instrumentName: string;
  markIv: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  midPrice: number | null;
  markPrice: number | null;
  underlyingPrice: number | null;
  underlyingIndex: string | null;
  openInterest: number | null;
  volume: number | null;
  volumeUsd: number | null;
  creationTimestamp: number | null;
}

export interface IvInstrumentMeta {
  instrumentName: string;
  strike: number;
  optionType: 'call' | 'put';
  expirationTimestamp: number;
  isActive: boolean;
  tickSize: number | null;
  minTradeAmount: number | null;
}

export interface IvWindowStats {
  days: number;
  sampleDays: number;
  complete: boolean;
  low: number | null;
  high: number | null;
  median: number | null;
  percentile: number | null;
  ivRank: number | null;
}

export interface IvTermPoint {
  expiry: number;
  expiryLabel: string;
  dte: number;
  forward: number;
  atmStrike: number;
  atmIv: number;
  call25Iv: number | null;
  put25Iv: number | null;
  rr25: number | null;
  bf25: number | null;
  openInterest: number;
  volumeUsd: number;
  contractCount: number;
}

export interface IvCandidate {
  instrumentName: string;
  optionType: 'call' | 'put';
  bucket: IvCandidateBucket;
  expiry: number;
  expiryLabel: string;
  dte: number;
  strike: number;
  forward: number;
  moneynessPct: number;
  estDelta: number;
  markIv: number;
  ivVsDvol: number | null;
  ivVsAtm: number | null;
  bidCoin: number | null;
  askCoin: number | null;
  markCoin: number | null;
  bidUsd: number | null;
  askUsd: number | null;
  markUsd: number | null;
  spreadPct: number | null;
  openInterest: number;
  volumeUsd: number;
}

export interface IvStraddleCandidate {
  expiry: number;
  expiryLabel: string;
  dte: number;
  strike: number;
  forward: number;
  callInstrument: string;
  putInstrument: string;
  avgIv: number;
  ivVsDvol: number | null;
  askUsd: number | null;
  markUsd: number | null;
  breakevenMovePct: number | null;
  spreadPct: number | null;
  totalOi: number;
}

export interface IvHistoryPoint {
  time: number;
  dvol: number;
  high: number;
  low: number;
  rv: number | null;
}

export interface IvRegimeSummary {
  regime: IvRegime;
  label: string;
  reasons: string[];
}

export interface IvTermSummary {
  front: IvTermPoint | null;
  mid30: IvTermPoint | null;
  far: IvTermPoint | null;
  far180: IvTermPoint | null;
  slopeFarMinusFront: number | null;
  shape: IvTermShape;
}

export interface IvCurrencyMetrics {
  currency: IvCurrency;
  spot: number | null;
  dvol: number | null;
  dvolChange24h: number | null;
  dvolChange7d: number | null;
  rv: number | null;
  ivMinusRv: number | null;
  ivRvRatio: number | null;
  stats: {
    d30: IvWindowStats;
    d90: IvWindowStats;
    d365: IvWindowStats;
  };
  termSummary: IvTermSummary;
  termStructure: IvTermPoint[];
  straddles: IvStraddleCandidate[];
  candidates: IvCandidate[];
  regime: IvRegimeSummary;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const LONG_DATED_MIN_DTE = 60;
export const LONG_DATED_MAX_DTE = 210;
const MAX_CANDIDATES = 60;

const MONTHS: Readonly<Record<string, number>> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

const round = (value: number, digits = 2): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** Standard normal CDF via Abramowitz & Stegun 7.1.26 (max error < 1.5e-7). */
export function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = sign * (1 - poly * Math.exp(-ax * ax));
  return 0.5 * (1 + erf);
}

/**
 * Black-76 option delta (r = 0, forward underlying as on Deribit inverse options).
 * ivPct is annualized volatility in percentage points (e.g. 52.5 for 52.5%).
 */
export function estimateBlack76Delta(
  forward: number,
  strike: number,
  dteDays: number,
  ivPct: number,
  optionType: 'call' | 'put',
): number | null {
  if (!(forward > 0) || !(strike > 0) || !(dteDays > 0) || !(ivPct > 0)) return null;
  const t = dteDays / 365;
  const sigma = ivPct / 100;
  const volSqrtT = sigma * Math.sqrt(t);
  if (!(volSqrtT > 0) || !Number.isFinite(volSqrtT)) return null;
  const d1 = (Math.log(forward / strike) + 0.5 * sigma * sigma * t) / volSqrtT;
  const callDelta = normalCdf(d1);
  return optionType === 'call' ? callDelta : callDelta - 1;
}

/** Fallback parser for Deribit option names like BTC-25DEC26-100000-C (UTC 08:00 expiry). */
export function parseDeribitOptionName(name: string): {
  currency: IvCurrency;
  expirationTimestamp: number;
  strike: number;
  optionType: 'call' | 'put';
} | null {
  const match = /^(BTC|ETH)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(name);
  if (!match) return null;
  const currency = match[1] as IvCurrency;
  const day = Number(match[2]);
  const month = MONTHS[match[3]!];
  const year = 2000 + Number(match[4]);
  const strike = Number(match[5]);
  const optionType = match[6] === 'C' ? 'call' : 'put';
  if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31 || !(strike > 0)) return null;
  const expirationTimestamp = Date.UTC(year, month, day, 8, 0, 0, 0);
  const check = new Date(expirationTimestamp);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day) return null;
  return { currency, expirationTimestamp, strike, optionType };
}

export function formatUtcExpiry(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Empirical mid-rank percentile + OHLC IV Rank (0-100) over a rolling daily window. */
export function computeWindowStats(
  dailyCandles: readonly IvDvolCandle[],
  currentDvol: number | null,
  nowMs: number,
  days: number,
  sourceComplete = true,
): IvWindowStats {
  const cutoff = nowMs - days * DAY_MS;
  const slice = dailyCandles.filter(c => c.time >= cutoff && Number.isFinite(c.close));
  const sampleDays = slice.length;
  if (!sampleDays) {
    return { days, sampleDays: 0, complete: false, low: null, high: null, median: null, percentile: null, ivRank: null };
  }
  const closes = slice.map(c => c.close).sort((a, b) => a - b);
  let low = Infinity;
  let high = -Infinity;
  for (const c of slice) {
    if (c.low < low) low = c.low;
    if (c.high > high) high = c.high;
  }
  const mid = Math.floor(closes.length / 2);
  const median = closes.length % 2 === 1 ? closes[mid]! : (closes[mid - 1]! + closes[mid]!) / 2;
  let percentile: number | null = null;
  let ivRank: number | null = null;
  if (currentDvol !== null && Number.isFinite(currentDvol)) {
    let below = 0, equal = 0;
    for (const v of closes) {
      if (v < currentDvol) below++;
      else if (v === currentDvol) equal++;
    }
    percentile = round(((below + 0.5 * equal) / closes.length) * 100, 1);
    if (high > low) {
      ivRank = round(Math.max(0, Math.min(100, ((currentDvol - low) / (high - low)) * 100)), 1);
    }
  }
  const complete = sourceComplete && sampleDays >= Math.floor(days * 0.85);
  return {
    days,
    sampleDays,
    complete,
    low: round(low, 2),
    high: round(high, 2),
    median: round(median, 2),
    percentile,
    ivRank,
  };
}

/**
 * Finds the candle close nearest to targetMs within [targetMs - maxLagMs, targetMs + maxLeadMs].
 * Optional excludeTime prevents daily fallback from picking the current ongoing day's candle as a past reference.
 */
export function findReferenceClose(
  candles: readonly IvDvolCandle[],
  targetMs: number,
  maxLagMs: number,
  maxLeadMs = HOUR_MS,
  excludeTime?: number,
): number | null {
  let best: IvDvolCandle | null = null;
  let bestDist = Infinity;
  for (const c of candles) {
    if (excludeTime !== undefined && c.time === excludeTime) continue;
    if (c.time < targetMs - maxLagMs || c.time > targetMs + maxLeadMs) continue;
    const dist = Math.abs(c.time - targetMs);
    if (dist < bestDist) {
      best = c;
      bestDist = dist;
    }
  }
  return best ? best.close : null;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function spreadPctOf(bid: number | null, ask: number | null): number | null {
  if (bid === null || ask === null || !(bid > 0) || !(ask >= bid)) return null;
  const mid = (bid + ask) / 2;
  if (!(mid > 0)) return null;
  return round(((ask - bid) / mid) * 100, 2);
}

function pickNearestTenor(points: readonly IvTermPoint[], targetDte: number, minDte: number, maxDte: number): IvTermPoint | null {
  let best: IvTermPoint | null = null;
  let bestDiff = Infinity;
  for (const point of points) {
    if (point.dte < minDte || point.dte > maxDte) continue;
    const diff = Math.abs(point.dte - targetDte);
    if (diff < bestDiff) {
      best = point;
      bestDiff = diff;
    }
  }
  return best;
}

function classifyTermShape(slope: number | null): IvTermShape {
  if (slope === null) return 'unknown';
  if (slope > 2) return 'contango';
  if (slope < -2) return 'backwardation';
  return 'flat';
}

function bucketOf(absDelta: number): IvCandidateBucket {
  if (absDelta >= 0.40) return 'atm';
  if (absDelta >= 0.18) return 'otm25';
  return 'tail';
}

export function evaluateRegime(input: {
  dvol: number | null;
  dvolChange24h: number | null;
  percentile365d: number | null;
  d365Complete?: boolean;
  sampleDays365?: number;
  ivMinusRv: number | null;
  slopeFarMinusFront: number | null;
  farAtmIv: number | null;
}): IvRegimeSummary {
  const reasons: string[] = [];
  const { dvol, dvolChange24h, d365Complete = true, sampleDays365, ivMinusRv, slopeFarMinusFront, farAtmIv } = input;
  const percentile365d = d365Complete ? input.percentile365d : null;

  const isSpike = (dvolChange24h !== null && dvolChange24h >= 8)
    || (percentile365d !== null && percentile365d >= 80)
    || (slopeFarMinusFront !== null && slopeFarMinusFront <= -5);
  const isBackwardation = slopeFarMinusFront !== null && slopeFarMinusFront <= -3;
  const isLowVol = percentile365d !== null && percentile365d <= 25 && (slopeFarMinusFront === null || slopeFarMinusFront > -3);
  const isDiscount = ivMinusRv !== null && ivMinusRv <= -3;

  if (dvol !== null && percentile365d !== null) {
    reasons.push(`DVOL ${dvol.toFixed(1)}%（365日分位 ${percentile365d.toFixed(1)}%）`);
  } else if (dvol !== null) {
    reasons.push(`DVOL ${dvol.toFixed(1)}%`);
    if (!d365Complete) {
      reasons.push(`365日历史样本不足（${sampleDays365 ?? 0} 天），分位信号暂不判定`);
    }
  }
  if (dvolChange24h !== null && Math.abs(dvolChange24h) >= 4) {
    reasons.push(`24h 变化 ${dvolChange24h >= 0 ? '+' : ''}${dvolChange24h.toFixed(1)} pt`);
  }
  if (slopeFarMinusFront !== null) {
    const dir = slopeFarMinusFront > 2 ? '正斜率' : slopeFarMinusFront < -2 ? '倒挂' : '平坦';
    reasons.push(`远近月坡度 ${slopeFarMinusFront >= 0 ? '+' : ''}${slopeFarMinusFront.toFixed(1)} pt（${dir}）`);
  }
  if (ivMinusRv !== null) {
    reasons.push(`IV−RV ${ivMinusRv >= 0 ? '+' : ''}${ivMinusRv.toFixed(1)} pt`);
  }
  if (farAtmIv !== null && isLowVol) {
    reasons.push(`远期 ATM IV ${farAtmIv.toFixed(1)}%，适合观察远期买波窗口`);
  }

  if (isSpike) return { regime: 'vol_spike', label: '波动率飙升 / 异动', reasons };
  if (isBackwardation) return { regime: 'backwardation', label: '期限结构倒挂', reasons };
  if (isLowVol) return { regime: 'low_vol_window', label: '低波布局窗口', reasons };
  if (isDiscount) return { regime: 'iv_discount', label: 'IV 低于 RV（贴水）', reasons };
  return { regime: 'neutral', label: '常规区间', reasons };
}

interface ParsedOptionRow {
  row: IvBookRow;
  expiry: number;
  dte: number;
  strike: number;
  optionType: 'call' | 'put';
  forward: number;
  markIv: number;
  estDelta: number | null;
}

export function buildCurrencyMetrics(input: {
  currency: IvCurrency;
  nowMs: number;
  dailyDvol: readonly IvDvolCandle[];
  dailyComplete?: boolean;
  hourlyDvol: readonly IvDvolCandle[];
  rvPoints: readonly IvRvPoint[];
  bookRows: readonly IvBookRow[];
  instruments: ReadonlyMap<string, IvInstrumentMeta>;
}): IvCurrencyMetrics {
  const { currency, nowMs, dailyDvol, dailyComplete = true, hourlyDvol, rvPoints, bookRows, instruments } = input;
  const latestHourly = hourlyDvol.at(-1) ?? null;
  const latestDaily = dailyDvol.at(-1) ?? null;
  // Daily candles are anchored at 00:00 UTC; live hourly candles have timestamp >= today's 00:00 UTC unless hourly stalled.
  const latestCandle = latestHourly && latestDaily
    ? (latestHourly.time >= latestDaily.time ? latestHourly : latestDaily)
    : (latestHourly ?? latestDaily);
  const dvol = latestCandle ? round(latestCandle.close, 2) : null;

  const ref24h = findReferenceClose(hourlyDvol, nowMs - DAY_MS, 4 * HOUR_MS, HOUR_MS)
    ?? findReferenceClose(dailyDvol, nowMs - DAY_MS, 36 * HOUR_MS, 0, latestDaily?.time);
  const ref7d = findReferenceClose(hourlyDvol, nowMs - 7 * DAY_MS, 6 * HOUR_MS, HOUR_MS)
    ?? findReferenceClose(dailyDvol, nowMs - 7 * DAY_MS, 36 * HOUR_MS, 0, latestDaily?.time);
  const dvolChange24h = dvol !== null && ref24h !== null ? round(dvol - ref24h, 2) : null;
  const dvolChange7d = dvol !== null && ref7d !== null ? round(dvol - ref7d, 2) : null;

  const latestRv = rvPoints.at(-1) ?? null;
  const rv = latestRv ? round(latestRv.value, 2) : null;
  const ivMinusRv = dvol !== null && rv !== null ? round(dvol - rv, 2) : null;
  const ivRvRatio = dvol !== null && rv !== null && rv > 0 ? round(dvol / rv, 2) : null;

  const stats = {
    d30: computeWindowStats(dailyDvol, dvol, nowMs, 30, dailyComplete),
    d90: computeWindowStats(dailyDvol, dvol, nowMs, 90, dailyComplete),
    d365: computeWindowStats(dailyDvol, dvol, nowMs, 365, dailyComplete),
  };

  // Join book summaries with active instrument metadata and group by expiry.
  const byExpiry = new Map<number, ParsedOptionRow[]>();
  for (const row of bookRows) {
    if (row.markIv === null || !(row.markIv > 0) || row.underlyingPrice === null || !(row.underlyingPrice > 0)) continue;
    const meta = instruments.get(row.instrumentName);
    let expiry: number, strike: number, optionType: 'call' | 'put';
    if (meta) {
      if (!meta.isActive) continue;
      expiry = meta.expirationTimestamp;
      strike = meta.strike;
      optionType = meta.optionType;
    } else {
      const parsed = parseDeribitOptionName(row.instrumentName);
      if (!parsed || parsed.currency !== currency) continue;
      expiry = parsed.expirationTimestamp;
      strike = parsed.strike;
      optionType = parsed.optionType;
    }
    const dte = (expiry - nowMs) / DAY_MS;
    if (dte < 0.5) continue;
    const estDelta = estimateBlack76Delta(row.underlyingPrice, strike, dte, row.markIv, optionType);
    const list = byExpiry.get(expiry) ?? [];
    list.push({ row, expiry, dte, strike, optionType, forward: row.underlyingPrice, markIv: row.markIv, estDelta });
    byExpiry.set(expiry, list);
  }

  const termStructure: IvTermPoint[] = [];
  const atmIvByExpiry = new Map<number, number>();
  const straddles: IvStraddleCandidate[] = [];
  const rawCandidates: IvCandidate[] = [];

  for (const expiry of [...byExpiry.keys()].sort((a, b) => a - b)) {
    const group = byExpiry.get(expiry)!;
    const dte = round((expiry - nowMs) / DAY_MS, 1);
    const expiryLabel = formatUtcExpiry(expiry);
    const forward = round(medianOf(group.map(item => item.forward)), 2);

    // Pick strike nearest to forward for ATM IV and ATM straddle.
    let atmStrike = group[0]!.strike;
    let minStrikeDist = Math.abs(atmStrike - forward);
    for (const item of group) {
      const dist = Math.abs(item.strike - forward);
      if (dist < minStrikeDist) {
        minStrikeDist = dist;
        atmStrike = item.strike;
      }
    }
    const atmCall = group.find(item => item.strike === atmStrike && item.optionType === 'call') ?? null;
    const atmPut = group.find(item => item.strike === atmStrike && item.optionType === 'put') ?? null;
    const atmIvs = [atmCall?.markIv, atmPut?.markIv].filter((v): v is number => typeof v === 'number');
    if (!atmIvs.length) continue;
    const atmIv = round(atmIvs.reduce((a, b) => a + b, 0) / atmIvs.length, 2);
    atmIvByExpiry.set(expiry, atmIv);

    // 25D call & put skew via Black-76 delta.
    let call25: ParsedOptionRow | null = null, call25Dist = Infinity;
    let put25: ParsedOptionRow | null = null, put25Dist = Infinity;
    let openInterest = 0, volumeUsd = 0;
    for (const item of group) {
      openInterest += item.row.openInterest ?? 0;
      volumeUsd += item.row.volumeUsd ?? 0;
      if (item.estDelta === null) continue;
      if (item.optionType === 'call' && item.estDelta >= 0.12 && item.estDelta <= 0.40) {
        const dist = Math.abs(item.estDelta - 0.25);
        if (dist < call25Dist) { call25Dist = dist; call25 = item; }
      }
      if (item.optionType === 'put' && item.estDelta <= -0.12 && item.estDelta >= -0.40) {
        const dist = Math.abs(item.estDelta + 0.25);
        if (dist < put25Dist) { put25Dist = dist; put25 = item; }
      }
    }
    const call25Iv = call25 ? round(call25.markIv, 2) : null;
    const put25Iv = put25 ? round(put25.markIv, 2) : null;
    const rr25 = call25Iv !== null && put25Iv !== null ? round(call25Iv - put25Iv, 2) : null;
    const bf25 = call25Iv !== null && put25Iv !== null ? round(0.5 * (call25Iv + put25Iv) - atmIv, 2) : null;

    termStructure.push({
      expiry, expiryLabel, dte, forward, atmStrike, atmIv, call25Iv, put25Iv, rr25, bf25,
      openInterest: round(openInterest, 2),
      volumeUsd: round(volumeUsd, 0),
      contractCount: group.length,
    });

    // Long-dated window (60-210 DTE): ATM straddle + individual candidate legs.
    if (dte >= LONG_DATED_MIN_DTE && dte <= LONG_DATED_MAX_DTE) {
      if (atmCall && atmPut) {
        const callAsk = atmCall.row.askPrice, putAsk = atmPut.row.askPrice;
        const callBid = atmCall.row.bidPrice, putBid = atmPut.row.bidPrice;
        const callMark = atmCall.row.markPrice, putMark = atmPut.row.markPrice;
        const askCoin = callAsk !== null && putAsk !== null && callAsk > 0 && putAsk > 0 ? callAsk + putAsk : null;
        const bidCoin = callBid !== null && putBid !== null && callBid > 0 && putBid > 0 ? callBid + putBid : null;
        const markCoin = callMark !== null && putMark !== null && callMark > 0 && putMark > 0 ? callMark + putMark : null;
        const askUsd = askCoin !== null ? round(askCoin * forward, 2) : null;
        const markUsd = markCoin !== null ? round(markCoin * forward, 2) : null;
        const costForBe = askUsd ?? markUsd;
        straddles.push({
          expiry,
          expiryLabel,
          dte,
          strike: atmStrike,
          forward,
          callInstrument: atmCall.row.instrumentName,
          putInstrument: atmPut.row.instrumentName,
          avgIv: atmIv,
          ivVsDvol: dvol !== null ? round(atmIv - dvol, 2) : null,
          askUsd,
          markUsd,
          breakevenMovePct: costForBe !== null && forward > 0 ? round((costForBe / forward) * 100, 1) : null,
          spreadPct: spreadPctOf(bidCoin, askCoin),
          totalOi: round((atmCall.row.openInterest ?? 0) + (atmPut.row.openInterest ?? 0), 2),
        });
      }

      for (const item of group) {
        if (item.estDelta === null) continue;
        const absDelta = Math.abs(item.estDelta);
        if (absDelta < 0.10 || absDelta > 0.55) continue;
        const bidCoin = item.row.bidPrice !== null && item.row.bidPrice > 0 ? item.row.bidPrice : null;
        const askCoin = item.row.askPrice !== null && item.row.askPrice > 0 ? item.row.askPrice : null;
        const markCoin = item.row.markPrice !== null && item.row.markPrice > 0 ? item.row.markPrice : null;
        rawCandidates.push({
          instrumentName: item.row.instrumentName,
          optionType: item.optionType,
          bucket: bucketOf(absDelta),
          expiry,
          expiryLabel,
          dte,
          strike: item.strike,
          forward: round(item.forward, 2),
          moneynessPct: round(((item.strike - item.forward) / item.forward) * 100, 1),
          estDelta: round(item.estDelta, 3),
          markIv: round(item.markIv, 2),
          ivVsDvol: dvol !== null ? round(item.markIv - dvol, 2) : null,
          ivVsAtm: round(item.markIv - atmIv, 2),
          bidCoin: bidCoin === null ? null : round(bidCoin, 6),
          askCoin: askCoin === null ? null : round(askCoin, 6),
          markCoin: markCoin === null ? null : round(markCoin, 6),
          bidUsd: bidCoin === null ? null : round(bidCoin * item.forward, 2),
          askUsd: askCoin === null ? null : round(askCoin * item.forward, 2),
          markUsd: markCoin === null ? null : round(markCoin * item.forward, 2),
          spreadPct: spreadPctOf(bidCoin, askCoin),
          openInterest: round(item.row.openInterest ?? 0, 2),
          volumeUsd: round(item.row.volumeUsd ?? 0, 0),
        });
      }
    }
  }

  // Prefer quoted contracts with tighter spread and lower IV relative to DVOL / higher OI.
  rawCandidates.sort((a, b) => {
    const aQuoted = a.askCoin !== null && a.bidCoin !== null ? 0 : a.askCoin !== null ? 1 : 2;
    const bQuoted = b.askCoin !== null && b.bidCoin !== null ? 0 : b.askCoin !== null ? 1 : 2;
    if (aQuoted !== bQuoted) return aQuoted - bQuoted;
    const aSpreadPenalty = a.spreadPct !== null && a.spreadPct <= 15 ? 0 : 1;
    const bSpreadPenalty = b.spreadPct !== null && b.spreadPct <= 15 ? 0 : 1;
    if (aSpreadPenalty !== bSpreadPenalty) return aSpreadPenalty - bSpreadPenalty;
    if (a.markIv !== b.markIv) return a.markIv - b.markIv;
    return b.openInterest - a.openInterest || a.instrumentName.localeCompare(b.instrumentName);
  });

  const front = pickNearestTenor(termStructure, 10, 5, 21) ?? pickNearestTenor(termStructure, 7, 2, 35);
  const mid30 = pickNearestTenor(termStructure, 30, 18, 50);
  const far = pickNearestTenor(termStructure, 120, 60, 240);
  const far180 = pickNearestTenor(termStructure, 180, 110, 300);
  const slopeFarMinusFront = front && far ? round(far.atmIv - front.atmIv, 2) : null;
  const termSummary: IvTermSummary = {
    front, mid30, far, far180, slopeFarMinusFront,
    shape: classifyTermShape(slopeFarMinusFront),
  };

  // Spot proxy: nearest expiry forward (falls back to any term point).
  const spot = termStructure[0]?.forward ?? null;
  const regime = evaluateRegime({
    dvol,
    dvolChange24h,
    percentile365d: stats.d365.complete ? stats.d365.percentile : null,
    d365Complete: stats.d365.complete,
    sampleDays365: stats.d365.sampleDays,
    ivMinusRv,
    slopeFarMinusFront,
    farAtmIv: far?.atmIv ?? null,
  });

  return {
    currency,
    spot,
    dvol,
    dvolChange24h,
    dvolChange7d,
    rv,
    ivMinusRv,
    ivRvRatio,
    stats,
    termSummary,
    termStructure,
    straddles,
    candidates: rawCandidates.slice(0, MAX_CANDIDATES),
    regime,
  };
}

/** Builds a bounded history series for the selected window, joining nearest RV where available. */
export function buildHistorySeries(
  window: IvWindow,
  dailyDvol: readonly IvDvolCandle[],
  hourlyDvol: readonly IvDvolCandle[],
  rvPoints: readonly IvRvPoint[],
  nowMs: number,
): IvHistoryPoint[] {
  const days = window === '7d' ? 7 : window === '30d' ? 30 : window === '90d' ? 90 : 365;
  const cutoff = nowMs - days * DAY_MS;
  const useHourly = window === '7d' || window === '30d';
  const source = useHourly && hourlyDvol.length >= 24 ? hourlyDvol : dailyDvol;
  const sliced = source.filter(c => c.time >= cutoff);
  const maxRvGap = useHourly ? 2 * HOUR_MS : 18 * HOUR_MS;

  // Two-pointer nearest RV alignment (both arrays sorted ascending by time).
  const result: IvHistoryPoint[] = [];
  let rvIdx = 0;
  for (const candle of sliced) {
    let rv: number | null = null;
    if (rvPoints.length) {
      while (rvIdx + 1 < rvPoints.length && rvPoints[rvIdx + 1]!.time <= candle.time) rvIdx++;
      const left = rvPoints[rvIdx]!;
      const right = rvPoints[rvIdx + 1] ?? null;
      const chosen = right && Math.abs(right.time - candle.time) < Math.abs(left.time - candle.time) ? right : left;
      if (Math.abs(chosen.time - candle.time) <= maxRvGap) rv = round(chosen.value, 2);
    }
    result.push({
      time: candle.time,
      dvol: round(candle.close, 2),
      high: round(candle.high, 2),
      low: round(candle.low, 2),
      rv,
    });
  }

  // Cap 30d hourly to <= 360 points (every 2h) so payloads stay crisp and fast.
  if (result.length > 365) {
    const stride = Math.ceil(result.length / 365);
    const thinned: IvHistoryPoint[] = [];
    for (let i = 0; i < result.length; i += stride) thinned.push(result[i]!);
    const last = result.at(-1)!;
    if (thinned.at(-1)?.time !== last.time) thinned.push(last);
    return thinned;
  }
  return result;
}
