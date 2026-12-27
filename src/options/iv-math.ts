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
  openInterest: number | null;
  volumeUsd: number | null;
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
  openInterest: number | null;
  volumeUsd: number | null;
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
  totalOi: number | null;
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
const INV_SQRT2 = Math.SQRT1_2;
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const SQRT_2PI = Math.sqrt(2 * Math.PI);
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

/** Standard normal PDF φ(x) = exp(-x²/2) / √(2π). */
export function normalPdf(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/** Fast normal CDF given precomputed expHalfX2 = exp(-0.5 * x * x) (Abramowitz & Stegun 7.1.26). */
function normalCdfWithExp(x: number, expHalfX2: number): number {
  const ax = Math.abs(x) * INV_SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const halfTail = 0.5 * poly * expHalfX2;
  return x < 0 ? halfTail : 1 - halfTail;
}

/** Standard normal CDF via Abramowitz & Stegun 7.1.26 (max error < 1.5e-7; accurate negative tail to -37.5σ). */
export function normalCdf(x: number): number {
  if (x <= -37.5) return 0;
  if (x >= 8.5) return 1;
  return normalCdfWithExp(x, Math.exp(-0.5 * x * x));
}

export interface Black76Greeks {
  price: number;
  delta: number;
  gamma: number;
  /** Option price sensitivity per 1.00 (100 vol-pt) change in annualized sigma; divide by 100 for per-1% vol point. */
  vega: number;
  /** Calendar daily decay ∂V/∂t / 365. */
  thetaPerDay: number;
}

/**
 * Analytical Black-76 option price (discounted forward model; rate = 0 for inverse / futures-margined crypto options).
 * sigma is annualized volatility as a decimal (e.g. 0.55 for 55%). Safe at T <= 0 and sigma === 0 (intrinsic limit).
 */
export function black76Price(
  forward: number,
  strike: number,
  tYears: number,
  sigma: number,
  optionType: 'call' | 'put',
  rate = 0,
): number | null {
  if (
    !Number.isFinite(forward) || !Number.isFinite(strike) || !Number.isFinite(tYears)
    || !Number.isFinite(sigma) || !Number.isFinite(rate)
    || !(forward > 0) || !(strike > 0) || sigma < 0
  ) {
    return null;
  }
  const clampedT = tYears > 0 ? tYears : 0;
  const discount = rate === 0 ? 1 : Math.exp(-rate * clampedT);
  if (!Number.isFinite(discount) || !(discount > 0)) return null;
  const isCall = optionType === 'call';
  const intrinsic = isCall ? Math.max(0, forward - strike) : Math.max(0, strike - forward);
  if (clampedT === 0 || sigma === 0) {
    return discount * intrinsic;
  }
  const sqrtT = Math.sqrt(clampedT);
  const volSqrtT = sigma * sqrtT;
  if (!(volSqrtT > 0) || !Number.isFinite(volSqrtT)) {
    return discount * intrinsic;
  }
  const d1 = (Math.log(forward / strike) + 0.5 * volSqrtT * volSqrtT) / volSqrtT;
  const d2 = d1 - volSqrtT;
  const d1Sq = d1 * d1;
  const d2Sq = d2 * d2;
  const e1 = d1Sq <= 1406.25 ? Math.exp(-0.5 * d1Sq) : 0;
  // Exact Black-76 identity: exp(-0.5 * d2^2) = exp(-0.5 * d1^2) * (F / K), avoiding a second Math.exp in main domain.
  const e2 = d1Sq <= 64 && d2Sq <= 64 ? e1 * (forward / strike) : (d2Sq <= 1406.25 ? Math.exp(-0.5 * d2Sq) : 0);
  // Evaluate OTM side first to avoid (1 - eps) mantissa cancellation on deep ITM contracts, then add intrinsic via Put-Call parity.
  let otmVal: number;
  if (forward <= strike) {
    const nd1 = d1 <= -37.5 ? 0 : d1 >= 8.5 ? 1 : normalCdfWithExp(d1, e1);
    const nd2 = d2 <= -37.5 ? 0 : d2 >= 8.5 ? 1 : normalCdfWithExp(d2, e2);
    otmVal = Math.max(0, forward * nd1 - strike * nd2);
  } else {
    const nNegD1 = -d1 <= -37.5 ? 0 : -d1 >= 8.5 ? 1 : normalCdfWithExp(-d1, e1);
    const nNegD2 = -d2 <= -37.5 ? 0 : -d2 >= 8.5 ? 1 : normalCdfWithExp(-d2, e2);
    otmVal = Math.max(0, strike * nNegD2 - forward * nNegD1);
  }
  return discount * (intrinsic + otmVal);
}

/**
 * Analytical Black-76 price + Greeks sharing a single Gaussian exponential evaluation per contract.
 * Never produces NaN or Infinity across deep ITM/OTM wings or T <= 0 / sigma === 0 boundaries.
 */
export function black76Greeks(
  forward: number,
  strike: number,
  tYears: number,
  sigma: number,
  optionType: 'call' | 'put',
  rate = 0,
): Black76Greeks | null {
  if (
    !Number.isFinite(forward) || !Number.isFinite(strike) || !Number.isFinite(tYears)
    || !Number.isFinite(sigma) || !Number.isFinite(rate)
    || !(forward > 0) || !(strike > 0) || sigma < 0
  ) {
    return null;
  }
  const clampedT = tYears > 0 ? tYears : 0;
  const discount = rate === 0 ? 1 : Math.exp(-rate * clampedT);
  if (!Number.isFinite(discount) || !(discount > 0)) return null;
  const isCall = optionType === 'call';
  const intrinsic = isCall ? Math.max(0, forward - strike) : Math.max(0, strike - forward);
  if (clampedT === 0 || sigma === 0) {
    const delta = isCall
      ? (forward > strike ? discount : (clampedT > 0 && forward === strike ? 0.5 * discount : 0))
      : (forward < strike ? -discount : (clampedT > 0 && forward === strike ? -0.5 * discount : 0));
    return { price: discount * intrinsic, delta, gamma: 0, vega: 0, thetaPerDay: 0 };
  }
  const sqrtT = Math.sqrt(clampedT);
  const volSqrtT = sigma * sqrtT;
  if (!(volSqrtT > 0) || !Number.isFinite(volSqrtT)) {
    const delta = isCall ? (forward > strike ? discount : 0) : (forward < strike ? -discount : 0);
    return { price: discount * intrinsic, delta, gamma: 0, vega: 0, thetaPerDay: 0 };
  }
  const d1 = (Math.log(forward / strike) + 0.5 * volSqrtT * volSqrtT) / volSqrtT;
  const d2 = d1 - volSqrtT;
  const d1Sq = d1 * d1;
  const d2Sq = d2 * d2;
  const e1 = d1Sq <= 1406.25 ? Math.exp(-0.5 * d1Sq) : 0;
  const e2 = d1Sq <= 64 && d2Sq <= 64 ? e1 * (forward / strike) : (d2Sq <= 1406.25 ? Math.exp(-0.5 * d2Sq) : 0);
  const pdf1 = INV_SQRT_2PI * e1;
  const nd1 = d1 <= -37.5 ? 0 : d1 >= 8.5 ? 1 : normalCdfWithExp(d1, e1);
  let otmVal: number;
  if (forward <= strike) {
    const nd2 = d2 <= -37.5 ? 0 : d2 >= 8.5 ? 1 : normalCdfWithExp(d2, e2);
    otmVal = Math.max(0, forward * nd1 - strike * nd2);
  } else {
    const nNegD1 = -d1 <= -37.5 ? 0 : -d1 >= 8.5 ? 1 : normalCdfWithExp(-d1, e1);
    const nNegD2 = -d2 <= -37.5 ? 0 : -d2 >= 8.5 ? 1 : normalCdfWithExp(-d2, e2);
    otmVal = Math.max(0, strike * nNegD2 - forward * nNegD1);
  }
  const undiscounted = intrinsic + otmVal;
  const price = discount * undiscounted;
  const delta = discount * (isCall ? nd1 : nd1 - 1);
  const denomGamma = forward * volSqrtT;
  const gamma = denomGamma > 0 ? (discount * pdf1) / denomGamma : 0;
  const vega = discount * forward * sqrtT * pdf1;
  const timeDecayAnnual = -discount * (forward * pdf1 * sigma) / (2 * sqrtT) + rate * price;
  const thetaPerDay = Number.isFinite(timeDecayAnnual) ? timeDecayAnnual / 365 : 0;
  return {
    price: Number.isFinite(price) ? price : discount * intrinsic,
    delta: Number.isFinite(delta) ? delta : 0,
    gamma: Number.isFinite(gamma) ? gamma : 0,
    vega: Number.isFinite(vega) ? vega : 0,
    thetaPerDay,
  };
}

/**
 * Core OTM Black-76 implied volatility solver on pre-validated undiscounted OTM time value `targetOtm > 0`.
 * Uses Corrado-Miller / wing asymptotic rational seed + safeguarded Halley's method (1 Math.exp per step, 0 Math.log).
 */
function solveOtmTotalVol(
  targetOtm: number,
  forward: number,
  strike: number,
  lnFK: number,
): number | null {
  const otmIsCall = forward <= strike;
  const upper = otmIsCall ? forward : strike;
  if (!(targetOtm < upper)) return null;
  const absDiff = Math.abs(forward - strike);
  const halfDiff = 0.5 * absDiff;
  const geomMean = Math.sqrt(forward * strike);
  if (!(targetOtm > 0)) return 0;

  // Rational initial seed for total volatility s = sigma * sqrt(T):
  // 1) Corrado-Miller quadratic near ATM/moderate moneyness;
  // 2) Wing tail asymptotic s ≈ |ln(F/K)| / sqrt(-2 * ln(targetOtm / geomMean * sqrt(2π))) when discriminant <= 0.
  const sumFK = forward + strike;
  const vPlusHalf = targetOtm + halfDiff;
  const rad = vPlusHalf * vPlusHalf - (absDiff * absDiff) / Math.PI;
  let s: number;
  if (rad > 0) {
    s = (SQRT_2PI / sumFK) * (vPlusHalf + Math.sqrt(rad));
  } else {
    const absX = Math.abs(lnFK);
    const normV = Math.max(1e-300, (targetOtm / geomMean) * SQRT_2PI * (1 + 0.5 * absX));
    const negLn = -Math.log(normV);
    s = negLn > 0 ? absX / Math.sqrt(2 * negLn) : Math.sqrt(2 * absX);
  }
  const minS = 1e-8;
  const maxS = 40;
  if (!(s > minS)) s = 1e-4;
  else if (s > maxS) s = 4;

  let lo = minS;
  let hi = maxS;
  const tolPrice = Math.min(1e-9 * geomMean, 1e-6 * targetOtm);
  const fkRatio = forward / strike;

  for (let iter = 0; iter < 28; iter++) {
    const d1 = (lnFK + 0.5 * s * s) / s;
    const d2 = d1 - s;
    const d1Sq = d1 * d1;
    const d2Sq = d2 * d2;
    const e1 = d1Sq <= 1406.25 ? Math.exp(-0.5 * d1Sq) : 0;
    const e2 = d1Sq <= 64 && d2Sq <= 64 ? e1 * fkRatio : (d2Sq <= 1406.25 ? Math.exp(-0.5 * d2Sq) : 0);
    let modelOtm: number;
    if (otmIsCall) {
      const nd1 = d1 <= -37.5 ? 0 : d1 >= 8.5 ? 1 : normalCdfWithExp(d1, e1);
      const nd2 = d2 <= -37.5 ? 0 : d2 >= 8.5 ? 1 : normalCdfWithExp(d2, e2);
      modelOtm = forward * nd1 - strike * nd2;
    } else {
      const nNegD1 = -d1 <= -37.5 ? 0 : -d1 >= 8.5 ? 1 : normalCdfWithExp(-d1, e1);
      const nNegD2 = -d2 <= -37.5 ? 0 : -d2 >= 8.5 ? 1 : normalCdfWithExp(-d2, e2);
      modelOtm = strike * nNegD2 - forward * nNegD1;
    }
    const err = modelOtm - targetOtm;
    if (Math.abs(err) <= tolPrice) return s;
    if (err < 0) {
      if (s > lo) lo = s;
    } else if (s < hi) {
      hi = s;
    }
    if (hi - lo <= 1e-10 * Math.max(1, s)) {
      return 0.5 * (lo + hi);
    }
    const vegaS = forward * INV_SQRT_2PI * e1;
    if (vegaS > Math.min(1e-16 * geomMean, 1e-8 * targetOtm)) {
      // Exact analytical Halley correction: f''(s) / f'(s) = d1 * d2 / s
      const halleyDenom = vegaS - 0.5 * err * ((d1 * d2) / s);
      const stepDenom = halleyDenom > 0.15 * vegaS ? halleyDenom : vegaS;
      const candidate = s - err / stepDenom;
      if (candidate > lo && candidate < hi) {
        s = candidate;
        continue;
      }
    }
    s = hi > 8 * lo && lo > 0 && hi < maxS ? Math.sqrt(lo * hi) : 0.5 * (lo + hi);
  }
  return 0.5 * (lo + hi);
}

/**
 * Solves Black-76 annualized implied volatility (decimal, e.g. 0.55 for 55%) from an observed option price.
 * Converts ITM options to OTM via exact Put-Call parity before solving to eliminate intrinsic cancellation.
 * Returns 0 at exact intrinsic value, or null when inputs are invalid / violate no-arbitrage bounds.
 */
export function solveBlack76ImpliedVol(
  optionPrice: number,
  forward: number,
  strike: number,
  tYears: number,
  optionType: 'call' | 'put',
  rate = 0,
): number | null {
  if (
    !Number.isFinite(optionPrice) || !Number.isFinite(forward) || !Number.isFinite(strike)
    || !Number.isFinite(tYears) || !Number.isFinite(rate)
    || optionPrice < 0 || !(forward > 0) || !(strike > 0) || !(tYears > 0)
  ) {
    return null;
  }
  const discount = rate === 0 ? 1 : Math.exp(-rate * tYears);
  if (!Number.isFinite(discount) || !(discount > 0)) return null;
  const undiscounted = optionPrice / discount;
  const isCall = optionType === 'call';
  const intrinsic = isCall ? Math.max(0, forward - strike) : Math.max(0, strike - forward);
  const scale = Math.max(1, forward, strike);
  if (undiscounted < intrinsic - 1e-9 * scale) return null;
  const targetOtm = undiscounted - intrinsic;
  if (targetOtm <= 0) return 0;
  const sqrtT = Math.sqrt(tYears);
  if (!(sqrtT > 0) || !Number.isFinite(sqrtT)) return null;
  const totalVol = solveOtmTotalVol(targetOtm, forward, strike, Math.log(forward / strike));
  if (totalVol === null) return null;
  const sigma = totalVol / sqrtT;
  return Number.isFinite(sigma) && sigma >= 0 ? sigma : null;
}

export interface OptionChainBatchInput {
  readonly count: number;
  readonly prices: Float64Array | readonly number[];
  readonly forwards: Float64Array | readonly number[];
  readonly strikes: Float64Array | readonly number[];
  readonly tYears: Float64Array | readonly number[];
  /** 1 for Call, 0 for Put. */
  readonly isCall: Uint8Array | readonly number[];
  readonly rate?: number;
}

export interface OptionChainBatchOutput {
  readonly impliedVols: Float64Array;
  readonly deltas: Float64Array;
  readonly gammas: Float64Array;
  readonly vegas: Float64Array;
  readonly thetasPerDay: Float64Array;
  /** 1 when IV + Greeks solved cleanly, 0 when invalid / arbitrage-violating. */
  readonly valid: Uint8Array;
}

/**
 * High-throughput vectorized SoA batch solver for option chain implied volatility & analytical Greeks.
 * Caches per-expiry (sqrtT, discount) and per-forward ln(F) across adjacent contracts, solves IV via
 * OTM parity + rational seed + Halley's method, and computes all Greeks in a single fused pass.
 */
export function solveOptionChainIvGreeksBatch(
  input: OptionChainBatchInput,
  out?: OptionChainBatchOutput,
): OptionChainBatchOutput {
  const n = Math.max(0, Math.floor(input.count));
  const rate = input.rate ?? 0;
  const result: OptionChainBatchOutput = out && out.impliedVols.length >= n
    ? out
    : {
        impliedVols: new Float64Array(n),
        deltas: new Float64Array(n),
        gammas: new Float64Array(n),
        vegas: new Float64Array(n),
        thetasPerDay: new Float64Array(n),
        valid: new Uint8Array(n),
      };
  const { prices, forwards, strikes, tYears, isCall } = input;
  const { impliedVols, deltas, gammas, vegas, thetasPerDay, valid } = result;

  if (!Number.isFinite(rate)) {
    for (let i = 0; i < n; i++) {
      impliedVols[i] = 0; deltas[i] = 0; gammas[i] = 0; vegas[i] = 0; thetasPerDay[i] = 0; valid[i] = 0;
    }
    return result;
  }

  let cachedT = -1;
  let sqrtT = 0;
  let invSqrtT = 0;
  let discount = 1;
  let invDiscount = 1;
  let cachedF = -1;
  let lnF = 0;
  let cachedK = -1;
  let lnFK = 0;
  let fkRatio = 1;
  let absDiffFK = 0;
  let halfDiffFK = 0;
  let sumFK = 0;
  let geomMeanFK = 0;
  let radConstFK = 0;
  let prevSolvedS = 0;
  let prevSolvedLnFK = 0;
  let smileSlope = 0;
  const INV_365 = 1 / 365;

  for (let i = 0; i < n; i++) {
    const price = prices[i]!;
    const F = forwards[i]!;
    const K = strikes[i]!;
    const T = tYears[i]!;
    const callFlag = isCall[i]! !== 0;

    if (
      !Number.isFinite(price) || !Number.isFinite(F) || !Number.isFinite(K) || !Number.isFinite(T)
      || price < 0 || !(F > 0) || !(K > 0) || !(T > 0)
    ) {
      impliedVols[i] = 0; deltas[i] = 0; gammas[i] = 0; vegas[i] = 0; thetasPerDay[i] = 0; valid[i] = 0;
      continue;
    }

    if (T !== cachedT) {
      cachedT = T;
      sqrtT = Math.sqrt(T);
      invSqrtT = 1 / sqrtT;
      discount = rate === 0 ? 1 : Math.exp(-rate * T);
      invDiscount = 1 / discount;
      cachedK = -1;
      prevSolvedS = 0;
      prevSolvedLnFK = 0;
      smileSlope = 0;
    }
    if (F !== cachedF) {
      cachedF = F;
      lnF = Math.log(F);
      cachedK = -1;
    }
    if (K !== cachedK) {
      cachedK = K;
      lnFK = lnF - Math.log(K);
      fkRatio = F / K;
      absDiffFK = Math.abs(F - K);
      halfDiffFK = 0.5 * absDiffFK;
      sumFK = F + K;
      geomMeanFK = Math.sqrt(F * K);
      radConstFK = (absDiffFK * absDiffFK) * (1 / Math.PI);
    }

    const undiscounted = price * invDiscount;
    const intrinsic = callFlag ? (F > K ? F - K : 0) : (K > F ? K - F : 0);
    const scale = F > K ? (F > 1 ? F : 1) : (K > 1 ? K : 1);
    if (undiscounted < intrinsic - 1e-9 * scale) {
      impliedVols[i] = 0; deltas[i] = 0; gammas[i] = 0; vegas[i] = 0; thetasPerDay[i] = 0; valid[i] = 0;
      continue;
    }
    const targetOtm = undiscounted - intrinsic;
    if (targetOtm <= 0) {
      impliedVols[i] = 0;
      deltas[i] = callFlag
        ? (F > K ? discount : (F === K ? 0.5 * discount : 0))
        : (F < K ? -discount : (F === K ? -0.5 * discount : 0));
      gammas[i] = 0;
      vegas[i] = 0;
      thetasPerDay[i] = 0;
      valid[i] = 1;
      continue;
    }

    const otmIsCall = F <= K;
    const upper = otmIsCall ? F : K;
    if (!(targetOtm < upper)) {
      impliedVols[i] = 0; deltas[i] = 0; gammas[i] = 0; vegas[i] = 0; thetasPerDay[i] = 0; valid[i] = 0;
      continue;
    }

    // Warm-start from adjacent strike smile continuation within the same expiry, falling back to Corrado-Miller / wing seed
    let s = 0;
    if (prevSolvedS > 0) {
      const dLn = lnFK - prevSolvedLnFK;
      if (dLn >= -0.30 && dLn <= 0.30) {
        s = prevSolvedS + smileSlope * dLn;
      }
    }
    if (!(s > 1e-6 && s < 20)) {
      const vPlusHalf = targetOtm + halfDiffFK;
      const rad = vPlusHalf * vPlusHalf - radConstFK;
      if (rad > 0) {
        s = (SQRT_2PI / sumFK) * (vPlusHalf + Math.sqrt(rad));
      } else {
        const absX = Math.abs(lnFK);
        const normV = Math.max(1e-300, (targetOtm / geomMeanFK) * SQRT_2PI * (1 + 0.5 * absX));
        const negLn = -Math.log(normV);
        s = negLn > 0 ? absX / Math.sqrt(2 * negLn) : Math.sqrt(2 * absX);
      }
      if (!(s > 1e-8)) s = 1e-4;
      else if (s > 40) s = 4;
    }

    let lo = 1e-8;
    let hi = 40;
    const tolPrice = Math.min(1e-8 * geomMeanFK, 1e-6 * targetOtm);
    let d1 = 0;
    let e1 = 0;
    let haveGreeksState = false;

    for (let iter = 0; iter < 28; iter++) {
      d1 = (lnFK + 0.5 * s * s) / s;
      const d2 = d1 - s;
      const d1Sq = d1 * d1;
      const d2Sq = d2 * d2;
      e1 = d1Sq <= 1406.25 ? Math.exp(-0.5 * d1Sq) : 0;
      const e2 = d1Sq <= 64 && d2Sq <= 64 ? e1 * fkRatio : (d2Sq <= 1406.25 ? Math.exp(-0.5 * d2Sq) : 0);
      let modelOtm: number;
      if (otmIsCall) {
        const nd1 = d1 <= -37.5 ? 0 : d1 >= 8.5 ? 1 : normalCdfWithExp(d1, e1);
        const nd2 = d2 <= -37.5 ? 0 : d2 >= 8.5 ? 1 : normalCdfWithExp(d2, e2);
        modelOtm = F * nd1 - K * nd2;
      } else {
        const nNegD1 = -d1 <= -37.5 ? 0 : -d1 >= 8.5 ? 1 : normalCdfWithExp(-d1, e1);
        const nNegD2 = -d2 <= -37.5 ? 0 : -d2 >= 8.5 ? 1 : normalCdfWithExp(-d2, e2);
        modelOtm = K * nNegD2 - F * nNegD1;
      }
      const err = modelOtm - targetOtm;
      if (Math.abs(err) <= tolPrice) {
        haveGreeksState = true;
        break;
      }
      if (err < 0) {
        if (s > lo) lo = s;
      } else if (s < hi) {
        hi = s;
      }
      if (hi - lo <= 1e-10 * Math.max(1, s)) {
        s = 0.5 * (lo + hi);
        break;
      }
      const vegaS = F * INV_SQRT_2PI * e1;
      if (vegaS > Math.min(1e-16 * geomMeanFK, 1e-8 * targetOtm)) {
        const halleyDenom = vegaS - 0.5 * err * ((d1 * d2) / s);
        const stepDenom = halleyDenom > 0.15 * vegaS ? halleyDenom : vegaS;
        const ds = err / stepDenom;
        const candidate = s - ds;
        if (candidate > lo && candidate < hi) {
          // Cubic convergence of Halley: once |ds / s| <= 1e-3 in main domain, post-step error is < 2e-7
          if (Math.abs(ds) <= 1e-3 * candidate && d1Sq <= 16) {
            s = candidate;
            const d1Next = (lnFK + 0.5 * s * s) / s;
            const dd1 = d1Next - d1;
            if (Math.abs(dd1) <= 5e-3) {
              // 3rd-order Hermite Taylor update of exp(-0.5 * d1^2): accurate to < 1e-9 without extra Math.exp
              e1 = e1 * (1 - d1 * dd1 + 0.5 * (d1Sq - 1) * dd1 * dd1 - (1 / 6) * d1 * (d1Sq - 3) * dd1 * dd1 * dd1);
              d1 = d1Next;
              haveGreeksState = true;
            }
            break;
          }
          s = candidate;
          continue;
        }
      }
      s = hi > 8 * lo && lo > 0 && hi < 40 ? Math.sqrt(lo * hi) : 0.5 * (lo + hi);
    }

    const sigma = s * invSqrtT;
    if (!Number.isFinite(sigma) || sigma < 0) {
      impliedVols[i] = 0; deltas[i] = 0; gammas[i] = 0; vegas[i] = 0; thetasPerDay[i] = 0; valid[i] = 0;
      continue;
    }

    if (prevSolvedS > 0) {
      const dLn = lnFK - prevSolvedLnFK;
      if (Math.abs(dLn) > 1e-4 && Math.abs(dLn) < 0.25) {
        const rawSlope = (s - prevSolvedS) / dLn;
        smileSlope = rawSlope < -2 ? -2 : rawSlope > 2 ? 2 : rawSlope;
      }
    }
    if (lnFK !== prevSolvedLnFK || prevSolvedS === 0) {
      prevSolvedS = s;
      prevSolvedLnFK = lnFK;
    }

    impliedVols[i] = sigma;
    valid[i] = 1;
    if (s === 0) {
      deltas[i] = callFlag ? (F > K ? discount : 0) : (F < K ? -discount : 0);
      gammas[i] = 0;
      vegas[i] = 0;
      thetasPerDay[i] = 0;
      continue;
    }

    if (!haveGreeksState) {
      d1 = (lnFK + 0.5 * s * s) / s;
      const d1Sq = d1 * d1;
      e1 = d1Sq <= 1406.25 ? Math.exp(-0.5 * d1Sq) : 0;
    }
    const pdf1 = INV_SQRT_2PI * e1;
    const nd1 = d1 <= -37.5 ? 0 : d1 >= 8.5 ? 1 : normalCdfWithExp(d1, e1);
    const discPdf1 = discount * pdf1;
    deltas[i] = discount * (callFlag ? nd1 : nd1 - 1);
    gammas[i] = discPdf1 / (F * s);
    vegas[i] = discPdf1 * F * sqrtT;
    thetasPerDay[i] = (-discPdf1 * F * sigma * 0.5 * invSqrtT + rate * price) * INV_365;
  }

  return result;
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
  const closes: number[] = [];
  let low = Infinity;
  let high = -Infinity;
  for (const c of dailyCandles) {
    if (!Number.isFinite(c.time) || c.time < cutoff || !Number.isFinite(c.close) || c.close < 0) continue;
    closes.push(c.close);
    const cLow = Number.isFinite(c.low) && c.low >= 0 ? Math.min(c.low, c.close) : c.close;
    const cHigh = Number.isFinite(c.high) && c.high >= 0 ? Math.max(c.high, c.close) : c.close;
    if (cLow < low) low = cLow;
    if (cHigh > high) high = cHigh;
  }
  const sampleDays = closes.length;
  if (!sampleDays) {
    return { days, sampleDays: 0, complete: false, low: null, high: null, median: null, percentile: null, ivRank: null };
  }
  closes.sort((a, b) => a - b);
  const mid = Math.floor(sampleDays / 2);
  const median = sampleDays % 2 === 1 ? closes[mid]! : (closes[mid - 1]! + closes[mid]!) / 2;
  let percentile: number | null = null;
  let ivRank: number | null = null;
  if (currentDvol !== null && Number.isFinite(currentDvol)) {
    let below = 0, equal = 0;
    for (const v of closes) {
      if (v < currentDvol) below++;
      else if (v === currentDvol) equal++;
    }
    percentile = round(((below + 0.5 * equal) / sampleDays) * 100, 1);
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
    if (!Number.isFinite(c.time) || !Number.isFinite(c.close) || c.close < 0) continue;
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

const latestValidCandle = (candles: readonly IvDvolCandle[]): IvDvolCandle | null => {
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i]!;
    if (Number.isFinite(c.time) && Number.isFinite(c.close) && c.close >= 0) return c;
  }
  return null;
};

const latestValidRvPoint = (points: readonly IvRvPoint[]): IvRvPoint | null => {
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]!;
    if (Number.isFinite(p.time) && Number.isFinite(p.value) && p.value >= 0) return p;
  }
  return null;
};

