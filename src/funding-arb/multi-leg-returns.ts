// 原生跨所 4/6/8 腿资金费率套利求解器：15m 盘口对数收益提取、共同时间点半正定协方差矩阵与场所杠杆/MMR 档位模块。
// 零 node:* 依赖：严格过滤休市平线（marketStatus !== 'open' / bookOffset === 0 / 连续零收益冻结）、
// 过期报价（L208）、跨所 [0.5, 2.0] 中价异常与跨命名空间混配（crypto:* 与 equity:* 物理隔离）。
import {
  FUNDING_ARB_MAX_FUTURE_SKEW_MS,
  FUNDING_ARB_MID_RATIO_MAX,
  FUNDING_ARB_MID_RATIO_MIN,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_WINDOW_RULES,
  fundingArbBucketFloor,
  isLegBookFresh,
  isLegFundingFresh,
  isSyntheticSpotVenue,
  reageSnapshot,
  selectLegBidAsk,
  stripExpiredLegFields,
  type FundingArbCategory,
  type FundingArbMarketSnapshot,
  type FundingArbVarTier,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbWindow,
} from './types.ts';
import {
  MULTI_LEG_BOOK_TIME_BIAS,
  type MultiLegSampleSeries,
  type MultiLegVenueMarginSpec,
} from './multi-leg-types.ts';

/** 每日 15 分钟桶数量（24 * 4 = 96），用于将 15m 对数收益方差折算为 1 日方差。 */
export const DAILY_BUCKETS_15M = 96;
/** 参与协方差矩阵的最低共同有效 15m 收益样本数（4 小时 = 16 个 15m 收益步，与 24h 稳定度门槛对齐）。 */
export const MIN_COMMON_RETURN_SAMPLES = 16;
/** 单标的 1 日波动率安全下限（0.5%/日），防止极低波或残余平线虚增百倍风险杠杆。 */
export const MIN_DAILY_VOL = 0.005;
/** 单标的 1 日波动率安全上限（80%/日），防止异常脏跳点淹没数值精度。 */
export const MAX_DAILY_VOL = 0.80;
/** 单根 15m K 线最大合理对数收益（ln(2) ≈ 69.3%），超出视为未复权拆合股或错码异常跳点予以剔除。 */
const MAX_SINGLE_STEP_ABS_LOG_RETURN = Math.LN2;
/** 判定价格完全冻结的对数收益绝对值死区。 */
const FLATLINE_EPS = 1e-9;

export const MAJOR_CRYPTO_SYMBOLS: ReadonlySet<string> = new Set([
  'BTC',
  'ETH',
  'SOL',
  'BNB',
  'XRP',
]);

