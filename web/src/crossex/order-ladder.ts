import type { Book } from '../../../src/crossex/market.ts';
import {
  closeOrderSide, intentSymbol, isLegacyExecution, openOrderSide, ownedQtyFor, pairKey, resolveMakerLeg,
  resolvePair, resolveRoleSpecs, samePair, signedFactor, usesAnyMarketHedge,
} from '../../../src/crossex/pair.ts';
import { computeLegATargetQty, computeLegBTargetQty, D } from '../../../src/crossex/pair-pricing.ts';
import {
  isMakerMode, isMarketOrder, MAKER_MODES, type Intent, type MakerLeg, type Plan, type State,
} from '../../../src/crossex/types.ts';
import { currentTaskAccount, sameMaker } from './crossex-display.ts';
import type { MakerBooks } from './maker-advice.ts';
import type { CrossExVM } from './use-crossex.ts';

type Input = Pick<CrossExVM, 'activePair' | 'preview' | 'estimate' | 'busyJob' | 'now' | 'unavailable' |
  'switching' | 'marketOnly' | 'stopBusy' | 'accountUpdating'>;
type Side = Intent['side'];
type Marker = { leg: MakerLeg; side: Side; qty: string; price: string; live: boolean; rpi: boolean };
export type Sweep = {
  side: Side; qty: string; first: string; last: string; takes: string[]; missing: string;
};
export type BookOverlay = { maker?: Marker; sweep?: Sweep; note?: string };

// 盘口订阅已按合约过滤空侧、过期和回退。未排序或交叉时不能推断价差与吃单顺序。
export function orderedBook(book: Book | null) {
  if (!book?.asks.length || !book.bids.length || new D(book.asks[0][0]).lte(book.bids[0][0])) return null;
  for (const side of ['asks', 'bids'] as const) {
    const rows = book[side];
    for (let i = 1; i < rows.length; i++) {
      const [a, b] = [rows[i - 1][0], rows[i][0]];
      const cmp = Number(a) - Number(b) || new D(a).cmp(b);
      if (side === 'asks' ? cmp >= 0 : cmp <= 0) return null;
    }
  }
  return book;
}

// 按完整普通盘计算，显示档数不参与估算。末档只标实际需要的量。
export function marketSweep(book: Book, side: Side, qty: string): Sweep {
  const rows = side === 'BUY' ? book.asks : book.bids;
  const takes: string[] = [];
  let left = new D(qty);
  for (const [, available] of rows) {
    if (!left.gt(0)) break;
    const take = D.min(available, left);
    takes.push(take.toFixed());
    left = left.minus(take);
  }
  return { side, qty, first: rows[0][0], last: rows[takes.length - 1][0], takes, missing: left.toFixed() };
}

