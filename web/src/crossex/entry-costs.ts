import type { Book, Quote } from '../../../src/crossex/market.ts';
import { closeOrderSide, fxRateForCoin, hasLimitOnlyLeg, limitOnlyVenue, isLegacyExecution, isLegacyKoruPair, openOrderSide, ownedSymbolMap, quoteCoinOf } from '../../../src/crossex/pair.ts';
import { computePairPricing, D, walkBook } from '../../../src/crossex/pair-pricing.ts';
import { pricePlan } from '../../../src/crossex/pricing.ts';
import type { MakerLeg, PairConfig, State } from '../../../src/crossex/types.ts';
import { matchedBase, toPlan, type Draft } from './crossex-form.ts';
import type { MakerBooks } from './maker-advice.ts';

export type CostRates = { maker: string; taker: string; rpi: string };
type Mode = { mode: 'maker' | 'rpi' | 'fok'; makerLeg: MakerLeg };

function quote(q: Quote, book: Book | null, now: number) {
  if (!book || !Number.isSafeInteger(book.at) || book.at > now + 1000 || now - book.at >= 6000 ||
      !book.bids.length || !book.asks.length || q.error || q.halted || !q.rule ||
      !Number.isSafeInteger(q.ruleAt) || q.ruleAt > now + 1000 || now - q.ruleAt >= 30000) return null;
  const bid = book.bids[0][0], ask = book.asks[0][0];
  if (!new D(bid).gt(0) || !new D(ask).gt(bid)) return null;
  return { ...q, ...book, bid, ask };
}

// 各模式独立拆出首批，复用普通盘口和原定价器，不把对冲保护限价当成交价。
export function entryCosts(books: MakerBooks | null, pair: PairConfig, draft: Draft, state: State, rates: CostRates) {
  if (!books) return '等待双腿盘口';
  const now = books.time, { account, owned, ownedBySymbol } = state;
  const a = quote(state.market.gate, books.a, now), b = quote(state.market.short, books.b, now);
  if (!a || !b || Math.abs(a.at - b.at) > 2000) return '等待同步且有效的双腿盘口';
  if (state.configured && (!account || state.accountError || account.at > now || now - account.at >= 6000)) return '等待账户更新';
  const market = { gate: a, short: b };
  const choices: Mode[] = [{ mode: 'maker', makerLeg: 'A' }, { mode: 'maker', makerLeg: 'B' }];
  if (!hasLimitOnlyLeg(pair)) choices.push({ mode: 'fok', makerLeg: 'A' });
  if (isLegacyKoruPair(pair) ? a.rule?.supportRpi !== false : a.rule?.supportRpi && !limitOnlyVenue(pair.legA.venue)) {
    choices.push({ mode: 'rpi', makerLeg: 'A' });
  }
  if (b.rule?.supportRpi && !limitOnlyVenue(pair.legB.venue)) choices.push({ mode: 'rpi', makerLeg: 'B' });
  const sideOf = draft.action === 'open' ? openOrderSide : closeOrderSide;
  const rate = (key: keyof CostRates) => {
    const text = rates[key].trim() || draft.feeBps.trim();
    if (!/^-?\d{1,5}(\.\d{1,8})?$/.test(text) || new D(text).abs().gt(10000)) throw new Error('费率假设无效');
    return new D(text).div(10000);
  };
  function estimate(choice: Mode) {
    const { mode, makerLeg } = choice;
    const plan = toPlan({ ...draft, ...choice }, market, account, !!state.portfolio);
    const legacy = isLegacyExecution(plan);
    const priced = legacy ? pricePlan(market, plan, now, account, '0', account && plan.action === 'open' ? matchedBase(owned, plan.short) ?? '0' : '0')
      : computePairPricing(market, plan, account, ownedSymbolMap(owned, ownedBySymbol), now);
    if (!Number.isFinite(priced.expiresAt) || now >= priced.expiresAt) return '试算已过期';
    if (priced.errors.length && !priced.waitForSpread) return priced.errors[0];
    let fee = new D(0), impact = new D(0);
    const sizes = [priced.next, legacy ? priced.next : priced.nextB];
    for (const i of [0, 1]) {
      const q = i ? b! : a!, leg = i ? pair.legB : pair.legA;
      const fx = fxRateForCoin(quoteCoinOf(leg.symbol), account?.assetPrices);
      if (!fx) return '缺少折算汇率';
      const qty = new D(sizes[i] ?? 0);
      if (!qty.gt(0)) return '首批数量待核';
      const buy = sideOf(leg.side) === 'BUY';
      const passive = mode !== 'fok' && makerLeg === (i ? 'B' : 'A');
      const mid = new D(q.bid).plus(q.ask).div(2);
      const limit = i ? priced.shortLimit : priced.gateLimit;
      const fill = passive ? null : walkBook(buy ? q.asks : q.bids, qty);
      if (fill && limit && (buy ? fill.last.gt(limit) : fill.last.lt(limit))) return '超过保护价';
      const value = passive && limit ? qty.times(limit) : fill?.value;
      if (!value?.gt(0)) return '无法覆盖首批';
      impact = impact.plus(value.minus(mid.times(qty)).times(buy ? 1 : -1).times(fx));
      fee = fee.plus(value.times(fx).times(rate(passive ? mode : 'taker')));
    }
    return { fee, impact, total: fee.plus(impact), sizes: sizes.join(' / '), waiting: priced.waitForSpread };
  }
  const rows = choices.map(choice => {
    try { return { ...choice, value: estimate(choice) }; }
    catch { return { ...choice, value: '请核对数量和费率假设' }; }
  });
  const baseline = rows.find(r => r.mode === 'fok')?.value;
  const selected = rows.find(r => r.mode === draft.mode && (r.mode === 'fok' || r.makerLeg === draft.makerLeg))?.value;
  const saving = baseline && selected && typeof baseline !== 'string' && typeof selected !== 'string' && baseline.sizes === selected.sizes
    && !selected.waiting && !baseline.waiting && draft.mode !== 'fok' ? baseline.total.minus(selected.total) : null;
  return { rows, saving };
}
