import Decimal from '../vendor/decimal.mjs';
import { disputedClose } from './batch-rules.ts';
import { sameFillAverage } from './evidence-facts.ts';
import {
  accountOrderVerified, AccountDataError, classify, cleanMakerFields, completeAccountLists, makerBase, portfolioReadOptions,
  positionVetoes, projectAccountEvidence, projectedTerminalError, pushedOrder, ReadFailure, readVeto, TerminalOpenOrdersError,
  type PositionVeto,
} from './client.ts';
import type { Ledger } from './ledger.ts';
import { accountPosFor, intentSymbol, legacyKoruSymbol, ownedQtyFor, ownedSymbolMap, pairKey, parseSymbolInfo, resolvePair } from './pair.ts';
import { adlPeerOwned } from './portfolio-adl.ts';
import { groupDetail } from './portfolio-cost.ts';
import type { PrivatePush } from './private-stream.ts';
import { isMakerTif, isMarketOrder, LEGACY_VENUES, type Account, type CrossExClient, type Intent, type Order, type PairConfig, type PositionDetail, type State } from './types.ts';

export interface PortfolioAccountContext {
  self: () => Readonly<Ledger>;
  selected?: () => PairConfig | undefined;
  peers: () => readonly Readonly<Ledger>[];
  availableDebit: () => string;
  observe: (account: Account) => void;
  readFailed?: () => void;
  /** 在发起读账时捕获当时待核的意图，迟到的结果不得归到后来的任务。 */
  watchBalance?: () => ((account: Account | PositionVeto) => void) | undefined;
}

const D = Decimal.clone({ precision: 144 });
type Positions = Pick<Account, 'positions' | 'positionsBySymbol' | 'peerPositionsBySymbol'>;
type Pending = {
  source: Source;
  intent: Intent; id: string | null; credited: string; floor: string;
  conflict: boolean; sentAt: number | null;
};
type Source = Readonly<Ledger>;
type Row = Record<string, unknown>;
const mismatch = 'CrossEx 共享仓位与组合归属不符，请先核实实仓和原单';
const inconsistent = 'CrossEx 组合委托身份或成交证据冲突，请按原号核实';

// 仅本次完整读取后的分仓异常可附带展示依据。异常原文、交易拒绝及局部读取的语义不变。
type ConflictView = NonNullable<State['portfolioConflict']>;
const orderConflicts = new WeakMap<AccountDataError, {
  reason: ConflictView['reason'];
  peer?: Source;
  read?: { raw: Account; current: () => boolean };
}>();

function orderConflict(reason: ConflictView['reason'], peer?: Source): never {
  const error = new AccountDataError(inconsistent);
  orderConflicts.set(error, { reason, peer });
  throw error;
}

export function portfolioConflictView(error: unknown, pair: PairConfig, uid: string, now: number): ConflictView | undefined {
  const issue = error instanceof AccountDataError && orderConflicts.get(error);
  if (!issue || !issue.read?.current()) return;
  const { raw } = issue.read;
  if (raw.uid !== uid || raw.peerPositionsBySymbol || !completeAccountLists(raw) ||
      !Number.isSafeInteger(raw.at) || raw.at > now || now - raw.at >= 6000) return;
  const peer = issue.peer?.activePair ?? (issue.peer?.job && resolvePair(issue.peer.job.plan));
  return { reason: issue.reason, ...(peer && { peerKey: pairKey(peer) }), pairKey: pairKey(pair),
    at: raw.at, equity: raw.equity, qtyA: accountPosFor(raw, pair.legA.symbol), qtyB: accountPosFor(raw, pair.legB.symbol) };
}

function requireFact(value: unknown, message: string): asserts value {
  if (!value) throw new AccountDataError(message);
}

function quantity(value: unknown) {
  requireFact(typeof value === 'string' && /^-?\d{1,30}(?:\.\d{1,36})?$/.test(value), mismatch);
  return new D(value);
}

