// Apyx 独立监控模块共享数据模型与纯比率计算（docs/apyx.md）。
import { APYX_REFERENCE } from './contracts.ts';
import { scaleBigInt } from './abi.ts';

export type ApyxHistoryRange = '24h' | '7d' | '30d' | '90d' | 'all';
export const APYX_HISTORY_RANGES: readonly ApyxHistoryRange[] = ['24h', '7d', '30d', '90d', 'all'];

export type ApyxRatioZone = 'premium' | 'normal' | 'stress' | 'dip_watch' | 'extreme_dip' | 'unknown';

export interface ApyxSourceHealth {
  ok: boolean;
  at: number | null;
  error: string | null;
  detail: string | null;
}

export interface ApyxProtocolMetrics {
  apxTotalSupply: number | null;
  apyTotalSupply: number | null;
  apyTotalAssetsInApx: number | null;
  /** ERC-4626 convertToAssets(1e18)：1 枚 apyUSD 对应多少枚 apxUSD。 */
  apyVaultRate: number | null;
  /** 锁仓进 apyUSD 金库的 apxUSD 占比（0–100）。 */
  stakedSharePct: number | null;
  /** 链上 Accountable + Chainlink 封顶抵押率（0x2037...23b4，<=1.0）。 */
  cappedCr: number | null;
  cappedCrRoundId: string | null;
  cappedCrUpdatedAt: number | null;
  /** 预言机是否已超 2 小时未更新（仅在主网 RPC 新鲜健康时才为 true；RPC 断线或快照陈旧时恒为 false，防休市误判）。 */
  cappedCrOffHours: boolean;
  /** 本次 Capped CR 读数对应的主网 RPC 采样是否健康且未过期（true 时 cappedCrOffHours 才代表真实链上休市）。 */
  cappedCrSampleFresh?: boolean;
  /** 最近一次成功读取 Capped CR 的主网 RPC 采样时间戳（毫秒；RPC 失败时不推进）。 */
  cappedCrSampleAt?: number | null;
  /** Capped CR 明确四态分类：active（盘中活跃）/ off_hours（RPC 健康且链上 CR >2h 未更）/ stale_feed（RPC 断线或过期）/ unknown（尚无读数）。 */
  cappedCrState?: 'active' | 'off_hours' | 'stale_feed' | 'unknown';
  /** Chainlink STRC/USD 喂价（0xf4d2...8d23）。 */
  strcOracleUsd: number | null;
  strcOracleUpdatedAt: number | null;
  /** 当前 CR 轮次更新时刻的 STRC 价格，是实时理论 CR 的折算基准；取不到时为 null。 */
  strcRefUsd: number | null;
  strcRefAt: number | null;
  strcRefSource: StrcRefSource | null;
  /** STRC 永续现价相对 strcRefUsd 的涨跌幅（%）。 */
  strcVsRefPct: number | null;
  /** 理论 apyUSD 官方净值（美元）= cappedCr * apyVaultRate。 */
  apyOfficialNavUsd: number | null;
  /** 链上 Capped CR 是否处于 1.00 封顶区间（此时向下折算偏保守）。 */
  cappedCrAtCap: boolean;
  /** 全天候实时理论 CR（需要链上 Capped CR、该轮次更新时刻的 STRC 基准价与新鲜 STRC 永续价，不覆盖官方 CR）。 */
  estimatedLiveCr: number | null;
  estimatedLiveBeta: number;
  /** apyVaultRate 历史高水位基线（合并落盘历史与运行期观测，供 P0-5/P2 净值回撤判断）。 */
  apyVaultRatePeak?: number | null;
  /** apyVaultRate 相对历史高水位的回撤（bps，非负；正常生息期为 0）。 */
  apyVaultRateDrawdownBps?: number | null;
  /** apyVaultRate 相对历史高水位的回撤百分比（%，非负）。 */
  apyVaultRateDrawdownPct?: number | null;
  /** apxTotalSupply 滚动窗口基线（用于检测异常增发，默认近 24h 内最早有效基线）。 */
  apxSupplyBaseline?: number | null;
  /** apxSupplyBaseline 对应的采样时间戳（毫秒）。 */
  apxSupplyBaselineAt?: number | null;
  /** apxTotalSupply 相对基线的变化率（%，正数表示净增发）。 */
  apxSupplyChangePct?: number | null;
  /** STRC/USD 预言机相对 Capped CR 预言机更新时间差（秒，正值表示 STRC 预言机晚于 CR 更新）。 */
  oracleTimeSkewSec?: number | null;
  /** Capped CR 预言机已停更时长（毫秒，用于 P0-5 7 天绝对超时硬顶判断）。 */
  cappedCrAgeMs?: number | null;
}