// openOrders 是账户快照，单凭合约或同价不能证明归属。原号、活动单和本组任务要同时吻合。
// 部分成交按活动单的累计数只扣一次。账本已知下限更大时不推算余量。
function resting(state: State, plan: Plan, now: number) {
  const job = state.job, pending = job?.pending, account = currentTaskAccount(state, now);
  if (!state.configured || !job?.id || !pending?.text || !account?.uid || !state.pendingId || !isMakerMode(plan.mode) ||
      state.pendingConflict !== false || state.iocConflict || state.autoRecovering || job.stopRequested ||
      job.status !== 'running' || job.ioc || job.pendingHedge || job.hedgeCheck || job.autoResume?.checkingConflict ||
      job.genericRepair?.pendingReduction || state.rebalance?.pending || state.historyError || state.pendingLeverage ||
      state.iocId || state.iocPositive || (state.conflictUid && state.conflictUid !== account.uid) ||
      !Number.isSafeInteger(job.validUntil) || now >= job.validUntil ||
      isMarketOrder(pending) || pending.tif !== MAKER_MODES[plan.mode].tif) return null;
  const pair = resolvePair(plan);
  if (!state.activePair || !samePair(state.activePair, pair) || (state.ownedPair && !samePair(state.ownedPair, pair))) return null;
  if (state.portfolio) {
    const row = state.portfolio.pairs.find(r => r.key === pairKey(pair)), peer = row?.job;
    if (!row?.pending || !samePair(row.pair, pair) || row.revision !== state.revision || row.pendingLeverage ||
        !new D(row.ownedA).eq(ownedQtyFor(state, pair.legA.symbol)) || !new D(row.ownedB).eq(ownedQtyFor(state, pair.legB.symbol)) ||
        !peer?.pending || peer.id !== job.id || peer.status !== job.status || peer.updatedAt !== job.updatedAt ||
        peer.validUntil !== job.validUntil || peer.makerFilled !== job.makerFilled || peer.done !== job.done ||
        peer.genericRepair?.batch !== job.genericRepair?.batch || peer.genericRepair?.maxA !== job.genericRepair?.maxA ||
        peer.genericRepair?.first || peer.genericRepair?.target || peer.genericRepair?.pendingReduction ||
        peer.genericRepair?.hedged !== job.genericRepair?.hedged || peer.genericRepair?.reduced !== job.genericRepair?.reduced ||
        peer.stopRequested || peer.ioc || peer.pendingHedge || peer.hedgeCheck || !sameMaker(pending, peer.pending) ||
        !samePair(resolvePair(peer.plan), pair) || resolveMakerLeg(peer.plan) !== resolveMakerLeg(plan) ||
        peer.plan.action !== plan.action || peer.plan.mode !== plan.mode ||
        usesAnyMarketHedge(peer.plan) !== usesAnyMarketHedge(plan)) return null;
  }
  const { makerSpec } = resolveRoleSpecs(pair, resolveMakerLeg(plan));
  const side = plan.action === 'open' ? openOrderSide : closeOrderSide;
  if (pending.venue !== makerSpec.venue || intentSymbol(pending) !== makerSpec.symbol ||
      pending.side !== side(makerSpec.side) || pending.reduceOnly !== (plan.action === 'close')) return null;
  const related = (row: Pick<Intent, 'text' | 'symbol' | 'venue'> & { id: string }) =>
    row.text === pending.text || (row.venue === pending.venue && row.id === state.pendingId && intentSymbol(row) === makerSpec.symbol);
  const matches = account.openOrders.filter(related);
  const order = matches[0];
  if (matches.length !== 1 || order.id !== state.pendingId || !sameMaker(pending, order) ||
      order.terminal !== false || order.rejection || order.rejectionCode ||
      !['OPEN', 'NEW', 'PARTIALLY_FILLED'].includes(order.status)) return null;
  const filled = new D(order.filled);
  if (!filled.gte(0) || !filled.lt(order.qty) || !filled.gte(state.pendingFill) || !filled.gte(job.makerFilled ?? '0') ||
      (filled.isZero() && (state.pendingPositive || order.average != null || order.status === 'PARTIALLY_FILLED')) ||
      [...state.orders, ...job.lastOrders].some(o => related(o) && (o.terminal || o.id !== order.id ||
        !sameMaker(pending, o) || new D(o.filled).gt(filled)))) return null;
  let observed = new D(0);
  for (const trade of state.trades) {
    const same = trade.venue === pending.venue && intentSymbol(trade) === makerSpec.symbol;
    if (trade.text !== pending.text && !(same && trade.orderId === order.id)) continue;
    if (!same || trade.side !== pending.side || (trade.text && trade.text !== pending.text) ||
        (trade.orderId && trade.orderId !== order.id) || !new D(trade.qty).gt(0)) return null;
    observed = observed.plus(trade.qty);
    if (observed.gt(filled)) return null;
  }
  return { price: order.price, qty: new D(order.qty).minus(filled).toFixed() };
}

// 假设原单余量全成。挂单栏显示尚未成交量，对冲栏还需计入已成交但尚未对冲的部分。
function liveHedgeQty(state: State, step: string) {
  const job = state.job!, { plan, pending, genericRepair: repair } = job;
  if (!pending) return;
  const total = new D(pending.qty);
  if (isLegacyExecution(plan)) {
    // 与 KORU 的 makerGap 一致。只扣账本已配平量，不能再扣活动单回报里尚未入账的成交。
    const recorded = new D(job.makerFilled ?? '0');
    const gap = new D(state.owned.GATE).plus(state.owned[plan.short]).times(plan.action === 'open' ? 1 : -1);
    if (gap.lt(0) || gap.gt(recorded)) return;
    return total.minus(recorded).plus(gap).div(step).floor().times(step).toFixed();
  }
  // 通用首腿等终态后才对冲，按累计成交量换算一次。若已进入修复阶段，不能重算整单。
  const pair = resolvePair(plan), leg = resolveMakerLeg(plan);
  if (pair.ratioMode !== 'qty' || (repair && (repair.first || repair.target || repair.hedged !== '0' || repair.reduced !== '0'))) return;
  const one = new D(1), convert = leg === 'A' ? computeLegBTargetQty : computeLegATargetQty;
  let target = convert(pair, total, one, one, one, one, step);
  if (plan.action === 'close') {
    const { makerSpec, hedgeSpec } = resolveRoleSpecs(pair, leg);
    const first = new D(ownedQtyFor(state, makerSpec.symbol)).times(signedFactor(makerSpec.side));
    const second = new D(ownedQtyFor(state, hedgeSpec.symbol)).times(signedFactor(hedgeSpec.side));
    if (total.gt(first) || !second.gt(0)) return;
    target = total.eq(first) ? second : D.min(target, second);
  }
  if (leg === 'B') {
    const remaining = new D(plan.qty).minus(job.done);
    const limit = plan.action === 'open' ? D.min(remaining, repair?.maxA ?? plan.slice) : remaining;
    target = D.min(target, limit.div(step).floor().times(step));
  }
  return target.toFixed();
}

