import type { Book, Quote } from '../../../src/crossex/market.ts';
import { canUseGenericMarketHedge, closeOrderSide, fxRateForCoin, hasLimitOnlyLeg, limitOnlyVenue, isLegacyExecution, isLegacyKoruPair, openOrderSide, ownedSymbolMap, quoteCoinOf, samePair } from '../../../src/crossex/pair.ts';
import { pepeOpeningIssue } from '../../../src/crossex/pepe.ts';
import { historyIdentity } from '../../../src/crossex/price-identity.ts';
import { computePairPricing, D, walkBook } from '../../../src/crossex/pair-pricing.ts';
import { onlyMarketIssues, pricePlan, type Pricing } from '../../../src/crossex/pricing.ts';
import { ACCOUNT_FEE_TTL, FEE_SAMPLE_TTL, type Account, type MakerLeg, type PairConfig, type Plan, type State } from '../../../src/crossex/types.ts';
import { stamp } from '../labels.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { activePairOfDraft, formatDecimal, matchedBase, ownershipError, toPlan, type Draft } from './crossex-form.ts';
import type { MakerBooks } from './maker-advice.ts';
import { validBook } from './use-crossex-books.ts';

export type CostRates = { maker: string; taker: string; rpi: string };
type Mode = { mode: 'maker' | 'rpi' | 'fok'; makerLeg: MakerLeg };

function validRate(value: unknown, account = false): value is string {
  const pattern = account ? /^-?\d{1,5}(\.\d{1,14})?$/ : /^-?\d{1,5}(\.\d{1,8})?$/;
  return typeof value === 'string' && pattern.test(value) && new D(value).abs().lte(10000);
}

// 与 toPlan 的手续费率字段一致。草稿不能假设返佣，账户、实收和独立模拟可以为负。
function draftRate(text: string) {
  const value = text.trim();
  if (!/^-?\d{1,12}(\.\d{1,8})?$/.test(value)) return null;
  const bps = new D(value);
  return bps.gte(0) && bps.lte(10000) ? bps : null;
}

// 单独的只读假设，不回写 plan.feeBps、价差门槛和下单保证金。
export function feeRates(state: State, pair: PairConfig, plan: Pick<Plan, 'mode' | 'makerLeg' | 'feeBps'>,
  now: number, rates?: CostRates) {
  const { feeSamples, accountFees, bindingVersion } = state;
  const bound = state.configured && !!bindingVersion && currentTaskAccount(state, now);
  const entries = bound && feeSamples?.bindingVersion === bindingVersion ? feeSamples.entries : [];
  const schedule = bound && accountFees?.bindingVersion === bindingVersion && Number.isSafeInteger(accountFees.at)
    && accountFees.at > 0 && accountFees.at <= now && now - accountFees.at < ACCOUNT_FEE_TTL ? accountFees : null;
  return [pair.legA, pair.legB].map((leg, i) => {
    const role = (plan.mode === 'maker' || plan.mode === 'rpi') && (plan.makerLeg ?? 'A') === (i ? 'B' : 'A')
      ? plan.mode : 'taker';
    const override = rates?.[role]?.trim();
    const coin = quoteCoinOf(leg.symbol);
    const sample = entries.find(e => e.symbol === leg.symbol && e.role === role && e.coin === coin &&
      Number.isSafeInteger(e.at) && e.at > 0 && e.at <= now && now - e.at < FEE_SAMPLE_TTL &&
      validRate(e.bps));
    const find = (source: 'special' | 'default') => schedule?.entries.find(e => e.symbol === leg.symbol &&
      e.role === role && e.source === source && validRate(e.bps, true));
    const official = find('special') ?? find('default');
    const text = override || official?.bps || sample?.bps;
    const bps = text === undefined ? draftRate(plan.feeBps)
      : validRate(text, !override && !!official) ? new D(text) : null;
    const source = override ? '模拟' : official ? (official.source === 'special' ? '合约特例' : '场所默认')
      : sample ? '实收' : '假设';
    const at = override ? null : official ? schedule!.at : sample?.at ?? null;
    // 正数表示最近实收比本次选用费率更高。模拟不影响委托预览与退出估算。
    const deviation = sample && bps && (official || override) ? new D(sample.bps).minus(bps) : null;
    return { role, coin, bps, source, at, deviation, sampleAt: sample?.at ?? null };
  });
}

