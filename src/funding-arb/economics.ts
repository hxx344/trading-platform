// 页面与后台回放共用相同的结算时点、成本和资金占用口径。所有收益均以单腿目标金额为基准。
import { depthEstimateExpired, type PerpetualDepthEstimate, type PerpetualDepthLeg } from '../vendor/perpetual-execution.ts';
import { computeSpotPerpCapitalRequired, isSyntheticSpotVenue } from './strategies.ts';
import type {
  FundingArbBookSpread,
  FundingArbCostEstimate,
  FundingArbPairStability,
  FundingArbVenueLeg,
  PairSettledLookupResult,
} from './types.ts';

export interface FundingArbEconomicsParams {
  notional: number;
  holdingHours: number;
  leverage: number;
  bufferPct: number;
  slippageBps: number;
}

export const DEFAULT_FUNDING_ARB_ECONOMICS: FundingArbEconomicsParams = {
  notional: 1000, holdingHours: 72, leverage: 1, bufferPct: 20, slippageBps: 2,
};

export interface FundingArbEconomicsOptions extends Partial<FundingArbEconomicsParams> {
  now?: number;
  /** 策略 5A 期现组合的永续空腿杠杆（默认 10x，即 90.9% 期现配比）。 */
  perpLeverage?: number;
  /** 策略 5A 期现组合的同账号 Spot USDC 热备盾缓冲比例（百分比 0–100，默认 12%）。 */
  spotUsdcBufferPct?: number;
  /** 只查本地缓存，结果为 monitor.perpetual.depth 的原始回包。 */
  lookupDepth?: (long: FundingArbVenueLeg, short: FundingArbVenueLeg, notional: number) => PerpetualDepthEstimate | null | undefined;
}

export interface FundingArbEconomics extends FundingArbEconomicsParams {
  status: 'verified' | 'estimated' | 'observe';
  kind: 'carry' | 'carryBasis' | 'spike' | null;
  feasible: boolean;
  /** 双腿为同一标的的不同场所，且都有已核实的合约身份。 */
  identityVerified: boolean;
  /** 可进入下一轮深度核验的基础组合。无历史时可以估算实时情景，但仍列为观察。 */
  screenable: boolean;
  reasons: string[];
  depthStatus: 'pending' | 'insufficient' | 'stale' | 'verified' | 'unsupported';
  depthAt: number | null;
  depthSlipBps: number | null;
  depthCapacityUsd: number | null;
  longPayments: number | null;
  shortPayments: number | null;
  costBps: number | null;
  costUsd: number | null;
  currentFundingUsd: number | null;
  historyFundingUsd: number | null;
  fundingUsd: number | null;
  netUsd: number | null;
  net24hUsd: number | null;
  net72hUsd: number | null;
  net168hUsd: number | null;
  paybackHours: number | null;
  basisToleranceBps: number | null;
  capitalUsd: number;
  capitalReturnPct: number | null;
}

const HOUR = 3_600_000;
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const fresh = (t: unknown, now: number, age: number): t is number =>
  finite(t) && t > 0 && t <= now + 5000 && now - t <= age;
const fundingFresh = (leg: FundingArbVenueLeg, now: number) =>
  fresh(leg.fundingAt, now, leg.venue === 'variational' ? 90_000 : 300_000);

type Depth = Pick<FundingArbEconomics, 'depthStatus' | 'depthAt' | 'depthSlipBps' | 'depthCapacityUsd'>;

