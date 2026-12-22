import { randomUUID } from 'node:crypto';
import Decimal from '../vendor/decimal.mjs';
import type { Runtime } from './execution.ts';
import { isFlat, matchedPairPositions, requireOwned, requireTradingPair } from './guards.ts';
import { conflict, type Ledger } from './ledger.ts';
import type { Market, MarketFeed } from './market.ts';
import {
  activeOwnedSymbols, closeOrderSide, fxRateForCoin, koreaPair, ownedQtyFor, ownedSymbolMap,
  pairKey, quoteCoinOf, resolvePair, setOwnedSymbol,
} from './pair.ts';
import { emptyRebalanceState, resolvePendingRebalance, watchRebalanceEvidence } from './rebalance.ts';
import { AccountDataError, OrderEvidence, OrderRejected, parseAdlOrder, ReadFailure } from './client.ts';
import { isTradingVenue, type Account, type AdlOrder, type AdlRank, type AdlSnapshot, type AdlView, type Intent, type PairConfig } from './types.ts';

// Use integer step counts. Never round a quotient up through the neutral point.
const D = Decimal.clone({ precision: 320, rounding: Decimal.ROUND_DOWN });
const DAY = 86_400_000;
const RANK_LOG_INTERVAL = 1_800_000;
export const ADL_START_WINDOW_MS = 60_000;
export const ADL_MAX_TOTAL_MS = 45_000;
export const ADL_MAX_ABS_MS = 120_000;
export const ADL_MAX_BATCHES = 10;
export const ADL_MAX_BATCH_NOTIONAL_USD = '10000';
export const ADL_MAX_SPREAD_BPS = '100';
export const ADL_MAX_MARK_DEVIATION_BPS = '100';
export const ADL_MAX_IMPACT_BPS = '50';
const DECIMAL_RE = /^\d{1,30}(?:\.\d{1,36})?$/;
export type AdlStopReason =
  | 'unsupported' | 'rejected' | 'spread' | 'mark-dev' | 'depth'
  | 'dust' | 'notional-cap' | 'max-batches' | 'timeout' | 'partial'
  | 'cap' | 'zero-gap' | 'book' | 'stale-mark' | 'conflict';
class AdlStopError extends Error {
  readonly stopReason: AdlStopReason;
  constructor(stopReason: AdlStopReason, message: string) {
    super(message);
    this.stopReason = stopReason;
  }
}
const positiveDec = (raw: string | null | undefined): Decimal | null => {
  if (typeof raw !== 'string' || !DECIMAL_RE.test(raw)) return null;
  try {
    const val = new D(raw);
    return val.isFinite() && val.gt(0) ? val : null;
  } catch { return null; }
};
const sameOrder = (x: AdlOrder, y: AdlOrder) => x.id === y.id && x.symbol === y.symbol && x.side === y.side &&
  x.at === y.at && x.created === y.created && new D(x.filled).eq(y.filled);
type Incident = NonNullable<AdlView['incident']>;
export interface AdlState {
  arm?: { since: number; job: string; pair: string; positions: AdlSnapshot['positions']; index: boolean };
  seen: AdlOrder[];
  event?: AdlOrder;
  incident?: Incident;
  attempts?: number;
  fillAt?: number;
  batchStartedAt?: number;
  initialHitPrior?: string;
  initialTargetHeld?: string;
  reducedTotal?: string;
  batchesDone?: number;
}
export function disarmAdl(s: Ledger, message: string) {
  const adl = s.adl;
  if (!adl) return;
  delete adl.arm;
  if (adl.incident?.status === 'checking') {
    delete adl.incident.currentBatchQty;
    Object.assign(adl.incident, { status: 'review', message });
  }
}
function ready(s: Ledger, continuingAdl = false) {
  const j = s.job, p = s.activePair;
  if (!j || !p || !s.binding || s.inBatch || j.pending || j.ioc || j.pendingHedge || j.hedgeCheck ||
      s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.rebalance?.pending ||
      s.leverage || s.dividendPosition || j.plan.dividendMandate || pairKey(resolvePair(j.plan)) !== pairKey(p)) {
    throw conflict('请先核清原单和两腿归属持仓');
  }
  const owned = ownedSymbolMap(s.owned, s.ownedBySymbol);
  if (!continuingAdl) {
    if (!matchedPairPositions(owned, p) || isFlat(s.owned, s.ownedBySymbol)) {
      throw conflict('请先核清原单和两腿归属持仓');
    }
  } else {
    for (const [sym, raw] of Object.entries(owned)) {
      if (sym !== p.legA.symbol && sym !== p.legB.symbol && !new D(raw).isZero()) {
        throw conflict('请先核清原单和两腿归属持仓');
      }
    }
    const legA = new D(owned[p.legA.symbol] ?? '0'), legB = new D(owned[p.legB.symbol] ?? '0');
    const okSign = (leg: typeof p.legA, qty: Decimal) => leg.side === 'LONG' ? qty.gte(0) : qty.lte(0);
    if (!okSign(p.legA, legA) || !okSign(p.legB, legB) || (legA.isZero() && legB.isZero())) {
      throw conflict('请先核清原单和两腿归属持仓');
    }
  }
  requireTradingPair(p);
  return p;
}
export function armAdl(s: Ledger, snapshot: AdlSnapshot, now: number) {
  const pair = ready(s);
  requireOwned(s, snapshot.account, now);
  if (s.job!.status === 'review' || s.job!.status === 'paused' || s.job!.stopRequested ||
      s.adl?.incident?.status === 'checking') throw conflict('请先核清原单和两腿归属持仓');
  const positions: AdlSnapshot['positions'] = {};
  for (const { symbol } of [pair.legA, pair.legB]) {
    const pos = snapshot.positions[symbol];
    if (!pos?.identity || !Number.isSafeInteger(pos.updated) || pos.updated > now) throw conflict('持仓身份或时间不完整，无法开启 ADL 保护');
    positions[symbol] = { ...pos };
  }
  (s.adl ??= { seen: [] }).arm = { since: now, job: s.job!.id, pair: pairKey(pair), positions,
    index: koreaPair(pair) && !!s.rebalance?.config.indexTarget };
}

