import {
  accountDetailFor, accountPosFor, baseCoinOf, closeOrderSide, fxRateForCoin, isLegacyExecution,
  isLegacyKoruPair, openOrderSide, ownedSymbolMap, pairKey, quoteCoinOf, resolvePair,
} from '../../../src/crossex/pair.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import type { Pricing } from '../../../src/crossex/pricing.ts';
import type { Account, Plan, PortfolioRow, State } from '../../../src/crossex/types.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { marginLegLabels, quoteView } from './crossex-form.ts';

function amount(value: string | null | undefined) {
  return value && /^-?\d+(?:\.\d+)?$/.test(value) ? new D(value) : null;
}

// 空字典是完整账本内尚无此项，null / 缺字段是账本缺证。换算只用于展示。
function sumUsd(values: PortfolioRow['feesByCoin'], account: Account) {
  if (!values) return null;
  let total = new D(0);
  for (const [coin, value] of Object.entries(values)) {
    const fx = fxRateForCoin(coin, account.assetPrices), qty = amount(value);
    if (!fx || !qty) return null;
    total = total.plus(qty.times(fx));
  }
  return total;
}

export function tradeResult(row: PortfolioRow, account: Account | null) {
  if (!account || row.pending || row.pendingLeverage || row.job?.status === 'review') return null;
  const realized = sumUsd(row.realizedByCoin, account);
  const fees = sumUsd(row.feesByCoin, account);
  const floating = amount(row.pnlUsd);
  const net = realized && fees && floating ? realized.plus(floating).minus(fees) : null;
  return { floating, realized, fees, net };
}

// 在仓资金费是持仓周期口径，与累计交易损益分开。不给共享合约分摊交易所整仓费用。
export function holdingView(state: State, row: PortfolioRow, now: number) {
  const account = currentTaskAccount(state, now);
  const result = tradeResult(row, account);
  const { pair } = row;
  if (!account || !result || row.key !== pairKey(pair) || (state.activePair && pairKey(state.activePair) !== row.key)) return null;
  const labels = marginLegLabels(pair);
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const legs = [pair.legA, pair.legB].map((leg, i) => {
    const qty = amount(i ? row.ownedB : row.ownedA);
    const { symbol } = leg;
    if (!qty || !qty.eq(owned[symbol] ?? '0') || !qty.eq(accountPosFor(account, symbol))) return null;
    const detail = accountDetailFor(account, symbol);
    const fx = fxRateForCoin(quoteCoinOf(symbol), account.assetPrices);
    const shared = !!account.peerPositionsBySymbol?.[symbol];
    const standalone = detail && !shared && qty.eq(detail.qty);
    const paid = standalone && fx ? amount(detail.fundingFee)?.times(fx) : null;
    const im = standalone && fx ? amount(detail.initialMargin)?.times(fx) : null;
    const quote = i ? state.market.short : state.market.gate;
    const matches = quote.venue === leg.venue && (quote.symbol ? quote.symbol === symbol : isLegacyKoruPair(pair));
    const view = matches && !quote.halted && !quote.error ? quoteView(quote, now) : null;
    const mark = amount(quote.mark), rate = amount(quote.funding);
    const next = view?.next && view.rate !== '—' && mark?.gt(0) && rate && fx
      ? { at: view.next, value: qty.neg().times(mark).times(rate).times(fx) } : null;
    return { name: labels[i], qty, shared, paid, im, next };
  });
  const [a, b] = legs;
  if (!a || !b || (a.qty.isZero() && b.qty.isZero())) return null;
  const sameWindow = a.next && b.next && Math.abs(a.next.at - b.next.at) <= 60_000;
  return {
    ...result, a, b, shared: a.shared || b.shared,
    paid: a.paid && b.paid ? a.paid.plus(b.paid) : null,
    im: a.im && b.im ? a.im.plus(b.im) : null,
    next: sameWindow && a.next && b.next ? a.next.value.plus(b.next.value) : null,
    separate: !!a.next && !!b.next && !sameWindow,
  };
}

// 预览中只有首批两腿数量是同时锁定的。名义配比的后续批次按届时的标记价重新计算。
export function orderImpact(plan: Plan, pricing: Pricing, account: Account) {
  const pair = resolvePair(plan), legacy = isLegacyExecution(plan);
  const opening = plan.action === 'open';
  const orderSide = opening ? openOrderSide : closeOrderSide;
  const labels = marginLegLabels(pair);
  const rows = [pair.legA, pair.legB].map((leg, i) => {
    const qty = amount(i && !legacy ? pricing.nextB : pricing.next);
    const before = amount(accountPosFor(account, leg.symbol));
    if (!qty?.gt(0) || !before) return null;
    const delta = orderSide(leg.side) === 'BUY' ? qty : qty.neg();
    if (opening ? before.times(delta).lt(0) : before.times(delta).gte(0) || before.abs().lt(qty)) return null;
    return { name: labels[i], unit: baseCoinOf(leg.symbol), before, delta, after: before.plus(delta) };
  });
  if (!rows[0] || !rows[1]) return null;
  const available = amount(account.available);
  const required = opening ? amount(pricing.requiredMargin) : null;
  const buffer = available && required && required.gt(0) ? available.minus(required) : null;
  return { rows: [rows[0], rows[1]], available, required, buffer, unit: legacy ? 'USDT' : 'USD' };
}
