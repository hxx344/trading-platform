// 除息套利净收益定价引擎（纯函数，覆盖路径 A / B / C；docs/exdiv-arb.md）。
import { computeNyCutoffUtcMs, isNyStandardTime } from './calendar.ts';
import {
  currentFundingInterval, effectiveLegQuoteAt, type DepthLevel, type ExDivEvent, type ExDivEventQuote, type ExDivLegQuote, type ExDivPricing,
  type ExDivSide, type ExDivWarningCode,
} from './types.ts';

export interface PricingOptions {
  nowMs: number;
  notionalLeg1Usd: number;
  binanceTakerFeeBp: number;
  hlTakerFeeBp: number;
  maxQuoteAgeMs: number;
  exitHoldMinutes: number;
  /**
   * 可选：计划提前建仓窗口（分钟）。
   * 榜单/规则规划视角传入后，资金费按 max(nowMs, cutoffUtcMs - entryLeadMinutes*60_000) 到除息后平仓估算，
   * 避免对十几天后的远期事件按“此刻立即开仓并持有十几天”累加几十期资金费；
   * 立即开仓预览不传该项，仍按 nowMs 实时起算。
   */
  entryLeadMinutes?: number;
}

const HOUR_MS = 3_600_000;
const MIN_LIQUIDITY_24H_USD = 2_000_000;
const WIDE_BASIS_BP = 40;

/**
 * 统计 (fromMs, toMs] 区间内 Binance 资金费结算次数（按 UTC 整点每 intervalHours 小时结算一次，默认 8h 即 00/08/16 UTC）。
 */
export function countBinanceFundingSettlements(fromMs: number, toMs: number, intervalHours = 8): number {
  if (toMs <= fromMs) return 0;
  const stepMs = Math.max(1, Math.round(intervalHours)) * HOUR_MS;
  const firstAfter = Math.floor(fromMs / stepMs) * stepMs + stepMs;
  if (firstAfter > toMs) return 0;
  return Math.floor((toMs - firstAfter) / stepMs) + 1;
}

type BinanceWindow = NonNullable<ExDivPricing['binanceWindow']>;

/** 美股特殊分红另行结算。首腿截止提前 20 秒，为成交核对、币安对冲留出时间。 */
export function binanceDividendWindow(event: ExDivEvent): BinanceWindow | undefined {
  if (event.path !== 'C' || event.exemptionStatus === 'verified') return undefined;
  const settlement = computeNyCutoffUtcMs(event.exDate);
  const reduceOnlyFrom = settlement - 30 * 60_000;
  return {
    settlement, hourlyFrom: settlement - 4 * HOUR_MS, reduceOnlyFrom,
    entryDeadline: Math.min(event.cutoffUtcMs, reduceOnlyFrom - 20_000),
  };
}

export function openBlockReason(event: ExDivEvent, at: number, window = binanceDividendWindow(event)): string | null {
  if (at >= event.cutoffUtcMs) return '已到美股夜盘除息切价时刻';
  if (event.path === 'C') {
    if (!window) return '币安合约在豁免名单内，无特殊分红资金费';
    if (event.leg1.symbol.slice(4) + 'USDT' !== event.leg2.symbol) return '路径 C 双腿标的不一致';
    if (at >= window.entryDeadline) return '已过开仓截止，币安只减仓前预留 20 秒对冲';
    if (event.binanceDividendUsd === undefined) return '币安公告金额待核，仅观察';
    if (!(event.binanceDividendUsd > 0)) return '币安公告金额为零，仅观察';
  }
  if (event.path === 'A' && !(event.leg1.dividendUsd > 0)) return '本期分红待核，仅观察';
  return null;
}

/** 用 16–20 ET 的五个整点替换同一窗口的常规结算，左右均按 (from, to] 计数。 */
export function countDividendFundingSettlements(from: number, to: number, interval: number, window: BinanceWindow): number {
  const { hourlyFrom, settlement } = window;
  const before = hourlyFrom - 1;
  // 调频期间交易所返回 1h，20:01 ET 后按常规 8h 估算，不能把 1h 延续到次日。
  const normal = interval === 1 && from >= hourlyFrom - 30 * 60_000 && from < settlement + 60_000 ? 8 : interval;
  return countBinanceFundingSettlements(from, Math.min(to, before), normal)
    + countBinanceFundingSettlements(Math.max(from, before), Math.min(to, settlement), 1)
    + countBinanceFundingSettlements(Math.max(from, settlement), to, normal);
}

