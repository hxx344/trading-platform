import { priceUnit, tradeIdentity } from './trade-trend.ts';
import {
  accountDetailFor, accountPosFor, baseCoinOf, closeOrderSide, fxRateForCoin, isLegacyExecution,
  isLegacyKoruPair, openOrderSide, ownedSymbolMap, pairKey, quoteCoinOf, resolvePair, signedFactor,
} from '../../../src/crossex/pair.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import { pepeHedge } from '../../../src/crossex/pepe.ts';
import type { Pricing } from '../../../src/crossex/pricing.ts';
import type { Account, EntryBasisUnavailableReason, PairConfig, Plan, PortfolioRow, State } from '../../../src/crossex/types.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { formatDecimal, marginLegLabels, quoteView } from './crossex-form.ts';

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

// 组合列表使用全户快照。选中组合的账户已投影过其他组的份额，不能拿来给其他行分摊。
export function holdingResult(state: State, row: PortfolioRow, now: number) {
  const account = currentTaskAccount(state, now);
  if (!account || row.key !== pairKey(row.pair) || row.residual || row.pending ||
      row.pendingLeverage || row.job?.status === 'review' || !row.holding ||
      row.holding.at !== account.at || row.ownedA === '0' || row.ownedB === '0') return null;
  const { cycle } = row.holding;
  const funding = amount(row.holding.fundingUsd);
  const gross = amount(cycle?.grossUsd), fees = amount(cycle?.feesUsd);
  const net = cycle && Number.isSafeInteger(cycle.from) && cycle.from > 0 && cycle.from <= account.at &&
    gross && fees && funding ? gross.minus(fees).plus(funding) : null;
  return { funding, gross, fees, net, from: cycle?.from };
}

const ENTRY_UNAVAILABLE_TEXT: Record<EntryBasisUnavailableReason, string> = {
  unverified: '待核实实仓或未决委托',
  'missing-basis': '缺少完整成本或均价凭证',
  'history-truncated': '本地成交记录已截断',
  'repair-adjusted': '含单腿修复或调仓调整',
};

export interface EntryBasisView {
  available: boolean;
  costReference?: boolean;
  avgPriceA: string;
  avgPriceB: string;
  avgPairText: string | null;
  quoteA: string;
  quoteB: string;
  crossQuote: boolean;
  spreadText: string;
  spreadCompact: string | null;
  spreadTone: 'cx-up' | 'cx-down' | '';
  note: string | null;
}

function entryPriceDigits(pair: PairConfig, symbol: string, value: InstanceType<typeof D>) {
  if (pepeHedge(pair) || /PEPE/.test(baseCoinOf(symbol) ?? '') || value.lt('0.001')) return 12;
  return value.lt('0.1') ? 8 : 6;
}

