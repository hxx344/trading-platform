// 策略 2A（dualPositive 双边同收、varZeroRwa 零费率 RWA、外部 RWA 休市冻结过滤）
// 与策略 5A（91/9 10x 期现资本效率 + Spot USDC 热备盾、HL + Lighter 50/50 双所空单抗 ADL 分仓）共享纯计算模块。
// 零 node:* 依赖：前后端共享同一套参数边界、资格判定与收益测算口径。

export const FUNDING_ARB_STRATEGY_FILTERS = ['all', 'dualPositive', 'varZeroRwa', 'spotPerp'] as const;
export type FundingArbStrategyFilter = typeof FUNDING_ARB_STRATEGY_FILTERS[number];

export function isFundingArbStrategyFilter(value: unknown): value is FundingArbStrategyFilter {
  return value === 'all' || value === 'dualPositive' || value === 'varZeroRwa' || value === 'spotPerp';
}

/** Variational 0.0% RWA 多头费率绝对值上限：|ann_long| <= 0.01% = 0.0001（小数口径）。 */
export const VAR_ZERO_RWA_MAX_LONG_ABS_ANN = 0.0001;
/** Variational 0.0% RWA 配对空腿最低正年化资金费率门槛：+5.0% APR = 0.05（小数口径）。 */
export const VAR_ZERO_RWA_MIN_SHORT_ANN = 0.05;
/** 策略 2A Variational 0% RWA 允许配对的高正费率 DEX 空头场所。 */
export const VAR_ZERO_RWA_SHORT_VENUES = ['hl-xyz', 'entropy', 'lighter'] as const;
const VAR_ZERO_RWA_SHORT_SET = new Set<string>(VAR_ZERO_RWA_SHORT_VENUES);

/** 已知 RWA 大宗商品标的（当以大宗代码跨所配对时一并纳入 RWA 识别）。 */
const RWA_COMMODITY_SYMBOLS = new Set([
  'XAU', 'GOLD', 'XAG', 'SILVER', 'CL', 'WTI', 'BZ', 'BRENTOIL', 'NATGAS', 'NG', 'COPPER', 'PAXG',
]);

/** 前后端共享策略 5A 参数默认配置与强校验边界。 */
export const FUNDING_ARB_STRATEGY_DEFAULTS = Object.freeze({
  strategy: 'all' as FundingArbStrategyFilter,
  perpLeverage: 10,
  spotUsdcBufferPct: 12,
  stakedHypeAprPct: 2.25,
  adlSplitMinUsd: 50_000,
});

export const FUNDING_ARB_STRATEGY_BOUNDS = Object.freeze({
  perpLeverage: { min: 1, max: 50, label: '期现空腿杠杆 (perpLeverage)' },
  spotUsdcBufferPct: { min: 0, max: 100, label: 'Spot USDC 热备盾比例 (spotUsdcBufferPct)' },
  stakedHypeAprPct: { min: 0, max: 50, label: 'HYPE 质押年化 (stakedHypeAprPct)' },
  adlSplitMinUsd: { min: 1_000, max: 10_000_000, label: '双所 50/50 抗 ADL 分仓门槛 (adlSplitMinUsd)' },
});

export interface FundingArbStrategyParams {
  perpLeverage: number;
  spotUsdcBufferPct: number;
  stakedHypeAprPct: number;
  adlSplitMinUsd: number;
}

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

export function validateStrategyNumberParam(
  value: unknown,
  key: keyof typeof FUNDING_ARB_STRATEGY_BOUNDS,
): { ok: true; value: number } | { ok: false; error: string } {
  const bound = FUNDING_ARB_STRATEGY_BOUNDS[key];
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isFinite(n) || n < bound.min || n > bound.max) {
    return { ok: false, error: `${bound.label} 须在 ${bound.min}–${bound.max} 之间` };
  }
  return { ok: true, value: r2(n) };
}

export function normalizeStrategyParams(input?: Partial<FundingArbStrategyParams> | null): FundingArbStrategyParams {
  if (!input) return { ...FUNDING_ARB_STRATEGY_DEFAULTS };
  const pick = (key: keyof FundingArbStrategyParams): number => {
    const raw = input[key];
    if (raw === undefined || raw === null) return FUNDING_ARB_STRATEGY_DEFAULTS[key];
    const res = validateStrategyNumberParam(raw, key);
    return res.ok ? res.value : FUNDING_ARB_STRATEGY_DEFAULTS[key];
  };
  return {
    perpLeverage: pick('perpLeverage'),
    spotUsdcBufferPct: pick('spotUsdcBufferPct'),
    stakedHypeAprPct: pick('stakedHypeAprPct'),
    adlSplitMinUsd: pick('adlSplitMinUsd'),
  };
}