function pending(s: Source): Pending[] {
  const items: Pending[] = [];
  const { job, iocEvidence: ioc } = s;
  if (job?.pending) items.push({
    source: s, intent: job.pending, id: s.pendingId, sentAt: s.pendingAt,
    credited: isMakerTif(job.pending.tif) ? job.makerFilled ?? '0' : '0',
    floor: s.pendingFill, conflict: !!(s.pendingConflict || s.pendingIdentityConflict || s.pendingOrderRegressed),
  });
  if (job?.ioc) items.push({
    source: s, intent: job.ioc, id: ioc?.pendingId ?? null, sentAt: s.pendingAt,
    credited: '0', floor: ioc?.pendingFill ?? '0',
    conflict: !ioc || !!(ioc.pendingConflict || ioc.pendingIdentityConflict || ioc.pendingOrderRegressed),
  });
  const reb = s.rebalance?.pending;
  if (reb) items.push({
    source: s, intent: reb.intent, id: reb.orderId, sentAt: reb.sentAt,
    credited: '0', floor: reb.filled, conflict: reb.conflict || !!reb.orderRegressed,
  });
  return items;
}

function signFor(s: Source, key: string) {
  const pair = s.activePair ?? (s.job ? resolvePair(s.job.plan) : undefined);
  const leg = pair && [pair.legA, pair.legB].find(l => l.symbol === key);
  return leg && (leg.side === 'LONG' ? 1 : -1);
}

function independentClose(item: Pending, self: Source, peers: readonly Source[], selected?: PairConfig) {
  const close = disputedClose(item.source);
  if (!close || close.intent !== item.intent) return false;
  const keys = new Set([close.pair.legA.symbol, close.pair.legB.symbol]);
  if (selected && (keys.has(selected.legA.symbol) || keys.has(selected.legB.symbol))) return false;
  for (const other of [self, ...peers]) {
    const duplicate = (id: string | null, text: string) => id === close.id || text === close.intent.text;
    if (other.job?.lastOrders.some(o => duplicate(o.id, o.text))) orderConflict('ambiguous');
    if (other === item.source) continue;
    const pair = other.activePair ?? (other.job && resolvePair(other.job.plan)) ?? (other === self && selected);
    if (!pair || keys.has(pair.legA.symbol) || keys.has(pair.legB.symbol) ||
        [...keys].some(k => !quantity(ownedQtyFor(other, k)).isZero())) return false;
    for (const p of pending(other)) {
      if (duplicate(p.id, p.intent.text)) orderConflict('ambiguous');
      if (keys.has(intentSymbol(p.intent))) return false;
    }
  }
  return true;
}

function ownership(context: PortfolioAccountContext, uid: string, adl = false) {
  const self = context.self(), peers = context.peers();
  const held = new Map<string, Decimal>();
  const moving = new Map<string, Pending>();
  const ownOrders = pending(self);
  const active: Pending[] = [];
  const settled: Order[] = [];
  for (const peer of peers) {
    requireFact(peer !== self && peer.binding?.uid === uid && self.binding?.uid === uid &&
      peer.binding.fingerprint === self.binding.fingerprint && peer.bindingVersion === self.bindingVersion,
    'CrossEx 组合账户身份或连接代次不一致');
    for (const [key, value] of Object.entries(ownedSymbolMap(peer.owned, peer.ownedBySymbol))) {
      const amount = quantity(adl ? adlPeerOwned(peer, key) : value);
      if (amount.isZero()) continue;
      const other = held.get(key) ?? new D(0);
      const sign = signFor(peer, key);
      requireFact(sign && other.times(amount).gte(0) && amount.times(sign).gt(0), mismatch);
      held.set(key, other.plus(amount));
    }
    for (const item of pending(peer)) {
      const { intent, conflict } = item;
      const key = intentSymbol(intent);
      const side = (intent.side === 'BUY' ? 1 : -1) * (intent.reduceOnly ? -1 : 1);
      const owned = quantity(ownedQtyFor(peer, key));
      if (moving.has(key)) orderConflict('ambiguous');
      if (conflict && !independentClose(item, self, peers, context.selected?.())) orderConflict('evidence', peer);
      if (!(peer.inBatch && intent.text &&
        parseSymbolInfo(key)?.venue === intent.venue && signFor(peer, key) === side &&
        quantity(intent.qty).gt(0) && quantity(item.credited).gte(0) && quantity(item.credited).lte(intent.qty) &&
        (!intent.reduceOnly || quantity(intent.qty).minus(item.credited).lte(owned.abs())) &&
        quantity(item.floor).gte(0) && quantity(item.floor).lte(intent.qty))) orderConflict('pending', peer);
      active.push(item);
      moving.set(key, item);
    }
    if (peer.job) settled.push(...peer.job.lastOrders);
  }
  return { self, held, moving, ownOrders, active, settled };
}
type Ownership = ReturnType<typeof ownership>;