const finiteNonNegOrNull = (v: number | null | undefined): number | null =>
  v !== null && v !== undefined && Number.isFinite(v) && v >= 0 ? v : null;

export function buildCurrencyMetrics(input: {
  currency: IvCurrency;
  nowMs: number;
  dailyDvol: readonly IvDvolCandle[];
  dailyComplete?: boolean;
  hourlyDvol: readonly IvDvolCandle[];
  /** When false (live hourly DVOL stalled beyond staleMs), suppress dailyDvol fallback so stale DVOL never mixes with fresh RV/chain (L217). */
  hourlyFresh?: boolean;
  rvPoints: readonly IvRvPoint[];
  bookRows: readonly IvBookRow[];
  instruments: ReadonlyMap<string, IvInstrumentMeta>;
}): IvCurrencyMetrics {
  const { currency, nowMs, dailyDvol, dailyComplete = true, hourlyDvol, hourlyFresh = true, rvPoints, bookRows, instruments } = input;
  const latestHourly = hourlyFresh ? latestValidCandle(hourlyDvol) : null;
  const latestDaily = latestValidCandle(dailyDvol);
  // Daily candles are anchored at 00:00 UTC; live hourly candles have timestamp >= today's 00:00 UTC unless hourly stalled.
  const latestCandle = !hourlyFresh
    ? null
    : latestHourly && latestDaily
      ? (latestHourly.time >= latestDaily.time ? latestHourly : latestDaily)
      : (latestHourly ?? latestDaily);
  const dvol = latestCandle ? round(latestCandle.close, 2) : null;

  const ref24h = dvol !== null
    ? (findReferenceClose(hourlyDvol, nowMs - DAY_MS, 4 * HOUR_MS, HOUR_MS)
      ?? findReferenceClose(dailyDvol, nowMs - DAY_MS, 36 * HOUR_MS, 0, latestDaily?.time))
    : null;
  const ref7d = dvol !== null
    ? (findReferenceClose(hourlyDvol, nowMs - 7 * DAY_MS, 6 * HOUR_MS, HOUR_MS)
      ?? findReferenceClose(dailyDvol, nowMs - 7 * DAY_MS, 36 * HOUR_MS, 0, latestDaily?.time))
    : null;
  const dvolChange24h = dvol !== null && ref24h !== null ? round(dvol - ref24h, 2) : null;
  const dvolChange7d = dvol !== null && ref7d !== null ? round(dvol - ref7d, 2) : null;

  const latestRv = latestValidRvPoint(rvPoints);
  const rv = latestRv ? round(latestRv.value, 2) : null;
  const ivMinusRv = dvol !== null && rv !== null ? round(dvol - rv, 2) : null;
  const ivRvRatio = dvol !== null && rv !== null && rv > 0 ? round(dvol / rv, 2) : null;

  const stats = {
    d30: computeWindowStats(dailyDvol, dvol, nowMs, 30, dailyComplete),
    d90: computeWindowStats(dailyDvol, dvol, nowMs, 90, dailyComplete),
    d365: computeWindowStats(dailyDvol, dvol, nowMs, 365, dailyComplete),
  };

  // Join book summaries with active instrument metadata and group by expiry (precomputing sqrt(T) per expiry).
  const byExpiry = new Map<number, ParsedOptionRow[]>();
  const sqrtTByExpiry = new Map<number, number>();
  for (const row of bookRows) {
    if (
      row.markIv === null || !Number.isFinite(row.markIv) || !(row.markIv > 0)
      || row.underlyingPrice === null || !Number.isFinite(row.underlyingPrice) || !(row.underlyingPrice > 0)
    ) {
      continue;
    }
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
    if (!Number.isFinite(expiry) || !Number.isFinite(strike) || !(strike > 0)) continue;
    const dte = (expiry - nowMs) / DAY_MS;
    if (dte < 0.5) continue;
    let sqrtT = sqrtTByExpiry.get(expiry);
    if (sqrtT === undefined) {
      sqrtT = Math.sqrt(dte / 365);
      sqrtTByExpiry.set(expiry, sqrtT);
    }
    const volSqrtT = (row.markIv / 100) * sqrtT;
    let estDelta: number | null = null;
    if (volSqrtT > 0 && Number.isFinite(volSqrtT)) {
      const d1 = (Math.log(row.underlyingPrice / strike) + 0.5 * volSqrtT * volSqrtT) / volSqrtT;
      const callDelta = normalCdf(d1);
      estDelta = optionType === 'call' ? callDelta : callDelta - 1;
    }
    let list = byExpiry.get(expiry);
    if (!list) {
      list = [];
      byExpiry.set(expiry, list);
    }
    list.push({ row, expiry, dte, strike, optionType, forward: row.underlyingPrice, markIv: row.markIv, estDelta });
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
    let openInterest = 0, hasOpenInterest = false;
    let volumeUsd = 0, hasVolumeUsd = false;
    for (const item of group) {
      const rowOi = finiteNonNegOrNull(item.row.openInterest);
      if (rowOi !== null) {
        openInterest += rowOi;
        hasOpenInterest = true;
      }
      const rowVol = finiteNonNegOrNull(item.row.volumeUsd);
      if (rowVol !== null) {
        volumeUsd += rowVol;
        hasVolumeUsd = true;
      }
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
      openInterest: hasOpenInterest ? round(openInterest, 2) : null,
      volumeUsd: hasVolumeUsd ? round(volumeUsd, 0) : null,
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
        const callOi = finiteNonNegOrNull(atmCall.row.openInterest);
        const putOi = finiteNonNegOrNull(atmPut.row.openInterest);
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
          totalOi: callOi !== null && putOi !== null ? round(callOi + putOi, 2) : null,
        });
      }

      for (const item of group) {
        if (item.estDelta === null) continue;
        const absDelta = Math.abs(item.estDelta);
        if (absDelta < 0.10 || absDelta > 0.55) continue;
        const bidCoin = item.row.bidPrice !== null && Number.isFinite(item.row.bidPrice) && item.row.bidPrice > 0 ? item.row.bidPrice : null;
        const askCoin = item.row.askPrice !== null && Number.isFinite(item.row.askPrice) && item.row.askPrice > 0 ? item.row.askPrice : null;
        const markCoin = item.row.markPrice !== null && Number.isFinite(item.row.markPrice) && item.row.markPrice > 0 ? item.row.markPrice : null;
        const candOi = finiteNonNegOrNull(item.row.openInterest);
        const candVolUsd = finiteNonNegOrNull(item.row.volumeUsd);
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
          openInterest: candOi === null ? null : round(candOi, 2),
          volumeUsd: candVolUsd === null ? null : round(candVolUsd, 0),
        });
      }
    }
  }

  // Prefer quoted contracts with tighter spread and lower IV relative to DVOL / higher OI (null OI ranked after known values).
  rawCandidates.sort((a, b) => {
    const aQuoted = a.askCoin !== null && a.bidCoin !== null ? 0 : a.askCoin !== null ? 1 : 2;
    const bQuoted = b.askCoin !== null && b.bidCoin !== null ? 0 : b.askCoin !== null ? 1 : 2;
    if (aQuoted !== bQuoted) return aQuoted - bQuoted;
    const aSpreadPenalty = a.spreadPct !== null && a.spreadPct <= 15 ? 0 : 1;
    const bSpreadPenalty = b.spreadPct !== null && b.spreadPct <= 15 ? 0 : 1;
    if (aSpreadPenalty !== bSpreadPenalty) return aSpreadPenalty - bSpreadPenalty;
    if (a.markIv !== b.markIv) return a.markIv - b.markIv;
    if (a.openInterest !== b.openInterest) {
      if (a.openInterest === null) return 1;
      if (b.openInterest === null) return -1;
      return b.openInterest - a.openInterest;
    }
    return a.instrumentName.localeCompare(b.instrumentName);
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
  const sliced = source.filter(c => Number.isFinite(c.time) && c.time >= cutoff && Number.isFinite(c.close) && c.close >= 0);
  const validRvs = rvPoints.filter(p => Number.isFinite(p.time) && Number.isFinite(p.value) && p.value >= 0);
  const maxRvGap = useHourly ? 2 * HOUR_MS : 18 * HOUR_MS;

  // Two-pointer nearest RV alignment (both arrays sorted ascending by time).
  const result: IvHistoryPoint[] = [];
  let rvIdx = 0;
  for (const candle of sliced) {
    let rv: number | null = null;
    if (validRvs.length) {
      while (rvIdx + 1 < validRvs.length && validRvs[rvIdx + 1]!.time <= candle.time) rvIdx++;
      const left = validRvs[rvIdx]!;
      const right = validRvs[rvIdx + 1] ?? null;
      const chosen = right && Math.abs(right.time - candle.time) < Math.abs(left.time - candle.time) ? right : left;
      if (Math.abs(chosen.time - candle.time) <= maxRvGap) rv = round(chosen.value, 2);
    }
    const cHigh = Number.isFinite(candle.high) && candle.high >= 0 ? Math.max(candle.high, candle.close) : candle.close;
    const cLow = Number.isFinite(candle.low) && candle.low >= 0 ? Math.min(candle.low, candle.close) : candle.close;
    result.push({
      time: candle.time,
      dvol: round(candle.close, 2),
      high: round(cHigh, 2),
      low: round(cLow, 2),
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
