// 单次调仓计划的纯函数：阶段判定、目标数量、差额取整、交叉校验与归零保护（docs/exdiv-arb.md《KORU 12/29 事件与单次调仓计划》）。
// 数量一律用 src/decimal.ts 的定点整数运算；浮点只用于展示和阈值比较，不参与委托数量。
import { ContractError } from '../contracts.ts';
import { decimal, floorToStep, fromUnits, units } from '../decimal.ts';
import type { ExDivHedgeBase, ExDivPlanPhase, ExDivPlanPrices, ExDivRebalancePlan } from './types.ts';

/** 收盘后等指数价落定的时间。 */
export const PLAN_SETTLE_MS = 2 * 60_000;
/** 调仓收盘前暂停新开仓的提前量。 */
export const PLAN_FREEZE_BEFORE_MS = 10 * 60_000;
/** 自动调仓只在调仓收盘后这段时间内执行。 */
export const PLAN_AUTO_WINDOW_MS = 30 * 60_000;
export const PLAN_CROSS_CHECK_LIMIT_BP = 150;
/** 1 + L·r 不高于此值时基金已接近归零，公式失效。 */
export const PLAN_MIN_FACTOR = 0.05;
/** 差额名义低于对冲腿名义的这个比例时不下单。 */
export const PLAN_FLOOR_RATIO = 0.002;
export const PLAN_AUTO_MAX_ATTEMPTS = 3;
const DEFAULT_MIN_NOTIONAL_USD = 5;

const SCALE = 10n ** 18n;
const PRICE_RE = /^\d{1,7}(?:\.\d{1,8})?$/;

export interface PlanPhaseInfo {
  phase: ExDivPlanPhase;
  /** 收盘已过、价格尚在落定的 2 分钟。 */
  settling: boolean;
  nextPhaseAt: number | null;
}

export function planPhase(plan: Pick<ExDivRebalancePlan, 'anchorCloseUtcMs' | 'rebalanceCloseUtcMs'>, at: number): PlanPhaseInfo {
  const entryFrom = plan.anchorCloseUtcMs + PLAN_SETTLE_MS;
  const freezeFrom = plan.rebalanceCloseUtcMs - PLAN_FREEZE_BEFORE_MS;
  const windowFrom = plan.rebalanceCloseUtcMs + PLAN_SETTLE_MS;
  const windowEnd = plan.rebalanceCloseUtcMs + PLAN_AUTO_WINDOW_MS;
  if (at < entryFrom) return { phase: 'pre_anchor', settling: at >= plan.anchorCloseUtcMs, nextPhaseAt: entryFrom };
  if (at < freezeFrom) return { phase: 'entry', settling: false, nextPhaseAt: freezeFrom };
  if (at < windowFrom) return { phase: 'frozen', settling: at >= plan.rebalanceCloseUtcMs, nextPhaseAt: windowFrom };
  if (at < windowEnd) return { phase: 'rebalance', settling: false, nextPhaseAt: windowEnd };
  return { phase: 'post', settling: false, nextPhaseAt: null };
}

/** 本次开仓按哪一次收盘配比；阶段不允许或缺价格时返回 null。 */
export function planEntryBase(plan: ExDivRebalancePlan, at: number): Omit<ExDivHedgeBase, 'entryTheoPrice'> | null {
  const { phase } = planPhase(plan, at);
  const prices = phase === 'entry' ? plan.anchor : phase === 'rebalance' || phase === 'post' ? plan.rebalance : undefined;
  if (!prices) return null;
  return {
    leverage: plan.leverage, leg1: prices.leg1, leg2: prices.leg2, source: prices.source,
    anchoredOn: phase === 'entry' ? 'anchor' : 'rebalance',
  };
}