function overlay(state: State, vm: Input, books: MakerBooks): BookOverlay {
  const { a, b, time } = books;
  const now = Math.max(vm.now, time);
  const pair = vm.activePair;
  const live = vm.busyJob;
  const source = vm.preview ?? vm.estimate;
  const plan = live ? state.job?.plan : source?.plan;
  if (!plan || !isMakerMode(plan.mode) || !samePair(resolvePair(plan), pair)) return {};
  const leg = resolveMakerLeg(plan), onA = leg === 'A';
  const { makerSpec, hedgeSpec } = resolveRoleSpecs(pair, leg);
  const side = plan.action === 'open' ? openOrderSide : closeOrderSide;
  const pending = live && state.job?.pending;
  const wait = pending ? { note: '挂单待核' } : {};
  if (vm.unavailable || vm.stopBusy || vm.accountUpdating || vm.marketOnly || vm.switching ||
      (state.configured && !currentTaskAccount(state, now))) return wait;
  if (!live && (state.job?.pending || state.job?.ioc || state.job?.pendingHedge || state.pendingConflict ||
      state.pendingId || state.pendingLeverage || state.autoRecovering || state.rebalance?.pending)) return {};
  const pricing = source?.pricing;
  let order;
  if (live) {
    if (!pending) return {};
    order = resting(state, plan, now);
    if (!order) return wait;
  } else {
    if (!pricing || vm.estimate?.error || !(pricing.expiresAt > now) ||
        (vm.preview && !(vm.preview.expiresAt > now)) || pricing.errors.length) return {};
    const price = onA ? pricing.gateLimit : pricing.shortLimit;
    const qty = onA ? pricing.next : pricing.nextB;
    if (!price || !qty || !new D(qty).gt(0) || !new D(price).gt(0)) return {};
    order = { price, qty };
  }
  const synced = a && b && Math.abs(a.at - b.at) <= 2000 &&
    [a, b].every(book => book.at > 0 && book.at <= time + 1000 && time - book.at < 6000);
  const { gate, short } = state.market;
  const valid = synced && [gate, short].every(q => !q.halted && q.rule?.step && new D(q.rule.step).gt(0) &&
    q.rule.tick && new D(q.rule.tick).gt(0) && q.ruleAt > 0 && q.ruleAt <= time + 1000 && time - q.ruleAt < 30_000);
  if (!valid && !live) return { note: synced ? '规则待刷新' : '盘口待同步' };
  const maker: Marker = { ...order, live, leg, side: side(makerSpec.side), rpi: plan.mode === 'rpi' };
  if (!usesAnyMarketHedge(plan)) return { maker, note: '限价 IOC 对冲' };
  if (!valid) return { maker, note: synced ? '规则待刷新' : '盘口待同步' };
  const rule = (onA ? short : gate).rule!;
  const qty = live ? liveHedgeQty(state, rule.step)
    : isLegacyExecution(plan) ? order.qty : onA ? pricing?.nextB : pricing?.next;
  // 尾批平仓可能直接取本组持仓。当前步长或市价上下限不允许时，不能把尾量画成可扫的档位。
  const target = new D(qty ?? '0');
  if (!qty || !target.gt(0) || !target.mod(rule.step).isZero() || !rule.min || !target.gte(rule.min) ||
      !rule.maxMarket || !target.lte(rule.maxMarket)) return { maker, note: '对冲量待核' };
  return { maker, sweep: marketSweep(onA ? b : a, side(hedgeSpec.side), qty) };
}

export function bookOverlay(state: State, vm: Input, books: MakerBooks | null): BookOverlay {
  if (!books) return {};
  try { return overlay(state, vm, books); }
  catch { return { note: '数据待核' }; }
}