function sameOrder(order: Order, item: Pending) {
  const { intent, id, credited, floor, sentAt } = item;
  const samePrice = isMarketOrder(intent) ? order.price === '' && intent.price === '' :
    quantity(order.price).gt(0) && quantity(order.price).eq(intent.price);
  if (!accountOrderVerified(order) || !samePrice || order.terminal || !order.id || order.id !== id ||
      !order.text || order.text !== intent.text || intentSymbol(order) !== intentSymbol(intent) ||
      order.venue !== intent.venue || order.side !== intent.side || order.reduceOnly !== intent.reduceOnly ||
      (order.orderType ?? 'LIMIT') !== (intent.orderType ?? 'LIMIT') || (order.tif ?? 'FOK') !== (intent.tif ?? 'FOK') ||
      !quantity(order.qty).eq(intent.qty) || !Number.isSafeInteger(order.at) || order.at <= 0 ||
      (sentAt && order.at < sentAt - 1000) || order.rejection || order.rejectionCode) return false;
  const filled = quantity(order.filled);
  if (filled.lt(credited) || filled.lt(floor) || filled.gte(intent.qty)) return false;
  if (filled.isZero()) return (order.status === 'NEW' || order.status === 'OPEN') && order.average === null;
  return order.status === 'PARTIALLY_FILLED' && quantity(order.average).gt(0) && (isMarketOrder(intent) ||
    (order.side === 'BUY' ? new D(order.average!).lte(intent.price) : new D(order.average!).gte(intent.price)));
}

// Never drop a second record sharing either identifier, even on another symbol.
function retainOrders(orders: Order[], scope: Ownership) {
  if (!orders.length || !scope.active.length) return orders;
  const ids = new Set<string>(), texts = new Set<string>();
  const result = orders.filter(order => {
    const hits = scope.active.filter(p => order.id === p.id || order.text === p.intent.text);
    if (!hits.length) return true;
    if (hits.length !== 1 || ids.has(order.id) || texts.has(order.text) ||
        scope.ownOrders.some(p => order.id === p.id || order.text === p.intent.text) ||
        scope.self.job?.lastOrders.some(p => p.id === order.id || p.text === order.text)) orderConflict('ambiguous');
    if (hits[0].conflict) orderConflict('evidence', hits[0].source);
    if (!sameOrder(order, hits[0])) {
      // 已经拒绝分仓。定位原因须同时核对现场与原意图的两种编号，不能只看已遍历的挂单。
      const hit = hits[0];
      const overlaps = (id: string | null, text: string) =>
        (id && (id === order.id || id === hit.id)) || (text && (text === order.text || text === hit.intent.text));
      const related = (other: Order) => overlaps(other.id, other.text);
      if (orders.some(other => other !== order && related(other)) || scope.settled.some(related) ||
          scope.self.job?.lastOrders.some(related) ||
          [...scope.ownOrders, ...scope.active].some(p => p !== hit && overlaps(p.id, p.intent.text))) orderConflict('ambiguous');
      orderConflict('order', hit.source);
    }
    ids.add(order.id);
    texts.add(order.text);
    return false;
  });
  return result.length === orders.length ? orders : result;
}

function share(key: string, actual: Decimal, scope: Ownership, adl: boolean) {
  const { self, held, moving } = scope;
  const peer = held.get(key) ?? new D(0);
  const own = quantity(ownedQtyFor(self, key));
  const live = moving.get(key);
  if (live) {
    // A disjoint in-flight leg can move within the uncredited balance of its
    // exact persisted order. This is an exclusion only, never a fill credit.
    const { intent, id, credited } = live;
    const delta = quantity(intent.qty).minus(credited).times(intent.side === 'BUY' ? 1 : -1);
    const end = peer.plus(delta);
    requireFact(own.isZero() && !scope.ownOrders.some(p => intentSymbol(p.intent) === key) &&
      peer.times(end).gte(0) && (actual.eq(peer) || (id && actual.gte(D.min(peer, end)) && actual.lte(D.max(peer, end)))), mismatch);
    return actual;
  }
  requireFact(peer.times(own).gte(0) && actual.times(peer).gt(0) && actual.abs().gte(peer.abs()), mismatch);
  const remaining = actual.minus(peer);
  if (!remaining.eq(own) && !adl) {
    const local = scope.ownOrders.find(p => intentSymbol(p.intent) === key);
    // A pending maker can be ahead of the last credited fill. Its own order
    // handler still needs the real position to detect that situation.
    requireFact(local && !local.conflict, mismatch);
    const delta = quantity(local.intent.qty).minus(local.credited).times(local.intent.side === 'BUY' ? 1 : -1);
    const end = own.plus(delta);
    requireFact(remaining.gte(D.min(own, end)) && remaining.lte(D.max(own, end)), mismatch);
  }
  return peer;
}