export function inspectDepth(
  long: FundingArbVenueLeg, short: FundingArbVenueLeg, notional: number, now: number,
  lookup: FundingArbEconomicsOptions['lookupDepth'],
): Depth {
  const unverified = (depthStatus: Depth['depthStatus'], depthAt: number | null = null): Depth =>
    ({ depthStatus, depthAt, depthSlipBps: null, depthCapacityUsd: null });
  if (
    long.venue === 'variational'
    || short.venue === 'variational'
    || isSyntheticSpotVenue(long.venue)
    || isSyntheticSpotVenue(short.venue)
  ) return unverified('unsupported');
  const data = lookup?.(long, short, notional);
  if (data == null) return unverified('pending');
  if (data.notional !== notional || data.notionalCurrency !== 'USDT') return unverified('insufficient');
  const age = Math.min(data.staleAfterMs, 10_000);
  const at = data.generatedAt;
  if (!finite(at)) return unverified('stale');
  const { long: a, short: b } = data;
  const times = [at, a?.sourceTime, b?.sourceTime, a?.receivedAt, b?.receivedAt].filter(finite);
  // 超前的时间说明来源不可信。只是到龄的结果退回待核，等下一次复核，不把已证实的深度当成失败。
  if (times.some(t => t > now + 5000)) return unverified('stale', at);
  if (depthEstimateExpired(data, now) || times.some(t => now - t > age)) return unverified('pending', at);
  const matches = (book: PerpetualDepthLeg, leg: FundingArbVenueLeg) =>
    book.exchange === leg.venue && book.symbol === leg.contractSymbol && book.quoteCurrency === leg.quoteCurrency;
  if (!a || !b || !matches(a, long) || !matches(b, short)) {
    return unverified('insufficient', at);
  }
  if (!fresh(a.sourceTime, now, age) || !fresh(b.sourceTime, now, age)
    || !fresh(a.receivedAt, now, age) || !fresh(b.receivedAt, now, age)
    || Math.abs(a.sourceTime - b.sourceTime) > 5_000 || Math.abs(a.receivedAt - b.receivedAt) > 5_000) {
    return unverified('stale', at);
  }
  const depthAt = Math.min(at, a.sourceTime, b.sourceTime, a.receivedAt, b.receivedAt);
  const depthCapacityUsd = finite(a.capacityQuantity) && a.capacityQuantity >= 0
    && finite(b.capacityQuantity) && b.capacityQuantity >= 0 && finite(a.vwap) && a.vwap > 0
    ? Math.min(a.capacityQuantity, b.capacityQuantity) * a.vwap : null;
  if (data.complete !== true || a.complete !== true || b.complete !== true
    || !finite(data.entrySlippagePct) || data.entrySlippagePct < 0 || data.entrySlippagePct > 100
    || depthCapacityUsd === null || depthCapacityUsd < notional * (1 - 1e-8)
    || !finite(data.quantity) || data.quantity <= 0
    || !finite(a.filledNotional) || Math.abs(a.filledNotional / notional - 1) > 1e-8
    || !finite(a.filledQuantity) || Math.abs(a.filledQuantity / data.quantity - 1) > 1e-8
    || !finite(b.filledQuantity) || Math.abs(b.filledQuantity / data.quantity - 1) > 1e-8
    || !finite(b.filledNotional) || b.filledNotional / notional < 0.5 || b.filledNotional / notional > 2) {
    return { ...unverified('insufficient', depthAt), depthCapacityUsd };
  }
  // entrySlippagePct 已扣除一档开仓基差，只把新增冲击按对称平仓再计一次。
  return { depthStatus: 'verified', depthAt, depthSlipBps: data.entrySlippagePct * 200, depthCapacityUsd };
}

interface Schedule {
  first: number;
  step: number;
  rate: number;
  historical: number | null;
}

function schedule(leg: FundingArbVenueLeg, now: number, historyAnn: number | undefined): Schedule | null {
  const { intervalHours, nextFundingAt, annualized } = leg;
  if (!fundingFresh(leg, now) || !finite(intervalHours) || intervalHours <= 0 || intervalHours > 168
    || !finite(nextFundingAt) || nextFundingAt <= now || nextFundingAt > now + intervalHours * HOUR + 5_000
    || !finite(annualized) || (leg.rate !== null && !finite(leg.rate))) return null;
  const step = Math.round(intervalHours * HOUR);
  // 结算倒计时可能先于费率更新进入下个周期，不把旧费率当成新一轮的证据。
  if (step <= 0 || !finite(leg.fundingAt) || leg.fundingAt < nextFundingAt - step) return null;
  return {
    first: nextFundingAt - now,
    step,
    rate: leg.rate ?? annualized * intervalHours / 8760,
    historical: finite(historyAnn) ? historyAnn * intervalHours / 8760 : null,
  };
}

const count = (leg: Schedule, ms: number) => ms < leg.first ? 0 : 1 + Math.floor((ms - leg.first) / leg.step);

