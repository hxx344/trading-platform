// 原生跨所 4/6/8 腿资金费率套利求解器：组合拓扑搜索、单所保证金波动优化与五维综合评分引擎（docs/funding-arb.md）。
// 零 node:* 依赖：
// 1) 支持 4/6/8 腿双所对冲篮子（dual_venue）与 3~4 所平衡环路（multi_venue），严格保证每个标的全局净敞口 = 0
//    且每一个参与交易所内部同时包含多腿与空腿（绝无单边裸奔）；
// 2) 使用 K 标的共同有效 15m 时间点半正定协方差矩阵，通过 4 腿解析极值 + 1D 精搜、6/8 腿 Float64Array O(1) 增量坐标优化
//    压降各所 1d 组合波动 σ_e < σ_{e,raw} 并最大化风险调整保证金净年化 ROE；
// 3) 严格执行 L208 时效、L230 同源历史结算对齐、[0.5, 2.0] 中价防护、crypto/equity 命名空间隔离与磨损缺项显式降级。
import { verifiedEquityTicker } from '../vendor/perpetual-equities.mjs';
import {
  evaluateLegLiquidity,
  matchesHighFdv,
} from '../vendor/perpetual-curated.ts';
import {
  FUNDING_ARB_FLIP_DEADBAND_ABS,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_WINDOW_RULES,
  VENUE_META_MAP,
  attachCurrentDirectionFlip,
  computeLegRoundTripCostBps,
  computeOpenCloseSpread,
  computePairStabilityFromArrays,
  isDualPositivePair,
  reageSnapshot,
  round1,
  round2,
  round4,
  round6,
  sampledWindowFor,
  selectLegSpreadBps,
  stabilityGradeRank,
  venueDisplayName,
  venueIndexOf,
  type FundingArbCategory,
  type FundingArbMarketSnapshot,
  type FundingArbMetricBasis,
  type FundingArbStabilityGrade,
  type FundingArbStabilitySource,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbWindow,
  type PairSettledLookup,
} from './types.ts';
import {
  EMPTY_MULTI_LEG_HISTORY_META,
  MULTI_LEG_PAIR_ROLE_LABELS,
  MULTI_LEG_SCORE_WEIGHTS,
  MULTI_LEG_TOPOLOGY_LABELS,
  multiLegPositive,
  multiLegWatchReason,
  normalizeMultiLegQuery,
  parseAnchorSymbolInput,
  type FundingArbMultiLegView,
  type MultiLegAdlRiskLevel,
  type MultiLegAssetTier,
  type MultiLegCandidateRow,
  type MultiLegCandidateSet,
  type MultiLegCompositeScore,
  type MultiLegCount,
  type MultiLegCrossExMode,
  type MultiLegCrossExSource,
  type MultiLegKpiSummary,
  type MultiLegPairBreakdown,
  type MultiLegPairCount,
  type MultiLegPairRole,
  type MultiLegQualityMetrics,
  type MultiLegQuery,
  type MultiLegSampleSeries,
  type MultiLegSolveQuery,
  type MultiLegSolverDiagnostics,
  type MultiLegSolverOptions,
  type MultiLegSortKey,
  type MultiLegStabilityMetrics,
  type MultiLegTopology,
  type MultiLegUtilizationMetrics,
  type MultiLegVenueMarginSpec,
  type MultiLegVenuePositionItem,
  type MultiLegVenueRiskBreakdown,
  type MultiLegWearMetrics,
  type MultiLegYieldMetrics,
} from './multi-leg-types.ts';
import {
  buildCategoryReturnUniverse,
  computeTuplePsdCovariance,
  resolveVenueLegMargin,
  type CategoryReturnUniverse,
  type TuplePsdCovariance,
} from './multi-leg-returns.ts';

/** 全市场搜索软预算（ms），输入准备及保底评估也计时，超时后限制后续搜索。 */
const SOLVE_TIME_BUDGET_MS = 45;
/** 软时间预算生效前按拓扑池轮转保底评估的最少候选数，防止高并发 CPU 抢占导致单一腿数池被整批饿死。 */
const MIN_GUARANTEED_PROPOSALS = 30;
/** 所内多空对冲腿之间的最低正相关门槛，杜绝负相关/无关腿伪造对冲。 */
const MIN_INTRA_VENUE_HEDGE_CORR = 0.10;
/** 作为保证金护盾腿允许容忍的最低单对年化费差（-20% APR），总体组合毛费差仍须严格 > 0。 */
const MIN_SHIELD_EDGE_ANN = -0.20;
/** CrossEx 合约目录缓存有效寿命（30 分钟，遵循 L208 真实源时间判龄）。 */
const CROSSEX_CATALOG_STALE_MS = 30 * 60_000;
/** CrossEx 保证金预留率（与 src/crossex/pair-pricing.ts RESERVE_RATE = 0.00075 即 0.075% 对齐）。 */
const CROSSEX_RESERVE_RATE = 0.00075;
/** 实时目录和静态回退使用同一组 CrossEx 对标场所，独立于原生多腿的候选范围。 */
const CROSSEX_BENCHMARK_VENUES = ['gate', 'binance', 'okx', 'bybit', 'hyperliquid'] as const;

const BLUECHIP_CRYPTO_SYMBOLS: ReadonlySet<string> = new Set(['BTC', 'ETH']);
const LARGE_CRYPTO_SYMBOLS: ReadonlySet<string> = new Set([
  'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'TRX', 'LINK', 'AVAX', 'LTC', 'BCH', 'TON', 'SUI', 'HYPE',
]);
const ESTABLISHED_MID_CRYPTO_SYMBOLS: ReadonlySet<string> = new Set([
  'DOT', 'NEAR', 'APT', 'ARB', 'OP', 'UNI', 'AAVE', 'ETC', 'XLM', 'HBAR', 'ICP', 'FIL',
  'INJ', 'SEI', 'TIA', 'LDO', 'JUP', 'ENA', 'WLD', 'ONDO', 'TAO', 'RENDER', 'PYTH',
  'PENDLE', 'ATOM', 'MNT', 'CRO',
]);
const BLUECHIP_EQUITY_SYMBOLS: ReadonlySet<string> = new Set([
  'SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'GOOG', 'META', 'TSLA',
]);
const LARGE_EQUITY_SYMBOLS: ReadonlySet<string> = new Set([
  'AMD', 'NFLX', 'AVGO', 'COIN', 'MSTR', 'PLTR', 'TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'EWY', 'KORU', 'IWM', 'GLD',
]);
const ASSET_TIER_RANK: Readonly<Record<MultiLegAssetTier, number>> = Object.freeze({
  bluechip: 3,
  large: 2,
  mid: 1,
  small: 0,
});

const nowPerf = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const clamp01 = (v: number): number => (!Number.isFinite(v) ? 0 : Math.max(0, Math.min(1, v)));
const posFinite = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

interface AssetCapacityProfile {
  tier: MultiLegAssetTier;
  marketCapRank: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  /** 估值计算口径 = fdvUsd ?? marketCapUsd（兼容 ETH/DOGE 等无固定上限币种；两者均缺失时严格为 null）。 */
  effectiveValUsd: number | null;
  totalOiUsd: number | null;
  totalVolume24hUsd: number | null;
  isHighCapacity: boolean;
  capacityPrior: number;
}

interface CrossExVenueEntry {
  venue: FundingArbVenueId;
  supportCross: boolean;
  defaultLeverage: number;
  explicitMaxLeverage: number | null;
}

interface CrossExBenchmarkContext {
  source: MultiLegCrossExSource;
  byAssetIdx: ReadonlyArray<ReadonlyMap<FundingArbVenueId, CrossExVenueEntry>>;
}

function normalizeFdvLogScore(valUsd: number): number {
  // $50M (10^7.7) -> 0，$500B (10^11.7) -> 1.0
  return clamp01((Math.log10(Math.max(1, valUsd)) - 7.7) / 4.0);
}

function buildAssetCapacityProfiles(
  universe: CategoryReturnUniverse,
  options: MultiLegSolverOptions,
): AssetCapacityProfile[] {
  const { profiles } = universe;
  const out = new Array<AssetCapacityProfile>(profiles.length);
  for (let idx = 0; idx < profiles.length; idx++) {
    const p = profiles[idx]!;
    const sym = p.symbol.toUpperCase();
    const hint = options.lookupAssetMetrics?.(p.assetKey, p.symbol, p.category) ?? null;
    const marketCapRank = typeof hint?.marketCapRank === 'number' && Number.isSafeInteger(hint.marketCapRank) && hint.marketCapRank > 0
      ? hint.marketCapRank : null;
    const fdvUsd = posFinite(hint?.fdvUsd);
    const marketCapUsd = posFinite(hint?.marketCapUsd);
    const effectiveValUsd = fdvUsd ?? marketCapUsd;
    const totalOiUsd = posFinite(hint?.totalOiUsd);
    const totalVolume24hUsd = posFinite(hint?.totalVolume24hUsd);

    let tier: MultiLegAssetTier = 'small';
    if (p.category === 'crypto') {
      if (effectiveValUsd !== null && effectiveValUsd < 500_000_000) {
        tier = 'small';
      } else if (
        (BLUECHIP_CRYPTO_SYMBOLS.has(sym) && (effectiveValUsd === null || effectiveValUsd >= 20_000_000_000))
        || (effectiveValUsd !== null && effectiveValUsd >= 80_000_000_000 && (totalOiUsd === null || totalOiUsd >= 200_000_000))
      ) {
        tier = 'bluechip';
      } else if (
        (LARGE_CRYPTO_SYMBOLS.has(sym) && (effectiveValUsd === null || effectiveValUsd >= 2_000_000_000))
        || (effectiveValUsd !== null && effectiveValUsd >= 8_000_000_000)
        || (effectiveValUsd === null && totalOiUsd !== null && totalOiUsd >= 150_000_000)
      ) {
        tier = 'large';
      } else if (
        (ESTABLISHED_MID_CRYPTO_SYMBOLS.has(sym) && (effectiveValUsd === null || effectiveValUsd >= 500_000_000))
        || (effectiveValUsd !== null && effectiveValUsd >= 1_000_000_000)
        || (effectiveValUsd === null && totalOiUsd !== null && totalOiUsd >= 25_000_000)
      ) {
        tier = 'mid';
      } else {
        tier = 'small';
      }
    } else {
      if (effectiveValUsd !== null && effectiveValUsd < 500_000_000) {
        tier = 'small';
      } else if (BLUECHIP_EQUITY_SYMBOLS.has(sym) || (effectiveValUsd !== null && effectiveValUsd >= 100_000_000_000)) {
        tier = 'bluechip';
      } else if (LARGE_EQUITY_SYMBOLS.has(sym) || (effectiveValUsd !== null && effectiveValUsd >= 10_000_000_000)) {
        tier = 'large';
      } else if (p.standaloneDailyVol <= 0.08) {
        tier = 'mid';
      } else {
        tier = 'small';
      }
    }

    const isHighCapacity = tier === 'bluechip'
      || tier === 'large'
      || (effectiveValUsd !== null && effectiveValUsd >= 5_000_000_000)
      || (totalOiUsd !== null && totalOiUsd >= 100_000_000);
    const valBase = effectiveValUsd !== null
      ? normalizeFdvLogScore(effectiveValUsd)
      : (tier === 'bluechip' ? 0.90 : tier === 'large' ? 0.72 : tier === 'mid' ? 0.44 : 0.12);
    const lowVolBase = Math.exp(-Math.max(0, p.standaloneDailyVol - 0.03) / 0.16);
    const capacityPrior = clamp01(0.72 * valBase + 0.28 * lowVolBase);

    out[idx] = {
      tier,
      marketCapRank,
      fdvUsd,
      marketCapUsd,
      effectiveValUsd,
      totalOiUsd,
      totalVolume24hUsd,
      isHighCapacity,
      capacityPrior,
    };
  }
  return out;
}

function buildCrossExBenchmarkContext(
  universe: CategoryReturnUniverse,
  evalNow: number,
  options: MultiLegSolverOptions,
): CrossExBenchmarkContext {
  const rawCat = options.crossExCatalog ?? null;
  const hasLive = rawCat !== null
    && Number.isFinite(rawCat.at)
    && rawCat.at <= evalNow + 5_000
    && evalNow - rawCat.at <= CROSSEX_CATALOG_STALE_MS;

  const byAssetIdx: Array<Map<FundingArbVenueId, CrossExVenueEntry>> = new Array(universe.profiles.length);

  if (hasLive && rawCat) {
    const byBase = new Map<string, CrossExVenueEntry[]>();
    for (const item of rawCat.items) {
      const venue = item.venue.trim().toLowerCase();
      // 主盘允许明确为空的数量上限，实际执行另按委托金额和原生精度校验。
      if (venue === 'hyperliquid') {
        if (item.tag !== '' || item.quote !== 'USDC' || !/^[A-Z0-9]+$/.test(item.base) ||
            (item.maxLimit !== null && (typeof item.maxLimit !== 'string' ||
              !/^\d{1,18}(?:\.\d{1,24})?$/.test(item.maxLimit) || !(Number(item.maxLimit) > 0)))) continue;
      } else if (!item.maxLimit || !item.maxMarket) continue;
      const mappedVenue = CROSSEX_BENCHMARK_VENUES.find(id => id === venue);
      if (!mappedVenue) continue;
      const defLev = Number(item.defaultLeverage);
      if (!Number.isFinite(defLev) || defLev < 1) continue;
      const rawMax = item.maxLeverage !== undefined && item.maxLeverage !== null && String(item.maxLeverage).trim() !== ''
        ? Number(item.maxLeverage)
        : Number.NaN;
      const explicitMaxLeverage = Number.isFinite(rawMax) && rawMax >= 1 ? rawMax : null;
      const normBase = item.base.replace(/^[A-Z0-9]+:/i, '').trim().toUpperCase();
      if (!normBase) continue;
      // 同名的 Hyperliquid 主盘代币与其他场所股票（如 PURR）不能组成对标组合。
      const quote = item.quote ?? 'USDT';
      const native = venue === 'gate' ? normBase + '_' + quote
        : venue === 'okx' ? normBase + '-' + quote + '-SWAP'
        : venue === 'bybit' && quote === 'USDC' ? normBase + 'PERP' : normBase + quote;
      const equity = verifiedEquityTicker(venue, native);
      const key = equity ? 'equity:' + equity : 'crypto:' + normBase;
      let list = byBase.get(key);
      if (!list) {
        list = [];
        byBase.set(key, list);
      }
      list.push({
        venue: mappedVenue,
        supportCross: Boolean(item.supportCross),
        defaultLeverage: defLev,
        explicitMaxLeverage,
      });
    }

    for (let idx = 0; idx < universe.profiles.length; idx++) {
      const p = universe.profiles[idx]!;
      const map = new Map<FundingArbVenueId, CrossExVenueEntry>();
      const matches = byBase.get(p.category + ':' + p.symbol.toUpperCase()) ?? [];
      for (const entry of matches) {
        const prev = map.get(entry.venue);
        if (
          !prev
          || (!prev.supportCross && entry.supportCross)
          || (prev.supportCross === entry.supportCross && entry.defaultLeverage > prev.defaultLeverage)
        ) {
          map.set(entry.venue, entry);
        }
      }
      byAssetIdx[idx] = map;
    }
    return { source: 'live_catalog', byAssetIdx };
  }

  for (let idx = 0; idx < universe.profiles.length; idx++) {
    const p = universe.profiles[idx]!;
    const map = new Map<FundingArbVenueId, CrossExVenueEntry>();
    for (const leg of p.legs) {
      if (!CROSSEX_BENCHMARK_VENUES.some(id => id === leg.venue)) continue;
      if (leg.venue === 'hyperliquid' && p.category !== 'crypto') continue;
      map.set(leg.venue, {
        venue: leg.venue,
        supportCross: true,
        defaultLeverage: 10,
        explicitMaxLeverage: null,
      });
    }
    byAssetIdx[idx] = map;
  }
  return { source: 'static_fallback', byAssetIdx };
}

function evaluatePairCrossExBenchmark(
  cxCtx: CrossExBenchmarkContext,
  assetIdx: number,
  category: FundingArbCategory,
  symbol: string,
  longVenue: FundingArbVenueId,
  shortVenue: FundingArbVenueId,
  dailyVolP: number,
  query: MultiLegSolveQuery,
  options: MultiLegSolverOptions,
): {
  available: boolean;
  unitReqCx: number | null;
  effectiveLeverage: number | null;
  supportCross: boolean;
} {
  const venueMap = cxCtx.byAssetIdx[assetIdx];
  if (!venueMap || venueMap.size < 2) {
    return { available: false, unitReqCx: null, effectiveLeverage: null, supportCross: false };
  }
  const ordered = [...venueMap.values()].sort((a, b) => (b.supportCross ? 1 : 0) - (a.supportCross ? 1 : 0));
  let legA: CrossExVenueEntry;
  let legB: CrossExVenueEntry;
  if (venueMap.has(longVenue) && venueMap.has(shortVenue) && longVenue !== shortVenue) {
    legA = venueMap.get(longVenue)!;
    legB = venueMap.get(shortVenue)!;
  } else if (venueMap.has(longVenue)) {
    legA = venueMap.get(longVenue)!;
    legB = ordered.find(item => item.venue !== legA.venue) ?? ordered[0]!;
  } else if (venueMap.has(shortVenue)) {
    legB = venueMap.get(shortVenue)!;
    legA = ordered.find(item => item.venue !== legB.venue) ?? ordered[0]!;
  } else {
    legA = ordered[0]!;
    legB = ordered[1]!;
  }

  const mA = resolveVenueLegMargin(legA.venue, category, symbol, query.maxLeverage, options.venueSpecOverrides);
  const mB = resolveVenueLegMargin(legB.venue, category, symbol, query.maxLeverage, options.venueSpecOverrides);
  const capA = legA.explicitMaxLeverage !== null
    ? legA.explicitMaxLeverage
    : Math.max(legA.defaultLeverage, mA.physicalMaxLeverage);
  const capB = legB.explicitMaxLeverage !== null
    ? legB.explicitMaxLeverage
    : Math.max(legB.defaultLeverage, mB.physicalMaxLeverage);
  const effLevA = Math.max(1, Math.min(query.maxLeverage, capA));
  const effLevB = Math.max(1, Math.min(query.maxLeverage, capB));

  const imA = 1 / effLevA + CROSSEX_RESERVE_RATE;
  const imB = 1 / effLevB + CROSSEX_RESERVE_RATE;
  const mmA = mA.mmr + CROSSEX_RESERVE_RATE;
  const mmB = mB.mmr + CROSSEX_RESERVE_RATE;
  const bufferFactor = 1 + query.bufferPct / 100;
  const bothCross = legA.supportCross && legB.supportCross;

  let unitReqCx: number;
  if (bothCross) {
    const basisVol = Math.max(0.004, 0.18 * dailyVolP);
    unitReqCx = Math.max((mmA + mmB) + query.safetySigma * basisVol, (imA + imB) * bufferFactor);
  } else {
    const reqA = Math.max(mmA + query.safetySigma * dailyVolP, imA * bufferFactor);
    const reqB = Math.max(mmB + query.safetySigma * dailyVolP, imB * bufferFactor);
    unitReqCx = reqA + reqB;
  }
  if (!Number.isFinite(unitReqCx) || unitReqCx <= 0) {
    return { available: false, unitReqCx: null, effectiveLeverage: null, supportCross: false };
  }
  return {
    available: true,
    unitReqCx,
    effectiveLeverage: round2(1 / unitReqCx),
    supportCross: bothCross,
  };
}