/** Curve StableSwap-NG 链上数学参数（全部大整数以十进制字符串无损透传，供 fl-infra 本地 0ms BigInt 预筛）。 */
export interface CurvePoolMathParams {
  /** StableSwap-NG 放大系数 A（链上 A() 整数字符串）。 */
  amp: string | null;
  /** 换币费率（1e10 标度整数字符串）。 */
  feeRaw: string | null;
  /** 动态偏离费率乘数（1e10 标度整数字符串，null 表示未读到）。 */
  offpegFeeMultiplierRaw: string | null;
  /** coin0（base）链上原始最小单位余额（整数字符串）。 */
  baseBalanceRaw: string | null;
  /** coin1（quote）链上原始最小单位余额（整数字符串）。 */
  quoteBalanceRaw: string | null;
  baseDecimals: number;
  quoteDecimals: number;
}

export interface CurveDepthTierQuote {
  amount: number;
  /** buy: 用 quote 买入 base；sell: 卖出 base 换 quote。 */
  buyEffPrice: number | null;
  buySlippageBps: number | null;
  buyAvailable: boolean;
  buyReason: string | null;
  sellEffPrice: number | null;
  sellSlippageBps: number | null;
  sellAvailable: boolean;
  sellReason: string | null;
}

export interface CurvePoolMetrics {
  id: 'apx_usdc' | 'apy_apx';
  name: string;
  address: string;
  baseSymbol: string;
  quoteSymbol: string;
  coinsVerified: boolean;
  baseBalance: number | null;
  quoteBalance: number | null;
  /** 按现货价折算的 quote 侧占池子总价值比例（0–100，越低代表池子越失衡/流动性枯竭）。 */
  quoteSharePct: number | null;
  /** 池子估算总 TVL（美元，仅当可换算为美元时有效）。 */
  tvlUsd: number | null;
  /** 1k 小单探测买价（买入 1 base 需支付多少 quote）。 */
  spotBuyPrice: number | null;
  /** 1k 小单探测卖价（卖出 1 base 可获得多少 quote）。 */
  spotSellPrice: number | null;
  spotMidPrice: number | null;
  spotSpreadBps: number | null;
  tiers: CurveDepthTierQuote[];
  /** 同块采集的 StableSwap-NG 数学参数（A / fee / offpeg_fee_multiplier / 原始余额），供下游 0ms 本地预筛。 */
  math?: CurvePoolMathParams | null;
}

export type MorphoBorrowApySource = 'onchain_irm' | 'rest' | null;

export interface MorphoMarketMetrics {
  marketId: string;
  label: string;
  source: 'onchain_irm' | 'rest' | 'onchain_fallback';
  listed: boolean | null;
  collateralSymbol: string;
  collateralAddress: string;
  loanSymbol: string;
  loanAddress: string;
  lltv: number;
  /** 链上预言机价（单位：loan / collateral）。 */
  oraclePrice: number | null;
  /** 相对二级市场现货价的预言机偏离（正值表示预言机高于现货，单位 %）。 */
  oracleVsSpotPct: number | null;
  supplyAssets: number | null;
  borrowAssets: number | null;
  liquidityAssets: number | null;
  supplyUsd: number | null;
  borrowUsd: number | null;
  liquidityUsd: number | null;
  /** 仅在美元估值使用 Curve 报价时记录 RPC 采样时间，独立于 Morpho 状态更新时间。 */
  rpcPriceAt?: number;
  /** 利用率（0–1）。 */
  utilization: number | null;
  /** 借款年化（小数，如 0.325 = 32.5%）。 */
  borrowApy: number | null;
  /** 借款年化来源：优先链上 AdaptiveCurveIrm（onchain_irm），其余扩展池取 rest。 */
  borrowApySource?: MorphoBorrowApySource;
  /** 存款年化（小数）。 */
  supplyApy: number | null;
  /** 链上每秒借款利率原始整数字符串（1e18 WAD，仅链上直读可用时提供）。 */
  borrowRatePerSecondRaw?: string | null;
  /** 链上 AdaptiveCurveIrm.rateAtTarget 原始整数字符串（1e18 WAD，供交易后利率估算）。 */
  rateAtTargetRaw?: string | null;
  /** 链上 IMorphoOracle.price() 原始整数字符串（1e36 标度）。 */
  oraclePriceRaw?: string | null;
  /** Morpho 市场链上 lastUpdate 时间戳（毫秒）。 */
  lastUpdate?: number | null;
  /** Morpho 市场链上协议费率原始整数字符串（1e18 WAD）。 */
  feeRaw?: string | null;
}