export function isSyntheticSpotVenue(venue: string): venue is 'hl-spot' | 'hl-staked' {
  return venue === 'hl-spot' || venue === 'hl-staked';
}

const CLOSED_STATUS_WORDS = new Set(['closed', 'frozen', 'halted', 'paused', 'inactive', 'offline']);

export interface ExternalMarketOpenFields {
  exchange?: string | null;
  is_market_open?: boolean | null;
  marketOpen?: boolean | null;
  isMarketOpen?: boolean | null;
  market_open?: boolean | null;
  marketStatus?: string | null;
  tradingStatus?: string | null;
  frozen?: boolean | null;
  quoteFrozen?: boolean | null;
}

/**
 * 行情摄取层外部 RWA 休市/冻结过滤守卫：
 * - 任何外部源携带 `is_market_open === false` / `marketOpen === false` / `frozen === true` 或 `closed` 状态时一律拦截；
 * - Ostium 源必须显式携带 `is_market_open === true` / `marketOpen === true`（默认拒绝防圣诞/周末冻结价污染）。
 */
export function isExternalQuoteClosedOrFrozen(quote: ExternalMarketOpenFields): boolean {
  if (
    quote.is_market_open === false
    || quote.marketOpen === false
    || quote.isMarketOpen === false
    || quote.market_open === false
    || quote.frozen === true
    || quote.quoteFrozen === true
  ) {
    return true;
  }
  for (const st of [quote.marketStatus, quote.tradingStatus]) {
    if (typeof st === 'string' && CLOSED_STATUS_WORDS.has(st.trim().toLowerCase())) {
      return true;
    }
  }
  if (quote.exchange === 'ostium') {
    const explicitlyOpen = quote.is_market_open === true
      || quote.marketOpen === true
      || quote.isMarketOpen === true
      || quote.market_open === true;
    if (!explicitlyOpen) return true;
  }
  return false;
}

// ============ 策略 2A：dualPositive 双边同收 ============

export interface DualPositiveBreakdown {
  /** 多头腿收息年化（= -longAnn > 0，空头付给多头）。 */
  longReceiveAnn: number;
  /** 空头腿收息年化（= +shortAnn > 0，多头付给空头）。 */
  shortReceiveAnn: number;
  /** 双边合计毛收息年化（= shortAnn - longAnn）。 */
  grossTotalAnn: number;
  /** 往返摩擦在持有期折算的年化损耗（小数）。 */
  frictionAnnDrag: number | null;
  /** 扣除往返摩擦后的净收息年化（小数）。 */
  netAprAfterFriction: number | null;
  /** 持有期预计扣费净收益（USD）。 */
  netUsd: number | null;
}

export function isDualPositivePair(
  longVenue: string,
  shortVenue: string,
  longAnn: number,
  shortAnn: number,
): boolean {
  if (isSyntheticSpotVenue(longVenue) || isSyntheticSpotVenue(shortVenue)) return false;
  return Number.isFinite(longAnn) && Number.isFinite(shortAnn) && shortAnn > 0 && longAnn < 0;
}

export function computeDualPositiveBreakdown(
  longAnn: number,
  shortAnn: number,
  costBps: number | null,
  holdingHours: number,
  netUsd: number | null,
): DualPositiveBreakdown {
  const longReceiveAnn = r6(-longAnn);
  const shortReceiveAnn = r6(shortAnn);
  const grossTotalAnn = r6(shortAnn - longAnn);
  const validHours = Number.isFinite(holdingHours) && holdingHours > 0 ? holdingHours : 72;
  const frictionAnnDrag = costBps !== null && Number.isFinite(costBps)
    ? r6((costBps / 10_000) * (8760 / validHours))
    : null;
  const netAprAfterFriction = frictionAnnDrag !== null ? r6(grossTotalAnn - frictionAnnDrag) : null;
  return {
    longReceiveAnn,
    shortReceiveAnn,
    grossTotalAnn,
    frictionAnnDrag,
    netAprAfterFriction,
    netUsd,
  };
}