interface DirectedPairEdge {
  edgeId: number;
  assetIdx: number;
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  longLeg: FundingArbVenueLeg;
  shortLeg: FundingArbVenueLeg;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  longVIdx: number;
  shortVIdx: number;
  longAnn: number;
  shortAnn: number;
  currentNetAnn: number;
  settledAnn: number | null;
  settledAsOf: number | null;
  /** 启发式排序用的单对有效年化（最终组合评估按 L230 全组合同源重算）。 */
  previewEffectiveAnn: number;
  /** 搜索时按持有期摊销的净费差。只有成本齐全的边参与正净额预筛。 */
  previewNetAnn: number;
  currentNetAfterWearAnn: number;
  openSpreadBps: number | null;
  closeSpreadBps: number | null;
  longSpreadBps: number | null;
  shortSpreadBps: number | null;
  longFeeBps: number | null;
  shortFeeBps: number | null;
  wearBps: number | null;
  costComplete: boolean;
  missingCostNote: string | null;
  longEffMaxLev: number;
  shortEffMaxLev: number;
  longMmr: number;
  shortMmr: number;
  /** 是否属于高容量 / 蓝筹主流标的边（用于双通道保底留边，防止被脉冲高息小币挤出候选束）。 */
  isHighCapacity: boolean;
  /** 启发式质量分（兼顾对数饱和收息、大容量先验、低磨损与完整成本）。 */
  edgeScore: number;
}

interface TopologyProposal {
  legCount: MultiLegCount;
  pairCount: MultiLegPairCount;
  topology: MultiLegTopology;
  topologyLabel: string;
  edges: readonly DirectedPairEdge[];
  venues: readonly FundingArbVenueId[];
  heuristicScore: number;
}

interface CachedLegRateGrid {
  readonly row: Float64Array;
  readonly mask: Uint32Array;
  readonly gridAligned: boolean;
}

interface CategoryEvalCache {
  readonly gridLen: number;
  readonly wordCount: number;
  getLegRateGrid(assetKey: string, venue: FundingArbVenueId): CachedLegRateGrid | null;
  getTupleCov(assetIndices: readonly number[]): TuplePsdCovariance | null;
}

function createCategoryEvalCache(
  universe: CategoryReturnUniverse,
  getLegSeries: MultiLegSolverOptions['getLegSeries'],
): CategoryEvalCache {
  const { cutoff, refBucketAt } = universe;
  const gridLen = Math.floor((refBucketAt - cutoff) / FUNDING_ARB_STEP_MS) + 1;
  const wordCount = (gridLen + 31) >>> 5;
  const legGrids = new Map<string, Map<FundingArbVenueId, CachedLegRateGrid | null>>();
  const tupleCovs = new Map<string, TuplePsdCovariance | null>();

  return {
    gridLen,
    wordCount,
    getLegRateGrid(assetKey: string, venue: FundingArbVenueId): CachedLegRateGrid | null {
      if (!getLegSeries) return null;
      let byVenue = legGrids.get(assetKey);
      if (!byVenue) legGrids.set(assetKey, byVenue = new Map());
      const cached = byVenue.get(venue);
      if (cached !== undefined) return cached;
      const series = getLegSeries(assetKey, venue);
      if (!series || series.length === 0) {
        byVenue.set(venue, null);
        return null;
      }
      const row = new Float64Array(gridLen);
      const mask = new Uint32Array(wordCount);
      const start = series.lowerBound(cutoff);
      const end = series.upperBound(refBucketAt);
      let gridAligned = true;
      for (let idx = start; idx < end; idx++) {
        const bucketTs = series.at(idx);
        const offsetMs = bucketTs - cutoff;
        if (offsetMs < 0 || offsetMs % FUNDING_ARB_STEP_MS !== 0) {
          gridAligned = false;
          continue;
        }
        const slot = offsetMs / FUNDING_ARB_STEP_MS;
        if (slot >= 0 && slot < gridLen) {
          row[slot] = series.rate(idx);
          mask[slot >>> 5]! |= (1 << (slot & 31));
        } else {
          gridAligned = false;
        }
      }
      const built: CachedLegRateGrid = { row, mask, gridAligned };
      byVenue.set(venue, built);
      return built;
    },
    getTupleCov(assetIndices: readonly number[]): TuplePsdCovariance | null {
      const key = assetIndices.join(',');
      if (tupleCovs.has(key)) return tupleCovs.get(key) ?? null;
      const built = computeTuplePsdCovariance(universe, assetIndices);
      tupleCovs.set(key, built);
      return built;
    },
  };
}

function computeGridPairSampledMean(
  gLong: CachedLegRateGrid,
  gShort: CachedLegRateGrid,
  cutoff: number,
  wordCount: number,
  window: FundingArbWindow,
): number | null {
  const minSamples = FUNDING_ARB_WINDOW_RULES[window].minSamples;
  let n = 0;
  let sum = 0;
  let firstSlot = -1;
  let lastSlot = -1;
  const rowL = gLong.row;
  const rowS = gShort.row;
  for (let w = 0; w < wordCount; w++) {
    let word = gLong.mask[w]! & gShort.mask[w]!;
    if (word === 0) continue;
    const base = w << 5;
    while (word !== 0) {
      const lsb = word & -word;
      const slot = base + (31 - Math.clz32(lsb));
      word ^= lsb;
      if (n === 0) firstSlot = slot;
      lastSlot = slot;
      sum += rowS[slot]! - rowL[slot]!;
      n++;
    }
  }
  if (n < minSamples) return null;
  if (((lastSlot - firstSlot) * FUNDING_ARB_STEP_MS) / 3_600_000 < FUNDING_ARB_WINDOW_RULES[window].minSpanHours) {
    return null;
  }
  void cutoff;
  return round6(sum / n);
}

function pairShareBounds(pairCount: MultiLegPairCount): { minShare: number; maxShare: number } {
  if (pairCount === 2) return { minShare: 0.20, maxShare: 0.80 };
  if (pairCount === 3) return { minShare: 0.16, maxShare: 0.65 };
  return { minShare: 0.14, maxShare: 0.55 };
}

function projectSimplexBounded(weights: Float64Array, minShare: number, maxShare: number): void {
  const k = weights.length;
  for (let i = 0; i < k; i++) {
    const v = weights[i]!;
    weights[i] = !Number.isFinite(v) ? 1 / k : Math.max(minShare, Math.min(maxShare, v));
  }
  for (let iter = 0; iter < 16; iter++) {
    let sum = 0;
    for (let i = 0; i < k; i++) sum += weights[i]!;
    const diff = 1 - sum;
    if (Math.abs(diff) <= 1e-11) break;
    let freeCount = 0;
    for (let i = 0; i < k; i++) {
      const w = weights[i]!;
      if ((diff > 0 && w < maxShare - 1e-11) || (diff < 0 && w > minShare + 1e-11)) {
        freeCount++;
      }
    }
    if (freeCount === 0) break;
    const delta = diff / freeCount;
    for (let i = 0; i < k; i++) {
      const w = weights[i]!;
      if ((diff > 0 && w < maxShare - 1e-11) || (diff < 0 && w > minShare + 1e-11)) {
        weights[i] = Math.max(minShare, Math.min(maxShare, w + delta));
      }
    }
  }
  // 最终微调最大自由分量以使权重和精确等于 1
  let sum = 0;
  let pivot = 0;
  for (let i = 0; i < k; i++) {
    sum += weights[i]!;
    if (weights[i]! > weights[pivot]!) pivot = i;
  }
  weights[pivot] = Math.max(minShare, Math.min(maxShare, weights[pivot]! + (1 - sum)));
}

function compareSearchEdges(a: DirectedPairEdge, b: DirectedPairEdge): number {
  return Number(b.costComplete) - Number(a.costComplete) || b.edgeScore - a.edgeScore;
}

/** 构建有向跨所候选边池，过滤中价异常与极度负息边，限制单资产扇出。 */
function buildDirectedEdges(
  universe: CategoryReturnUniverse,
  assetCaps: readonly AssetCapacityProfile[],
  query: MultiLegSolveQuery,
  evalNow: number,
  options: MultiLegSolverOptions,
  evalCache: CategoryEvalCache,
  anchorAssetIdx: number | null = null,
): {
  allEdges: DirectedPairEdge[];
  byVenuePair: Map<string, DirectedPairEdge[]>;
  outgoingByVenue: Map<FundingArbVenueId, DirectedPairEdge[]>;
} {
  void evalNow;
  const { profiles } = universe;
  const holdFactor = 8760 / query.holdingHours;
  const sampledWin = sampledWindowFor(query.window);
  const excludeVenueSet = query.excludeVenues && query.excludeVenues.length > 0
    ? new Set<FundingArbVenueId>(query.excludeVenues) : null;
  const hasFdvFilter = (query.minFdvUsd != null && query.minFdvUsd > 0) || (query.maxRank != null && query.maxRank > 0);
  const hasLiqFilter = (query.minLegVolume24hUsd != null && query.minLegVolume24hUsd > 0)
    || (query.minLegOiUsd != null && query.minLegOiUsd > 0);
  const maxPairStdAnnPct = query.maxPairStdAnnPct ?? null;
  const allEdges: DirectedPairEdge[] = [];
  const byVenuePair = new Map<string, DirectedPairEdge[]>();
  const outgoingByVenue = new Map<FundingArbVenueId, DirectedPairEdge[]>();
  let nextEdgeId = 0;

  for (let assetIdx = 0; assetIdx < profiles.length; assetIdx++) {
    const profile = profiles[assetIdx]!;
    const { legs, assetKey, symbol, category } = profile;
    const capProf = assetCaps[assetIdx]!;
    if (hasFdvFilter && category === 'crypto') {
      if (!matchesHighFdv(capProf, { maxMarketCapRank: query.maxRank, minFdvUsd: query.minFdvUsd })) {
        continue;
      }
    }
    const n = legs.length;
    const positiveEdgesForAsset: DirectedPairEdge[] = [];
    const shieldEdgesForAsset: DirectedPairEdge[] = [];

    const legMargins = new Array<ReturnType<typeof resolveVenueLegMargin>>(n);
    const legCosts = new Array<ReturnType<typeof computeLegRoundTripCostBps>>(n);
    const legAllowed = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const leg = legs[k]!;
      let ok = !excludeVenueSet || !excludeVenueSet.has(leg.venue);
      if (ok && hasLiqFilter) {
        const liq = options.lookupLegLiquidity?.(leg) ?? null;
        const vol = posFinite(liq?.volume24hUsd) ?? (leg.venue === 'variational' ? posFinite(leg.volume24hUsd) : null);
        const oi = posFinite(liq?.openInterestUsd) ?? (leg.venue === 'variational' ? posFinite(leg.openInterestUsd) : null);
        const evalRes = evaluateLegLiquidity(
          { venue: leg.venue, volume24hUsd: vol, openInterestUsd: oi },
          {
            minVolume24hUsd: query.minLegVolume24hUsd,
            minOiUsd: query.minLegOiUsd,
            allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume,
          },
        );
        ok = evalRes.pass;
      }
      legAllowed[k] = ok ? 1 : 0;
      legMargins[k] = resolveVenueLegMargin(
        leg.venue, category, symbol, query.maxLeverage, options.venueSpecOverrides,
      );
      legCosts[k] = computeLegRoundTripCostBps(leg, query.execMode, query.varTier);
    }

    let pairQuickMeans: (number | null | undefined)[] | null = null;
    const getQuickSampledMean = (iIdx: number, jIdx: number): number | null => {
      if (!options.getLegSeries) return null;
      if (!pairQuickMeans) pairQuickMeans = new Array<number | null | undefined>(n * n);
      const cached = pairQuickMeans[iIdx * n + jIdx];
      if (cached !== undefined) return cached;
      const lLeg = legs[iIdx]!;
      const sLeg = legs[jIdx]!;
      const gL = evalCache.getLegRateGrid(assetKey, lLeg.venue);
      const gS = evalCache.getLegRateGrid(assetKey, sLeg.venue);
      let mean: number | null;
      if (!gL || !gS) {
        mean = null;
      } else if (gL.gridAligned && gS.gridAligned) {
        mean = computeGridPairSampledMean(gL, gS, universe.cutoff, evalCache.wordCount, sampledWin);
      } else {
        mean = computeQuickPairSampledMean(
          options.getLegSeries(assetKey, lLeg.venue),
          options.getLegSeries(assetKey, sLeg.venue),
          universe.cutoff,
          universe.refBucketAt,
          sampledWin,
        );
      }
      pairQuickMeans[iIdx * n + jIdx] = mean;
      pairQuickMeans[jIdx * n + iIdx] = mean === null ? null : (mean === 0 ? 0 : round6(-mean));
      return mean;
    };

    for (let i = 0; i < n; i++) {
      if (legAllowed[i] !== 1) continue;
      const longLeg = legs[i]!;
      const longMargin = legMargins[i]!;
      const longCost = legCosts[i]!;

      for (let j = 0; j < n; j++) {
        if (i === j || legAllowed[j] !== 1) continue;
        const shortLeg = legs[j]!;
        const book = computeOpenCloseSpread(longLeg, shortLeg, query.varTier);
        // [0.5, 2.0] 中间价比异常防护
        if (book.ratioGuarded) continue;
        if (longLeg.mark !== null && shortLeg.mark !== null && longLeg.mark > 0 && shortLeg.mark > 0) {
          const markRatio = shortLeg.mark / longLeg.mark;
          if (!Number.isFinite(markRatio) || markRatio < 0.5 || markRatio > 2.0) continue;
        }

        const shortMargin = legMargins[j]!;
        const shortCost = legCosts[j]!;

        const currentNetAnn = round6(shortLeg.annualized - longLeg.annualized);
        const needSettled = query.paybackBasis === 'hist' || maxPairStdAnnPct !== null;
        const settled = needSettled
          ? (options.lookupSettled?.(longLeg, shortLeg, query.window) ?? null)
          : null;
        let pairStability: ReturnType<NonNullable<MultiLegSolverOptions['lookupStability']>> = null;
        const allowSampledFor30d = query.window !== '30d'
          || !(VENUE_META_MAP.get(longLeg.venue)?.settledSupported ?? false)
          || !(VENUE_META_MAP.get(shortLeg.venue)?.settledSupported ?? false);
        let sampledMeanAnn: number | null = null;
        if ((query.paybackBasis === 'hist' && !settled) || (maxPairStdAnnPct !== null && !settled?.stability?.sufficient)) {
          if (allowSampledFor30d) {
            pairStability = options.lookupStability?.(assetKey, longLeg.venue, shortLeg.venue, sampledWin) ?? null;
          }
          if (query.paybackBasis === 'hist' && !settled) {
            if (pairStability?.sufficient) sampledMeanAnn = pairStability.meanDiff;
            else if (!pairStability && options.getLegSeries) {
              sampledMeanAnn = getQuickSampledMean(i, j);
            }
          }
        }

        if (maxPairStdAnnPct !== null) {
          const rawStab = settled?.stability?.sufficient
            ? settled.stability
            : pairStability?.sufficient
              ? pairStability
              : null;
          const checkedStab = attachCurrentDirectionFlip(rawStab, currentNetAnn);
          if (
            !checkedStab?.sufficient
            || checkedStab.stdDiff === null
            || checkedStab.directionFlipped
            || checkedStab.stdDiff * 100 > maxPairStdAnnPct
          ) {
            continue;
          }
        }

        const previewEffectiveAnn = query.paybackBasis === 'current'
          ? currentNetAnn
          : (settled?.ann ?? sampledMeanAnn ?? currentNetAnn);
        if (previewEffectiveAnn < MIN_SHIELD_EDGE_ANN && currentNetAnn < MIN_SHIELD_EDGE_ANN) {
          continue;
        }

        const costComplete = longCost.totalBps !== null && shortCost.totalBps !== null;
        const missingParts: string[] = [];
        if (longCost.missingReason) missingParts.push(longCost.missingReason);
        if (shortCost.missingReason) missingParts.push(shortCost.missingReason);

        let longSpreadBps: number | null = null;
        let shortSpreadBps: number | null = null;
        let longFeeBps: number | null = null;
        let shortFeeBps: number | null = null;
        let wearBps: number | null = null;
        if (costComplete) {
          longSpreadBps = longCost.spreadBps!;
          shortSpreadBps = shortCost.spreadBps!;
          longFeeBps = longCost.feeBps!;
          shortFeeBps = shortCost.feeBps!;
          wearBps = query.execMode === 'maker'
            ? 0
            : round2(longCost.totalBps! + shortCost.totalBps! + query.slippageBps);
        }

        const wearAnnPenalty = wearBps !== null ? (wearBps / 10_000) * holdFactor : 0.15;
        const staticLevHint = 2 / (1 / longMargin.effectiveMaxLeverage + 1 / shortMargin.effectiveMaxLeverage);
        const avgMmr = 0.5 * (longMargin.mmr + shortMargin.mmr);
        const bufScale = 1 + query.bufferPct / 100;
        // 纳入单标的 1d 波动率与 safetySigma 对实际有效杠杆的压缩，消除高波动妖币的静态 10x 虚假杠杆加成
        const unitReqHint = 2 * Math.max(
          avgMmr + query.safetySigma * profile.standaloneDailyVol * 0.55,
          (1 / Math.max(1, staticLevHint)) * bufScale,
        );
        const effLevHint = Math.min(staticLevHint, 1 / Math.max(0.02, unitReqHint));
        // 搜索阶段对费差做对数压缩，避免单次脉冲淹没容量、点差和杠杆。最终测算保留原值。
        const netPreview = previewEffectiveAnn - wearAnnPenalty;
        const dampedCarry = netPreview >= 0
          ? Math.log1p(netPreview / 0.15) * 0.28
          : netPreview * 1.15;
        const maxLegAbsAnn = Math.max(Math.abs(longLeg.annualized), Math.abs(shortLeg.annualized));
        const crowdingPenalty = Math.min(0.45, Math.max(0, maxLegAbsAnn - 0.60) * 0.12);
        const approxCxLev = Math.min(staticLevHint, 10) / (2 * bufScale);
        const lowUtilPenalty = effLevHint + 0.1 < approxCxLev * 0.85 ? 0.28 : 0;
        const edgeScore = dampedCarry * (1 + 0.035 * Math.min(effLevHint, 15))
          + 0.52 * capProf.capacityPrior
          - crowdingPenalty
          - lowUtilPenalty
          - (costComplete ? 0 : 0.35);

        const edge: DirectedPairEdge = {
          edgeId: nextEdgeId++,
          assetIdx,
          assetKey,
          symbol,
          category,
          longLeg,
          shortLeg,
          longVenue: longLeg.venue,
          shortVenue: shortLeg.venue,
          longVIdx: venueIndexOf(longLeg.venue),
          shortVIdx: venueIndexOf(shortLeg.venue),
          longAnn: longLeg.annualized,
          shortAnn: shortLeg.annualized,
          currentNetAnn,
          settledAnn: settled?.ann ?? null,
          settledAsOf: settled?.asOf ?? null,
          previewEffectiveAnn,
          previewNetAnn: previewEffectiveAnn - wearAnnPenalty,
          currentNetAfterWearAnn: currentNetAnn - wearAnnPenalty,
          openSpreadBps: book.openSpreadBps,
          closeSpreadBps: book.closeSpreadBps,
          longSpreadBps,
          shortSpreadBps,
          longFeeBps,
          shortFeeBps,
          wearBps,
          costComplete,
          missingCostNote: missingParts.length > 0 ? missingParts.join('；') : null,
          longEffMaxLev: longMargin.effectiveMaxLeverage,
          shortEffMaxLev: shortMargin.effectiveMaxLeverage,
          longMmr: longMargin.mmr,
          shortMmr: shortMargin.mmr,
          isHighCapacity: costComplete && capProf.isHighCapacity,
          edgeScore,
        };

        if (previewEffectiveAnn > 0) positiveEdgesForAsset.push(edge);
        else shieldEdgesForAsset.push(edge);
      }
    }

    // 单标的剪枝：保留最优收息边 + 低成本反向护盾边，控制组合扇出并保证高息与护盾兼备；
    // 若用户显式指定锚定标的，保留该锚定标的的全部有效跨所边，避免护盾型锚定边被其他高息标的挤出候选束。
    positiveEdgesForAsset.sort(compareSearchEdges);
    shieldEdgesForAsset.sort(compareSearchEdges);
    const isAnchorAsset = anchorAssetIdx !== null && assetIdx === anchorAssetIdx;
    const kept = isAnchorAsset
      ? [...positiveEdgesForAsset, ...shieldEdgesForAsset]
      : [
          ...positiveEdgesForAsset.slice(0, 10),
          ...shieldEdgesForAsset.slice(0, 6),
        ];
    for (const e of kept) {
      allEdges.push(e);
      const vpKey = `${e.longVenue}>${e.shortVenue}`;
      let vpList = byVenuePair.get(vpKey);
      if (!vpList) {
        vpList = [];
        byVenuePair.set(vpKey, vpList);
      }
      vpList.push(e);

      let outList = outgoingByVenue.get(e.longVenue);
      if (!outList) {
        outList = [];
        outgoingByVenue.set(e.longVenue, outList);
      }
      outList.push(e);
    }
  }

  for (const list of byVenuePair.values()) {
    capEdgesDualChannel(list, 14, 5, anchorAssetIdx, 2);
  }
  for (const list of outgoingByVenue.values()) {
    capEdgesDualChannel(list, 28, 10, anchorAssetIdx, 6);
  }

  return { allEdges, byVenuePair, outgoingByVenue };
}

