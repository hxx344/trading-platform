import Decimal from '../vendor/decimal.mjs';
import { disarmAdl } from './adl-outcome.ts';
import type { Book, Ledger } from './ledger.ts';
import { ownedQtyFor, pairKey, resolvePair } from './pair.ts';
import type { AdlOrder } from './types.ts';

const D = Decimal.clone({ precision: 320, rounding: Decimal.ROUND_DOWN });
type Share = { id: string; binding: string; job: string; before: string; qty: string };
type Entry = { uid: string; order: AdlOrder; shares: Share[]; conflict?: AdlOrder };
export interface PortfolioAdlJournal { events: Entry[] }
interface Scope {
  root: object;
  id: string;
  read(): { groups: Record<string, Ledger>; journal?: PortfolioAdlJournal };
  update(change: (groups: Record<string, Ledger>, journal: PortfolioAdlJournal) => void): void;
}
export interface AdlObservation {
  change(s: Ledger): void;
  id: string;
  message: string;
  soft?: boolean;
}
type Assigned = AdlOrder & { sourceFilled?: string };
const scopes = new WeakMap<Book, Scope>();
const books = new WeakMap<object, Map<string, WeakRef<Book>>>();
const reporters = new WeakMap<Book, (action: AdlObservation) => void>();

export function registerPortfolioAdl(book: Book, scope: Scope) {
  const peers = books.get(scope.root) ?? new Map<string, WeakRef<Book>>();
  peers.set(scope.id, new WeakRef(book));
  books.set(scope.root, peers);
  scopes.set(book, scope);
}

export function reportPortfolioAdl(book: Book, report: (action: AdlObservation) => void) {
  reporters.set(book, report);
}

export const sameAdlOrder = (a: AdlOrder, b: AdlOrder) => a.id === b.id && a.symbol === b.symbol &&
  a.side === b.side && a.created === b.created && a.at === b.at && new D(a.filled).eq(b.filled);

const entryFor = (journal: PortfolioAdlJournal | undefined, uid: string, o: AdlOrder) =>
  journal?.events.find(e => e.uid === uid && e.order.symbol === o.symbol && e.order.id === o.id);
const assigned = (o: AdlOrder, part: Share): Assigned => ({ ...o, sourceFilled: o.filled, filled: part.qty });

function outstanding(peer: Readonly<Ledger>, symbol: string) {
  const adl = peer.adl;
  if (!adl?.arm || !adl.event || !['checking', 'pending'].includes(adl.incident?.status ?? '')) return [];
  const applied = new Set(adl.appliedEventIds ?? []);
  const rows: Assigned[] = [...(adl.mergedEvents ?? [adl.event]), ...(adl.queuedEvents ?? [])];
  return rows.filter(o => o.sourceFilled && o.symbol === symbol && !applied.has(o.id));
}

// Only ADL position verification may project another group's outstanding share.
// Normal risk and execution reads must still see an unverified account shortfall.
export function adlPeerOwned(peer: Readonly<Ledger>, symbol: string): string {
  let held = new D(ownedQtyFor(peer, symbol));
  for (const o of outstanding(peer, symbol)) {
    if (held.abs().lt(o.filled) || (held.gt(0) ? 'SELL' : 'BUY') !== o.side) throw new Error('共享 ADL 份额与归属不符');
    held = held.plus(o.side === 'BUY' ? o.filled : new D(o.filled).neg());
  }
  return held.toFixed();
}

/** Every unbooked share used in the account projection must be covered by this
 * history read and the exchange position timestamp, even if our share was zero. */
export function outstandingAdlTime(book: Book, symbol: string, history?: AdlOrder[]) {
  const scope = scopes.get(book), uid = book.state.binding?.uid;
  if (!scope || !uid) return 0;
  const { groups, journal } = scope.read();
  let at = 0;
  for (const [id, s] of Object.entries(groups)) {
    for (const row of outstanding(s, symbol)) {
      const entry = entryFor(journal, uid, row);
      const part = entry?.shares.find(p => p.id === id && p.binding === s.bindingVersion && p.job === s.job?.id);
      if (!entry || entry.conflict || !part || !sameAdlOrder(row, assigned(entry.order, part)) ||
          !new D(entry.order.filled).eq(row.sourceFilled!) ||
          (history && !history.some(o => sameAdlOrder(entry.order, o)))) throw new Error('共享 ADL 分摊原单缺失');
      at = Math.max(at, row.at);
    }
  }
  return at;
}