export interface MorphoFlashLoanCaps {
  apyUsd: number | null;
  apxUsd: number | null;
  usdc: number | null;
  apyUsdValueUsd: number | null;
}

export interface StrcVenueQuote {
  venue: string;
  symbol: string;
  markPrice: number | null;
  bid: number | null;
  ask: number | null;
  spreadBps: number | null;
  /** 年化资金费率（小数，负值表示空头付费）。 */
  fundingAnnualized: number | null;
  fundingIntervalHours: number | null;
  fundingUpdatedAt?: number | null;
  updatedAt: number | null;
}

export type StrcRefSource = 'binance_kline' | 'hyperliquid_kline' | 'chainlink';

export interface StrcComparisonMetrics {
  source: 'monitor' | 'binance_public' | 'hyperliquid_public' | 'none';
  primaryVenue: string | null;
  markPrice: number | null;
  fundingAnnualized: number | null;
  oraclePrice: number | null;
  perpVsOraclePct: number | null;
  venues: StrcVenueQuote[];
}

export interface ApyxRatios {
  /** 核心脱锚比率：apxUSD 现货中间价 / 链上 Capped CR。 */
  apxToCr: number | null;
  apxToCrDiscountPct: number | null;
  /** 脱锚区间分类。 */
  zone: ApyxRatioZone;
  /** 休市参考：apxUSD / 休市估算实时锚（β=0.80）。 */
  apxToEstimatedCr: number | null;
  apxToEstimatedCrDiscountPct: number | null;
  /** apyUSD 二级市场汇率 / ERC-4626 金库净值（反映 20 天冷却期折价）。 */
  apyToVault: number | null;
  apyToVaultDiscountPct: number | null;
  /** apyUSD 隐含美元价（apxUSD 美元价 * Curve apyUSD/apxUSD）。 */
  apyImpliedUsd: number | null;
  /** apyUSD 隐含美元价 / 官方净值 (CR * apyVaultRate)。 */
  apyToOfficialNav: number | null;
  apyToOfficialNavDiscountPct: number | null;
  /** 对照：apxUSD / (STRC 永续 / 100)。 */
  apxToStrc100: number | null;
  apxToStrc100DiscountPct: number | null;
  /** 相对 128 天历史中位数 (0.9865) 的回归空间（百分比，正值表示低于中位数）。 */
  reversionToMedianPct: number | null;
}

export interface ApyxStorageStatus {
  persisted: boolean;
  degraded: boolean;
  error: string | null;
  oracleRounds: number;
  sampleCount: number;
  backfillState: 'idle' | 'running' | 'done' | 'partial';
  oldestOracleAt: number | null;
  latestOracleAt: number | null;
  oldestSampleAt: number | null;
  latestSampleAt: number | null;
}

export interface ApyxAlertsSummary {
  enabled: boolean;
  activeRuleCount: number;
  recentCount: number;
  swapScanOk: boolean;
}