/**
 * 双通道保底留边：
 * 1) 优先保底最多 minHighCap 条高容量（BTC/ETH/大市值/高 OI）候选边，防止被 10+ 个高脉冲妖币挤出拓扑搜索池；
 * 2) 其余槽位按 edgeScore 择优补齐至 cap；
 * 3) 若指定了 anchorAssetIdx 且锚定边在 cap 之外，额外追加最多 maxExtraAnchor 条锚定边。
 */
function capEdgesDualChannel(
  list: DirectedPairEdge[],
  cap: number,
  minHighCap: number,
  anchorAssetIdx: number | null,
  maxExtraAnchor: number,
): void {
  list.sort(compareSearchEdges);
  if (list.length <= cap) return;

  const picked = new Set<number>();
  const kept: DirectedPairEdge[] = [];

  for (let i = 0; i < list.length && kept.length < minHighCap; i++) {
    const e = list[i]!;
    if (e.isHighCapacity) {
      kept.push(e);
      picked.add(e.edgeId);
    }
  }
  for (let i = 0; i < list.length && kept.length < cap; i++) {
    const e = list[i]!;
    if (!picked.has(e.edgeId)) {
      kept.push(e);
      picked.add(e.edgeId);
    }
  }
  kept.sort(compareSearchEdges);

  if (anchorAssetIdx !== null && maxExtraAnchor > 0) {
    let addedAnchor = 0;
    for (let i = 0; i < list.length && addedAnchor < maxExtraAnchor; i++) {
      const e = list[i]!;
      if (e.assetIdx === anchorAssetIdx && !picked.has(e.edgeId)) {
        kept.push(e);
        picked.add(e.edgeId);
        addedAnchor++;
      }
    }
  }

  list.length = 0;
  for (let i = 0; i < kept.length; i++) {
    list.push(kept[i]!);
  }
}

function selectBeamEdges(
  list: readonly DirectedPairEdge[],
  cap: number,
  anchorAssetIdx: number | null,
): readonly DirectedPairEdge[] {
  if (list.length <= cap) return list;
  const minHighCap = Math.min(3, Math.ceil(cap * 0.45));
  const picked = new Set<number>();
  const base: DirectedPairEdge[] = [];
  for (let i = 0; i < list.length && base.length < minHighCap; i++) {
    const e = list[i]!;
    if (e.isHighCapacity) {
      base.push(e);
      picked.add(e.edgeId);
    }
  }
  for (let i = 0; i < list.length && base.length < cap; i++) {
    const e = list[i]!;
    if (!picked.has(e.edgeId)) {
      base.push(e);
      picked.add(e.edgeId);
    }
  }
  if (anchorAssetIdx !== null) {
    for (let i = 0; i < list.length; i++) {
      const e = list[i]!;
      if (e.assetIdx === anchorAssetIdx && !picked.has(e.edgeId)) {
        base.push(e);
        picked.add(e.edgeId);
      }
    }
  }
  return base;
}

function computeQuickPairSampledMean(
  sLong: MultiLegSampleSeries | null | undefined,
  sShort: MultiLegSampleSeries | null | undefined,
  cutoff: number,
  refBucketAt: number,
  window: FundingArbWindow,
): number | null {
  if (!sLong || !sShort || sLong.length === 0 || sShort.length === 0) return null;
  const minSamples = FUNDING_ARB_WINDOW_RULES[window].minSamples;
  let i = sLong.lowerBound(cutoff);
  const endL = sLong.upperBound(refBucketAt);
  let j = sShort.lowerBound(cutoff);
  const endS = sShort.upperBound(refBucketAt);
  let n = 0;
  let sum = 0;
  let firstAt = 0;
  let lastAt = 0;
  while (i < endL && j < endS) {
    const tL = sLong.at(i);
    const tS = sShort.at(j);
    if (tL === tS) {
      if (n === 0) firstAt = tL;
      lastAt = tL;
      sum += sShort.rate(j) - sLong.rate(i);
      n++;
      i++;
      j++;
    } else if (tL < tS) {
      i++;
    } else {
      j++;
    }
  }
  if (n < minSamples) return null;
  if ((lastAt - firstAt) / 3_600_000 < FUNDING_ARB_WINDOW_RULES[window].minSpanHours) return null;
  return round6(sum / n);
}

function isHighCapEdges(edges: readonly DirectedPairEdge[]): boolean {
  for (let i = 0; i < edges.length; i++) {
    if (!edges[i]!.isHighCapacity) return false;
  }
  return edges.length > 0;
}

/**
 * 有界候选池。双通道保底：高容量组合未满配额时优先淘汰最低分的非高容量候选；非高容量候选禁止挤占配额内的高容量槽位。
 * 最低分槽位只在池内容变化后重算，同分时取最靠前的槽位。
 */
class BoundedProposalPool {
  readonly items: TopologyProposal[] = [];
  readonly #cap: number;
  readonly #highCapQuota: number;
  readonly #highCap: boolean[] = [];
  #highCapCount = 0;
  #worstIdx = -1;
  #worstLowCapIdx = -1;
  #stale = true;

  constructor(cap: number) {
    this.#cap = cap;
    this.#highCapQuota = Math.max(4, Math.ceil(cap * 0.32));
  }

  get length(): number {
    return this.items.length;
  }