function projectPositions(source: Positions, scope: Ownership, adl = false): Positions {
  if (!scope.held.size && !scope.moving.size) return source;
  const positions = { ...source.positions }, positionsBySymbol = { ...source.positionsBySymbol };
  const peerPositionsBySymbol: Record<string, string> = {};
  for (const key of new Set([...scope.held.keys(), ...scope.moving.keys()])) {
    const venue = LEGACY_VENUES.find(v => legacyKoruSymbol(v) === key);
    const actual = quantity(positionsBySymbol[key] ?? (venue ? positions[venue] : '0'));
    if (venue) requireFact(actual.eq(positions[venue]), mismatch);
    const other = share(key, actual, scope, adl);
    if (other.isZero()) continue;
    peerPositionsBySymbol[key] = other.toFixed();
    positionsBySymbol[key] = actual.minus(other).toFixed();
    if (venue) positions[venue] = positionsBySymbol[key];
  }
  return { positions, positionsBySymbol, peerPositionsBySymbol };
}

function projectDetails<K extends string>(self: Source, details: Partial<Record<K, PositionDetail>> | undefined,
  symbol: (key: K) => string, result: Account) {
  if (!details) return;
  const projected = { ...details };
  for (const key of Object.keys(details) as K[]) {
    const sym = symbol(key), detail = details[key];
    const peer = result.peerPositionsBySymbol?.[sym];
    if (!detail || (!peer && !self.sharedSymbols?.includes(sym))) continue;
    const qty = accountPosFor(result, sym);
    const total = quantity(qty).plus(peer ?? '0');
    requireFact(total.eq(detail.qty), mismatch);
    if (quantity(qty).isZero()) { delete projected[key]; continue; }
    // A common exchange position has one blended entry and one PnL. Neither
    // identifies each group's cost, paid fees or realized funding.
    const part: PositionDetail = { qty };
    if (detail.markPrice !== undefined) part.markPrice = detail.markPrice;
    if (detail.liqPrice !== undefined) part.liqPrice = detail.liqPrice;
    if (detail.notional !== undefined) part.notional = new D(detail.notional).times(qty).div(total).toFixed();
    projected[key] = { ...part, ...groupDetail(self, sym, part) };
  }
  return projected;
}

function reservation(amount: string) {
  const cost = new D(amount);
  requireFact(cost.isFinite() && cost.gte(0), 'CrossEx 组合保证金预留无法核实');
  return cost;
}

// The remote balance can predate a reservation released during this read.
function readContext(context: PortfolioAccountContext) {
  const start = reservation(context.availableDebit());
  const watch = context.watchBalance?.();
  return { ...context, availableDebit: () => D.max(start, reservation(context.availableDebit())).toFixed(),
    observe(account: Account) { context.observe(account); watch?.(account); },
    rejected(error: unknown) {
      context.readFailed?.();
      if (watch) for (const fact of positionVetoes(error) ?? []) watch(fact);
    } };
}

function debit(value: string, amount: string) {
  const cost = reservation(amount);
  return cost.isZero() ? value : new D(value).minus(cost).toFixed();
}

// 本组净额为零时，公开投影会去掉其他组的持仓编号。补差仍须能核实同一合约的原始仓位。
const fullAccounts = new WeakMap<Account, Account>();
export function projectPortfolioEvidence(source: Account, target: Account) {
  projectAccountEvidence(source, target);
  if (target.peerPositionsBySymbol) fullAccounts.set(target, fullAccounts.get(source) ?? source);
}

export function positionIdentityFor(account: Account, symbol: string) {
  const own = quantity(accountPosFor(account, symbol));
  const peer = quantity(account.peerPositionsBySymbol?.[symbol] ?? '0');
  const source = fullAccounts.get(account) ?? account;
  const total = own.plus(peer);
  if (!total.eq(accountPosFor(source, symbol)) || own.times(peer).lt(0)) return;
  if (total.isZero()) return null;
  if (!source.positionVersion || (!own.isZero() && !account.positionVersion)) return;
  return makerBase(source)?.positionsBySymbol[symbol];
}