export function adlReduction(pair: PairConfig, before: Ledger, after: Ledger, event: AdlOrder,
  account: Account, quotes: Market, feed: MarketFeed, now: number, index: boolean,
  opts?: { cumulativeReduced?: string; initialHitPrior?: string; initialTargetHeld?: string; maxBatchNotionalUsd?: string }) {
  const aHit = event.symbol === pair.legA.symbol;
  const hit = aHit ? pair.legA : pair.legB;
  const target = aHit ? pair.legB : pair.legA;
  const q = aHit ? quotes.short : quotes.gate;
  const rule = q.rule;
  const fresh = (at: number, age: number) => Number.isSafeInteger(at) && at > 0 && now >= at - 1000 && now < at + age;
  if (hit.symbol !== event.symbol || closeOrderSide(hit.side) !== event.side ||
      quotes.gate.symbol !== pair.legA.symbol || quotes.short.symbol !== pair.legB.symbol ||
      q.venue !== target.venue || q.halted || q.error || q.bookUnavailable || !rule || rule.supportCross === false ||
      !fresh(q.at, 3000) || !fresh(q.ruleAt, 30_000) || feed.isBookCurrent?.(q) === false) {
    throw new AdlStopError('book', '对侧盘口或规则不可用，已停批请人工核对');
  }
  if (!isTradingVenue(target.venue)) {
    throw new AdlStopError('unsupported', '对侧场所不支持实盘市价只减，已停批转人工');
  }
  const step = positiveDec(rule.step), minQty = positiveDec(rule.min), tick = positiveDec(rule.tick);
  const maxMarket = positiveDec(rule.maxMarket);
  if (!step || !minQty || !tick || !maxMarket) {
    throw new AdlStopError('unsupported', '对侧合约不支持市价单或缺少有效单笔市价上限，已停批转人工');
  }
  const targetMark = positiveDec(q.mark);
  const targetFx = positiveDec(fxRateForCoin(quoteCoinOf(target.symbol), account.assetPrices));
  if (!targetMark || !targetFx || !fresh(q.markAt, 12_000) || feed.isMarkCurrent?.(q) === false) {
    throw new AdlStopError('stale-mark', '对侧标记价或计价币汇率缺失或已过期，已熔断停批');
  }
  // k = numerator / denominator units of B per unit of A.
  let numerator = new D(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), denominator = new D(1);
  if (index || (pair.ratioMode === 'notional' && !pair.navQtyRatio && !pair.indexQtyRatio)) {
    const price = (leg: typeof pair.legA, quote: typeof q) => {
      const fx = index ? '1' : fxRateForCoin(quoteCoinOf(leg.symbol), account.assetPrices);
      const value = index ? quote.indexPrice : quote.mark;
      if (!fx || !value || !new D(value).gt(0) || !fresh(quote.markAt, 12_000) ||
          feed.isMarkCurrent?.(quote) === false) throw new AdlStopError('stale-mark', '配比估值已过期，已熔断停批');
      return new D(value).mul(fx);
    };
    if (Math.abs(quotes.gate.markAt - quotes.short.markAt) > 2000) {
      throw new AdlStopError('stale-mark', '两腿估值不同步，已熔断停批');
    }
    numerator = numerator.mul(price(pair.legA, quotes.gate));
    denominator = price(pair.legB, quotes.short);
  }
  const mul = aHit ? numerator : denominator, div = aHit ? denominator : numerator;
  const held = new D(ownedQtyFor(after, target.symbol)).abs();
  const remaining = new D(ownedQtyFor(after, hit.symbol)).abs();
  const initialHitPrior = new D(opts?.initialHitPrior ?? ownedQtyFor(before, hit.symbol)).abs();
  const initialTargetHeld = new D(opts?.initialTargetHeld ?? ownedQtyFor(after, target.symbol)).abs();
  const cumulativeReduced = new D(opts?.cumulativeReduced ?? '0');
  if (!initialHitPrior.gt(0) || cumulativeReduced.lt(0)) {
    throw new AdlStopError('conflict', 'ADL 拆批基准无效，已停批请人工核对');
  }
  const gap = held.mul(div).minus(remaining.mul(mul));
  const eventRem = D.max(0, new D(event.filled).mul(mul).minus(cumulativeReduced.mul(div)));
  const propRem = D.max(0, initialTargetHeld.mul(event.filled).minus(cumulativeReduced.mul(initialHitPrior)));
  const cap = D.min(gap, eventRem, held.mul(div));
  if (!cap.gt(0) || !propRem.gt(0)) {
    throw new AdlStopError('zero-gap', cumulativeReduced.gt(0) ? '剩余需减敞口已归零，已停批请核对两腿实仓' : '可减数量不足');
  }
  const totalCount = D.min(cap.divToInt(step.mul(div)), propRem.divToInt(step.mul(initialHitPrior)));
  const totalStep = totalCount.mul(step);
  if (!totalStep.gt(0) || totalStep.gt(held) || totalStep.mul(div).gt(cap) || totalStep.mul(initialHitPrior).gt(propRem)) {
    throw new AdlStopError('dust', '剩余可减数量不足最小步长，已停批请人工处理');
  }
  const side = closeOrderSide(target.side), buy = side === 'BUY';
  const levels = buy ? q.asks : q.bids;
  const bestRaw = buy ? q.ask : q.bid;
  if (!bestRaw || !levels[0] || !q.bid || !q.ask) {
    throw new AdlStopError('book', '盘口真空或不可用，已熔断停批');
  }
  const bid = positiveDec(q.bid), ask = positiveDec(q.ask), best = positiveDec(bestRaw);
  if (!bid || !ask || !best || bid.gte(ask) || !best.eq(levels[0][0])) {
    throw new AdlStopError('book', '盘口真空或不可用，已熔断停批');
  }
  const mid = bid.plus(ask).div(2);
  if (ask.minus(bid).div(mid).gt(new D(ADL_MAX_SPREAD_BPS).div(10_000))) {
    throw new AdlStopError('spread', '盘口点差超过 ' + ADL_MAX_SPREAD_BPS + ' bp 护栏，已熔断停批');
  }
  const maxMarkDev = new D(ADL_MAX_MARK_DEVIATION_BPS).div(10_000);
  if (best.minus(targetMark).abs().div(targetMark).gt(maxMarkDev)) {
    throw new AdlStopError('mark-dev', '盘口最优价偏离标记价超过 ' + ADL_MAX_MARK_DEVIATION_BPS + ' bp 护栏，已熔断停批');
  }
  const maxMarketQty = maxMarket.div(step).floor().mul(step);
  if (!maxMarketQty.gt(0)) {
    throw new AdlStopError('unsupported', '对侧合约市价单上限小于最小步长，已停批转人工');
  }
  const notionalCap = new D(opts?.maxBatchNotionalUsd ?? ADL_MAX_BATCH_NOTIONAL_USD);
  const worstBest = buy ? best.mul(new D(1).plus(new D(ADL_MAX_IMPACT_BPS).div(10_000))) : best;
  const maxNotionalQty = notionalCap.div(D.max(worstBest, targetMark).mul(targetFx)).div(step).floor().mul(step);
  if (!maxNotionalQty.gt(0)) {
    throw new AdlStopError('notional-cap', '单步长名义额超过单批 ' + notionalCap.toFixed() + ' USD 护栏上限，已停批转人工');
  }
  const minOrder = minQty.div(step).ceil().mul(step);
  if (totalStep.lt(minOrder)) {
    throw new AdlStopError('dust', '剩余可减数量低于合约最小下单量，已停批请人工处理');
  }
  const maxSingle = D.min(totalStep, maxMarketQty, maxNotionalQty);
  if (maxSingle.lt(minOrder)) {
    throw new AdlStopError('notional-cap', '受单笔市价或名义上限约束，单批数量低于合约最小下单量，已停批转人工');
  }
  let qty = maxSingle;
  // Shrink the penultimate batch so the remainder stays at or above the exchange minimum.
  if (totalStep.gt(maxSingle)) {
    const rem = totalStep.minus(maxSingle);
    if (rem.gt(0) && rem.lt(minOrder)) {
      const shrunk = totalStep.minus(minOrder).div(step).floor().mul(step);
      if (shrunk.gte(minOrder)) qty = shrunk;
    }
  }
  if (!qty.gt(0) || qty.lt(minQty) || qty.gt(maxMarket) || qty.gt(held) ||
      qty.mul(div).gt(cap) || qty.mul(initialHitPrior).gt(propRem)) {
    throw new AdlStopError('dust', '可减数量不符合合约规则或护栏上限，已停批请人工处理');
  }
  const maxImpact = new D(ADL_MAX_IMPACT_BPS).div(10_000);
  let depth = new D(0), worst = best;
  for (const [px, size] of levels) {
    const price = positiveDec(px), qtyAt = positiveDec(size);
    if (!price || !qtyAt || !price.mod(tick).isZero()) break;
    const impact = (buy ? price.minus(best) : best.minus(price)).div(best);
    const markDev = price.minus(targetMark).abs().div(targetMark);
    if ((buy ? price.lt(worst) : price.gt(worst)) || impact.gt(maxImpact) || markDev.gt(maxMarkDev)) break;
    depth = depth.plus(qtyAt);
    worst = price;
    if (depth.gte(qty)) break;
  }
  if (depth.lt(qty)) {
    throw new AdlStopError('depth', '护栏内可见盘口深度不足（冲击限 ' + ADL_MAX_IMPACT_BPS + ' bp / 偏离标记价限 ' + ADL_MAX_MARK_DEVIATION_BPS + ' bp），已熔断停批');
  }
  return { target, side, qty: qty.toFixed(), price: '' as const, worst: worst.toFixed(),
    exact: qty.mul(div).eq(gap), moreBatches: totalStep.gt(qty), remainingAfter: totalStep.minus(qty).toFixed() };
}