// ============ 策略 2A：varZeroRwa Variational 0.0% RWA 专筛 ============

export interface VarZeroRwaBreakdown {
  /** 严格置 0：严禁计入已归零的 Variational loss_refund 补贴。 */
  lossRefundSubsidyApr: 0;
  /** 严格置 0：严禁计入已归零的 Variational loss_refund 补贴。 */
  lossRefundSubsidyUsd: 0;
  /** 纯资金费净年化（shortAnn - longAnn，不含任何补贴）。 */
  pureFundingNetAnn: number;
  /** Variational 所选档位 RFQ 点差成本（bp）。 */
  rfqSpreadBps: number | null;
  /** 对手空腿往返成本（盘口点差 + 2×Taker 费率，bp）。 */
  shortLegFrictionBps: number | null;
  /** 含滑点在内的双边总往返摩擦（bp）。 */
  totalFrictionBps: number | null;
  /** 扣除 RFQ 与双边摩擦后的纯资金费净年化（小数）。 */
  netAprAfterFriction: number | null;
  /** 扣除 RFQ 与双边摩擦后的持有期纯资金费净收益（USD）。 */
  netUsdAfterFriction: number | null;
}

export function isVarZeroRwaPair(input: {
  category: 'crypto' | 'equity';
  symbol: string;
  longVenue: string;
  shortVenue: string;
  longAnn: number;
  shortAnn: number;
  anyClosed: boolean;
  minShortAnn?: number;
}): boolean {
  if (input.anyClosed) return false;
  if (input.longVenue !== 'variational') return false;
  if (!VAR_ZERO_RWA_SHORT_SET.has(input.shortVenue)) return false;
  const isRwa = input.category === 'equity' || RWA_COMMODITY_SYMBOLS.has(input.symbol.toUpperCase());
  if (!isRwa) return false;
  if (!Number.isFinite(input.longAnn) || Math.abs(input.longAnn) > VAR_ZERO_RWA_MAX_LONG_ABS_ANN) return false;
  const floor = input.minShortAnn ?? VAR_ZERO_RWA_MIN_SHORT_ANN;
  return Number.isFinite(input.shortAnn) && input.shortAnn >= floor;
}

export function computeVarZeroRwaBreakdown(input: {
  longAnn: number;
  shortAnn: number;
  longSpreadBps: number | null;
  shortSpreadBps: number | null;
  shortFeeBps: number | null;
  costBps: number | null;
  holdingHours: number;
  notional: number;
  netUsd: number | null;
}): VarZeroRwaBreakdown {
  const pureFundingNetAnn = r6(input.shortAnn - input.longAnn);
  const validHours = Number.isFinite(input.holdingHours) && input.holdingHours > 0 ? input.holdingHours : 72;
  const shortLegFrictionBps = input.shortSpreadBps !== null && input.shortFeeBps !== null
    ? r2(input.shortSpreadBps + 2 * input.shortFeeBps)
    : null;
  const totalFrictionBps = input.costBps !== null && Number.isFinite(input.costBps) ? r2(input.costBps) : null;
  const netAprAfterFriction = totalFrictionBps !== null
    ? r6(pureFundingNetAnn - (totalFrictionBps / 10_000) * (8760 / validHours))
    : null;
  const fallbackNetUsd = totalFrictionBps !== null && Number.isFinite(input.notional) && input.notional > 0
    ? r6(input.notional * (pureFundingNetAnn * (validHours / 8760) - totalFrictionBps / 10_000))
    : null;
  return {
    lossRefundSubsidyApr: 0,
    lossRefundSubsidyUsd: 0,
    pureFundingNetAnn,
    rfqSpreadBps: input.longSpreadBps !== null ? r2(input.longSpreadBps) : null,
    shortLegFrictionBps,
    totalFrictionBps,
    netAprAfterFriction,
    netUsdAfterFriction: input.netUsd !== null ? input.netUsd : fallbackNetUsd,
  };
}

// ============ 策略 5A：91/9 (10x) 期现资本占用与 Net Capital APR ============