function forecast(
  long: Schedule | null, short: Schedule | null, notional: number, cost: number | null, hours: number,
) {
  const ms = hours * HOUR;
  const longPayments = long && count(long, ms);
  const shortPayments = short && count(short, ms);
  const currentFundingUsd = long && short && longPayments !== null && shortPayments !== null
    ? (shortPayments * short.rate - longPayments * long.rate) * notional : null;
  const historyFundingUsd = long && short && longPayments !== null && shortPayments !== null
    && short.historical !== null && long.historical !== null
    ? (shortPayments * short.historical - longPayments * long.historical) * notional : null;
  const fundingUsd = currentFundingUsd === null || historyFundingUsd === null
    ? currentFundingUsd : Math.min(currentFundingUsd, historyFundingUsd);
  const netUsd = cost !== null && fundingUsd !== null ? fundingUsd - cost : null;
  return { longPayments, shortPayments, currentFundingUsd, historyFundingUsd, fundingUsd, netUsd };
}

/** 持有期内首次覆盖往返成本的结算时点，同一时刻的两腿合并后再判断。 */
function payback(long: Schedule | null, short: Schedule | null, hours: number, costBps: number | null) {
  if (!long || !short || costBps === null) return null;
  if (costBps === 0) return 0;
  // 常见情况是两腿均为正费率，只有空腿结算时才可能回本，反之亦然。
  const longIncome = long.rate < 0 || (long.historical ?? 0) < 0;
  const shortIncome = short.rate > 0 || (short.historical ?? 0) > 0;
  if (!longIncome && !shortIncome) return null;
  let a = long.first;
  let b = short.first;
  let n = 0;
  let m = 0;
  // 封顶以防异常的秒级周期造成全市场计算阻塞。
  for (let i = 0; i < 4096; i++) {
    const t = !longIncome ? b : !shortIncome ? a : Math.min(a, b);
    if (t > hours * HOUR) break;
    if (!longIncome) n = count(long, t);
    else if (a === t) { n++; a += long.step; }
    if (!shortIncome) m = count(short, t);
    else if (b === t) { m++; b += short.step; }
    const current = m * short.rate - n * long.rate;
    const history = short.historical !== null && long.historical !== null
      ? m * short.historical - n * long.historical : current;
    if (Math.min(current, history) * 10_000 >= costBps) return t / HOUR;
  }
  return null;
}

interface Metrics {
  netAnn: number;
  book: FundingArbBookSpread;
  cost: FundingArbCostEstimate;
  stability: FundingArbPairStability | null;
  sampled: FundingArbPairStability | null;
  settled: PairSettledLookupResult | null;
}

