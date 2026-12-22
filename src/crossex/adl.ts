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
import type { Account, AdlOrder, AdlRank, AdlSnapshot, AdlView, Intent, PairConfig } from './types.ts';

// Use integer step counts. Never round a quotient up through the neutral point.
const D = Decimal.clone({ precision: 320, rounding: Decimal.ROUND_DOWN });
const DAY = 86_400_000;
const RANK_LOG_INTERVAL = 1_800_000;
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
}
export function disarmAdl(s: Ledger, message: string) {
  const adl = s.adl;
  if (!adl) return;
  delete adl.arm;
  if (adl.incident?.status === 'checking') Object.assign(adl.incident, { status: 'review', message });
}
function ready(s: Ledger) {
  const j = s.job, p = s.activePair;
  if (!j || !p || !s.binding || s.inBatch || j.pending || j.ioc || j.pendingHedge || j.hedgeCheck ||
      s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.rebalance?.pending ||
      s.leverage || s.dividendPosition || j.plan.dividendMandate || pairKey(resolvePair(j.plan)) !== pairKey(p) ||
      !matchedPairPositions(ownedSymbolMap(s.owned, s.ownedBySymbol), p) || isFlat(s.owned, s.ownedBySymbol)) {
    throw conflict('请先核清原单和两腿归属持仓');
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
  account: Account, quotes: Market, feed: MarketFeed, now: number, index: boolean) {
  const aHit = event.symbol === pair.legA.symbol;
  const hit = aHit ? pair.legA : pair.legB;
  const target = aHit ? pair.legB : pair.legA;
  const q = aHit ? quotes.short : quotes.gate;
  const rule = q.rule;
  const fresh = (at: number, age: number) => Number.isSafeInteger(at) && at > 0 && now >= at - 1000 && now < at + age;
  if (hit.symbol !== event.symbol || closeOrderSide(hit.side) !== event.side ||
      quotes.gate.symbol !== pair.legA.symbol || quotes.short.symbol !== pair.legB.symbol ||
      q.venue !== target.venue || q.halted || q.error || q.bookUnavailable || !rule || rule.supportCross === false ||
      !fresh(q.at, 3000) || !fresh(q.ruleAt, 30_000) || feed.isBookCurrent?.(q) === false) throw conflict('对侧盘口或规则不可用');
  // k = numerator / denominator units of B per unit of A.
  let numerator = new D(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), denominator = new D(1);
  if (index || (pair.ratioMode === 'notional' && !pair.navQtyRatio && !pair.indexQtyRatio)) {
    const price = (leg: typeof pair.legA, quote: typeof q) => {
      const fx = index ? '1' : fxRateForCoin(quoteCoinOf(leg.symbol), account.assetPrices);
      const value = index ? quote.indexPrice : quote.mark;
      if (!fx || !value || !new D(value).gt(0) || !fresh(quote.markAt, 12_000) ||
          feed.isMarkCurrent?.(quote) === false) throw conflict('配比估值已过期');
      return new D(value).mul(fx);
    };
    if (Math.abs(quotes.gate.markAt - quotes.short.markAt) > 2000) throw conflict('两腿估值不同步');
    numerator = numerator.mul(price(pair.legA, quotes.gate));
    denominator = price(pair.legB, quotes.short);
  }
  const mul = aHit ? numerator : denominator, div = aHit ? denominator : numerator;
  const held = new D(ownedQtyFor(after, target.symbol)).abs();
  const remaining = new D(ownedQtyFor(after, hit.symbol)).abs();
  const prior = new D(ownedQtyFor(before, hit.symbol)).abs();
  const gap = held.mul(div).minus(remaining.mul(mul));
  const cap = D.min(gap, new D(event.filled).mul(mul), held.mul(div));
  const step = new D(rule.step);
  const count = D.min(cap.divToInt(step.mul(div)), held.mul(event.filled).divToInt(step.mul(prior)));
  const qty = count.mul(step);
  if (!qty.gt(0) || qty.lt(rule.min) || qty.gt(rule.maxLimit) || qty.gt(held) ||
      qty.mul(div).gt(cap) || qty.mul(prior).gt(held.mul(event.filled))) throw conflict('可减数量不足或超过单笔限额');
  const side = closeOrderSide(target.side), buy = side === 'BUY';
  const levels = buy ? q.asks : q.bids;
  const best = buy ? q.ask : q.bid;
  if (!best || !levels[0] || !new D(best).eq(levels[0][0]) || !q.bid || !q.ask || new D(q.bid).gte(q.ask)) {
    throw conflict('盘口不可用');
  }
  // Fixed 10 bp from the executable touch, rounded inward. Use the actual worst level.
  const bound = new D(best).mul(buy ? '1.001' : '0.999');
  let depth = new D(0), worst = new D(best);
  for (const [px, size] of levels) {
    const price = new D(px);
    if (!price.gt(0) || !new D(size).gt(0) || !price.mod(rule.tick).isZero() ||
        (buy ? price.lt(worst) || price.gt(bound) : price.gt(worst) || price.lt(bound))) break;
    depth = depth.plus(size);
    worst = price;
    if (depth.gte(qty)) break;
  }
  if (depth.lt(qty)) throw conflict('保护价内深度不足');
  return { target, side, qty: qty.toFixed(), price: worst.toFixed(), exact: qty.mul(div).eq(gap) };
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
  const before = book.state, revision = book.revision, fence = rt.killFence?.();
  const adl = before.adl, arm = adl?.arm, event = adl?.event;
  if (!arm || !event || adl.incident?.status !== 'checking') return;
  const guard = () => {
    if (rt.stopping() || rt.killFence?.() !== fence || book.blocked || now() - event.at >= 60_000 ||
        event.at > now() || event.created <= arm.since || book.state.adl?.arm?.since !== arm.since ||
        book.state.adl.event?.id !== event.id ||
        !book.state.activePair || pairKey(book.state.activePair) !== arm.pair ||
        (koreaPair(book.state.activePair) && !!book.state.rebalance?.config.indexTarget !== arm.index) ||
        before.bindingVersion !== book.state.bindingVersion) throw conflict('ADL 授权已变化');
  };
  guard();
  const pair = ready(before);
  if (arm.job !== before.job!.id || arm.pair !== pairKey(pair) || before.job!.stopRequested ||
      before.job!.status === 'running' || before.rebalance?.config.enabled) throw conflict('任务状态已变化');
  const api = rt.client();
  const order = await api.adlDetail!(event.id);
  if (!sameOrder(order, event)) throw conflict('ADL 原号不符');
  const after = structuredClone(before);
  const base = new D(ownedQtyFor(before, event.symbol));
  if (base.isZero() || (base.gt(0) ? 'SELL' : 'BUY') !== event.side || !new D(event.filled).gt(0) ||
      base.abs().lt(event.filled)) throw conflict('ADL 与本地归属不符');
  setOwnedSymbol(after, event.symbol, base.plus(base.gt(0) ? new D(event.filled).neg() : event.filled).toFixed());
  const first = await api.adlAccount!();
  validatePositions(arm, first, after, event.symbol, event.at, now(), before);
  await rt.pause(300);
  guard();
  const to = now();
  const history = await api.adlOrders!(Math.max(arm.since, to - DAY), to);
  if (!history.some(o => sameOrder(o, event)) || history.some(o => !adl.seen.some(prior => sameOrder(prior, o)))) {
    throw conflict('ADL 历史发生变化');
  }
  const [snapshot, quotes] = await Promise.all([api.adlAccount!(), rt.market.readPair!(pair, true)]);
  const check = () => {
    guard();
    validatePositions({ ...arm, positions: first.positions }, snapshot, after, event.symbol, event.at, now());
    if (snapshot.account.at - first.account.at < 250) throw conflict('双读间隔不足');
    checkClose(pair);
    return adlReduction(pair, before, after, event, snapshot.account, quotes, rt.market, now(), arm.index);
  };
  const plan = check();
  if (book.revision !== revision) throw conflict('账本已变化');
  const { target, qty, price, side } = plan;
  const intent: Intent = { venue: target.venue, symbol: target.symbol, side, qty, price, reduceOnly: true,
    orderType: 'LIMIT', tif: 'IOC', text: 'cx-reb-adl-' + randomUUID() };
  const place = rt.client(() => {
    const p = book.state.rebalance?.pending;
    if (p?.intent.text !== intent.text || p.adlOrderId !== event.id || p.conflict || p.evidenceSeen ||
        book.state.adl?.incident?.status !== 'pending' || book.state.rebalance?.config.enabled) throw conflict('保护单已变化');
    check();
  });
  book.update(s => {
    setOwnedSymbol(s, event.symbol, ownedQtyFor(after, event.symbol));
    const reb = s.rebalance ??= emptyRebalanceState();
    reb.pending = { intent, pair, targetLeg: target.symbol === pair.legA.symbol ? 'legA' : 'legB',
      reason: 'ADL 对侧只减', action: 'reduce', baseOwned: ownedQtyFor(s, target.symbol),
      sentAt: now(), updatedAt: now(), orderId: null, filled: '0', positive: false, conflict: false,
      reads: 0, adlOrderId: event.id };
    s.inBatch = true;
    Object.assign(s.adl!.incident!, { status: 'pending', target: target.symbol, requested: qty, message: '保护单待按原号核对' });
  });
  try {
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
        s.rebalance!.pending = null;
        s.inBatch = false;
        Object.assign(s.adl!.incident!, { status: 'review', message: '保护单未发出或被拒绝，请核对剩余敞口' });
      } else if (err instanceof OrderEvidence && !err.unrelated) p.conflict = true;
      delete s.adl!.arm;
    });
    return;
  }
  await resolvePendingRebalance(rt);
  const result = book.state.adl?.incident;
  if (result?.reduced !== qty || !plan.exact) return;
  const post = await api.adlAccount!();
  const settled = book.state.adl!;
  const prior = { ...arm, positions: snapshot.positions };
  validatePositions(prior, post, book.state, event.symbol, event.at, now());
  validatePositions(prior, post, book.state, target.symbol, settled.fillAt!, now());
  guard();
  if (settled.event?.id === event.id && settled.incident?.status === 'review' && settled.fillAt) {
    book.update(s => {
      Object.assign(s.adl!.incident!, { status: 'done', message: '已核实对侧减仓和两腿实仓' });
      if (s.rebalance?.lastResult) {
        s.rebalance.lastResult.status = 'aligned';
        s.rebalance.lastResult.message = s.adl!.incident!.message;
      }
      if (isFlat(s.owned, s.ownedBySymbol)) delete s.adl!.arm;
      else for (const key of Object.keys(arm.positions)) s.adl!.arm!.positions[key] = { ...post.positions[key]! };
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
      event.at <= now() && now() - event.at < 60_000;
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
      adl.incident = { symbol: event.symbol, qty: event.filled, at: event.at,
        status: automatic ? 'checking' : 'review', message };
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
        if (error instanceof PositionLag && (adl.attempts ?? 0) < 3 && adl.arm && !rt.stopping()) {
          // Both legs passed identity, time and pre-event ownership checks.
          // Retain these lower bounds even across a replica lag retry.
          book.update(s => {
            const positions = s.adl!.arm!.positions;
            for (const symbol of Object.keys(positions)) positions[symbol]!.updated = error.positions[symbol]!.updated;
          });
          nextAttempt = now() + 2000;
          return;
        }
        book.update(s => disarmAdl(s, '原单、归属、实仓或盘口未核清，未发保护单，请人工核对'));
      }
    }
    const incident = book.state.adl?.incident;
    if (incident) {
      if (incident.status !== 'done' && book.state.adl?.arm) book.update(s => { delete s.adl!.arm; });
      alert(event.id + '-result', incident.message + (incident.target ? ' · ' + incident.target + ' 已核减 ' +
        (incident.reduced ?? '待核') + ' / ' + incident.requested : ''));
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