export interface SpotPerpCapitalMetrics {
  perpLeverage: number;
  spotUsdcBufferPct: number;
  /** 资本占用分母系数 = 1 + 1 / perpLeverage + spotUsdcBufferPct / 100。 */
  capitalMultiplier: number;
  /** 精确总资本占用 = notional * (1 + 1 / perpLeverage + spotUsdcBufferPct / 100)。 */
  capitalRequiredUsd: number;
  /** 资金效率 = notional / capitalRequiredUsd * 100（10x 无额外缓冲时为 90.91%，即 91/9 配比）。 */
  capitalEfficiencyPct: number;
  /** 现货端占总资本比例（%）。 */
  spotSharePct: number;
  /** 永续空单初始保证金占总资本比例（%）。 */
  perpMarginSharePct: number;
  /** Spot USDC 热备盾占总资本比例（%）。 */
  bufferSharePct: number;
  /** 节点质押叠加年化收益（小数，hl-staked 为 ~0.0225，hl-spot 为 0）。 */
  stakedYieldAnn: number;
  /** 未扣摩擦毛资本年化（= netAnn / capitalMultiplier）。 */
  grossCapitalApr: number;
  /** 基于实时费率扣除持有期往返摩擦后的真实资本净年化（小数）。 */
  currentNetCapitalApr: number | null;
  /** 保守真实资本净年化（优先采用离散结算较低情景 netUsd 折算，无历史时等于 currentNetCapitalApr）。 */
  netCapitalApr: number | null;
}

/**
 * 精确计算期现组合所需总资本：`capitalRequired = notional * (1 + 1 / perpLeverage + spotUsdcBufferPct / 100)`。
 */
export function computeSpotPerpCapitalRequired(
  notional: number,
  perpLeverage: number = FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage,
  spotUsdcBufferPct: number = FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct,
): number {
  const lev = Number.isFinite(perpLeverage) && perpLeverage > 0 ? perpLeverage : FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage;
  const buf = Number.isFinite(spotUsdcBufferPct) && spotUsdcBufferPct >= 0
    ? spotUsdcBufferPct
    : FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
  return notional * (1 + 1 / lev + buf / 100);
}

export function computeSpotPerpCapitalMetrics(input: {
  notional: number;
  holdingHours: number;
  perpLeverage: number;
  spotUsdcBufferPct: number;
  longVenue: string;
  longAnn: number;
  shortAnn: number;
  costBps: number | null;
  netUsd: number | null;
}): SpotPerpCapitalMetrics {
  const perpLeverage = Number.isFinite(input.perpLeverage) && input.perpLeverage > 0
    ? input.perpLeverage
    : FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage;
  const spotUsdcBufferPct = Number.isFinite(input.spotUsdcBufferPct) && input.spotUsdcBufferPct >= 0
    ? input.spotUsdcBufferPct
    : FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
  const bufferFrac = spotUsdcBufferPct / 100;
  const capitalMultiplier = 1 + 1 / perpLeverage + bufferFrac;
  const capitalRequiredUsd = input.notional * capitalMultiplier;
  const capitalEfficiencyPct = r2((1 / capitalMultiplier) * 100);
  const spotSharePct = capitalEfficiencyPct;
  const perpMarginSharePct = r2(((1 / perpLeverage) / capitalMultiplier) * 100);
  const bufferSharePct = r2((bufferFrac / capitalMultiplier) * 100);
  const stakedYieldAnn = input.longVenue === 'hl-staked' ? r6(Math.max(0, -input.longAnn)) : 0;
  const netAnn = input.shortAnn - input.longAnn;
  const grossCapitalApr = r6(netAnn / capitalMultiplier);
  const validHours = Number.isFinite(input.holdingHours) && input.holdingHours > 0 ? input.holdingHours : 72;
  const currentNetCapitalApr = input.costBps !== null && Number.isFinite(input.costBps)
    ? r6((netAnn - (input.costBps / 10_000) * (8760 / validHours)) / capitalMultiplier)
    : null;
  const netCapitalApr = input.netUsd !== null && Number.isFinite(input.netUsd) && capitalRequiredUsd > 0
    ? r6((input.netUsd / capitalRequiredUsd) * (8760 / validHours))
    : currentNetCapitalApr;

  return {
    perpLeverage,
    spotUsdcBufferPct,
    capitalMultiplier: r6(capitalMultiplier),
    capitalRequiredUsd: r2(capitalRequiredUsd),
    capitalEfficiencyPct,
    spotSharePct,
    perpMarginSharePct,
    bufferSharePct,
    stakedYieldAnn,
    grossCapitalApr,
    currentNetCapitalApr,
    netCapitalApr,
  };
}