/** 带计划的事件此刻不能开仓的原因；可开仓返回 null。 */
export function planOpenBlock(plan: ExDivRebalancePlan, at: number): string | null {
  const { phase, settling } = planPhase(plan, at);
  if (phase === 'pre_anchor') {
    return settling ? '锚定收盘价落定中，收盘后 2 分钟起可建仓' : '尚未到锚定收盘，此时建仓需要多于一次调仓';
  }
  if (phase === 'entry') return plan.anchor ? null : '缺少锚定收盘价，等待采集或人工录入';
  if (phase === 'frozen') return '调仓收盘前后暂停新开仓，等调仓价落定';
  return plan.rebalance ? null : '缺少调仓收盘价，等待采集或人工录入';
}

/** 人工录入或接口返回的收盘价：正数、至多 8 位小数，规范成十进制字符串。 */
export function normalizePlanPrice(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !PRICE_RE.test(raw.trim())) {
    throw new ContractError(400, 'invalid_plan_price', `${label}须为正数（至多 8 位小数）`);
  }
  const value = decimal(raw.trim());
  if (units(value) <= 0n) throw new ContractError(400, 'invalid_plan_price', `${label}须为正数`);
  return value;
}

function leverageUnits(leverage: number): bigint {
  if (!Number.isFinite(leverage) || leverage === 0 || Math.abs(leverage) > 10) {
    throw new ContractError(409, 'invalid_plan', '调仓计划的倍数无效');
  }
  return units(decimal(leverage.toFixed(4)));
}

const abs = (value: bigint): bigint => value < 0n ? -value : value;

/** 目标对冲数量 |L| × 首腿数量 × 首腿收盘价 ÷ 对冲腿收盘价，18 位小数截断，未按步长取整。 */
export function hedgeTargetQty(leg1Qty: string, base: Pick<ExDivHedgeBase, 'leverage' | 'leg1' | 'leg2'>): string {
  const qty = units(leg1Qty), price1 = units(base.leg1), price2 = units(base.leg2);
  if (qty < 0n || price1 <= 0n || price2 <= 0n) throw new ContractError(409, 'invalid_plan', '调仓计划的数量或价格无效');
  return fromUnits(qty * abs(leverageUnits(base.leverage)) * price1 / (SCALE * price2));
}

/** 1 + L·r 的分子（已乘 SCALE·E0），r 为对冲标的调仓收盘价相对锚定价的涨跌。 */
function factorNumerator(leverage: number, anchorLeg2: string, rebalanceLeg2: string): { numerator: bigint; anchor: bigint; rebalance: bigint } {
  const anchor = units(anchorLeg2), rebalance = units(rebalanceLeg2);
  if (anchor <= 0n || rebalance <= 0n) throw new ContractError(409, 'invalid_plan', '调仓计划的收盘价无效');
  return { numerator: anchor * SCALE + leverageUnits(leverage) * (rebalance - anchor), anchor, rebalance };
}

/** 新目标 = 旧目标 ×（1 + L·r）÷（1 + r）。1 + L·r 不为正时返回 0，调用方须先过归零保护。 */
export function rebalancedTargetQty(oldTargetQty: string, leverage: number, anchorLeg2: string, rebalanceLeg2: string): string {
  const { numerator, rebalance } = factorNumerator(leverage, anchorLeg2, rebalanceLeg2);
  const old = units(oldTargetQty);
  if (old < 0n) throw new ContractError(409, 'invalid_plan', '调仓计划的目标数量无效');
  if (numerator <= 0n) return '0';
  return fromUnits(old * numerator / (SCALE * rebalance));
}

export interface PlanCrossCheck {
  /** 1 + L·r。 */
  factor: number;
  leg2ChangeBp: number;
  /** 首腿实际涨跌 ÷（1 + L·r）− 1，单位 bp。 */
  deviationBp: number;
  exceeded: boolean;
  /** 1 + L·r ≤ 0.05：基金接近归零，一律拒绝调仓。 */
  nearZero: boolean;
}