class PositionLag extends Error {
  readonly positions: AdlSnapshot['positions'];
  constructor(positions: AdlSnapshot['positions']) {
    super();
    this.positions = positions;
  }
}
function validatePositions(arm: NonNullable<AdlState['arm']>, snapshot: AdlSnapshot, expected: Ledger,
  symbol: string, at: number, now: number, before?: Ledger) {
  for (const [key, previous] of Object.entries(arm.positions)) {
    const pos = snapshot.positions[key];
    if (!pos || pos.identity !== previous.identity || !Number.isSafeInteger(pos.updated) ||
        pos.updated < previous.updated || pos.updated > now) {
      throw conflict('仓位身份或成交时间待核');
    }
  }
  const changed = snapshot.positions[symbol];
  if (!changed) throw conflict('仓位身份或成交时间待核');
  if (changed.updated < at) {
    // A retry is allowed only for the unchanged, pre-event account. Never
    // discard a contradictory identity, order or different position delta.
    if (before) {
      requireOwned(before, snapshot.account, now);
      throw new PositionLag(snapshot.positions);
    }
    throw conflict('仓位尚未反映成交');
  }
  requireOwned(expected, snapshot.account, now);
}

export async function protectAdl(rt: Runtime, checkClose: (pair: PairConfig) => void) {
  const { book, now } = rt;
  const api = rt.client();
  while (true) {
    const before = book.state, revision = book.revision, fence = rt.killFence?.();
    const adl = before.adl, arm = adl?.arm, event = adl?.event;
    if (!arm || !event || adl.incident?.status !== 'checking') return;
    const batchesDone = adl.batchesDone ?? 0;
    const cumulativeReduced = adl.reducedTotal ?? '0';
    const batchStartedAt = adl.batchStartedAt ?? now();
    const firstBatch = batchesDone === 0;
    const guard = () => {
      if (rt.stopping() || rt.killFence?.() !== fence || book.blocked ||
          event.at > now() || event.created <= arm.since || book.state.adl?.arm?.since !== arm.since ||
          book.state.adl.event?.id !== event.id ||
          !book.state.activePair || pairKey(book.state.activePair) !== arm.pair ||
          (koreaPair(book.state.activePair) && !!book.state.rebalance?.config.indexTarget !== arm.index) ||
          before.bindingVersion !== book.state.bindingVersion) throw conflict('ADL 授权已变化');
      if (firstBatch && now() - event.at >= ADL_START_WINDOW_MS) {
        throw new AdlStopError('timeout', 'ADL 事件已超出 60 秒首单准入窗口，未发保护单，请人工处理');
      }
      if (!firstBatch && batchesDone >= ADL_MAX_BATCHES) {
        throw new AdlStopError('max-batches', '已达最大拆批次数（' + ADL_MAX_BATCHES + ' 批），仍有剩余敞口，请人工处理');
      }
      if (now() - batchStartedAt >= ADL_MAX_TOTAL_MS || now() >= event.at + ADL_MAX_ABS_MS) {
        throw new AdlStopError('timeout', '拆批市价只减超出总耗时上限，已停批请人工处理');
      }
    };
    guard();
    const pair = ready(before, !firstBatch);
    if (arm.job !== before.job!.id || arm.pair !== pairKey(pair) || before.job!.stopRequested ||
        before.job!.status === 'running' || before.rebalance?.config.enabled) throw conflict('任务状态已变化');
    const targetSymbol = event.symbol === pair.legA.symbol ? pair.legB.symbol : pair.legA.symbol;
    let after: Ledger;
    let initialHitPrior: string;
    let initialTargetHeld: string;
    if (firstBatch) {
      const order = await api.adlDetail!(event.id);
      if (!sameOrder(order, event)) throw new AdlStopError('conflict', 'ADL 原号不符，已停批请人工核对');
      after = structuredClone(before);
      const base = new D(ownedQtyFor(before, event.symbol));
      if (base.isZero() || (base.gt(0) ? 'SELL' : 'BUY') !== event.side || !new D(event.filled).gt(0) ||
          base.abs().lt(event.filled)) throw new AdlStopError('conflict', 'ADL 与本地归属不符，已停批请人工核对');
      setOwnedSymbol(after, event.symbol, base.plus(base.gt(0) ? new D(event.filled).neg() : event.filled).toFixed());
      initialHitPrior = base.abs().toFixed();
      initialTargetHeld = new D(ownedQtyFor(after, targetSymbol)).abs().toFixed();
    } else {
      if (!adl.initialHitPrior || !adl.initialTargetHeld) throw new AdlStopError('conflict', 'ADL 拆批基准缺失，已停批请人工核对');
      after = structuredClone(before);
      initialHitPrior = adl.initialHitPrior;
      initialTargetHeld = adl.initialTargetHeld;
      const targetQty = new D(ownedQtyFor(after, targetSymbol));
      const targetLeg = targetSymbol === pair.legA.symbol ? pair.legA : pair.legB;
      if (targetQty.isZero() || (targetLeg.side === 'LONG' ? targetQty.lt(0) : targetQty.gt(0))) {
        throw new AdlStopError('conflict', '对侧剩余归属异常或已归零，已停批请人工核对');
      }
    }
    const first = await api.adlAccount!();
    validatePositions(arm, first, after, event.symbol, event.at, now(), firstBatch ? before : undefined);
    if (!firstBatch && adl.fillAt) validatePositions(arm, first, after, targetSymbol, adl.fillAt, now());
    await rt.pause(firstBatch ? 300 : 250);
    guard();
    const to = now();
    const history = await api.adlOrders!(Math.max(arm.since, to - DAY), to);
    if (!history.some(o => sameOrder(o, event)) || history.some(o => !adl.seen.some(prior => sameOrder(prior, o)))) {
      throw new AdlStopError('conflict', 'ADL 历史发生变化，已停批请人工核对');
    }
    const [snapshot, quotes] = await Promise.all([api.adlAccount!(), rt.market.readPair!(pair, true)]);
    const check = () => {
      guard();
      const priorLeg = { ...arm, positions: first.positions };
      validatePositions(priorLeg, snapshot, after, event.symbol, event.at, now());
      if (!firstBatch && adl.fillAt) validatePositions(priorLeg, snapshot, after, targetSymbol, adl.fillAt, now());
      if (snapshot.account.at - first.account.at < 250) throw conflict('双读间隔不足');
      checkClose(pair);
      return adlReduction(pair, before, after, event, snapshot.account, quotes, rt.market, now(), arm.index,
        { cumulativeReduced, initialHitPrior, initialTargetHeld });
    };
    const plan = check();
    if (book.revision !== revision) throw conflict('账本已变化');
    const { target, qty, side } = plan;
    const batchIndex = batchesDone + 1;
    const intent: Intent = { venue: target.venue, symbol: target.symbol, side, qty, price: '', reduceOnly: true,
      orderType: 'MARKET', tif: 'IOC', text: 'cx-reb-adl-' + randomUUID() };
    let preSendStop: AdlStopError | undefined;
    const place = rt.client(() => {
      const p = book.state.rebalance?.pending;
      if (p?.intent.text !== intent.text || p.adlOrderId !== event.id || p.conflict || p.evidenceSeen ||
          book.state.adl?.incident?.status !== 'pending' || book.state.rebalance?.config.enabled) throw conflict('保护单已变化');
      try { check(); }
      catch (err) {
        if (err instanceof AdlStopError) preSendStop = err;
        throw err;
      }
    });
    const totalRequested = firstBatch
      ? new D(qty).plus(plan.remainingAfter).toFixed()
      : (adl.incident?.requested ?? new D(cumulativeReduced).plus(qty).plus(plan.remainingAfter).toFixed());
    book.update(s => {
      const cur = s.adl!;
      if (firstBatch) {
        setOwnedSymbol(s, event.symbol, ownedQtyFor(after, event.symbol));
        cur.batchStartedAt = batchStartedAt;
        cur.initialHitPrior = initialHitPrior;
        cur.initialTargetHeld = initialTargetHeld;
        cur.reducedTotal = '0';
        cur.batchesDone = 0;
      }
      const reb = s.rebalance ??= emptyRebalanceState();
      reb.pending = { intent, pair, targetLeg: target.symbol === pair.legA.symbol ? 'legA' : 'legB',
        reason: 'ADL 拆批市价只减', action: 'reduce', baseOwned: ownedQtyFor(s, target.symbol),
        sentAt: now(), updatedAt: now(), orderId: null, filled: '0', positive: false, conflict: false,
        reads: 0, adlOrderId: event.id,
        adlBatch: { index: batchIndex, priorReduced: cumulativeReduced, priorBatches: batchesDone } };
      s.inBatch = true;
      delete cur.incident!.stopReason;
      Object.assign(cur.incident!, { status: 'pending', target: target.symbol, requested: totalRequested,
        reduced: cumulativeReduced, orderType: 'MARKET' as const, batches: batchesDone,
        maxBatches: ADL_MAX_BATCHES, currentBatchQty: qty,
        message: '第 ' + batchIndex + ' 批市价保护单待按原号核对' });
    });
    try {
      preSendStop = undefined;
      const orderId = await place.place(intent, watchRebalanceEvidence(book));
      book.update(s => {
        const pending = s.rebalance!.pending!;
        if (pending.orderId && pending.orderId !== orderId) pending.conflict = true;
        else pending.orderId = orderId;
        pending.evidenceSeen = true;
      });
    } catch (err) {
      book.update(s => {
        const p = s.rebalance!.pending!;
        if (err instanceof OrderRejected && !p.evidenceSeen && !p.orderId && !p.positive && !p.conflict) {
          delete s.adl!.incident!.currentBatchQty;
          s.rebalance!.pending = null;
          s.inBatch = false;
          const unsupported = err.code === 'RISK_CHECK_MARKET_FORBIDDEN';
          const stop = preSendStop;
          Object.assign(s.adl!.incident!, { status: 'review',
            stopReason: stop ? stop.stopReason : unsupported ? 'unsupported' : 'rejected',
            message: stop
              ? stop.message
              : unsupported
                ? '当前合约或账户禁止市价只减委托，已停批未回落限价，请人工核对'
                : '第 ' + batchIndex + ' 批市价保护单未发出或被拒绝，已停批未回落限价，请人工核对' });
        } else if (err instanceof OrderEvidence && !err.unrelated) p.conflict = true;
        delete s.adl!.arm;
      });
      return;
    }
    await resolvePendingRebalance(rt, { keepArmForAdl: true });
    const settled = book.state.adl!;
    if (settled.batchesDone !== batchIndex || !settled.fillAt) return;
    const batchFilled = new D(settled.reducedTotal ?? '0').minus(cumulativeReduced);
    if (!batchFilled.eq(qty)) return;
    const post = await api.adlAccount!();
    const prior = { ...arm, positions: snapshot.positions };
    validatePositions(prior, post, book.state, event.symbol, event.at, now());
    validatePositions(prior, post, book.state, target.symbol, settled.fillAt, now());
    guard();
    if (settled.event?.id !== event.id || settled.incident?.status !== 'review' || !settled.fillAt) return;
    if (plan.exact) {
      book.update(s => {
        delete s.adl!.incident!.stopReason;
        delete s.adl!.incident!.currentBatchQty;
        Object.assign(s.adl!.incident!, { status: 'done',
          message: '已核实对侧 ' + batchIndex + ' 批市价只减和两腿实仓' });
        if (s.rebalance?.lastResult) {
          s.rebalance.lastResult.status = 'aligned';
          s.rebalance.lastResult.message = s.adl!.incident!.message;
        }
        if (isFlat(s.owned, s.ownedBySymbol)) delete s.adl!.arm;
        else for (const key of Object.keys(arm.positions)) s.adl!.arm!.positions[key] = { ...post.positions[key]! };
      });
      return;
    }
    if (!plan.moreBatches) {
      book.update(s => {
        delete s.adl!.incident!.currentBatchQty;
        Object.assign(s.adl!.incident!, { status: 'review', stopReason: 'cap',
          message: '已按本次事件上限完成 ' + batchIndex + ' 批市价只减，仍有既有偏差敞口，请人工核对' });
        delete s.adl!.arm;
      });
      return;
    }
    if (batchIndex >= ADL_MAX_BATCHES) {
      book.update(s => {
        delete s.adl!.incident!.currentBatchQty;
        Object.assign(s.adl!.incident!, { status: 'review', stopReason: 'max-batches',
          message: '已达最大拆批次数（' + ADL_MAX_BATCHES + ' 批），仍有剩余敞口，请人工处理' });
        delete s.adl!.arm;
      });
      return;
    }
    if (now() - batchStartedAt >= ADL_MAX_TOTAL_MS || now() >= event.at + ADL_MAX_ABS_MS) {
      book.update(s => {
        delete s.adl!.incident!.currentBatchQty;
        Object.assign(s.adl!.incident!, { status: 'review', stopReason: 'timeout',
          message: '拆批市价只减超出总耗时上限，已停批请人工处理' });
        delete s.adl!.arm;
      });
      return;
    }
    book.update(s => {
      if (!s.adl?.arm || s.adl.arm.since !== arm.since || s.adl.event?.id !== event.id ||
          s.rebalance?.pending || s.inBatch) throw conflict('ADL 授权已变化');
      for (const key of Object.keys(arm.positions)) s.adl.arm.positions[key] = { ...post.positions[key]! };
      delete s.adl.incident!.currentBatchQty;
      Object.assign(s.adl.incident!, { status: 'checking',
        message: '第 ' + batchIndex + ' 批市价只减已核清，正在准备第 ' + (batchIndex + 1) + ' 批' });
    });
  }
}