const DEFAULT_VENUE_MARGIN_SPECS: readonly MultiLegVenueMarginSpec[] = [
  { venue: 'binance', majorCryptoMaxLeverage: 50, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.01, altCryptoMmr: 0.02, equityMmr: 0.05 },
  { venue: 'bybit', majorCryptoMaxLeverage: 50, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.01, altCryptoMmr: 0.02, equityMmr: 0.05 },
  { venue: 'okx', majorCryptoMaxLeverage: 50, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.01, altCryptoMmr: 0.02, equityMmr: 0.05 },
  { venue: 'bitget', majorCryptoMaxLeverage: 50, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.01, altCryptoMmr: 0.02, equityMmr: 0.05 },
  { venue: 'gate', majorCryptoMaxLeverage: 50, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.01, altCryptoMmr: 0.02, equityMmr: 0.05 },
  { venue: 'kraken', majorCryptoMaxLeverage: 25, altCryptoMaxLeverage: 15, equityMaxLeverage: 10, majorCryptoMmr: 0.01, altCryptoMmr: 0.025, equityMmr: 0.05 },
  { venue: 'hyperliquid', majorCryptoMaxLeverage: 40, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.0125, altCryptoMmr: 0.025, equityMmr: 0.05 },
  { venue: 'lighter', majorCryptoMaxLeverage: 25, altCryptoMaxLeverage: 15, equityMaxLeverage: 10, majorCryptoMmr: 0.02, altCryptoMmr: 0.03, equityMmr: 0.05 },
  { venue: 'aster', majorCryptoMaxLeverage: 40, altCryptoMaxLeverage: 20, equityMaxLeverage: 10, majorCryptoMmr: 0.0125, altCryptoMmr: 0.025, equityMmr: 0.05 },
  { venue: 'rh-lighter', majorCryptoMaxLeverage: 20, altCryptoMaxLeverage: 12, equityMaxLeverage: 10, majorCryptoMmr: 0.02, altCryptoMmr: 0.03, equityMmr: 0.05 },
  { venue: 'entropy', majorCryptoMaxLeverage: 20, altCryptoMaxLeverage: 10, equityMaxLeverage: 10, majorCryptoMmr: 0.02, altCryptoMmr: 0.03, equityMmr: 0.05 },
  { venue: 'variational', majorCryptoMaxLeverage: 20, altCryptoMaxLeverage: 10, equityMaxLeverage: 10, majorCryptoMmr: 0.02, altCryptoMmr: 0.03, equityMmr: 0.05 },
  { venue: 'hl-xyz', majorCryptoMaxLeverage: 20, altCryptoMaxLeverage: 10, equityMaxLeverage: 15, majorCryptoMmr: 0.02, altCryptoMmr: 0.03, equityMmr: 0.04 },
  { venue: 'ostium', majorCryptoMaxLeverage: 20, altCryptoMaxLeverage: 10, equityMaxLeverage: 15, majorCryptoMmr: 0.02, altCryptoMmr: 0.03, equityMmr: 0.04 },
];

export const NATIVE_PERP_MARGIN_SPECS: ReadonlyMap<FundingArbVenueId, MultiLegVenueMarginSpec> = new Map(
  DEFAULT_VENUE_MARGIN_SPECS.map(spec => [spec.venue, spec]),
);

const FALLBACK_SPEC: MultiLegVenueMarginSpec = {
  venue: 'binance',
  majorCryptoMaxLeverage: 20,
  altCryptoMaxLeverage: 10,
  equityMaxLeverage: 10,
  majorCryptoMmr: 0.02,
  altCryptoMmr: 0.03,
  equityMmr: 0.05,
};

export interface ResolvedLegMarginParams {
  physicalMaxLeverage: number;
  effectiveMaxLeverage: number;
  mmr: number;
}

/**
 * 解析单腿在原生永续场所的物理最大杠杆、用户封顶后的生效最大杠杆与维持保证金率。
 */
export function resolveVenueLegMargin(
  venue: FundingArbVenueId,
  category: FundingArbCategory,
  symbol: string,
  userMaxLeverage: number,
  overrides?: Readonly<Partial<Record<FundingArbVenueId, Partial<MultiLegVenueMarginSpec>>>>,
): ResolvedLegMarginParams {
  const base = NATIVE_PERP_MARGIN_SPECS.get(venue) ?? FALLBACK_SPEC;
  const ov = overrides?.[venue];
  const isMajor = category === 'crypto' && MAJOR_CRYPTO_SYMBOLS.has(symbol.toUpperCase());

  let physicalMaxLeverage: number;
  let mmr: number;
  if (category === 'equity') {
    physicalMaxLeverage = ov?.equityMaxLeverage ?? base.equityMaxLeverage;
    mmr = ov?.equityMmr ?? base.equityMmr;
  } else if (isMajor) {
    physicalMaxLeverage = ov?.majorCryptoMaxLeverage ?? base.majorCryptoMaxLeverage;
    mmr = ov?.majorCryptoMmr ?? base.majorCryptoMmr;
  } else {
    physicalMaxLeverage = ov?.altCryptoMaxLeverage ?? base.altCryptoMaxLeverage;
    mmr = ov?.altCryptoMmr ?? base.altCryptoMmr;
  }

  const safePhysLev = Number.isFinite(physicalMaxLeverage) && physicalMaxLeverage >= 1 ? physicalMaxLeverage : 1;
  const safeUserLev = Number.isFinite(userMaxLeverage) && userMaxLeverage >= 1 ? userMaxLeverage : 1;
  const effectiveMaxLeverage = Math.max(1, Math.min(safeUserLev, safePhysLev));
  const safeMmr = Number.isFinite(mmr) && mmr > 0 && mmr < 0.5 ? mmr : 0.03;

  return {
    physicalMaxLeverage: safePhysLev,
    effectiveMaxLeverage,
    mmr: safeMmr,
  };
}