// ============ 策略 5A：HL + Lighter 50/50 双所空单抗 ADL 分仓推荐 ============

export interface FundingArbAdlSplitLegInput {
  venue: string;
  venueName: string;
  contractSymbol: string;
  annualized: number;
  marketStatus: 'open' | 'closed' | 'unknown';
  scaled: boolean;
  bid: number | null;
  ask: number | null;
  spreadBps: number | null;
  takerFeeBps: number | null;
  volume24hUsd: number | null;
  openInterestUsd: number | null;
  depthInsufficient?: boolean;
}

export interface FundingArbAdlSplitShortLeg {
  venue: string;
  venueName: string;
  contractSymbol: string;
  weightPct: 50;
  notionalUsd: number;
  shortAnn: number;
  pairNetAnn: number;
  legFrictionBps: number | null;
  volume24hUsd: number | null;
  openInterestUsd: number | null;
}

export interface FundingArbAdlSplitPlan {
  assetKey: string;
  symbol: string;
  totalNotionalUsd: number;
  thresholdUsd: number;
  splitRatioLabel: '50/50';
  longVenue: string;
  longVenueName: string;
  longContractSymbol: string;
  longAnn: number;
  hlLeg: FundingArbAdlSplitShortLeg;
  lighterLeg: FundingArbAdlSplitShortLeg;
  /** 50/50 加权毛净年化（= 0.5 * hlPairNetAnn + 0.5 * lighterPairNetAnn）。 */
  weightedNetAnn: number;
  /** 双腿分摊后的综合往返摩擦（多腿 100% + 0.5×HL 空腿 + 0.5×Lighter 空腿 + 滑点，bp）。 */
  weightedRoundTripBps: number | null;
  /** 扣除综合往返摩擦后的加权名义净年化（小数）。 */
  weightedNetAprAfterCost: number | null;
  /** 若多头腿为 hl-spot / hl-staked，按 91/9 期现资本占用分母折算的加权真实资本净年化（小数）。 */
  weightedNetCapitalApr: number | null;
  /** 持有期预计加权扣费净收益（USD）。 */
  weightedNetUsd: number | null;
  reason: string;
}

function shortLegHasLiquidity(leg: FundingArbAdlSplitLegInput, halfNotional: number): boolean {
  if (leg.marketStatus !== 'open') return false;
  if (leg.depthInsufficient) return false;
  if (leg.bid === null || leg.ask === null || leg.bid <= 0 || leg.ask < leg.bid || leg.spreadBps === null) {
    return false;
  }
  if (leg.volume24hUsd !== null && leg.volume24hUsd <= 0) return false;
  if (leg.openInterestUsd !== null && leg.openInterestUsd < halfNotional) return false;
  return true;
}

function singleLegCostBps(leg: FundingArbAdlSplitLegInput, execMode: 'taker' | 'maker'): number | null {
  if (execMode === 'maker') return 0;
  if (leg.spreadBps === null) return null;
  if (leg.venue === 'variational') return r2(leg.spreadBps);
  if (leg.takerFeeBps === null) return null;
  return r2(leg.spreadBps + 2 * leg.takerFeeBps);
}

/**
 * 评估大额空头（默认单标的名义 >= $50,000，且 HL 与 Lighter 均有可用流动性）的 50/50 双 DEX 空单抗 ADL 分仓方案。
 */