export function entryBasisView(row: PortfolioRow, fresh: boolean, positionAt?: number): EntryBasisView | null {
  const qtyA = amount(row.ownedA), qtyB = amount(row.ownedB);
  const hasPosition = Boolean((qtyA && !qtyA.isZero()) || (qtyB && !qtyB.isZero()));
  if (!hasPosition) return null;
  const quoteA = priceUnit(row.pair.legA.symbol) ?? '';
  const quoteB = priceUnit(row.pair.legB.symbol) ?? '';
  const crossQuote = Boolean(quoteA && quoteB && quoteA !== quoteB);
  if (!fresh) {
    return {
      available: false, avgPriceA: '—', avgPriceB: '—', avgPairText: null,
      quoteA, quoteB, crossQuote, spreadText: '—', spreadCompact: null, spreadTone: '',
      note: positionAt === undefined ? '账户待刷新' : '待核实实仓或未决委托',
    };
  }
  // 只有选中组合的持仓快照可以使用成本参考。多组对比的「实成」仍只读已核实成交。
  const ref = row.entryBasisUnavailableReason === 'history-truncated' ? row.entryCostReference : undefined;
  const costReference = !row.entryBasis && !!ref && Number.isSafeInteger(ref.costAt) && ref.costAt > 0
    && positionAt !== undefined && ref.costAt <= positionAt;
  const basis = costReference ? ref : row.entryBasis;
  const rawA = amount(basis?.avgPriceA), rawB = amount(basis?.avgPriceB);
  if (!basis || !rawA || !rawA.gt(0) || !rawB || !rawB.gt(0)) {
    const reason = row.entryBasisUnavailableReason;
    return {
      available: false, avgPriceA: '—', avgPriceB: '—', avgPairText: null,
      quoteA, quoteB, crossQuote, spreadText: '—', spreadCompact: null, spreadTone: '',
      note: reason ? ENTRY_UNAVAILABLE_TEXT[reason] : '暂无已核实开仓均价',
    };
  }
  const formattedA = formatDecimal(rawA.toFixed(), entryPriceDigits(row.pair, row.pair.legA.symbol, rawA));
  const formattedB = formatDecimal(rawB.toFixed(), entryPriceDigits(row.pair, row.pair.legB.symbol, rawB));
  const avgPriceA = crossQuote ? `${formattedA} ${quoteA}` : formattedA;
  const avgPriceB = crossQuote ? `${formattedB} ${quoteB}` : formattedB;
  const avgPairText = `${avgPriceA} / ${avgPriceB}`;
  const spread = amount(basis.spreadBps);
  if (spread && !crossQuote && tradeIdentity(row.pair)) {
    const formattedSpread = formatDecimal(spread.toFixed(), 2, { signed: true }) + ' bp';
    const spreadTone: EntryBasisView['spreadTone'] = spread.isZero() ? '' : spread.gt(0) ? 'cx-up' : 'cx-down';
    return {
      available: true, avgPriceA, avgPriceB, avgPairText, quoteA, quoteB, crossQuote,
      spreadText: formattedSpread, spreadCompact: formattedSpread, spreadTone, costReference,
      note: costReference ? '成交记录不全，均价按本组持仓成本计算' : null,
    };
  }
  const spreadNote = crossQuote
    ? '跨计价币，不直接折算价差'
    : basis.spreadUnavailableReason === 'cross-quote' ? '结算币不同，暂无已核实开仓价差'
    : basis.spreadUnavailableReason === 'non-spread-pair'
      ? '非等量同标的价差组合'
      : '当前组合不适用价差折算';
  return {
    available: true, avgPriceA, avgPriceB, avgPairText, quoteA, quoteB, crossQuote,
    spreadText: '—', spreadCompact: null, spreadTone: '', costReference,
    note: costReference ? '均价按本组持仓成本计算 · ' + spreadNote : spreadNote,
  };
}

function legForecast(state: State, pair: PairConfig, i: number, now: number, account: Account | null) {
  const leg = i ? pair.legB : pair.legA;
  const q = i ? state.market.short : state.market.gate;
  const coin = quoteCoinOf(leg.symbol);
  if (q.venue !== leg.venue || (q.symbol ? q.symbol !== leg.symbol : !isLegacyKoruPair(pair)) ||
      (q.quoteCoin && q.quoteCoin !== coin) || q.halted || q.error) return null;
  const view = quoteView(q, now);
  const mark = amount(q.mark), rate = amount(q.funding), fx = fxRateForCoin(coin, account?.assetPrices);
  if (!view.next || view.rate === '—' || !mark?.gt(0) || !rate || !fx) return null;
  const hours = q.venue === 'LIGHTER' ? 1 : q.intervalHours;
  const known = hours !== undefined && Number.isFinite(hours) && hours >= 1 / 60 && hours <= 24;
  if (q.fundingAt !== undefined && (q.fundingAt <= 0 || q.fundingAt >= view.next ||
      (known && q.fundingAt < view.next - hours * 3600000))) return null;
  const valid = known && (q.intervalUntil === undefined || (Number.isSafeInteger(q.intervalUntil) && q.intervalUntil > now));
  return { at: view.next, price: mark.times(fx), rate, hours: valid && q.fundingAt !== undefined ? hours : null };
}