  push(item: TopologyProposal): void {
    // 先比较成本完整性和等权时两种口径能否覆盖往返成本，再比较同层启发分。
    // 负贡献的护盾仍可入池，实际权重与收益一律在共同样本上重算。
    let preview = 0;
    let current = 0;
    let complete = true;
    for (let i = 0; i < item.edges.length; i++) {
      const edge = item.edges[i]!;
      if (!edge.costComplete) {
        complete = false;
        break;
      }
      preview += edge.previewNetAnn;
      current += edge.currentNetAfterWearAnn;
    }
    const tier = !complete ? 0 : Math.min(preview, current) > 0 ? 2 : 1;
    const score = item.heuristicScore;
    item.heuristicScore = tier + 0.5 * score / (1 + Math.abs(score));
    const highCap = isHighCapEdges(item.edges);
    if (this.items.length < this.#cap) {
      this.items.push(item);
      this.#highCap.push(highCap);
      if (highCap) this.#highCapCount++;
      this.#stale = true;
      return;
    }
    if (this.#stale) this.#refreshWorst();
    if (highCap && this.#highCapCount < this.#highCapQuota) {
      if (this.#worstLowCapIdx !== -1) this.#replace(this.#worstLowCapIdx, item, highCap);
      return;
    }
    const victim = !highCap && this.#highCapCount <= this.#highCapQuota ? this.#worstLowCapIdx : this.#worstIdx;
    if (victim !== -1 && item.heuristicScore > this.items[victim]!.heuristicScore) this.#replace(victim, item, highCap);
  }

  #replace(idx: number, item: TopologyProposal, highCap: boolean): void {
    if (this.#highCap[idx] !== highCap) this.#highCapCount += highCap ? 1 : -1;
    this.items[idx] = item;
    this.#highCap[idx] = highCap;
    this.#stale = true;
  }

  #refreshWorst(): void {
    let worst = -1;
    let worstLowCap = -1;
    let worstScore = Infinity;
    let worstLowCapScore = Infinity;
    for (let i = 0; i < this.items.length; i++) {
      const score = this.items[i]!.heuristicScore;
      if (score < worstScore) {
        worstScore = score;
        worst = i;
      }
      if (!this.#highCap[i] && score < worstLowCapScore) {
        worstLowCapScore = score;
        worstLowCap = i;
      }
    }
    this.#worstIdx = worst;
    this.#worstLowCapIdx = worstLowCap;
    this.#stale = false;
  }
}

/** 同一轮求解内各环路会反复截取相同边表；边表在生成候选期间不变，按边表与上限复用结果。 */
function createBeamSelector(anchorAssetIdx: number | null): (list: readonly DirectedPairEdge[], cap: number) => readonly DirectedPairEdge[] {
  const cache = new Map<readonly DirectedPairEdge[], Map<number, readonly DirectedPairEdge[]>>();
  return (list, cap) => {
    if (list.length <= cap) return list;
    let byCap = cache.get(list);
    if (!byCap) cache.set(list, byCap = new Map());
    let beam = byCap.get(cap);
    if (!beam) byCap.set(cap, beam = selectBeamEdges(list, cap, anchorAssetIdx));
    return beam;
  };
}
/**
 * 在单一资产类别内按 Beam Search 生成满足全部拓扑不变量（每所至少 1 多 + 1 空、连通、标的不重复、所内多空正相关）
 * 的 4/6/8 腿候选拓扑。
 */
function generateTopologyProposals(
  universe: CategoryReturnUniverse,
  byVenuePair: ReadonlyMap<string, readonly DirectedPairEdge[]>,
  outgoingByVenue: ReadonlyMap<FundingArbVenueId, readonly DirectedPairEdge[]>,
  query: MultiLegSolveQuery,
  anchorAssetIdx: number | null,
  diagnostics: MultiLegSolverDiagnostics,
  deadlineMs: number,
): TopologyProposal[] {
  const pairCorr = universe.pairCorrelation;
  const overBudget = () => {
    if (nowPerf() <= deadlineMs) return false;
    diagnostics.budgetLimited = true;
    return true;
  };

  const want4 = query.legCount === 'all' || query.legCount === 4;
  const want6 = query.legCount === 'all' || query.legCount === 6;
  const want8 = query.legCount === 'all' || query.legCount === 8;
  const wantDual = query.topology === 'all' || query.topology === 'dual_venue';
  const wantMulti = query.topology === 'all' || query.topology === 'multi_venue';
  const filterVenue = query.venue === 'all' ? null : query.venue;

  const activeVenues = new Set<FundingArbVenueId>();
  for (const key of byVenuePair.keys()) {
    const sep = key.indexOf('>');
    activeVenues.add(key.slice(0, sep) as FundingArbVenueId);
    activeVenues.add(key.slice(sep + 1) as FundingArbVenueId);
  }
  const sortedVenues = [...activeVenues].sort((a, b) => venueIndexOf(a) - venueIndexOf(b));

  const selectBeam = createBeamSelector(anchorAssetIdx);
  const pool4 = new BoundedProposalPool(90);
  const pool6Dual = new BoundedProposalPool(65);
  const pool6Multi = new BoundedProposalPool(75);
  const pool8Dual = new BoundedProposalPool(55);
  const pool8Multi = new BoundedProposalPool(55);

  // 1) 双所对冲篮子（2 Venues, 4 / 6 / 8 腿）
  if (wantDual) {
    for (let ui = 0; ui + 1 < sortedVenues.length; ui++) {
      if (ui >= 3 && (!want4 || pool4.length >= 16) && (!want6 || pool6Dual.length >= 16)
        && (!want8 || pool8Dual.length >= 12) && overBudget()) break;
      const u = sortedVenues[ui]!;
      for (let vi = ui + 1; vi < sortedVenues.length; vi++) {
        const v = sortedVenues[vi]!;
        if (filterVenue && u !== filterVenue && v !== filterVenue) continue;
        const uvEdges = byVenuePair.get(`${u}>${v}`);
        const vuEdges = byVenuePair.get(`${v}>${u}`);
        if (!uvEdges?.length || !vuEdges?.length) continue;

        // 4 腿双所：u 上 +a1 -a2，v 上 -a1 +a2
        if (want4) {
          for (let i = 0; i < uvEdges.length; i++) {
            const e1 = uvEdges[i]!;
            for (let j = 0; j < vuEdges.length; j++) {
              const e2 = vuEdges[j]!;
              if (e1.assetIdx === e2.assetIdx) continue;
              if (anchorAssetIdx !== null && e1.assetIdx !== anchorAssetIdx && e2.assetIdx !== anchorAssetIdx) {
                continue;
              }
              if (Math.max(e1.previewEffectiveAnn, e2.previewEffectiveAnn) <= 0) continue;
              if (0.78 * Math.max(e1.previewEffectiveAnn, e2.previewEffectiveAnn)
                + 0.22 * Math.min(e1.previewEffectiveAnn, e2.previewEffectiveAnn) <= 0) continue;

              const c12 = pairCorr(e1.assetIdx, e2.assetIdx);
              if (!Number.isFinite(c12) || c12 < MIN_INTRA_VENUE_HEDGE_CORR) {
                diagnostics.prunedByCorrelation++;
                continue;
              }
              const hScore = 0.5 * (e1.edgeScore + e2.edgeScore) + 0.35 * c12;
              pool4.push({
                legCount: 4,
                pairCount: 2,
                topology: 'dual_venue',
                topologyLabel: `4腿·${MULTI_LEG_TOPOLOGY_LABELS.dual_venue}`,
                edges: [e1, e2],
                venues: [u, v],
                heuristicScore: hScore,
              });
            }
          }
        }

        // 6 腿双所：(2 条 u->v + 1 条 v->u) 或 (1 条 u->v + 2 条 v->u)
        if (want6) {
          const build6Dual = (majors: readonly DirectedPairEdge[], minors: readonly DirectedPairEdge[]) => {
            const majBeam = selectBeam(majors, 7);
            const minBeam = selectBeam(minors, 7);
            for (let i = 0; i < majBeam.length; i++) {
              const e1 = majBeam[i]!;
              for (let j = i + 1; j < majBeam.length; j++) {
                const e2 = majBeam[j]!;
                if (e1.assetIdx === e2.assetIdx) continue;
                for (let k = 0; k < minBeam.length; k++) {
                  const e3 = minBeam[k]!;
                  if (e3.assetIdx === e1.assetIdx || e3.assetIdx === e2.assetIdx) continue;
                  if (anchorAssetIdx !== null
                    && e1.assetIdx !== anchorAssetIdx
                    && e2.assetIdx !== anchorAssetIdx
                    && e3.assetIdx !== anchorAssetIdx) {
                    continue;
                  }
                  if (e1.previewEffectiveAnn <= 0 && e2.previewEffectiveAnn <= 0 && e3.previewEffectiveAnn <= 0) {
                    continue;
                  }
                  const c13 = pairCorr(e1.assetIdx, e3.assetIdx);
                  const c23 = pairCorr(e2.assetIdx, e3.assetIdx);
                  if (!Number.isFinite(c13) || !Number.isFinite(c23)
                    || Math.min(c13, c23) < MIN_INTRA_VENUE_HEDGE_CORR) {
                    diagnostics.prunedByCorrelation++;
                    continue;
                  }
                  const hScore = (e1.edgeScore + e2.edgeScore + e3.edgeScore) / 3 + 0.30 * Math.min(c13, c23);
                  pool6Dual.push({
                    legCount: 6,
                    pairCount: 3,
                    topology: 'dual_venue',
                    topologyLabel: `6腿·${MULTI_LEG_TOPOLOGY_LABELS.dual_venue}`,
                    edges: [e1, e2, e3],
                    venues: [u, v],
                    heuristicScore: hScore,
                  });
                }
              }
            }
          };
          if (uvEdges.length >= 2) build6Dual(uvEdges, vuEdges);
          if (vuEdges.length >= 2) build6Dual(vuEdges, uvEdges);
        }

        // 8 腿双所：2 条 u->v + 2 条 v->u（多空均衡 2v2 对冲篮子）
        if (want8 && uvEdges.length >= 2 && vuEdges.length >= 2) {
          const uBeam = selectBeam(uvEdges, 6);
          const vBeam = selectBeam(vuEdges, 6);
          for (let i1 = 0; i1 < uBeam.length; i1++) {
            const e1 = uBeam[i1]!;
            for (let i2 = i1 + 1; i2 < uBeam.length; i2++) {
              const e2 = uBeam[i2]!;
              if (e1.assetIdx === e2.assetIdx) continue;
              for (let j1 = 0; j1 < vBeam.length; j1++) {
                const e3 = vBeam[j1]!;
                if (e3.assetIdx === e1.assetIdx || e3.assetIdx === e2.assetIdx) continue;
                for (let j2 = j1 + 1; j2 < vBeam.length; j2++) {
                  const e4 = vBeam[j2]!;
                  if (e4.assetIdx === e1.assetIdx || e4.assetIdx === e2.assetIdx || e4.assetIdx === e3.assetIdx) {
                    continue;
                  }
                  if (anchorAssetIdx !== null
                    && e1.assetIdx !== anchorAssetIdx
                    && e2.assetIdx !== anchorAssetIdx
                    && e3.assetIdx !== anchorAssetIdx
                    && e4.assetIdx !== anchorAssetIdx) {
                    continue;
                  }
                  const maxAnn = Math.max(
                    e1.previewEffectiveAnn, e2.previewEffectiveAnn, e3.previewEffectiveAnn, e4.previewEffectiveAnn,
                  );
                  if (maxAnn <= 0) continue;
                  const c13 = pairCorr(e1.assetIdx, e3.assetIdx);
                  const c14 = pairCorr(e1.assetIdx, e4.assetIdx);
                  const c23 = pairCorr(e2.assetIdx, e3.assetIdx);
                  const c24 = pairCorr(e2.assetIdx, e4.assetIdx);
                  const minCrossCorr = Math.min(c13, c14, c23, c24);
                  if (!Number.isFinite(minCrossCorr) || minCrossCorr < MIN_INTRA_VENUE_HEDGE_CORR) {
                    diagnostics.prunedByCorrelation++;
                    continue;
                  }
                  const hScore = 0.25 * (e1.edgeScore + e2.edgeScore + e3.edgeScore + e4.edgeScore)
                    + 0.30 * minCrossCorr;
                  pool8Dual.push({
                    legCount: 8,
                    pairCount: 4,
                    topology: 'dual_venue',
                    topologyLabel: `8腿·${MULTI_LEG_TOPOLOGY_LABELS.dual_venue}`,
                    edges: [e1, e2, e3, e4],
                    venues: [u, v],
                    heuristicScore: hScore,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // 2) 多所平衡环路（3~4 Venues, 6 / 8 腿）
  if (wantMulti && sortedVenues.length >= 3) {
    // 2a) 6 腿 3 所有向环路：u -> v -> w -> u（以 u 为最小 venueIndex 唯一去重）
    if (want6) {
      for (let ui = 0; ui < sortedVenues.length; ui++) {
        if (ui >= 2 && pool6Multi.length >= 16 && overBudget()) break;
        const u = sortedVenues[ui]!;
        const uIdx = venueIndexOf(u);
        const outU = outgoingByVenue.get(u);
        if (!outU?.length) continue;

        for (let i = 0; i < outU.length; i++) {
          const e1 = outU[i]!;
          const v = e1.shortVenue;
          if (e1.shortVIdx <= uIdx) continue;
          const outV = outgoingByVenue.get(v);
          if (!outV?.length) continue;
          const outVBeam = selectBeam(outV, 14);

          for (let j = 0; j < outVBeam.length; j++) {
            const e2 = outVBeam[j]!;
            const w = e2.shortVenue;
            if (e2.shortVIdx <= uIdx || w === v || e2.assetIdx === e1.assetIdx) continue;
            if (filterVenue && u !== filterVenue && v !== filterVenue && w !== filterVenue) continue;

            const c12 = pairCorr(e1.assetIdx, e2.assetIdx);
            if (!Number.isFinite(c12) || c12 < MIN_INTRA_VENUE_HEDGE_CORR) {
              diagnostics.prunedByCorrelation++;
              continue;
            }

            const wuEdges = byVenuePair.get(`${w}>${u}`);
            if (!wuEdges?.length) continue;
            const wuBeam = selectBeam(wuEdges, 7);
            for (let k = 0; k < wuBeam.length; k++) {
              const e3 = wuBeam[k]!;
              if (e3.assetIdx === e1.assetIdx || e3.assetIdx === e2.assetIdx) continue;
              if (anchorAssetIdx !== null
                && e1.assetIdx !== anchorAssetIdx
                && e2.assetIdx !== anchorAssetIdx
                && e3.assetIdx !== anchorAssetIdx) {
                continue;
              }
              if (Math.max(e1.previewEffectiveAnn, e2.previewEffectiveAnn, e3.previewEffectiveAnn) <= 0) continue;

              const c23 = pairCorr(e2.assetIdx, e3.assetIdx);
              const c31 = pairCorr(e3.assetIdx, e1.assetIdx);
              const minC = Math.min(c12, c23, c31);
              if (!Number.isFinite(minC) || minC < MIN_INTRA_VENUE_HEDGE_CORR) {
                diagnostics.prunedByCorrelation++;
                continue;
              }
              const hScore = (e1.edgeScore + e2.edgeScore + e3.edgeScore) / 3 + 0.35 * minC;
              pool6Multi.push({
                legCount: 6,
                pairCount: 3,
                topology: 'multi_venue',
                topologyLabel: '6腿·3所环路',
                edges: [e1, e2, e3],
                venues: [u, v, w],
                heuristicScore: hScore,
              });
            }
          }
        }
      }
    }

    // 2b) 8 腿多所（4 所有向环路 u->v->w->z->u + 3 所枢纽双环 u<->v & u<->w）
    if (want8) {
      // (i) 4 所连通有向环路：预建 2 跳路径 u -> v -> w，再在 (u, w) 间拼接
      if (sortedVenues.length >= 4) {
        interface TwoHopPath {
          e1: DirectedPairEdge;
          e2: DirectedPairEdge;
          midVenue: FundingArbVenueId;
          c12: number;
          score: number;
        }
        const pathsByEnds = new Map<string, TwoHopPath[]>();
        for (const u of sortedVenues) {
          const outU = outgoingByVenue.get(u);
          if (!outU?.length) continue;
          const outUBeam = selectBeam(outU, 12);
          for (let i = 0; i < outUBeam.length; i++) {
            const e1 = outUBeam[i]!;
            const v = e1.shortVenue;
            const outV = outgoingByVenue.get(v);
            if (!outV?.length) continue;
            const outVBeam = selectBeam(outV, 10);
            for (let j = 0; j < outVBeam.length; j++) {
              const e2 = outVBeam[j]!;
              const w = e2.shortVenue;
              if (w === u || w === v || e2.assetIdx === e1.assetIdx) continue;
              const c12 = pairCorr(e1.assetIdx, e2.assetIdx);
              if (!Number.isFinite(c12) || c12 < MIN_INTRA_VENUE_HEDGE_CORR) continue;
              const key = `${u}>${w}`;
              let list = pathsByEnds.get(key);
              if (!list) {
                list = [];
                pathsByEnds.set(key, list);
              }
              list.push({ e1, e2, midVenue: v, c12, score: e1.edgeScore + e2.edgeScore + 0.3 * c12 });
            }
          }
        }
        for (const list of pathsByEnds.values()) {
          list.sort((a, b) => Number(b.e1.costComplete && b.e2.costComplete)
            - Number(a.e1.costComplete && a.e2.costComplete) || b.score - a.score);
          if (list.length > 8) {
            const extras: TwoHopPath[] = [];
            let highCapKept = 0;
            for (let i = 0; i < 8; i++) {
              const p = list[i]!;
              if (p.e1.isHighCapacity && p.e2.isHighCapacity) highCapKept++;
            }
            for (let i = 8; i < list.length; i++) {
              const p = list[i]!;
              const isAnchorPath = anchorAssetIdx !== null
                && (p.e1.assetIdx === anchorAssetIdx || p.e2.assetIdx === anchorAssetIdx);
              const isHighCapPath = p.e1.isHighCapacity && p.e2.isHighCapacity;
              if (isAnchorPath && extras.length < 6) {
                extras.push(p);
              } else if (isHighCapPath && highCapKept < 3) {
                extras.push(p);
                highCapKept++;
              }
              if (extras.length >= 6 && highCapKept >= 3) break;
            }
            list.length = 8;
            for (let i = 0; i < extras.length; i++) {
              list.push(extras[i]!);
            }
          }
        }

        for (let ui = 0; ui < sortedVenues.length; ui++) {
          if (ui >= 2 && pool8Multi.length >= 12 && overBudget()) break;
          const u = sortedVenues[ui]!;
          const uIdx = venueIndexOf(u);
          for (let wi = 0; wi < sortedVenues.length; wi++) {
            const w = sortedVenues[wi]!;
            if (venueIndexOf(w) <= uIdx) continue;
            const fwd = pathsByEnds.get(`${u}>${w}`);
            const back = pathsByEnds.get(`${w}>${u}`);
            if (!fwd?.length || !back?.length) continue;

            for (let fi = 0; fi < fwd.length; fi++) {
              const p1 = fwd[fi]!;
              if (venueIndexOf(p1.midVenue) <= uIdx) continue;
              for (let bi = 0; bi < back.length; bi++) {
                const p2 = back[bi]!;
                if (venueIndexOf(p2.midVenue) <= uIdx || p2.midVenue === p1.midVenue) continue;
                if (filterVenue
                  && u !== filterVenue
                  && p1.midVenue !== filterVenue
                  && w !== filterVenue
                  && p2.midVenue !== filterVenue) {
                  continue;
                }
                const a1 = p1.e1.assetIdx;
                const a2 = p1.e2.assetIdx;
                const a3 = p2.e1.assetIdx;
                const a4 = p2.e2.assetIdx;
                if (a3 === a1 || a3 === a2 || a4 === a1 || a4 === a2) continue;
                if (anchorAssetIdx !== null
                  && a1 !== anchorAssetIdx
                  && a2 !== anchorAssetIdx
                  && a3 !== anchorAssetIdx
                  && a4 !== anchorAssetIdx) {
                  continue;
                }
                if (Math.max(
                  p1.e1.previewEffectiveAnn,
                  p1.e2.previewEffectiveAnn,
                  p2.e1.previewEffectiveAnn,
                  p2.e2.previewEffectiveAnn,
                ) <= 0) {
                  continue;
                }
                const c23 = pairCorr(a2, a3);
                const c41 = pairCorr(a4, a1);
                const minC = Math.min(p1.c12, c23, p2.c12, c41);
                if (!Number.isFinite(minC) || minC < MIN_INTRA_VENUE_HEDGE_CORR) {
                  diagnostics.prunedByCorrelation++;
                  continue;
                }
                const hScore = 0.25 * (p1.e1.edgeScore + p1.e2.edgeScore + p2.e1.edgeScore + p2.e2.edgeScore)
                  + 0.35 * minC;
                pool8Multi.push({
                  legCount: 8,
                  pairCount: 4,
                  topology: 'multi_venue',
                  topologyLabel: '8腿·4所环路',
                  edges: [p1.e1, p1.e2, p2.e1, p2.e2],
                  venues: [u, p1.midVenue, w, p2.midVenue],
                  heuristicScore: hScore,
                });
              }
            }
          }
        }
      }

      // (ii) 3 所 8 腿枢纽平衡图：枢纽所 u 同时对所 v 做双腿闭环、对所 w 做双腿闭环（u 持 2多+2空，v/w 各持 1多+1空）
      if (pool8Multi.length < 12 || !overBudget()) {
        for (let ui = 0; ui < sortedVenues.length; ui++) {
          if (ui > 0 && pool8Multi.length >= 12 && overBudget()) break;
          const u = sortedVenues[ui]!;
          for (let vi = 0; vi < sortedVenues.length; vi++) {
            if (vi === ui) continue;
            const v = sortedVenues[vi]!;
            const uv = byVenuePair.get(`${u}>${v}`);
            const vu = byVenuePair.get(`${v}>${u}`);
            if (!uv?.length || !vu?.length) continue;

            for (let wi = vi + 1; wi < sortedVenues.length; wi++) {
              if (wi === ui) continue;
              const w = sortedVenues[wi]!;
              if (filterVenue && u !== filterVenue && v !== filterVenue && w !== filterVenue) continue;
              const uw = byVenuePair.get(`${u}>${w}`);
              const wu = byVenuePair.get(`${w}>${u}`);
              if (!uw?.length || !wu?.length) continue;

              const cap = 3;
              const uvBeam = selectBeam(uv, cap);
              const vuBeam = selectBeam(vu, cap);
              const uwBeam = selectBeam(uw, cap);
              const wuBeam = selectBeam(wu, cap);
              for (let i1 = 0; i1 < uvBeam.length; i1++) {
                const e1 = uvBeam[i1]!;
                for (let i2 = 0; i2 < vuBeam.length; i2++) {
                  const e2 = vuBeam[i2]!;
                  if (e2.assetIdx === e1.assetIdx) continue;
                  const c12 = pairCorr(e1.assetIdx, e2.assetIdx);
                  if (!Number.isFinite(c12) || c12 < MIN_INTRA_VENUE_HEDGE_CORR) continue;

                  for (let j1 = 0; j1 < uwBeam.length; j1++) {
                    const e3 = uwBeam[j1]!;
                    if (e3.assetIdx === e1.assetIdx || e3.assetIdx === e2.assetIdx) continue;
                    for (let j2 = 0; j2 < wuBeam.length; j2++) {
                      const e4 = wuBeam[j2]!;
                      if (e4.assetIdx === e1.assetIdx || e4.assetIdx === e2.assetIdx || e4.assetIdx === e3.assetIdx) {
                        continue;
                      }
                      if (anchorAssetIdx !== null
                        && e1.assetIdx !== anchorAssetIdx
                        && e2.assetIdx !== anchorAssetIdx
                        && e3.assetIdx !== anchorAssetIdx
                        && e4.assetIdx !== anchorAssetIdx) {
                        continue;
                      }
                      if (Math.max(
                        e1.previewEffectiveAnn,
                        e2.previewEffectiveAnn,
                        e3.previewEffectiveAnn,
                        e4.previewEffectiveAnn,
                      ) <= 0) {
                        continue;
                      }
                      const c34 = pairCorr(e3.assetIdx, e4.assetIdx);
                      const c14 = pairCorr(e1.assetIdx, e4.assetIdx);
                      const c32 = pairCorr(e3.assetIdx, e2.assetIdx);
                      const minHubCorr = Math.min(c12, c34, c14, c32);
                      if (!Number.isFinite(minHubCorr) || minHubCorr < MIN_INTRA_VENUE_HEDGE_CORR) {
                        diagnostics.prunedByCorrelation++;
                        continue;
                      }
                      const hScore = 0.25 * (e1.edgeScore + e2.edgeScore + e3.edgeScore + e4.edgeScore)
                        + 0.30 * Math.min(c12, c34);
                      pool8Multi.push({
                        legCount: 8,
                        pairCount: 4,
                        topology: 'multi_venue',
                        topologyLabel: '8腿·3所平衡',
                        edges: [e1, e2, e3, e4],
                        venues: [u, v, w],
                        heuristicScore: hScore,
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const activePools = [pool4, pool6Dual, pool6Multi, pool8Dual, pool8Multi]
    .filter(p => p.length > 0).map(p => orderForEvaluation(p.items));
  const combined: TopologyProposal[] = [];
  let maxPoolLen = 0;
  for (const p of activePools) {
    if (p.length > maxPoolLen) maxPoolLen = p.length;
  }
  for (let rank = 0; rank < maxPoolLen; rank++) {
    for (let pi = 0; pi < activePools.length; pi++) {
      const item = activePools[pi]![rank];
      if (item !== undefined) combined.push(item);
    }
  }
  return combined;
}

/** 保底要覆盖实际精算。每个拓扑池交替选取高容量和常规候选，同一组标的换所的变体稍后再算。 */
function orderForEvaluation(items: TopologyProposal[]): TopologyProposal[] {
  items.sort((a, b) => b.heuristicScore - a.heuristicScore);
  const capacity: TopologyProposal[] = [];
  const regular: TopologyProposal[] = [];
  const variants: TopologyProposal[] = [];
  const missingCost: TopologyProposal[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item.edges.every(edge => edge.costComplete)) {
      missingCost.push(item);
      continue;
    }
    const key = item.edges.map(edge => edge.assetIdx).sort((a, b) => a - b).join(',');
    if (seen.has(key)) {
      variants.push(item);
      continue;
    }
    seen.add(key);
    (isHighCapEdges(item.edges) ? capacity : regular).push(item);
  }
  const ordered: TopologyProposal[] = [];
  for (let i = 0; i < capacity.length || i < regular.length; i++) {
    if (i < capacity.length) ordered.push(capacity[i]!);
    if (i < regular.length) ordered.push(regular[i]!);
  }
  return ordered.concat(variants, missingCost);
}

interface HomogeneousHistoryEvaluation {
  basisUsed: FundingArbMetricBasis;
  pairHistoryAnn: (number | null)[];
  pairStdAnn: (number | null)[];
  pairHistorySource: FundingArbStabilitySource | null;
  stability: MultiLegStabilityMetrics;
}

function quantileSorted(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0]!;
  const pos = Math.max(0, Math.min(n - 1, q * (n - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

/** 与最终收益共用一个结算截止时刻。预筛用的逐对费差不得直接混在配比目标里。 */
function alignedSettledRates(
  edges: readonly DirectedPairEdge[],
  query: MultiLegSolveQuery,
  lookup: PairSettledLookup | undefined,
): number[] | null {
  if (!lookup) return null;
  const first = [];
  let commonAsOf = Infinity;
  for (const edge of edges) {
    const result = query.paybackBasis === 'hist'
      ? { ann: edge.settledAnn, asOf: edge.settledAsOf }
      : lookup(edge.longLeg, edge.shortLeg, query.window);
    if (result?.ann == null || result.asOf === null || !Number.isFinite(result.ann) || !Number.isFinite(result.asOf)) return null;
    first.push({ ann: result.ann, asOf: result.asOf });
    commonAsOf = Math.min(commonAsOf, result.asOf);
  }
  const aligned = [];
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    const result = first[i]!.asOf === commonAsOf ? first[i]!
      : lookup(edge.longLeg, edge.shortLeg, query.window, commonAsOf);
    if (!result || result.asOf !== commonAsOf || !Number.isFinite(result.ann)) return null;
    aligned.push(result.ann);
  }
  return aligned;
}

/** 组合内所有腿只取一次 15m 桶交集。保留原始和，供配比、稳定度和单对标准差复用。 */
function commonRateSamples(
  edges: readonly DirectedPairEdge[],
  universe: CategoryReturnUniverse,
  evalCache: CategoryEvalCache,
) {
  const k = edges.length;
  const { gridLen, wordCount } = evalCache;
  const commonBucketMask = new Uint32Array(wordCount);
  const fullWords = gridLen >>> 5;
  for (let w = 0; w < fullWords; w++) commonBucketMask[w] = 0xffffffff;
  if ((gridLen & 31) > 0) commonBucketMask[fullWords] = ((1 << (gridLen & 31)) - 1) >>> 0;

  const legRateRows = new Array<Float64Array>(2 * k);
  for (let p = 0; p < k; p++) {
    const e = edges[p]!;
    const gLong = evalCache.getLegRateGrid(e.assetKey, e.longLeg.venue);
    const gShort = evalCache.getLegRateGrid(e.assetKey, e.shortLeg.venue);
    if (!gLong || !gShort) return null;
    for (let w = 0; w < wordCount; w++) commonBucketMask[w]! &= gLong.mask[w]! & gShort.mask[w]!;
    legRateRows[2 * p] = gLong.row;
    legRateRows[2 * p + 1] = gShort.row;
  }

  const slots = new Int32Array(gridLen);
  let slotCount = 0;
  for (let w = 0; w < wordCount; w++) {
    let word = commonBucketMask[w]!;
    const base = w << 5;
    while (word !== 0) {
      const lsb = word & -word;
      slots[slotCount++] = base + (31 - Math.clz32(lsb));
      word ^= lsb;
    }
  }
  const ats = new Float64Array(slotCount);
  if (!slotCount) return null;
  for (let i = 0; i < slotCount; i++) ats[i] = universe.cutoff + slots[i]! * FUNDING_ARB_STEP_MS;
  const pairSums = new Float64Array(k);
  for (let p = 0; p < k; p++) {
    const long = legRateRows[2 * p]!;
    const short = legRateRows[2 * p + 1]!;
    let sum = 0;
    for (let i = 0; i < slotCount; i++) {
      const slot = slots[i]!;
      sum += short[slot]! - long[slot]!;
    }
    pairSums[p] = sum;
  }
  return { slots, ats, legRateRows, pairSums };
}

/** 充足性只取决于共同桶时间。非满窗时复用正式稳定度函数判缺口，避免用短样本优化权重。 */
function sampledAllocationRates(
  samples: ReturnType<typeof commonRateSamples>,
  universe: CategoryReturnUniverse,
): number[] | null {
  if (!samples) return null;
  const { ats, slots, legRateRows, pairSums } = samples;
  const n = ats.length;
  if (n < FUNDING_ARB_WINDOW_RULES[universe.window].minSamples) return null;
  if (n < universe.returnSlotCount + 1) {
    const long = new Float64Array(n);
    const short = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      long[i] = legRateRows[0]![slots[i]!]!;
      short[i] = legRateRows[1]![slots[i]!]!;
    }
    const coverage = computePairStabilityFromArrays(ats, long, short, n, universe.window, null,
      { source: 'sampled', refBucketAt: universe.refBucketAt });
    if (!coverage?.sufficient) return null;
  }
  return Array.from(pairSums, sum => round6(sum / n));
}

/**
 * 按 L230 同源共同窗口原则评估组合历史费差与加权净费差序列稳定度：
 * - 若 query.paybackBasis === 'hist' 且全部 K 对在 lookupSettled 共同截止时刻 minAsOf 均就绪，全组合统一采用 settled；
 * - 否则在 2K 条单腿 15m 紧凑序列的全体共同时间桶上合成加权组合费率序列，调用 computePairStabilityFromArrays 分档；
 * - 绝不在同一组合内混用一部分腿 settled 与另一部分腿 sampled/current。
 */
function evaluatePortfolioHistoryAndStability(
  edges: readonly DirectedPairEdge[],
  weights: Float64Array,
  tupleCov: TuplePsdCovariance,
  universe: CategoryReturnUniverse,
  query: MultiLegSolveQuery,
  minIntraVenueCorr: number,
  avgIntraVenueCorr: number,
  currentWeightedNetAnn: number,
  allSettledAligned: number[] | null,
  samples: ReturnType<typeof commonRateSamples>,
): HomogeneousHistoryEvaluation {
  const k = edges.length;
  const window = sampledWindowFor(query.window);
  let sampledStab: ReturnType<typeof computePairStabilityFromArrays> = null;
  let sampledPairMeans: number[] | null = null;
  let pairStdAnn: (number | null)[] = new Array<number | null>(k).fill(null);
  let iqrNetAnn: number | null = null;
  let p10NetAnn: number | null = null;
  let maxPairStdAnn: number | null = null;
  if (samples) {
    const { refBucketAt } = universe;
    const { slots, ats, legRateRows, pairSums } = samples;
    const portLongAnns = new Float64Array(ats.length);
    const portShortAnns = new Float64Array(ats.length);
    const portNetDiffs = new Float64Array(ats.length);
    for (let p = 0; p < k; p++) {
      const longRow = legRateRows[2 * p]!;
      const shortRow = legRateRows[2 * p + 1]!;
      const wp = weights[p]!;
      for (let i = 0; i < ats.length; i++) {
        const slot = slots[i]!;
        portLongAnns[i]! += wp * longRow[slot]!;
        portShortAnns[i]! += wp * shortRow[slot]!;
      }
    }
    for (let i = 0; i < ats.length; i++) portNetDiffs[i] = portShortAnns[i]! - portLongAnns[i]!;
    sampledStab = attachCurrentDirectionFlip(
      computePairStabilityFromArrays(
        ats,
        portLongAnns,
        portShortAnns,
        ats.length,
        window,
        currentWeightedNetAnn,
        { source: 'sampled', refBucketAt },
      ),
      currentWeightedNetAnn,
    );
    if (sampledStab?.sufficient) {
      const n = ats.length;
      sampledPairMeans = Array.from(pairSums, s => round6(s / n));
      const sortedDiffs = Float64Array.from(portNetDiffs);
      sortedDiffs.sort();
      iqrNetAnn = round6(Math.max(0, quantileSorted(sortedDiffs, 0.75) - quantileSorted(sortedDiffs, 0.25)));
      p10NetAnn = round6(quantileSorted(sortedDiffs, 0.10));
      if (n >= 2) {
        let worstPairStd = 0;
        pairStdAnn = new Array<number | null>(k);
        for (let p = 0; p < k; p++) {
          const longRow = legRateRows[2 * p]!;
          const shortRow = legRateRows[2 * p + 1]!;
          const meanP = pairSums[p]! / n;
          let sq = 0;
          for (let i = 0; i < n; i++) {
            const slot = slots[i]!;
            const delta = (shortRow[slot]! - longRow[slot]!) - meanP;
            sq += delta * delta;
          }
          const stdP = round6(Math.sqrt(sq / (n - 1)));
          pairStdAnn[p] = stdP;
          if (stdP > worstPairStd) worstPairStd = stdP;
        }
        maxPairStdAnn = round6(worstPairStd);
      }
    }
  }

  let basisUsed: FundingArbMetricBasis = 'current';
  let pairHistoryAnn: (number | null)[] = new Array<number | null>(k).fill(null);
  let pairHistorySource: FundingArbStabilitySource | null = null;

  if (allSettledAligned) {
    pairHistoryAnn = allSettledAligned;
    pairHistorySource = 'settled';
    if (query.paybackBasis === 'hist') basisUsed = 'settled';
  } else if (sampledPairMeans) {
    pairHistoryAnn = sampledPairMeans;
    pairHistorySource = 'sampled';
    if (query.paybackBasis === 'hist') basisUsed = 'hist';
  }

  let settledWeightedMean: number | null = null;
  if (allSettledAligned) {
    let acc = 0;
    for (let p = 0; p < k; p++) acc += weights[p]! * allSettledAligned[p]!;
    settledWeightedMean = round6(acc);
  }

  // PairSettledLookup 仅提供窗口累计年化标量而不含跨 K 对逐期结算序列；
  // 故 yield 历史均值优先使用 commonAsOf 对齐的 settled，而时间序列稳定度指标（source/grade/sufficient/均值/标准差/夏普/翻号）
  // 严格同源取自 2K 腿共同 15m 采样序列 sampledStab，绝不跨源混算或对短样本伪造 medium 评级（L230 / P1-1）。
  const stabSource: FundingArbStabilitySource | null = sampledStab ? 'sampled' : null;
  const meanNetAnn = sampledStab ? sampledStab.meanDiff : null;
  const stdNetAnn = sampledStab?.stdDiff ?? null;
  const sharpeRatio = meanNetAnn !== null && stdNetAnn !== null && stdNetAnn > 1e-6
    ? round2(Math.max(-20, Math.min(20, meanNetAnn / stdNetAnn)))
    : null;

  const grade: FundingArbStabilityGrade = sampledStab?.grade ?? 'insufficient';
  const sufficient = Boolean(sampledStab?.sufficient);
  let directionFlipped = Boolean(sampledStab?.directionFlipped);
  if (allSettledAligned && settledWeightedMean !== null) {
    if (
      (settledWeightedMean >= FUNDING_ARB_FLIP_DEADBAND_ABS && currentWeightedNetAnn <= -FUNDING_ARB_FLIP_DEADBAND_ABS)
      || (settledWeightedMean <= -FUNDING_ARB_FLIP_DEADBAND_ABS && currentWeightedNetAnn >= FUNDING_ARB_FLIP_DEADBAND_ABS)
    ) {
      directionFlipped = true;
    }
  }

  return {
    basisUsed,
    pairHistoryAnn,
    pairStdAnn,
    pairHistorySource,
    stability: {
      window,
      source: stabSource,
      grade,
      sufficient,
      samples: sampledStab?.samples ?? 0,
      spanHours: sampledStab?.spanHours ?? 0,
      meanNetAnn,
      stdNetAnn,
      iqrNetAnn,
      p10NetAnn,
      maxPairStdAnn,
      sharpeRatio,
      sameDirPct: sampledStab?.sameDirPct ?? null,
      flips: sampledStab?.flips ?? 0,
      directionFlipped,
      minIntraVenueCorr: round4(minIntraVenueCorr),
      avgIntraVenueCorr: round4(avgIntraVenueCorr),
      returnSamples: tupleCov.commonSamples,
    },
  };
}

/**
 * 给定拓扑与共同时间点 PSD 协方差矩阵，求解最优单边配比权重 w ∈ [minShare, maxShare]^K（∑ w = 1），
 * 压降每个参与交易所的 1d 保证金波动并最大化保证金净年化 ROE。
 */
function optimizeAndEvaluateProposal(
  proposal: TopologyProposal,
  universe: CategoryReturnUniverse,
  assetCaps: readonly AssetCapacityProfile[],
  cxCtx: CrossExBenchmarkContext,
  query: MultiLegSolveQuery,
  anchorAssetIdx: number | null,
  diagnostics: MultiLegSolverDiagnostics,
  options: MultiLegSolverOptions,
  evalCache: CategoryEvalCache,
): MultiLegCandidateRow | null {
  const { edges, venues, legCount, pairCount, topology, topologyLabel } = proposal;
  const k = edges.length;
  const eCount = venues.length;

  const assetIndices = new Array<number>(k);
  for (let p = 0; p < k; p++) assetIndices[p] = edges[p]!.assetIdx;

  const tupleCov = evalCache.getTupleCov(assetIndices);
  if (!tupleCov) return null;

  const { cov, corr, dailyVol } = tupleCov;

  // 构建场所-标的符号矩阵 signMat[e * k + p] ∈ {+1, -1, 0} 与逐腿杠杆/MMR 数组
  const venueIdxMap = new Map<FundingArbVenueId, number>();
  for (let e = 0; e < eCount; e++) venueIdxMap.set(venues[e]!, e);

  const signMat = new Int8Array(eCount * k);
  const invLevMat = new Float64Array(eCount * k);
  const mmrMat = new Float64Array(eCount * k);
  const venueLongCounts = new Uint8Array(eCount);
  const venueShortCounts = new Uint8Array(eCount);

  for (let p = 0; p < k; p++) {
    const edge = edges[p]!;
    const le = venueIdxMap.get(edge.longVenue);
    const se = venueIdxMap.get(edge.shortVenue);
    if (le === undefined || se === undefined || le === se) return null;
    signMat[le * k + p] = 1;
    invLevMat[le * k + p] = 1 / edge.longEffMaxLev;
    mmrMat[le * k + p] = edge.longMmr;
    venueLongCounts[le]++;

    signMat[se * k + p] = -1;
    invLevMat[se * k + p] = 1 / edge.shortEffMaxLev;
    mmrMat[se * k + p] = edge.shortMmr;
    venueShortCounts[se]++;
  }

  // 硬不变量复核：每一个参与交易所内部必须同时含多腿与空腿，且所内多空标的在共同时间点上具备正相关
  const venueMinCorr = new Float64Array(eCount);
  let globalMinIntraCorr = 1;
  let sumIntraCorr = 0;
  let countIntraCorr = 0;

  for (let e = 0; e < eCount; e++) {
    if (venueLongCounts[e]! === 0 || venueShortCounts[e]! === 0) return null;
    let vMinC = 1;
    for (let p = 0; p < k; p++) {
      if (signMat[e * k + p] !== 1) continue;
      for (let q = 0; q < k; q++) {
        if (signMat[e * k + q] !== -1) continue;
        const c = corr[p * k + q]!;
        if (c < vMinC) vMinC = c;
        sumIntraCorr += c;
        countIntraCorr++;
      }
    }
    if (vMinC < MIN_INTRA_VENUE_HEDGE_CORR) {
      diagnostics.prunedByCorrelation++;
      return null;
    }
    venueMinCorr[e] = vMinC;
    if (vMinC < globalMinIntraCorr) globalMinIntraCorr = vMinC;
  }
  const avgIntraVenueCorr = countIntraCorr > 0 ? sumIntraCorr / countIntraCorr : 0;

  const { minShare: baseMinShare, maxShare } = pairShareBounds(pairCount);
  const bufferFactor = 1 + query.bufferPct / 100;
  const safetySigma = query.safetySigma;
  // 即便用户将 minVolReductionPct 调至 0，仍严格要求 σ_e < σ_{e,raw}（至少 0.1% 严格减震，满足 D1 硬不变量）
  const minVolRedRatio = Math.max(0.001, query.minVolReductionPct / 100);
  const meetsLegFloor = (weight: number, req: number): boolean =>
    query.capitalUsd / req * weight + 1e-6 >= query.minLegUsd;
  // 两个情景内各自汇总全组合再取低值，保留不同对之间的互补。缺成本只估观察权重。
  const settledRates = alignedSettledRates(edges, query, options.lookupSettled);
  const samples = commonRateSamples(edges, universe, evalCache);
  const historyRates = query.paybackBasis === 'hist' ? settledRates ?? sampledAllocationRates(samples, universe) : null;
  const compareLive = historyRates !== null && edges.every(edge => edge.costComplete);
  const pairNetCarryPreview = new Float64Array(k);
  for (let p = 0; p < k; p++) {
    const edge = edges[p]!;
    const rate = historyRates?.[p] ?? edge.currentNetAnn;
    pairNetCarryPreview[p] = rate - (edge.wearBps === null ? 0.12 : edge.wearBps / 10_000 * (8760 / query.holdingHours));
  }

  const weights = new Float64Array(k);

  if (k === 2) {
    // 4 腿双所：闭合解析最小方差权重 + 风险平价权重 + 1D 精细网格搜索，精确求得可行域内最高风险调整 ROE 解
    const c00 = cov[0]!;
    const c11 = cov[3]!;
    const c01 = cov[1]!;
    const denom = c00 + c11 + 2 * c01;
    const w0MinVar = denom > 0 ? Math.max(baseMinShare, Math.min(maxShare, (c11 + c01) / denom)) : 0.5;
    const w0VolParity = Math.max(
      baseMinShare,
      Math.min(maxShare, dailyVol[1]! / (dailyVol[0]! + dailyVol[1]!)),
    );

    const gridPoints = new Float64Array(21);
    gridPoints[0] = w0MinVar;
    gridPoints[1] = w0VolParity;
    gridPoints[2] = 0.5;
    for (let g = 0; g < 18; g++) {
      gridPoints[3 + g] = baseMinShare + ((maxShare - baseMinShare) * g) / 17;
    }

    let bestObj = -Infinity;
    let bestW0 = -1;
    let passedVolReduction = false;
    for (let gi = 0; gi < gridPoints.length; gi++) {
      const w0 = gridPoints[gi]!;
      const w1 = 1 - w0;
      const variance = w0 * w0 * c00 + w1 * w1 * c11 - 2 * w0 * w1 * c01;
      const sig = Math.sqrt(Math.max(0, variance));
      const rawSig = w0 * dailyVol[0]! + w1 * dailyVol[1]!;
      if (rawSig <= 0) continue;
      const volRed = 1 - sig / rawSig;
      if (volRed < minVolRedRatio) continue;
      passedVolReduction = true;
      if (w0 * (historyRates?.[0] ?? edges[0]!.currentNetAnn) + w1 * (historyRates?.[1] ?? edges[1]!.currentNetAnn) <= 0) continue;

      let totalReqUnit = 0;
      for (let e = 0; e < eCount; e++) {
        const mm = w0 * mmrMat[e * 2]! + w1 * mmrMat[e * 2 + 1]!;
        const im = w0 * invLevMat[e * 2]! + w1 * invLevMat[e * 2 + 1]!;
        totalReqUnit += Math.max(mm + safetySigma * sig, im * bufferFactor);
      }
      if (!meetsLegFloor(Math.min(w0, w1), totalReqUnit)) continue;
      const previewCarry = w0 * pairNetCarryPreview[0]! + w1 * pairNetCarryPreview[1]!;
      const netCarry = compareLive
        ? Math.min(previewCarry, w0 * edges[0]!.currentNetAfterWearAnn + w1 * edges[1]!.currentNetAfterWearAnn)
        : previewCarry;
      const obj = netCarry / totalReqUnit + 0.08 * volRed;
      if (obj > bestObj) {
        bestObj = obj;
        bestW0 = w0;
      }
    }

    if (bestW0 < 0) {
      if (!passedVolReduction) diagnostics.prunedByVolReduction++;
      return null;
    }
    weights[0] = bestW0;
    weights[1] = 1 - bestW0;
  } else {
    // 6 / 8 腿：Float64Array O(1) 协方差乘积增量投影坐标优化（参考 fundingbook/solver.ts）
    for (let p = 0; p < k; p++) weights[p] = 1 / dailyVol[p]!;
    projectSimplexBounded(weights, baseMinShare, maxShare);

    const u = new Float64Array(eCount * k);
    const varArr = new Float64Array(eCount);
    const rawSigArr = new Float64Array(eCount);
    const mmArr = new Float64Array(eCount);
    const imArr = new Float64Array(eCount);
    const reqArr = new Float64Array(eCount);
    const volRedArr = new Float64Array(eCount);
    let totalReqUnit = 0;
    let worstVolRed = 1;
    let netCarryUnit = 0;
    let liveCarryUnit = 0;

    const syncState = (): void => {
      totalReqUnit = 0;
      worstVolRed = 1;
      netCarryUnit = 0;
      liveCarryUnit = 0;
      for (let p = 0; p < k; p++) {
        netCarryUnit += weights[p]! * pairNetCarryPreview[p]!;
        liveCarryUnit += weights[p]! * edges[p]!.currentNetAfterWearAnn;
      }

      for (let e = 0; e < eCount; e++) {
        const base = e * k;
        for (let m = 0; m < k; m++) u[base + m] = 0;
        let rawSig = 0;
        let mm = 0;
        let im = 0;
        for (let p = 0; p < k; p++) {
          const s = signMat[base + p]!;
          if (s === 0) continue;
          const wp = weights[p]!;
          const xp = s * wp;
          rawSig += wp * dailyVol[p]!;
          mm += wp * mmrMat[base + p]!;
          im += wp * invLevMat[base + p]!;
          const covOff = p * k;
          for (let m = 0; m < k; m++) u[base + m] += xp * cov[covOff + m]!;
        }
        let variance = 0;
        for (let p = 0; p < k; p++) {
          const s = signMat[base + p]!;
          if (s !== 0) variance += (s * weights[p]!) * u[base + p]!;
        }
        const sig = Math.sqrt(Math.max(0, variance));
        const volRed = rawSig > 0 ? 1 - sig / rawSig : 0;
        const req = Math.max(mm + safetySigma * sig, im * bufferFactor);
        varArr[e] = variance;
        rawSigArr[e] = rawSig;
        mmArr[e] = mm;
        imArr[e] = im;
        reqArr[e] = req;
        volRedArr[e] = volRed;
        totalReqUnit += req;
        if (volRed < worstVolRed) worstVolRed = volRed;
      }
    };

    const nextVar = new Float64Array(eCount);
    const nextRawSig = new Float64Array(eCount);
    const nextMm = new Float64Array(eCount);
    const nextIm = new Float64Array(eCount);
    const nextReq = new Float64Array(eCount);
    const nextVolRed = new Float64Array(eCount);

    const runCoordinateAscent = (phase: 'feasibility' | 'roe'): void => {
      for (let step = 0.12; step >= 0.0075; step *= 0.5) {
        let stepMoved = false;
        for (let sweep = 0; sweep < 12; sweep++) {
          let moved = false;
          for (let p = 0; p < k; p++) {
            for (let q = 0; q < k; q++) {
              if (p === q) continue;
              const maxDelta = Math.min(step, maxShare - weights[p]!, weights[q]! - baseMinShare);
              if (maxDelta < 1e-4) continue;
              const delta = maxDelta;

              let candTotalReq = 0;
              let candWorstVolRed = 1;
              const cpp = cov[p * k + p]!;
              const cqq = cov[q * k + q]!;
              const cpq = cov[p * k + q]!;

              for (let e = 0; e < eCount; e++) {
                const base = e * k;
                const sp = signMat[base + p]!;
                const sq = signMat[base + q]!;
                if (sp === 0 && sq === 0) {
                  nextVar[e] = varArr[e]!;
                  nextRawSig[e] = rawSigArr[e]!;
                  nextMm[e] = mmArr[e]!;
                  nextIm[e] = imArr[e]!;
                  nextReq[e] = reqArr[e]!;
                  nextVolRed[e] = volRedArr[e]!;
                } else {
                  const dxp = sp * delta;
                  const dxq = -sq * delta;
                  const vNew = varArr[e]!
                    + 2 * dxp * u[base + p]!
                    + 2 * dxq * u[base + q]!
                    + dxp * dxp * cpp
                    + dxq * dxq * cqq
                    + 2 * dxp * dxq * cpq;
                  const rSigNew = rawSigArr[e]!
                    + (sp !== 0 ? delta * dailyVol[p]! : 0)
                    - (sq !== 0 ? delta * dailyVol[q]! : 0);
                  const mmNew = mmArr[e]!
                    + (sp !== 0 ? delta * mmrMat[base + p]! : 0)
                    - (sq !== 0 ? delta * mmrMat[base + q]! : 0);
                  const imNew = imArr[e]!
                    + (sp !== 0 ? delta * invLevMat[base + p]! : 0)
                    - (sq !== 0 ? delta * invLevMat[base + q]! : 0);
                  const sigNew = Math.sqrt(Math.max(0, vNew));
                  const vrNew = rSigNew > 0 ? 1 - sigNew / rSigNew : 0;
                  const rqNew = Math.max(mmNew + safetySigma * sigNew, imNew * bufferFactor);

                  nextVar[e] = vNew;
                  nextRawSig[e] = rSigNew;
                  nextMm[e] = mmNew;
                  nextIm[e] = imNew;
                  nextReq[e] = rqNew;
                  nextVolRed[e] = vrNew;
                }
                candTotalReq += nextReq[e]!;
                if (nextVolRed[e]! < candWorstVolRed) candWorstVolRed = nextVolRed[e]!;
              }

              // 保证金需求随权重变化，未调仓的腿也可能跌破名义额下限。
              if (!meetsLegFloor(baseMinShare, candTotalReq)) {
                let minWeight = Math.min(weights[p]! + delta, weights[q]! - delta);
                for (let m = 0; m < k; m++) {
                  if (m !== p && m !== q) minWeight = Math.min(minWeight, weights[m]!);
                }
                if (!meetsLegFloor(minWeight, candTotalReq)) continue;
              }
              const candNetCarry = netCarryUnit + delta * (pairNetCarryPreview[p]! - pairNetCarryPreview[q]!);
              const candLiveCarry = liveCarryUnit + delta * (edges[p]!.currentNetAfterWearAnn - edges[q]!.currentNetAfterWearAnn);
              let accept = false;
              if (phase === 'feasibility') {
                const curScore = worstVolRed - 0.12 * totalReqUnit;
                const candScore = candWorstVolRed - 0.12 * candTotalReq;
                accept = candScore > curScore + 1e-6;
              } else if (candWorstVolRed >= minVolRedRatio) {
                const curCarry = compareLive ? Math.min(netCarryUnit, liveCarryUnit) : netCarryUnit;
                const candCarry = compareLive ? Math.min(candNetCarry, candLiveCarry) : candNetCarry;
                const curScore = curCarry / totalReqUnit + 0.08 * worstVolRed;
                const candScore = candCarry / candTotalReq + 0.08 * candWorstVolRed;
                accept = candScore > curScore + 1e-6;
              }

              if (accept) {
                weights[p] += delta;
                weights[q] -= delta;
                netCarryUnit = candNetCarry;
                liveCarryUnit = candLiveCarry;
                totalReqUnit = candTotalReq;
                worstVolRed = candWorstVolRed;
                const pCov = p * k;
                const qCov = q * k;
                for (let e = 0; e < eCount; e++) {
                  const base = e * k;
                  const dxp = signMat[base + p]! * delta;
                  const dxq = -signMat[base + q]! * delta;
                  if (dxp !== 0 || dxq !== 0) {
                    for (let m = 0; m < k; m++) {
                      u[base + m] += dxp * cov[pCov + m]! + dxq * cov[qCov + m]!;
                    }
                  }
                  varArr[e] = nextVar[e]!;
                  rawSigArr[e] = nextRawSig[e]!;
                  mmArr[e] = nextMm[e]!;
                  imArr[e] = nextIm[e]!;
                  reqArr[e] = nextReq[e]!;
                  volRedArr[e] = nextVolRed[e]!;
                }
                moved = true;
                stepMoved = true;
              }
            }
          }
          if (!moved) break;
        }
        if (stepMoved) syncState();
      }
    };

    syncState();
    if (!meetsLegFloor(Math.min(...weights), totalReqUnit)) {
      weights.fill(1 / k);
      syncState();
    }
    runCoordinateAscent('feasibility');
    if (worstVolRed < minVolRedRatio) {
      diagnostics.prunedByVolReduction++;
      return null;
    }
    runCoordinateAscent('roe');
    syncState();
    if (worstVolRed < minVolRedRatio) {
      diagnostics.prunedByVolReduction++;
      return null;
    }
  }

  // 全量精确重算单位权重风险并按目标本金 capitalUsd 一阶齐次放缩
  const unitRawVol = new Float64Array(eCount);
  const unitHedgedVol = new Float64Array(eCount);
  const unitMm = new Float64Array(eCount);
  const unitIm = new Float64Array(eCount);
  const unitReq = new Float64Array(eCount);
  const unitBaselineReq = new Float64Array(eCount);
  let unitTotalReq = 0;
  let unitTotalBaselineReq = 0;
  let worstVolReductionRatio = 1;
  let sumVolReductionRatio = 0;

  for (let e = 0; e < eCount; e++) {
    const base = e * k;
    let rawV = 0;
    let mm = 0;
    let im = 0;
    let baseReq = 0;
    let variance = 0;

    for (let p = 0; p < k; p++) {
      const s = signMat[base + p]!;
      if (s === 0) continue;
      const wp = weights[p]!;
      const sigP = wp * dailyVol[p]!;
      const mmP = wp * mmrMat[base + p]!;
      const imP = wp * invLevMat[base + p]!;
      rawV += sigP;
      mm += mmP;
      im += imP;
      baseReq += Math.max(mmP + safetySigma * sigP, imP * bufferFactor);

      const xp = s * wp;
      for (let q = 0; q < k; q++) {
        const sq = signMat[base + q]!;
        if (sq !== 0) variance += xp * (sq * weights[q]!) * cov[p * k + q]!;
      }
    }

    const hedgedV = Math.sqrt(Math.max(0, variance));
    if (rawV <= 0 || hedgedV >= rawV) {
      diagnostics.prunedByVolReduction++;
      return null;
    }
    const volRed = 1 - hedgedV / rawV;
    if (volRed < minVolRedRatio - 1e-6) {
      diagnostics.prunedByVolReduction++;
      return null;
    }
    const req = Math.max(mm + safetySigma * hedgedV, im * bufferFactor);

    unitRawVol[e] = rawV;
    unitHedgedVol[e] = hedgedV;
    unitMm[e] = mm;
    unitIm[e] = im;
    unitReq[e] = req;
    unitBaselineReq[e] = baseReq;
    unitTotalReq += req;
    unitTotalBaselineReq += baseReq;
    sumVolReductionRatio += volRed;
    if (volRed < worstVolReductionRatio) worstVolReductionRatio = volRed;
  }

  if (unitTotalReq <= 0 || !Number.isFinite(unitTotalReq)) return null;

  const singleSideNotionalUsd = query.capitalUsd / unitTotalReq;

  // 检查每腿最低名义额约束
  for (let p = 0; p < k; p++) {
    if (!meetsLegFloor(weights[p]!, unitTotalReq)) {
      return null;
    }
  }

  // 计算实时加权毛费差并执行 L230 同源历史与稳定度评估
  let grossCurrentAnnRaw = 0;
  for (let p = 0; p < k; p++) grossCurrentAnnRaw += weights[p]! * edges[p]!.currentNetAnn;
  const grossCurrentAnn = round6(grossCurrentAnnRaw);

  const historyEval = evaluatePortfolioHistoryAndStability(
    edges,
    weights,
    tupleCov,
    universe,
    query,
    globalMinIntraCorr,
    avgIntraVenueCorr,
    grossCurrentAnn,
    settledRates,
    samples,
  );

  let grossHistoryAnn: number | null = null;
  if (historyEval.pairHistorySource !== null) {
    let hSum = 0;
    let allHasHist = true;
    for (let p = 0; p < k; p++) {
      const ph = historyEval.pairHistoryAnn[p]!;
      if (ph === null) {
        allHasHist = false;
        break;
      }
      hSum += weights[p]! * ph;
    }
    if (allHasHist) grossHistoryAnn = round6(hSum);
  }

  const grossConservativeAnn = grossHistoryAnn !== null
    ? Math.min(grossCurrentAnn, grossHistoryAnn)
    : grossCurrentAnn;

  const effectiveGrossAnn = historyEval.basisUsed === 'current' || grossHistoryAnn === null
    ? grossCurrentAnn
    : grossHistoryAnn;

  // 整体组合生效毛费差必须严格为正（护盾腿可略负，但组合总体必须净收息）
  if (effectiveGrossAnn <= 0 || grossCurrentAnn <= -0.02) return null;

  // 汇总磨损（任一腿缺失点差或费率时严格置 costComplete = false 且所有依赖成本的净指标为 null，绝不当 0！）
  let costComplete = true;
  const missingNotes: string[] = [];
  let spreadBpsAcc = 0;
  let feeBpsAcc = 0;
  let slipBpsAcc = 0;

  for (let p = 0; p < k; p++) {
    const edge = edges[p]!;
    if (!edge.costComplete || edge.wearBps === null) {
      costComplete = false;
      if (edge.missingCostNote) missingNotes.push(`${edge.symbol}: ${edge.missingCostNote}`);
    } else if (query.execMode === 'taker') {
      const wp = weights[p]!;
      spreadBpsAcc += wp * (edge.longSpreadBps! + edge.shortSpreadBps!);
      feeBpsAcc += wp * 2 * (edge.longFeeBps! + edge.shortFeeBps!);
      slipBpsAcc += wp * query.slippageBps;
    }
  }

  const requiredMarginUsd = round2(unitTotalReq * singleSideNotionalUsd);
  const baselineMarginUsd = round2(unitTotalBaselineReq * singleSideNotionalUsd);
  const marginSavedUsd = round2(Math.max(0, baselineMarginUsd - requiredMarginUsd));
  const marginSavedPct = baselineMarginUsd > 0
    ? round2(Math.max(0, ((baselineMarginUsd - requiredMarginUsd) / baselineMarginUsd) * 100))
    : 0;

  const totalSpreadBps = costComplete ? round2(spreadBpsAcc) : null;
  const totalFeeBps = costComplete ? round2(feeBpsAcc) : null;
  const totalSlippageBps = costComplete ? round2(query.execMode === 'maker' ? 0 : slipBpsAcc) : null;

  let totalWearUsdRaw = 0;
  for (let p = 0; p < k; p++) {
    if (costComplete && edges[p]!.wearBps !== null) {
      totalWearUsdRaw += (singleSideNotionalUsd * weights[p]! * edges[p]!.wearBps!) / 10_000;
    }
  }
  const totalWearBps = costComplete
    ? round2((totalWearUsdRaw / singleSideNotionalUsd) * 10_000)
    : null;
  const totalWearUsd = costComplete ? round2(totalWearUsdRaw) : null;

  const paybackHoursRaw = costComplete && totalWearBps !== null && effectiveGrossAnn > 0
    ? (totalWearBps === 0 ? 0 : (totalWearBps / 10_000) / (effectiveGrossAnn / 8760))
    : null;
  const paybackHours = paybackHoursRaw !== null && Number.isFinite(paybackHoursRaw)
    ? round2(paybackHoursRaw)
    : null;
  const paybackDays = paybackHoursRaw !== null && Number.isFinite(paybackHoursRaw)
    ? round2(paybackHoursRaw / 24)
    : null;

  const grossFundingUsdRaw = singleSideNotionalUsd * effectiveGrossAnn * (query.holdingHours / 8760);
  const grossFundingUsd = round2(grossFundingUsdRaw);
  const expectedNetUsdRaw = costComplete ? grossFundingUsdRaw - totalWearUsdRaw : null;
  const expectedNetUsd = expectedNetUsdRaw !== null ? round2(expectedNetUsdRaw) : null;
  const conservativeNetUsd = costComplete && grossHistoryAnn !== null
    ? round2(singleSideNotionalUsd * grossConservativeAnn * (query.holdingHours / 8760) - totalWearUsdRaw)
    : null;

  const marginDenom = unitTotalReq * singleSideNotionalUsd;
  const grossRoeAnn = round6((singleSideNotionalUsd * effectiveGrossAnn) / marginDenom);
  const netRoeAnn = expectedNetUsdRaw !== null
    ? round6((expectedNetUsdRaw / marginDenom) * (8760 / query.holdingHours))
    : null;
  const holdingReturnPct = expectedNetUsdRaw !== null
    ? round4((expectedNetUsdRaw / marginDenom) * 100)
    : null;

  const pairNotionals = new Float64Array(k);
  let roundedSingleSideSum = 0;
  for (let p = 0; p < k; p++) {
    const pn = round2(singleSideNotionalUsd * weights[p]!);
    pairNotionals[p] = pn;
    roundedSingleSideSum += pn;
  }
  const alignedSingleSideNotionalUsd = round2(roundedSingleSideSum);
  const alignedGrossNotionalUsd = round2(2 * alignedSingleSideNotionalUsd);

  // 组装单所保证金压力与配资建议表（确保各腿名义额与单所多空汇总零分钱舍入误差）
  const venueBreakdown: MultiLegVenueRiskBreakdown[] = new Array(eCount);
  let minVenueSafetySigma = Infinity;
  let maxVenueStress3SigmaPct = 0;

  for (let e = 0; e < eCount; e++) {
    const venue = venues[e]!;
    const base = e * k;
    const longLegs: MultiLegVenuePositionItem[] = [];
    const shortLegs: MultiLegVenuePositionItem[] = [];
    let longGross = 0;
    let shortGross = 0;

    for (let p = 0; p < k; p++) {
      const s = signMat[base + p]!;
      if (s === 0) continue;
      const edge = edges[p]!;
      const wp = weights[p]!;
      const legNotional = pairNotionals[p]!;
      if (s === 1) {
        longGross += legNotional;
        longLegs.push({
          assetKey: edge.assetKey,
          symbol: edge.symbol,
          contractSymbol: edge.longLeg.contractSymbol,
          quoteCurrency: edge.longLeg.quoteCurrency,
          side: 'long',
          notionalUsd: legNotional,
          pairWeightPct: round2(wp * 100),
          annualized: edge.longAnn,
          carryContributionAnn: round6(-edge.longAnn),
          dailyVol: round4(dailyVol[p]!),
          effectiveMaxLeverage: round2(edge.longEffMaxLev),
          mmr: round4(edge.longMmr),
        });
      } else {
        shortGross += legNotional;
        shortLegs.push({
          assetKey: edge.assetKey,
          symbol: edge.symbol,
          contractSymbol: edge.shortLeg.contractSymbol,
          quoteCurrency: edge.shortLeg.quoteCurrency,
          side: 'short',
          notionalUsd: legNotional,
          pairWeightPct: round2(wp * 100),
          annualized: edge.shortAnn,
          carryContributionAnn: round6(edge.shortAnn),
          dailyVol: round4(dailyVol[p]!),
          effectiveMaxLeverage: round2(edge.shortEffMaxLev),
          mmr: round4(edge.shortMmr),
        });
      }
    }

    const vGross = longGross + shortGross;
    const vRawVol = unitRawVol[e]! * singleSideNotionalUsd;
    const vHedgedVol = unitHedgedVol[e]! * singleSideNotionalUsd;
    const vVolRedPct = round2((1 - vHedgedVol / vRawVol) * 100);
    const vMm = unitMm[e]! * singleSideNotionalUsd;
    const vIm = unitIm[e]! * singleSideNotionalUsd;
    const vReq = unitReq[e]! * singleSideNotionalUsd;
    const vBaseReq = unitBaselineReq[e]! * singleSideNotionalUsd;
    const vSharePct = (unitReq[e]! / unitTotalReq) * 100;
    const vSafetyMult = vHedgedVol > 0 ? (vReq - vMm) / vHedgedVol : safetySigma;
    const vStress3 = 3 * vHedgedVol;
    const vStress3Pct = vReq > 0 ? (vStress3 / vReq) * 100 : 0;

    if (vSafetyMult < minVenueSafetySigma) minVenueSafetySigma = vSafetyMult;
    if (vStress3Pct > maxVenueStress3SigmaPct) maxVenueStress3SigmaPct = vStress3Pct;

    venueBreakdown[e] = {
      venue,
      venueName: venueDisplayName(venue),
      longLegs,
      shortLegs,
      longGrossUsd: round2(longGross),
      shortGrossUsd: round2(shortGross),
      netExposureUsd: round2(longGross - shortGross),
      grossNotionalUsd: round2(vGross),
      rawDailyVolUsd: round2(vRawVol),
      hedgedDailyVolUsd: round2(vHedgedVol),
      volReductionPct: vVolRedPct,
      maintenanceMarginUsd: round2(vMm),
      initialMarginUsd: round2(vIm),
      requiredMarginUsd: round2(vReq),
      baselineMarginUsd: round2(vBaseReq),
      recommendedMarginUsd: round2(query.capitalUsd * (unitReq[e]! / unitTotalReq)),
      marginSharePct: round2(vSharePct),
      venueEffectiveLeverage: round2(vGross / vReq),
      safetySigmaMultiple: round2(vSafetyMult),
      stress3SigmaUsd: round2(vStress3),
      stress3SigmaPctOfMargin: round2(vStress3Pct),
      minIntraVenueCorr: round4(venueMinCorr[e]!),
    };
  }

  // 组装逐标的跨所对拆解表（兼容 NativeJumpInput），同时聚合 CrossEx 同口径杠杆基准与容量/抗 ADL 指标
  let maxPairEffAnn = -Infinity;
  for (let p = 0; p < k; p++) {
    const pHist = historyEval.pairHistoryAnn[p]!;
    const pEff = historyEval.basisUsed === 'current' || pHist === null ? edges[p]!.currentNetAnn : pHist;
    if (pEff > maxPairEffAnn) maxPairEffAnn = pEff;
  }

  let worstAssetTier: MultiLegAssetTier = 'bluechip';
  let allPairsHaveRank = true;
  let maxMarketCapRankVal = 0;
  let oiFallbackUsed = false;
  let allPairsHaveFdv = true;
  let minFdvVal = Infinity;
  let weightedLogFdvSum = 0;
  let weightedLogFdvWeight = 0;
  let bottleneckOiVal = Infinity;
  let allLegsHaveOi = true;
  let minAssetTotalOiVal = Infinity;
  let hasAllAssetTotalOi = true;
  let bottleneckVolVal = Infinity;
  let allLegsHaveVol = true;
  let maxNotionalToOiPctVal = 0;
  let allLegsHaveOiOrTotalEstimate = true;
  let maxLegSpreadBpsVal = 0;
  let hasAllLegSpreads = true;
  let maxAbsLegAnn = 0;
  let maxPairDailyVol = 0;

  let cxCoveredCount = 0;
  let cxCoveredWeight = 0;
  let cxCoveredUnitReq = 0;

  const pairs: MultiLegPairBreakdown[] = new Array(k);
  const pairFallbackFdvScores = new Float64Array(k);

  for (let p = 0; p < k; p++) {
    const edge = edges[p]!;
    const wp = weights[p]!;
    const pNotional = pairNotionals[p]!;
    const pHist = historyEval.pairHistoryAnn[p]!;
    const pEff = historyEval.basisUsed === 'current' || pHist === null ? edge.currentNetAnn : pHist;
    const dualPos = isDualPositivePair(edge.longVenue, edge.shortVenue, edge.longAnn, edge.shortAnn);
    const role: MultiLegPairRole = dualPos && pEff > 0
      ? 'dual_positive'
      : (pEff <= 0.02 || pEff < maxPairEffAnn * 0.25)
        ? 'margin_shield'
        : 'primary_carry';

    const capProf = assetCaps[edge.assetIdx]!;
    if (capProf.marketCapRank !== null) {
      if (capProf.marketCapRank > maxMarketCapRankVal) maxMarketCapRankVal = capProf.marketCapRank;
    } else {
      allPairsHaveRank = false;
    }
    if (ASSET_TIER_RANK[capProf.tier] < ASSET_TIER_RANK[worstAssetTier]) {
      worstAssetTier = capProf.tier;
    }
    if (capProf.effectiveValUsd !== null) {
      if (capProf.effectiveValUsd < minFdvVal) minFdvVal = capProf.effectiveValUsd;
      weightedLogFdvSum += wp * Math.log(capProf.effectiveValUsd);
      weightedLogFdvWeight += wp;
      pairFallbackFdvScores[p] = normalizeFdvLogScore(capProf.effectiveValUsd);
    } else {
      allPairsHaveFdv = false;
      pairFallbackFdvScores[p] = capProf.tier === 'bluechip'
        ? 0.86
        : capProf.tier === 'large'
          ? 0.66
          : capProf.tier === 'mid'
            ? 0.42
            : 0.12;
    }

    if (capProf.totalOiUsd !== null) {
      if (capProf.totalOiUsd < minAssetTotalOiVal) minAssetTotalOiVal = capProf.totalOiUsd;
    } else {
      hasAllAssetTotalOi = false;
    }

    const longLiq = options.lookupLegLiquidity?.(edge.longLeg) ?? null;
    const shortLiq = options.lookupLegLiquidity?.(edge.shortLeg) ?? null;
    const longOi = posFinite(longLiq?.openInterestUsd) ?? (edge.longLeg.venue === 'variational' ? posFinite(edge.longLeg.openInterestUsd) : null);
    const shortOi = posFinite(shortLiq?.openInterestUsd) ?? (edge.shortLeg.venue === 'variational' ? posFinite(edge.shortLeg.openInterestUsd) : null);
    const longVol = posFinite(longLiq?.volume24hUsd) ?? (edge.longLeg.venue === 'variational' ? posFinite(edge.longLeg.volume24hUsd) : null);
    const shortVol = posFinite(shortLiq?.volume24hUsd) ?? (edge.shortLeg.venue === 'variational' ? posFinite(edge.shortLeg.volume24hUsd) : null);

    if (query.minLegOiUsd != null && query.minLegOiUsd > 0 && query.allowUnsupportedOiByVolume) {
      const lEval = evaluateLegLiquidity(
        { venue: edge.longVenue, volume24hUsd: longVol, openInterestUsd: longOi },
        { minVolume24hUsd: query.minLegVolume24hUsd, minOiUsd: query.minLegOiUsd, allowUnsupportedOiByVolume: true },
      );
      const sEval = evaluateLegLiquidity(
        { venue: edge.shortVenue, volume24hUsd: shortVol, openInterestUsd: shortOi },
        { minVolume24hUsd: query.minLegVolume24hUsd, minOiUsd: query.minLegOiUsd, allowUnsupportedOiByVolume: true },
      );
      if (lEval.passedByVolumeFallback || sEval.passedByVolumeFallback) oiFallbackUsed = true;
    }

    const conservativeEstVenueOi = capProf.totalOiUsd !== null
      ? capProf.totalOiUsd / Math.max(4, universe.profiles[edge.assetIdx]!.legs.length * 2)
      : null;

    if (longOi !== null) {
      if (longOi < bottleneckOiVal) bottleneckOiVal = longOi;
      const pct = (pNotional / longOi) * 100;
      if (pct > maxNotionalToOiPctVal) maxNotionalToOiPctVal = pct;
    } else {
      allLegsHaveOi = false;
      if (conservativeEstVenueOi !== null && conservativeEstVenueOi > 0) {
        const pct = (pNotional / conservativeEstVenueOi) * 100;
        if (pct > maxNotionalToOiPctVal) maxNotionalToOiPctVal = pct;
      } else {
        allLegsHaveOiOrTotalEstimate = false;
      }
    }

    if (shortOi !== null) {
      if (shortOi < bottleneckOiVal) bottleneckOiVal = shortOi;
      const pct = (pNotional / shortOi) * 100;
      if (pct > maxNotionalToOiPctVal) maxNotionalToOiPctVal = pct;
    } else {
      allLegsHaveOi = false;
      if (conservativeEstVenueOi !== null && conservativeEstVenueOi > 0) {
        const pct = (pNotional / conservativeEstVenueOi) * 100;
        if (pct > maxNotionalToOiPctVal) maxNotionalToOiPctVal = pct;
      } else {
        allLegsHaveOiOrTotalEstimate = false;
      }
    }

    if (longVol !== null) {
      if (longVol < bottleneckVolVal) bottleneckVolVal = longVol;
    } else {
      allLegsHaveVol = false;
    }
    if (shortVol !== null) {
      if (shortVol < bottleneckVolVal) bottleneckVolVal = shortVol;
    } else {
      allLegsHaveVol = false;
    }

    // 任一腿缺失单腿 OI / 成交额时严格置 null，禁止把已知长板腿当作单对木桶短板（与 liquidity.ts 口径一致）
    const minLegOiUsd = longOi !== null && shortOi !== null
      ? round2(Math.min(longOi, shortOi))
      : null;
    const minLegVolume24hUsd = longVol !== null && shortVol !== null
      ? round2(Math.min(longVol, shortVol))
      : null;

    const rawLongSpread = selectLegSpreadBps(edge.longLeg, query.varTier);
    const rawShortSpread = selectLegSpreadBps(edge.shortLeg, query.varTier);
    if (rawLongSpread === null || rawShortSpread === null) {
      hasAllLegSpreads = false;
    }
    if (rawLongSpread !== null && rawLongSpread > maxLegSpreadBpsVal) maxLegSpreadBpsVal = rawLongSpread;
    if (rawShortSpread !== null && rawShortSpread > maxLegSpreadBpsVal) maxLegSpreadBpsVal = rawShortSpread;

    const absL = Math.abs(edge.longAnn);
    const absS = Math.abs(edge.shortAnn);
    if (absL > maxAbsLegAnn) maxAbsLegAnn = absL;
    if (absS > maxAbsLegAnn) maxAbsLegAnn = absS;
    if (dailyVol[p]! > maxPairDailyVol) maxPairDailyVol = dailyVol[p]!;

    const cxBench = evaluatePairCrossExBenchmark(
      cxCtx,
      edge.assetIdx,
      edge.category,
      edge.symbol,
      edge.longVenue,
      edge.shortVenue,
      dailyVol[p]!,
      query,
      options,
    );
    if (cxBench.available && cxBench.unitReqCx !== null) {
      cxCoveredCount++;
      cxCoveredWeight += wp;
      cxCoveredUnitReq += wp * cxBench.unitReqCx;
    }

    pairs[p] = {
      assetKey: edge.assetKey,
      symbol: edge.symbol,
      category: edge.category,
      isAnchor: anchorAssetIdx !== null && edge.assetIdx === anchorAssetIdx,
      role,
      roleLabel: MULTI_LEG_PAIR_ROLE_LABELS[role],
      longVenue: edge.longVenue,
      longVenueName: venueDisplayName(edge.longVenue),
      shortVenue: edge.shortVenue,
      shortVenueName: venueDisplayName(edge.shortVenue),
      longSymbol: edge.longLeg.contractSymbol,
      shortSymbol: edge.shortLeg.contractSymbol,
      longQuoteCurrency: edge.longLeg.quoteCurrency,
      shortQuoteCurrency: edge.shortLeg.quoteCurrency,
      longScaled: edge.longLeg.scaled,
      shortScaled: edge.shortLeg.scaled,
      notionalUsd: round2(pNotional),
      weightSharePct: round2(wp * 100),
      longAnn: edge.longAnn,
      shortAnn: edge.shortAnn,
      netAnn: edge.currentNetAnn,
      historyMeanAnn: pHist,
      historySource: pHist !== null ? historyEval.pairHistorySource : null,
      effectiveAnn: round6(pEff),
      openSpreadBps: edge.openSpreadBps,
      closeSpreadBps: edge.closeSpreadBps,
      longSpreadBps: edge.longSpreadBps,
      shortSpreadBps: edge.shortSpreadBps,
      longFeeBps: edge.longFeeBps,
      shortFeeBps: edge.shortFeeBps,
      wearBps: edge.wearBps,
      wearUsd: edge.wearBps !== null ? round2((pNotional * edge.wearBps) / 10_000) : null,
      costComplete: edge.costComplete,
      missingCostNote: edge.missingCostNote,
      dailyVol: round4(dailyVol[p]!),
      marketCapRank: capProf.marketCapRank,
      fdvUsd: capProf.effectiveValUsd !== null ? round2(capProf.effectiveValUsd) : null,
      marketCapUsd: capProf.marketCapUsd !== null ? round2(capProf.marketCapUsd) : null,
      totalOiUsd: capProf.totalOiUsd !== null ? round2(capProf.totalOiUsd) : null,
      minLegOiUsd,
      minLegVolume24hUsd,
      pairStdAnn: historyEval.pairStdAnn[p] ?? null,
      crossExAvailable: cxBench.available,
      crossExEffectiveLeverage: cxBench.effectiveLeverage,
      crossExSupportCross: cxBench.supportCross,
    };
  }

  const effSingleLev = singleSideNotionalUsd / marginDenom;
  const worstVolRedPct = round2(worstVolReductionRatio * 100);
  const avgVolRedPct = round2((sumVolReductionRatio / eCount) * 100);

  let crossExMode: MultiLegCrossExMode = 'none';
  let crossExCoveragePct = 0;
  let crossExEffectiveLeverage: number | null = null;
  let vsCrossExRatio: number | null = null;
  let belowCrossEx = false;
  if (cxCoveredCount > 0 && cxCoveredUnitReq > 0) {
    crossExMode = cxCoveredCount === k ? 'full' : 'partial';
    crossExCoveragePct = round2(cxCoveredWeight * 100);
    const cxEffLevRaw = cxCoveredWeight / cxCoveredUnitReq;
    crossExEffectiveLeverage = round2(cxEffLevRaw);
    vsCrossExRatio = round2(effSingleLev / cxEffLevRaw);
    // L210 防跨档边界抖动：要求原生杠杆显著低于 CrossEx 基准（+0.05 绝对余量 & 0.98 比例余量）且 CrossEx 可覆盖 >=50% 权重
    belowCrossEx = crossExCoveragePct >= 50 && (effSingleLev + 0.05 < cxEffLevRaw * 0.98);
  }

  const minFdvUsd = allPairsHaveFdv && Number.isFinite(minFdvVal) ? round2(minFdvVal) : null;
  const weightedFdvUsd = weightedLogFdvWeight > 0
    ? round2(Math.exp(weightedLogFdvSum / weightedLogFdvWeight))
    : null;
  const bottleneckOiUsd = allLegsHaveOi && Number.isFinite(bottleneckOiVal) ? round2(bottleneckOiVal) : null;
  const minAssetTotalOiUsd = hasAllAssetTotalOi && Number.isFinite(minAssetTotalOiVal) ? round2(minAssetTotalOiVal) : null;
  const bottleneckVolume24hUsd = allLegsHaveVol && Number.isFinite(bottleneckVolVal) ? round2(bottleneckVolVal) : null;
  const maxNotionalToOiPct = allLegsHaveOiOrTotalEstimate ? round4(maxNotionalToOiPctVal) : null;
  const maxLegSpreadBps = hasAllLegSpreads || maxLegSpreadBpsVal > 0 ? round2(maxLegSpreadBpsVal) : null;

  // 抗 ADL 安全分（0–100）：惩罚单腿极端拥挤费率、高日波动、高持仓占 OI 比与宽点差薄盘口
  const crowdingPart = maxAbsLegAnn <= 0.30
    ? 35
    : 35 * Math.exp(-(maxAbsLegAnn - 0.30) / 0.85);
  const lowVolAdlPart = 30 * Math.exp(-Math.max(0, maxPairDailyVol - 0.025) / 0.065);
  const tierBasePart = worstAssetTier === 'bluechip'
    ? 10
    : worstAssetTier === 'large'
      ? 7.5
      : worstAssetTier === 'mid'
        ? 4.5
        : 1.5;
  const oiFootprintPart = maxNotionalToOiPct !== null
    ? 10 * Math.exp(-Math.max(0, maxNotionalToOiPct - 0.05) / 0.45)
    : (worstAssetTier === 'bluechip' ? 6.5 : worstAssetTier === 'large' ? 5.0 : worstAssetTier === 'mid' ? 3.0 : 1.5);
  const spreadAdlPart = hasAllLegSpreads && maxLegSpreadBps !== null
    ? 15 * Math.exp(-Math.max(0, maxLegSpreadBps - 2.0) / 12)
    : 2;
  const antiAdlScore = clamp100(crowdingPart + lowVolAdlPart + tierBasePart + oiFootprintPart + spreadAdlPart);
  const adlRiskLevel: MultiLegAdlRiskLevel = antiAdlScore >= 72
    ? 'low'
    : antiAdlScore >= 45
      ? 'medium'
      : 'high';

  let minFallbackFdvScore = 1;
  let weightedFallbackFdvScore = 0;
  for (let p = 0; p < k; p++) {
    const s = pairFallbackFdvScores[p]!;
    if (s < minFallbackFdvScore) minFallbackFdvScore = s;
    weightedFallbackFdvScore += weights[p]! * s;
  }

  const quality: MultiLegQualityMetrics = {
    assetTier: worstAssetTier,
    isBlueChip: worstAssetTier === 'bluechip',
    maxMarketCapRank: allPairsHaveRank && maxMarketCapRankVal > 0 ? maxMarketCapRankVal : null,
    oiFallbackUsed,
    minFdvUsd,
    weightedFdvUsd: allPairsHaveFdv ? weightedFdvUsd : null,
    fdvComplete: allPairsHaveFdv,
    bottleneckOiUsd,
    minAssetTotalOiUsd,
    bottleneckVolume24hUsd,
    liquidityComplete: allLegsHaveOi && allLegsHaveVol,
    maxNotionalToOiPct,
    maxLegSpreadBps: hasAllLegSpreads ? maxLegSpreadBps : null,
    maxAbsLegAnn: round4(maxAbsLegAnn),
    antiAdlScore,
    adlRiskLevel,
  };

  const utilization: MultiLegUtilizationMetrics = {
    capitalBudgetUsd: query.capitalUsd,
    requiredMarginUsd,
    baselineMarginUsd,
    marginSavedUsd,
    marginSavedPct,
    singleSideNotionalUsd: alignedSingleSideNotionalUsd,
    grossNotionalUsd: alignedGrossNotionalUsd,
    effectiveSingleSideLeverage: round2(effSingleLev),
    effectiveGrossLeverage: round2(2 * effSingleLev),
    worstVenueVolReductionPct: worstVolRedPct,
    avgVenueVolReductionPct: avgVolRedPct,
    minVenueSafetySigma: round2(minVenueSafetySigma),
    maxVenueStress3SigmaPct: round2(maxVenueStress3SigmaPct),
    crossExMode,
    crossExCoveragePct,
    crossExEffectiveLeverage,
    vsCrossExRatio,
    belowCrossEx,
    crossExSource: cxCtx.source,
  };

  const yieldMetrics: MultiLegYieldMetrics = {
    basisUsed: historyEval.basisUsed,
    grossCurrentAnn,
    grossHistoryAnn,
    grossConservativeAnn,
    effectiveGrossAnn: round6(effectiveGrossAnn),
    grossRoeAnn,
    netRoeAnn,
    holdingHours: query.holdingHours,
    grossFundingUsd,
    expectedNetUsd,
    conservativeNetUsd,
    holdingReturnPct,
  };

  const wear: MultiLegWearMetrics = {
    execMode: query.execMode,
    varTier: query.varTier,
    slippageBps: query.execMode === 'maker' ? 0 : query.slippageBps,
    costComplete,
    missingCostNote: missingNotes.length > 0 ? missingNotes.join('；') : null,
    totalSpreadBps,
    totalFeeBps,
    totalSlippageBps,
    totalWearBps,
    totalWearUsd,
    paybackDays,
    paybackHours,
  };

  const score = computeCompositeScore(
    quality,
    utilization,
    yieldMetrics,
    wear,
    historyEval.stability,
    minFallbackFdvScore,
    weightedFallbackFdvScore,
  );

  const notes: string[] = [];
  if (!costComplete && wear.missingCostNote) notes.push(`磨损未完整核实：${wear.missingCostNote}`);
  if (belowCrossEx && crossExEffectiveLeverage !== null) {
    notes.push(`单边有效杠杆 ${round2(effSingleLev)}× 低于 CrossEx 同口径基准 ${crossExEffectiveLeverage}×，已降权后置`);
  }
  if (adlRiskLevel === 'high') {
    notes.push('包含高波动或极端费率拥挤标的，自动减仓（ADL）暴露较高');
  }
  if (query.execMode === 'maker') notes.push('挂单模式按零吃单摩擦测算，仅供参考');
  if (historyEval.basisUsed === 'current' && query.paybackBasis === 'hist') {
    notes.push('部分腿历史覆盖不足，已回退实时费差口径');
  }
  if (historyEval.stability.directionFlipped) {
    notes.push('实时组合费差相对历史主导方向已反转');
  }

  const canonicalPairsKey = [...pairs]
    .sort((a, b) => a.assetKey.localeCompare(b.assetKey))
    .map(p => `${p.assetKey}@${p.longVenue}>${p.shortVenue}`)
    .join('|');
  const id = `${legCount}:${topology}:${canonicalPairsKey}`;

  return {
    id,
    legCount,
    pairCount,
    venueCount: eCount,
    topology,
    topologyLabel,
    category: universe.category,
    venues: [...venues],
    symbols: pairs.map(p => p.symbol),
    hasAnchor: anchorAssetIdx !== null && pairs.some(p => p.isAnchor),
    costComplete,
    score,
    quality,
    utilization,
    yield: yieldMetrics,
    wear,
    stability: historyEval.stability,
    venueBreakdown,
    pairs,
    notes,
  };
}

function clamp100(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return round1(Math.max(0, Math.min(100, v)));
}

function computeCompositeScore(
  quality: MultiLegQualityMetrics,
  utilization: MultiLegUtilizationMetrics,
  yieldMetrics: MultiLegYieldMetrics,
  wear: MultiLegWearMetrics,
  stability: MultiLegStabilityMetrics,
  minFallbackFdvScore: number,
  weightedFallbackFdvScore: number,
): MultiLegCompositeScore {
  // 1) 容量、FDV 与低 ADL 风险支柱（0–100，权重 0.25）
  const fdvPart = quality.fdvComplete && quality.minFdvUsd !== null && quality.weightedFdvUsd !== null
    ? 40 * (0.65 * normalizeFdvLogScore(quality.minFdvUsd) + 0.35 * normalizeFdvLogScore(quality.weightedFdvUsd))
    : 40 * (0.65 * minFallbackFdvScore + 0.35 * weightedFallbackFdvScore);
  const oiDepthPart = quality.bottleneckOiUsd !== null
    ? 14 * clamp01((Math.log10(Math.max(1, quality.bottleneckOiUsd)) - 5.5) / 3.5)
    : quality.minAssetTotalOiUsd !== null
      ? 11 * clamp01((Math.log10(Math.max(1, quality.minAssetTotalOiUsd)) - 6.0) / 3.5)
      : (quality.assetTier === 'bluechip' ? 9.5 : quality.assetTier === 'large' ? 7.0 : quality.assetTier === 'mid' ? 4.5 : 1.8);
  const volDepthPart = quality.bottleneckVolume24hUsd !== null
    ? 8 * clamp01((Math.log10(Math.max(1, quality.bottleneckVolume24hUsd)) - 6.0) / 3.5)
    : (quality.assetTier === 'bluechip' ? 5.5 : quality.assetTier === 'large' ? 4.0 : quality.assetTier === 'mid' ? 2.5 : 1.0);
  const spreadDepthPart = quality.maxLegSpreadBps !== null
    ? 8 * Math.exp(-Math.max(0, quality.maxLegSpreadBps - 1.5) / 10)
    : 0;
  const adlPart = 0.30 * quality.antiAdlScore;
  const capacityScore = clamp100(fdvPart + oiDepthPart + volDepthPart + spreadDepthPart + adlPart);

  // 2) 资金利用率与相对 CrossEx 优势支柱（0–100，权重 0.25）
  const levPart = 35 * Math.min(
    1,
    Math.log1p(Math.max(0, utilization.effectiveSingleSideLeverage - 0.5)) / Math.log1p(9.5),
  );
  let vsCxPart: number;
  if (utilization.vsCrossExRatio !== null) {
    const r = Math.max(0, utilization.vsCrossExRatio);
    vsCxPart = r >= 1
      ? 26 + 14 * Math.min(1, (r - 1) / 0.45)
      : 26 * Math.pow(r, 2.2);
  } else {
    vsCxPart = 18 + 22 * Math.min(1, Math.max(0, utilization.marginSavedPct) / 45);
  }
  const shieldPart = 17 * Math.min(1, Math.max(0, utilization.worstVenueVolReductionPct) / 60)
    + 8 * Math.min(1, Math.max(0, utilization.marginSavedPct) / 45);
  let utilScoreRaw = levPart + vsCxPart + shieldPart;
  if (utilization.belowCrossEx) {
    const penaltyFactor = Math.max(0.25, Math.min(0.75, Math.pow(Math.max(0, utilization.vsCrossExRatio ?? 0.5), 1.5)));
    utilScoreRaw = Math.min(45, utilScoreRaw * penaltyFactor);
  }
  const utilScore = clamp100(utilScoreRaw);

  // 3) 收益支柱（0–100，权重 0.16）：采用保守毛费差口径并对高息区做对数阻尼，杜绝脉冲费率拉满权重
  let yieldScoreRaw: number;
  if (wear.costComplete && yieldMetrics.netRoeAnn !== null) {
    const reqMargin = Math.max(1, utilization.requiredMarginUsd);
    const conservativeGrossRoe = (utilization.singleSideNotionalUsd * yieldMetrics.grossConservativeAnn) / reqMargin;
    const wearRoeDrag = wear.totalWearUsd !== null
      ? (wear.totalWearUsd / reqMargin) * (8760 / Math.max(1, yieldMetrics.holdingHours))
      : 0;
    const conservativeNetRoe = Math.min(yieldMetrics.netRoeAnn, conservativeGrossRoe - wearRoeDrag);
    if (conservativeNetRoe <= 0) {
      yieldScoreRaw = Math.max(0, 12 + conservativeNetRoe * 45);
    } else {
      yieldScoreRaw = 12 + 88 * Math.min(
        1,
        Math.log1p(conservativeNetRoe / 0.18) / Math.log1p(3.5 / 0.18),
      );
    }
    if (!stability.sufficient) {
      yieldScoreRaw = Math.min(55, yieldScoreRaw);
    }
  } else {
    yieldScoreRaw = Math.min(
      40,
      40 * (1 - Math.exp(-Math.max(0, yieldMetrics.grossConservativeAnn) / 0.50)),
    );
  }
  const yieldScore = clamp100(yieldScoreRaw);

  // 4) 磨损支柱（0–100，权重 0.12）：70% 看绝对低往返磨损，30% 看封顶 80% APR 下的保守回本天数（防妖币借高息掩盖宽点差）
  let wearScoreRaw = 0;
  if (wear.costComplete && wear.totalWearBps !== null) {
    const bpsPart = 70 * Math.exp(-Math.max(0, wear.totalWearBps) / 28);
    const holdDays = Math.max(0.5, yieldMetrics.holdingHours / 24);
    const cappedAnnForWear = Math.min(Math.max(0, yieldMetrics.grossConservativeAnn), 0.80);
    const normPaybackDays = wear.totalWearBps === 0
      ? 0
      : (cappedAnnForWear > 1e-6 ? ((wear.totalWearBps / 10_000) / (cappedAnnForWear / 8760)) / 24 : Infinity);
    const pbPart = Number.isFinite(normPaybackDays)
      ? 30 * Math.exp(-Math.max(0, normPaybackDays) / (holdDays * 0.6))
      : 0;
    wearScoreRaw = bpsPart + pbPart;
  }
  const wearScore = clamp100(wearScoreRaw);

  // 5) 稳定性与低费率波动支柱（0–100，权重 0.22）：直接奖励低绝对费率标准差/IQR、正下分位 P10 与高所内相关性
  const gradeBase = stability.grade === 'high'
    ? 28
    : stability.grade === 'medium'
      ? 19
      : stability.grade === 'low'
        ? 9
        : 4;
  const gradePart = stability.directionFlipped ? gradeBase * 0.20 : gradeBase;
  let lowRateVolPart = 5;
  if (stability.sufficient && stability.stdNetAnn !== null) {
    const worstVolAnn = Math.max(
      stability.stdNetAnn,
      (stability.iqrNetAnn ?? 0) * 0.7413,
      (stability.maxPairStdAnn ?? 0) * 0.85,
    );
    lowRateVolPart = 27 * Math.exp(-Math.max(0, worstVolAnn - 0.06) / 0.30);
  }
  const dirPart = 10 * Math.max(0, ((stability.sameDirPct ?? 50) - 50) / 50) * Math.exp(-stability.flips / 6);
  const tailPart = stability.sufficient && stability.p10NetAnn !== null
    ? (stability.p10NetAnn >= 0 ? 10 : Math.max(0, 10 + stability.p10NetAnn * 40))
    : 2;
  const corrPart = 25
    * Math.min(1, Math.max(0, stability.minIntraVenueCorr) / 0.85)
    * Math.min(1, stability.returnSamples / 48);
  const stabScore = clamp100(gradePart + lowRateVolPart + dirPart + tailPart + corrPart);

  const rawTotal = MULTI_LEG_SCORE_WEIGHTS.capacity * capacityScore
    + MULTI_LEG_SCORE_WEIGHTS.utilization * utilScore
    + MULTI_LEG_SCORE_WEIGHTS.yield * yieldScore
    + MULTI_LEG_SCORE_WEIGHTS.wear * wearScore
    + MULTI_LEG_SCORE_WEIGHTS.stability * stabScore;

  // 缺成本组合总分封顶 49.9；资金利用率低于 CrossEx 基准组合总分封顶 54.9
  let total = clamp100(rawTotal);
  if (!wear.costComplete) {
    total = Math.min(49.9, total);
  } else if (utilization.belowCrossEx) {
    total = Math.min(54.9, total);
  }

  return {
    total,
    capacity: capacityScore,
    utilization: utilScore,
    yield: yieldScore,
    wear: wearScore,
    stability: stabScore,
    weights: { ...MULTI_LEG_SCORE_WEIGHTS },
  };
}

function screeningRank(row: MultiLegCandidateRow): number {
  if (multiLegWatchReason(row) === null) return 3;
  if (!multiLegPositive(row)) return 0;
  if ((row.yield.conservativeNetUsd ?? 0) > 0 && !row.stability.directionFlipped
    && row.quality.adlRiskLevel !== 'high') return 2;
  return 1;
}

export function compareMultiLegCandidates(
  a: MultiLegCandidateRow,
  b: MultiLegCandidateRow,
  sort: MultiLegSortKey,
): number {
  // 硬守卫 1：任何排序模式下，成本完整组合严格优先于缺成本组合（严防缺成本静默当 0 磨损排前）
  if (a.costComplete !== b.costComplete) {
    return a.costComplete ? -1 : 1;
  }
  // 主榜保留 CrossEx 劣势后置，再按达标和持有期净额分层。单指标收益榜保留原排序语义。
  if (sort === 'scoreDesc' || sort === 'capacityDesc' || sort === 'utilizationDesc') {
    if (a.utilization.belowCrossEx !== b.utilization.belowCrossEx) return a.utilization.belowCrossEx ? 1 : -1;
    const rankDiff = screeningRank(b) - screeningRank(a);
    if (rankDiff) return rankDiff;
  }

  const belowCxDiff = (): number => (
    a.utilization.belowCrossEx === b.utilization.belowCrossEx
      ? 0
      : (a.utilization.belowCrossEx ? 1 : -1)
  );

  const tieBreak = (): number => (
    belowCxDiff()
    || b.score.total - a.score.total
    || b.score.capacity - a.score.capacity
    || (b.yield.netRoeAnn ?? b.yield.grossRoeAnn) - (a.yield.netRoeAnn ?? a.yield.grossRoeAnn)
    || b.utilization.worstVenueVolReductionPct - a.utilization.worstVenueVolReductionPct
    || a.id.localeCompare(b.id)
  );

  if (sort === 'scoreDesc') {
    return tieBreak();
  }
  if (sort === 'capacityDesc') {
    return belowCxDiff()
      || b.score.capacity - a.score.capacity
      || b.quality.antiAdlScore - a.quality.antiAdlScore
      || (b.quality.minFdvUsd ?? -1) - (a.quality.minFdvUsd ?? -1)
      || b.score.stability - a.score.stability
      || tieBreak();
  }
  if (sort === 'utilizationDesc') {
    return belowCxDiff()
      || b.utilization.effectiveSingleSideLeverage - a.utilization.effectiveSingleSideLeverage
      || (b.utilization.vsCrossExRatio ?? 1) - (a.utilization.vsCrossExRatio ?? 1)
      || b.utilization.worstVenueVolReductionPct - a.utilization.worstVenueVolReductionPct
      || b.utilization.marginSavedPct - a.utilization.marginSavedPct
      || tieBreak();
  }
  if (sort === 'netRoeDesc') {
    return (b.yield.netRoeAnn ?? -Infinity) - (a.yield.netRoeAnn ?? -Infinity)
      || b.yield.grossRoeAnn - a.yield.grossRoeAnn
      || tieBreak();
  }
  if (sort === 'netUsdDesc') {
    return (b.yield.expectedNetUsd ?? -Infinity) - (a.yield.expectedNetUsd ?? -Infinity)
      || b.yield.grossFundingUsd - a.yield.grossFundingUsd
      || tieBreak();
  }
  if (sort === 'paybackAsc') {
    const aValid = a.costComplete && a.wear.paybackDays !== null ? 1 : 0;
    const bValid = b.costComplete && b.wear.paybackDays !== null ? 1 : 0;
    if (aValid !== bValid) return bValid - aValid;
    return (a.wear.paybackDays ?? Infinity) - (b.wear.paybackDays ?? Infinity)
      || (a.wear.totalWearBps ?? Infinity) - (b.wear.totalWearBps ?? Infinity)
      || tieBreak();
  }
  // stabilityDesc
  const gDiff = stabilityGradeRank(b.stability.grade) - stabilityGradeRank(a.stability.grade);
  if (gDiff !== 0) return gDiff;
  const aFlip = a.stability.directionFlipped ? 1 : 0;
  const bFlip = b.stability.directionFlipped ? 1 : 0;
  if (aFlip !== bFlip) return aFlip - bFlip;
  return b.score.stability - a.score.stability
    || (a.stability.stdNetAnn ?? Infinity) - (b.stability.stdNetAnn ?? Infinity)
    || b.utilization.worstVenueVolReductionPct - a.utilization.worstVenueVolReductionPct
    || b.stability.minIntraVenueCorr - a.stability.minIntraVenueCorr
    || tieBreak();
}

function buildKpiSummary(rows: readonly MultiLegCandidateRow[]): MultiLegKpiSummary {
  let positiveCount = 0;
  let qualifiedCount = 0;
  let bestConservativeNetUsd: number | null = null;
  let bestConservativeLabel: string | null = null;
  let count4Leg = 0;
  let count6Leg = 0;
  let count8Leg = 0;
  let bestNetRoeAnn: number | null = null;
  let bestNetRoeLabel: string | null = null;
  let bestVolReductionPct: number | null = null;
  let bestEffectiveLeverage: number | null = null;
  let bestUtilizationLabel: string | null = null;
  let fastestPaybackDays: number | null = null;
  let fastestPaybackLabel: string | null = null;

  const formatRowLabel = (r: MultiLegCandidateRow) => `${r.topologyLabel} · ${r.symbols.join('/')}`;

  for (const r of rows) {
    if (r.legCount === 4) count4Leg++;
    else if (r.legCount === 6) count6Leg++;
    else if (r.legCount === 8) count8Leg++;

    if (multiLegPositive(r)) positiveCount++;
    if (multiLegWatchReason(r) !== null) continue;
    qualifiedCount++;
    if (r.yield.conservativeNetUsd !== null
      && (bestConservativeNetUsd === null || r.yield.conservativeNetUsd > bestConservativeNetUsd)) {
      bestConservativeNetUsd = r.yield.conservativeNetUsd;
      bestConservativeLabel = formatRowLabel(r);
    }
    if (r.costComplete && r.yield.netRoeAnn !== null && (bestNetRoeAnn === null || r.yield.netRoeAnn > bestNetRoeAnn)) {
      bestNetRoeAnn = r.yield.netRoeAnn;
      bestNetRoeLabel = formatRowLabel(r);
    }
    if (
      bestEffectiveLeverage === null
      || r.utilization.effectiveSingleSideLeverage > bestEffectiveLeverage
      || (
        r.utilization.effectiveSingleSideLeverage === bestEffectiveLeverage
        && r.utilization.worstVenueVolReductionPct > (bestVolReductionPct ?? -Infinity)
      )
    ) {
      bestEffectiveLeverage = r.utilization.effectiveSingleSideLeverage;
      bestVolReductionPct = r.utilization.worstVenueVolReductionPct;
      bestUtilizationLabel = formatRowLabel(r);
    }
    if (
      r.costComplete
      && r.wear.paybackDays !== null
      && (fastestPaybackDays === null || r.wear.paybackDays < fastestPaybackDays)
    ) {
      fastestPaybackDays = r.wear.paybackDays;
      fastestPaybackLabel = formatRowLabel(r);
    }
  }

  return {
    totalCandidates: rows.length,
    positiveCount,
    qualifiedCount,
    bestConservativeNetUsd,
    bestConservativeLabel,
    count4Leg,
    count6Leg,
    count8Leg,
    bestNetRoeAnn,
    bestNetRoeLabel,
    bestVolReductionPct,
    bestEffectiveLeverage,
    bestUtilizationLabel,
    fastestPaybackDays,
    fastestPaybackLabel,
  };
}

/**
 * 原生跨所 4/6/8 腿资金费率套利主求解入口（纯内存只读，零网络请求，带软时间预算）。
 */
export function solveMultiLegFundingArb(
  snapshot: FundingArbMarketSnapshot,
  partialQuery?: Partial<MultiLegQuery> | null,
  options: MultiLegSolverOptions = {},
): FundingArbMultiLegView {
  const query = normalizeMultiLegQuery(partialQuery);
  return projectMultiLegView(solveMultiLegCandidates(snapshot, query, options), query);
}

export function solveMultiLegCandidates(
  snapshot: FundingArbMarketSnapshot,
  query: MultiLegSolveQuery,
  options: MultiLegSolverOptions = {},
): MultiLegCandidateSet {
  const startMs = nowPerf();
  const deadlineMs = startMs + SOLVE_TIME_BUDGET_MS;
  const evalNow = options.now ?? snapshot.capturedAt;
  const agedSnapshot = options.alreadyAged ? snapshot : reageSnapshot(snapshot, evalNow);

  const diagnostics: MultiLegSolverDiagnostics = {
    eligibleAssets: 0,
    returnReadyAssets: 0,
    commonReturnSamplesCrypto: 0,
    commonReturnSamplesEquity: 0,
    evaluatedTopologies: 0,
    budgetLimited: false,
    prunedByCorrelation: 0,
    prunedByVolReduction: 0,
    degradedReason: null,
  };

  const anchorParsed = parseAnchorSymbolInput(query.anchorSymbol);
  const categories: readonly FundingArbCategory[] = query.category === 'all'
    ? (anchorParsed?.category ? [anchorParsed.category] : ['crypto', 'equity'])
    : [query.category];

  const dedupedCandidates = new Map<string, MultiLegCandidateRow>();
  let anchorMatchedInAnyCategory = anchorParsed === null || anchorParsed.symbol === null;

  // 4 腿拓扑数学上仅存在 2 所（每所 >= 1多+1空 => >= 2 腿/所），若筛选 4 腿 + 多所环路直接快速返回空集说明
  if (query.legCount === 4 && query.topology === 'multi_venue') {
    diagnostics.degradedReason = '4 腿组合在每所必须同时持有多空的硬约束下仅支持双所对冲拓扑，请选择 6 腿或 8 腿查看多所环路';
  } else if (!options.getLegSeries) {
    diagnostics.degradedReason = '缺少 15 分钟盘口历史采样序列，暂无法估计跨标的收益协方差与单所保证金波动减震率';
  } else {
    for (let catIdx = 0; catIdx < categories.length; catIdx++) {
      const cat = categories[catIdx]!;
      if (catIdx > 0 && dedupedCandidates.size > 0 && nowPerf() > deadlineMs) {
        diagnostics.budgetLimited = true;
        break;
      }
      const universe = buildCategoryReturnUniverse(agedSnapshot, cat, sampledWindowFor(query.window), {
        now: evalNow,
        alreadyAged: true,
        lazyCorrelations: true,
        varTier: query.varTier,
        getLegSeries: options.getLegSeries,
      });
      diagnostics.eligibleAssets += universe.eligibleAssetCount;
      diagnostics.returnReadyAssets += universe.profiles.length;
      if (cat === 'crypto') diagnostics.commonReturnSamplesCrypto = universe.globalCommonSamples;
      else diagnostics.commonReturnSamplesEquity = universe.globalCommonSamples;

      if (universe.profiles.length < 2) continue;

      let anchorIdx: number | null = null;
      if (anchorParsed && anchorParsed.symbol !== null) {
        const targetKey = `${cat}:${anchorParsed.symbol}`;
        const found = universe.indexByAssetKey.get(targetKey);
        if (found === undefined) continue;
        anchorIdx = found;
        anchorMatchedInAnyCategory = true;
      }

      const evalCache = createCategoryEvalCache(universe, options.getLegSeries);
      const assetCaps = buildAssetCapacityProfiles(universe, options);
      const cxCtx = buildCrossExBenchmarkContext(universe, evalNow, options);
      const { byVenuePair, outgoingByVenue } = buildDirectedEdges(
        universe,
        assetCaps,
        query,
        evalNow,
        options,
        evalCache,
        anchorIdx,
      );
      if (byVenuePair.size < 2) continue;

      const proposals = generateTopologyProposals(
        universe,
        byVenuePair,
        outgoingByVenue,
        query,
        anchorIdx,
        diagnostics,
        deadlineMs,
      );

      for (let i = 0; i < proposals.length; i++) {
        if (i >= MIN_GUARANTEED_PROPOSALS && (i & 15) === 15 && nowPerf() > deadlineMs) {
          diagnostics.budgetLimited = true;
          break;
        }
        diagnostics.evaluatedTopologies++;
        const row = optimizeAndEvaluateProposal(
          proposals[i]!,
          universe,
          assetCaps,
          cxCtx,
          query,
          anchorIdx,
          diagnostics,
          options,
          evalCache,
        );
        if (!row) continue;
        const prev = dedupedCandidates.get(row.id);
        if (!prev || compareMultiLegCandidates(row, prev, 'scoreDesc') < 0) {
          dedupedCandidates.set(row.id, row);
        }
      }
    }

    if (!anchorMatchedInAnyCategory && anchorParsed?.symbol) {
      diagnostics.degradedReason = `锚定标的 ${anchorParsed.normalized} 暂无 >= 2 家开市原生场所或有效 15m 盘口收益样本不足`;
    } else if (dedupedCandidates.size === 0) {
      if (diagnostics.eligibleAssets < 2) {
        diagnostics.degradedReason = '当前在线开市的多场所标的不足 2 个，无法构建多腿对冲组合';
      } else if (diagnostics.returnReadyAssets < 2) {
        diagnostics.degradedReason = '15 分钟历史盘口收益样本仍在积累（至少需 16 个共同有效开市桶），请稍后查看';
      } else {
        diagnostics.degradedReason = `本轮未找到同时满足相关性、最低单所减震率 ${query.minVolReductionPct}%、每腿至少 ${query.minLegUsd} U 和净收息条件的组合`;
      }
    }
  }

  const allRows = [...dedupedCandidates.values()];
  const kpi = buildKpiSummary(allRows);
  const solveElapsedMs = round2(Math.max(0, nowPerf() - startMs));

  return {
    generatedAt: evalNow,
    capturedAt: agedSnapshot.byAsset.size > 0 ? agedSnapshot.capturedAt : null,
    solveElapsedMs,
    monitorSource: agedSnapshot.monitorSource,
    varSource: agedSnapshot.varSource,
    venues: agedSnapshot.venues,
    historyMeta: options.historyMeta ?? { ...EMPTY_MULTI_LEG_HISTORY_META },
    kpi,
    rows: allRows,
    diagnostics,
    storageAvailable: options.storageAvailable ?? true,
    storageError: options.storageError ?? null,
  };
}

/** 仅排序副本，保持原候选、已返回的页面及统计不变。 */
export function projectMultiLegView(solved: MultiLegCandidateSet, query: MultiLegQuery): FundingArbMultiLegView {
  const filtered = query.screen === 'all' ? solved.rows.slice()
    : solved.rows.filter(row => query.screen === 'positive' ? multiLegPositive(row) : multiLegWatchReason(row) === null);
  filtered.sort((a, b) => compareMultiLegCandidates(a, b, query.sort));
  const totalPages = Math.max(1, Math.ceil(filtered.length / query.pageSize));
  const page = Math.max(1, Math.min(totalPages, query.page));
  const start = (page - 1) * query.pageSize;
  return {
    ...solved,
    query: { ...query, page },
    totalFiltered: filtered.length,
    totalPages,
    rows: filtered.slice(start, start + query.pageSize),
  };
}