export function computeFundingArbEconomics(
  long: FundingArbVenueLeg, short: FundingArbVenueLeg, options: FundingArbEconomicsOptions,
  { cost, book, netAnn, stability, sampled, settled }: Metrics,
): FundingArbEconomics {
  const {
    notional = DEFAULT_FUNDING_ARB_ECONOMICS.notional, holdingHours = DEFAULT_FUNDING_ARB_ECONOMICS.holdingHours,
    leverage = DEFAULT_FUNDING_ARB_ECONOMICS.leverage, bufferPct = DEFAULT_FUNDING_ARB_ECONOMICS.bufferPct,
    slippageBps = DEFAULT_FUNDING_ARB_ECONOMICS.slippageBps,
    now = Math.max(long.fundingAt, short.fundingAt),
  } = options;
  const depth = inspectDepth(long, short, notional, now, options.lookupDepth);
  const history = settled ? settled.stability : sampled;
  const histAnn = settled?.ann ?? sampled?.meanDiff;
  const a = schedule(long, now, settled?.longAnn ?? history?.meanLongAnn);
  const b = schedule(short, now, settled?.shortAnn ?? history?.meanShortAnn);
  const costBps = cost.roundTripBps === null ? null
    : cost.execMode === 'maker' ? 0 : cost.roundTripBps + slippageBps + (depth.depthSlipBps ?? 0);
  const costUsd = costBps === null ? null : costBps * notional / 10_000;
  const capitalUsd = isSyntheticSpotVenue(long.venue)
    ? computeSpotPerpCapitalRequired(notional, options.perpLeverage, options.spotUsdcBufferPct)
    : 2 * notional / leverage * (1 + bufferPct / 100);
  const projection = forecast(a, b, notional, costUsd, holdingHours);
  const { netUsd } = projection;
  const reasons: string[] = [];
  if (long.marketStatus !== 'open' || short.marketStatus !== 'open') reasons.push('市场休市或状态未确认');
  const identityVerified = long.assetKey === short.assetKey && long.venue !== short.venue
    && long.historyIdentity !== null && short.historyIdentity !== null;
  if (!identityVerified) reasons.push('双腿合约身份未核实');
  if (netAnn <= 0 || stability?.directionFlipped || (histAnn !== undefined && histAnn <= 0)) {
    reasons.push('当前或历史费差非正，或方向已反转');
  }
  if (cost.execMode === 'maker') reasons.push('挂单零摩擦仅供参考');
  if (!cost.complete) reasons.push(cost.missingNote ?? '缺少往返成本');
  if (book.openSpreadBps === null || book.closeSpreadBps === null) reasons.push(book.note ?? '缺少开平仓基差');
  if (book.crossCurrency) reasons.push('跨计价币未核实往返汇率');
  else if (long.quoteCurrency !== 'USDT' && depth.depthStatus !== 'verified') reasons.push('缺少兑 USDT 汇率');
  if (!fundingFresh(long, now) || !fundingFresh(short, now)) {
    reasons.push('资金费数据过期');
  }
  if (book.openSpreadBps !== null && (!fresh(long.bidAskAt, now, 60_000) || !fresh(short.bidAskAt, now, 60_000))) {
    reasons.push('盘口已过期');
  }
  if (!a || !b) reasons.push('下次结算时间、周期或本期费率未确认');
  if (depth.depthStatus === 'stale') reasons.push('深度报价时间错位或超前');
  if (depth.depthStatus === 'insufficient') reasons.push('目标金额深度不足或合约未核实');
  if (depth.depthStatus === 'unsupported') {
    reasons.push(
      isSyntheticSpotVenue(long.venue) || isSyntheticSpotVenue(short.venue)
        ? 'HyperCore 期现合成腿未核实目标金额多档深度'
        : 'Variational 分档报价未核实目标金额深度',
    );
  }
  const screenable = reasons.length === 0;
  if (histAnn === undefined || (a && b && projection.historyFundingUsd === null)) reasons.push('缺少双腿历史测算，仅参考当前费率');
  else if (!settled && sampled?.shortSample) reasons.push('本地采样覆盖不足');
  if (!settled && sampled && !fresh(sampled.latestAt, now, 30 * 60_000)) reasons.push('本地采样中断');
  const status = reasons.length > 0 ? 'observe' : depth.depthStatus === 'verified' ? 'verified' : 'estimated';
  if (depth.depthStatus === 'pending') reasons.push('仅按一档估算，目标金额深度待核实');
  if (netUsd !== null && netUsd <= 0) reasons.push('持有期内净收益非正');
  const feasible = status === 'verified' && netUsd !== null && netUsd > 0;
  let kind: FundingArbEconomics['kind'] = null;
  if (histAnn !== undefined && netAnn > 0) {
    if (netAnn - histAnn >= Math.max(0.2, Math.abs(histAnn), 2 * (stability?.stdDiff ?? 0))) kind = 'spike';
    else if (histAnn > 0 && !stability?.directionFlipped && !stability?.shortSample
      && (stability?.grade === 'high' || stability?.grade === 'medium') && book.openSpreadBps !== null) {
      const openBps = book.openSpreadBps - (depth.depthSlipBps ?? 0) / 2;
      if (openBps > 0) kind = 'carryBasis';
      else if (costBps !== null && openBps >= -costBps) kind = 'carry';
    }
  }
  const netAt = (hours: number) => netUsd === null || hours === holdingHours
    ? netUsd : forecast(a, b, notional, costUsd, hours).netUsd;
  return {
    notional, holdingHours, leverage, bufferPct, slippageBps, status, kind, feasible, identityVerified, screenable, reasons,
    depthAt: depth.depthAt, depthStatus: depth.depthStatus, depthSlipBps: depth.depthSlipBps,
    depthCapacityUsd: depth.depthCapacityUsd,
    longPayments: projection.longPayments, shortPayments: projection.shortPayments,
    currentFundingUsd: projection.currentFundingUsd, historyFundingUsd: projection.historyFundingUsd,
    fundingUsd: projection.fundingUsd, netUsd, costBps, costUsd, capitalUsd,
    net24hUsd: netAt(24), net72hUsd: netAt(72), net168hUsd: netAt(168),
    paybackHours: payback(a, b, holdingHours, costBps),
    basisToleranceBps: netUsd === null ? null : netUsd / notional * 10_000,
    capitalReturnPct: netUsd === null ? null : netUsd / capitalUsd * 100,
  };
}