/** Project only an identical exchange row. A raw fill equal to one group's share is NOT the original order. */
export function portfolioAdlHistory(book: Book, orders: AdlOrder[]): AdlOrder[] {
  const scope = scopes.get(book), uid = book.state.binding?.uid;
  if (!scope || !uid) return orders;
  const { journal } = scope.read();
  return orders.flatMap(o => {
    const entry = entryFor(journal, uid, o);
    if (!entry) return [o];
    if (entry.conflict || !sameAdlOrder(entry.order, o)) throw new Error('共享 ADL 原始成交发生冲突');
    const share = entry.shares.find(p => p.id === scope.id && p.binding === book.state.bindingVersion && p.job === book.state.job?.id);
    return share ? [assigned(o, share)] : [];
  });
}

export function checkAdlStep(orders: Assigned[], step?: string) {
  return orders.every(o => !o.sourceFilled || (step && new D(step).gt(0) &&
    new D(o.sourceFilled).mod(step).isZero() && new D(o.filled).mod(step).isZero()));
}
export const hasAdlShares = (orders: Assigned[]) => orders.some(o => o.sourceFilled !== undefined);

function freeze(s: Ledger, event: AdlOrder, at: number): AdlObservation {
  const message = '共享合约 ADL 的原单、归属或分摊授权未核清，已停止自动处理，请人工核对';
  return {
    id: event.id, message,
    change() {
      if (s.rebalance) s.rebalance.config.enabled = false;
      if (s.job) {
        delete s.job.autoResume;
        if (s.job.status === 'running') {
          Object.assign(s.job, { status: 'paused', nextAt: null, message, updatedAt: at });
        }
      }
      const adl = s.adl ??= { seen: [] };
      disarmAdl(s, message, 'conflict');
      if (adl.incident?.status !== 'pending' && adl.incident?.status !== 'review') {
        adl.incident = { status: 'review', stopReason: 'conflict', message, at: event.at, discoveredAt: at,
          symbol: event.symbol, qty: event.filled };
      }
      s.notice = message;
    },
  };
}

/**
 * Assign once under the root ledger's transaction, before waking any engine.
 * FIFO consumes complete signed positions, then one exact remainder. There is
 * no proportional division or rounding. The live hit-leg step is verified
 * again with the original order before applying a share or sending a hedge.
 */