export function createAdlMonitor(rt: Runtime, interrupt: () => void, storageFailure: () => void,
  checkClose: (pair: PairConfig) => void, notify?: (key: string, text: string) => void, log?: (line: string) => void) {
  const { book, now } = rt;
  let scope = '', checkedAt: number | null = null, rankAt: number | null = null;
  let ranks: AdlRank[] = [];
  let rankErrors: AdlView['rankErrors'] = [];
  const rankLogged = new Map<string, number>();
  const rankFailing = new Set<string>();
  let flight: Promise<void> | undefined;
  let nextAttempt = 0;
  const key = () => book.state.bindingVersion + ':' + book.state.job?.id;
  const symbols = () => activeOwnedSymbols(book.state);
  // A fill and the ADL that follows it may reach us in reverse order.
  const monitored = () => {
    const s = book.state, owned = symbols();
    if (!s.job || (!s.inBatch && s.job.status !== 'running')) return owned;
    const p = resolvePair(s.job.plan);
    return [...new Set([...owned, p.legA.symbol, p.legB.symbol])];
  };
  function alert(id: string, message: string) {
    try { notify?.('cx-adl-' + book.state.bindingVersion + '-' + id, '【CrossEx ADL】' + message); }
    catch { /* 页面和账本仍保留处置结果 */ }
  }
  function logRank(line: string) {
    try { log?.('CrossEx ADL 排名' + line); }
    catch { /* 日志故障不影响成交监测 */ }
  }
  function recordRanks(targets: string[], data: PromiseSettledResult<AdlRank | null>[], at: number) {
    ranks = [];
    rankErrors = [];
    for (const [i, result] of data.entries()) {
      const symbol = targets[i]!;
      if (result.status === 'fulfilled') {
        if (result.value) ranks.push(result.value);
        if (rankFailing.delete(symbol)) logRank('读取恢复：' + symbol);
        continue;
      }
      const error: unknown = result.reason;
      // Only the client's fixed texts are safe to show. Other errors may quote the reply.
      const message = error instanceof ReadFailure || error instanceof AccountDataError ? error.message : '读取异常';
      rankErrors.push({ symbol, message });
      const id = symbol + message, last = rankLogged.get(id);
      if (last !== undefined && at >= last && at - last < RANK_LOG_INTERVAL) continue;
      rankLogged.set(id, at);
      rankFailing.add(symbol);
      logRank('查询失败：' + symbol + '，' + message);
    }
  }
  function stopAdding(draft: Ledger, message: string) {
    if (draft.rebalance) draft.rebalance.config.enabled = false;
    if (draft.job) delete draft.job.autoResume;
    if (draft.job?.status === 'running') {
      draft.job.status = 'paused';
      draft.job.nextAt = null;
      draft.job.updatedAt = now();
      draft.job.message = message;
    }
  }
  function suspend(message: string) {
    if (book.state.job?.status === 'running' || book.state.job?.autoResume || book.state.rebalance?.config.enabled || book.state.adl?.arm) {
      book.update(s => {
        stopAdding(s, message);
        s.adl ??= { seen: [] };
        disarmAdl(s, message);
        s.notice = message;
      });
    }
    // A paused job can still be between its first fill and the immediate hedge.
    interrupt();
  }
  function observe(list: AdlOrder[]) {
    const s = book.state, prior = s.adl, job = s.job;
    const owned = monitored();
    const relevant = list.filter(o => owned.includes(o.symbol) && o.created >= (job?.createdAt ?? 0));
    const unseen = relevant.filter(o => !prior?.seen.some(old => sameOrder(old, o)));
    if (!unseen.length) return;
    const event = unseen.sort((x, y) => y.at - x.at)[0]!;
    const collision = unseen.length !== 1 || prior?.seen.some(o => o.id === event.id) ||
      prior?.incident?.status === 'checking' || prior?.incident?.status === 'pending';
    const automatic = !collision && prior?.arm && event.created > prior.arm.since &&
      event.at <= now() && now() - event.at < ADL_START_WINDOW_MS;
    const message = automatic ? '已停止追加，正在核实 ADL 原单和两腿实仓'
      : collision ? '多笔或冲突 ADL，请核对原单与两腿实仓' : '未获本次自动只减授权，请核对原单和两腿敞口';
    book.update(draft => {
      const adl = draft.adl ??= { seen: [] };
      adl.seen = [...adl.seen.filter(o => o.created >= now() - DAY), ...unseen].slice(-200);
      stopAdding(draft, message);
      if (!automatic) delete adl.arm;
      if (adl.incident?.status === 'pending') {
        adl.incident.message = '保护单尚未结清，又发现 ADL，请按原号核对';
        return;
      }
      adl.event = event;
      adl.attempts = 0;
      delete adl.fillAt;
      delete adl.batchStartedAt;
      delete adl.initialHitPrior;
      delete adl.initialTargetHeld;
      delete adl.reducedTotal;
      delete adl.batchesDone;
      adl.incident = { symbol: event.symbol, qty: event.filled, at: event.at,
        status: automatic ? 'checking' : 'review', message, orderType: 'MARKET', maxBatches: ADL_MAX_BATCHES };
    });
    nextAttempt = 0;
    interrupt();
    alert(event.id, event.symbol + ' 减仓 ' + event.filled + '，' + message);
  }
  async function scan() {
    const start = now(), source = key(), targets = symbols();
    if (rt.stopping() || book.blocked || !book.state.binding || !monitored().length) return;
    const current = () => !rt.stopping() && !book.blocked && key() === source;
    if (scope !== source) { checkedAt = rankAt = null; ranks = []; rankErrors = []; scope = source; }
    async function readOrders() {
      let list: AdlOrder[];
      try { list = await rt.client().adlOrders!(start - DAY, start); }
      catch (error) {
        if (current()) {
          checkedAt = null;
          if (error instanceof AccountDataError) suspend('ADL 委托证据不完整，已停止自动处理，请核查原号');
          alert('history-' + Math.floor(start / 300000), '成交监测中断，请检查专户和历史委托');
        }
        return;
      }
      if (!current()) return;
      checkedAt = start;
      try { observe(list); }
      catch { storageFailure(); }
    }
    async function readRanks() {
      if (rankAt && start >= rankAt && start - rankAt < 15_000) return;
      const data = await Promise.allSettled(targets.map(async sym => rt.client().adlRank!(sym)));
      if (!current()) return;
      rankAt = start;
      recordRanks(targets, data, start);
      for (const rank of ranks) {
        if (rank.highest) alert(rank.symbol + '-' + Math.floor(start / 1_800_000),
          rank.symbol + ' 上游排在最高档，CrossEx 内部 ' + rank.internal + '/5，尚不能据此判定成交');
      }
    }
    await Promise.all([readOrders(), readRanks()]);
  }
  function poll() {
    return flight ??= scan().finally(() => { flight = undefined; });
  }
  function view(): AdlView | undefined {
    const s = book.state, current = key() === scope, owned = symbols();
    if (!s.binding || (!owned.length && !s.adl?.incident)) return;
    return { enabled: !!s.adl?.arm, symbols: owned, checkedAt: current ? checkedAt : null,
      rankAt: current ? rankAt : null, ranks: current ? ranks.filter(r => owned.includes(r.symbol)) : [],
      rankErrors: current ? rankErrors.filter(r => owned.includes(r.symbol)) : [],
      incident: s.adl?.incident };
  }
  function delay() {
    return book.state.adl?.incident?.status === 'checking' ? Math.max(0, nextAttempt - now()) : Infinity;
  }
  async function execute() {
    const event = book.state.adl!.event!;
    book.update(s => { s.adl!.attempts = (s.adl!.attempts ?? 0) + 1; });
    try { await protectAdl(rt, checkClose); }
    catch (error) {
      // A stale snapshot cannot erase an earlier veto, even if the replica catches up later.
      const adl = book.state.adl!;
      if (adl.incident?.status === 'checking') {
        if (error instanceof PositionLag && (adl.batchesDone ?? 0) === 0 && (adl.attempts ?? 0) < 3 && adl.arm && !rt.stopping()) {
          // Both legs passed identity, time and pre-event ownership checks.
          // Retain these lower bounds even across a replica lag retry.
          book.update(s => {
            const positions = s.adl!.arm!.positions;
            for (const symbol of Object.keys(positions)) positions[symbol]!.updated = error.positions[symbol]!.updated;
          });
          nextAttempt = now() + 2000;
          return;
        }
        if (error instanceof AdlStopError) {
          book.update(s => {
            if (s.adl?.incident?.status === 'checking') {
              s.adl.incident.stopReason = error.stopReason;
              delete s.adl.incident.currentBatchQty;
            }
            disarmAdl(s, error.message);
          });
        } else {
          book.update(s => {
            if (s.adl?.incident?.status === 'checking') delete s.adl.incident.currentBatchQty;
            disarmAdl(s, (adl.batchesDone ?? 0) > 0
              ? '第 ' + ((adl.batchesDone ?? 0) + 1) + ' 批前原单、归属、实仓或盘口未核清，已停批请人工核对'
              : '原单、归属、实仓或盘口未核清，未发保护单，请人工核对');
          });
        }
      } else if (adl.incident?.status === 'review' && !adl.incident.stopReason) {
        book.update(s => {
          delete s.adl!.arm;
          delete s.adl!.incident!.currentBatchQty;
          if (error instanceof AdlStopError) {
            Object.assign(s.adl!.incident!, { stopReason: error.stopReason, message: error.message });
          } else {
            const hasConcurrentAdl = s.adl!.incident!.message.includes('又发现 ADL');
            Object.assign(s.adl!.incident!, {
              stopReason: 'conflict',
              ...(hasConcurrentAdl ? {} : {
                message: '第 ' + (s.adl!.batchesDone ?? 1) + ' 批成交后授权、原单或实仓复核未通过，已停批请人工核对',
              }),
            });
          }
        });
      }
    }
    const incident = book.state.adl?.incident;
    if (incident) {
      if (incident.status !== 'done' && book.state.adl?.arm) book.update(s => { delete s.adl!.arm; });
      const batchNote = incident.batches !== undefined && incident.maxBatches !== undefined
        ? '（' + incident.batches + '/' + incident.maxBatches + ' 批）' : '';
      alert(event.id + '-result', incident.message + (incident.target ? ' · ' + incident.target + ' 已核减 ' +
        (incident.reduced ?? '待核') + ' / ' + incident.requested + batchNote : ''));
    }
  }
  return { poll, view, delay, execute, drain: () => flight,
    pushed(row: Record<string, unknown>) {
      if (typeof row.symbol !== 'string' || !monitored().includes(row.symbol)) return;
      try {
        let event: AdlOrder;
        try { event = parseAdlOrder(row, book.state.binding!.uid); }
        catch {
          suspend('收到未核实的 ADL 推送，已停止自动处理，请核查原号');
          alert('push-' + Math.floor(now() / 300000), 'ADL 推送字段不完整，请核实原单与敞口');
          return;
        }
        observe([event]);
      }
      catch { storageFailure(); }
      void poll().catch(storageFailure);
    },
  };
}
