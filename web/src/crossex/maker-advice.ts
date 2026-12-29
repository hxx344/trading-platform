import type { Book, Quote } from '../../../src/crossex/market.ts';
import { baseCoinOf, canUseGenericMarketHedge, closeOrderSide, isLegacyExecution, isLegacyKoruPair, openOrderSide, ownedSymbolMap, quoteCoinOf } from '../../../src/crossex/pair.ts';
import { computePairPricing, D, walkBook } from '../../../src/crossex/pair-pricing.ts';
import { computePricing, type Pricing } from '../../../src/crossex/pricing.ts';
import type { MakerLeg, PairConfig, State } from '../../../src/crossex/types.ts';
import { activePairOfDraft, matchedBase, toPlan, VENUE, type Draft } from './crossex-form.ts';

// a、b 是各自作为对冲腿时的首批需求。切换挂单腿可能改变金额折算、最小量和尾批拆分。
export function hedgeBatch(draft: Draft, state: State, pricing: Pricing | null, now: number) {
  if (!(draft.action === 'open' && draft.unit === 'amount' ? draft.amount : draft.qty).trim()) return null;
  if (!pricing) return undefined;
  const { market, account, owned, ownedBySymbol } = state;
  try {
    const pair = activePairOfDraft(draft);
    const makerLeg = draft.makerLeg === 'A' ? 'B' : 'A';
    const hedgeOrderType = draft.hedgeOrderType === 'market' && canUseGenericMarketHedge(pair, draft.mode, makerLeg)
      ? 'market' as const : undefined;
    const plan = toPlan({ ...draft, makerLeg, hedgeOrderType }, market, account, !!state.portfolio);
    const other = isLegacyExecution(plan)
      ? computePricing(market, plan, account, '0', account ? matchedBase(owned, plan.short) ?? '0' : '0').pricing
      : computePairPricing(market, plan, account, ownedSymbolMap(owned, ownedBySymbol), now);
    const [makerA, makerB] = draft.makerLeg === 'A' ? [pricing, other] : [other, pricing];
    const a = makerB.next, b = isLegacyKoruPair(pair) ? makerA.next : makerA.nextB;
    if (!b || !makerB.nextB || ![a, b, makerA.next, makerB.nextB].every(value => new D(value).gt(0))) return undefined;
    return { a, b, expiresAt: Math.min(pricing.expiresAt, other.expiresAt) };
  } catch {
    return undefined;
  }
}

type Batch = ReturnType<typeof hedgeBatch>;
export type MakerBooks = { a: Book | null; b: Book | null; time: number };

function hedgeSide(book: Book, quote: Quote, side: 'BUY' | 'SELL', slip: string, qty?: string) {
  const buy = side === 'BUY';
  const ask = new D(book.asks[0][0]), bid = new D(book.bids[0][0]);
  if (bid.gte(ask)) return null;
  const mid = ask.plus(bid).div(2);
  const tick = new D(quote.rule!.tick);
  const scale = new D(slip).div(10_000);
  const limit = buy ? ask.mul(scale.plus(1)).div(tick).floor().mul(tick)
    : bid.mul(new D(1).minus(scale)).div(tick).ceil().mul(tick);
  const levels = buy ? book.asks : book.bids;
  let depth = new D(0);
  for (let i = 0; i < levels.length; i++) {
    const [price, size] = levels[i];
    const px = new D(price);
    if (i && (buy ? px.lte(levels[i - 1][0]) : px.gte(levels[i - 1][0]))) return null;
    if (buy ? px.lte(limit) : px.gte(limit)) depth = depth.plus(size);
  }
  const width = ask.minus(bid).mul(10_000).div(mid).toDecimalPlaces(2);
  const coverage = qty ? depth.div(qty).toDecimalPlaces(2, D.ROUND_DOWN) : null;
  const fill = qty && depth.gte(qty) ? walkBook(levels, new D(qty)) : null;
  // 均价对中间价的偏离已经包含半个点差和逐档冲击，不再重复加点差。
  const cost = fill && qty ? fill.value.div(qty).minus(mid).abs().mul(10_000).div(mid).toDecimalPlaces(2) : null;
  return { side, width, depth, coverage, cost, mid };
}

