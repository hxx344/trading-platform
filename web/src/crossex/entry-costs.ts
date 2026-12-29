import type { Book, Quote } from '../../../src/crossex/market.ts';
import { canUseGenericMarketHedge, closeOrderSide, fxRateForCoin, hasLimitOnlyLeg, limitOnlyVenue, isLegacyExecution, isLegacyKoruPair, openOrderSide, ownedSymbolMap, quoteCoinOf } from '../../../src/crossex/pair.ts';
import { computePairPricing, D, walkBook } from '../../../src/crossex/pair-pricing.ts';
import { pricePlan, type Pricing } from '../../../src/crossex/pricing.ts';
import { FEE_SAMPLE_TTL, type Account, type MakerLeg, type PairConfig, type Plan, type State } from '../../../src/crossex/types.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { matchedBase, toPlan, type Draft } from './crossex-form.ts';
import type { MakerBooks } from './maker-advice.ts';

export type CostRates = { maker: string; taker: string; rpi: string };
type Mode = { mode: 'maker' | 'rpi' | 'fok'; makerLeg: MakerLeg };

// 单独的只读假设，不回写 plan.feeBps、价差门槛和下单保证金。
export function feeRates(state: State, pair: PairConfig, plan: Pick<Plan, 'mode' | 'makerLeg' | 'feeBps'>,
  now: number, rates?: CostRates) {
  const history = state.feeSamples;
  const entries = state.configured && currentTaskAccount(state, now) && history &&
    history.bindingVersion === state.bindingVersion ? history.entries : [];
  return [pair.legA, pair.legB].map((leg, i) => {
    const role = (plan.mode === 'maker' || plan.mode === 'rpi') && (plan.makerLeg ?? 'A') === (i ? 'B' : 'A')
      ? plan.mode : 'taker';
    const override = rates?.[role].trim();
    const coin = quoteCoinOf(leg.symbol);
    const sample = !override && entries.find(e => e.symbol === leg.symbol && e.role === role && e.coin === coin &&
      Number.isSafeInteger(e.at) && e.at > 0 && e.at <= now && now - e.at < FEE_SAMPLE_TTL &&
      /^-?\d{1,5}(\.\d{1,8})?$/.test(e.bps) && new D(e.bps).abs().lte(10000));
    const text = override || (sample && sample.bps) || plan.feeBps.trim();
    const bps = /^-?\d{1,5}(\.\d{1,8})?$/.test(text) && new D(text).abs().lte(10000) ? new D(text) : null;
    return { role, coin, bps, source: override ? '模拟' : sample ? '实收' : '假设', at: sample ? sample.at : null };
  });
}

export function previewFees(state: State, pair: PairConfig, plan: Plan, pricing: Pricing, account: Account, now: number) {
  const rates = feeRates(state, pair, plan, now);
  const trade = pricing[plan.action];
  const costs = rates.map(({ role, bps, coin }, i) => {
    const fx = fxRateForCoin(coin, account.assetPrices);
    const price = role === 'taker' ? (i ? trade?.shortVwap : trade?.gateVwap) : (i ? pricing.shortLimit : pricing.gateLimit);
    const qty = i && !isLegacyExecution(plan) ? pricing.nextB : pricing.next;
    return fx && bps && price && qty && new D(price).gt(0) && new D(qty).gt(0)
      ? new D(price).times(qty).times(fx).times(bps).div(10000) : null;
  });
  const note = !trade && pair.ratioMode === 'qty' && pair.legA.side === pair.legB.side
    ? '同向数量配对的预览缺少吃单均价，仅显示各腿费率。' : null;
  return { rates, total: costs[0] && costs[1] ? costs[0].plus(costs[1]) : null, note };
}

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
  function estimate(choice: Mode) {
    const { mode, makerLeg } = choice;
    const hedgeOrderType = draft.hedgeOrderType === 'market' && canUseGenericMarketHedge(pair, mode, makerLeg)
      ? 'market' as const : undefined;
    const plan = toPlan({ ...draft, ...choice, hedgeOrderType }, market, account, !!state.portfolio);
    const legacy = isLegacyExecution(plan);
    const priced = legacy ? pricePlan(market, plan, now, account, '0', account && plan.action === 'open' ? matchedBase(owned, plan.short) ?? '0' : '0')
      : computePairPricing(market, plan, account, ownedSymbolMap(owned, ownedBySymbol), now);
    if (!Number.isFinite(priced.expiresAt) || now >= priced.expiresAt) return '试算已过期';
    if (priced.errors.length && !priced.waitForSpread) return priced.errors[0];
    let fee = new D(0), impact = new D(0);
    const sizes = [priced.next, legacy ? priced.next : priced.nextB];
    const applied = feeRates(state, pair, plan, now, rates);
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
      const bps = applied[i]?.bps;
      if (!bps) return '请核对费率假设';
      fee = fee.plus(value.times(fx).times(bps).div(10000));
    }
    return { fee, rates: applied, impact, total: fee.plus(impact), sizes: sizes.join(' / '), waiting: priced.waitForSpread };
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
