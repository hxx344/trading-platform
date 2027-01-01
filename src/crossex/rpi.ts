import { randomBytes, randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import {
  CancelReplyError, cleanMakerReport, completeOpenOrderList, makerBase, OrderEvidence, OrderRejected, POST_ONLY_REJECTION, ReadFailure, readVeto, TerminalOpenOrdersError, verifiedAssets,
} from './client.ts';
import { capturePush, FULL_FILL_TIME_SKEW_MS, hasUnboundPendingCandidate, rememberEvidence, validateReport, watchEvidence } from './evidence.ts';
import { comparisonReport, sameCumulative, tradeAmountConflict } from './evidence-facts.ts';
import type { Runtime } from './execution.ts';
import { recordFirstLegResult } from './entry-rejects.ts';
import { D, matched, requireCurrent, requireOwned, requirePlan } from './guards.ts';
import { conflict, emptyEvidence, venues, type Ledger } from './ledger.ts';
import { checkAssetFeed, harmlessAssetOverlap, makerPositionSource, makerRiskView, makerState, MAX_MAKER_RECONNECTS, recheckMakerGroup, verifySettledReports, type PushFault } from './maker-state.ts';
import { MarketMoved } from './maker-market.ts';
import { activeOpenReadCheck, canRepeatIdleRead, executionReason, logCheck, openReadCheck, partialReadRisk, PUSH_CHECK_LIMIT } from './open-retry.ts';
import { InvalidOpenProtection, type Market, type Quote } from './market.ts';
import { applyKoruFill } from './koru-settlement.ts';
import { captureKoruFill, captureMakerGate, koruDispatchGuard, recordKoruBasis, recordKoruShortCheck, rememberKoruPositions, stopKoruPlan } from './koru-basis.ts';
import { intentSymbol, isLegacyVenue, splitOpenPlan } from './pair.ts';
import { canReconnect, privateFailureMessage } from './private-stream.ts';
import {
  checkHedge, checkMarketHedge, evaluateMaker, freshHedgeQuote, hedgeSize, koruWaitRisk, makerHedgeLimit, makerMarketExpired,
  belowHedgeMinimum, marketHedgeDebit, marketHedgeSize, priceMakerOrder, type MakerPace, type Pricing,
} from './pricing.ts';
import {
  iocBatch, isMakerMode, isMakerTif, isMarketOrder, makerBatch, MAKER_ACCOUNT_REFRESH_MS,
  MAKER_ACCOUNT_REUSE_MAX_AGE_MS, MAKER_BATCH_MAX_MS, MAKER_CHASE_COOLDOWN_MS, MAKER_CHASE_DEBOUNCE_MS,
  LIVE_REREAD_MAX, LIVE_REREAD_MS, HEDGE_RECHECK_MAX, MAKER_DUST_HOLD_MS, MAKER_DUST_MS, MAKER_MAX_ENTRY_BOUNCES, MAKER_MAX_ORDERS_PER_BATCH, MAKER_MAX_POST_ONLY_COOLDOWNS, MAKER_MODES,
  MAKER_PLACE_WINDOW_MAX, MAKER_PLACE_WINDOW_MS, MAKER_POST_ONLY_BOUNCE_WINDOW_MS, MAKER_POST_ONLY_COOLDOWN_MS,
  MAKER_REPOST_MIN_GAP_MS, MAKER_TTL_MS, MAKER_WAIT_MARKET_MS, makerQueueWaitMs, usesKoruOpenRecovery, usesMarketHedge, usesQueuePricing,
  type Account, type CrossExClient, type Intent, type Job, type Order,
} from './types.ts';

type Slot = 'pending' | 'ioc';
export function matchesMaker(job: Job, intent: Intent) {
  const { mode, action } = job.plan;
  return isMakerMode(mode) && intent.venue === 'GATE' && makerBatch(intent.text, intent.tif)?.mode === mode &&
    intent.reduceOnly === (action === 'close') && intent.side === (action === 'close' ? 'SELL' : 'BUY');
}
export function requireIntent(job: Job, slot: Slot, intent: Intent, sending = false) {
  if (slot === 'pending') {
    if (!matchesMaker(job, intent)) throw conflict('挂单与计划模式或方向不符');
    return;
  }
  // Once the maker is terminal its last report replaces the live intent.
  const gate = job.pending ?? job.lastOrders.find(o => o.venue === 'GATE');
  const market = isMarketOrder(intent);
  const expectedMarket = usesMarketHedge(job.plan);
  const typeOk = expectedMarket
    ? (sending ? market : market || intent.orderType === undefined)
    : !market;
  if (!gate || !matchesMaker(job, gate) || !typeOk || intent.tif !== 'IOC' || intent.venue !== job.plan.short ||
      intent.side === gate.side || intent.reduceOnly !== gate.reduceOnly ||
      iocBatch(intent.text) !== makerBatch(gate.text, gate.tif)!.id) {
    throw conflict(market ? '市价对冲与原挂单批次或方向不符' : 'IOC 与原挂单批次或方向不符');
  }
}

export const makerGap = (s: Ledger) => {
  const plan = s.job!.plan;
  return new D(s.owned.GATE).plus(s.owned[plan.short]).times(plan.action === 'open' ? 1 : -1);
};
const gap = makerGap;

const cancelFailureReasons = {
  'not-found': '撤单时交易所未找到原单',
  timeout: '撤单回执异常（交易所超时）',
  network: '撤单回执异常（交易所网络错误）',
  auth: '撤单回执异常（鉴权失败）',
  rejected: '撤单回执异常（交易所未确认撤单）',
} as const;

function clearIntent(s: Ledger, slot: Slot) {
  s.job![slot] = null;
  if (slot === 'pending') {
    Object.assign(s, emptyEvidence());
    s.pendingAt = null;
  } else {
    delete s.iocEvidence;
    const source = s.job!.autoResume?.koruBasis ?? s.job!.koruPlanBasis;
    if (source) delete source.firstIoc;
  }
}

// The intent and its independent evidence are durable before crossing the network boundary.
// Even an unknown POST is followed only by a lookup using the original ID.
async function send(rt: Runtime, slot: Slot, intent: Intent, guard: () => void, continuingBatch = false,
  unexplainedPosition?: () => boolean, basis?: Account, privateGate?: () => string | undefined) {
  const { book, reads, now } = rt;
  const checkPosition = koruDispatchGuard(rt, reason => stopKoruPlan(book, reason, now()));
  const check = () => checkPosition(basis && makerPositionSource(basis));
  const api = rt.client(() => { check(); guard(); });
  check();
  guard();
  book.update(s => {
    const job = s.job!;
    requireIntent(job, slot, intent, true);
    job.updatedAt = now();
    if (slot === 'pending') {
      if ((continuingBatch ? !s.inBatch : s.inBatch) || job.pending || job.ioc) throw conflict('上批尚未核清');
      s.inBatch = true;
      job.makerFilled = '0';
      s.pendingAt = job.updatedAt;
      Object.assign(s, emptyEvidence());
      job.message = 'Gate ' + (intent.tif === 'POC' ? '普通 Maker' : 'RPI') +
        (continuingBatch ? ' 批内自动追价挂单，按已成交股数对冲' : ' 挂单，按已成交股数对冲');
    } else {
      if (!s.inBatch || job.ioc || gap(s).lt(intent.qty)) throw conflict('对冲数量或原号已变化');
      s.iocEvidence = emptyEvidence();
      const source = job.autoResume?.koruBasis ?? job.koruPlanBasis;
      if (source?.action === 'open' && source.flatShort && !source.short && !source.shortAt &&
          new D(s.owned[job.plan.short]).isZero()) {
        source.firstIoc = { text: intent.text, sentAt: job.updatedAt };
        if (!basis && source.flatGate && source.gateAt) source.gate ??= privateGate?.();
      }
      job.message = '核对 ' + intent.venue + (isMarketOrder(intent) ? ' 市价对冲' : ' IOC 对冲');
    }
    if (basis) recordKoruBasis(s, intent, makerPositionSource(basis));
    job[slot] = intent;
  });
  if (basis) rememberKoruPositions(rt);
  const watch = watchEvidence(book, slot)!;
  let id: string | undefined;
  try {
    id = await api.place(intent, watch, rt.link?.ws);
  } catch (error) {
    if (error instanceof OrderRejected) {
      await reads.settle(intent.text, () => {
        if ((unexplainedPosition && unexplainedPosition()) ||
            (slot === 'pending' && hasUnboundPendingCandidate(book.evidence, book.state.pendingAt))) {
          // A position update is a veto, never evidence sufficient to book a fill.
          watch.record([{ conflict: true }]);
          throw conflict('拒绝与委托证据冲突，请核对原号');
        }
        const e = slot === 'ioc' ? book.iocEvidence! : book.evidence;
        if (e.orderEvidence || e.pendingId) {
          if (!e.pendingConflict) watch.record([{ conflict: true }]);
          throw conflict('拒绝与委托证据冲突，请核对原号');
        }
        book.update(s => {
          clearIntent(s, slot);
          if (slot === 'pending' && !continuingBatch) s.inBatch = false;
        });
      });
      throw error;
    }
  }
  if (id) watch.record([{ orderId: id }]);
  return id;
}

function pushLastOrder(list: Order[], order: Order): Order[] {
  const next = [order, ...list];
  if (next.length <= 20) return next;
  // 优先淘汰最早的 0 成交普通撤单，保留有成交均价（供 inferPendingHedge）与拒单记录。
  for (let i = next.length - 1; i >= 1; i--) {
    const o = next[i];
    if (isMakerTif(o.tif) && new D(o.filled).isZero() && !o.rejection && o.status === 'CANCELLED') {
      next.splice(i, 1);
      return next;
    }
  }
  return next.slice(0, 20);
}

function sameMaker(intent: Intent, order: Order, id: string | null) {
  return isMakerTif(intent.tif) && intent.venue === 'GATE' && order.tif === intent.tif && order.venue === 'GATE' &&
    order.id === id && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    new D(order.qty).eq(intent.qty) && new D(order.price).eq(intent.price);
}

export function applyMakerTerminalDraft(s: Ledger, slot: Slot, order: Order, at: number, message?: string) {
  const maker = slot === 'pending';
  const job = s.job!;
  const delta = new D(order.filled).minus(maker ? (job.makerFilled ?? '0') : '0');
  if (delta.lt(0) || (!maker && delta.gt(gap(s)))) throw conflict('成交回退或对冲量超出未配对数量');
  if (!isLegacyVenue(order.venue)) throw conflict('非 legacy 合约委托不能写入 Maker/RPI 归属');
  applyKoruFill(s, order.venue, order.side, delta);
  job.updatedAt = at;
  const source = job.autoResume?.koruBasis ?? job.koruPlanBasis;
  if (source && maker && source.text === order.text && order.terminal && matchesMaker(job, order)) {
    source.id = order.id;
    source.filled = order.filled;
    if (delta.gt(0)) source.gateAt = order.at;
  } else if (source && !maker && delta.gt(0)) {
    source.shortAt = Math.max(source.shortAt ?? 0, order.at);
  }
  if (maker) {
    job.makerFilled = order.filled;
    if (new D(order.filled).gt(0)) job.batches++;
  } else {
    job.done = new D(job.done).plus(delta).toFixed();
    job.message = message ?? (isMarketOrder(order) ? '市价对冲' : 'IOC') + ' 已核实，继续核对 Gate 成交';
  }
  job.lastOrders = pushLastOrder(job.lastOrders, order);
  if (maker) recordFirstLegResult(job, order);
  clearIntent(s, slot);
}

export interface SettledOrder {
  readonly order: Order;
  readonly settledAt: number;
}

export const STALE_SETTLED_OPEN_WINDOW_MS = 10_000;
const SETTLE_OPEN_ORDER_DELAYS = [0, 150, 350, 600, 900] as const;
const STALE_OPEN_ORDER_ERROR = '已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓';
const NON_TERMINAL_STATUSES = new Set(['NEW', 'OPEN', 'PARTIALLY_FILLED']);

class StaleSettledOpenOrderError extends Error {}

function trackingFailure(error: unknown) {
  // Only local contract messages and fixed categories belong in the job log.
  const reason = executionReason(error, '专户读取失败或返回数据无效');
  return conflict(reason.startsWith('跟踪核仓时，') ? reason : '跟踪核仓时，' + reason);
}

// Only exact, authenticated order reports authorize changes to owned quantities.
// A maker can credit several increments. Its final report credits only the remaining delta.
// Each IOC credits its terminal quantity once, never the requested amount.
function applyReport({ book, now, link }: Runtime, slot: Slot, order: Order, onSettled?: (order: Order, at: number) => void) {
  validateReport(book, order, slot);
  const maker = slot === 'pending';
  const delta = new D(order.filled).minus(maker ? book.state.job!.makerFilled! : '0');
  if (delta.lt(0) || (!maker && delta.gt(gap(book.state)))) throw conflict('成交回退或对冲量超出未配对数量');
  if (!order.terminal && (!maker || delta.isZero())) return;
  const settledTrades = order.terminal ? { ...(maker ? book.evidence : book.iocEvidence!).pendingTrades } : undefined;
  const at = now();
  book.update(s => {
    if (order.terminal) {
      applyMakerTerminalDraft(s, slot, order, at);
      if (slot === 'ioc') recordKoruShortCheck(book.state, s, order);
      return;
    }
    const job = s.job!;
    if (!isLegacyVenue(order.venue)) throw conflict('非 legacy 合约委托不能写入 Maker/RPI 归属');
    applyKoruFill(s, order.venue, order.side, delta);
    job.updatedAt = at;
    job.makerFilled = order.filled;
    const source = job.autoResume?.koruBasis ?? job.koruPlanBasis;
    if (source && source.text === order.text) source.gateAt = order.at;
  }, undefined, order.terminal ? order : undefined);
  if (order.terminal) {
    link?.remember?.(order, settledTrades!);
    onSettled?.(order, at);
  }
}

class MissingOriginal extends ContractError {}
async function lookupOrder(rt: Runtime, slot: Slot) {
  const { book } = rt, watch = watchEvidence(book, slot)!;
  requireIntent(book.state.job!, slot, watch.intent);
  const order = await rt.client().lookup(watch.intent, watch.orderId, watch);
  if (!order) throw new MissingOriginal(409, 'precondition_failed', '未查到原委托，禁止重发');
  rememberEvidence(watch, [order]);
  rt.link?.checkTerminal?.(slot, order);
  return order;
}

function isLaggingPendingOpen(rt: Runtime, order: Order) {
  const { book } = rt, e = book.evidence, plan = book.state.job?.plan;
  if (!plan || !splitOpenPlan(plan)) return false;
  if (order.terminal || !e.pendingPositive || book.blocked || e.pendingConflict || e.pendingIdentityConflict) return false;
  if (!cleanMakerReport(order)) return false;
  return new D(order.filled).lt(e.pendingFill) || order.at < e.pendingUpdate;
}

async function readOrder(rt: Runtime, slot: Slot, identified?: (order: Order) => void, fetched?: Order,
  cancelUnverified?: () => boolean, creditOnly = false, onSettled?: (order: Order, at: number) => void,
  onLaggingOpen?: (order: Order) => void) {
  const { book } = rt;
  const trades = () => Object.keys(book.evidence.pendingTrades).length;
  const before = slot === 'pending' ? trades() : 0;
  const order = fetched ?? await lookupOrder(rt, slot);
  if (slot === 'pending') {
    if (!sameMaker(book.state.job!.pending!, order, book.evidence.pendingId)) throw new OrderEvidence();
    if (onLaggingOpen && isLaggingPendingOpen(rt, order)) {
      validateReport(book, order, 'pending', { cancelLaggingOpen: true });
      if (!book.evidence.pendingIdentityConflict) onLaggingOpen(order);
      return order;
    }
    // A crash during a read or conflicting fill amounts veto accounting. They do
    // not invalidate a unique live identity. Conflicting identities veto both.
    if (!book.evidence.pendingIdentityConflict) identified?.(order);
    // A complete Gate push can credit an increment while a private view is
    // being fetched. Keep the original intent until all readers settle.
    if (creditOnly && fetched && order.terminal && order.status === 'FILLED' && usesMarketHedge(book.state.job!.plan)) {
      const retained = { ...order, terminal: false };
      applyReport(rt, slot, retained);
      if (new D(order.filled).eq(order.qty)) onSettled?.(order, rt.now());
      return retained;
    }
  }
  if (order.terminal) return rt.reads.settle(order.text, () => {
    // A full WS report can arrive while waiting for concurrent private reads.
    rt.link?.checkTerminal?.(slot, order);
    // Credit a verified increment promptly, but retain the identity until a
    // lookup started after the DELETE reply and any concurrent trade IDs.
    const retain = slot === 'pending' && (cancelUnverified?.() || trades() > before);
    const report = retain ? { ...order, terminal: false } : order;
    applyReport(rt, slot, report, onSettled);
    if (retain && order.status === 'FILLED' && new D(order.filled).eq(order.qty)) {
      onSettled?.(order, rt.now());
    }
    return report;
  });
  applyReport(rt, slot, order);
  return order;
}

class SupersededOpen extends Error {}
class DrainBeforeHedge extends Error {}
type ReadCheck = () => ReturnType<typeof openReadCheck>;
interface DrainMark { floor: string; trades: number; settled: number }
interface LiveDrain {
  readCheck?: ReadCheck;
  inspectFallback(snapshot?: Account, error?: unknown): void;
  pushed?(): Order | undefined;
  cancel(id: string): void;
  inFlight(): Promise<void> | undefined;
  mark(): DrainMark;
  changed(mark: DrainMark): boolean;
  settled(): number;
  validate(order: Order): void;
  validateLagging?(order: Order): void;
  needsLookup(): boolean;
  wait(ms: number, mark: DrainMark): Promise<void>;
  onLive(tradeCount: number): Promise<void>;
}

// A successful DELETE only acknowledges the request. A terminal lookup and evidence fence
// are mandatory even if the account is flat. A fresh live report is required for a retry.
async function finishOrder(rt: Runtime, slot: Slot, cancelSent = false, live?: LiveDrain, first?: Order,
  onSettled?: (order: Order, at: number) => void, onReadFailure?: (error: unknown) => void, priorCancelAt?: () => number | undefined) {
  const job = rt.book.state.job!;
  requireIntent(job, slot, job[slot]!);
  let cancels = Number(cancelSent);
  const maxCancels = live ? 3 : 2;
  const lastAttempt = live ? 4 : 2;
  let previous: DrainMark | undefined, urgent = 0, retainedTerminal = false;
  for (let attempt = 0; ; attempt++) {
    const tail = attempt > lastAttempt;
    if (tail) {
      if (!live || !previous) break;
      // No more DELETEs. Allow two late-fill checks plus a separate check
      // after the last DELETE, even when it finished during a stale lookup.
      if (live.inFlight()) {
        if (urgent >= 2) await live.inFlight();
        else await live.wait(0, previous);
      }
      if (previous.settled === live.settled()) {
        if (urgent >= 2 || (!live.changed(previous) && (urgent || !live.needsLookup()))) break;
        urgent++;
      }
    } else if (attempt) {
      // A retained terminal needs only the outstanding evidence, never the
      // backoff used before retrying a live order.
      await (live ? live.wait(retainedTerminal ? 0 : 200 * attempt, previous!) : rt.pause(200 * attempt));
    }
    let active: Order | undefined;
    let confirmed = false;
    let laggingOpen = false;
    const mark = previous = live?.mark();
    const pushed = attempt === 0 && first ? first : live?.pushed?.();
    const cancelUnverified = () => !!live && (!!pushed || !!live.inFlight() || live.settled() !== mark!.settled);
    retainedTerminal = false;
    try {
      const order = await readOrder(rt, slot, o => {
        if (!o.terminal) active = o;
        live?.validate(o);
      }, pushed, cancelUnverified, false, onSettled, slot === 'pending' && live ? o => {
        laggingOpen = true;
        active = o;
        live.validateLagging?.(o);
      } : undefined);
      if (order.terminal) return order;
      confirmed = !laggingOpen;
      retainedTerminal = slot === 'pending' && !active;
    } catch (error) {
      // 旧活单不能授权再次撤单。消耗现有查单次数，等待原号终态。
      if (error instanceof SupersededOpen) continue;
      onReadFailure?.(error);
      if (!live && attempt === lastAttempt && !active) throw error;
      if (!(error instanceof OrderEvidence) && !active && slot === 'pending' && !cancelSent && attempt === 0 && !rt.book.evidence.pendingIdentityConflict) {
        // A missing detail endpoint need not strand a live maker. Only a full private
        // open-order identity is sufficient for DELETE, never for credit or settlement.
        const watch = watchEvidence(rt.book)!;
        const snapshot = await rt.client().account(watch, live?.readCheck ? live.readCheck() : openReadCheck(rt)).catch(cause => {
          live?.inspectFallback(undefined, cause);
          return null;
        });
        if (snapshot) live?.inspectFallback(snapshot);
        if (snapshot?.uid === watch.uid && snapshot.at <= rt.now() && rt.now() - snapshot.at < 6000) {
          rememberEvidence(watch, snapshot.openOrders);
          const found = snapshot.openOrders.filter(o => !o.terminal && sameMaker(watch.intent, o, watch.orderId));
          if (found.length === 1 && !rt.book.evidence.pendingIdentityConflict) active = found[0];
        }
      }
    }
    const shouldCancel = !tail && !cancelUnverified() && cancels < maxCancels && (!cancelSent || attempt > 0);
    // A fallback account read or a lagging GET cannot restore the old OPEN's
    // authority to cancel. Newer live evidence still permits a defensive cancel.
    const venueCancelAt = priorCancelAt?.();
    const superseded = venueCancelAt !== undefined && active?.filled === '0' && active.at <= venueCancelAt;
    if (active && shouldCancel && !superseded) {
      if (live) live.cancel(active.id);
      else await rt.cancelMaker(rt.book.state.job!.pending!, active.id).catch(() => {});
      cancels++;
    }
    if (confirmed && live && !rt.stopping()) await live.onLive(mark!.trades);
    if (!live && attempt === lastAttempt && active && shouldCancel) {
      const last = await readOrder(rt, slot, undefined, undefined, undefined, false, onSettled);
      if (last.terminal) return last;
    }
  }
  const marketHedge = slot === 'ioc' && isMarketOrder(rt.book.state.job?.ioc);
  throw conflict(slot === 'pending'
    ? 'Gate 撤单终态未确认，请立即到 CrossEx 核对余单'
    : marketHedge ? '市价对冲终态未确认，未再次对冲' : 'IOC 终态未确认，未再次对冲');
}

// Re-entry after restart, manual reconcile or a failed batch. Never submit a new order.
export async function recoverMaker(rt: Runtime): Promise<SettledOrder[]> {
  const settled: SettledOrder[] = [];
  const record = (order: Order, settledAt: number) => { settled.push({ order, settledAt }); };
  try {
    if (rt.book.state.job?.pending) await finishOrder(rt, 'pending', false, undefined, undefined, record);
  } finally {
    if (rt.book.state.job?.ioc) await finishOrder(rt, 'ioc', false, undefined, undefined, record);
  }
  return settled;
}

export function matchesSettledOpenOrder(open: Order, record: SettledOrder, now: number): boolean {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(record.settledAt) ||
      now < record.settledAt || now - record.settledAt > STALE_SETTLED_OPEN_WINDOW_MS) {
    return false;
  }
  const s = record.order;
  if (!s.terminal || !s.id || open.id !== s.id || !s.text || open.text !== s.text) return false;
  if (open.venue !== s.venue || open.side !== s.side || open.reduceOnly !== s.reduceOnly) return false;
  try {
    if (intentSymbol(open) !== intentSymbol(s)) return false;
  } catch { return false; }
  if ((open.orderType ?? 'LIMIT') !== (s.orderType ?? 'LIMIT') || !s.tif || open.tif !== s.tif) return false;
  if (!Number.isSafeInteger(open.at) || !Number.isSafeInteger(s.at) || open.at > s.at) return false;
  try {
    if (!new D(open.qty).eq(s.qty)) return false;
    if (isMarketOrder(s)) {
      if (s.price !== '' || open.price !== '') return false;
    } else if (!open.price || !s.price || !new D(open.price).eq(s.price)) {
      return false;
    }
    const openFilled = new D(open.filled);
    const settledFilled = new D(s.filled);
    if (openFilled.lt(0) || openFilled.gt(settledFilled)) return false;
    if (open.terminal) {
      if (open.status !== s.status || !openFilled.eq(settledFilled)) return false;
      return sameCumulative(s, open);
    }
    if (!NON_TERMINAL_STATUSES.has(open.status)) return false;
    if (open.status === 'PARTIALLY_FILLED' && (openFilled.isZero() || !openFilled.lt(open.qty))) return false;
    if (openFilled.isZero()) return open.average === null;
    if (open.average === null) return false;
    const openAvg = new D(open.average);
    if (!openAvg.gt(0)) return false;
    if (openFilled.eq(settledFilled)) {
      if (!sameCumulative(s, open)) return false;
    } else if (open.executedAmount && ((s.executedAmount && new D(open.executedAmount).gte(s.executedAmount)) ||
        tradeAmountConflict({ ...open, fillTick: s.fillTick }, {}))) return false;
    if (!isMarketOrder(s)) {
      const limitPrice = new D(open.price);
      if (open.side === 'BUY' ? openAvg.gt(limitPrice) : openAvg.lt(limitPrice)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export type OpenOrdersClass = 'clean' | 'stale-settled' | 'foreign';

export function classifyOpenOrders(
  openOrders: readonly Order[],
  activeMaker: Intent | null,
  watchId: string | null,
  settled: ReadonlyMap<string, SettledOrder> | undefined,
  now: number,
): OpenOrdersClass {
  if (!openOrders.length) return 'clean';
  let activeCount = 0;
  let staleCount = 0;
  for (const open of openOrders) {
    if (activeMaker && !open.terminal && sameMaker(activeMaker, open, watchId)) {
      activeCount++;
      if (activeCount > 1) return 'foreign';
      continue;
    }
    const record = settled?.get(open.id);
    if (record && matchesSettledOpenOrder(open, record, now)) {
      staleCount++;
      continue;
    }
    return 'foreign';
  }
  return staleCount > 0 ? 'stale-settled' : 'clean';
}

async function liveAccount(
  rt: Runtime,
  maker: Intent | null,
  refresh?: (a: Account, assetsChanged?: boolean) => void,
  settled?: ReadonlyMap<string, SettledOrder>,
  requireAllSymbols = false,
  readCheck: ReadCheck = () => openReadCheck(rt),
): Promise<Account> {
  const { book } = rt;
  const activeMaker = maker && book.state.job?.pending?.text === maker.text ? maker : null;
  const watch = activeMaker ? watchEvidence(book) : undefined;
  // A lagging index cannot make sibling account observations disappear. Keep
  // their vetoes before retrying. This snapshot never authorizes a new order.
  const stale = (snapshot?: Account) => {
    if (requireAllSymbols) {
      if (!snapshot || !verifiedAssets(snapshot)) {
        throw conflict((snapshot && makerBase(snapshot)?.assetIssue?.reason) || '挂单滞留且缺少可核实的专户风险快照');
      }
      requireOwned(book.state, { ...snapshot, openOrders: [] }, rt.now());
      refresh?.(snapshot);
    }
    throw new StaleSettledOpenOrderError();
  };
  let a: Account;
  const feed = rt.link?.assetFeed;
  const beforeAssets = feed?.version;
  try {
    a = await rt.client().account(watch, readCheck());
  } catch (error) {
    if (error instanceof TerminalOpenOrdersError) {
      if (requireAllSymbols && !completeOpenOrderList(error.openOrders)) throw conflict('专户挂单列表含其他合约，请核对委托');
      if (error.uid !== book.state.binding?.uid) throw conflict('账户身份已变化');
      if (watch) rememberEvidence(watch, error.openOrders);
      const currentMaker = activeMaker && watch && book.state.job?.pending?.text === activeMaker.text ? activeMaker : null;
      const kind = classifyOpenOrders(error.openOrders, currentMaker, currentMaker ? watch!.orderId : null, settled, rt.now());
      rt.link?.inspectList?.(error.openOrders, kind === 'stale-settled', error.riskSnapshot);
      if (kind === 'stale-settled') {
        stale(error.riskSnapshot);
      }
    }
    throw error;
  }
  if (a.uid !== book.state.binding?.uid) throw conflict('账户身份已变化');
  if (requireAllSymbols && !completeOpenOrderList(a.openOrders)) throw conflict('专户挂单列表含其他合约，请核对委托');
  if (watch) rememberEvidence(watch, a.openOrders);
  const currentMaker = activeMaker && watch && book.state.job?.pending?.text === activeMaker.text ? activeMaker : null;
  const kind = classifyOpenOrders(a.openOrders, currentMaker, currentMaker ? watch!.orderId : null, settled, rt.now());
  rt.link?.inspectList?.(a.openOrders, kind === 'stale-settled', a);
  if (kind === 'foreign') throw conflict('存在本任务以外或身份不明的 KORU 挂单');
  if (kind === 'stale-settled') stale(a);
  const meta = makerBase(a);
  let assetsChanged = false;
  if (feed && rt.link?.assetFeed === feed && meta && !meta.assetIssue) {
    const pending = checkAssetFeed(rt.link, a, beforeAssets, book);
    if (pending) {
      assetsChanged = beforeAssets !== feed.version;
      meta.singleUsdt = false;
      // 推送过的币种在账户里缺行，不能当作单纯的读取重叠。
      const overlap = assetsChanged || [...feed.pending.keys(), ...feed.limits.keys()].every(key => meta.assets.has(key));
      meta.assetIssue = { reason: pending, retryable: true, overlap };
    }
  }
  refresh?.(a, assetsChanged);
  return makerRiskView(a, { openOrders: [] });
}

async function liveAccountWithRetry(
  rt: Runtime,
  maker: Intent | null,
  refresh?: (a: Account, debitStart?: number) => void,
  settled?: ReadonlyMap<string, SettledOrder>,
  beforeRead?: () => number | undefined,
  readCheck?: ReadCheck,
): Promise<Account> {
  for (let i = 0; i < SETTLE_OPEN_ORDER_DELAYS.length; i++) {
    const wait = SETTLE_OPEN_ORDER_DELAYS[i];
    const last = i === SETTLE_OPEN_ORDER_DELAYS.length - 1;
    if (wait) {
      await rt.pause(wait);
      if (rt.stopping()) throw conflict(STALE_OPEN_ORDER_ERROR);
    }
    const debitStart = beforeRead?.();
    try {
      return await liveAccount(rt, maker, refresh ? a => refresh(a, debitStart) : undefined, settled, false, readCheck);
    } catch (error) {
      if (error instanceof StaleSettledOpenOrderError) {
        if (last || rt.stopping()) throw conflict(STALE_OPEN_ORDER_ERROR);
        continue;
      }
      throw error;
    }
  }
  throw conflict(STALE_OPEN_ORDER_ERROR);
}

export async function readAccountAfterSettled(
  rt: Runtime,
  client: CrossExClient,
  settled: readonly SettledOrder[],
): Promise<Account> {
  if (!settled.length) return client.account();
  const settledMap = new Map(settled.map(item => [item.order.id, item]));
  const uid = rt.book.state.binding?.uid;
  for (let i = 0; i < SETTLE_OPEN_ORDER_DELAYS.length; i++) {
    const wait = SETTLE_OPEN_ORDER_DELAYS[i];
    const last = i === SETTLE_OPEN_ORDER_DELAYS.length - 1;
    if (wait) {
      await rt.pause(wait);
      if (rt.stopping()) throw conflict(STALE_OPEN_ORDER_ERROR);
    }
    let account: Account;
    try {
      account = await client.account(undefined, openReadCheck(rt));
    } catch (error) {
      if (!last && i < 2 && canRepeatIdleRead(rt, error)) continue;
      if (error instanceof TerminalOpenOrdersError) {
        if (error.uid !== uid) throw conflict('账户身份不符');
        if (classifyOpenOrders(error.openOrders, null, null, settledMap, rt.now()) === 'stale-settled') {
          if (last || rt.stopping()) throw conflict(STALE_OPEN_ORDER_ERROR);
          continue;
        }
      }
      throw error;
    }
    if (account.uid !== uid) throw conflict('账户身份不符');
    if (!account.openOrders.length) return account;
    const kind = classifyOpenOrders(account.openOrders, null, null, settledMap, rt.now());
    if (kind === 'stale-settled') {
      if (last || rt.stopping()) throw conflict(STALE_OPEN_ORDER_ERROR);
      continue;
    }
    return account;
  }
  throw conflict(STALE_OPEN_ORDER_ERROR);
}

function withinMaker(rt: Runtime, maker: Intent, a: Account) {
  const { owned, job } = rt.book.state;
  const extra = new D(a.positions.GATE).minus(owned.GATE).times(maker.reduceOnly ? -1 : 1);
  return extra.gte(0) && extra.lte(new D(maker.qty).minus(job!.makerFilled!)) &&
    venues.every(v => v === 'GATE' || new D(a.positions[v]).eq(owned[v]));
}

function betweenFills(positions: Account['positions'], before: Account['positions'], after: Account['positions']) {
  return venues.every(v => new D(positions[v]).gte(D.min(before[v], after[v])) &&
    new D(positions[v]).lte(D.max(before[v], after[v])));
}

async function confirmedAccount(
  rt: Runtime,
  maker: Intent | null,
  previous: Account['positions'],
  advanced?: (a: Account) => boolean,
  check?: (a: Account, debitStart?: number, assetsChanged?: boolean) => 'refresh-assets' | 'refresh-positions' | 'verify' | void,
  start?: Account['positions'],
  settled?: ReadonlyMap<string, SettledOrder>,
  beforeRead?: () => number | undefined,
  requireAllSymbols = false,
  recoverRead?: (error: ReadFailure) => Promise<Account>,
  readCheck?: ReadCheck,
) {
  const positionDelays = [0, 150, 350] as const;
  let posAttempt = 0;
  let staleAttempt = 0;
  let networkAttempt = 0;
  while (posAttempt < positionDelays.length) {
    const debitStart = beforeRead?.();
    let a: Account;
    const inspection: { result?: ReturnType<NonNullable<typeof check>> } = {};
    try {
      a = await liveAccount(rt, maker, check ? (acc, changed) => {
        inspection.result = check(acc, debitStart, changed);
      } : undefined, settled, requireAllSymbols, readCheck);
      // Stay inside this read loop. Position and open-order lag counters
      // must survive an intervening asset update.
      if (inspection.result === 'refresh-assets') continue;
    } catch (error) {
      // Only retry an idle read. Never delay withdrawal of a live order.
      if (!maker && !requireAllSymbols && networkAttempt < 2 && canRepeatIdleRead(rt, error)) {
        if (error instanceof ReadFailure && recoverRead) return recoverRead(error);
        await rt.pause(++networkAttempt * 250);
        if (rt.stopping() || rt.book.state.job?.status !== 'running') throw error;
        continue;
      }
      if (error instanceof StaleSettledOpenOrderError) {
        staleAttempt++;
        if (staleAttempt >= SETTLE_OPEN_ORDER_DELAYS.length || rt.stopping()) {
          throw conflict(STALE_OPEN_ORDER_ERROR);
        }
        await rt.pause(SETTLE_OPEN_ORDER_DELAYS[staleAttempt]);
        if (rt.stopping()) throw conflict(STALE_OPEN_ORDER_ERROR);
        continue;
      }
      throw error;
    }
    requireCurrent(a, rt.now());
    const activeMaker = maker && rt.book.state.job?.pending?.text === maker.text ? maker : null;
    if (activeMaker && advanced?.(a) && withinMaker(rt, activeMaker, a)) {
      return a; // New maker fills require a new lookup before this snapshot is usable.
    }
    try {
      requireOwned(rt.book.state, a, rt.now());
      if (inspection.result === 'refresh-positions') throw conflict('复查时持仓更新时间早于已确认成交或缺失');
      return a;
    } catch (error) {
      // Only an explicitly classified lag can be retried in a split
      // KORU opening. Other execution modes keep their original policy.
      if (inspection.result === 'verify') throw error;
      const lag = start && betweenFills(a.positions, start, rt.book.state.owned);
      posAttempt++;
      if (posAttempt >= positionDelays.length || rt.stopping() || (!lag && venues.some(v => !new D(a.positions[v]).eq(previous[v])))) {
        throw error;
      }
      await rt.pause(positionDelays[posAttempt]);
      if (rt.stopping()) throw error;
    }
  }
  throw conflict('未确认成交后的持仓');
}

export interface MakerOutcome {
  pause: boolean;
  recoverable?: boolean;
  marketMiss?: boolean;
  message: string;
  retryAfterMs?: number;
  needsAccountCheck?: boolean;
  verifiedBase?: Account;
  commitIdleRecovery?: () => boolean;
  abortIdleRecovery?: (reason: string) => void;
}

class PauseMaker extends Error {
  marketMiss = false;
}
type WithdrawKind = 'none' | 'adverse' | 'chase' | 'ttl' | 'risk' | 'stop' | 'disconnect' | 'dust' | 'lost';

export async function executeMaker(rt: Runtime, initialPrice: Pricing, initialGuard: () => void, initialBase: Account, initialBasis: Market): Promise<MakerOutcome> {
  const { book, now, market } = rt;
  let { link } = rt;
  const job = book.state.job!, { plan } = job, closing = plan.action === 'close';
  if (!isMakerMode(plan.mode)) throw conflict('挂单模式无效');
  const { tif, prefix, label } = MAKER_MODES[plan.mode];
  const marketHedge = usesMarketHedge(plan);
  const api = rt.client();
  if ((!link && !api.subscribe) || !api.cancel) throw conflict('当前连接缺少挂单所需的私有推送或撤单能力');

  let linkVersion = link?.version;
  const startFence = rt.killFence?.();
  const batchTarget = new D(initialPrice.next);
  const batchStartDone = new D(job.done);
  const queuePricing = usesQueuePricing(plan);
  const openRecovery = usesKoruOpenRecovery(plan);
  const split = splitOpenPlan(plan);
  let firstPlacedAt: number | undefined, previousPrice: string | undefined;
  let catchUp = false;
  // 分时计划留出排队窗口。只按已核实的双腿成交比例延长，最多延长一个核仓周期。
  // 一旦落后，本批沿用原积极报价，撤挂、空成交和盘口等待均不重置起点。
  function pace(at: number): MakerPace | undefined {
    if (!queuePricing) return undefined;
    if (!catchUp && firstPlacedAt !== undefined) {
      const elapsed = at - firstPlacedAt - makerQueueWaitMs(plan);
      if (elapsed >= 0) {
        const paired = new D(book.state.job!.done).minus(batchStartDone);
        catchUp = batchTarget.times(elapsed).gte(paired.times(MAKER_ACCOUNT_REFRESH_MS));
      }
    }
    return { catchUp, previousPrice };
  }
  const batchStartOwned = { ...initialBase.positions };
  let lastPrevious = { ...initialBase.positions };
  const batchDeadline = Math.min(now() + MAKER_BATCH_MAX_MS, job.validUntil);
  let disconnected = false, closed = false, stopBatch = false;
  let reconnected = false, refreshAfterReconnect = false;
  let pushChecks = 0;
  let repairedPartial = false;
  let pushCheckStage = '余单核实';
  let checking: PushFault | undefined;
  let deferredFailure: PushFault | undefined;
  const auditAssets = openRecovery && split && !!link;
  const batchReadCheck: ReadCheck = () => activeOpenReadCheck(rt, job.id);
  function noteFailure(reason: string) {
    if (!checking && !fast?.pushFault) deferredFailure ??= { at: now(), reason };
  }
  const localCancels = new Set<string>();
  let prematureCancel = false;
  function recordPush(fault: PushFault, result: string, start = false) {
    if (book.blocked || book.state.job?.id !== job.id) return;
    book.update(s => {
      const current = s.job!, history = current.pushChecks ?? [];
      const entry = { at: fault.at, reason: fault.reason, result };
      const index = checking ? history.findIndex(c => c.at === checking!.at && c.reason === checking!.reason) : -1;
      if (index >= 0 && checking === fault && !start) {
        const updated = [...history];
        updated[index] = { ...history[index], ...entry };
        current.pushChecks = updated.slice(0, PUSH_CHECK_LIMIT);
        return;
      }
      if (index >= 0) {
        if (checking === fault) history.splice(index, 1);
        else history[index].result = '复查期间出现新异常，已中止';
      }
      current.pushChecks = history;
      logCheck(current, entry.at, entry.reason, entry.result);
      if (start) {
        current.message = fault.reason + '，正在按原号复查委托、对冲和双腿实仓';
        current.updatedAt = now();
      }
    });
    checking = start ? fault : undefined;
  }
  let recoveryVeto = '';
  let idleReadFault: PushFault | undefined;
  let idleReadBlocked = false;
  let idleGroupChecked = false;
  // Enter the same original-ID barrier as a delayed private report. The
  // diagnostic write cannot prevent cancellation or authorize a new order.
  function requestAccountCheck(id: string | undefined, reason: string) {
    if (!id || recoveryVeto || missingCancelId || disconnected || !fast?.requestAccountCheck(id, reason)) {
      noteFailure(reason);
      throw conflict(reason);
    }
    try { recordPush(fast.pushFault!, '核仓复查未完成', true); }
    catch { recoveryVeto = '核仓复查记录写入失败'; }
  }
  // This candidate ends the batch. It never clears a veto or authorizes a repost.
  let missingCancelId: string | undefined;
  const readFailure = (stage: 'Gate 挂单跟踪' | 'Gate 撤单复查' | 'Gate 撤单期间补查' | '对冲单核对',
    detail = '原单查询或回报核验异常') => {
    if (recoveryVeto) return;
    recoveryVeto = stage + '时' + detail;
    if (openRecovery && split && !fast?.pushFault) {
      noteFailure(recoveryVeto);
    }
  };
  let ordersPlaced = 0, lastPlacedAt = 0, lastChaseAt = 0, entryBounces = 0;
  let postOnlyBounces = 0, cooldowns = 0;
  let cooldownOrder: Order | undefined;
  const placeHistory: number[] = [];
  const settledInBatch = new Map<string, SettledOrder>();
  let repeatedId = false;
  const recordSettled = (order: Order, settledAt: number) => {
    const prior = settledInBatch.get(order.id);
    if (prior && prior.order.text !== order.text) repeatedId = true;
    settledInBatch.set(order.id, { order, settledAt });
  };
  let gateCapacityUsed = new D(0), gateCapacityUpdated = 0;
  let shortCapacityUsed = new D(0), shortCapacityUpdated = 0;
  const adjustQuoteCapacity = (q: Quote, leg: 'gate' | 'short'): Quote => {
    if (closing) return q;
    const updated = leg === 'gate' ? gateCapacityUpdated : shortCapacityUpdated;
    if (q.capacityAt > updated) {
      if (leg === 'gate') gateCapacityUsed = new D(0);
      else shortCapacityUsed = new D(0);
      return q;
    }
    const used = leg === 'gate' ? gateCapacityUsed : shortCapacityUsed;
    if (q.capacity === null || !used.gt(0)) return q;
    return { ...q, capacity: D.max(0, new D(q.capacity).minus(used)).toFixed() };
  };
  const adjustMarketCapacity = (m: Market): Market => {
    if (closing) return m;
    const gate = adjustQuoteCapacity(m.gate, 'gate');
    const short = adjustQuoteCapacity(m.short, 'short');
    return gate === m.gate && short === m.short ? m : { gate, short };
  };

  // Active sub-order callbacks wired into batch-level subscriptions.
  let activeNotify: ((data: unknown, trade: boolean) => void) | undefined;
  let activeFastSignal: (() => void) | undefined;
  let activeWithdraw: ((kind?: WithdrawKind) => void) | undefined;
  let activeEvaluate: (() => void) | undefined;
  let adverseAt = 0;
  let activeClearChase: (() => void) | undefined;
  let wakeStopWait: (() => void) | undefined;
  let wakeBookWait: (() => void) | undefined;

  const batchLost = () => {
    disconnected = true;
    activeWithdraw?.('disconnect');
    wakeStopWait?.();
    wakeBookWait?.();
  };

  let fast: ReturnType<typeof makerState> | undefined;
  if (link) {
    fast = makerState(link, book, initialBase, () => {
      activeFastSignal?.();
      if (fast && !fast.streamHealthy) {
        if (openRecovery && fast.invalidStream) activeWithdraw?.('risk');
        wakeStopWait?.();
      }
      wakeBookWait?.();
    }, batchLost);
  }
  const disconnect = fast ? fast.close : await api.subscribe!(book.state.binding!.uid, (data, trade) => {
    if (closed) return;
    activeNotify?.(data, trade);
  }, batchLost).catch(() => {
    throw conflict('CrossEx 私有委托和成交通道未就绪，请检查权限与连接，未挂单');
  });

  const listenPrices = () => link?.prices.onUpdate(event => {
    if (closed) return;
    if (event === 'disconnect') {
      activeClearChase?.();
      wakeBookWait?.();
      return;
    }
    if (event === 'GATE' || event === plan.short) {
      activeEvaluate?.();
      wakeBookWait?.();
    }
  });
  let unsubPrices = listenPrices();

  rt.stopMaker = () => {
    stopBatch = true;
    activeWithdraw?.('stop');
    wakeStopWait?.();
    wakeBookWait?.();
  };

  async function sleepBatch(ms: number) {
    ms = Math.min(ms, batchDeadline - now());
    if (ms <= 0 || stopBatch || disconnected || rt.stopping() || book.state.job?.status !== 'running' || (fast && !fast.streamHealthy)) return;
    if (!link) {
      await rt.pause(ms);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); wakeStopWait = undefined; resolve(); };
        wakeStopWait = done;
        timer = setTimeout(done, ms);
      });
    } finally {
      clearTimeout(timer);
      wakeStopWait = undefined;
    }
  }

  async function waitBookEvent(ms: number) {
    if (ms <= 0 || stopBatch || disconnected || rt.stopping() || book.state.job?.status !== 'running') return;
    if (!link) {
      await rt.pause(ms);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); wakeBookWait = undefined; resolve(); };
        wakeBookWait = done;
        timer = setTimeout(done, ms);
      });
    } finally {
      clearTimeout(timer);
      wakeBookWait = undefined;
    }
  }

  function inspectAsset(a: Account, stage: string) {
    if (!auditAssets) return;
    const issue = makerBase(a)?.assetIssue;
    if (!issue) return;
    const reason = stage + '时，' + issue.reason + (a.openBlocked ? '，' + a.openBlocked : '');
    if (issue.retryable && completeOpenOrderList(a.openOrders)) return reason;
    noteFailure(reason);
    throw conflict(reason);
  }

  // Classify every account while its raw venue timestamps are still present.
  // An advancing maker can only trigger an order lookup. Neither an asset
  // refresh nor an earlier lagging read excuses a newer position shortfall.
  function positionProof(a: Account, start: Account['positions'], maker?: Intent) {
    if (!auditAssets) return;
    const snapshot = { ...a, openOrders: [] };
    requireCurrent(snapshot, now());
    if (maker && book.state.job?.pending?.text === maker.text &&
        new D(a.positions.GATE).gt(book.state.owned.GATE) && withinMaker(rt, maker, a)) return 'advance';
    if (betweenFills(a.positions, start, book.state.owned) && fast!.laggingQuantities(a, !!maker)) return 'prefix';
    requireOwned(book.state, snapshot, now());
    return fast!.positionLag(a) ? 'old-time' : 'current';
  }

  function idleTaskCurrent(fault: PushFault | undefined) {
    const s = book.state, current = s.job;
    return !stopBatch && !rt.stopping() && !disconnected && link?.ws.alive && link === rt.link &&
      link.ws.uid === s.binding?.uid && link.binding === s.bindingVersion && link.version === linkVersion &&
      current?.id === job.id && current.status === 'running' && !current.stopRequested && s.inBatch &&
      !current.pending && !current.ioc && !current.pendingHedge && !current.hedgeCheck && !s.rebalance?.pending &&
      !s.pendingConflict && !s.pendingIdentityConflict && !s.pendingReads && !s.iocEvidence && !s.orderEvidence &&
      !s.leverage && s.pendingAt == null && !s.pendingId && !s.pendingPositive && !s.pendingAliases?.length &&
      !Object.keys(s.pendingTrades).length && new D(s.pendingFill).isZero() &&
      !book.blocked && fast?.pushFault === fault && !fast?.terminalDispute;
  }

  // Shared by all strict reads in this batch, including the final read after
  // original-ID verification. Never create or replace a pending order check.
  let assetRefreshes = 0;
  let refreshedAtDone: string | undefined;
  const pairedAfterRefresh = () => refreshedAtDone === book.state.job!.done && new D(refreshedAtDone).gt(batchStartDone);
  async function idleSnapshot(stage: string, previous: Account['positions'], start: Account['positions'], strict: boolean,
    finalCheck = false): Promise<{ a: Account; raw?: Account; version?: number }> {
    let raw: Account | undefined;
    let missing: string | undefined;
    const fault = fast?.pushFault;
    let version = fast?.revision;
    let refreshing = false;
    const requireRefresh = () => {
      requireWindow();
      if (recoveryVeto || repeatedId || prematureCancel || now() >= batchDeadline || !idleTaskCurrent(fault) ||
          version === undefined || !fast?.canRefreshAssets(version)) {
        throw conflict('资产补读期间专户、任务或委托证据已变化');
      }
      fast.guard(true);
    };
    const a = await confirmedAccount(rt, null, previous, undefined, (acc, readStart, changed) => {
      raw = acc;
      fast?.checkRest(acc, readStart);
      const position = positionProof(acc, start);
      const verdict = position === 'prefix' || position === 'old-time' ? 'refresh-positions' : position ? 'verify' : undefined;
      // A cancel-not-found with a proven full fill still needs the account
      // check below. Preserve its risk denial as a pause once ownership agrees.
      if (auditAssets && missingCancelId && acc.openBlocked) {
        const detail = makerBase(acc)?.assetIssue?.reason;
        recoveryVeto ||= acc.openBlocked + (detail ? '，' + detail : '');
        noteFailure(recoveryVeto);
        return verdict;
      }
      missing = inspectAsset(acc, stage);
      // A valid single-USDT notification tightens the available amount
      // directly. A pooled account instead advances its own feed version.
      // liveAccount passes through a proven stale settled-order list to
      // retain its risk limits, then discards it on the list's own budget.
      if (!missing && !acc.openOrders.length && auditAssets && version !== undefined && fast?.pendingPrimary && version !== fast.revision &&
          verifiedAssets(acc) && completeOpenOrderList(acc.openOrders)) {
        missing = stage + '时，单一 USDT 资产已更新';
        changed = true;
      }
      if (missing) {
        if (changed) refreshedAtDone = book.state.job!.done;
        // A position can lag the same execution as its balance update.
        // Only a provably older prefix can use the existing position retry.
        // Charge both budgets and still require exact ownership afterwards.
        const lag = position === 'prefix';
        if ((strict || refreshing || lag) && changed && !acc.openOrders.length) {
          if (!lag) requirePlan(book.state, acc, plan, now(), book.state.job!.done, job.startOwned ?? '0');
          requireRefresh();
          if (assetRefreshes >= 2) throw conflict(missing + '，本批资产补读已达上限');
          assetRefreshes++;
          refreshing = true;
          version = fast!.revision;
          book.update(s => logCheck(s.job!, now(), missing!, '废弃本次快照，第 ' + assetRefreshes + ' 次补读完整专户'));
          return lag ? 'refresh-positions' : 'refresh-assets';
        }
        // Never turn a lagging position or a stale list into ownership proof.
        if (acc.openOrders.length || strict || interrupted()) throw conflict(missing);
        requireOwned(book.state, acc, now());
        // The account is already discarded. Exact quantities do not spend a
        // position retry here. The subsequent original-ID audit checks time.
        return position ? 'verify' : undefined;
      }
      return verdict;
    }, start, settledInBatch, () => {
      if (refreshing) requireRefresh();
      return fast?.debitCount;
    }, strict, !auditAssets ? undefined : async error => {
      const reason = stage + '时，' + executionReason(error, '账户读取失败');
      const partial = readVeto(error);
      const blockedByFirstError = Boolean(partial?.assetIssue) || Boolean(book.state.job && partialReadRisk(error, book.state.job));
      const hadFault = Boolean(fast?.pushFault);
      try {
        if (partial?.positions) fast!.checkPartialPositions(partial.positions);
        requestAccountCheck(link?.lastGroup[0]?.id, reason);
      } catch (cause) {
        if (blockedByFirstError) idleReadBlocked = true;
        noteFailure(reason);
        throw cause;
      }
      const createdFault = !hadFault ? fast?.pushFault : undefined;
      if (blockedByFirstError) {
        idleReadBlocked = true;
        idleReadFault = undefined;
        idleGroupChecked = false;
      } else if (createdFault) {
        idleReadFault = createdFault;
        idleGroupChecked = false;
      }
      // Do not reuse a raw snapshot from an earlier position-lag attempt.
      raw = undefined;
      try {
        const checked = await checkLatePush(fast!.pushFault!);
        if (idleReadFault === createdFault) {
          idleReadFault = undefined;
          idleGroupChecked = false;
        }
        return checked.a;
      } catch (recheckError) {
        if (!(recheckError instanceof ReadFailure && recheckError.transient && !recheckError.auth)) {
          if (idleReadFault === createdFault) {
            idleReadFault = undefined;
            idleGroupChecked = false;
          }
        }
        throw recheckError;
      }
    }, batchReadCheck);
    fast?.guard();
    if (refreshing) {
      requireRefresh();
      if (!raw || !verifiedAssets(raw) || !completeOpenOrderList(raw.openOrders) || raw.openOrders.length) {
        throw conflict('资产补读未取得完整账户或空挂单列表');
      }
      requirePlan(book.state, fast!.restrict(a), plan, now(), book.state.job!.done, job.startOwned ?? '0');
    }
    if ((finalCheck || refreshing) && version !== fast?.revision) throw conflict('复查核仓期间专户推送变化');
    if (auditAssets && missingCancelId && !recoveryVeto && fast?.streamHealthy && raw) {
      fast!.guard(true);
      fast!.confirmPositions(raw);
    }
    if (missing || (refreshing && !fault && !missingCancelId)) {
      requestAccountCheck(link?.lastGroup[0]?.id, missing ?? stage + '补读后核实本组原单');
      return checkLatePush(fast!.pushFault!);
    }
    if (raw && auditAssets) fast!.acceptIdleRead(version);
    if (raw && !book.state.job?.pending && !book.state.job?.ioc) {
      koruDispatchGuard(rt, reason => stopKoruPlan(book, reason, now()))(raw);
      captureKoruFill(book, raw, 'GATE');
      captureKoruFill(book, raw, plan.short);
    }
    return { a, raw, version };
  }
  async function readIdleAccount(previous: Account['positions'], start: Account['positions'] = batchStartOwned) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = fast?.revision;
      const { a, raw, version: verified } = await idleSnapshot('重挂核仓', previous, start, pushChecks > 0);
      if (version === fast?.revision || (pairedAfterRefresh() && verified === fast?.revision)) {
        if (raw) fast?.resetBase(raw, false, verified ?? version);
        return { a, version: fast?.revision };
      }
    }
    throw conflict('账户读取期间专户持续变化，请核对归属');
  }

  const requireWindow = () => {
    if (!Number.isSafeInteger(job.validUntil) || now() >= job.validUntil || now() < job.validUntil - 86_400_000) {
      throw new PauseMaker('本次确认已满 24 小时或时钟异常，已暂停。继续执行须重新确认');
    }
    if ((cooldowns || reconnected || pushChecks) && now() >= batchDeadline) throw new PauseMaker('恢复时已到本批时限，已暂停');
    if (startFence !== rt.killFence?.()) throw new PauseMaker('急停已生效，已暂停');
  };

  async function runSingleOrder(
    orderPricing: Pricing,
    orderBasis: Market,
    orderBase: Account,
    orderGuard: () => void,
    continuingBatch: boolean,
  ): Promise<{ final: Order; withdrawing: boolean; withdrawReason: WithdrawKind; placedAt: number; hadFill: boolean }> {
    const batch = randomUUID();
    const maker: Intent = {
      venue: 'GATE', fillTick: orderBasis.gate.rule?.tick, tif, text: prefix + batch, qty: orderPricing.next, price: orderPricing.gateLimit!,
      reduceOnly: closing, side: closing ? 'SELL' : 'BUY',
    };
    const limit = orderPricing.shortLimit;
    let beforeDispatch: Account | undefined;
    let previous = book.state.owned;
    let withdrawing = false, draining = false, hedging = false, orderActive = false;
    let withdrawReason: WithdrawKind = 'none';
    let verified: Order | undefined, cancellation: Promise<void> | undefined;
    let cancelInFlight: Promise<void> | undefined;
    let cancelSettled = 0, sendingCancel = false;
    let firstCancelAt: number | undefined;
    let wake: (() => void) | undefined;
    let exposedAt: number | undefined, expires = orderPricing.expiresAt;
    let dust: { qty: string; at: number } | undefined;
    let accountedGateFill = new D(0);
    const recordGateCapacity = (filledQty: string, avgPrice?: string | null) => {
      if (closing) return;
      const delta = new D(filledQty).minus(accountedGateFill);
      if (!delta.gt(0)) return;
      accountedGateFill = new D(filledQty);
      const px = D.max(orderBasis.gate.mark ?? maker.price, maker.price, avgPrice ?? maker.price);
      gateCapacityUsed = gateCapacityUsed.plus(delta.times(px));
      gateCapacityUpdated = now();
    };
    let usedDepth = new D(0), usedAt = 0;
    let placedAt = now(), deadline = 0, nextTrack = 0;
    let checkedTrades = 0;
    let trackingError: Error | undefined;
    let pendingTrack: Promise<void> | undefined;
    // A fill or cancellation can pre-empt slow quote reads. Drain them after
    // settling this order, before any recovery can authorize a repost.
    const interruptedPrices: Promise<string | undefined>[] = [];
    let nativeWithdrawal = false;
    let sawSupersededOpen = false;
    let listedCancel: Order | undefined;
    let chaseSince: number | undefined;
    let chaseTimer: ReturnType<typeof setTimeout> | undefined;
    let postHedgeTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseOrderL205: (() => void) | undefined;

    const clearChase = () => {
      chaseSince = undefined;
      if (chaseTimer) { clearTimeout(chaseTimer); chaseTimer = undefined; }
      if (postHedgeTimer) { clearTimeout(postHedgeTimer); postHedgeTimer = undefined; }
    };

    const trades = () => Object.values(book.evidence.pendingTrades);
    let observed = new D(0);
    const requiredFill = () => D.max(observed, book.evidence.pendingFill);
    const more = () => book.state.job?.pending?.text === maker.text && requiredFill().gt(book.state.job.makerFilled!);
    const needsLookup = () => more() || (book.state.job?.pending?.text === maker.text && trades().length > checkedTrades);
    const hedgeable = () => { const delta = gap(book.state); return delta.gt(0) && !(dust && delta.eq(dust.qty)); };
    const readShort = async () => market.readQuote
      ? market.readQuote(plan.short, { fresh: true, capacity: !closing, funding: false })
      : (await market.read(plan.short, true)).short;

    let prefetched: { filled: string; tradeQty?: string; at: number; quote: Promise<Quote | null> } | undefined;
    function prefetch() {
      if (auditAssets && more()) exposedAt ??= now();
      if (!needsLookup() || prefetched || rt.stopping() || book.evidence.pendingConflict || link?.prices.hedge(plan)) return;
      const cumulative = more(), entries = trades();
      const tradeQty = !cumulative && entries.length === checkedTrades + 1 ? entries[checkedTrades].filled : undefined;
      if (!cumulative && !tradeQty) return;
      if (cumulative) exposedAt ??= now();
      prefetched = { filled: requiredFill().toFixed(), tradeQty, at: now(), quote: readShort().catch(() => null) };
    }
    function observeAccount(a: Account) {
      requireCurrent(a, now());
      if (book.state.job?.pending?.text !== maker.text || !withinMaker(rt, maker, a)) return false;
      const extra = new D(a.positions.GATE).minus(book.state.owned.GATE).times(closing ? -1 : 1);
      if (extra.gt(0)) observed = D.max(observed, new D(book.state.job.makerFilled!).plus(extra));
      if (needsLookup()) { clearChase(); prefetch(); wake?.(); }
      return more();
    }
    function checkInterrupted(a: Account, before: Account['positions']) {
      requireCurrent(a, now());
      const { owned, job: curJob } = book.state;
      const sign = closing ? -1 : 1;
      const end = { ...owned };
      end.GATE = new D(orderBase.positions.GATE).plus(new D(maker.qty).times(sign)).toFixed();
      if (curJob?.ioc && curJob.ioc.venue === 'BINANCE') {
        end.BINANCE = new D(owned.BINANCE).minus(new D(curJob.ioc.qty).times(sign)).toFixed();
      }
      if (!betweenFills(a.positions, before, end)) throw conflict('跟踪时发现无法由本批成交解释的持仓');
      const gate = new D(a.positions.GATE).minus(orderBase.positions.GATE).times(sign);
      observed = D.max(observed, gate);
      if (needsLookup()) { clearChase(); prefetch(); wake?.(); }
    }
    function validateObserved(o: Order) {
      if (new D(o.filled).lt(observed)) throw conflict('原单成交尚不能解释 Gate 持仓变化');
    }
    function checkCancelRace(o: Order) {
      if (openRecovery && observed.isZero() && !book.evidence.pendingPositive && !trades().length &&
          !needsLookup() && fast?.supersededByCancel(o)) {
        sawSupersededOpen = true;
        // 不能先拿旧读发撤单，再把刚创建的撤单当作允许续挂的依据。
        if (!cancellation) {
          verified = undefined;
          lost();
        }
        throw new SupersededOpen();
      }
      if ((sawSupersededOpen || listedCancel) && (!o.terminal || o.status !== 'CANCELLED' || o.filled !== '0')) {
        readFailure('Gate 撤单复查', '原号未确认零成交撤单，与已见撤单回报不符');
      }
    }
    function checkInterruptedCancel(error: unknown) {
      if (!(error instanceof TerminalOpenOrdersError) || !openRecovery || !nativeWithdrawal ||
          !cancellation || !fast || !verified || verified.terminal || !observed.isZero() ||
          book.evidence.pendingPositive || trades().length || needsLookup() || error.openOrders.length !== 1) throw error;
      const [row] = error.openOrders, snapshot = error.riskSnapshot;
      if (!snapshot || snapshot.uid !== book.state.binding?.uid || snapshot.openOrders !== error.openOrders ||
          !completeOpenOrderList(error.openOrders) ||
          row.id !== verified.id || !fast.matchesCancelPush(row)) throw error;
      // Keep all risk/identity vetoes. The account cannot refresh a budget,
      // count as an empty list, or enter the settled-order retry path yet.
      fast.checkRest(snapshot);
      requireOwned(book.state, { ...snapshot, openOrders: [] }, now());
      listedCancel = row;
      auditTracking(snapshot, true);
    }
    // 推送与读取重叠只作废这次快照。活单的有效期由上次完整核仓决定，
    // 这里不延长。新增负债、余额不足和已收紧的额度仍立即撤单。
    let overlapReads = 0, overlapSince = 0, overlapFill = '0';
    function rereadLive(a: Account, moved?: Market) {
      const issue = makerBase(a)?.assetIssue, risk = fast?.restrict(a, true) ?? a;
      if (!auditAssets || !(moved ? !issue : issue?.overlap) || risk.openBlocked || !new D(risk.available).gt(0) ||
          !new D(a.available).gt(0) || withdrawing || withdrawalPending() ||
          !harmlessAssetOverlap(link?.assetFeed)) return false;
      const m = moved ?? link?.prices.snapshot(plan), { makerFilled } = book.state.job!, at = now();
      if (m) {
        const decision = evaluateMaker(adjustMarketCapacity(m), plan, at, { ...risk, positions: { ...book.state.owned }, openOrders: [] },
          maker.price, limit, new D(maker.qty).minus(makerFilled!).plus(gap(book.state)).toFixed(), job.startOwned ?? '0', pace(at));
        // 读取重叠时盘口变化仍由原有监控处理，这里只看风险。
        if (decision.action === 'withdraw' && (moved || decision.reason === 'risk')) return false;
      }
      if (overlapFill !== makerFilled) {
        overlapReads = 0;
        overlapFill = makerFilled!;
      }
      if (!overlapReads) overlapSince = at;
      if (overlapReads >= LIVE_REREAD_MAX || now() < overlapSince || now() - overlapSince >= LIVE_REREAD_MS) return false;
      overlapReads++;
      return true;
    }
    function withdrawalPending() {
      return stopBatch || draining || !!cancellation || rt.stopping() || !!fast?.pushFault || !!recoveryVeto ||
        book.evidence.pendingConflict || book.state.job?.pending?.text !== maker.text;
    }
    function auditTracking(a: Account, interrupted: boolean) {
      const missing = inspectAsset(a, '跟踪核仓');
      if (!missing) {
        if (interrupted) {
          overlapReads = 0;
          fast?.audit(a);
        }
        return true;
      }
      if (rereadLive(a)) return false;
      requestAccountCheck(verified?.id, missing);
      withdraw('risk');
      return true;
    }
    function interruptedReadFailure(error: unknown) {
      const failure = trackingFailure(error);
      const partial = error instanceof ReadFailure && error.transient && readVeto(error);
      if (auditAssets && partial && error instanceof ReadFailure && error.source === 'accounts' &&
          partial.onlyBalanceMissing && partial.positions && !Object.keys(partial.risks).length &&
          verified && !verified.terminal && !needsLookup() && !trades().length && !book.evidence.pendingPositive &&
          !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict && matched(book.state.owned, plan.short)) {
        try {
          fast!.checkPartialPositions(partial.positions);
          requestAccountCheck(verified.id, failure.message);
          withdraw('risk');
          return;
        } catch (cause) {
          noteFailure(failure.message);
          throw cause;
        }
      }
      noteFailure(failure.message);
      throw failure;
    }
    function startCancel(id: string) {
      if (sendingCancel || cancelInFlight) return;
      if (firstCancelAt === undefined) {
        firstCancelAt = now();
        if (fast?.beginCancel(maker.text, firstCancelAt)) prematureCancel = true;
      }
      sendingCancel = true;
      try {
        cancellation = cancelInFlight = rt.cancelMaker(maker, id).catch(error => {
          if (openRecovery && error instanceof CancelReplyError && error.reason === 'not-found') {
            missingCancelId = id;
          } else {
            recoveryVeto ||= error instanceof CancelReplyError ? cancelFailureReasons[error.reason] : '撤单回执异常';
          }
        }).finally(() => {
          cancelSettled++;
          cancelInFlight = undefined;
        });
      } finally { sendingCancel = false; }
    }
    const markDrain = (): DrainMark => ({ floor: requiredFill().toFixed(), trades: trades().length, settled: cancelSettled });
    const changed = (mark: DrainMark) => (more() && requiredFill().gt(mark.floor)) || trades().length > mark.trades;
    async function waitForFill(ms: number, mark?: DrainMark) {
      if (mark ? changed(mark) : needsLookup() || fast?.report('pending')?.terminal) return;
      // 撤单后的原号查证有独立退避，不能随挂单期限一起截断。
      if (!mark) {
        ms = Math.min(ms, deadline - now());
        if (ms <= 0) return;
      }
      try {
        const signal = new Promise<void>(resolve => {
          wake = () => {
            if (!mark || changed(mark)) resolve();
          };
        });
        const delay = ms ? Promise.all([rt.pause(ms), needsLookup() ? undefined : cancelInFlight]) : cancelInFlight;
        await Promise.race([signal, delay]);
      } finally { wake = undefined; }
    }
    // A venue cancellation can precede the place ACK or arrive while the
    // first lookup is in flight. Only pushes before our first DELETE count.
    function priorCancelAt() {
      if (!openRecovery || (!nativeWithdrawal && !fast?.pushFault?.late)) return;
      const at = fast?.zeroCancelAt(maker.text);
      if (sendingCancel || cancellation) return split ? at : undefined;
      if (at !== undefined) recoveryVeto ||= 'Gate 在主动撤单前已返回撤单终态';
      return at;
    }
    const withdraw = (reason: WithdrawKind = 'adverse') => {
      clearChase();
      if (!withdrawing) withdrawReason = reason;
      else if (withdrawReason === 'chase' && reason !== 'chase') withdrawReason = reason;
      withdrawing = true;
      wake?.();
      if (!draining && !cancellation && priorCancelAt() === undefined &&
          verified && !verified.terminal && book.state.job?.pending?.text === maker.text) {
        startCancel(verified.id);
      }
    };
    function lookupFailure(stage: 'Gate 挂单跟踪' | 'Gate 撤单期间补查' | 'Gate 撤单复查' | '对冲单核对', error: unknown) {
      const detail = error instanceof MissingOriginal ? '原号暂未查到' :
        error instanceof ReadFailure ? error.auth ? '原单查询鉴权失败' :
          error.transient ? '原单查询超时或连接异常' + (error.reason === 'http' ? '（HTTP 临时错误）' : '') : '原单读取失败' :
        error instanceof OrderEvidence ? '原单身份或回报字段异常' : '原单查询或回报核验异常';
      const e = book.evidence;
      const hedge = stage === '对冲单核对';
      const gateId = hedge ? verified?.id : e.pendingId;
      const live = hedge ? book.iocEvidence : e;
      if (auditAssets && !recoveryVeto && !missingCancelId && !disconnected &&
          (stage !== 'Gate 撤单复查' || firstCancelAt !== undefined) &&
          gateId && live?.pendingId && !live.pendingConflict && !live.pendingIdentityConflict &&
          !e.pendingConflict && !e.pendingIdentityConflict && !book.blocked &&
          (error instanceof MissingOriginal || (error instanceof ReadFailure && error.transient && !error.auth)) &&
          fast?.requestOrderCheck(gateId, stage + '时' + detail)) {
        if (!checking && fast.pushFault) {
          try { recordPush(fast.pushFault, '原单复查未完成', true); }
          catch { recoveryVeto = '原单复查记录写入失败'; }
        }
        return;
      }
      readFailure(stage, detail);
    }
    const lost = (stage: 'Gate 挂单跟踪' | 'Gate 撤单期间补查' = 'Gate 挂单跟踪', error?: unknown) => {
      lookupFailure(stage, error);
      if (recoveryVeto) disconnected = true;
      withdraw('lost');
    };

    const checkTicker = () => {
      if (!queuePricing || !link || closed || withdrawing || draining || stopBatch ||
          book.state.job?.pending?.text !== maker.text || requiredFill().gte(maker.qty)) return;
      const at = link.prices.adverseAt(plan, maker.price, orderBasis.short.at);
      if (at !== undefined) {
        adverseAt = at;
        nativeWithdrawal = true;
        // 回号或对冲期间也记住逆价。优先核清增量并对冲，余单只能按已核实的原号撤。
        if (!needsLookup() && !hedging && !book.state.job.ioc) withdraw('adverse');
      }
    };

    const evaluateLiveMarket = (fallbackMarket?: Market) => {
      if (!orderActive || closed || withdrawing || draining || stopBatch || rt.stopping() ||
          book.state.job?.status !== 'running' || book.state.job?.pending?.text !== maker.text) {
        clearChase();
        return;
      }
      const unfilled = new D(maker.qty).minus(requiredFill());
      if (!unfilled.gt(0)) { clearChase(); return; }
      if (needsLookup() || hedging || book.state.job.ioc) { clearChase(); return; }
      checkTicker();
      if (withdrawing) return;
      const curGap = gap(book.state);
      const rem = new D(maker.qty).minus(book.state.job.makerFilled!).plus(curGap);
      if (!rem.minus(curGap).gt(0)) { clearChase(); return; }
      const liveMarket = link?.prices.snapshot(plan) ?? fallbackMarket;
      if (!liveMarket) { clearChase(); return; }
      const trackAccount = fast?.trackingAccount(now());
      if (!trackAccount) { clearChase(); return; }
      const at = now();
      const decision = evaluateMaker(adjustMarketCapacity(liveMarket), plan, at, trackAccount, maker.price, limit, rem.toFixed(), job.startOwned ?? '0', pace(at));
      if (decision.action === 'hold') {
        clearChase();
        return;
      }
      if (decision.action === 'withdraw') {
        withdraw(decision.reason === 'risk' ? 'risk' : 'adverse');
        return;
      }
      // 有利/跟随追价：成交与对冲绝对优先，且须等待 orderId 确认、最小驻留与防抖。
      if (needsLookup() || curGap.gt(0) || book.state.job.ioc || hedging || !verified ||
          ordersPlaced >= MAKER_MAX_ORDERS_PER_BATCH || now() >= batchDeadline) {
        clearChase();
        return;
      }
      const t = now();
      if (chaseSince === undefined) chaseSince = t;
      const readyAt = Math.max(
        placedAt + MAKER_CHASE_COOLDOWN_MS,
        lastChaseAt + MAKER_CHASE_COOLDOWN_MS,
        chaseSince + MAKER_CHASE_DEBOUNCE_MS,
      );
      const waitMs = readyAt - t;
      if (waitMs <= 0) {
        lastChaseAt = t;
        withdraw('chase');
      } else if (!chaseTimer) {
        chaseTimer = setTimeout(() => {
          chaseTimer = undefined;
          evaluateLiveMarket(fallbackMarket);
        }, waitMs);
      }
    };

    activeNotify = (data: unknown, trade: boolean) => {
      if (closed) return;
      try {
        const revision = book.revision;
        capturePush(book, data, trade);
        if (revision !== book.revision || needsLookup()) {
          clearChase();
          prefetch();
          wake?.();
        }
      } catch { lost(); }
    };
    activeFastSignal = () => {
      const position = fast?.gatePosition();
      if (position && book.state.job?.pending?.text === maker.text) {
        const increment = new D(position).minus(orderBase.positions.GATE).times(closing ? -1 : 1);
        observed = D.max(observed, increment);
      }
      if (needsLookup()) { clearChase(); prefetch(); }
      if (needsLookup() || fast?.report('pending')?.terminal || book.evidence.pendingConflict) wake?.();
      else queueMicrotask(() => evaluateLiveMarket());
    };
    activeWithdraw = withdraw;
    activeEvaluate = evaluateLiveMarket;
    // 每张单跟随当前连接订阅，重连后的挂单也能接收信号。
    const unsubTicker = queuePricing ? link?.prices.onTicker(checkTicker) : undefined;
    activeClearChase = clearChase;

    const monitor = (periodic = false) => {
      const s = book.state;
      if (s.job?.pending?.text !== maker.text) return;
      const e = book.evidence;
      if (needsLookup() && wake) { clearChase(); prefetch(); wake(); }
      if (new D(e.pendingFill).gt(s.job.makerFilled!) || hedgeable()) exposedAt ??= now();
      if (stopBatch || rt.stopping() || s.job.status !== 'running') withdraw('stop');
      else if (e.pendingConflict || book.iocEvidence?.pendingConflict) withdraw('risk');
      else if (now() >= deadline) withdraw('ttl');
      else if (now() >= expires || now() < s.pendingAt!) withdraw('adverse');
      else if ((exposedAt !== undefined && now() - exposedAt >= MAKER_DUST_MS) ||
          (dust && now() - dust.at >= MAKER_DUST_HOLD_MS)) withdraw('dust');
      // 静盘补评只由定时器触发。成交循环调用 monitor 时只做既有保护，不在发对冲前评估追价。
      else if (periodic && queuePricing && !catchUp && orderActive && !withdrawing && !hedging &&
          exposedAt === undefined && !s.job.ioc && !needsLookup() && pace(now())?.catchUp) evaluateLiveMarket();
    };
    const watchdog = setInterval(() => monitor(true), 100);
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const identified = (o: Order) => {
      checkCancelRace(o);
      verified = o;
      if (withdrawing) withdraw(withdrawReason);
      validateObserved(o);
      fast?.credit(o);
      if (!withdrawing) evaluateLiveMarket();
    };

    let hedgeRechecks = 0;
    let partialRead: { at: number; reason: string } | undefined;
    let recovering: Order | undefined;
    let nextSliceRead = false;
    let retry: PushFault | undefined;
    function finishHedgeRead(result: string, open = false) {
      const entry = retry;
      if (!entry || book.blocked || book.state.job?.id !== job.id) return;
      book.update(s => {
        const note = s.job!.pushChecks?.find(c => c.at === entry.at && c.reason === entry.reason);
        if (note) note.result = result;
      });
      if (!open) retry = undefined;
    }
    // A retained FILLED report already credits the whole maker. A later trade
    // can corroborate it, never add quantity or clear the pending identity.
    // Re-evaluate on every check, including the final dispatch guard. Leave
    // checkedTrades untouched for the normal post-hedge settlement barrier.
    function requireCoveredTrades(s: Ledger) {
      const gate = fast?.report('pending');
      if (!auditAssets || recovering || more() || !gate?.terminal || gate.status !== 'FILLED' ||
          gate.id !== s.pendingId || !gate.average || !new D(gate.filled).eq(maker.qty) ||
          !s.inBatch || !s.pendingAt || s.pendingOrderRegressed || s.job?.hedgeCheck || now() >= batchDeadline ||
          (s.iocEvidence && !s.job?.ioc) || (s.pendingOrderAvg && !new D(s.pendingOrderAvg).eq(gate.average) &&
            comparisonReport(gate, s).average !== s.pendingOrderAvg) ||
          repeatedId || prematureCancel || cancelInFlight || link?.version !== linkVersion ||
          !fast?.canRecheckHedge(gate.id)) {
        throw conflict('对冲补读期间新增成交尚未由同号满成终态核清');
      }
      verifiedHedgeGroup(gate);
      fast.requireFillTrades(gate, s.pendingAt);
    }
    function requireHedgeRecheck(sending?: string) {
      requireWindow();
      const s = book.state;
      const unsafe = recovering ? disconnected || rt.stopping() || recoveryVeto || missingCancelId ||
        !fast?.canRecheckHedge(recovering.id) || repeatedId || prematureCancel || cancelInFlight ||
        !s.inBatch || s.job?.pending || s.orderEvidence || (!sending && s.iocEvidence) || s.job?.hedgeCheck ||
        link?.version !== linkVersion || now() >= batchDeadline : interrupted();
      if (exposedAt === undefined || now() < exposedAt || now() - exposedAt >= 10_000) {
        throw conflict('对冲核仓复查超出十秒即时对冲窗口或时钟异常');
      }
      if (s.pendingConflict || s.pendingIdentityConflict || s.pendingReads || trackingError || book.blocked) {
        throw conflict('对冲核仓复查期间原单证据冲突、读取未结束或账本不可用');
      }
      if (unsafe || stopBatch || s.job?.id !== job.id || s.job.status !== 'running' || s.job.stopRequested ||
          (s.job.ioc && s.job.ioc.text !== sending) || s.job.pendingHedge || s.rebalance?.pending ||
          !link || link !== rt.link || link.binding !== s.bindingVersion || link.ws.uid !== s.binding?.uid) {
        throw conflict('对冲核仓复查期间任务、连接或专户状态已变化');
      }
      // Missing transaction IDs leave the trade count unchanged.
      fast?.guard(true);
      // The last fill can win the cancellation race. Keep checking the
      // settled maker's earlier cumulative fills throughout the repair.
      if (recovering) fast!.requireFillTrades(recovering, placedAt);
      if (needsLookup()) {
        requireCoveredTrades(s);
        return true;
      }
      // A first trade can also be delayed until after this maker settles.
      if (!recovering && verified?.terminal && verified.status === 'FILLED') {
        fast?.requireFillTrades(verified, s.pendingAt ?? placedAt);
      }
      return false;
    }

    function verifiedHedgeGroup(gate: Order) {
      const current = book.state.job!;
      const hedges = [...settledInBatch.values()].map(s => s.order).filter(o => iocBatch(o.text) === batch);
      const paired = hedges.reduce((sum, o) => sum.plus(o.filled), new D(0));
      const delta = new D(gate.filled).minus(paired);
      if (!sameMaker(maker, gate, gate.id) || !gate.terminal || !cleanMakerReport(gate) ||
          (gate.status !== 'CANCELLED' && gate.status !== 'FILLED') || !gate.average ||
          !new D(gate.filled).eq(current.makerFilled!) || new D(gate.filled).gt(maker.qty) ||
          (gate.status === 'CANCELLED' && new D(gate.filled).eq(maker.qty)) ||
          settledInBatch.get(gate.id)?.order !== gate || !delta.gt(0) || !delta.eq(gap(book.state)) ||
          !new D(orderBase.positions.GATE).plus(gate.filled).eq(book.state.owned.GATE) ||
          !new D(orderBase.positions.BINANCE).minus(paired).eq(book.state.owned.BINANCE) ||
          !new D(job.startOwned ?? '0').plus(current.done).eq(new D(book.state.owned.BINANCE).neg()) ||
          new D(current.done).plus(delta).gt(plan.qty) || new D(current.done).plus(delta).minus(batchStartDone).gt(batchTarget) ||
          hedges.some(o => !cleanMakerReport(o) || !o.terminal || o.status !== 'FILLED' || !new D(o.qty).eq(o.filled) ||
            !isMarketOrder(o) || o.venue !== 'BINANCE' || o.side !== 'SELL' || o.reduceOnly)) {
        throw conflict('对冲复查时原单、已对冲明细与剩余敞口不一致');
      }
      return [gate, ...hedges];
    }

    async function recoverPartial(gate: Order, entry: { at: number; reason: string }) {
      recovering = gate;
      requireHedgeRecheck();
      if ((cancellation && (!draining || !cancelSettled || firstCancelAt === undefined)) ||
          (gate.status === 'CANCELLED' && firstCancelAt !== undefined && gate.at < firstCancelAt - 1000)) {
        throw conflict('部分成交复查时撤单时序未核清');
      }
      const group = verifiedHedgeGroup(gate);
      if (group.length > 6) throw conflict('部分成交的同组对冲笔数较多，请手动核对原单');
      await verifySettledReports(api, group);
      requireHedgeRecheck();
      await link!.prices.read(market, plan, false, true);
      requireHedgeRecheck();
      // Share the two-read allowance and the original exposure clock. Never
      // use reserved funds or a quote prefetched before the cancellation.
      prefetched = undefined;
      retry = entry;
      book.update(s => logCheck(s.job!, entry.at, entry.reason, '部分成交已核清原号，补读全户保证金'));
      await hedge();
      if (!gap(book.state).isZero()) throw conflict('部分成交复查后仍有未配对数量，请核对残腿');
      // The new market fills must pass the same group and account audit as
      // an interrupted maker before any further opening, even without WS lag.
      if (recoveryVeto || repeatedId || !fast?.canRecheckHedge(gate.id) ||
          (!fast.pushFault && !fast.requestAccountCheck(gate.id, '部分成交补齐后复查同组原号'))) {
        throw conflict('部分成交补齐后委托或专户状态异常，禁止续挂');
      }
      repairedPartial = true;
      book.update(s => logCheck(s.job!, now(), '部分成交复查通过',
        'Gate 累计成交 ' + gate.filled + ' 股，已按未对冲差额补齐，正在核实整组委托'));
    }
    async function readPositions(advanced?: (a: Account) => boolean) {
      for (let attempt = 0; attempt < (auditAssets ? HEDGE_RECHECK_MAX + 1 : 3); attempt++) {
        let version = fast?.revision;
        // liveAccount 返回的是去掉本单后的副本。持仓身份只从同次读取的原始对象取得。
        let basis: Account | undefined;
        let missing = '';
        if (retry || recovering) requireHedgeRecheck();
        const a = await confirmedAccount(
          rt,
          maker,
          previous,
          advanced,
          (acc, readStart) => {
            basis = acc;
            fast?.checkRest(acc, readStart);
            const position = positionProof(acc, orderBase.positions, maker);
            if (recovering && !fast?.canRecheckHedge(recovering.id, acc, position === 'prefix')) {
              throw conflict('部分成交复查时专户风险或持仓身份未核实');
            }
            if (hedgeRechecks && (acc.openOrders.length || !completeOpenOrderList(acc.openOrders))) {
              throw conflict('对冲补读未核实完整空挂单列表');
            }
            if (hedgeRechecks && position === 'advance') throw conflict('对冲补读时实仓超出已确认的原单成交');
            const lagging = position === 'old-time' || position === 'prefix';
            const assetIssue = inspectAsset(acc, '对冲核仓');
            if (auditAssets && acc.openBlocked) throw conflict(acc.openBlocked);
            if (assetIssue && !hedgeRechecks && !recovering && position !== 'advance' &&
                new D(book.state.job!.makerFilled!).lt(maker.qty) && rereadLive(acc)) {
              version = fast?.revision;
              return 'refresh-assets';
            }
            overlapReads = 0;
            if (lagging && !assetIssue && !hedgeRechecks && !recovering &&
                book.state.job?.pending?.text === maker.text && new D(book.state.job.makerFilled!).lt(maker.qty)) {
              // Start withdrawal immediately. The live-order loop retains
              // the ID and handles cancellation races during position lag.
              if (!withdrawing) withdraw('risk');
              return 'refresh-positions';
            }
            const issue = assetIssue ?? (lagging ? '对冲核仓时持仓更新时间早于已确认成交或缺失' : undefined);
            if (issue) {
              // liveAccount has proved the only possible live row is this
              // maker. This snapshot may veto a retry, never authorize one.
              const partial = new D(book.state.job!.makerFilled!).lt(maker.qty);
              if (acc.openBlocked || (acc.openOrders.length && !partial)) throw conflict(issue);
              const snapshot = { ...acc, openOrders: [] };
              if (position === 'prefix' && completeOpenOrderList(acc.openOrders)) {
                if (partial && !recovering) throw new DrainBeforeHedge(issue);
                return 'refresh-positions';
              }
              if (!partial || !observeAccount(snapshot)) requireOwned(book.state, snapshot, now());
              missing = issue;
            }
            return position ? 'verify' : undefined;
          },
          marketHedge && fast ? orderBase.positions : undefined,
          settledInBatch,
          () => {
            // Count actual account reads, including internal lag retries
            // and a new invocation after the quote invalidates the result.
            if (recovering) {
              requireHedgeRecheck();
              if (nextSliceRead) nextSliceRead = false;
              else if (hedgeRechecks >= HEDGE_RECHECK_MAX) throw conflict('部分成交对冲前账户补读已达上限');
              else hedgeRechecks++;
            }
            return fast?.debitCount;
          },
          !!recovering,
          undefined,
          batchReadCheck,
        ).catch(error => {
          const partial = error instanceof ReadFailure && error.transient && readVeto(error);
          if (!auditAssets || !partial || !partial.onlyBalanceMissing || !partial.positions || Object.keys(partial.risks).length) throw error;
          fast!.checkPartialPositions(partial.positions);
          missing = '对冲核仓时，' + executionReason(error, '账户读取异常');
        });
        if (missing || !a) {
          const reason = missing || '对冲核仓缺少账户现场';
          // Never wait with a live maker tail. A partial must pass through
          // the existing cancel and terminal barrier before another read.
          const current = book.state.job!;
          if (auditAssets && !recovering && !hedgeRechecks && new D(current.makerFilled!).gt(0) &&
              new D(current.makerFilled!).lt(maker.qty) && !current.ioc && gap(book.state).gt(0)) {
            throw new DrainBeforeHedge(reason);
          }
          const gate = current.lastOrders.find(o => o.text === maker.text);
          const settled = gate && settledInBatch.get(gate.id);
          const confirmed = current.pending ? book.evidence.pendingId && current.pending.text === maker.text :
            gate && settled && gate.terminal && gate.status === 'FILLED' && sameMaker(maker, gate, gate.id) &&
            new D(gate.filled).eq(maker.qty) && matchesSettledOpenOrder(gate, settled, now());
          if (!auditAssets || hedgeRechecks >= HEDGE_RECHECK_MAX ||
              (!recovering && (!confirmed || !new D(current.makerFilled!).eq(maker.qty)))) {
            noteFailure(retry?.reason ?? reason);
            throw conflict(reason);
          }
          requireHedgeRecheck();
          const nextCheck = recovering ? hedgeRechecks + 1 : ++hedgeRechecks;
          const progress = '对冲前第 ' + nextCheck + ' 次补读全户保证金';
          if (retry?.reason === reason) finishHedgeRead(progress, true);
          else {
            finishHedgeRead('对冲前补读未通过，' + reason);
            retry = { at: now(), reason };
            book.update(s => logCheck(s.job!, retry!.at, reason, progress));
          }
          await rt.pause(Math.max(50 * Math.min(nextCheck, 4), Math.min(api.readBackoff?.() ?? 0, 2000)));
          continue;
        }
        if (retry) {
          const covered = requireHedgeRecheck();
          if (version === fast?.revision) finishHedgeRead(covered
            ? '对冲前账户补读通过，满成逐笔与原单相符，重新核对额度和剩余成交'
            : '对冲前账户补读通过，重新核对额度和剩余成交');
        }
        if (version === fast?.revision || more()) return { a, version, basis };
        if (attempt >= 2) await rt.pause(50);
      }
      throw conflict('账户读取期间专户持续变化，请核对归属');
    }

    async function hedge() {
      if (partialRead && !recovering) return;
      hedging = true;
      clearChase();
      try {
        const maxSlices = marketHedge ? 8 : 1;
        for (let slice = 0; slice < maxSlices; slice++) {
          const delta = gap(book.state);
          if (delta.isZero()) {
            dust = undefined;
            if (!needsLookup()) { exposedAt = undefined; prefetched = undefined; }
            return;
          }
          if (delta.lt(0) || delta.gt(maker.qty) || book.state.job?.ioc) throw conflict('对冲进度异常，未追加委托');
          if (dust && delta.eq(dust.qty)) {
            // 数量不变时价格上涨也可能越过最低名义额，仍按最新盘口重算。
            const current = link?.prices.hedge(plan);
            if (!current || belowHedgeMinimum(current, plan, delta.toFixed())) {
              if (!needsLookup()) exposedAt = undefined;
              return;
            }
            dust = undefined;
          }
          exposedAt ??= now();
          const early = slice === 0 ? prefetched : undefined;
          if (slice === 0) prefetched = undefined;
          const confirmed = book.state.job!.makerFilled!;
          const usable = early && (early.tradeQty
            ? new D(confirmed).minus(early.filled).eq(early.tradeQty)
            : early.filled === confirmed) && now() >= early.at && now() - early.at < MAKER_DUST_MS;
          async function getQuote() {
            if (!early || !usable) return readShort();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const expiry = new Promise<null>(resolve => {
                timer = setTimeout(() => resolve(null), early.at + MAKER_DUST_MS - now());
              });
              return await Promise.race([early.quote, expiry]);
            } finally { clearTimeout(timer); }
          }
          let ready = link?.prices.hedge(plan);
          // 深度已不足覆盖整笔待对冲量且保护信息（maxMarket/开仓容量）到达刷新窗时，先刷新最新保护规则再拆单。
          if (marketHedge && ready && link?.prices.needsProtection(plan)) {
            const probeQty = marketHedgeSize(ready, plan, delta.toFixed());
            if (probeQty === '0' || new D(probeQty).lt(delta) || checkMarketHedge(ready, plan, now(), probeQty).length > 0) {
              const refreshed = await link.prices.read(market, plan).catch(() => undefined);
              if (more()) return;
              if (refreshed) ready = link.prices.hedge(plan) ?? refreshed.short;
            }
          }
          // 零头不会发单，不必先核仓。核仓改由定时跟踪完成。
          if (auditAssets && marketHedge && !recovering && ready && belowHedgeMinimum(ready, plan, delta.toFixed())) {
            dust = { qty: delta.toFixed(), at: dust?.at ?? now() };
            if (!needsLookup()) exposedAt = undefined;
            return;
          }
          const readAccount = () => readPositions(observeAccount);
          const reserved = !recovering && marketHedge && ready && !fast?.account() ? fast?.dispatch() : undefined;
          const snapshot = () => fast && !recovering ? fast.waitAccount(more).then(a => a || more() ? undefined : readAccount()) : readAccount();
          const [quote, checked] = reserved ? [ready, undefined] : await Promise.all([ready ?? getQuote(), snapshot()]);
          if (more()) return;
          let q = link?.prices.hedge(plan) ?? (ready || !quote || (usable && (now() < early.at || now() - early.at >= MAKER_DUST_MS ||
            quote.at < early.at || !freshHedgeQuote(quote, plan, now())))
            ? await readShort() : quote);
          if (more()) return;
          const verifiedAccount = checked ? (checked.version === fast?.revision ? checked.a : undefined) : recovering ? undefined : fast?.account();
          let latest = reserved ? { a: undefined, version: fast?.revision, basis: undefined } :
            verifiedAccount ? { a: verifiedAccount, version: fast?.revision, basis: checked?.basis } : await readAccount();
          if (more()) return;
          q = link?.prices.hedge(plan) ?? q;
          const origin = q;
          if (link && q.at <= usedAt && usedDepth.gt(0)) {
            let left = usedDepth;
            const side = closing ? 'asks' : 'bids';
            const levels: Quote['bids'] = [];
            for (const [px, size] of q[side]) {
              const consumed = D.min(left, size);
              left = left.minus(consumed);
              if (consumed.lt(size)) levels.push([px, new D(size).minus(consumed).toFixed()]);
            }
            if (!levels.length) throw conflict((marketHedge ? '上笔市价对冲' : '上笔 IOC') + '已用尽该帧深度，请核对残腿');
            q = { ...q, [side]: levels, [closing ? 'ask' : 'bid']: levels[0][0] };
          } else usedDepth = new D(0);
          const bound = marketHedge ? null : makerHedgeLimit(q, plan, maker.price, limit!);
          if (q.capacityAt > shortCapacityUpdated) shortCapacityUsed = new D(0);
          const qty = marketHedge ? marketHedgeSize(q, plan, delta.toFixed()) : hedgeSize(q, plan, delta.toFixed(), bound!);
          if (qty === '0') {
            if (auditAssets && !recovering && belowHedgeMinimum(q, plan, delta.toFixed())) {
              dust = { qty: delta.toFixed(), at: dust?.at ?? now() };
              if (!needsLookup()) exposedAt = undefined;
            }
            return;
          }
          if (reserved && !closing && !reserved.openBlocked) {
            const need = marketHedgeDebit(q, plan, reserved, qty, q.bid);
            if (need && new D(reserved.available).lt(need)) {
              latest = await readAccount();
              if (more()) return;
            }
          }
          const actual = latest.a && (fast?.restrict(latest.a) ?? latest.a);
          const risk = actual ?? reserved;
          if (!risk) throw conflict('缺少本批对冲账户授权');
          const capPrice = marketHedge ? q.bid! : bound!;
          // 上一笔实际发送前的全户快照不能否决本次新增成交，同毫秒也按快照区分。
          const priorRead = beforeDispatch;
          const guardHedge = () => {
            const full = rt.latestAccount?.();
            if (!latest.basis && fast && full && full !== priorRead) {
              const reason = fast.privatePositionConflict(full);
              if (reason) {
                stopKoruPlan(book, reason, now());
                throw conflict(reason);
              }
            }
            if (trackingError) throw trackingError;
            if (hedgeRechecks) requireHedgeRecheck(hedgeIntent.text);
            if (recovering) verifiedHedgeGroup(recovering);
            const gate = final ?? verified;
            if (auditAssets && gate && new D(gate.filled).gt(0)) {
              fast!.requireFillTrades(gate, book.state.pendingAt ?? placedAt);
            }
            fast?.guard();
            if (latest.version !== fast?.revision) throw conflict('对冲临发前专户状态已变化');
            if (market.isBookCurrent?.(origin) === false) throw conflict('对冲条件已变化');
            link?.prices.guard(origin);
            const dispatchRisk = actual ?? fast?.dispatch();
            if (actual) requireOwned(book.state, actual, now());
            if (!dispatchRisk) throw conflict('本批市价对冲授权已失效');
            if (rt.stopping() || book.state.job?.id !== job.id || book.evidence.pendingConflict || book.evidence.pendingReads ||
                now() < exposedAt! || now() - exposedAt! >= 10_000 || !gap(book.state).eq(delta)) {
              throw conflict('即时对冲窗口或委托证据已失效');
            }
            const errors = marketHedge
              ? checkMarketHedge(q, plan, now(), qty, dispatchRisk)
              : checkHedge(q, plan, now(), qty, bound!, actual);
            if (errors.length) throw conflict(errors[0]);
            if (!closing && q.capacity !== null && shortCapacityUsed.plus(new D(qty).times(D.max(q.mark!, q.bid!, capPrice))).gt(q.capacity)) {
              throw conflict('空腿本批可用开仓容量不足');
            }
            beforeDispatch = full;
          };
          previous = book.state.owned;
          lastPrevious = previous;
          const hedgeIntent: Intent = marketHedge
            ? {
              venue: plan.short, orderType: 'MARKET', tif: 'IOC',
              text: 'koru-i-' + batch + '-' + randomBytes(8).toString('hex'),
              price: '', qty, side: closing ? 'BUY' : 'SELL', reduceOnly: closing,
            }
            : {
              venue: plan.short, tif: 'IOC',
              text: 'koru-i-' + batch + '-' + randomBytes(8).toString('hex'),
              price: bound!, qty, side: closing ? 'BUY' : 'SELL', reduceOnly: closing,
            };
          hedgeIntent.fillTick = q.rule?.tick;
          const hedgeSentAt = now();
          const ack = await send(rt, 'ioc', hedgeIntent, guardHedge, false, undefined, latest.basis, fast?.verifiedGateIdentity);
          if (!ack) recoveryVeto ||= '对冲写入回执不明';
          const confirmedIoc = ack && fast ? await fast.waitReport('ioc', 65) : undefined;
          const result = await finishOrder(rt, 'ioc', false, undefined, confirmedIoc, recordSettled,
            error => lookupFailure('对冲单核对', error));
          if (fast?.pushFault && !withdrawing) withdraw('risk');
          fast?.credit(result);
          if (!new D(result.filled).eq(qty)) {
            throw conflict((marketHedge ? '市价对冲' : 'IOC') + ' 未足额成交，已停止追单，请核对残腿');
          }
          if (auditAssets) fast!.requireFillTrades(result, hedgeSentAt);
          usedDepth = usedDepth.plus(qty);
          usedAt = Math.max(q.at, result.at, usedAt);
          if (!closing) {
            if (marketHedge) fast?.debit(q, risk, result);
            shortCapacityUsed = shortCapacityUsed.plus(new D(qty).times(D.max(q.mark!, q.bid!, capPrice, result.average ?? capPrice)));
            shortCapacityUpdated = now();
          }
          dust = undefined;
          if (gap(book.state).isZero()) {
            if (!needsLookup()) exposedAt = undefined;
            return;
          }
          // A fully settled slice changes actual positions. Its successor
          // gets one initial read, never a new allowance for retries.
          if (recovering) nextSliceRead = true;
          if (rt.stopping() || more()) return;
        }
      } catch (error) {
        if (!(error instanceof DrainBeforeHedge)) throw error;
        partialRead = { at: now(), reason: error.message };
        if (book.state.job?.pending) withdraw('risk');
      } finally {
        hedging = false;
      }
    }

    let final: Order | undefined;
    try {
      // 逐子单预留 L205 开仓配额（单挂上限 45s < 60s 配额有效期），避免批内追价跨 60s 静默失效。
      if (!closing && rt.checkL205BeforeOpen) {
        if (continuingBatch) rt.priceRisk?.(orderPricing, orderBasis, fast ? fast.restrict(orderBase) : orderBase);
        const est = Number(new D(maker.qty).times(maker.price).toFixed(2));
        try {
          const fn = rt.checkL205BeforeOpen(plan, Number.isFinite(est) && est > 0 ? est : null);
          if (typeof fn === 'function') releaseOrderL205 = fn;
        } catch (error) {
          throw new PauseMaker(error instanceof ContractError ? error.message : '账户占用或开仓额度受限，已暂停');
        }
      }
      fast?.beginOrder(maker, orderBasis);
      placedAt = now();
      // 首单、普通续挂和恢复单共用同一批界。下单意图落盘前、WS/REST 临发时都要复查。
      deadline = Math.min(placedAt + MAKER_TTL_MS, batchDeadline);
      deadlineTimer = setTimeout(monitor, Math.max(0, deadline - now()));
      const ack = await send(rt, 'pending', maker, () => {
        orderGuard();
        beforeDispatch = rt.latestAccount?.();
        if (now() >= batchDeadline) throw new PauseMaker('已到本批时限，未追加挂单');
        if (stopBatch || withdrawing || now() >= deadline) {
          throw continuingBatch ? new PauseMaker('私有连接或挂单授权失效') : conflict('私有连接或挂单授权失效');
        }
      }, continuingBatch, split ? () => observed.gt(0) : undefined, orderBase);
      ordersPlaced++;
      firstPlacedAt ??= placedAt;
      lastPlacedAt = placedAt;
      placeHistory.push(placedAt);
      if (!ack) {
        recoveryVeto ||= '挂单写入回执不明';
        fast?.invalidate();
      }
      const trackCadence = link ? MAKER_ACCOUNT_REFRESH_MS : 1000;
      nextTrack = now() + trackCadence;
      orderActive = true;
      evaluateLiveMarket();

      let fetched: Order | undefined;
      let laggingTrackReads = 0;
      for (let round = 0; round < 600; round++) {
        let terminalPush: Order | undefined;
        const checkedAt = now();
        if (gap(book.state).isZero()) { previous = book.state.owned; lastPrevious = previous; }
        monitor();
        prefetch();
        if (trackingError) throw trackingError;
        if (withdrawing) {
          // 原生一档可能在核仓途中先触发撤单。只按已核实的累计成交对冲，
          // 保留原号直至慢读审计结束，再走撤后查单和结清屏障。
          let lastLookup: DrainMark | undefined;
          while (nativeWithdrawal && pendingTrack && fast && !trackingError && !rt.stopping()) {
            let pushed = more() ? fast.report('pending') : undefined;
            // 部成紧跟撤单终态时推送不能直接入账。按原号并行查证，每次新证据最多查一次。
            if (!pushed && needsLookup() && (!lastLookup || changed(lastLookup))) {
              lastLookup = markDrain();
              // 仍先核实成交与对冲，分批开仓的临时查询故障须再通过原号复查。
              try { pushed = await lookupOrder(rt, 'pending'); } catch (error) { lost('Gate 撤单期间补查', error); }
              if (trackingError || rt.stopping()) break;
            }
            if (!pushed || new D(pushed.filled).lt(requiredFill()) || !link?.prices.hedge(plan)) {
              try {
                await Promise.race([pendingTrack, new Promise<void>(resolve => { wake = resolve; })]);
              } finally { wake = undefined; }
              continue;
            }
            checkedTrades = trades().length;
            const report = await readOrder(rt, 'pending', identified, pushed, () => true, true, recordSettled);
            recordGateCapacity(report.filled, report.average);
            if (!trackingError && !rt.stopping()) await hedge();
          }
          await pendingTrack;
          if (trackingError) throw trackingError;
          draining = true;
          clearChase();
          const failures: unknown[] = [];
          final = await finishOrder(rt, 'pending', !!cancellation, {
            readCheck: batchReadCheck,
            cancel: startCancel, inFlight: () => cancelInFlight, needsLookup, wait: waitForFill,
            inspectFallback(snapshot, error) {
              // A list can identify a live order for defensive cancellation.
              // It cannot silently replace a second failed detail request.
              if (!auditAssets) return;
              try {
                if (!snapshot) throw error;
                fast!.checkRest(snapshot);
                fast!.audit(snapshot);
                if (snapshot.openOrders.length !== 1 || !completeOpenOrderList(snapshot.openOrders) ||
                    !sameMaker(maker, snapshot.openOrders[0], book.evidence.pendingId)) {
                  throw conflict('撤单备用查询未确认唯一原单');
                }
                link?.inspectList?.(snapshot.openOrders, false, snapshot);
                requireOwned(book.state, { ...snapshot, openOrders: [] }, now());
              } catch (cause) {
                recoveryVeto += (recoveryVeto ? '，' : '') + '撤单备用查询时，' + executionReason(cause, '专户快照无效');
              }
            },
            validate(o) {
              checkCancelRace(o);
              validateObserved(o);
              if (partialRead && fast?.terminalDispute === 'pending') {
                watchEvidence(book)?.record([{ conflict: true }]);
                throw conflict('部分成交撤余期间原单终态不一致');
              }
              // An older identical cancellation may only consume a lookup.
              // Wait for the original ID to catch up before credit or hedge.
              if (fast?.laggingCancelCopy(o)) throw new SupersededOpen();
              verified = o;
              fast?.credit(o);
            },
            validateLagging(o) {
              if (fast?.hasNewerCancel(o)) throw conflict('Gate 撤单终态后出现更新的活单');
              checkCancelRace(o);
            },
            pushed: () => more() ? fast?.report('pending') : undefined,
            mark: markDrain, changed, settled: () => cancelSettled,
            async onLive(tradeCount) {
              checkedTrades = tradeCount;
              recordGateCapacity(book.state.job?.makerFilled ?? '0', verified?.average);
              if (failures.length) return;
              if (hedgeable()) exposedAt ??= checkedAt;
              try { await hedge(); } catch (error) { failures.push(error); }
            },
          }, undefined, recordSettled, error => lookupFailure('Gate 撤单复查', error), priorCancelAt);
          if (failures.length) throw failures[0];
        } else {
          try {
            if (!fetched && fast) {
              const wait = !round || needsLookup() ? Math.min(65, Math.max(0, deadline - now())) : 0;
              const pushed = await fast.waitReport('pending', wait);
              if (pushed && new D(pushed.filled).gte(requiredFill()) &&
                  (pushed.terminal || more() || now() - pushed.at < 1500)) {
                fetched = pushed;
                checkedTrades = trades().length;
                if (pushed.terminal) terminalPush = pushed;
              }
            }
            if (!fetched && pendingTrack) await pendingTrack;
            if (trackingError) throw trackingError;
            if (!fetched && observed.gt(book.state.job!.makerFilled!)) {
              checkedTrades = trades().length;
              fetched = await lookupOrder(rt, 'pending');
            }
            const e = book.evidence;
            const fetchedFullFill = Boolean(fetched && fetched.terminal && fetched.status === 'FILLED' && new D(fetched.filled).eq(maker.qty));
            const staleTime = Boolean(fetched && fetched.at < e.pendingUpdate &&
              (!fetchedFullFill || e.pendingUpdate - fetched.at > FULL_FILL_TIME_SKEW_MS));
            if (fetched && !e.pendingConflict && sameMaker(maker, fetched, e.pendingId) &&
                (new D(fetched.filled).lt(requiredFill()) || staleTime || trades().length > checkedTrades)) {
              fetched = undefined;
              terminalPush = undefined;
              prefetched = undefined;
              prefetch();
            }
            const prevCheckedTrades = checkedTrades;
            if (!fetched) {
              if (pendingTrack) await pendingTrack;
              if (trackingError) throw trackingError;
              checkedTrades = trades().length;
            }
            let sawLaggingTrack = false;
            const report = await readOrder(rt, 'pending', identified, fetched, () => !!cancellation || !!terminalPush,
              !!terminalPush, recordSettled, o => {
                if (fast?.hasNewerCancel(o)) throw conflict('Gate 撤单终态后出现更新的活单');
                checkCancelRace(o);
                sawLaggingTrack = true;
                if (!verified) verified = o;
                if (withdrawing) withdraw(withdrawReason);
              });
            if (sawLaggingTrack) {
              checkedTrades = prevCheckedTrades;
              if (++laggingTrackReads >= 5 && !withdrawing) withdraw('adverse');
              else if (!withdrawing) await waitForFill(80);
              continue;
            }
            laggingTrackReads = 0;
            recordGateCapacity(report.filled, report.average);
            if (report.terminal) final = report;
          } catch (error) {
            if (!(error instanceof SupersededOpen)) lost('Gate 挂单跟踪', error);
            continue;
          } finally { fetched = undefined; }
        }
        if (hedgeable()) exposedAt ??= checkedAt;
        monitor();
        const hadGap = gap(book.state).gt(0);
        if (!rt.stopping()) await hedge();
        if (nativeWithdrawal && !withdrawing && !needsLookup() && requiredFill().lt(maker.qty)) withdraw('adverse');
        if (hadGap && link && !withdrawing && !needsLookup() && gap(book.state).isZero() && !postHedgeTimer &&
            new D(maker.qty).gt(book.state.job!.makerFilled!)) {
          postHedgeTimer = setTimeout(() => {
            postHedgeTimer = undefined;
            evaluateLiveMarket();
          }, 10);
        }
        const matchingTerminal = () => {
          if (!terminalPush) return undefined;
          const latest = fast?.report('pending');
          if (!latest || !latest.terminal || latest.id !== terminalPush.id || latest.status !== terminalPush.status ||
              !new D(latest.filled).eq(terminalPush.filled) || !sameCumulative(latest, terminalPush) ||
              latest.at < terminalPush.at) return undefined;
          return latest;
        };
        if (terminalPush && !withdrawing && !needsLookup() && matchingTerminal()) {
          if (pendingTrack) await pendingTrack;
          if (trackingError) throw trackingError;
          const latest = matchingTerminal();
          if (withdrawing || needsLookup() || !latest) continue;
          const report = await readOrder(rt, 'pending', identified, latest, () => !!cancellation, false, recordSettled);
          recordGateCapacity(report.filled, report.average);
          if (report.terminal) final = report;
        }
        if (final) break;
        if (needsLookup() || withdrawing || terminalPush) continue;
        if (!pendingTrack && now() >= nextTrack) {
          const interrupted = new Promise<null>(resolve => {
            wake = () => { if (needsLookup() || withdrawing) resolve(null); };
          });
          const revision = fast?.revision, before = book.state.owned;
          let raw: Account | undefined, interruptedRead = false;
          const account = liveAccountWithRetry(rt, maker, (a, readStart) => {
            fast?.checkRest(a, readStart);
            raw = a;
          }, settledInBatch, () => fast?.debitCount, batchReadCheck).then(a => {
            if (!interruptedRead && !observeAccount(a)) requireOwned(book.state, a, now());
            return a;
          });
          const trackingPrices = link ? link.prices.read(market, plan) : market.read(plan.short, true);
          const tracking = Promise.all([trackingPrices, account]);
          if (auditAssets) {
            const done = book.state.job!.done;
            interruptedPrices.push(trackingPrices.then(prices =>
              koruWaitRisk(prices, plan, null, done, job.startOwned),
            ).catch(error => error instanceof InvalidOpenProtection ? error.message :
              executionReason(error, '跟踪盘口和开仓限制读取失败')));
          }
          const result = await Promise.race([interrupted, tracking]).catch(async error => {
            // A sibling quote failure must never be hidden behind an account retry.
            withdraw('risk');
            const [prices, owner] = await Promise.allSettled([trackingPrices, account]);
            if (prices.status === 'rejected') {
              if (!auditAssets) throw error;
              const issue = raw && makerBase(raw)?.assetIssue;
              const priceReason = prices.reason instanceof InvalidOpenProtection ? prices.reason.message :
                executionReason(prices.reason, '盘口或容量查询失败');
              if (owner.status === 'rejected') noteFailure(trackingFailure(owner.reason).message);
              else if (issue) noteFailure('跟踪核仓时，' + issue.reason);
              throw conflict('跟踪核仓同期行情异常，' + priceReason);
            }
            if (owner.status === 'fulfilled') throw error;
            interruptedReadFailure(owner.reason);
            return undefined;
          }).finally(() => { wake = undefined; });
          if (result === undefined) continue;
          if (!result) {
            const pushed = marketHedge && !withdrawing && needsLookup() && await fast?.waitIncrement();
            if ((nativeWithdrawal && fast) ||
                (pushed && !withdrawing && new D(pushed.filled).gte(requiredFill()) && link?.prices.hedge(plan))) {
              interruptedRead = true;
              pendingTrack = account.then(a => {
                checkInterrupted(a, before);
                if (!auditTracking(raw!, true)) nextTrack = now();
              }, checkInterruptedCancel).catch(error => {
                try { interruptedReadFailure(error); }
                catch (cause) { trackingError = cause instanceof ContractError ? cause : trackingFailure(cause); }
                withdraw('risk');
              }).finally(() => { pendingTrack = undefined; });
              nextTrack = now() + trackCadence;
              continue;
            }
            const query = needsLookup() && !withdrawing;
            if (query) checkedTrades = trades().length;
            const [prior, detail] = await Promise.allSettled([account, query ? lookupOrder(rt, 'pending') : undefined]);
            if (prior.status === 'rejected') {
              if (query) throw trackingFailure(prior.reason);
              interruptedReadFailure(prior.reason);
              continue;
            }
            if (!needsLookup() || !withinMaker(rt, maker, prior.value)) requireOwned(book.state, prior.value, now());
            if (auditTracking(raw!, false)) overlapReads = 0;
            else nextTrack = now();
            if (detail.status === 'rejected') lost('Gate 挂单跟踪', detail.reason);
            else fetched = detail.value;
            continue;
          }
          const [prior, a] = result;
          if (!auditTracking(raw!, false)) {
            nextTrack = now();
            await waitForFill(20 * overlapReads);
            continue;
          }
          const m = link?.prices.latest(prior, plan) ?? prior;
          if (needsLookup() && withinMaker(rt, maker, a)) continue;
          requireOwned(book.state, a, now());
          const moved = revision !== fast?.revision;
          if (moved && !auditAssets) withdraw('adverse');
          if (withdrawing) continue;
          if (moved) {
            // 核仓途中到达的推送只作废本次结果。行情或额度已不利时仍立即撤单。
            if (!rereadLive(raw!, m)) withdraw('adverse');
            else {
              nextTrack = now();
              await waitForFill(20 * overlapReads);
            }
            continue;
          }
          const remaining = new D(maker.qty).minus(book.state.job!.makerFilled!).plus(gap(book.state));
          const at = now();
          const decision = evaluateMaker(adjustMarketCapacity(m), plan, at, fast?.restrict(a) ?? a, maker.price, limit, remaining.toFixed(), job.startOwned ?? '0', pace(at));
          overlapReads = 0;
          if (decision.action === 'withdraw') {
            withdraw(decision.reason === 'risk' ? 'risk' : 'adverse');
            continue;
          }
          if (decision.action === 'chase') {
            if (!link && !needsLookup() && gap(book.state).isZero() && verified &&
                ordersPlaced < MAKER_MAX_ORDERS_PER_BATCH && now() < batchDeadline) {
              lastChaseAt = now();
              withdraw('chase');
              continue;
            }
          }
          if (fast && revision !== undefined && raw) fast.refresh(raw, revision, m);
          expires = Math.min(a.at + 6000, ...[m.gate, m.short].map(q =>
            Math.min(q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, closing ? Infinity : q.capacityAt + 6000)));
          nextTrack = now() + trackCadence;
          if (decision.action === 'chase') evaluateLiveMarket(m);
        }
        if (!withdrawing) await waitForFill(500);
      }
      if (pendingTrack) await pendingTrack;
      if (trackingError) throw trackingError;
      if (!final) throw conflict('Gate 回报频率异常，已停止挂单');
      const quoteFailure = (await Promise.all(interruptedPrices)).find(Boolean);
      if (quoteFailure) {
        recoveryVeto ||= '跟踪核仓同期行情异常，' + quoteFailure;
        noteFailure(recoveryVeto);
      }
      // A terminal first lookup skipped the live-order cancellation check.
      priorCancelAt();
      recordGateCapacity(final.filled, final.average);
      if (partialRead) await recoverPartial(final, partialRead);
      if (auditAssets && new D(final.filled).gt(0)) fast!.requireFillTrades(final, placedAt);
      if (!matched(book.state.owned, plan.short)) {
        throw conflict('存在未对冲零头或残腿，请使用一键平衡、继续等价差补对冲或到 CrossEx 处理后核对');
      }
      fast?.guard();
      if (draining && cancelSettled && !cancelInFlight && firstCancelAt !== undefined && final.status === 'CANCELLED' && !recoveryVeto) {
        if (final.at < firstCancelAt - 1000) prematureCancel = true;
        localCancels.add(final.id);
      }
      if (missingCancelId) {
        // finishOrder retains the intent until a lookup begun after the last
        // cancel reply settles. Neither a push nor a missing order is enough.
        if (!draining || cancelInFlight || !cancelSettled || !sameMaker(maker, final, missingCancelId) ||
            !final.terminal || final.status !== 'FILLED' || !new D(final.filled).eq(maker.qty)) {
          recoveryVeto ||= cancelFailureReasons['not-found'] + '，原单未全部成交';
        }
      }
      // A disputed terminal prevents reopening. Preserve the existing path
      // for hedging an independently verified fill before pausing the plan.
      if ((auditAssets || missingCancelId) && fast?.terminalDispute) {
        recoveryVeto ||= fast.terminalDispute === 'ioc' ? '对冲单终态回报不符' : '原单终态回报不符';
      }
      // Only the original-ID result, committed after the cancellation and
      // concurrent reads, can resolve the earlier open-orders contradiction.
      if (listedCancel) {
        const settled = settledInBatch.get(listedCancel.id);
        if (!settled || !matchesSettledOpenOrder(listedCancel, settled, now())) {
          readFailure('Gate 撤单复查', '挂单列表的撤单回报与原号终态不符');
        }
      }
      if (sawSupersededOpen || listedCancel) fast?.invalidate();
      const hadFill = new D(final.filled).gt(0);
      if (marketHedge && fast && !withdrawing && !disconnected && !fast.account()) {
        await fast.waitAccount(() => withdrawing || stopBatch || rt.stopping());
      }
      return { final, withdrawing, withdrawReason, placedAt, hadFill };
    } catch (error) {
      if (error instanceof OrderRejected && !book.state.job?.pending && !book.state.job?.ioc && matched(book.state.owned, plan.short)) {
        if (split && continuingBatch && error.marketMiss) {
          ordersPlaced++;
          lastPlacedAt = placedAt;
          placeHistory.push(placedAt);
        }
        const pause = new PauseMaker(error.message);
        pause.marketMiss = error.marketMiss && !withdrawing && !orderActive;
        throw pause;
      }
      if (error instanceof PauseMaker && !book.state.job?.pending && !book.state.job?.ioc && matched(book.state.owned, plan.short)) {
        throw error;
      }
      withdraw('risk');
      await pendingTrack;
      await cancellation;
      if (book.state.job?.pending) {
        if (draining) throw conflict('Gate ' + label + ' 余单未核清，请立即到 CrossEx 按原号查撤');
        try { await finishOrder(rt, 'pending', !!cancellation, undefined, undefined, recordSettled, undefined, priorCancelAt); }
        catch { throw conflict('Gate ' + label + ' 余单未核清，请立即到 CrossEx 按原号查撤'); }
      }
      if (!book.state.job?.pending && !book.state.job?.ioc && !book.blocked && !matched(book.state.owned, plan.short)) {
        const residual = gap(book.state);
        const settled = book.state.job?.lastOrders.find(o => o.text === maker.text && o.terminal && o.venue === 'GATE');
        const average = settled?.average;
        if (residual.gt(0) && average && new D(average).gt(0)) {
          try {
            book.update(s => {
              s.job!.pendingHedge = {
                batchId: batch,
                gateFilled: residual.toFixed(),
                gateAvgPrice: average,
                hedgedQty: '0',
                startedAt: now(),
                attempts: 0,
                consecutiveRejects: 0,
                lastKind: 'partial',
                lastReason: label + ' 对冲中止留下残腿，可一键平衡或继续等价差补对冲',
              };
              logCheck(s.job!, now(), '留下残腿 ' + residual.toFixed() + ' 股，' + executionReason(error, '账户、盘口或委托暂时无法核实'),
                s.job!.autoResume ? '立即转入自动补齐' : '等待人工处理');
            });
          } catch { /* preserve original error */ }
        }
        // 部分 IOC 直接走残腿交接，跳过正常批末核仓。无私有推送时，在原单查撤及交接落盘后仅核一次首仓。
        const source = book.state.job?.autoResume?.koruBasis ?? book.state.job?.koruPlanBasis;
        if (!fast && !closing && source?.text === maker.text && source.flatShort && source.shortAt &&
            !source.short && settled && !rt.stopping()) {
          const account = await rt.client().account().catch(() => undefined);
          if (account) {
            koruDispatchGuard(rt, reason => stopKoruPlan(book, reason, now()))(account);
            requireOwned(book.state, account, now());
            captureKoruFill(book, account, plan.short);
          }
        }
      }
      throw error;
    } finally {
      orderActive = false;
      clearChase();
      clearInterval(watchdog);
      clearTimeout(deadlineTimer);
      activeNotify = undefined;
      activeFastSignal = undefined;
      activeWithdraw = undefined;
      activeEvaluate = undefined;
      unsubTicker?.();
      activeClearChase = undefined;
      await cancellation;
      fast?.endOrder(final);
      if (releaseOrderL205 && !book.state.job?.pending && !book.state.job?.ioc) {
        try { releaseOrderL205(); } catch { /* best effort */ }
        releaseOrderL205 = undefined;
      }
      finishHedgeRead('对冲前补读已中止，未追加委托');
    }
  }

  let exitAccount: Account | undefined;
  async function settleAccountBeforeExit(skipIfFastMatched = false) {
    const pushed = skipIfFastMatched && !disconnected && fast?.account();
    if (pushed) {
      fast!.guard();
      exitAccount = pushed;
      return;
    }
    const { a } = await idleSnapshot('批末核仓', lastPrevious, batchStartOwned,
      !!missingCancelId || !!fast?.pushFault || pushChecks > 0);
    exitAccount = a;
    return a;
  }

  const interrupted = () => disconnected || rt.stopping() || (link && !fast?.streamHealthy) ||
    (openRecovery && (!!recoveryVeto || !!missingCancelId));

  async function checkLatePush(fault: PushFault) {
    const group = link?.lastGroup, gate = group?.[0], proof = fault.late;
    if (prematureCancel) throw new PauseMaker('Gate 撤单终态早于本次主动撤单，无法确认撤单归属');
    if (!proof || !link || !fast || !group || !gate || !openRecovery || !split || missingCancelId ||
        recoveryVeto || disconnected || cooldownOrder || repeatedId || fast.terminalDispute ||
        !settledInBatch.has(gate.id) || group.length > 6 || gate.venue !== 'GATE' ||
        !(gate.status === 'FILLED' || (gate.status === 'CANCELLED' && localCancels.has(gate.id)))) {
      throw new PauseMaker('本批没有可独立核实的原单或撤单回执');
    }
    if ('order' in proof && (gate.id !== proof.order.id || gate.text !== proof.order.text ||
        gate.status !== 'CANCELLED' || gate.filled !== '0' || gate.average !== null || gate.at < proof.order.at)) {
      throw new PauseMaker('旧委托与本次零成交撤单终态不符');
    }
    if ('lookupId' in proof && proof.lookupId !== gate.id) throw new PauseMaker('撤单复查原号不一致');
    const orders = [...settledInBatch.values()].map(s => s.order);
    const filled = (venue: string) => orders.filter(o => o.venue === venue).reduce((n, o) => n.plus(o.filled), new D(0));
    const done = new D(book.state.job!.done).minus(batchStartDone);
    if (!filled('GATE').eq(done) || !filled('BINANCE').eq(done) ||
        orders.some(o => !o.terminal || (o.venue === 'GATE'
          ? o.status !== 'FILLED' && !(o.status === 'CANCELLED' && localCancels.has(o.id))
          : o.venue !== 'BINANCE' || !isMarketOrder(o) || o.status !== 'FILLED'))) {
      throw new PauseMaker('本批成交和对冲明细不一致');
    }
    if (pushChecks >= 2) throw new PauseMaker('本批私有推送自动复查已达 2 次上限');
    pushChecks++;
    const checkTask = () => {
      requireWindow();
      if (!idleTaskCurrent(fault)) throw new PauseMaker('复查期间任务、连接或委托证据已变化');
      fast!.guard();
    };
    checkTask();
    if (!checking) recordPush(fault, '复查未完成', true);
    // The final account snapshot must follow every original-ID lookup.
    pushCheckStage = '原单和对冲终态复查';
    await recheckMakerGroup(api, group, true);
    if (idleReadFault === fault) idleGroupChecked = true;
    checkTask();
    pushCheckStage = '盘口和容量复查';
    const prices = await link.prices.read(market, plan, false, true);
    pushCheckStage = '专户挂单、双腿持仓和保证金复查';
    const { a: account, raw, version } = await idleSnapshot('专户复查', lastPrevious, batchStartOwned, true, true);
    checkTask();
    if (!raw || version !== fast.revision) throw new PauseMaker('复查核仓期间专户推送变化');
    fast.audit(raw);
    const restricted = fast.restrict(account);
    const current = book.state.job!;
    requirePlan(book.state, restricted, plan, now(), current.done, job.startOwned ?? '0');
    if (new D(current.done).lt(plan.qty)) {
      const risk = koruWaitRisk(adjustMarketCapacity(prices), plan, restricted, current.done, job.startOwned);
      if (risk) throw new PauseMaker(risk);
    }
    fast.confirmLate(fault, raw);
    recordPush(fault, '第 ' + pushChecks + ' 次复查通过，原单、对冲、挂单和持仓已核实');
    pushCheckStage = '余单核实';
    refreshAfterReconnect = true;
    return { a: account, raw, version: fast.revision };
  }

  async function handleInterruption(): Promise<MakerOutcome | undefined> {
    // Refresh before the final account read so that any intervening risk
    // updates are included. This quote cannot authorize the next batch.
    const checkBudget = missingCancelId && !recoveryVeto && !disconnected && fast?.streamHealthy &&
      !rt.stopping() && !stopBatch && book.state.job?.status === 'running' && new D(book.state.job.done).lt(plan.qty);
    let marketCheck = checkBudget && link
      ? link.prices.snapshot(plan) ?? await link.prices.read(market, plan, false, true).catch(() => undefined)
      : undefined;
    const account = await settleAccountBeforeExit(false);
    const pause = (why: string) => ({ pause: true, message: why + '，余单已核实，计划暂停' });
    if (rt.stopping()) return pause('服务正在停止');
    if (stopBatch || startFence !== rt.killFence?.() || book.state.job?.status !== 'running') return pause('任务已被暂停或停止');
    if (link?.ws.failure && !canReconnect(link.ws)) return pause(privateFailureMessage(link.ws));
    if (recoveryVeto) return pause(recoveryVeto);
    if (fast?.pushFault?.late) {
      await checkLatePush(fast.pushFault);
      if (repairedPartial) {
        return { pause: false, message: '部分成交已补齐并核实，剩余股数按原间隔进入下一批' };
      }
      if (pairedAfterRefresh()) return { pause: false, message: '资产更新后已核实原单和双腿持仓，余量按原间隔进入下一批' };
      return;
    }
    if (fast?.invalidStream) return pause(fast.pushFault?.reason ?? '私有推送数据校验失败');
    if (missingCancelId) {
      const current = book.state.job!, group = link?.lastGroup;
      if (!account || disconnected || !fast?.streamHealthy || current.pending || current.ioc || current.pendingHedge ||
          group?.[0]?.id !== missingCancelId || group.length < 2 || group.some(o => !o.terminal || o.status !== 'FILLED') ||
          !new D(current.done).minus(batchStartDone).eq(batchTarget)) {
        return pause(cancelFailureReasons['not-found'] + '，本批不再自动继续');
      }
      const [gate, ...hedges] = group;
      // lastGroup only covers the final repost. Earlier partial makers may
      // already have hedges contributing to this same batch's progress.
      const batchHedges = [...settledInBatch.values()].map(s => s.order).filter(o => o.tif === 'IOC');
      const total = (orders: Order[]) => orders.reduce((n, o) => n.plus(o.filled), new D(0));
      if (repeatedId || batchHedges.some(o => o.venue !== 'BINANCE' || !isMarketOrder(o) || !o.terminal || o.status !== 'FILLED') ||
          !total(batchHedges).eq(batchTarget) || !total(hedges).eq(gate.filled)) {
        return pause('撤单复查时对冲明细与原单不符');
      }
      if (new D(current.done).lt(plan.qty)) {
        try { marketCheck = marketCheck && link?.prices.latest(marketCheck, plan); }
        catch { marketCheck = undefined; }
        const at = now();
        if (!marketCheck || makerMarketExpired(marketCheck, plan, at) ||
            Math.abs(marketCheck.gate.at - marketCheck.short.at) > 2000 ||
            [marketCheck.gate, marketCheck.short].some(q => !q.bid || !q.ask)) {
          return pause('撤单复查时缺少有效盘口，无法核实剩余保证金');
        }
        const next = priceMakerOrder(adjustMarketCapacity(marketCheck), plan, at, fast.restrict(account),
          current.done, current.startOwned ?? '0', plan.slice);
        if (next.kind === 'error') return pause(next.error);
        if (next.kind === 'batch-done') return pause('撤单复查时剩余量无法组成下一批');
      }
      return { pause: false, message: '撤单时原单已全部成交，对冲和双腿持仓已核实，按间隔进入下一批' };
    }
    const cause = privateFailureMessage(link?.ws);
    if (!openRecovery || !link || !fast || !canReconnect(link.ws) || !rt.prepareMaker || cooldownOrder ||
        !link.lastGroup.length || link.lastGroup.some(o => o.status !== 'FILLED' && o.status !== 'CANCELLED') ||
        new D(book.state.job.done).eq(plan.qty)) return pause(cause);
    if (reconnected || link.reconnects >= MAX_MAKER_RECONNECTS) return pause(cause + '，已达重连上限');
    requireWindow();
    if (now() >= batchDeadline || ordersPlaced >= MAKER_MAX_ORDERS_PER_BATCH) return pause(cause + '，已达本批上限');
    book.update(s => {
      s.job!.message = cause + '，余单已核实，正在重连并复查原单和双腿持仓';
      s.job!.updatedAt = now();
    });
    // Keep the original batch and its risk budget. prepareMaker only opens a
    // new connection after every write has drained and rechecks the last group.
    unsubPrices?.();
    await rt.prepareMaker();
    if (rt.stopping() || stopBatch || startFence !== rt.killFence?.() || book.state.job?.status !== 'running') {
      return pause(rt.stopping() ? '服务正在停止' : '重连已由人工操作或急停中止');
    }
    const next = rt.link;
    if (!next || next === link) throw conflict('未能重新建立专户连接');
    fast.rebind(next);
    link = next;
    linkVersion = next.version;
    unsubPrices = listenPrices();
    disconnected = false;
    reconnected = refreshAfterReconnect = true;
    const fresh = await readIdleAccount(book.state.owned);
    requireWindow();
    requirePlan(book.state, fast.restrict(fresh.a), plan, now(), book.state.job!.done, job.startOwned ?? '0');
    if (interrupted() || stopBatch || book.state.job?.status !== 'running') return pause('重连核验期间连接或任务状态变化');
  }

  async function runBatch(): Promise<MakerOutcome> {
    let nextPricing: Pricing | undefined = initialPrice;
    let nextBasis: Market | undefined = initialBasis;
    let nextBase: Account | undefined = initialBase;
    let nextGuard: (() => void) | undefined = initialGuard;
    let lastHadFill = false;
    let lastVerifiedDone = batchStartDone.toFixed();
    let lastWithdrawReason: WithdrawKind = 'none';
    const tryRecoverIdleReadFailure = (error: unknown): MakerOutcome | undefined => {
      if (!split || idleReadBlocked || !book.state.job || !new D(book.state.job.done).eq(lastVerifiedDone) ||
          !(error instanceof ReadFailure) || !error.transient || error.auth ||
          recoveryVeto || deferredFailure || book.blocked ||
          book.state.job.pending || book.state.job.ioc || book.state.job.pendingHedge ||
          !matched(book.state.owned, plan.short) ||
          readVeto(error)?.assetIssue ||
          partialReadRisk(error, book.state.job)) {
        return undefined;
      }
      const reason = executionReason(error, '账户或行情读取暂时失败');
      if (fast?.pushFault) {
        if (!idleReadFault || !fast.canClearSyntheticIdleFault(idleReadFault)) return undefined;
        const staged = fast.prepareSyntheticIdleRecovery(idleReadFault);
        if (!staged) return undefined;
        const targetFault = idleReadFault;
        const needsAccountCheck = !idleGroupChecked;
        return {
          pause: true,
          recoverable: true,
          message: reason,
          needsAccountCheck,
          verifiedBase: staged.verifiedBase,
          commitIdleRecovery() {
            if (!staged.commit()) return false;
            recordPush(targetFault, '空闲核仓遇到瞬时查询异常，本批已核实无未决敞口，转入下批自动复查');
            return true;
          },
          abortIdleRecovery(why: string) {
            recordPush(targetFault, why);
          },
        };
      }
      return { pause: true, recoverable: true, message: reason };
    };
    let lastWasEntryBounce = false;
    let preSendRetries = 0;
    let deferredReprices = 0;
    type GuardCause = { kind: 'reprice'; marketOnly?: boolean } | { kind: 'pause'; message: string } | { kind: 'conflict'; error: unknown };
    const guardState: { cause?: GuardCause } = {};
    const readGuardCause = (): GuardCause | undefined => guardState.cause;

    while (true) {
      const continuingBatch = ordersPlaced > 0;
      if (continuingBatch) {
        if (interrupted()) {
          const exit = await handleInterruption();
          if (exit) return exit;
        }
        if (stopBatch || book.state.job?.status !== 'running') {
          await settleAccountBeforeExit(false);
          return { pause: false, message: '余单与两腿已核实，不再追加委托' };
        }
        requireWindow();
        const batchFilled = new D(book.state.job!.done).minus(batchStartDone);
        const batchLeft = batchTarget.minus(batchFilled);
        if (batchLeft.lte(0) || new D(book.state.job!.done).eq(plan.qty)) {
          await settleAccountBeforeExit(false);
          return { pause: false, message: label + ' 本批已完成并核实，按间隔进入下一批' };
        }
        if (ordersPlaced >= MAKER_MAX_ORDERS_PER_BATCH || now() >= batchDeadline) {
          await settleAccountBeforeExit(false);
          lastVerifiedDone = book.state.job!.done;
          if (cooldowns) return { pause: true, recoverable: split, message: '连续触价后已达单批上限，已核对并暂停' };
          if (batchFilled.gt(0)) {
            return { pause: false, message: label + ' 本批已成交 ' + batchFilled.toFixed() + ' 股并核实，按间隔进入下一批' };
          }
          return { pause: false, message: label + ' 本轮追价已达单批上限，稍后继续', retryAfterMs: 2000 };
        }

        // 节流保护：同批重挂最小间隔 250ms + 10s 滑动窗口 ≤ 20 次 Gate 下单（占限频 ≤ 20%）。
        while (placeHistory.length && now() - placeHistory[0] >= MAKER_PLACE_WINDOW_MS) placeHistory.shift();
        const minGapWait = Math.max(0, lastPlacedAt + MAKER_REPOST_MIN_GAP_MS - now());
        const windowWait = placeHistory.length >= MAKER_PLACE_WINDOW_MAX
          ? Math.max(0, placeHistory[0] + MAKER_PLACE_WINDOW_MS - now()) : 0;
        const bounceWait = lastWasEntryBounce ? Math.min(500, 150 * entryBounces) : 0;
        const recovering = cooldownOrder;
        const paceMs = Math.max(minGapWait, windowWait, bounceWait, recovering ? MAKER_POST_ONLY_COOLDOWN_MS : 0);
        if (paceMs > 0) {
          await sleepBatch(paceMs);
          if (interrupted() || now() >= batchDeadline) continue;
          if (stopBatch || book.state.job?.status !== 'running') {
            await settleAccountBeforeExit(false);
            return { pause: false, message: '余单与两腿已核实，不再追加委托' };
          }
        }
        fast?.guard();

        if (recovering) {
          // The rejection has already settled. Re-read the exact order without
          // applying it twice, then obtain a new account *after* this lookup.
          requireWindow();
          const checked = await api.lookup(recovering, recovering.id);
          if (!checked || !sameMaker(recovering, checked, recovering.id) ||
              intentSymbol(checked) !== intentSymbol(recovering) || isMarketOrder(checked) ||
              !checked.terminal || checked.status !== 'REJECT' || checked.rejection !== POST_ONLY_REJECTION ||
              !new D(checked.filled).isZero() || checked.average !== null ||
              !Number.isSafeInteger(checked.at) || checked.at < recovering.at) {
            throw conflict('触价等待后无法再次确认原单零成交拒绝，已停止重挂');
          }
          cooldownOrder = undefined;
          fast?.guard();
        }

        let needPostFillProtection = refreshAfterReconnect || (!closing && lastHadFill);
        refreshAfterReconnect = false;
        const readFreshMarket = async (allowRest = true): Promise<{ snapshot: Market | undefined; usedRest: boolean }> => {
          if (link) {
            if (!needPostFillProtection && !link.prices.needsProtection(plan)) {
              const snap = link.prices.snapshot(plan, 750);
              if (snap) return { snapshot: snap, usedRest: false };
            }
            if (!allowRest) return { snapshot: undefined, usedRest: false };
            const snap = await link.prices.read(market, plan, false, needPostFillProtection);
            needPostFillProtection = false;
            return { snapshot: snap, usedRest: true };
          }
          if (!allowRest) return { snapshot: undefined, usedRest: false };
          needPostFillProtection = false;
          return { snapshot: await market.read(plan.short, true), usedRest: true };
        };

        // 原单与对冲均已核清。部分成交后并行强刷容量和实仓，两者都结束才允许进入下一张。
        let reusedBase = false;
        let account!: Account;
        let fetchedMarket!: Awaited<ReturnType<typeof readFreshMarket>>;
        try {
          if (queuePricing && !closing && lastHadFill && link) {
            const [fresh, prices] = await Promise.allSettled([readIdleAccount(book.state.owned), readFreshMarket()]);
            if (fresh.status === 'rejected') throw fresh.reason;
            lastVerifiedDone = book.state.job!.done;
            if (prices.status === 'rejected') throw prices.reason;
            fast?.guard();
            account = fast?.restrict(fresh.value.a) ?? fresh.value.a;
            fetchedMarket = prices.value;
            if (split && fetchedMarket.snapshot) {
              const risk = koruWaitRisk(adjustMarketCapacity(fetchedMarket.snapshot), plan, account, book.state.job!.done, job.startOwned);
              if (risk) throw new PauseMaker(risk);
            }
            try {
              fetchedMarket.snapshot = link.prices.latest(fetchedMarket.snapshot!, plan);
            } catch {
              fetchedMarket.snapshot = undefined;
            }
            // latest 会丢弃失效的推送，但 REST 快照可能在核仓重试期间过期。只补读一轮。
            if (!fetchedMarket.snapshot || makerMarketExpired(fetchedMarket.snapshot, plan, now())) {
              needPostFillProtection = true;
              fetchedMarket = await readFreshMarket();
            }
          } else {
            if (!recovering && !lastHadFill && lastWithdrawReason !== 'risk' && fast?.canReuseBase(now(), MAKER_ACCOUNT_REUSE_MAX_AGE_MS)) {
              reusedBase = true;
              account = fast.currentBase();
            } else {
              const fresh = await readIdleAccount(book.state.owned);
              lastVerifiedDone = book.state.job!.done;
              account = fast?.restrict(fresh.a) ?? fresh.a;
            }
            fast?.guard();
            fetchedMarket = recovering && link
              ? { snapshot: await link.prices.read(market, plan, true, true), usedRest: true }
              : await readFreshMarket();
          }
        } catch (error) {
          const recovered = tryRecoverIdleReadFailure(error);
          if (recovered) return recovered;
          throw error;
        }
        let snapshot = fetchedMarket.snapshot!;
        let lastWaitMarketRestAt = fetchedMarket.usedRest ? now() : 0;
        let lastWaitAccountRestAt = reusedBase ? 0 : now();
        let quotePace: MakerPace | undefined;
        let quoteRevision: number | undefined;
        const reprice = () => {
          // A portfolio update may also arrive after the account GET, while
          // we are refreshing the quote or waiting to repost. Never submit
          // against that snapshot or turn its provisional block into a pause.
          if (auditAssets && (fast?.pendingAssets || pairedAfterRefresh())) {
            return { kind: 'check-assets' } as const;
          }
          // 取盘期间可能收到资产或杠杆收紧。使用同一时刻的预算与修订号，防止旧余额配上新版本。
          account = fast?.restrict(account) ?? account;
          quoteRevision = fast?.revision;
          const at = now();
          quotePace = pace(at);
          const adjusted = adjustMarketCapacity(snapshot);
          const result = priceMakerOrder(adjusted, plan, at, account, book.state.job!.done, job.startOwned ?? '0', batchLeft.toFixed(), quotePace);
          if (split && (result.kind === 'wait-market' ||
              (result.kind === 'error' && [snapshot.gate, snapshot.short].some(q => q.bookUnavailable || q.capacityUnavailable)))) {
            requirePlan(book.state, account, plan, at, book.state.job!.done, job.startOwned ?? '0');
            const risk = koruWaitRisk(adjusted, plan, account, book.state.job!.done, job.startOwned);
            if (risk) return { kind: 'error', error: risk, marginOnly: false } as const;
            if (result.kind === 'error') return { kind: 'wait-market', reason: '等待盘口或开仓容量重新读取' } as const;
          }
          if (queuePricing && result.kind === 'ready' && (snapshot.short.at < adverseAt ||
              link?.prices.adverseAt(plan, result.pricing.gateLimit!, snapshot.short.at) !== undefined)) {
            return { kind: 'wait-market', reason: '等待对冲深度更新' } as const;
          }
          return result;
        };
        let priced = reprice();
        // 若复用的基线在有挂单冻结 IM 时采样导致假保证金不足，补 1 次 REST 核实无挂单可用额。
        if (priced.kind === 'error' && priced.marginOnly && reusedBase && fast?.hasOpenOrderBase) {
          try {
            const fresh = await readIdleAccount(book.state.owned);
            lastVerifiedDone = book.state.job!.done;
            reusedBase = false;
            account = fast.restrict(fresh.a);
            lastWaitAccountRestAt = now();
            fetchedMarket = await readFreshMarket(true);
            snapshot = fetchedMarket.snapshot!;
            if (fetchedMarket.usedRest) lastWaitMarketRestAt = now();
            priced = reprice();
          } catch (error) {
            const recovered = tryRecoverIdleReadFailure(error);
            if (recovered) return recovered;
            throw error;
          }
        }

        if (priced.kind === 'wait-market') {
          const waitReason = priced.reason;
          const waitUntil = Math.min(now() + MAKER_WAIT_MARKET_MS, batchDeadline, job.validUntil);
          book.update(s => {
            s.job!.message = label + ' 等待盘口深度或价差恢复后自动重挂（' + waitReason + '）';
            s.job!.updatedAt = now();
          });
          while (priced.kind === 'wait-market' && now() < waitUntil && !stopBatch && !disconnected && !rt.stopping() &&
              book.state.job?.status === 'running' && (!link || fast?.streamHealthy)) {
            await waitBookEvent(Math.min(500, Math.max(1, waitUntil - now())));
            if (now() >= waitUntil || stopBatch || disconnected || rt.stopping() || book.state.job?.status !== 'running' || (link && !fast?.streamHealthy)) break;
            fast?.guard();
            try {
              const t = now();
              if (fast?.canReuseBase(t, MAKER_ACCOUNT_REUSE_MAX_AGE_MS)) {
                account = fast.currentBase();
              } else if (!link || t - lastWaitAccountRestAt >= 500) {
                const fresh = await readIdleAccount(book.state.owned);
                lastVerifiedDone = book.state.job!.done;
                reusedBase = false;
                account = fast?.restrict(fresh.a) ?? fresh.a;
                lastWaitAccountRestAt = now();
              } else if (t - account.at >= 6000) {
                continue;
              }
              const allowMarketRest = !link || now() - lastWaitMarketRestAt >= 500;
              const nextMarket = await readFreshMarket(allowMarketRest);
              if (!nextMarket.snapshot) continue;
              if (nextMarket.usedRest) lastWaitMarketRestAt = now();
              snapshot = nextMarket.snapshot;
              priced = reprice();
              if (priced.kind === 'error' && priced.marginOnly && reusedBase && fast?.hasOpenOrderBase && (!link || now() - lastWaitAccountRestAt >= 500)) {
                const fresh = await readIdleAccount(book.state.owned);
                lastVerifiedDone = book.state.job!.done;
                reusedBase = false;
                account = fast.restrict(fresh.a);
                lastWaitAccountRestAt = now();
                priced = reprice();
              }
            } catch (error) {
              const recovered = tryRecoverIdleReadFailure(error);
              if (recovered) return recovered;
              throw error;
            }
          }
          if (interrupted()) continue;
          if (stopBatch || book.state.job?.status !== 'running') {
            await settleAccountBeforeExit(false);
            return { pause: false, message: '余单与两腿已核实，不再追加委托' };
          }
          if (priced.kind === 'wait-market') {
            await settleAccountBeforeExit(false);
            lastVerifiedDone = book.state.job!.done;
            if (cooldowns) return { pause: true, recoverable: split, message: '连续触价后盘口仍未达挂单条件，已核对并暂停' };
            if (batchFilled.gt(0)) {
              return { pause: false, message: label + ' 本批已成交 ' + batchFilled.toFixed() + ' 股，余量按间隔进入下一批' };
            }
            return { pause: false, message: label + ' 盘口暂未达挂单条件，稍后复查', retryAfterMs: 3000 };
          }
        }

        if (priced.kind === 'check-assets') {
          const current = book.state.job!;
          const risk = koruWaitRisk(adjustMarketCapacity(snapshot), plan, account, current.done, job.startOwned);
          if (risk) throw new PauseMaker(risk);
          if (fast?.pendingAssets) {
            refreshedAtDone = current.done;
            requestAccountCheck(link?.lastGroup[0]?.id, '重挂取价期间专户资产已更新');
            const checked = await checkLatePush(fast!.pushFault!);
            account = checked.a;
          }
          requireWindow();
          fast!.guard(true);
          requirePlan(book.state, fast!.restrict(account), plan, now(), current.done, job.startOwned ?? '0');
          if (pairedAfterRefresh()) return { pause: false, message: '资产更新后已核实原单和双腿持仓，余量按原间隔进入下一批' };
          return { pause: true, recoverable: true, message: '重挂前资产更新，已核实本批零成交' };
        }
        if (priced.kind === 'batch-done') {
          await settleAccountBeforeExit(false);
          return { pause: false, message: label + ' 本批已完成并核实，余量并入下一批' };
        }
        if (priced.kind === 'error') {
          await settleAccountBeforeExit(false);
          return { pause: true, message: priced.error };
        }

        // 确认挂单前无外部持仓/计划漂移。
        try {
          requirePlan(book.state, account, plan, now(), book.state.job!.done, job.startOwned ?? '0');
        } catch (error) {
          await settleAccountBeforeExit(false);
          return { pause: true, message: error instanceof ContractError ? error.message : '账户或计划状态已变化，已暂停' };
        }

        if (now() >= batchDeadline) continue;
        const readyPricing = priced.pricing;
        const readySnapshot = snapshot;
        const readyAccount = account;
        const readyRevision = quoteRevision;
        const readyBatchLeft = batchLeft.toFixed();
        nextPricing = readyPricing;
        nextBasis = readySnapshot;
        nextBase = readyAccount;
        if (!closing) rt.priceRisk?.(readyPricing, readySnapshot, readyAccount);
        nextGuard = () => {
          guardState.cause = undefined;
          try {
            requireWindow();
          } catch (error) {
            const msg = error instanceof ContractError ? error.message : '本次确认已失效，已暂停';
            guardState.cause = { kind: 'pause', message: msg };
            throw new PauseMaker(msg);
          }
          try {
            fast?.guard();
          } catch (error) {
            guardState.cause = { kind: 'conflict', error };
            throw error;
          }
          const currentAccount = fast ? fast.restrict(readyAccount) : readyAccount;
          const t = now();
          if (currentAccount.at > t) {
            const msg = '账户现场时钟异常，已暂停';
            guardState.cause = { kind: 'pause', message: msg };
            throw new PauseMaker(msg);
          }
          if (t >= readyPricing.expiresAt || t - currentAccount.at >= 6000) {
            guardState.cause = { kind: 'reprice' };
            throw new PauseMaker(label + ' 报价或账户快照已过期');
          }
          try {
            requireOwned(book.state, currentAccount, t);
          } catch (error) {
            guardState.cause = { kind: 'conflict', error };
            throw error;
          }
          try {
            requirePlan(book.state, currentAccount, plan, t, book.state.job!.done, job.startOwned ?? '0');
          } catch (error) {
            const msg = error instanceof ContractError ? error.message : '账户或计划状态已变化，已暂停';
            guardState.cause = { kind: 'pause', message: msg };
            throw new PauseMaker(msg);
          }
          if (link && (!link.ws.alive || link.version !== linkVersion || !fast?.available())) {
            const msg = '挂单前专户推送连接已变化，已暂停';
            guardState.cause = { kind: 'pause', message: msg };
            throw new PauseMaker(msg);
          }
          try {
            if (market.isBookCurrent?.(readySnapshot.gate) === false || market.isBookCurrent?.(readySnapshot.short) === false) {
              throw conflict('挂单前盘口已更新，已暂停');
            }
            link?.prices.guard(readySnapshot.gate, readySnapshot.short);
          } catch (error) {
            guardState.cause = { kind: 'reprice', marketOnly: error instanceof MarketMoved };
            throw new PauseMaker('挂单前盘口已更新，已暂停');
          }
          if (fast && readyRevision !== undefined && fast.revision !== readyRevision) {
            const recheck = priceMakerOrder(adjustMarketCapacity(readySnapshot), plan, t, currentAccount, book.state.job!.done, job.startOwned ?? '0', readyBatchLeft, quotePace);
            if (recheck.kind === 'error') {
              guardState.cause = { kind: 'pause', message: recheck.error };
              throw new PauseMaker(recheck.error);
            }
            if (recheck.kind !== 'ready' || !new D(recheck.pricing.gateLimit!).eq(readyPricing.gateLimit!) ||
                new D(recheck.pricing.next).lt(readyPricing.next)) {
              guardState.cause = { kind: 'reprice' };
              throw new PauseMaker('挂单前专户风险或报价已变化，已暂停');
            }
            if (!closing) rt.priceRisk?.(recheck.pricing, readySnapshot, currentAccount);
          }
          if (stopBatch || rt.stopping() || book.state.job?.id !== job.id || book.state.job.status !== 'running') {
            const msg = label + ' 发送条件失效';
            guardState.cause = { kind: 'pause', message: msg };
            throw new PauseMaker(msg);
          }
        };
      }

      guardState.cause = undefined;
      const dispatchRevision = fast?.revision;
      let step: Awaited<ReturnType<typeof runSingleOrder>>;
      try {
        const guard = () => {
          // The first order of a new batch uses the outer preflight guard,
          // which has no access to the previous batch's repair evidence.
          if (auditAssets && !continuingBatch) fast?.guard();
          try { nextGuard!(); }
          catch (error) {
            if (!continuingBatch && split && error instanceof MarketMoved) {
              guardState.cause = { kind: 'reprice', marketOnly: true };
              throw new PauseMaker('临发盘口已变化');
            }
            throw error;
          }
          if (queuePricing && link?.prices.adverseAt(plan, nextPricing!.gateLimit!, nextBasis!.short.at) !== undefined) {
            guardState.cause = { kind: 'reprice', marketOnly: true };
            throw new PauseMaker('等待 Binance 对冲深度更新');
          }
        };
        step = await runSingleOrder(nextPricing!, nextBasis!, nextBase!, guard, continuingBatch);
      } catch (error) {
        if (split && error instanceof PauseMaker && (error.marketMiss || readGuardCause()?.kind === 'reprice') &&
            fast && dispatchRevision !== fast.revision && !book.state.job?.pending && !book.state.job?.ioc) {
          fast.guard();
          if (continuingBatch) await settleAccountBeforeExit(false);
          return { pause: true, message: '挂单拒绝或重算期间专户推送已变化，请核对余额和持仓' };
        }
        if (split && !continuingBatch && error instanceof PauseMaker &&
            (error.marketMiss || readGuardCause()?.kind === 'reprice') &&
            !book.state.job?.pending && !book.state.job?.ioc && !book.state.inBatch) {
          fast?.guard();
          if (!interrupted() && !stopBatch) {
            return { pause: true, marketMiss: true, message: error.marketMiss ? error.message : '临发盘口已变化' };
          }
          throw error;
        }
        if (!continuingBatch && error instanceof PauseMaker && readGuardCause()?.kind === 'reprice' &&
            !book.state.job?.pending && !book.state.job?.ioc && !book.state.inBatch && matched(book.state.owned, plan.short)) {
          return { pause: false, message: '等待 Binance 对冲深度更新', retryAfterMs: 500 };
        }
        if (continuingBatch && (error instanceof PauseMaker || error instanceof OrderRejected)) {
          const cause = readGuardCause();
          if (cause?.kind === 'conflict') throw cause.error;
          const clean = !book.state.job?.pending && !book.state.job?.ioc && matched(book.state.owned, plan.short);
          if (split && clean && !interrupted() && !stopBatch && !recoveryVeto && !cooldowns && ordersPlaced < MAKER_MAX_ORDERS_PER_BATCH &&
              ((cause?.kind === 'reprice' && cause.marketOnly && preSendRetries >= 3) ||
                (error instanceof PauseMaker && error.marketMiss)) && deferredReprices < 3) {
            // Stay inside the same batch and keep its position, touch, quota and time limits.
            await sleepBatch(1000 * (2 ** deferredReprices++));
            lastWasEntryBounce = false;
            lastHadFill = false;
            lastWithdrawReason = 'risk'; // force a new account read
            continue;
          }
          if (clean && cause?.kind === 'reprice' && preSendRetries < 3 &&
              !disconnected && !rt.stopping() && !stopBatch && book.state.job?.status === 'running') {
            preSendRetries++;
            lastWasEntryBounce = false;
            lastHadFill = false;
            lastWithdrawReason = 'none';
            continue;
          }
          if (clean) {
            await settleAccountBeforeExit(false);
            lastVerifiedDone = book.state.job!.done;
            const msg = cause?.kind === 'pause'
              ? cause.message
              : cause?.kind === 'reprice'
                ? label + ' 盘口持续波动，临发校验未通过，已核对并暂停'
                : error.message;
            const marketRecoverable = split && !interrupted() && !stopBatch &&
              ((cause?.kind === 'reprice' && Boolean(cause.marketOnly)) || (error instanceof PauseMaker && error.marketMiss));
            return { pause: true, recoverable: marketRecoverable, message: msg };
          }
        }
        throw error;
      }
      preSendRetries = 0;
      const { final, withdrawing, withdrawReason, placedAt, hadFill } = step;
      previousPrice = final.price;
      lastHadFill = hadFill;
      lastWithdrawReason = withdrawReason;
      lastWasEntryBounce = false;
      if (link && openRecovery) {
        const group = makerBatch(final.text, final.tif)!.id;
        link.lastGroup = [final, ...[...settledInBatch.values()].map(s => s.order).filter(o => iocBatch(o.text) === group)];
      }

      const codeNote = final.rejectionCode ? '（代码：' + final.rejectionCode + '）' : '';
      const postOnlyBounce = !withdrawing && final.status === 'REJECT' && !hadFill &&
        final.rejection === POST_ONLY_REJECTION && isMakerTif(tif);
      if (!postOnlyBounce) postOnlyBounces = 0;
      if (!postOnlyBounce && (final.rejection || ['FAIL', 'REJECT'].includes(final.status))) {
        await settleAccountBeforeExit(false);
        return {
          pause: true,
          message: final.rejection
            ? final.rejection + codeNote
            : (tif === 'RPI'
              ? 'Gate 拒绝 RPI 挂单' + codeNote + '，请核对做市权限，未切换模式'
              : 'Gate 拒绝普通 Maker 挂单' + codeNote + '，请核对原单，未切换模式'),
        };
      }
      if (interrupted()) {
        const exit = await handleInterruption();
        if (exit) return exit;
      }
      if (stopBatch || book.state.job?.status !== 'running') {
        await settleAccountBeforeExit(false);
        return { pause: false, message: '余单与两腿已核实，不再追加委托' };
      }

      const batchFilled = new D(book.state.job!.done).minus(batchStartDone);
      const batchLeft = batchTarget.minus(batchFilled);
      if (new D(book.state.job!.done).eq(plan.qty) || batchLeft.lte(0)) {
        // 单张全成且 WS 账户已核对时保持零额外 REST 读取。
        await settleAccountBeforeExit(ordersPlaced === 1 && !withdrawing);
        return { pause: false, message: label + ' 本批已完成并核实，按间隔进入下一批' };
      }

      if (!withdrawing && new D(final.filled).lt(nextPricing!.next)) {
        const elapsed = now() - placedAt;
        const entryBounce = !hadFill && elapsed >= 0 && elapsed <= MAKER_POST_ONLY_BOUNCE_WINDOW_MS &&
          ((final.status === 'CANCELLED' && !final.rejection) || postOnlyBounce);
        if (entryBounce && entryBounces < MAKER_MAX_ENTRY_BOUNCES) {
          entryBounces++;
          if (postOnlyBounce) postOnlyBounces++;
          lastWasEntryBounce = true;
          continue;
        }
        // Mixed cancellations share the fast retry budget but never authorize
        // another round. Cooldowns consume this batch's original time and size.
        if (openRecovery && entryBounce && postOnlyBounce && postOnlyBounces === MAKER_MAX_ENTRY_BOUNCES &&
            cooldowns < MAKER_MAX_POST_ONLY_COOLDOWNS && ordersPlaced < MAKER_MAX_ORDERS_PER_BATCH &&
            now() + MAKER_POST_ONLY_COOLDOWN_MS < batchDeadline) {
          cooldownOrder = final;
          cooldowns++;
          entryBounces = postOnlyBounces = 0;
          book.update(s => {
            s.job!.message = 'Gate 普通 Maker 连续触价拒单，5 秒后核验原单与持仓再重挂（' +
              cooldowns + '/' + MAKER_MAX_POST_ONLY_COOLDOWNS + '）';
            s.job!.updatedAt = now();
          });
          continue;
        }
        await settleAccountBeforeExit(false);
        lastVerifiedDone = book.state.job!.done;
        return {
          pause: true,
          recoverable: split && entryBounce && postOnlyBounce,
          message: entryBounce
            ? (postOnlyBounce
              ? 'Gate ' + label + ' 连续触价拒单' + codeNote + '，已核对并暂停，请检查盘口'
              : 'Gate ' + label + ' 连续触价撤单，已核对并暂停，请检查盘口')
            : (postOnlyBounce
              ? final.rejection! + codeNote
              : 'Gate ' + label + ' 提前结束，已核对成交，请检查原单'),
        };
      }

      if (hadFill || now() - placedAt > MAKER_POST_ONLY_BOUNCE_WINDOW_MS || withdrawReason === 'chase' || withdrawReason === 'adverse' || withdrawReason === 'ttl') {
        entryBounces = postOnlyBounces = 0;
      }
    }
  }
  try {
    const outcome = await runBatch();
    if (fast?.pushFault) {
      if (outcome.recoverable && outcome.commitIdleRecovery && idleReadFault &&
          fast.canClearSyntheticIdleFault(idleReadFault)) {
        return outcome;
      }
      const reason = fast.pushFault.reason;
      const message = outcome.pause ? outcome.message : '批末收到未核实的私有推送，计划暂停';
      recordPush(fast.pushFault, message.includes(reason) ? '未通过校验，已停止追加委托' : message);
      return { pause: true, message: message.includes(reason) ? message : reason + '，' + message };
    }
    const current = book.state.job!;
    if (auditAssets && !outcome.pause) fast?.guard();
    if (auditAssets && fast && exitAccount && !outcome.pause && !interrupted() && !stopBatch &&
        current.status === 'running' && new D(current.done).gt(batchStartDone) && new D(current.done).lt(plan.qty)) {
      // A restriction can arrive with the hedge itself, before the final
      // account GET, or on the WS-only path. Use the current limits as a
      // veto here. The next batch still needs a fresh account and market.
      fast.guard(true);
      if (fast.pendingAssets) throw conflict('批末仍有未核实的专户资产更新');
      const restricted = fast.restrict(exitAccount);
      const risk = restricted.openBlocked ?? koruWaitRisk(link?.prices.snapshot(plan) ?? initialBasis,
        plan, restricted, current.done, current.startOwned);
      if (risk) return { pause: true, message: risk + '，双腿已配平，计划暂停' };
    }
    return outcome;
  } catch (error) {
    if (fast?.pushFault) {
      const result = error instanceof PauseMaker || error instanceof ContractError ? error.message :
        pushCheckStage + '，' + executionReason(error, '读取或校验失败') + '，未继续挂单';
      recordPush(fast.pushFault, result);
    }
    if (auditAssets && !fast?.pushFault && !(error instanceof PauseMaker)) {
      noteFailure(executionReason(error, '批内账户、行情或委托读取异常'));
    }
    if (deferredFailure) {
      const cause = executionReason(error, '未通过核验，不自动续挂');
      recordPush(deferredFailure, cause === deferredFailure.reason ? '核验失败，已停止追加委托' : cause);
      deferredFailure = undefined;
    }
    if ((error instanceof PauseMaker || error instanceof InvalidOpenProtection) &&
        !book.state.job?.pending && !book.state.job?.ioc && matched(book.state.owned, plan.short)) {
      if (ordersPlaced > 0) await settleAccountBeforeExit(false);
      else fast?.guard();
      return { pause: true, message: error.message };
    }
    throw error;
  } finally {
    closed = true;
    rt.stopMaker = undefined;
    unsubPrices?.();
    disconnect();
    if (link && fast) {
      captureMakerGate(book, link);
      rememberKoruPositions(rt);
    }
    if (deferredFailure) recordPush(deferredFailure, recoveryVeto || '未通过原单校验，不自动续挂');
  }
}
