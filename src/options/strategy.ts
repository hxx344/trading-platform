// Strategy selection and the risk arithmetic, ported from the workbench's strategy.py and risk.py (commit 160e932).
// USD estimates are binary floats as there (they are limits and displays, never order fields); quantities stay decimal
// strings until the arithmetic needs a number.
import { isSunday, type OptionRow, type OptionType } from './market.ts';

export type StrategyMode = 'iron_condor' | 'short_strangle' | 'trend_m50';
export type TaskStrategyMode = StrategyMode | 'ai_custom' | 'manual_custom';
export const isCustomMode = (mode: TaskStrategyMode | null | undefined): mode is 'ai_custom' | 'manual_custom' => mode === 'ai_custom' || mode === 'manual_custom';
export type Side = 'Buy' | 'Sell';
export type CustomRiskType = 'defined' | 'calendar_covered' | 'naked_short';
export const STRATEGY_MODES: readonly StrategyMode[] = ['iron_condor', 'short_strangle', 'trend_m50'];
export const OPTION_SYMBOL_RE = /^BTC-\d{1,2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{2}-\d+(?:\.\d+)?-[CP](?:-USDT|-USDC)?$/;
export const legCount = (mode: TaskStrategyMode): number => mode === 'trend_m50' ? 1 : mode === 'short_strangle' ? 2 : 4;
/** Modes without protective wings: risk is the reserved short-option margin against maxMarginUsd. */
export const marginBound = (mode: TaskStrategyMode): boolean => mode === 'short_strangle' || mode === 'trend_m50';
/** Minimum and maximum time left before expiry for opening a custom / cross-expiry AI leg. */
export const CUSTOM_MIN_EXPIRY_MS = 2 * 3_600_000;
/** Cap below engine's 180-day closed-position retirement lookback (HISTORY_LIMIT_MS) with 30d settlement headroom. */
export const CUSTOM_MAX_EXPIRY_MS = 150 * 86_400_000;
export const CUSTOM_MAX_LEGS = 4;
/** M50 (docs/options.md, M50 均线择边): one short leg, |delta| 0.30, the expiry nearest 14 days and at least 2 days out. */
export const M50_DELTA = 0.30;
export const M50_TARGET_MS = 14 * 86_400_000;
export const M50_MIN_MS = 2 * 86_400_000;

export class StrategyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export interface Estimates {
  feeRate: number; feeCapPct: number; marginBufferPct: number; marginMode: 'REGULAR_MARGIN' | 'PORTFOLIO_MARGIN';
  mmFactor: number; maxImFactor: number; minImFactor: number; liquidationFeeRate: number;
}
export const DEFAULT_ESTIMATES: Estimates = { feeRate: 0.0003, feeCapPct: 0.07, marginBufferPct: 0.10, marginMode: 'REGULAR_MARGIN', mmFactor: 0.03, maxImFactor: 0.10, minImFactor: 0.05, liquidationFeeRate: 0.002 };

export interface PreviewLeg {
  symbol: string; side: Side; optionType: OptionType; strike: number; delta: number; qty: string; mark: number; targetDelta: number;
  estimatedFeeUsd: number; feeCapUsd: number; feeBasisPrice: number;
}
export interface Preview {
  mode: StrategyMode; unboundedLoss: boolean; expiry: number; legs: PreviewLeg[];
  netCreditUsd: number; maxLossUsd: number | null; maxProfitUsd: number; riskReward: number | null;
  estimatedMarginUsd: number; estimatedTradingCostUsd: number; estimatedInitialMarginUsd: number; estimatedMaintenanceMarginUsd: number;
  marginBasis: 'regular_order_im' | 'portfolio_loss_estimate'; marginMode: Estimates['marginMode']; marginBufferPct: number; feeRate: number; feeCapPct: number;
  index: number | null; marketAt: number;
}

const round = (value: number, digits: number): number => { const scale = 10 ** digits; return Math.round(value * scale) / scale; };
const nearest = (rows: OptionRow[], target: number): OptionRow => rows.reduce((best, row) => Math.abs(Math.abs(row.delta) - target) < Math.abs(Math.abs(best.delta) - target) ? row : best);

/** The earliest future Sunday expiry in the chain. */
export function chooseExpiry(rows: readonly OptionRow[], now: number): number {
  const expiries = [...new Set(rows.filter(row => row.expiry > now && isSunday(row.expiry)).map(row => row.expiry))].sort((a, b) => a - b);
  if (!expiries.length) throw new StrategyError('no_sunday_expiry', '期权链里没有未来的周日到期');
  return expiries[0]!;
}

/** A leg as risk sees it: role, strike, quantity, the price it is bounded by, and for short strangles the margin bounds. */
export interface RiskLeg {
  side: Side; optionType: OptionType; strike: number; qty: number; expiry: number; mark: number;
  priceBound: number; priceFloor?: number; priceCeiling?: number; marginBound?: number;
}

/** The complete original structure, never a set of residual fills. */
export function validateStructure(legs: Record<string, Pick<RiskLeg, 'side' | 'optionType' | 'strike' | 'qty' | 'expiry'>>, mode: StrategyMode): void {
  const values = Object.values(legs);
  if (mode === 'trend_m50') {
    if (values.length !== 1 || values[0]!.side !== 'Sell') throw new StrategyError('structure', 'M50 要求恰好一条卖出腿');
    const leg = values[0]!;
    if (!Number.isFinite(leg.qty) || leg.qty <= 0 || !Number.isFinite(leg.strike) || leg.strike <= 0 || !Number.isSafeInteger(leg.expiry)) throw new StrategyError('structure', '数量、行权价或到期日无效');
    return;
  }
  const roles = new Map(values.map(leg => [`${leg.optionType}|${leg.side}`, leg]));
  const expected = mode === 'iron_condor' ? ['Call|Sell', 'Put|Sell', 'Call|Buy', 'Put|Buy'] : ['Call|Sell', 'Put|Sell'];
  if (values.length !== legCount(mode) || roles.size !== expected.length || expected.some(role => !roles.has(role))) throw new StrategyError('structure', mode === 'iron_condor' ? '风险检查要求四条平衡的腿' : '风险检查要求恰好两条卖出 Call / Put 腿');
  if (values.some(leg => !Number.isFinite(leg.qty) || leg.qty <= 0 || !Number.isFinite(leg.strike) || leg.strike <= 0)) throw new StrategyError('structure', '数量或行权价无效');
  if (new Set(values.map(leg => leg.qty)).size !== 1) throw new StrategyError('structure', '各腿数量须相同');
  const strike = (role: string): number => roles.get(role)!.strike;
  if (mode === 'iron_condor' && !(strike('Put|Buy') < strike('Put|Sell') && strike('Put|Sell') < strike('Call|Sell') && strike('Call|Sell') < strike('Call|Buy'))) throw new StrategyError('structure', '铁鹰行权价顺序不对');
  if (strike('Put|Sell') >= strike('Call|Sell')) throw new StrategyError('structure', '卖出 Put 行权价须低于卖出 Call');
  const expiries = new Set(values.map(leg => leg.expiry));
  if (expiries.size !== 1 || values.some(leg => !isSunday(leg.expiry))) throw new StrategyError('structure', '各腿须同一个周日到期');
}

/** Expiry loss of a balanced condor at its bounded execution prices. */
export function maximumLoss(legs: Record<string, RiskLeg>): number {
  validateStructure(legs, 'iron_condor');
  const values = Object.values(legs);
  if (values.some(leg => !Number.isFinite(leg.priceBound) || leg.priceBound <= 0)) throw new StrategyError('price', '执行价无效');
  const role = (key: string) => values.find(leg => `${leg.optionType}|${leg.side}` === key)!;
  const qty = values[0]!.qty;
  const width = Math.max(role('Call|Buy').strike - role('Call|Sell').strike, role('Put|Sell').strike - role('Put|Buy').strike);
  const credit = values.reduce((sum, leg) => sum + (leg.side === 'Sell' ? 1 : -1) * leg.qty * leg.priceBound, 0);
  const loss = Math.max(0, width * qty - credit);
  if (!Number.isFinite(loss)) throw new StrategyError('price', '组合风险无法计算');
  return loss;
}

export interface MarginContext extends Estimates { index: number }

/** Regular option order IM of one short leg at one sell price, fees included (Bybit's published formula). */
export function shortOrderMargin(leg: Pick<RiskLeg, 'optionType' | 'strike' | 'qty' | 'mark'>, context: MarginContext, price: number): number {
  if (!(context.index > 0) || !Number.isFinite(context.index)) throw new StrategyError('margin', '卖腿保证金预算需要有效的 BTC 指数');
  if (!(price > 0) || !Number.isFinite(price) || !(leg.mark > 0) || !Number.isFinite(leg.mark)) throw new StrategyError('margin', '卖腿保证金预算需要有效的标记价与执行价');
  const { index } = context, mark = leg.mark, qty = leg.qty;
  const otm = leg.optionType === 'Call' ? Math.max(0, leg.strike - index) : Math.max(0, index - leg.strike);
  const positionMm = (Math.max(context.mmFactor * index, context.mmFactor * mark) + mark + context.liquidationFeeRate * index) * qty;
  const orderImPrime = (Math.max(context.maxImFactor * index - otm, context.minImFactor * index) + Math.max(price, mark)) * qty;
  const fee = Math.min(context.feeRate * index, context.feeCapPct * price) * qty;
  const value = Math.max(orderImPrime, positionMm) + fee - price * qty;
  if (!Number.isFinite(value) || value < 0) throw new StrategyError('margin', '卖腿保证金无法计算');
  return value;
}

/** Each leg reserves its worst IM over every price it was ever sent at; favourable prices never free it. */
export function reserveShortMargin(legs: Record<string, RiskLeg>, context: MarginContext, mode: StrategyMode = 'short_strangle'): { legs: Record<string, RiskLeg>; total: number } {
  if (!marginBound(mode)) throw new StrategyError('structure', '铁鹰不按卖腿保证金预留');
  validateStructure(legs, mode);
  const proposed: Record<string, RiskLeg> = {};
  for (const [symbol, leg] of Object.entries(legs)) {
    const price = leg.priceBound, floor = leg.priceFloor ?? price, ceiling = leg.priceCeiling ?? price, old = leg.marginBound ?? 0;
    if ([price, floor, ceiling].some(value => !Number.isFinite(value) || value <= 0) || !(floor <= price && price <= ceiling)) throw new StrategyError('margin', '卖腿执行价界限无效');
    if (!Number.isFinite(old) || old < 0) throw new StrategyError('margin', '已预留保证金无效');
    // IM falls then rises in a short order's price: both ends cover its worst value over every price used so far.
    proposed[symbol] = { ...leg, priceFloor: floor, priceCeiling: ceiling, marginBound: Math.max(old, shortOrderMargin(leg, context, floor), shortOrderMargin(leg, context, ceiling)) };
  }
  const total = Object.values(proposed).reduce((sum, leg) => sum + leg.marginBound!, 0) * (1 + context.marginBufferPct);
  if (!Number.isFinite(total)) throw new StrategyError('margin', '卖腿保证金预算无法计算');
  return { legs: proposed, total };
}

/** build_strategy: the legs for a mode on the nearest Sunday expiry, with premium, risk, fee and margin estimates. */
export function buildStrategy(chain: readonly OptionRow[], { now, qty, mode, index, estimates, marketAt, trendSide }: { now: number; qty: string; mode: StrategyMode; index: number | null; estimates: Estimates; marketAt: number; trendSide?: OptionType | null }): Preview {
  if (mode === 'trend_m50') {
    if (!trendSide) throw new StrategyError('no_signal', 'M50 还没有当天的均线信号');
    return buildTrend(chain, { now, qty, side: trendSide, index, estimates, marketAt });
  }
  const quantity = Number(qty);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new StrategyError('quantity', '数量须为正数');
  const unbounded = mode === 'short_strangle';
  const usable = chain.filter(row => Number.isFinite(row.delta) && Math.abs(row.delta) > 0 && Math.abs(row.delta) <= 1 && row.mark > 0 && row.strike > 0);
  if (!usable.length) throw new StrategyError('no_chain', '期权链没有可用的价格与 delta');
  const expiry = chooseExpiry(usable, now);
  const rows = usable.filter(row => row.expiry === expiry);
  const calls = rows.filter(row => row.optionType === 'Call').sort((a, b) => a.strike - b.strike);
  const puts = rows.filter(row => row.optionType === 'Put').sort((a, b) => a.strike - b.strike);
  if (!calls.length || !puts.length) throw new StrategyError('missing_option_side', '所选到期日缺少可用的 Call 或 Put');
  const shortCall = nearest(calls, 0.45), shortPut = nearest(puts, 0.45);
  if (shortPut.strike >= shortCall.strike) throw new StrategyError('short_strike_order', '卖出 Put 行权价须低于卖出 Call');
  const leg = (row: OptionRow, side: Side, target: number): PreviewLeg => ({ symbol: row.symbol, side, optionType: row.optionType, strike: row.strike, delta: row.delta, qty, mark: row.mark, targetDelta: target, estimatedFeeUsd: 0, feeCapUsd: 0, feeBasisPrice: 0 });
  const legs = [leg(shortCall, 'Sell', 0.45), leg(shortPut, 'Sell', 0.45)];
  let maxLoss: number | null = null;
  const credit = (): number => legs.reduce((sum, item) => sum + (item.side === 'Sell' ? 1 : -1) * item.mark * quantity, 0);
  if (!unbounded) {
    const longCalls = calls.filter(row => row.strike > shortCall.strike), longPuts = puts.filter(row => row.strike < shortPut.strike);
    if (!longCalls.length || !longPuts.length) throw new StrategyError('missing_protective_wings', '卖腿外侧找不到保护腿');
    const longCall = nearest(longCalls, 0.10), longPut = nearest(longPuts, 0.10);
    legs.push(leg(longCall, 'Buy', 0.10), leg(longPut, 'Buy', 0.10));
    const width = Math.max(longCall.strike - shortCall.strike, shortPut.strike - longPut.strike);
    maxLoss = Math.max(0, width * quantity - credit());
  }
  const net = credit();
  validateStructure(Object.fromEntries(legs.map(item => [item.symbol, { ...item, qty: quantity, expiry }])), mode);
  if (unbounded && !(index !== null && index > 0)) throw new StrategyError('no_index', '卖腿保证金估算需要有效的 BTC 指数');
  const basis = index && index > 0 ? index : Math.max(...rows.map(row => row.strike));
  // Passive estimate: buys at bid 1, sells at ask 1.
  const bySymbol = new Map(rows.map(row => [row.symbol, row]));
  let fees = 0, orderIm = 0, maintenance = 0;
  for (const item of legs) {
    const row = bySymbol.get(item.symbol)!;
    const price = (item.side === 'Buy' ? row.bid : row.ask) || item.mark;
    if (!Number.isFinite(price) || price <= 0) throw new StrategyError('price', '期权链执行价无效');
    const fee = Math.min(estimates.feeRate * basis, estimates.feeCapPct * price) * quantity;
    item.estimatedFeeUsd = round(fee, 8); item.feeCapUsd = round(estimates.feeCapPct * price * quantity, 8); item.feeBasisPrice = round(price, 8);
    fees += fee;
    if (item.side === 'Buy') { orderIm += price * quantity + fee; continue; }
    const otm = item.optionType === 'Call' ? Math.max(0, row.strike - basis) : Math.max(0, basis - row.strike);
    const positionMm = (Math.max(estimates.mmFactor * basis, estimates.mmFactor * row.mark) + row.mark + estimates.liquidationFeeRate * basis) * quantity;
    const orderImPrime = (Math.max(estimates.maxImFactor * basis - otm, estimates.minImFactor * basis) + Math.max(price, row.mark)) * quantity;
    orderIm += Math.max(orderImPrime, positionMm) + fee - price * quantity;
    maintenance += positionMm;
  }
  let margin: number, marginBasis: Preview['marginBasis'];
  if (unbounded) { margin = orderIm * (1 + estimates.marginBufferPct); marginBasis = 'regular_order_im'; }
  else if (estimates.marginMode === 'PORTFOLIO_MARGIN') { margin = maxLoss! * (1 + estimates.marginBufferPct); marginBasis = 'portfolio_loss_estimate'; }
  else { margin = orderIm; marginBasis = 'regular_order_im'; }
  if ([margin, fees, orderIm, maintenance].some(value => !Number.isFinite(value) || value < 0)) throw new StrategyError('margin', '期权链保证金估算无效');
  return {
    mode, unboundedLoss: unbounded, expiry, legs, netCreditUsd: round(net, 2), maxLossUsd: maxLoss === null ? null : round(maxLoss, 2), maxProfitUsd: round(Math.max(0, net), 2),
    riskReward: unbounded ? null : maxLoss ? round(net / maxLoss, 3) : 0,
    estimatedMarginUsd: round(margin, 2), estimatedTradingCostUsd: round(fees, 2), estimatedInitialMarginUsd: round(orderIm, 2), estimatedMaintenanceMarginUsd: round(maintenance, 2),
    marginBasis, marginMode: estimates.marginMode, marginBufferPct: estimates.marginBufferPct, feeRate: estimates.feeRate, feeCapPct: estimates.feeCapPct, index, marketAt,
  };
}

/** The future expiry at least M50_MIN_MS away whose time left is nearest M50_TARGET_MS (the earlier one on a tie). */
export function chooseTrendExpiry(rows: readonly OptionRow[], now: number): number {
  const expiries = [...new Set(rows.filter(row => row.expiry - now >= M50_MIN_MS).map(row => row.expiry))].sort((a, b) => a - b);
  if (!expiries.length) throw new StrategyError('no_expiry', '期权链里没有剩余 2 天以上的到期日');
  return expiries.reduce((best, expiry) => Math.abs(expiry - now - M50_TARGET_MS) < Math.abs(best - now - M50_TARGET_MS) ? expiry : best);
}

/** M50: one short leg of the signal's side, |delta| nearest 0.30, with the same fee and margin estimate as a short strangle leg. */
export function buildTrend(chain: readonly OptionRow[], { now, qty, side, index, estimates, marketAt }: { now: number; qty: string; side: OptionType; index: number | null; estimates: Estimates; marketAt: number }): Preview {
  const quantity = Number(qty);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new StrategyError('quantity', '数量须为正数');
  if (!(index !== null && index > 0)) throw new StrategyError('no_index', 'M50 保证金估算需要有效的 BTC 指数');
  const usable = chain.filter(row => Number.isFinite(row.delta) && Math.abs(row.delta) > 0 && Math.abs(row.delta) <= 1 && row.mark > 0 && row.strike > 0);
  if (!usable.length) throw new StrategyError('no_chain', '期权链没有可用的价格与 delta');
  const expiry = chooseTrendExpiry(usable, now);
  const rows = usable.filter(row => row.expiry === expiry && row.optionType === side);
  if (!rows.length) throw new StrategyError('missing_option_side', `所选到期日缺少可用的 ${side}`);
  const row = nearest(rows, M50_DELTA);
  const price = row.ask || row.mark;
  if (!Number.isFinite(price) || price <= 0) throw new StrategyError('price', '期权链执行价无效');
  const fee = Math.min(estimates.feeRate * index, estimates.feeCapPct * price) * quantity;
  const leg: PreviewLeg = { symbol: row.symbol, side: 'Sell', optionType: side, strike: row.strike, delta: row.delta, qty, mark: row.mark, targetDelta: M50_DELTA, estimatedFeeUsd: round(fee, 8), feeCapUsd: round(estimates.feeCapPct * price * quantity, 8), feeBasisPrice: round(price, 8) };
  validateStructure({ [row.symbol]: { ...leg, qty: quantity, expiry } }, 'trend_m50');
  const orderIm = shortOrderMargin({ optionType: side, strike: row.strike, qty: quantity, mark: row.mark }, { ...estimates, index }, price);
  const maintenance = (Math.max(estimates.mmFactor * index, estimates.mmFactor * row.mark) + row.mark + estimates.liquidationFeeRate * index) * quantity;
  const net = row.mark * quantity;
  const maxLoss = side === 'Put' ? Math.max(0, row.strike * quantity - net) : null;
  const margin = orderIm * (1 + estimates.marginBufferPct);
  if ([margin, fee, orderIm, maintenance].some(value => !Number.isFinite(value) || value < 0)) throw new StrategyError('margin', '期权链保证金估算无效');
  return {
    mode: 'trend_m50', unboundedLoss: side === 'Call', expiry, legs: [leg], netCreditUsd: round(net, 2), maxLossUsd: maxLoss === null ? null : round(maxLoss, 2), maxProfitUsd: round(Math.max(0, net), 2),
    riskReward: maxLoss ? round(net / maxLoss, 3) : null,
    estimatedMarginUsd: round(margin, 2), estimatedTradingCostUsd: round(fee, 2), estimatedInitialMarginUsd: round(orderIm, 2), estimatedMaintenanceMarginUsd: round(maintenance, 2),
    marginBasis: 'regular_order_im', marginMode: estimates.marginMode, marginBufferPct: estimates.marginBufferPct, feeRate: estimates.feeRate, feeCapPct: estimates.feeCapPct, index, marketAt,
  };
}

export interface CustomLegInput {
  symbol: string;
  side: Side;
  qty: string;
}

export interface CustomLegEvaluation extends PreviewLeg {
  expiry: number;
  bid: number;
  ask: number;
  iv: number;
  priceBound: number;
}

export interface CustomComboEvaluation {
  mode: 'ai_custom' | 'manual_custom';
  riskType: CustomRiskType;
  hasNakedShort: boolean;
  unboundedLoss: boolean;
  crossExpiry: boolean;
  expiry: number;
  maxExpiry: number;
  legs: CustomLegEvaluation[];
  netCreditUsd: number;
  estimatedGrossUsd: number;
  estimatedFeeUsd: number;
  estimatedNetUsd: number;
  maxLossUsd: number | null;
  maxProfitUsd: number | null;
  estimatedMarginUsd: number;
  estimatedTradingCostUsd: number;
  estimatedInitialMarginUsd: number;
  estimatedMaintenanceMarginUsd: number;
  marginBasis: 'regular_order_im';
  marginMode: Estimates['marginMode'];
  marginBufferPct: number;
  feeRate: number;
  feeCapPct: number;
  index: number;
  marketAt: number;
}

export function validateCustomStructure(legs: Record<string, Pick<RiskLeg, 'side' | 'optionType' | 'strike' | 'qty' | 'expiry'>>): void {
  const values = Object.values(legs);
  if (values.length < 1 || values.length > CUSTOM_MAX_LEGS) throw new StrategyError('structure', `自定义组合须包含 1 到 ${CUSTOM_MAX_LEGS} 条不重复合约腿`);
  for (const leg of values) {
    if (leg.side !== 'Buy' && leg.side !== 'Sell') throw new StrategyError('structure', '合约方向无效');
    if (leg.optionType !== 'Call' && leg.optionType !== 'Put') throw new StrategyError('structure', '期权类型无效');
    if (!Number.isFinite(leg.qty) || leg.qty <= 0 || !Number.isFinite(leg.strike) || leg.strike <= 0 || !Number.isSafeInteger(leg.expiry) || leg.expiry <= 0) {
      throw new StrategyError('structure', '数量、行权价或到期日无效');
    }
  }
}

const COVERAGE_EPS = 1e-9;

/**
 * Classifies 1–4 arbitrary option legs by scanning each option type from the farthest expiry backward.
 * Any expiry where cumulative net quantity (Buy +, Sell -) dips below zero marks uncovered short exposure
 * (catching naked shorts, strangles, risk reversals, reverse calendars and short ratios).
 */
export function analyzeCustomCoverage(legs: readonly Pick<RiskLeg, 'side' | 'optionType' | 'strike' | 'qty' | 'expiry'>[]): {
  riskType: CustomRiskType;
  hasNakedShort: boolean;
  unboundedLoss: boolean;
  crossExpiry: boolean;
  hasShort: boolean;
} {
  let hasNakedShort = false;
  let unboundedLoss = false;
  let hasShort = false;
  const expiries = new Set<number>();
  for (const leg of legs) {
    expiries.add(leg.expiry);
    if (leg.side === 'Sell') hasShort = true;
  }
  for (const optionType of ['Call', 'Put'] as const) {
    const typed = legs.filter(leg => leg.optionType === optionType);
    const byExpiry = new Map<number, number>();
    for (const leg of typed) byExpiry.set(leg.expiry, (byExpiry.get(leg.expiry) ?? 0) + (leg.side === 'Buy' ? leg.qty : -leg.qty));
    let cumulative = 0;
    for (const expiry of [...byExpiry.keys()].sort((a, b) => b - a)) {
      cumulative += byExpiry.get(expiry)!;
      if (cumulative < -COVERAGE_EPS) {
        hasNakedShort = true;
        if (optionType === 'Call') unboundedLoss = true;
      }
    }
  }
  const crossExpiry = expiries.size > 1;
  const riskType: CustomRiskType = hasNakedShort ? 'naked_short' : hasShort && crossExpiry ? 'calendar_covered' : 'defined';
  return { riskType, hasNakedShort, unboundedLoss, crossExpiry, hasShort };
}

function legFee(price: number, qty: number, context: MarginContext): number {
  const fee = Math.min(context.feeRate * context.index, context.feeCapPct * price) * qty;
  if (!Number.isFinite(fee) || fee < 0) throw new StrategyError('price', '手续费估算无效');
  return fee;
}

/**
 * Worst-case strike mismatch for a time-covered cross-expiry structure (short legs covered by same-type
 * buy legs at equal or later expiry). Greedy pairing orders buy legs by least favorable strike first so
 * the bound is always conservative and never understates risk.
 */
function conservativeCrossExpiryMismatch(legs: readonly Pick<RiskLeg, 'side' | 'optionType' | 'strike' | 'qty' | 'expiry'>[]): number {
  let mismatch = 0;
  for (const optionType of ['Call', 'Put'] as const) {
    const buys = legs
      .filter(leg => leg.optionType === optionType && leg.side === 'Buy')
      .map(leg => ({ strike: leg.strike, expiry: leg.expiry, remaining: leg.qty }));
    const sells = legs
      .filter(leg => leg.optionType === optionType && leg.side === 'Sell')
      .sort((a, b) => b.expiry - a.expiry || (optionType === 'Call' ? a.strike - b.strike : b.strike - a.strike));
    for (const sell of sells) {
      let need = sell.qty;
      // Pick eligible covering longs (expiry >= sell.expiry) sorted by worst strike mismatch first.
      const eligible = buys
        .filter(buy => buy.remaining > COVERAGE_EPS && buy.expiry >= sell.expiry)
        .sort((a, b) => optionType === 'Call' ? b.strike - a.strike : a.strike - b.strike);
      for (const buy of eligible) {
        if (need <= COVERAGE_EPS) break;
        const matched = Math.min(need, buy.remaining);
        const gap = optionType === 'Call' ? Math.max(0, buy.strike - sell.strike) : Math.max(0, sell.strike - buy.strike);
        mismatch += gap * matched;
        buy.remaining -= matched;
        need -= matched;
      }
      if (need > COVERAGE_EPS) throw new StrategyError('structure', '跨到期日卖腿未被同类型远期买腿完全覆盖');
    }
  }
  return mismatch;
}

/**
 * Conservative worst-case Put loss across expiries when some Put shorts are uncovered (e.g. naked short Put,
 * reverse Put calendar, or Put ratio): walks Put sells from farthest expiry backward and only allows buys at
 * `buy.expiry >= sell.expiry` to cover them; uncovered shorts carry full `strike * qty` downside at S = 0.
 */
function conservativeCrossExpiryPutLoss(legs: readonly Pick<RiskLeg, 'side' | 'optionType' | 'strike' | 'qty' | 'expiry'>[]): number {
  const buys = legs
    .filter(leg => leg.optionType === 'Put' && leg.side === 'Buy')
    .map(leg => ({ strike: leg.strike, expiry: leg.expiry, remaining: leg.qty }));
  const sells = legs
    .filter(leg => leg.optionType === 'Put' && leg.side === 'Sell')
    .sort((a, b) => b.expiry - a.expiry || b.strike - a.strike);
  let worst = 0;
  for (const sell of sells) {
    let need = sell.qty;
    const eligible = buys
      .filter(buy => buy.remaining > COVERAGE_EPS && buy.expiry >= sell.expiry)
      .sort((a, b) => a.strike - b.strike);
    for (const buy of eligible) {
      if (need <= COVERAGE_EPS) break;
      const matched = Math.min(need, buy.remaining);
      worst += Math.max(0, sell.strike - buy.strike) * matched;
      buy.remaining -= matched;
      need -= matched;
    }
    if (need > COVERAGE_EPS) worst += sell.strike * need;
  }
  return worst;
}

/** Exact single-expiry max loss & max profit (null if unbounded) at bounded leg prices, fees included. */
function singleExpiryBounds(legs: readonly RiskLeg[], worstNetAfterFees: number, unboundedUpside: boolean): { maxLoss: number | null; maxProfit: number | null } {
  const strikes = [...new Set([0, ...legs.map(leg => leg.strike)])].sort((a, b) => a - b);
  let minPnl = Infinity;
  let maxPnl = -Infinity;
  for (const spot of strikes) {
    let pnl = worstNetAfterFees;
    for (const leg of legs) {
      const intrinsic = leg.optionType === 'Call' ? Math.max(spot - leg.strike, 0) : Math.max(leg.strike - spot, 0);
      pnl += (leg.side === 'Buy' ? 1 : -1) * intrinsic * leg.qty;
    }
    if (pnl < minPnl) minPnl = pnl;
    if (pnl > maxPnl) maxPnl = pnl;
  }
  const netCallSlope = legs.filter(leg => leg.optionType === 'Call').reduce((sum, leg) => sum + (leg.side === 'Buy' ? leg.qty : -leg.qty), 0);
  const maxLoss = unboundedUpside || netCallSlope < -COVERAGE_EPS ? null : Math.max(0, -minPnl);
  const maxProfit = netCallSlope > COVERAGE_EPS ? null : Math.max(0, maxPnl);
  return { maxLoss, maxProfit };
}

/**
 * Monotonic risk and margin reservation for arbitrary 1–4 leg custom / cross-expiry structures:
 * - Every Buy leg reserves its worst buy price + fee (priceCeiling).
 * - Every Sell leg reserves its worst Bybit shortOrderMargin over [priceFloor, priceCeiling] (never offset by buys)
 *   multiplied by (1 + marginBufferPct).
 * - Non-naked structures also compute conservative maxLossUsd at worst execution prices and fees.
 */
export function reserveCustomRisk(
  legs: Record<string, RiskLeg>,
  context: MarginContext,
): {
  legs: Record<string, RiskLeg>;
  riskType: CustomRiskType;
  hasNakedShort: boolean;
  unboundedLoss: boolean;
  marginUsd: number;
  lossUsd: number | null;
  maxProfitUsd: number | null;
} {
  validateCustomStructure(legs);
  if (!(context.index > 0) || !Number.isFinite(context.index)) throw new StrategyError('margin', '自定义组合风险估算需要有效的 BTC 指数');
  const proposed: Record<string, RiskLeg> = {};
  let buyReserve = 0;
  let sellMarginSum = 0;
  let worstGross = 0;
  let worstFees = 0;
  for (const [symbol, leg] of Object.entries(legs)) {
    const price = leg.priceBound;
    const floor = leg.priceFloor ?? price;
    const ceiling = leg.priceCeiling ?? price;
    const old = leg.marginBound ?? 0;
    if ([price, floor, ceiling].some(value => !Number.isFinite(value) || value <= 0) || !(floor <= price && price <= ceiling)) {
      throw new StrategyError('margin', '自定义组合执行价界限无效');
    }
    if (!Number.isFinite(old) || old < 0) throw new StrategyError('margin', '已预留保证金无效');
    if (leg.side === 'Buy') {
      const fee = legFee(ceiling, leg.qty, context);
      const bound = Math.max(old, ceiling * leg.qty + fee);
      proposed[symbol] = { ...leg, priceBound: ceiling, priceFloor: floor, priceCeiling: ceiling, marginBound: bound };
      buyReserve += bound;
      worstGross -= ceiling * leg.qty;
      worstFees += fee;
    } else {
      const fee = legFee(ceiling, leg.qty, context);
      const bound = Math.max(old, shortOrderMargin(leg, context, floor), shortOrderMargin(leg, context, ceiling));
      proposed[symbol] = { ...leg, priceBound: floor, priceFloor: floor, priceCeiling: ceiling, marginBound: bound };
      sellMarginSum += bound;
      worstGross += floor * leg.qty;
      worstFees += fee;
    }
  }
  const marginUsd = buyReserve + sellMarginSum * (1 + context.marginBufferPct);
  if (!Number.isFinite(marginUsd) || marginUsd < 0) throw new StrategyError('margin', '自定义组合保证金预算无法计算');
  const values = Object.values(proposed);
  const coverage = analyzeCustomCoverage(values);
  const worstNetAfterFees = worstGross - worstFees;
  let lossUsd: number | null = null;
  let maxProfitUsd: number | null = null;
  if (!coverage.hasShort) {
    lossUsd = Math.max(0, buyReserve);
    if (!coverage.crossExpiry) maxProfitUsd = singleExpiryBounds(values, worstNetAfterFees, false).maxProfit;
  } else if (!coverage.crossExpiry) {
    const bounds = singleExpiryBounds(values, worstNetAfterFees, coverage.unboundedLoss);
    lossUsd = bounds.maxLoss;
    maxProfitUsd = bounds.maxProfit;
  } else if (!coverage.hasNakedShort) {
    const mismatch = conservativeCrossExpiryMismatch(values);
    lossUsd = Math.max(0, mismatch - worstNetAfterFees);
    maxProfitUsd = null;
  } else if (!coverage.unboundedLoss) {
    // Cross-expiry with uncovered Put short(s) and no uncovered Call short: sum worst Put downside (never letting
    // earlier-expiring long Puts offset later short Puts) plus any covered Call strike mismatch across paths.
    const putWorstLoss = conservativeCrossExpiryPutLoss(values);
    const callLegs = values.filter(leg => leg.optionType === 'Call');
    const callMismatch = callLegs.length ? conservativeCrossExpiryMismatch(callLegs) : 0;
    lossUsd = Math.max(0, putWorstLoss + callMismatch - worstNetAfterFees);
    maxProfitUsd = null;
  }
  if (lossUsd !== null && (!Number.isFinite(lossUsd) || lossUsd < 0)) throw new StrategyError('price', '自定义组合风险无法计算');
  return { legs: proposed, riskType: coverage.riskType, hasNakedShort: coverage.hasNakedShort, unboundedLoss: coverage.unboundedLoss, marginUsd, lossUsd, maxProfitUsd };
}

/** Evaluates an arbitrary 1–4 leg custom / cross-expiry combination against the live Bybit option chain. */
export function evaluateCustomCombo(
  chain: readonly OptionRow[],
  { legs: requested, index, estimates, marketAt, mode = 'ai_custom' }: { legs: readonly CustomLegInput[]; index: number | null; estimates: Estimates; marketAt: number; mode?: 'ai_custom' | 'manual_custom' },
): CustomComboEvaluation {
  if (requested.length < 1 || requested.length > CUSTOM_MAX_LEGS) {
    throw new StrategyError('structure', `自定义组合须包含 1 到 ${CUSTOM_MAX_LEGS} 条合约腿`);
  }
  if (!(index !== null && index > 0 && Number.isFinite(index))) {
    throw new StrategyError('no_index', '自定义组合风险估算需要有效的 BTC 指数');
  }
  const bySymbol = new Map(chain.map(row => [row.symbol, row]));
  const seen = new Set<string>();
  const context: MarginContext = { ...estimates, index };
  const evaluated: CustomLegEvaluation[] = [];
  const riskLegs: Record<string, RiskLeg> = {};
  let maintenance = 0;
  let orderIm = 0;
  let fees = 0;
  let gross = 0;
  let markNet = 0;
  for (const item of requested) {
    if (seen.has(item.symbol)) throw new StrategyError('structure', `组合包含重复合约 ${item.symbol}`);
    seen.add(item.symbol);
    const row = bySymbol.get(item.symbol);
    if (!row) throw new StrategyError('instrument_gone', `合约 ${item.symbol} 不在当前 Bybit 期权链中`);
    const qty = Number(item.qty);
    if (!Number.isFinite(qty) || qty <= 0) throw new StrategyError('quantity', `${item.symbol} 数量须为正数`);
    if (!(row.mark > 0) || !Number.isFinite(row.mark)) throw new StrategyError('price', `${item.symbol} 缺少有效标记价`);
    if (!(row.bid > 0) || !(row.ask > 0)) throw new StrategyError('no_book', `${item.symbol} 没有可成交的买一 / 卖一`);
    // Passive execution bound: Buy at bid 1, Sell at ask 1 (same convention as buildStrategy).
    const price = item.side === 'Buy' ? row.bid : row.ask;
    if (!Number.isFinite(price) || price <= 0) throw new StrategyError('price', `${item.symbol} 盘口执行价无效`);
    const fee = legFee(price, qty, context);
    fees += fee;
    gross += (item.side === 'Sell' ? 1 : -1) * price * qty;
    markNet += (item.side === 'Sell' ? 1 : -1) * row.mark * qty;
    if (item.side === 'Buy') {
      orderIm += price * qty + fee;
    } else {
      orderIm += shortOrderMargin({ optionType: row.optionType, strike: row.strike, qty, mark: row.mark }, context, price);
      maintenance += (Math.max(estimates.mmFactor * index, estimates.mmFactor * row.mark) + row.mark + estimates.liquidationFeeRate * index) * qty;
    }
    evaluated.push({
      symbol: row.symbol,
      side: item.side,
      optionType: row.optionType,
      strike: row.strike,
      delta: row.delta,
      qty: item.qty,
      mark: row.mark,
      targetDelta: Math.abs(row.delta),
      estimatedFeeUsd: round(fee, 8),
      feeCapUsd: round(estimates.feeCapPct * price * qty, 8),
      feeBasisPrice: round(price, 8),
      expiry: row.expiry,
      bid: row.bid,
      ask: row.ask,
      iv: row.iv,
      priceBound: price,
    });
    riskLegs[row.symbol] = {
      side: item.side,
      optionType: row.optionType,
      strike: row.strike,
      qty,
      expiry: row.expiry,
      mark: row.mark,
      priceBound: price,
    };
  }
  const reserved = reserveCustomRisk(riskLegs, context);
  const expiries = evaluated.map(leg => leg.expiry);
  const expiry = Math.min(...expiries);
  const maxExpiry = Math.max(...expiries);
  if ([reserved.marginUsd, fees, orderIm, maintenance].some(value => !Number.isFinite(value) || value < 0)) {
    throw new StrategyError('margin', '自定义组合保证金估算无效');
  }
  return {
    mode,
    riskType: reserved.riskType,
    hasNakedShort: reserved.hasNakedShort,
    unboundedLoss: reserved.unboundedLoss,
    crossExpiry: new Set(expiries).size > 1,
    expiry,
    maxExpiry,
    legs: evaluated,
    netCreditUsd: round(markNet, 2),
    estimatedGrossUsd: round(gross, 2),
    estimatedFeeUsd: round(fees, 2),
    estimatedNetUsd: round(gross - fees, 2),
    maxLossUsd: reserved.lossUsd === null ? null : round(reserved.lossUsd, 2),
    maxProfitUsd: reserved.maxProfitUsd === null ? null : round(reserved.maxProfitUsd, 2),
    estimatedMarginUsd: round(reserved.marginUsd, 2),
    estimatedTradingCostUsd: round(fees, 2),
    estimatedInitialMarginUsd: round(orderIm, 2),
    estimatedMaintenanceMarginUsd: round(maintenance, 2),
    marginBasis: 'regular_order_im',
    marginMode: estimates.marginMode,
    marginBufferPct: estimates.marginBufferPct,
    feeRate: estimates.feeRate,
    feeCapPct: estimates.feeCapPct,
    index,
    marketAt,
  };
}

/** One day's M50 signal: the mean of the 50 completed UTC daily index closes before `day` against the index at evaluation. */
export interface TrendSignal { day: string; at: number; index: number; ma: number; side: OptionType }
export const M50_WINDOW = 50;
const DAY_MS = 86_400_000;
/**
 * Bybit index-price-kline rows ([start, open, high, low, close], any order) to the MA50 of the 50 UTC days before `day`
 * (YYYY-MM-DD). Every one of those days must be present with a positive close; nothing is filled in.
 */
export function trendSignal(rows: readonly unknown[], day: string, index: number, at: number): TrendSignal {
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(dayStart) || dayStart % DAY_MS !== 0) throw new StrategyError('signal', '信号日期无效');
  if (!(index > 0) || !Number.isFinite(index)) throw new StrategyError('signal', '均线信号需要有效的 BTC 指数');
  const closes = new Map<number, number>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) throw new StrategyError('signal', '指数日线格式无效');
    const start = Number(row[0]), close = Number(row[4]);
    if (!Number.isSafeInteger(start) || start % DAY_MS !== 0 || !(close > 0) || !Number.isFinite(close)) throw new StrategyError('signal', '指数日线格式无效');
    if (closes.has(start) && closes.get(start) !== close) throw new StrategyError('signal', '指数日线有重复且不一致的日期');
    closes.set(start, close);
  }
  let sum = 0;
  for (let back = 1; back <= M50_WINDOW; back += 1) {
    const close = closes.get(dayStart - back * DAY_MS);
    if (close === undefined) throw new StrategyError('signal', `指数日线缺少 ${new Date(dayStart - back * DAY_MS).toISOString().slice(0, 10)}`);
    sum += close;
  }
  const ma = sum / M50_WINDOW;
  return { day, at, index, ma, side: index > ma ? 'Put' : 'Call' };
}