function liveReferencePrice(leg: FundingArbVenueLeg, evalNow: number, varTier: FundingArbVarTier): number | null {
  if (isLegBookFresh(leg, evalNow)) {
    const ba = selectLegBidAsk(leg, varTier);
    if (ba.bid !== null && ba.ask !== null && ba.bid > 0 && ba.ask >= ba.bid && Number.isFinite(ba.bid + ba.ask)) {
      return (ba.bid + ba.ask) / 2;
    }
  }
  if (leg.mark !== null && Number.isFinite(leg.mark) && leg.mark > 0) {
    return leg.mark;
  }
  return null;
}

function medianSorted(sorted: readonly number[]): number {
  const n = sorted.length;
  const mid = n >>> 1;
  return (n & 1) === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

/**
 * 过滤同标的下可参与原生永续多腿对冲的有效腿：
 * - 排除期现合成腿（`hl-spot` / `hl-staked`）、非开市腿（`marketStatus !== 'open'`）、倍率未对齐腿（`scaled === true`）；
 * - 执行 L208 时效复核（过期资金费直接淘汰，过期盘口剥离为 `null`）；
 * - 执行跨所 `[0.5, 2.0]` 实时价格量级防护：两腿比值超界整组拒绝，>=3 腿剔除偏离中位数 [0.5x, 2.0x] 外的异常腿。
 */
export function filterEligibleAssetLegs(
  rawLegs: readonly FundingArbVenueLeg[],
  evalNow: number,
  varTier: FundingArbVarTier,
): FundingArbVenueLeg[] {
  const candidates: Array<{ leg: FundingArbVenueLeg; refPrice: number | null }> = [];
  const seenVenues = new Set<FundingArbVenueId>();

  for (const raw of rawLegs) {
    if (isSyntheticSpotVenue(raw.venue)) continue;
    if (raw.marketStatus !== 'open') continue;
    if (raw.scaled) continue;
    if (!Number.isFinite(raw.annualized)) continue;
    if (!isLegFundingFresh(raw, evalNow)) continue;
    if (seenVenues.has(raw.venue)) continue;
    const aged = stripExpiredLegFields(raw, evalNow);
    seenVenues.add(aged.venue);
    candidates.push({
      leg: aged,
      refPrice: liveReferencePrice(aged, evalNow, varTier),
    });
  }

  if (candidates.length < 2) return [];

  const priced = candidates
    .map(c => c.refPrice)
    .filter((p): p is number => p !== null)
    .sort((a, b) => a - b);

  if (priced.length === 2) {
    const ratio = priced[1]! / priced[0]!;
    if (!Number.isFinite(ratio) || ratio < FUNDING_ARB_MID_RATIO_MIN || ratio > FUNDING_ARB_MID_RATIO_MAX) {
      // 仅两家有报价且偏离超 2 倍时无法仲裁真假同名标的，整组剔除防错配。
      return [];
    }
  } else if (priced.length >= 3) {
    const anchor = medianSorted(priced);
    const filtered = candidates.filter(c => {
      if (c.refPrice === null) return true;
      const ratio = c.refPrice / anchor;
      return Number.isFinite(ratio) && ratio >= FUNDING_ARB_MID_RATIO_MIN && ratio <= FUNDING_ARB_MID_RATIO_MAX;
    });
    return filtered.length >= 2 ? filtered.map(c => c.leg) : [];
  }

  return candidates.map(c => c.leg);
}

export interface AssetReturnProfile {
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  legs: readonly FundingArbVenueLeg[];
  /** 长度为 returnSlotCount 的 15m 对数收益数组；无效槽位为 0，有效性以 validMask 为准。 */
  returns: Float64Array;
  /** 每个 bit 标记对应 15m 收益槽位是否为有效开市观测。 */
  validMask: Uint32Array;
  returnSlotCount: number;
  wordCount: number;
  sampleCount: number;
  standaloneDailyVol: number;
}

export interface CategoryReturnUniverse {
  category: FundingArbCategory;
  window: FundingArbWindow;
  cutoff: number;
  refBucketAt: number;
  returnSlotCount: number;
  wordCount: number;
  eligibleAssetCount: number;
  profiles: readonly AssetReturnProfile[];
  indexByAssetKey: ReadonlyMap<string, number>;
  /** 仅按需扫描参与搜索的标的对，同一对两个方向复用同一结果。 */
  pairCorrelation: (i: number, j: number) => number;
  /** 共同桶相关系数，未计算或无效时为 NaN。 */
  pairwiseCorr: Float64Array;
  /** 两两共同有效收益样本数，延迟计算时未访问项为 -1。 */
  pairwiseOverlap: Int32Array;
  /** 全候选标的共同有效样本数（诊断指标）。 */
  globalCommonSamples: number;
}

export interface TuplePsdCovariance {
  /** 参与组合的 K 个标的全体共同有效 15m 对数收益样本数（>= MIN_COMMON_RETURN_SAMPLES）。 */
  commonSamples: number;
  /** K x K 1 日对数收益半正定协方差矩阵（行主序）。 */
  cov: Float64Array;
  /** K x K 共同时间点相关系数矩阵（行主序，对角线为 1，非对角线 ∈ [-1, 1]）。 */
  corr: Float64Array;
  /** K 维 1 日对数收益波动率向量 σ_k = √cov[k, k]。 */
  dailyVol: Float64Array;
}

function setBit(mask: Uint32Array, slot: number): void {
  mask[slot >>> 5]! |= (1 << (slot & 31));
}

function clearBit(mask: Uint32Array, slot: number): void {
  mask[slot >>> 5]! &= ~(1 << (slot & 31));
}

function getBit(mask: Uint32Array, slot: number): boolean {
  return (mask[slot >>> 5]! & (1 << (slot & 31))) !== 0;
}

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function extractAssetReturnProfile(
  assetKey: string,
  symbol: string,
  category: FundingArbCategory,
  legs: readonly FundingArbVenueLeg[],
  cutoff: number,
  refBucketAt: number,
  gridLen: number,
  evalNow: number,
  getLegSeries: (assetKey: string, venue: FundingArbVenueId) => MultiLegSampleSeries | null | undefined,
): AssetReturnProfile | null {
  if (gridLen < 2) return null;
  const returnSlotCount = gridLen - 1;
  const wordCount = (returnSlotCount + 31) >>> 5;

  // 收集各有效交易所在 [cutoff, refBucketAt] 网格上的开市盘口中价
  const venueSeriesMids: Float64Array[] = [];
  for (const leg of legs) {
    const series = getLegSeries(assetKey, leg.venue);
    if (!series || series.length < 2 || !series.books) continue;
    const books = series.books;
    const start = series.lowerBound(cutoff);
    const end = series.upperBound(refBucketAt);
    if (end - start < 2) continue;

    let rowMids: Float64Array | null = null;
    let lastBookAt = 0;
    for (let idx = start; idx < end; idx++) {
      const bucketAt = series.at(idx);
      if (bucketAt < cutoff || bucketAt > refBucketAt || bucketAt > evalNow) continue;
      const diff = bucketAt - cutoff;
      if (diff % FUNDING_ARB_STEP_MS !== 0) continue;
      const slot = diff / FUNDING_ARB_STEP_MS;
      if (slot < 0 || slot >= gridLen) continue;

      const bookOffset = books.bookOffset[idx]!;
      if (bookOffset === 0) continue; // 休市或无效盘口桶
      const mid = books.mid[idx]!;
      if (!Number.isFinite(mid) || mid <= 0) continue;

      const observedAt = bucketAt + books.observedOffset[idx]!;
      // 严禁未来函数泄露：晚于当前评估时刻 evalNow 的观测一律排除
      if (observedAt > evalNow + FUNDING_ARB_MAX_FUTURE_SKEW_MS || observedAt > evalNow) continue;
      const bookAt = observedAt + bookOffset - MULTI_LEG_BOOK_TIME_BIAS;
      // 严格要求单所盘口源时间戳单调前进，拦截休市/断流冻结重复旧盘口（防假零波动）
      if (bookAt <= 0 || bookAt > evalNow || bookAt <= lastBookAt) continue;
      lastBookAt = bookAt;

      if (!rowMids) {
        rowMids = new Float64Array(gridLen);
        rowMids.fill(Number.NaN);
      }
      rowMids[slot] = mid;
    }
    if (rowMids) venueSeriesMids.push(rowMids);
  }

  if (venueSeriesMids.length === 0) return null;

  // 逐时间桶合成跨所几何中价，并执行 [0.5, 2.0] 跨所价格比异常过滤
  const logPrices = new Float64Array(gridLen);
  logPrices.fill(Number.NaN);
  const scratch = new Float64Array(venueSeriesMids.length);

  for (let s = 0; s < gridLen; s++) {
    let m = 0;
    for (let v = 0; v < venueSeriesMids.length; v++) {
      const val = venueSeriesMids[v]![s]!;
      if (Number.isFinite(val) && val > 0) scratch[m++] = val;
    }
    if (m === 0) continue;
    if (m === 1) {
      logPrices[s] = Math.log(scratch[0]!);
      continue;
    }
    // 每桶最多十余家场所，插入排序免去 TypedArray 视图分配与通用排序开销
    for (let i = 1; i < m; i++) {
      const val = scratch[i]!;
      let j = i - 1;
      while (j >= 0 && scratch[j]! > val) {
        scratch[j + 1] = scratch[j]!;
        j--;
      }
      scratch[j + 1] = val;
    }
    if (m === 2) {
      const ratio = scratch[1]! / scratch[0]!;
      if (!Number.isFinite(ratio) || ratio < FUNDING_ARB_MID_RATIO_MIN || ratio > FUNDING_ARB_MID_RATIO_MAX) {
        continue;
      }
      logPrices[s] = 0.5 * (Math.log(scratch[0]!) + Math.log(scratch[1]!));
    } else {
      const midIdx = m >>> 1;
      const anchor = (m & 1) === 1 ? scratch[midIdx]! : 0.5 * (scratch[midIdx - 1]! + scratch[midIdx]!);
      let logSum = 0;
      let kept = 0;
      for (let k = 0; k < m; k++) {
        const ratio = scratch[k]! / anchor;
        if (ratio >= FUNDING_ARB_MID_RATIO_MIN && ratio <= FUNDING_ARB_MID_RATIO_MAX) {
          logSum += Math.log(scratch[k]!);
          kept++;
        }
      }
      if (kept >= 2) logPrices[s] = logSum / kept;
    }
  }

  // 计算相邻 15m 桶对数收益（绝不跨缺口拼接隔夜/休市跳空当作单根 15m 收益）
  const returns = new Float64Array(returnSlotCount);
  const validMask = new Uint32Array(wordCount);
  for (let s = 0; s < returnSlotCount; s++) {
    const p0 = logPrices[s]!;
    const p1 = logPrices[s + 1]!;
    if (!Number.isFinite(p0) || !Number.isFinite(p1)) continue;
    const r = p1 - p0;
    if (!Number.isFinite(r) || Math.abs(r) > MAX_SINGLE_STEP_ABS_LOG_RETURN) continue;
    returns[s] = r;
    setBit(validMask, s);
  }

  // 休市/数据源冻结平线守卫：连续平线零收益（equity >= 2 步 = 30m，crypto >= 3 步 = 45m）整段剥离，杜绝假零波动
  const maxAllowedFlatRun = category === 'equity' ? 1 : 2;
  let flatStart = -1;
  let flatLen = 0;
  for (let s = 0; s <= returnSlotCount; s++) {
    const isFlatValid = s < returnSlotCount && getBit(validMask, s) && Math.abs(returns[s]!) <= FLATLINE_EPS;
    if (isFlatValid) {
      if (flatLen === 0) flatStart = s;
      flatLen++;
    } else {
      if (flatLen > maxAllowedFlatRun) {
        for (let k = flatStart; k < flatStart + flatLen; k++) {
          returns[k] = 0;
          clearBit(validMask, k);
        }
      }
      flatLen = 0;
    }
  }

  let sampleCount = 0;
  let sum = 0;
  for (let s = 0; s < returnSlotCount; s++) {
    if (!getBit(validMask, s)) continue;
    sampleCount++;
    sum += returns[s]!;
  }
  if (sampleCount < MIN_COMMON_RETURN_SAMPLES) return null;

  const mean = sum / sampleCount;
  let sq = 0;
  for (let s = 0; s < returnSlotCount; s++) {
    if (!getBit(validMask, s)) continue;
    const d = returns[s]! - mean;
    sq += d * d;
  }
  const rawDailyVol = Math.sqrt((sq / (sampleCount - 1)) * DAILY_BUCKETS_15M);
  // 若剥离平线后全窗口方差仍近乎为零（如稳定币或死盘冻结价），拒绝进入波动对冲池，防伪造高杠杆护盾
  if (!Number.isFinite(rawDailyVol) || rawDailyVol < 1e-4) return null;

  const standaloneDailyVol = Math.max(MIN_DAILY_VOL, Math.min(MAX_DAILY_VOL, rawDailyVol));

  return {
    assetKey,
    symbol,
    category,
    legs,
    returns,
    validMask,
    returnSlotCount,
    wordCount,
    sampleCount,
    standaloneDailyVol,
  };
}

/**
 * 构建单一资产类别（严格隔离 `crypto` 或 `equity`）下的 15m 对数收益特征池与两两相关性剪枝索引。
 */
export function buildCategoryReturnUniverse(
  snapshot: FundingArbMarketSnapshot,
  category: FundingArbCategory,
  window: FundingArbWindow,
  options: {
    now?: number;
    alreadyAged?: boolean;
    lazyCorrelations?: boolean;
    varTier: FundingArbVarTier;
    getLegSeries?: (assetKey: string, venue: FundingArbVenueId) => MultiLegSampleSeries | null | undefined;
  },
): CategoryReturnUniverse {
  const evalNow = options.now ?? snapshot.capturedAt;
  const agedSnapshot = options.alreadyAged ? snapshot : reageSnapshot(snapshot, evalNow);
  const refBucketAt = fundingArbBucketFloor(evalNow);
  const rule = FUNDING_ARB_WINDOW_RULES[window];
  const cutoff = refBucketAt - rule.ms;
  const gridLen = Math.floor(rule.ms / FUNDING_ARB_STEP_MS) + 1;
  const returnSlotCount = Math.max(0, gridLen - 1);
  const wordCount = (returnSlotCount + 31) >>> 5;

  let eligibleAssetCount = 0;
  const profiles: AssetReturnProfile[] = [];
  const indexByAssetKey = new Map<string, number>();

  for (const [assetKey, rawLegs] of agedSnapshot.byAsset) {
    if (rawLegs.length < 2) continue;
    // 严格按资产键前缀与腿类别双重校验命名空间，严禁 crypto:* 与 equity:* 混入同一池
    if (!assetKey.startsWith(`${category}:`)) continue;
    const catLegs = rawLegs.filter(l => l.category === category && l.assetKey === assetKey);
    if (catLegs.length < 2) continue;

    const eligibleLegs = filterEligibleAssetLegs(catLegs, evalNow, options.varTier);
    if (eligibleLegs.length < 2) continue;
    eligibleAssetCount++;

    if (!options.getLegSeries) continue;
    const profile = extractAssetReturnProfile(
      assetKey,
      eligibleLegs[0]!.symbol,
      category,
      eligibleLegs,
      cutoff,
      refBucketAt,
      gridLen,
      evalNow,
      options.getLegSeries,
    );
    if (!profile) continue;

    indexByAssetKey.set(assetKey, profiles.length);
    profiles.push(profile);
  }

  const n = profiles.length;
  const pairwiseCorr = new Float64Array(n * n);
  pairwiseCorr.fill(Number.NaN);
  const pairwiseOverlap = new Int32Array(n * n);

  // -1 表示未访问。共同样本不足或零方差的 NaN 也要缓存，避免在每条环路反复扫描。
  pairwiseOverlap.fill(-1);
  const pairCorrelation = (i: number, j: number): number => {
    if (pairwiseOverlap[i * n + j]! >= 0) return pairwiseCorr[i * n + j]!;
    const pA = profiles[i]!;
    const pB = profiles[j]!;
    let count = 0;
    let sumA = 0;
    let sumB = 0;
    for (let w = 0; w < wordCount; w++) {
      let word = pA.validMask[w]! & pB.validMask[w]!;
      if (word === 0) continue;
      const base = w << 5;
      while (word !== 0) {
        const lsb = word & -word;
        const slot = base + (31 - Math.clz32(lsb));
        word ^= lsb;
        count++;
        sumA += pA.returns[slot]!;
        sumB += pB.returns[slot]!;
      }
    }
    pairwiseOverlap[i * n + j] = count;
    pairwiseOverlap[j * n + i] = count;
    if (count < MIN_COMMON_RETURN_SAMPLES) return Number.NaN;

    const meanA = sumA / count;
    const meanB = sumB / count;
    let sqA = 0;
    let sqB = 0;
    let dot = 0;
    for (let w = 0; w < wordCount; w++) {
      let word = pA.validMask[w]! & pB.validMask[w]!;
      if (word === 0) continue;
      const base = w << 5;
      while (word !== 0) {
        const lsb = word & -word;
        const slot = base + (31 - Math.clz32(lsb));
        word ^= lsb;
        const dA = pA.returns[slot]! - meanA;
        const dB = pB.returns[slot]! - meanB;
        sqA += dA * dA;
        sqB += dB * dB;
        dot += dA * dB;
      }
    }
    if (sqA > 0 && sqB > 0) {
      const c = Math.max(-1, Math.min(1, dot / Math.sqrt(sqA * sqB)));
      pairwiseCorr[i * n + j] = c;
      pairwiseCorr[j * n + i] = c;
    }
    return pairwiseCorr[i * n + j]!;
  };

  for (let i = 0; i < n; i++) {
    pairwiseCorr[i * n + i] = 1;
    pairwiseOverlap[i * n + i] = profiles[i]!.sampleCount;
    if (!options.lazyCorrelations) {
      for (let j = i + 1; j < n; j++) pairCorrelation(i, j);
    }
  }

  let globalCommonSamples = 0;
  if (n >= 2) {
    for (let w = 0; w < wordCount; w++) {
      let word = profiles[0]!.validMask[w]!;
      for (let i = 1; i < n && word !== 0; i++) {
        word &= profiles[i]!.validMask[w]!;
      }
      if (word !== 0) globalCommonSamples += popcount32(word);
    }
  } else if (n === 1) {
    globalCommonSamples = profiles[0]!.sampleCount;
  }

  return {
    category,
    window,
    cutoff,
    refBucketAt,
    returnSlotCount,
    wordCount,
    eligibleAssetCount,
    profiles,
    indexByAssetKey,
    pairCorrelation,
    pairwiseCorr,
    pairwiseOverlap,
    globalCommonSamples,
  };
}

/**
 * 针对给定候选组合所涉及的全部 K 个标的（K ∈ {2, 3, 4}），严格仅使用该 K 个标的全体共同有效的 15m 时间点
 * 计算样本协方差矩阵 Σ = (96 / (T - 1)) * C * C^T + D_floor：
 * - 因所有阵元出自同一组中心化样本矩阵 C，对任意持仓向量 x 恒有 x^T Σ x >= 0（严格对称半正定，绝无负方差）；
 * - 对角保底 D_floor >= 0 保持半正定性与 Cauchy-Schwarz |ρ_{ij}| <= 1。
 */
export function computeTuplePsdCovariance(
  universe: CategoryReturnUniverse,
  assetIndices: readonly number[],
): TuplePsdCovariance | null {
  const k = assetIndices.length;
  if (k < 2) return null;
  const { profiles, wordCount } = universe;

  // 第一遍：位运算求 K 个标的共同有效时间槽及均值
  let commonSamples = 0;
  const sums = new Float64Array(k);
  const commonMask = new Uint32Array(wordCount);

  for (let w = 0; w < wordCount; w++) {
    let word = profiles[assetIndices[0]!]!.validMask[w]!;
    for (let a = 1; a < k && word !== 0; a++) {
      word &= profiles[assetIndices[a]!]!.validMask[w]!;
    }
    commonMask[w] = word;
    if (word === 0) continue;
    const base = w << 5;
    while (word !== 0) {
      const lsb = word & -word;
      const slot = base + (31 - Math.clz32(lsb));
      word ^= lsb;
      commonSamples++;
      for (let a = 0; a < k; a++) {
        sums[a] += profiles[assetIndices[a]!]!.returns[slot]!;
      }
    }
  }

  if (commonSamples < MIN_COMMON_RETURN_SAMPLES) return null;

  const means = new Float64Array(k);
  for (let a = 0; a < k; a++) means[a] = sums[a]! / commonSamples;

  // 第二遍：在共同时间点上累加 C * C^T
  const cov = new Float64Array(k * k);
  const centeredAtSlot = new Float64Array(k);

  for (let w = 0; w < wordCount; w++) {
    let word = commonMask[w]!;
    if (word === 0) continue;
    const base = w << 5;
    while (word !== 0) {
      const lsb = word & -word;
      const slot = base + (31 - Math.clz32(lsb));
      word ^= lsb;
      for (let a = 0; a < k; a++) {
        centeredAtSlot[a] = profiles[assetIndices[a]!]!.returns[slot]! - means[a]!;
      }
      for (let a = 0; a < k; a++) {
        const ca = centeredAtSlot[a]!;
        const rowOff = a * k;
        cov[rowOff + a] += ca * ca;
        for (let b = a + 1; b < k; b++) {
          cov[rowOff + b] += ca * centeredAtSlot[b]!;
        }
      }
    }
  }

  const scale = DAILY_BUCKETS_15M / (commonSamples - 1);
  const minVar = MIN_DAILY_VOL * MIN_DAILY_VOL;
  const maxVar = MAX_DAILY_VOL * MAX_DAILY_VOL;
  const dailyVol = new Float64Array(k);
  const varScale = new Float64Array(k);

  for (let a = 0; a < k; a++) {
    const rawDiag = cov[a * k + a]! * scale;
    if (!Number.isFinite(rawDiag) || rawDiag < 1e-8) {
      // 共同区间内某标的近乎完全静止，拒绝作为波动对冲腿
      return null;
    }
    let clampedDiag = rawDiag;
    if (rawDiag > maxVar) {
      // 等比例缩放该轴（左乘右乘对角缩放矩阵 S * Σ * S 仍严格保持半正定！）
      varScale[a] = Math.sqrt(maxVar / rawDiag);
      clampedDiag = maxVar;
    } else {
      varScale[a] = 1;
      if (rawDiag < minVar) {
        // 仅向对角线加正数 ridge = minVar - rawDiag > 0，严格保持正定
        clampedDiag = minVar;
      }
    }
    cov[a * k + a] = clampedDiag;
    dailyVol[a] = Math.sqrt(clampedDiag);
  }

  const corr = new Float64Array(k * k);
  for (let a = 0; a < k; a++) {
    corr[a * k + a] = 1;
    for (let b = a + 1; b < k; b++) {
      const cv = cov[a * k + b]! * scale * varScale[a]! * varScale[b]!;
      cov[a * k + b] = cv;
      cov[b * k + a] = cv;
      const denom = dailyVol[a]! * dailyVol[b]!;
      const c = denom > 0 ? Math.max(-1, Math.min(1, cv / denom)) : 0;
      corr[a * k + b] = c;
      corr[b * k + a] = c;
    }
  }

  return {
    commonSamples,
    cov,
    corr,
    dailyVol,
  };
}