export function projectAccount(raw: Account, context: PortfolioAccountContext, adl = false): Account {
  context.observe(raw);
  const scope = ownership(context, raw.uid, adl);
  if (scope.active.some(p => p.conflict)) requireFact(completeAccountLists(raw), mismatch);
  const available = debit(raw.available, context.availableDebit());
  const openOrders = retainOrders(raw.openOrders, scope);
  const positions = projectPositions(raw, scope, adl);
  if (makerBase(raw)?.auditMaker) {
    const allowed = new Set([legacyKoruSymbol('GATE'), legacyKoruSymbol('BINANCE')]);
    requireFact(Object.entries(positions.positionsBySymbol ?? {}).every(([s, qty]) => qty === '0' || allowed.has(s)),
      '发现非本任务合约或无法核实的外部仓位，positions.position_qty 非零或无效');
  }
  if (positions === raw && openOrders === raw.openOrders && available === raw.available && !scope.self.sharedSymbols?.length) return raw;
  const next = { ...raw, ...positions, openOrders, available };
  if (raw.positionDetails) next.positionDetails = projectDetails(scope.self, raw.positionDetails, legacyKoruSymbol, next);
  if (raw.positionDetailsBySymbol) next.positionDetailsBySymbol = projectDetails(scope.self, raw.positionDetailsBySymbol, key => key, next) as Record<string, PositionDetail>;
  projectPortfolioEvidence(raw, next);
  return next;
}

function isPeerReport(row: Row, trade: boolean, uid: string, scope: Ownership) {
  if (row.user_id !== uid || !cleanMakerFields(row) || (row.attribute != null && row.attribute !== 'COMMON') || !row.order_id) return false;
  const text = row.text || row.client_order_id;
  const matches = (id: string | null, intent: Intent) => row.order_id === id || text === intent.text;
  if (scope.ownOrders.some(p => matches(p.id, p.intent)) || scope.self.job?.lastOrders.some(o => matches(o.id, o))) return false;
  const active = scope.active.filter(p => matches(p.id, p.intent));
  const settled = scope.settled.filter(o => o.terminal && matches(o.id, o));
  if (active.length + settled.length !== 1 || active[0]?.conflict) return false;
  const final = settled[0];
  const { id, intent } = active[0] ?? { id: final.id, intent: final };
  if (!id || id !== row.order_id || intentSymbol(intent) !== row.symbol || row.side !== intent.side) return false;
  const watch = { uid, intent, orderId: id, record() {} };
  if (!trade) {
    const parsed = pushedOrder(row, watch);
    if (!accountOrderVerified(parsed)) return false;
    if (!final) {
      const { credited, floor, sentAt } = active[0];
      return (!sentAt || parsed.at >= sentAt - 1000) && quantity(parsed.filled).gte(D.max(credited, floor));
    }
    const progress = quantity(parsed.filled).cmp(final.filled);
    if (parsed.at > final.at || progress > 0 || (parsed.terminal && (parsed.status !== final.status || progress !== 0))) return false;
    // 他组回声只可在原号、合约和同一累计额都核实后采用不同精度。错额仍交原通道否决。
    if (parsed.executedAmount && final.executedAmount &&
        quantity(parsed.executedAmount).cmp(final.executedAmount) !== progress) return false;
    return progress < 0 || (parsed.average === null ? final.average === null :
      final.average !== null && (quantity(parsed.average).eq(final.average) || sameFillAverage(final, final, parsed)));
  }
  const { seen, conflict, other } = classify(watch, [{ row, trade }]);
  const fact = seen[0];
  return !conflict && !other && seen.length === 1 && !!fact.tradeId && !!fact.tradePrice && !!fact.at &&
    !!fact.filled && quantity(fact.filled).gt(0) && !fact.conflict &&
    (!active[0]?.sentAt || fact.at >= active[0].sentAt - 1000) &&
    (!final || (fact.at <= final.at && quantity(fact.filled).lte(final.filled)));
}