export interface ApyxSnapshotView {
  generatedAt: number;
  blockNumber: number | null;
  blockTimestamp: number | null;
  staleAfterMs: number;
  stale: boolean;
  pollIntervalMs: number;
  activeViewer: boolean;
  sources: {
    rpc: ApyxSourceHealth;
    morpho: ApyxSourceHealth & {
      /** Morpho API 是否读完市场列表，旧快照可能缺省。 */
      discoveryComplete?: boolean;
    };
    strc: ApyxSourceHealth;
  };
  storage: ApyxStorageStatus;
  protocol: ApyxProtocolMetrics;
  ratios: ApyxRatios;
  reference: typeof APYX_REFERENCE;
  curves: {
    apxUsdc: CurvePoolMetrics;
    apyApx: CurvePoolMetrics;
  };
  morpho: {
    flashLoanCaps: MorphoFlashLoanCaps;
    markets: MorphoMarketMetrics[];
  };
  strc: StrcComparisonMetrics;
  alertsSummary?: ApyxAlertsSummary;
}

export interface ApyxSamplePoint {
  at: number;
  cappedCr: number | null;
  apxUsd: number | null;
  apyInApx: number | null;
  apyVaultRate: number | null;
  apyImpliedUsd: number | null;
  strcUsd: number | null;
  apxToCr: number | null;
  apyToVault: number | null;
  apyToNav: number | null;
  curveUsdcBal: number | null;
  morphoUsdcUtil: number | null;
  morphoUsdcBorrowApy: number | null;
  morphoApxUtil: number | null;
  morphoApxBorrowApy: number | null;
}

export interface ApyxOracleRoundPoint {
  roundId: string;
  at: number;
  cr: number;
}

export interface ApyxHistoryView {
  range: ApyxHistoryRange;
  from: number;
  to: number;
  generatedAt: number;
  storage: ApyxStorageStatus;
  reference: typeof APYX_REFERENCE;
  samples: ApyxSamplePoint[];
  oracleRounds: ApyxOracleRoundPoint[];
}

export function roundNum(value: number | null, digits = 6): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function ratioAndPct(numerator: number | null, denominator: number | null): { ratio: number | null; pct: number | null } {
  if (numerator === null || denominator === null || !Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return { ratio: null, pct: null };
  }
  const ratio = numerator / denominator;
  return { ratio: roundNum(ratio, 5), pct: roundNum((ratio - 1) * 100, 2) };
}

export function classifyRatioZone(apxToCr: number | null): ApyxRatioZone {
  if (apxToCr === null || !Number.isFinite(apxToCr)) return 'unknown';
  if (apxToCr >= APYX_REFERENCE.peg) return 'premium';
  if (apxToCr >= APYX_REFERENCE.stressMedian) return 'normal';
  if (apxToCr > APYX_REFERENCE.dipTrigger) return 'stress';
  if (apxToCr > APYX_REFERENCE.extremeDip) return 'dip_watch';
  return 'extreme_dip';
}

/**
 * 全天候实时理论 CR 估算（docs/apyx.md）：
 * 只要同时具备链上 Capped CR、该 CR 轮次更新时刻的 STRC 基准价与新鲜 STRC 永续现价，即按 β=0.80 折算实时理论 CR，
 * 上限封顶 1.0，绝不覆盖官方链上 Capped CR。保留 offHours 参数位兼容既有调用签名（忽略开关限制）。
 */
export function computeOffHoursAnchor(
  cappedCr: number | null,
  strcRefUsd: number | null,
  strcPerpUsd: number | null,
  _offHours = true,
  beta = APYX_REFERENCE.offHoursBeta,
): number | null {
  if (cappedCr === null || strcRefUsd === null || strcPerpUsd === null) return null;
  if (cappedCr <= 0 || strcRefUsd <= 0 || strcPerpUsd <= 0) return null;
  const delta = (strcPerpUsd - strcRefUsd) / strcRefUsd;
  const est = cappedCr * (1 + beta * delta);
  if (!Number.isFinite(est) || est <= 0) return null;
  return roundNum(Math.min(APYX_REFERENCE.peg, est), 6);
}