// 错期也只外推各自的一期费率。两种年化共用未取整的全年净收付。
function annualFunding(a: ReturnType<typeof legForecast>, b: ReturnType<typeof legForecast>,
  signedA: InstanceType<typeof D>, signedB: InstanceType<typeof D>) {
  if (!a?.hours || !b?.hours || signedA.isZero() || signedB.isZero()) return null;
  const usd = signedA.times(a.rate).div(a.hours).plus(signedB.times(b.rate).div(b.hours)).neg().times(8760);
  return { usd, rate: usd.div(signedA.abs()) };
}

export function flatFundingRate(state: State, pair: PairConfig, now: number) {
  const account = currentTaskAccount(state, now);
  if ((state.configured && !account) || state.pendingLeverage || state.accountError ||
      (state.activePair && pairKey(state.activePair) !== pairKey(pair))) return null;
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  if ([pair.legA, pair.legB].some(l => !new D(owned[l.symbol] ?? '0').isZero() ||
      (account && !new D(accountPosFor(account, l.symbol)).isZero()))) return null;
  const a = legForecast(state, pair, 0, now, account), b = legForecast(state, pair, 1, now, account);
  if (!a || !b) return null;
  const quantityRatio = pair.navQtyRatio ?? pair.indexQtyRatio ?? (pair.ratioMode === 'qty' ? pair.ratio : null);
  const notionalB = quantityRatio ? b.price.times(quantityRatio) : a.price.times(pair.ratio);
  return annualFunding(a, b, a.price.times(signedFactor(pair.legA.side)),
    notionalB.times(signedFactor(pair.legB.side)))?.rate ?? null;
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
    if (!qty || qty.times(signedFactor(leg.side)).lt(0) ||
        !qty.eq(owned[symbol] ?? '0') || !qty.eq(accountPosFor(account, symbol))) return null;
    const detail = accountDetailFor(account, symbol);
    const fx = fxRateForCoin(quoteCoinOf(symbol), account.assetPrices);
    const shared = !!account.peerPositionsBySymbol?.[symbol];
    const standalone = detail && !shared && qty.eq(detail.qty);
    const paid = standalone && fx ? amount(detail.fundingFee)?.times(fx) : null;
    const im = standalone && fx ? amount(detail.initialMargin)?.times(fx) : null;
    const forecast = legForecast(state, pair, i, now, account);
    const notional = forecast?.price.times(qty);
    const next = forecast && notional
      ? { at: forecast.at, value: notional.neg().times(forecast.rate), hours: forecast.hours } : null;
    return { name: labels[i], qty, shared, paid, im, next, forecast, notional };
  });
  const [a, b] = legs;
  if (!a || !b || (a.qty.isZero() && b.qty.isZero())) return null;
  const sameWindow = a.next && b.next && Math.abs(a.next.at - b.next.at) <= 60_000;
  const funding = !row.residual && a.notional && b.notional
    ? annualFunding(a.forecast, b.forecast, a.notional, b.notional) : null;
  const im = a.im && b.im ? a.im.plus(b.im) : null;
  const marginReady = a.im?.gt(0) && b.im?.gt(0) && !state.pendingLeverage &&
    (!state.ownedPair || pairKey(state.ownedPair) === row.key);
  return {
    ...result, a, b, shared: a.shared || b.shared,
    paid: a.paid && b.paid ? a.paid.plus(b.paid) : null,
    im,
    next: sameWindow && a.next && b.next ? a.next.value.plus(b.next.value) : null,
    annual: funding?.rate ?? null,
    marginAnnual: funding && im && marginReady ? funding.usd.div(im) : null,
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