export function observePortfolioAdl(book: Book, list: AdlOrder[], now: number,
  stage: (s: Ledger, rows: AdlOrder[]) => AdlObservation | undefined): boolean {
  const scope = scopes.get(book), uid = book.state.binding?.uid;
  if (!scope || !uid || !list.length) return false;
  const { groups, journal } = scope.read();
  const holding = (s: Ledger, o: AdlOrder) => s.binding?.uid === uid && (!new D(ownedQtyFor(s, o.symbol)).isZero() ||
    !!(s.job && (s.inBatch || s.job.pending || s.job.ioc) && s.activePair &&
      [s.activePair.legA.symbol, s.activePair.legB.symbol].includes(o.symbol)));
  const shared = (o: AdlOrder) => Object.values(groups).filter(s => holding(s, o)).length > 1;
  if (!list.some(o => entryFor(journal, uid, o) || shared(o))) return false;
  const fresh = list.filter(o => {
    const prev = entryFor(journal, uid, o);
    return prev ? !prev.conflict && !sameAdlOrder(prev.order, o)
      : !book.state.adl?.seen.some(old => sameAdlOrder(old, o)) || shared(o);
  });
  if (!fresh.length) return true;
  fresh.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const effects = new Map<string, AdlObservation>();
  scope.update((drafts, log) => {
    const deliveries = new Map<string, AdlOrder[]>(), unavailable = new Map<string, Decimal>();
    const conflicts = new Map<string, AdlOrder>();
    const deliver = (id: string, o: AdlOrder) => {
      const rows = deliveries.get(id) ?? [];
      rows.push(o);
      deliveries.set(id, rows);
    };
    for (const o of fresh) {
      const prior = entryFor(log, uid, o);
      const owners = Object.entries(drafts).filter(([, s]) => holding(s, o))
        .sort(([a, x], [b, y]) => (x.job?.createdAt ?? 0) - (y.job?.createdAt ?? 0) || a.localeCompare(b));
      if (!prior && owners.length < 2) { deliver(scope.id, o); continue; }
      if (prior && sameAdlOrder(prior.order, o)) continue;
      const e: Entry = prior ?? { uid, order: { ...o }, shares: [] };
      if (!prior) log.events.push(e);
      const known = owners.filter(([, s]) => s.adl?.seen.some(old => old.id === o.id && old.symbol === o.symbol));
      if (!prior && known.length === 1 && known[0]![1].job && known[0]![1].adl!.seen.some(old => sameAdlOrder(old, o))) {
        // Upgrade / later owner joining a previously single-owner position.
        const [id, s] = known[0]!;
        e.shares.push({ id, binding: s.bindingVersion, job: s.job!.id, before: ownedQtyFor(s, o.symbol), qty: o.filled });
        continue;
      }
      let left = new D(o.filled);
      let bad = !!prior || known.length > 0 || !left.isFinite() || !left.gt(0);
      let identity: string | undefined;
      for (const [id, s] of owners) {
        const job = s.job, p = s.activePair, arm = s.adl?.arm;
        const leg = p && [p.legA, p.legB].find(x => x.symbol === o.symbol);
        const held = new D(adlPeerOwned(s, o.symbol));
        const pos = arm?.positions[o.symbol];
        if (!job || !p || !leg || s.bindingVersion !== book.state.bindingVersion ||
            s.binding?.fingerprint !== book.state.binding?.fingerprint || pairKey(resolvePair(job.plan)) !== pairKey(p) ||
            (leg.side === 'LONG' ? 'SELL' : 'BUY') !== o.side || (leg.side === 'LONG' ? held.lt(0) : held.gt(0)) ||
            job.createdAt > o.created || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck || job.genericRepair?.first ||
            s.pendingConflict || s.pendingIdentityConflict || s.leverage || s.dividendPosition || job.plan.dividendMandate ||
            ((s.inBatch || s.rebalance?.pending) && !s.rebalance?.pending?.adlOrderId)) {
          bad = true;
          continue;
        }
        const key = id + ':' + o.symbol;
        const available = held.abs().minus(unavailable.get(key) ?? 0);
        if (available.lt(0)) bad = true;
        const take = D.min(available, left);
        if (!take.gt(0)) continue;
        if (!arm || !pos?.identity || pos.closed || (identity && identity !== pos.identity) ||
            arm.job !== job.id || arm.pair !== pairKey(p) || arm.since >= o.created) bad = true;
        identity ??= pos?.identity;
        if (!prior) e.shares.push({ id, binding: s.bindingVersion, job: job.id, before: available.toFixed(), qty: take.toFixed() });
        unavailable.set(key, take.plus(unavailable.get(key) ?? 0));
        left = left.minus(take);
      }
      if (bad || !left.isZero()) {
        e.conflict = { ...o };
        for (const [id] of owners) conflicts.set(id, o);
        for (const share of e.shares) if (drafts[share.id]?.job?.id === share.job) conflicts.set(share.id, o);
        continue;
      }
      for (const share of e.shares) deliver(share.id, assigned(o, share));
    }
    for (const [id, orders] of deliveries) {
      const draft = drafts[id]!;
      const effect = stage(draft, orders);
      if (effect) {
        effect.change(draft);
        effects.set(id, effect);
      }
    }
    for (const [id, o] of conflicts) {
      const draft = drafts[id]!;
      const action = freeze(draft, o, now);
      action.change(draft);
      effects.set(id, action);
    }
  });
  for (const [id, effect] of effects) {
    const peer = books.get(scope.root)?.get(id)?.deref();
    if (peer) reporters.get(peer)?.(effect);
  }
  return true;
}
