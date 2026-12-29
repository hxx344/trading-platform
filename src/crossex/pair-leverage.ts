import Decimal from '../vendor/decimal.mjs';
import { validAsterQuote } from './aster-rules.ts';
import { mainHyperliquidQuote } from './limit-orders.ts';
import type { Quote } from './market.ts';
import {
  accountLevFor, accountMaxLevFor, accountPosFor, accountRisksFor, fxRateForCoin, isLegacyKoruPair,
  isTradingSymbol, parseSymbolInfo,
} from './pair.ts';
import { pickTierForNotional } from './pair-pricing.ts';
import { riskHeld } from './pricing.ts';
import type { Account, PairConfig } from './types.ts';

const D = Decimal.clone({ precision: 160 });
const fresh = (at: number, now: number, ttl: number) =>
  Number.isSafeInteger(at) && at > 0 && at <= now + 1000 && now < at + ttl;

export const pairLeverageErrors = {
  changed: '配对、持仓或杠杆上限已变化，请重新确认',
  rules: '合约规则或风险档位缺失或过期',
  price: '缺少有效标记价或计价币汇率，暂不能核算杠杆上限',
  position: '持仓杠杆上限无效，请刷新后核对',
  invalid: '当前杠杆无效，请重新核对',
  above: '实际杠杆高于当前上限，请单独核对降杠杆所需保证金',
  margin: '账户保证金率不足，暂不能带仓调整杠杆',
  tier: '实际持仓超出风险档位',
} as const;

// 只锁定确认时的合约、持仓、档位与目标。标记价浮动时重算数量，不扩大已确认的名义限额。
export function legLeverageLimit(pair: PairConfig, side: 'A' | 'B', q: Quote, account: Account | null, now: number) {
  const { venue, symbol } = side === 'A' ? pair.legA : pair.legB;
  const info = parseSymbolInfo(symbol);
  const fail = (error: string) => ({ error, limit: null });
  if (!info || !isTradingSymbol(venue, symbol) || q.venue !== venue || q.symbol !== symbol ||
      q.halted || (q.error && !q.bookUnavailable) ||
      (q.bookSpec && (!fresh(q.bookSpec.at, now, 30_000) || q.markAt <= (q.bookSpec.validAfter ?? 0))) ||
      (q.quoteCoin !== undefined && q.quoteCoin !== info.quote) || !q.rule || !fresh(q.ruleAt, now, 30_000) ||
      (venue === 'HYPERLIQUID' && !mainHyperliquidQuote(q)) ||
      (venue === 'ASTER' && !validAsterQuote(q)) ||
      (venue === 'LIGHTER' && !q.bookSpec?.lighter)) return fail(pairLeverageErrors.rules);
  if (account && (!fresh(account.at, now, 6000) || account.at > now)) return fail('账户现场已过期，请重新核对');
  try {
    const fx = fxRateForCoin(info.quote, account?.assetPrices);
    if (!fx || !q.mark || !fresh(q.markAt, now, 12_000)) return fail(pairLeverageErrors.price);
    // 等量 KORU 可切换传统/通用执行，取约束更严的估值。混合配对一律按通用 USD 口径。
    const native = isLegacyKoruPair(pair) && new D(fx).lte(1);
    const price = new D(q.mark).times(native ? 1 : fx);
    if (!price.isFinite() || !price.gt(0)) return fail(pairLeverageErrors.price);
    const step = new D(q.rule.step);
    if (!step.isFinite() || !step.gt(0)) return fail(pairLeverageErrors.rules);
    const expectedPosition = account ? accountPosFor(account, symbol) : '0';
    const held = riskHeld(account, symbol, new D(expectedPosition).abs());
    const value = held.times(price);
    const specific = account && accountRisksFor(account, symbol);
    const tiers = specific ?? q.rule.tiers;
    const picked = pickTierForNotional(tiers, value);
    if (!picked || value.lt(tiers[picked.tier - 1]!.min)) return fail(pairLeverageErrors.tier);
    const cap = account && !held.isZero() ? accountMaxLevFor(account, symbol) : undefined;
    if (cap === null) return fail(pairLeverageErrors.position);
    const leverage = D.min(picked.maxLeverage, cap ?? picked.maxLeverage).floor();
    if (!leverage.isFinite() || leverage.lt(1) || leverage.gt(999)) return fail(pairLeverageErrors.position);
    // 持仓上限可能低于首档，且相邻档可能允许同一倍数。不得跨过不兼容的档位。
    let end = picked.tier;
    while (end < tiers.length && leverage.lte(tiers[end]!.leverage) &&
      new D(tiers[end]!.min).eq(tiers[end - 1]!.max)) end++;
    const max = new D(tiers[end - 1]!.max);
    if (!max.isFinite() || max.lt(value) || !max.gt(0)) return fail(pairLeverageErrors.rules);
    const quantity = (amount: Decimal) => amount.divToInt(price.times(step)).times(step).toFixed();
    const expectedLeverage = account ? accountLevFor(account, symbol) ?? '' : '';
    const approval = {
      symbol, expectedLeverage, expectedPosition, leverage: leverage.toFixed(), step: step.toFixed(),
      tier: picked.tier, lastTier: end, maxNotional: max.toFixed(), unit: native ? 'USDT' : 'USD', specific: !!specific,
    };
    const limit = {
      approval, unit: approval.unit, base: info.base, qty: quantity(max),
      remaining: quantity(max.minus(value)), held: held.toFixed(), mark: q.mark,
    };
    const error = !account ? null : !/^[1-9]\d{0,2}$/.test(expectedLeverage) ? pairLeverageErrors.invalid
      : leverage.lt(expectedLeverage) ? pairLeverageErrors.above : null;
    return { error, limit };
  } catch {
    return fail(pairLeverageErrors.rules);
  }
}

export type LegLeverageLimit = NonNullable<ReturnType<typeof legLeverageLimit>['limit']>;

export interface PairLeverageProgress {
  symbol: string;
  target: string;
  status: 'unsent' | 'skipped' | 'verified';
}

export function otherLegResult(other: PairLeverageProgress, account: Account) {
  const { symbol, target, status } = other;
  if (status === 'unsent') return symbol + ' 未派发';
  if (accountLevFor(account, symbol) !== target) return symbol + ' 杠杆已变化或无法核实，请重新核对';
  return symbol + ' ' + target + '× ' + (status === 'skipped' ? '已达标，跳过' : '已核实');
}