/** 用首腿自己的两次收盘价复核 1 + L·r。仅用于放行判断与展示，不参与数量计算。 */
export function planCrossCheck(
  leverage: number,
  anchor: Pick<ExDivPlanPrices, 'leg1' | 'leg2'>,
  rebalance: Pick<ExDivPlanPrices, 'leg1' | 'leg2'>,
): PlanCrossCheck {
  const { numerator, anchor: anchorLeg2 } = factorNumerator(leverage, anchor.leg2, rebalance.leg2);
  // 归零保护按定点比较：numerator ÷ (SCALE·E0) ≤ 0.05。
  const nearZero = numerator * 20n <= SCALE * anchorLeg2;
  const r = Number(rebalance.leg2) / Number(anchor.leg2) - 1;
  const factor = 1 + leverage * r;
  const actual = Number(rebalance.leg1) / Number(anchor.leg1);
  const deviationBp = factor > 0 && Number.isFinite(actual) ? (actual / factor - 1) * 10_000 : Number.POSITIVE_INFINITY;
  return {
    factor, leg2ChangeBp: r * 10_000, deviationBp,
    exceeded: !(Math.abs(deviationBp) <= PLAN_CROSS_CHECK_LIMIT_BP), nearZero,
  };
}

export interface PlanDelta {
  direction: 'increase' | 'decrease';
  /** 委托数量（非负，按步长向下取整；减仓不超过当前数量）。 */
  quantity: string;
  /** 带符号差额，正数加仓、负数减仓。 */
  signed: string;
}

/** 差额 = 目标 − 当前对冲腿数量，按合约步长向零取整。 */
export function planDelta(currentQty: string, targetQty: string, stepSize: string): PlanDelta {
  const current = units(currentQty), target = units(targetQty);
  if (current < 0n || target < 0n) throw new ContractError(409, 'invalid_plan', '调仓数量无效');
  if (target >= current) {
    const quantity = floorToStep(fromUnits(target - current), stepSize);
    return { direction: 'increase', quantity, signed: quantity };
  }
  const quantity = floorToStep(fromUnits(current - target), stepSize);
  return { direction: 'decrease', quantity, signed: units(quantity) === 0n ? '0' : `-${quantity}` };
}

/** 不下单的名义下限：max(最小下单额, 对冲腿名义 × 0.2%)。 */
export function planFloorUsd(minNotional: number | null, hedgeNotionalUsd: number): number {
  const min = minNotional !== null && minNotional > 0 ? minNotional : DEFAULT_MIN_NOTIONAL_USD;
  return Math.max(min, Math.max(0, hedgeNotionalUsd) * PLAN_FLOOR_RATIO);
}

/** 差额低于下限（或不足一个最小数量）时不下单，视同已到位。 */
export function planBelowFloor(params: {
  quantity: string; price: number; currentQty: string; minNotional: number | null; minQty: string | null;
}): { below: boolean; floorUsd: number; notionalUsd: number } {
  const quantity = Number(params.quantity);
  const notionalUsd = quantity * params.price;
  const floorUsd = planFloorUsd(params.minNotional, Number(params.currentQty) * params.price);
  const underMinQty = params.minQty !== null && units(params.quantity) < units(params.minQty);
  return { below: !(quantity > 0) || underMinQty || !(notionalUsd >= floorUsd), floorUsd, notionalUsd };
}

/** 首腿理论价：基准收盘价 ×（1 + L × 对冲标的自基准以来的涨跌）。 */
export function planTheoPrice(base: Pick<ExDivHedgeBase, 'leverage' | 'leg1' | 'leg2'>, leg2Now: number): number | null {
  const leg1 = Number(base.leg1), leg2 = Number(base.leg2);
  if (!(leg1 > 0) || !(leg2 > 0) || !(leg2Now > 0)) return null;
  const theo = leg1 * (1 + base.leverage * (leg2Now / leg2 - 1));
  return theo > 0 ? theo : null;
}