/** 统计 (fromMs, toMs] 区间内 Hyperliquid 每小时整点资金费结算次数。 */
export function countHyperliquidFundingSettlements(fromMs: number, toMs: number): number {
  return countBinanceFundingSettlements(fromMs, toMs, 1);
}

/**
 * 估算在 L2 盘口上按指定名义金额吃单的滑点（相对最优价的 bp，不含半价差）。
 * 若盘口为空返回 null；若深度不足以吃满该名义金额，按最后档外推并标记 depthInsufficient。
 */
export function estimateBookSlippageBp(
  levels: readonly DepthLevel[],
  referencePrice: number,
  notionalUsd: number,
): { slippageBp: number; depthInsufficient: boolean } | null {
  if (!levels.length || !(referencePrice > 0) || !(notionalUsd > 0)) return null;
  let remainingUsd = notionalUsd;
  let totalQty = 0;
  let totalUsd = 0;
  for (const level of levels) {
    if (!(level.price > 0) || !(level.size > 0)) continue;
    const levelUsd = level.price * level.size;
    const takeUsd = Math.min(remainingUsd, levelUsd);
    totalUsd += takeUsd;
    totalQty += takeUsd / level.price;
    remainingUsd -= takeUsd;
    if (remainingUsd <= 1e-9) break;
  }
  if (!(totalQty > 0)) return null;
  const vwap = totalUsd / totalQty;
  const rawBp = (Math.abs(vwap - referencePrice) / referencePrice) * 10_000;
  if (remainingUsd > 1e-6) {
    // 盘口深度不足：保守附加剩余比例惩罚
    const shortfallRatio = remainingUsd / notionalUsd;
    return { slippageBp: rawBp + shortfallRatio * 50, depthInsufficient: true };
  }
  return { slippageBp: rawBp, depthInsufficient: false };
}

/** 计算一条腿单边吃单相对 mid 的成本（半价差 + 深度滑点，bp）。 */
function legOneWayImpactBp(quote: ExDivLegQuote, side: ExDivSide, notionalUsd: number): { bp: number; thin: boolean } {
  const halfSpreadBp = quote.mid > 0 ? ((quote.ask - quote.bid) / (2 * quote.mid)) * 10_000 : 0;
  const book = side === 'long' ? quote.asks : quote.bids;
  const top = side === 'long' ? quote.ask : quote.bid;
  const depth = estimateBookSlippageBp(book, top, notionalUsd);
  return {
    bp: Math.max(0, halfSpreadBp) + (depth ? depth.slippageBp : 5),
    thin: notionalUsd > 0 && (depth === null || depth.depthInsufficient === true),
  };
}