export function buildDualDexAdlSplitPlan(input: {
  assetKey: string;
  symbol: string;
  notional: number;
  holdingHours: number;
  execMode: 'taker' | 'maker';
  slippageBps: number;
  perpLeverage?: number;
  spotUsdcBufferPct?: number;
  adlSplitMinUsd?: number;
  longLeg: FundingArbAdlSplitLegInput;
  hlShortLeg: FundingArbAdlSplitLegInput | null | undefined;
  lighterShortLeg: FundingArbAdlSplitLegInput | null | undefined;
}): FundingArbAdlSplitPlan | null {
  const thresholdUsd = input.adlSplitMinUsd ?? FUNDING_ARB_STRATEGY_DEFAULTS.adlSplitMinUsd;
  if (!Number.isFinite(input.notional) || input.notional < thresholdUsd) return null;
  const { longLeg, hlShortLeg, lighterShortLeg } = input;
  if (!hlShortLeg || !lighterShortLeg) return null;
  if (longLeg.marketStatus !== 'open') return null;
  if (longLeg.venue === hlShortLeg.venue || longLeg.venue === lighterShortLeg.venue) return null;
  if (longLeg.scaled !== hlShortLeg.scaled || longLeg.scaled !== lighterShortLeg.scaled) return null;

  const halfFirst = r2(input.notional * 0.5);
  const halfSecond = r2(input.notional - halfFirst);
  if (!shortLegHasLiquidity(hlShortLeg, halfFirst) || !shortLegHasLiquidity(lighterShortLeg, halfSecond)) {
    return null;
  }

  const hlPairNetAnn = r6(hlShortLeg.annualized - longLeg.annualized);
  const lighterPairNetAnn = r6(lighterShortLeg.annualized - longLeg.annualized);
  const weightedNetAnn = r6(0.5 * hlPairNetAnn + 0.5 * lighterPairNetAnn);
  if (weightedNetAnn <= 0) return null;

  const longCost = singleLegCostBps(longLeg, input.execMode);
  const hlCost = singleLegCostBps(hlShortLeg, input.execMode);
  const ltCost = singleLegCostBps(lighterShortLeg, input.execMode);
  const extraSlip = input.execMode === 'maker' ? 0 : (Number.isFinite(input.slippageBps) ? input.slippageBps : 0);
  const weightedRoundTripBps = longCost !== null && hlCost !== null && ltCost !== null
    ? r2(longCost + 0.5 * hlCost + 0.5 * ltCost + extraSlip)
    : null;

  const validHours = Number.isFinite(input.holdingHours) && input.holdingHours > 0 ? input.holdingHours : 72;
  const weightedNetAprAfterCost = weightedRoundTripBps !== null
    ? r6(weightedNetAnn - (weightedRoundTripBps / 10_000) * (8760 / validHours))
    : null;
  const weightedNetUsd = weightedRoundTripBps !== null
    ? r6(input.notional * (weightedNetAnn * (validHours / 8760) - weightedRoundTripBps / 10_000))
    : null;

  let weightedNetCapitalApr: number | null = null;
  if (isSyntheticSpotVenue(longLeg.venue) && weightedNetAprAfterCost !== null) {
    const perpLev = input.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage;
    const bufPct = input.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
    const capMult = 1 + 1 / (perpLev > 0 ? perpLev : 10) + (bufPct >= 0 ? bufPct : 12) / 100;
    weightedNetCapitalApr = r6(weightedNetAprAfterCost / capMult);
  }

  return {
    assetKey: input.assetKey,
    symbol: input.symbol,
    totalNotionalUsd: input.notional,
    thresholdUsd,
    splitRatioLabel: '50/50',
    longVenue: longLeg.venue,
    longVenueName: longLeg.venueName,
    longContractSymbol: longLeg.contractSymbol,
    longAnn: longLeg.annualized,
    hlLeg: {
      venue: hlShortLeg.venue,
      venueName: hlShortLeg.venueName,
      contractSymbol: hlShortLeg.contractSymbol,
      weightPct: 50,
      notionalUsd: halfFirst,
      shortAnn: hlShortLeg.annualized,
      pairNetAnn: hlPairNetAnn,
      legFrictionBps: hlCost,
      volume24hUsd: hlShortLeg.volume24hUsd,
      openInterestUsd: hlShortLeg.openInterestUsd,
    },
    lighterLeg: {
      venue: lighterShortLeg.venue,
      venueName: lighterShortLeg.venueName,
      contractSymbol: lighterShortLeg.contractSymbol,
      weightPct: 50,
      notionalUsd: halfSecond,
      shortAnn: lighterShortLeg.annualized,
      pairNetAnn: lighterPairNetAnn,
      legFrictionBps: ltCost,
      volume24hUsd: lighterShortLeg.volume24hUsd,
      openInterestUsd: lighterShortLeg.openInterestUsd,
    },
    weightedNetAnn,
    weightedRoundTripBps,
    weightedNetAprAfterCost,
    weightedNetCapitalApr,
    weightedNetUsd,
    reason: `单标的空头名义 $${input.notional.toLocaleString('en-US')} ≥ $${thresholdUsd.toLocaleString('en-US')}，按 50/50 均分至 ${hlShortLeg.venueName} 与 ${lighterShortLeg.venueName} 将单所插针/ADL 尾部敞口减半`,
  };
}