export function makerAdvice(books: MakerBooks | null, pair: PairConfig, market: State['market'],
  draft: Pick<Draft, 'action' | 'slippageBps'>, batch: Batch) {
  const slip = draft.slippageBps.trim();
  if (!/^\d{1,12}(\.\d{1,8})?$/.test(slip) || new D(slip).gt(500)) return '请先填写有效的对冲滑点上限';
  if (!books?.a || !books.b || [books.a, books.b].some(book =>
    !book.asks.length || !book.bids.length || books.time - book.at >= 6000 || book.at > books.time + 1000)) {
    return '等待两腿有效盘口';
  }
  if (Math.abs(books.a.at - books.b.at) > 2000) return '两腿盘口相差超过 2 秒';
  if ([market.gate, market.short].some(q => q.halted || !q.rule?.tick || !(Number(q.rule.tick) > 0) ||
    !Number.isSafeInteger(q.ruleAt) || q.ruleAt <= 0 || books.time - q.ruleAt >= 30_000 ||
    q.ruleAt > books.time + 1000)) return '等待两腿交易规则刷新';
  if (batch === undefined) return '首批数量待确认';
  if (batch && books.time >= batch.expiresAt) return '等待首批试算刷新';
  const orderSide = draft.action === 'open' ? openOrderSide : closeOrderSide;
  const a = hedgeSide(books.a, market.gate, orderSide(pair.legA.side), slip, batch?.a);
  const b = hedgeSide(books.b, market.short, orderSide(pair.legB.side), slip, batch?.b);
  if (!a || !b) return '等待有效买卖档位';
  const { legA, legB } = pair;
  const sameVenue = legA.venue === legB.venue;
  const sameBase = baseCoinOf(legA.symbol) === baseCoinOf(legB.symbol);
  const names = [legA, legB].map(({ venue, symbol }) => !sameVenue ? VENUE[venue]
    : VENUE[venue] + ' ' + baseCoinOf(symbol) + (sameBase ? '/' + quoteCoinOf(symbol) : ''));
  const result = (maker: MakerLeg | null, reason: string) => ({ maker, reason, a, b, slip, names });
  const prefer = (hedgeA: boolean, why: string) =>
    result(hedgeA ? 'B' : 'A', names[hedgeA ? 0 : 1] + ' ' + why);
  // 对冲 A 更优时挂 B，反之亦然。先看滑点内是否够量，再比首批成本，同价优先余量。
  if (a.coverage && b.coverage) {
    if (!a.cost && !b.cost) return result(null, '两侧可见深度均不足首批');
    if (!a.cost || !b.cost) return prefer(!!a.cost, '可覆盖首批，另一侧不足');
    if (!a.cost.eq(b.cost)) return prefer(a.cost.lt(b.cost), '对冲偏离中价更少');
    const diff = a.coverage.cmp(b.coverage);
    return diff ? prefer(diff > 0, '对冲深度余量更大') : result(null, '两侧对冲条件相近');
  }
  // 未填量时仅在点差和可比深度不相悖时初判。名义组合不能直接比较不同标的数量。
  if (a.depth.isZero() && b.depth.isZero()) return result(null, '滑点范围内均无可用深度');
  const byQty = pair.ratioMode === 'qty';
  if (byQty ? !sameBase
    : quoteCoinOf(pair.legA.symbol) !== quoteCoinOf(pair.legB.symbol)) return result(null, '填入委托量后比较首批');
  const depthA = byQty ? a.depth : a.depth.mul(a.mid);
  const depthB = byQty ? b.depth : b.depth.mul(b.mid);
  const deeper = depthA.mul(pair.ratio).cmp(depthB), tighter = b.width.cmp(a.width);
  if (deeper * tighter < 0) return result(null, '点差和深度各有优势，填入委托量后再比较');
  const better = deeper || tighter;
  return better ? result(better > 0 ? 'B' : 'A', '盘口初判，填入委托量后复核') : result(null, '两侧盘口相近');
}