export function computeCurveTier(params: {
  amount: number;
  spotBuy: number | null;
  spotSell: number | null;
  buyOutBase: number | null;
  buyOk: boolean;
  sellOutQuote: number | null;
  sellOk: boolean;
}): CurveDepthTierQuote {
  const { amount, spotBuy, spotSell, buyOutBase, buyOk, sellOutQuote, sellOk } = params;
  const buyValid = buyOk && buyOutBase !== null && Number.isFinite(buyOutBase) && buyOutBase > 0;
  const buyEffPrice = buyValid ? roundNum(amount / buyOutBase, 5) : null;
  const buySlippageBps = buyEffPrice !== null && spotBuy !== null && spotBuy > 0
    ? roundNum(((buyEffPrice - spotBuy) / spotBuy) * 10_000, 1)
    : null;

  const sellValid = sellOk && sellOutQuote !== null && Number.isFinite(sellOutQuote) && sellOutQuote > 0;
  const sellEffPrice = sellValid ? roundNum(sellOutQuote / amount, 5) : null;
  const sellSlippageBps = sellEffPrice !== null && spotSell !== null && spotSell > 0
    ? roundNum(((spotSell - sellEffPrice) / spotSell) * 10_000, 1)
    : null;

  return {
    amount,
    buyEffPrice,
    buySlippageBps,
    buyAvailable: buyValid,
    buyReason: buyValid ? null : '池子流动性不足或报价回退',
    sellEffPrice,
    sellSlippageBps,
    sellAvailable: sellValid,
    sellReason: sellValid ? null : '池子流动性不足或报价回退',
  };
}

/** Morpho Blue 预言机精度换算：rawPrice / 10^(36 + loanDecimals - collateralDecimals)。 */
export function computeMorphoOraclePrice(rawPrice: bigint | null, loanDecimals: number, collateralDecimals: number): number | null {
  if (rawPrice === null || rawPrice <= 0n) return null;
  const exp = 36 + loanDecimals - collateralDecimals;
  if (exp < 0 || exp > 48) return null;
  return roundNum(scaleBigInt(rawPrice, exp, 8), 6);
}

export function computeApyxRatios(input: {
  apxSpotMid: number | null;
  apyInApxMid: number | null;
  cappedCr: number | null;
  estimatedLiveCr: number | null;
  apyVaultRate: number | null;
  strcPerpUsd: number | null;
}): ApyxRatios {
  const { apxSpotMid, apyInApxMid, cappedCr, estimatedLiveCr, apyVaultRate, strcPerpUsd } = input;
  const cr = ratioAndPct(apxSpotMid, cappedCr);
  const est = ratioAndPct(apxSpotMid, estimatedLiveCr);
  const vault = ratioAndPct(apyInApxMid, apyVaultRate);
  const apyImpliedUsd = apxSpotMid !== null && apyInApxMid !== null && apxSpotMid > 0 && apyInApxMid > 0
    ? roundNum(apxSpotMid * apyInApxMid, 5)
    : null;
  const officialNav = cappedCr !== null && apyVaultRate !== null && cappedCr > 0 && apyVaultRate > 0
    ? cappedCr * apyVaultRate
    : null;
  const nav = ratioAndPct(apyImpliedUsd, officialNav);
  const strc100 = strcPerpUsd !== null && strcPerpUsd > 0 ? strcPerpUsd / 100 : null;
  const strc = ratioAndPct(apxSpotMid, strc100);
  const reversionToMedianPct = cr.ratio !== null && cr.ratio > 0
    ? roundNum(((APYX_REFERENCE.median128d - cr.ratio) / cr.ratio) * 100, 2)
    : null;

  return {
    apxToCr: cr.ratio,
    apxToCrDiscountPct: cr.pct,
    zone: classifyRatioZone(cr.ratio),
    apxToEstimatedCr: est.ratio,
    apxToEstimatedCrDiscountPct: est.pct,
    apyToVault: vault.ratio,
    apyToVaultDiscountPct: vault.pct,
    apyImpliedUsd,
    apyToOfficialNav: nav.ratio,
    apyToOfficialNavDiscountPct: nav.pct,
    apxToStrc100: strc.ratio,
    apxToStrc100DiscountPct: strc.pct,
    reversionToMedianPct,
  };
}

export function validHistoryRange(value: unknown): value is ApyxHistoryRange {
  return typeof value === 'string' && (APYX_HISTORY_RANGES as readonly string[]).includes(value);
}

export function rangeDurationMs(range: ApyxHistoryRange): number | null {
  switch (range) {
    case '24h': return 24 * 3_600_000;
    case '7d': return 7 * 86_400_000;
    case '30d': return 30 * 86_400_000;
    case '90d': return 90 * 86_400_000;
    case 'all': return null;
  }
}