function scopedPush(context: PortfolioAccountContext, notify: PrivatePush): PrivatePush {
  return (channel, row, time) => {
    const uid = context.self().binding?.uid;
    if (!uid || !context.peers().length || channel === 'asset' || row.user_id !== uid || row.attribute === 'ADL') {
      return notify(channel, row, time);
    }
    let projected = row;
    try {
      const scope = ownership(context, uid);
      if (channel === 'position' && typeof row.symbol === 'string') {
        const key = row.symbol;
        if (scope.held.has(key) || scope.moving.has(key)) {
          const actual = quantity(row.position_qty);
          const own = actual.minus(share(key, actual, scope, false));
          const venue = parseSymbolInfo(key)?.venue;
          const sameContract = venue && (!row.exchange_type || row.exchange_type === venue) &&
            (!row.business_type || row.business_type === 'FUTURE') && row.position_side === 'NONE' &&
            (!row.position_mode || row.position_mode === 'SINGLE') && row.margin_mode === 'CROSS' && cleanMakerFields(row);
          requireFact(sameContract, mismatch);
          if (!signFor(scope.self, key) && own.isZero()) return;
          projected = { ...row, position_qty: own.toFixed() };
          if (!actual.isZero() && row.position_value != null) {
            projected.position_value = quantity(row.position_value).times(own).div(actual).toFixed();
          }
        }
      } else if ((channel === 'order' || channel === 'usertrades') && isPeerReport(row, channel === 'usertrades', uid, scope)) return;
    } catch {
      // Keep unverified order evidence intact. A conflicting shared quantity
      // cannot be passed off as the local quantity even if the numbers match.
      if (channel === 'position') projected = { ...row, position_qty: '' };
    }
    notify(channel, projected, time);
  };
}

function projectError(error: unknown, context: PortfolioAccountContext, adl = false): never {
  if (error instanceof TerminalOpenOrdersError && error.riskSnapshot) {
    const next = projectAccount(error.riskSnapshot, context, adl);
    if (next !== error.riskSnapshot) throw projectedTerminalError(error, next);
  }
  if (error instanceof ReadFailure) {
    const veto = readVeto(error);
    if (veto?.available !== undefined) veto.available = debit(veto.available, context.availableDebit());
    if (veto && !veto.peerPositionsBySymbol && context.peers().length) {
      const scope = ownership(context, context.self().binding?.uid ?? '');
      veto.peerPositionsBySymbol = Object.fromEntries([...scope.held].map(([key, value]) => [key, value.toFixed()]));
    }
  }
  throw error;
}

export function portfolioClient(raw: CrossExClient, context: PortfolioAccountContext): CrossExClient {
  const client: CrossExClient = Object.create(raw);
  client.account = async (watch, expected, options) => {
    const current = readContext(context);
    const self = context.self(), peers = context.peers().slice();
    const opts = peers.length ? portfolioReadOptions(options, {
      orders: (orders, uid) => retainOrders(orders, ownership(context, uid)),
      positions: (observed, uid) => projectPositions(observed, ownership(context, uid)),
    }) : options;
    let account: Account;
    try { account = await raw.account(watch, expected, opts); }
    catch (error) {
      current.rejected(error);
      // TerminalOpenOrdersError 也带有可投影的账户快照。
      if (options?.refreshActive?.() === false) throw error;
      return projectError(error, current);
    }
    if (options?.refreshActive?.() === false) throw new AccountDataError('挂单保活已失效');
    try { return projectAccount(account, current); }
    catch (error) {
      const issue = error instanceof AccountDataError && orderConflicts.get(error);
      if (issue && peers.length) {
        // 读取账户、行情或历史时，其他组合也可能核清、换单或换绑。仅展示整次读取期间未变的同户现场。
        issue.read = { raw: account, current: () => {
          const latest = context.peers();
          return context.self() === self && self.binding?.uid === account.uid &&
            latest.length === peers.length && peers.every((p, i) =>
              p === latest[i] && p.bindingVersion === self.bindingVersion && p.binding?.uid === account.uid &&
              p.binding.fingerprint === self.binding?.fingerprint);
        } };
      }
      throw error;
    }
  };
  if (raw.adlAccount) client.adlAccount = async opts => {
    const current = readContext(context);
    const multi = !!context.peers().length;
    const snapshot = await raw.adlAccount!(multi ? { ...opts, allowStaleOpen: true } : opts)
      .catch(error => { current.rejected(error); return projectError(error, current, true); });
    const account = projectAccount(snapshot.account, current, true);
    if (multi && !opts?.allowStaleOpen && account.openOrders.length) throw new AccountDataError('CrossEx 仍有挂单，请先核对');
    return account === snapshot.account ? snapshot : { ...snapshot, account };
  };
  if (raw.openMaker) client.openMaker = (notify, lost) => raw.openMaker!(scopedPush(context, notify), lost);
  return client;
}