export function rateLabel(r: ReturnType<typeof feeRates>[number]) {
  const role = r.role === 'maker' ? 'Maker' : r.role === 'rpi' ? 'RPI' : 'Taker';
  return role + ' ' + r.source + ' ' + formatDecimal(r.bps?.toFixed(), 14) + ' bp' +
    (r.at ? ' · ' + r.coin + ' ' + stamp(r.at) : '') +
    (r.deviation ? ' · 实收偏差 ' + formatDecimal(r.deviation.toFixed(), 14, { signed: true }) + ' bp（' + stamp(r.sampleAt) + '）' : '');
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

function quote(q: Quote, book: Book | null, now: number, leg: PairConfig['legA'], legacy: boolean) {
  if (q.venue !== leg.venue || (q.symbol !== leg.symbol && (!legacy || q.symbol)) ||
      (q.quoteCoin && q.quoteCoin !== quoteCoinOf(leg.symbol)) ||
      (q.bookSpec && (!Number.isSafeInteger(q.bookSpec.at) || q.bookSpec.at <= 0 || q.bookSpec.at > now + 1000 ||
        now - q.bookSpec.at >= 30000 || (q.mark && q.markAt <= (q.bookSpec.validAfter ?? 0)))) ||
      !book || !validBook(book) || book.at <= Math.max(0, q.withdrawnAt ?? 0, q.bookSpec?.validAfter ?? 0) ||
      book.at > now + 1000 || now - book.at >= 6000 || book.change?.empty ||
      !book.bids.length || !book.asks.length || (q.error && (!q.bookUnavailable || q === book)) || q.halted || !q.rule ||
      !Number.isSafeInteger(q.ruleAt) || q.ruleAt <= 0 || q.ruleAt > now + 1000 || now - q.ruleAt >= 30000) return null;
  const bid = book.bids[0][0], ask = book.asks[0][0];
  if (!new D(ask).gt(bid) || book.bids.some(([px], i, levels) => i && new D(px).gte(levels[i - 1][0])) ||
      book.asks.some(([px], i, levels) => i && new D(px).lte(levels[i - 1][0]))) return null;
  return { ...q, symbol: leg.symbol, at: book.at, bids: book.bids, asks: book.asks, change: book.change,
    bid, ask, bookUnavailable: undefined, error: null };
}

// 与盘口表共用已做过撤盘和规格校验的普通盘。只替换深度，保留规则、容量、标记价的原始时刻。
export function costMarket(books: MakerBooks | null, pair: PairConfig, state: State) {
  if (!books || !Number.isSafeInteger(books.time) || (state.activePair && !samePair(state.activePair, pair))) return null;
  const legacy = isLegacyKoruPair(pair);
  const gate = quote(state.market.gate, books.a, books.time, pair.legA, legacy);
  const short = quote(state.market.short, books.b, books.time, pair.legB, legacy);
  return gate && short && Math.abs(gate.at - short.at) <= 2000 ? { gate, short } : null;
}

// 各模式独立拆出首批，复用普通盘口和原定价器，不把对冲保护限价当成交价。
export function entryCosts(books: MakerBooks | null, pair: PairConfig, draft: Draft, state: State, rates?: CostRates) {
  if (!books) return '等待双腿盘口';
  const now = books.time, { account, owned, ownedBySymbol } = state;
  const market = costMarket(books, pair, state);
  if (!market || !samePair(activePairOfDraft(draft), pair)) return '等待同步且有效的双腿盘口';
  if (state.configured && !currentTaskAccount(state, now)) return '等待账户更新';
  const { gate: a, short: b } = market;
  const choices: Mode[] = [{ mode: 'maker', makerLeg: 'A' }, { mode: 'maker', makerLeg: 'B' }];
  if (!hasLimitOnlyLeg(pair)) choices.push({ mode: 'fok', makerLeg: 'A' });
  if (a.rule?.supportRpi && !limitOnlyVenue(pair.legA.venue)) choices.push({ mode: 'rpi', makerLeg: 'A' });
  if (b.rule?.supportRpi && !limitOnlyVenue(pair.legB.venue)) choices.push({ mode: 'rpi', makerLeg: 'B' });
  const sideOf = draft.action === 'open' ? openOrderSide : closeOrderSide;
  const isSelected = (r: Mode) => r.mode === draft.mode && (r.mode === 'fok' || r.makerLeg === draft.makerLeg);
  let marketSizes: string | null = null;
  function estimate(choice: Mode, market: State['market']) {
    const { mode, makerLeg } = choice;
    const hedgeOrderType = draft.hedgeOrderType === 'market' && canUseGenericMarketHedge(pair, mode, makerLeg)
      ? 'market' as const : undefined;
    const plan = toPlan({ ...draft, ...choice, hedgeOrderType }, market, account, !!state.portfolio);
    const issue = ownershipError(state, plan);
    if (issue) return issue;
    const legacy = isLegacyExecution(plan);
    const priced = legacy ? pricePlan(market, plan, now, account, '0', account && plan.action === 'open' ? matchedBase(owned, plan.short) ?? '0' : '0')
      : computePairPricing(market, plan, account, ownedSymbolMap(owned, ownedBySymbol), now);
    if (!Number.isFinite(priced.expiresAt) || now >= priced.expiresAt) return '试算已过期';
    const sizes = [priced.next, legacy ? priced.next : priced.nextB];
    if (priced.errors.length && !priced.waitForSpread) {
      // 滑点等行情条件只否决这一行。已核实的首批量仍可用来筛选两侧同量的其他方式。
      if (isSelected(choice) && onlyMarketIssues(priced) && sizes.every(q => q && new D(q).gt(0))) {
        marketSizes = sizes.join(' / ');
      }
      return priced.errors[0];
    }
    let fee = new D(0), impact = new D(0);
    const applied = feeRates(state, pair, plan, now, rates);
    for (const i of [0, 1]) {
      const q = i ? b : a, leg = i ? pair.legB : pair.legA;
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
    try { return { ...choice, value: estimate(choice, market) }; }
    catch { return { ...choice, value: '请核对数量和费率假设' }; }
  });
  const baseline = rows.find(r => r.mode === 'fok')?.value;
  const selected = rows.find(isSelected)?.value;
  const saving = baseline && selected && typeof baseline !== 'string' && typeof selected !== 'string' && baseline.sizes === selected.sizes
    && !selected.waiting && !baseline.waiting && draft.mode !== 'fok' ? baseline.total.minus(selected.total) : null;
  // 以当前草稿的真实首批为基准，金额折算、尾批拆分可能导致切腿后两边的数量都变。
  const sizes = selected && typeof selected !== 'string' ? selected.sizes : marketSizes;
  const comparable = rows.flatMap(row => typeof row.value !== 'string' && row.value.sizes === sizes && !row.value.waiting
    ? [{ ...row, value: row.value }] : []);
  const cheapest = comparable.sort((x, y) => x.value.total.cmp(y.value.total))[0];
  const best = cheapest && comparable.length > 1 ? comparable.filter(r => r.value.total.eq(cheapest.value.total)) : [];
  const reason = !sizes ? '当前首批暂不可估' : !comparable.length ? '等待价差或有效深度'
    : comparable.length === 1 ? '仅一种方式可按同量试算' : null;
  return { rows, saving, best, reason, sizes };
}

// 只在试算副本中去掉当前价差对挂单价的夹紧，避免把用户填的门槛反推成建议。
export function quickSpread(books: MakerBooks | null, pair: PairConfig, draft: Draft, state: State) {
  if (!books || !samePair(activePairOfDraft(draft), pair) || draft.exit || pepeOpeningIssue(pair)) return null;
  // 沿用价差图的同标的、同单位判定，实时折算仍使用试算时可用的账户汇率。
  const identity = historyIdentity(pair);
  if (!identity) return null;
  const market = costMarket(books, pair, state);
  const { account, owned, ownedBySymbol } = state;
  const now = books.time;
  if (!market || (state.configured && !currentTaskAccount(state, now))) return null;
  try {
    const plan = toPlan({ ...draft, spreadBps: '-10000' }, market, account, !!state.portfolio);
    if (ownershipError(state, plan) || plan.dividendMandate) return null;
    const legacy = isLegacyExecution(plan);
    const price = (spreadBps: string) => {
      const trial = { ...plan, spreadBps };
      return legacy ? pricePlan(market, trial, now, account, '0',
        account && plan.action === 'open' ? matchedBase(owned, plan.short) ?? '0' : '0')
        : computePairPricing(market, trial, account, ownedSymbolMap(owned, ownedBySymbol), now);
    };
    const first = price(plan.spreadBps);
    if (first.errors.length || !(first.expiresAt > now)) return null;
    const units = identity.sizes;
    const maker = plan.mode === 'maker' || plan.mode === 'rpi';
    const side = plan.action === 'open' ? openOrderSide : closeOrderSide;
    const px = (isA: boolean) => {
      const leg = isA ? pair.legA : pair.legB, q = isA ? market.gate : market.short;
      const fx = fxRateForCoin(quoteCoinOf(leg.symbol), account?.assetPrices);
      const qty = new D(isA || legacy ? first.next : first.nextB ?? 0);
      if (!fx || !qty.gt(0) || !q.rule) return null;
      const buy = side(leg.side) === 'BUY';
      const passive = maker && (plan.makerLeg ?? 'A') === (isA ? 'A' : 'B');
      const atBest = buy ? q.bid : q.ask;
      const last = passive ? null : walkBook(buy ? q.asks : q.bids, qty)?.last;
      const raw = passive ? (isA ? first.gateLimit : first.shortLimit)
        : last && (buy ? last.div(q.rule.tick).ceil() : last.div(q.rule.tick).floor()).times(q.rule.tick);
      if (!raw || !new D(raw).gt(0) || (passive && (!atBest ||
          (buy ? new D(raw).lt(atBest) : new D(raw).gt(atBest))))) return null;
      return new D(raw).times(fx).div((isA ? units?.a : units?.b) ?? 1);
    };
    const a = px(true), b = px(false);
    if (!a || !b) return null;
    const [buy, sell] = side(pair.legA.side) === 'BUY' ? [a, b] : [b, a];
    const bps = D.min(10000, sell.minus(buy).times(10000).div(buy)).toDecimalPlaces(2, D.ROUND_FLOOR).toFixed();
    // 按建议值复算，确认数量、滑点、限额及一档排位仍然成立。
    const check = price(bps);
    if (check.errors.length || check.waitForSpread || check.next !== first.next || check.nextB !== first.nextB ||
        (maker && ((plan.makerLeg ?? 'A') === 'A' ? check.gateLimit !== first.gateLimit : check.shortLimit !== first.shortLimit))) return null;
    return { bps, expiresAt: Math.min(check.expiresAt, market.gate.at + 6000, market.short.at + 6000), maker };
  } catch { return null; } // 草稿尚未填完
}