/** 单腿持仓方向对应的资金费净成本（小数，正值=支出，负值=净收入）。 */
function legFundingCostRate(side: ExDivSide, fundingRate: number, settlements: number): number {
  if (settlements <= 0 || !Number.isFinite(fundingRate)) return 0;
  // 多头付正费率、收负费率；空头收正费率、付负费率
  return (side === 'long' ? 1 : -1) * fundingRate * settlements;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;

/**
 * 综合计算单个除息事件的实时净收益拆解、风控警告与可执行性。
 */
export function computeEventPricing(
  event: ExDivEvent,
  quote: ExDivEventQuote | null,
  options: PricingOptions,
): ExDivPricing {
  const { nowMs, notionalLeg1Usd, binanceTakerFeeBp, hlTakerFeeBp, maxQuoteAgeMs, exitHoldMinutes, entryLeadMinutes } = options;
  const ratio = event.leg2.notionalRatio;
  const notionalLeg2Usd = round2(notionalLeg1Usd * ratio);
  const totalNotionalUsd = round2(notionalLeg1Usd + notionalLeg2Usd);
  const msToCutoff = event.cutoffUtcMs - nowMs;
  const warnings: ExDivWarningCode[] = [];
  const blockReasons: string[] = [];

  if (event.exemptionStatus === 'unverified') {
    warnings.push('exemption_unverified');
  }
  if (event.path === 'C') {
    warnings.push('cross_settlement_usdc_usdt');
  }
  if (msToCutoff <= 0) warnings.push('past_cutoff');
  const binanceWindow = binanceDividendWindow(event);
  const reason = openBlockReason(event, nowMs, binanceWindow);
  if (reason) blockReasons.push(reason);
  const holdEndMs = Math.max(nowMs, event.cutoffUtcMs + Math.max(0, exitHoldMinutes) * 60_000);
  const fundingStartMs = entryLeadMinutes !== undefined && Number.isFinite(entryLeadMinutes) && entryLeadMinutes > 0
    ? Math.min(holdEndMs, Math.max(nowMs, event.cutoffUtcMs - entryLeadMinutes * 60_000))
    : nowMs;
  const missedEntry = binanceWindow && fundingStartMs >= binanceWindow.entryDeadline;
  const earlyExit = binanceWindow && holdEndMs < binanceWindow.settlement;
  if (missedEntry && fundingStartMs > nowMs) blockReasons.push('计划建仓晚于币安开仓截止，请调整提前量');
  if (earlyExit) blockReasons.push('计划平仓早于币安特殊分红结算，请核对自定义切价');

  // 冬令时 EST（20:00 ET = 09:00 UTC+8）时，Binance 08:00 UTC+8 资金费结算在切价前 1 小时触发
  if (event.path !== 'C' && isNyStandardTime(event.cutoffUtcMs)) {
    warnings.push('winter_est_funding_trap');
  }

  function unavailable(): ExDivPricing {
    return {
      eventId: event.id,
      binanceWindow,
      entryBlock: reason,
      notionalLeg1Usd,
      notionalLeg2Usd,
      totalNotionalUsd,
      grossDividendLeg1Bp: 0,
      grossDividendTotalBp: 0,
      entryBasisBp: 0,
      feeCostLeg1Bp: 0,
      slippageCostLeg1Bp: 0,
      fundingCostLeg1Bp: 0,
      binanceFundingSettlements: 0,
      hlFundingSettlements: 0,
      netYieldLeg1Bp: 0,
      netYieldTotalBp: 0,
      expectedPnlUsd: 0,
      msToCutoff,
      warnings,
      executable: false,
      blockReasons,
      computedAt: nowMs,
    };
  }

  if (!quote || !quote.leg1 || !quote.leg2 || quote.error
    || quote.leg1.symbol !== event.leg1.symbol || quote.leg1.venue !== event.leg1.venue
    || quote.leg2.symbol !== event.leg2.symbol || quote.leg2.venue !== event.leg2.venue) {
    warnings.push('quote_missing');
    blockReasons.push(quote?.error ? `行情不可用：${quote.error}` : '缺少双腿实时行情');
    return unavailable();
  }
  const leg1Q = quote.leg1;
  const leg2Q = quote.leg2;
  const age1 = nowMs - effectiveLegQuoteAt(leg1Q);
  const age2 = nowMs - effectiveLegQuoteAt(leg2Q);
  if (quote.stale || age1 > maxQuoteAgeMs || age2 > maxQuoteAgeMs || age1 < -5_000 || age2 < -5_000) {
    warnings.push('quote_stale');
    blockReasons.push('双腿盘口行情已过期');
  }
  const leg1BookOk = Number.isFinite(leg1Q.bid) && leg1Q.bid > 0 && Number.isFinite(leg1Q.ask) && leg1Q.ask >= leg1Q.bid;
  const leg2BookOk = Number.isFinite(leg2Q.bid) && leg2Q.bid > 0 && Number.isFinite(leg2Q.ask) && leg2Q.ask >= leg2Q.bid;
  if (!leg1BookOk || !leg2BookOk) {
    if (!warnings.includes('quote_missing')) warnings.push('quote_missing');
    blockReasons.push('双腿盘口买一/卖一无效或倒挂');
  }
  const interval1 = currentFundingInterval(leg1Q, nowMs);
  const interval2 = currentFundingInterval(leg2Q, nowMs);
  if (interval1 === null || interval2 === null) {
    warnings.push('funding_interval_unknown');
    blockReasons.push('资金费周期缺失或过期，无法估算持仓成本和净收益');
    return unavailable();
  }

  // 1. 毛除息收益（按 Leg 1 名义 bp）
  // Path A: 做空豁免杠杆 ETF，获得 D1/P1
  // Path B: 双空，获得 D1/P1 + ratio * (D2/P2)
  // Path C: 特殊费率 -D/M 乘以多仓标记名义额，现金流为 D×币安持仓数量。未录入时仅供情景测算。
  const leg1Price = leg1Q.mid > 0 ? leg1Q.mid : leg1Q.markPrice;
  const leg2Price = leg2Q.mid > 0 ? leg2Q.mid : leg2Q.markPrice;
  const leg1IndexPrice = typeof leg1Q.indexPrice === 'number' && Number.isFinite(leg1Q.indexPrice) && leg1Q.indexPrice > 0
    ? leg1Q.indexPrice
    : null;
  const leg2IndexPrice = typeof leg2Q.indexPrice === 'number' && Number.isFinite(leg2Q.indexPrice) && leg2Q.indexPrice > 0
    ? leg2Q.indexPrice
    : null;
  // 路径 A 按指数价对齐二腿名义比例，深贴水时反映真实 EWY 委托名义与对应手续费/滑点/资金费成本；缺 indexPrice 回退名义比例
  const effectiveRatio = event.path === 'A' && leg1IndexPrice !== null && leg1Price > 0
    ? (leg2IndexPrice !== null && leg2Price > 0
        ? ratio * (leg1IndexPrice / leg1Price) * (leg2Price / leg2IndexPrice)
        : ratio * (leg1IndexPrice / leg1Price))
    : ratio;
  const effectiveNotionalLeg2Usd = round2(notionalLeg1Usd * effectiveRatio);
  const effectiveTotalNotionalUsd = round2(notionalLeg1Usd + effectiveNotionalLeg2Usd);
  const div1Rate = leg1Price > 0 ? event.leg1.dividendUsd / leg1Price : 0;
  const div2Rate = event.path === 'B' && leg2Price > 0 ? event.leg2.dividendUsd / leg2Price : 0;
  const bnBpPerDollar = binanceWindow && !missedEntry && !earlyExit && leg2Price > 0 ? ratio * 10_000 / leg2Price : 0;
  const grossDividendLeg1Bp = event.path === 'C'
    ? (event.binanceDividendUsd ?? event.leg1.dividendUsd) * bnBpPerDollar
    : (div1Rate + ratio * div2Rate) * 10_000;
  const grossDividendTotalBp = grossDividendLeg1Bp / (1 + effectiveRatio);

  // 2. 建仓基差成本：
  // - Path C：跨所同标的价差，买 BN 相对卖 HL 的溢价 (leg2Price - leg1Price) / leg1Price；
  // - Path A：做空豁免杠杆 ETF 相对币安指数价的永续贴水成本 max(0, (indexPrice - leg1Price) / leg1Price)，升水不虚增收益，缺 indexPrice 保持 0。
  const entryBasisBp = event.path === 'C' && leg1Price > 0
    ? ((leg2Price - leg1Price) / leg1Price) * 10_000
    : event.path === 'A' && leg1IndexPrice !== null && leg1Price > 0
      ? Math.max(0, ((leg1IndexPrice - leg1Price) / leg1Price) * 10_000)
      : 0;
  if (event.path === 'C' && entryBasisBp > WIDE_BASIS_BP) {
    warnings.push('hl_basis_wide');
  }

  // 3. 双边手续费（开+平 = 2x，按 Leg 1 名义归集）
  const leg1FeeBp = event.leg1.venue === 'hyperliquid-xyz' ? hlTakerFeeBp : binanceTakerFeeBp;
  const leg2FeeBp = event.leg2.venue === 'hyperliquid-xyz' ? hlTakerFeeBp : binanceTakerFeeBp;
  const feeCostLeg1Bp = 2 * (leg1FeeBp + effectiveRatio * leg2FeeBp);

  // 4. 双边滑点与价差冲击（开仓按当前盘口，平仓保守按同档估算）
  const open1 = legOneWayImpactBp(leg1Q, event.leg1.openSide, notionalLeg1Usd);
  const open2 = legOneWayImpactBp(leg2Q, event.leg2.openSide, effectiveNotionalLeg2Usd);
  const slippageCostLeg1Bp = 2 * (open1.bp + effectiveRatio * open2.bp);

  const lowVol = (leg1Q.volume24hUsd !== null && leg1Q.volume24hUsd < MIN_LIQUIDITY_24H_USD)
    || (leg2Q.volume24hUsd !== null && leg2Q.volume24hUsd < MIN_LIQUIDITY_24H_USD);
  if (open1.thin || open2.thin || lowVol) {
    warnings.push('low_liquidity');
  }

  // 5. 资金费按计划持仓区间计算。手动预览从当前时刻开始。
  const bnSettle1 = event.leg1.venue === 'binance'
    ? countBinanceFundingSettlements(fundingStartMs, holdEndMs, interval1)
    : 0;
  const bnSettle2 = binanceWindow
    ? countDividendFundingSettlements(fundingStartMs, holdEndMs, interval2, binanceWindow)
    : countBinanceFundingSettlements(fundingStartMs, holdEndMs, interval2);
  const hlSettle1 = event.leg1.venue === 'hyperliquid-xyz'
    ? countHyperliquidFundingSettlements(fundingStartMs, holdEndMs)
    : 0;

  const leg1FundingRateCost = legFundingCostRate(
    event.leg1.openSide,
    leg1Q.fundingRate,
    event.leg1.venue === 'hyperliquid-xyz' ? hlSettle1 : bnSettle1,
  );
  const leg2FundingRateCost = legFundingCostRate(event.leg2.openSide, leg2Q.fundingRate, bnSettle2);
  const fundingCostLeg1Bp = (leg1FundingRateCost + effectiveRatio * leg2FundingRateCost) * 10_000;

  const totalCostBp = entryBasisBp + feeCostLeg1Bp + slippageCostLeg1Bp + fundingCostLeg1Bp;
  const netYieldLeg1Bp = grossDividendLeg1Bp - totalCostBp;
  const breakEvenDividendUsd = bnBpPerDollar > 0 ? Math.max(0, totalCostBp / bnBpPerDollar) : undefined;
  const netYieldHighBp = bnBpPerDollar > 0 && event.binanceDividendUsd === undefined && event.capitalGainHighUsd !== undefined
    ? round2(event.capitalGainHighUsd * bnBpPerDollar - totalCostBp) : undefined;
  const netYieldTotalBp = netYieldLeg1Bp / (1 + effectiveRatio);
  const expectedPnlUsd = (notionalLeg1Usd * netYieldLeg1Bp) / 10_000;

  if (netYieldLeg1Bp <= 0) {
    warnings.push('negative_net_yield');
  }

  return {
    eventId: event.id,
    binanceWindow,
    entryBlock: reason,
    breakEvenDividendUsd,
    netYieldHighBp,
    notionalLeg1Usd: round2(notionalLeg1Usd),
    notionalLeg2Usd: effectiveNotionalLeg2Usd,
    totalNotionalUsd: effectiveTotalNotionalUsd,
    grossDividendLeg1Bp: round2(grossDividendLeg1Bp),
    grossDividendTotalBp: round2(grossDividendTotalBp),
    entryBasisBp: round2(entryBasisBp),
    feeCostLeg1Bp: round2(feeCostLeg1Bp),
    slippageCostLeg1Bp: round2(slippageCostLeg1Bp),
    fundingCostLeg1Bp: round2(fundingCostLeg1Bp),
    binanceFundingSettlements: Math.max(bnSettle1, bnSettle2),
    hlFundingSettlements: hlSettle1,
    netYieldLeg1Bp: round2(netYieldLeg1Bp),
    netYieldTotalBp: round2(netYieldTotalBp),
    expectedPnlUsd: round2(expectedPnlUsd),
    msToCutoff,
    warnings,
    executable: blockReasons.length === 0,
    blockReasons,
    computedAt: nowMs,
  };
}
