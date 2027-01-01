import { rejectBatchIntent, reserveBatchIntent, type BatchCharge } from './batch-budget.ts';
import { ContractError } from '../contracts.ts';
import { CancelReplyError, cleanMakerReport, OrderEvidence, OrderRejected, pushedOrder } from './client.ts';
import type { Quote } from './market.ts';
import { logCheck } from './open-retry.ts';
import {
  capturePush, hasSubmissionEvidence, hasUnboundPendingCandidate, rememberEvidence, validateReport, watchEvidence,
} from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D } from './guards.ts';
import { conflict, emptyEvidence } from './ledger.ts';
import { intentSymbol, koreaPair, splitOpenPlan, resolvePair } from './pair.ts';
import { isGenericFirstText, isGenericHedgeText, isMakerMode, isMakerTif } from './order-identity.ts';
import type { CrossExClient, Intent, Job, Order } from './types.ts';
import {
  confirmedMakerCancel, pauseLighterLimit, settleMakerTerminal, settleImmediateTerminal, type OrderEvents,
  type PendingOptions,
} from './batch-terminal.ts';

const MAX_CANCEL_ATTEMPTS = 3;

const STRICT_NONNEG = /^\d{1,30}(?:\.\d{1,36})?$/;
// Capture the same book used to decide the limit. A mismatched or incomplete
// quote only omits this statistic, never changes an intent or its guard.
function hedgeReference(intent: Intent, q: Quote, now: number) {
  if (!isGenericHedgeText(intent.text) || q.symbol !== intent.symbol || q.venue !== intent.venue ||
      q.halted || q.error || !Number.isSafeInteger(q.at) || now < q.at || now - q.at >= 6000 ||
      typeof q.ask !== 'string' || typeof q.bid !== 'string' || !STRICT_NONNEG.test(q.ask) || !STRICT_NONNEG.test(q.bid) ||
      !new D(q.ask).gt(q.bid) || !new D(q.bid).gt(0)) return;
  const buy = intent.side === 'BUY', px = buy ? q.ask : q.bid;
  const top = (buy ? q.asks : q.bids)[0];
  if (top && STRICT_NONNEG.test(top[0]) && STRICT_NONNEG.test(top[1]) &&
      new D(top[0]).eq(px) && new D(top[1]).gt(0)) return { text: intent.text, px };
}

function sameRestingZero(previous: Order, current: Order) {
  return ['NEW', 'OPEN'].includes(previous.status) && previous.status === current.status &&
    previous.id === current.id && previous.text === current.text && previous.at === current.at &&
    previous.venue === current.venue && intentSymbol(previous) === intentSymbol(current) &&
    previous.tif === current.tif && previous.side === current.side && previous.reduceOnly === current.reduceOnly &&
    (current.orderType ?? 'LIMIT') === 'LIMIT' && new D(previous.price).eq(current.price) &&
    new D(previous.qty).eq(current.qty) && previous.filled === '0' && current.filled === '0' &&
    previous.average === null && current.average === null;
}

// 补差、回退与重启核对共用同一原号监听。先采证，再用完整终态提前唤醒一次查询。
export function watchPendingOrder(runtime: Runtime, jobId: string, pendingText: string) {
  const { book, link, now } = runtime;
  if (!link || link.notify || link.lost || !link.ws.alive || link.job !== jobId ||
      link.binding !== book.state.bindingVersion || link.ws.uid !== book.state.binding?.uid ||
      book.state.job?.plan.dividendMandate) return;
  let streamLost = false;
  const current = () => book.state.job?.id === jobId && book.state.job.pending?.text === pendingText &&
    book.state.bindingVersion === link.binding && book.state.binding?.uid === link.ws.uid;
  const events: OrderEvents = {
    live: () => !streamLost && runtime.link === link && link.ws.alive && current(),
  };
  const notify: NonNullable<(typeof link)['notify']> = (channel, data) => {
    if (!current() || (channel !== 'usertrades' && channel !== 'order')) return;
    try { capturePush(book, data, channel === 'usertrades'); }
    catch { streamLost = true; return; }
    if (channel !== 'order' || data.order_id !== book.evidence.pendingId || events.terminal ||
        !events.live() || book.evidence.pendingConflict) return;
    try {
      const pushed = pushedOrder(data, watchEvidence(book)!);
      if (pushed.terminal && cleanMakerReport(pushed) && book.state.pendingAt !== null &&
          pushed.at >= book.state.pendingAt - 1000 && pushed.at <= now() + 1000 && now() - pushed.at < 6000) {
        events.terminal = pushed;
        events.wake?.();
      }
    } catch { /* 残缺帧仍是反证，不能提前查询。 */ }
  };
  const lost = () => { streamLost = true; };
  link.notify = notify;
  link.lost = lost;
  return { events, detach() {
    if (link.notify === notify) link.notify = undefined;
    if (link.lost === lost) link.lost = undefined;
  } };
}

type Watch = NonNullable<ReturnType<typeof watchEvidence>>;

function terminalPolling(runtime: Runtime, client: CrossExClient, watch: Watch, opts?: PendingOptions) {
  const { book } = runtime;
  const pollSleep = opts?.pollSleep ?? runtime.pause;
  const events = opts?.events;
  const canExpedite = () => events?.live() && !book.evidence.pendingConflict &&
    !book.evidence.pendingIdentityConflict && !(client.readBackoff?.() ?? 0);
  const terminalSeen = () => events?.terminal?.text === watch.intent.text && events.terminal.id === watch.orderId;
  let consumed = false;
  const waitForTerminal = async (ms: number, sleep = pollSleep) => {
    if (!events || consumed || !canExpedite()) return sleep(ms);
    if (terminalSeen()) { consumed = true; return; }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        if (!terminalSeen() || !canExpedite()) return;
        consumed = true;
        resolve();
      };
      events.wake = wake;
      void sleep(ms).then(resolve, reject);
    }).finally(() => { events.wake = undefined; });
  };
  return { events, pollSleep, terminalSeen, canExpedite, waitForTerminal,
    get consumed() { return consumed; },
    set consumed(value: boolean) { consumed = value; },
  };
}

function cancellationWindow(runtime: Runtime, watch: Watch, jobId: string | undefined, waitMs: number, opts?: PendingOptions,
  assetClient?: CrossExClient) {
  const { book, now } = runtime;
  const binding = book.state.bindingVersion;
  const bound = (id: string) => id && book.evidence.pendingId === id && !book.evidence.pendingIdentityConflict &&
    (!assetClient || book.state.bindingVersion === binding) && book.state.job?.id === jobId &&
    book.state.job?.pending?.text === watch.intent.text && book.state.binding?.uid === watch.uid;
  const tryCancel = async (orderId: string) => {
    if (!runtime.cancelMaker || !bound(orderId)) return 'skip' as const;
    try {
      // 冻结首次实际撤查的触发条件。超时后的重撤、迟到推送均不能改写。
      if (opts?.cancelReason && !opts.cancelledFor) {
        try { opts.cancelledFor = opts.cancelReason(); }
        catch { opts.cancelledFor = 'unknown'; }
      }
      await runtime.cancelMaker(watch.intent, orderId);
      if (opts?.receipts) opts.receipts.cancelled = orderId;
      return 'sent' as const;
    } catch (error) {
      if (opts?.receipts) opts.receipts.uncertain = true;
      if (error instanceof CancelReplyError && (error.reason === 'timeout' || error.reason === 'network') &&
          !book.evidence.pendingIdentityConflict) return 'transient' as const;
      if (error instanceof OrderEvidence || error instanceof ContractError || book.evidence.pendingIdentityConflict) {
        return 'fatal' as const;
      }
      return 'transient' as const;
    }
  };
  const from = !opts?.cancelNow && (book.state.job?.hedgeCheck || runtime.link) ? book.state.pendingAt ?? now() : now();
  const hardDeadline = from + waitMs;
  let liveCancelBy = opts?.cancelBy ?? Infinity;
  const authorizedUntil = opts?.cancelNow ? Infinity : book.state.job?.validUntil ?? Infinity;
  const currentDeadline = () => Math.min(hardDeadline, liveCancelBy, authorizedUntil);
  let cancelAttempts = 0;
  let cancelNextAt = 0;
  let firstCancelAt = Infinity;
  const stopAt = () => Math.min(currentDeadline(), firstCancelAt) + 3000;
  let notice: { id: string; timer: ReturnType<typeof setTimeout>; expire: () => void } | undefined;
  // 查单与重撤共享首撤起算的三秒，慢响应和后续重撤均不能延长窗口。
  const cancel = async (id: string) => {
    const at = now();
    if (!cancelAttempts) firstCancelAt = at;
    cancelAttempts++;
    cancelNextAt = at + 1000;
    notice?.expire();
    const status = await tryCancel(id);
    if (status === 'fatal') cancelAttempts = MAX_CANCEL_ATTEMPTS;
    return status;
  };
  // 一张原单只有一个撤查窗口。首帧时钟跨越写回执、查询、补读和退避，
  // 只有对应补读完成、同窗撤单或退出原单时才释放。
  let cancelling: ReturnType<typeof cancel> | undefined;
  const events = opts?.events;
  function protectAsset(id = notice?.id) {
    if (!id || cancelAttempts || !bound(id)) return;
    const terminal = events?.terminal;
    if (terminal?.text === watch.intent.text && terminal.id === id && events?.live() &&
        !book.evidence.pendingConflict && !(assetClient?.readBackoff?.() ?? 0)) return;
    cancelling = cancel(id).finally(() => { cancelling = undefined; });
  }
  if (assetClient && events) {
    events.armAssetTimeout = (until, expire) => {
      const id = book.evidence.pendingId;
      if (!id || !bound(id) || notice || cancelAttempts) return;
      // 成功补读只释放时钟。冷却期内再次缺项仍能按刚核过的原号保护，不能等在途读取返回。
      events.rejectAsset = () => protectAsset(id);
      const timer = setTimeout(() => protectAsset(id), Math.max(0, Math.min(currentDeadline(), until) - now()));
      notice = { id, timer, expire };
      return () => {
        if (notice?.timer !== timer) return;
        clearTimeout(timer);
        notice = undefined;
      };
    };
  }
  // 已读取同号终态，等待私有读取排空时不再启动撤单。若结算失败，
  // finally 仍会按保留的原号和最新身份作保护性核对。
  function stopAssetTimer() {
    if (events) {
      events.armAssetTimeout = undefined;
      events.rejectAsset = undefined;
    }
    if (notice) clearTimeout(notice.timer);
  }
  function closeAssets() {
    stopAssetTimer();
    protectAsset();
    notice = undefined;
    return cancelling;
  }
  return {
    cancel, hardDeadline, currentDeadline, stopAt, protectAsset, stopAssetTimer, closeAssets,
    get cancelling() { return cancelling; },
    get attempts() { return cancelAttempts; },
    get nextAt() { return cancelNextAt; },
    get liveCancelBy() { return liveCancelBy; },
    set liveCancelBy(value: number) { liveCancelBy = value; },
  };
}

// 同步分派，直接返回原查询循环的 Promise，避免在撤余和核仓之间引入新的等待。
export function resolvePendingOrder(runtime: Runtime, client: CrossExClient, opts?: PendingOptions): Promise<Order> {
  const waitMs = opts?.waitMs ?? 0;
  return waitMs > 0 ? resolveMaker(runtime, client, waitMs, opts) : resolveImmediate(runtime, client, opts);
}

async function resolveMaker(runtime: Runtime, client: CrossExClient, waitMs: number, opts?: PendingOptions,
  placing?: ReturnType<typeof cancellationWindow>): Promise<Order> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const jobId = book.state.job?.id;
  const interruptibleSleep = opts?.sleep ?? runtime.pause;
  const polling = terminalPolling(runtime, client, watch, opts);
  const { events, pollSleep, canExpedite, terminalSeen, waitForTerminal } = polling;
  const window = placing ?? cancellationWindow(runtime, watch, jobId, waitMs, opts);
  const { currentDeadline, hardDeadline, cancel, stopAt } = window;

  function checkResting(order: Order, resting: Order | undefined, deferredOpen: boolean) {
    const latest = events?.terminal;
    // Discard only a copy of the original live order superseded by a
    // matching cancellation. Neither report settles the pending order.
    if (latest && terminalSeen() && canExpedite() && confirmedMakerCancel(latest, opts?.receipts) &&
        cleanMakerReport(order) && resting && sameRestingZero(resting, order) &&
        latest.filled === '0' && latest.at > order.at && now() - latest.at < 6000 &&
        book.state.pendingAt !== null && order.at >= book.state.pendingAt - 1000 &&
        !book.evidence.pendingOrderRegressed) {
      validateReport(book, latest);
      return 'stale';
    }
    return validateReport(book, order, 'pending', {
      cancelLaggingOpen: streamed || Boolean(book.state.job && splitOpenPlan(book.state.job.plan) && isMakerMode(book.state.job.plan.mode)),
      deferOlderOpen: !deferredOpen && !!canExpedite() && isMakerTif(watch.intent.tif) && cleanMakerReport(order)
        && book.state.pendingAt !== null && order.at >= book.state.pendingAt - 1000 && order.at <= now() + 1000,
    });
  }

  let nextRefreshAt = 0;
  let resting: Order | undefined;
  let deferredOpen = false;
  const korea = book.state.job && koreaPair(resolvePair(book.state.job.plan));
  const streamed = korea || !!runtime.link;
  while (true) {
    let checkedRefresh = false;
    let checkedAsset = false;
    if (opts?.assetPending?.() && !window.attempts && !terminalSeen() && !book.evidence.pendingPositive && !opts.shouldStop?.()) {
      const check = opts?.checkAsset?.(currentDeadline(), () => terminalSeen() && !!canExpedite());
      if (check) {
        checkedRefresh = checkedAsset = true;
        await check;
      }
    }
    if (!checkedRefresh && opts?.refreshCancelBy && window.liveCancelBy < hardDeadline && resting && !window.attempts &&
        !terminalSeen() && now() < currentDeadline() &&
        !book.evidence.pendingPositive && !book.evidence.pendingIdentityConflict && !book.evidence.pendingConflict &&
        !opts?.cancelNow && !runtime.stopping() && !opts?.shouldStop?.() && !book.state.job?.stopRequested &&
        book.state.job?.status === 'running' && canExpedite() && now() >= window.liveCancelBy - 2000 && now() >= nextRefreshAt) {
      nextRefreshAt = now() + 1000;
      checkedRefresh = true;
      const extended = await opts.refreshCancelBy(currentDeadline(), () => terminalSeen() && !!canExpedite());
      if (opts.assetPending?.() && !terminalSeen() && !book.evidence.pendingPositive && !opts.shouldStop?.()) continue;
      const maxUntil = book.state.job?.validUntil ?? Infinity;
      if (now() < currentDeadline() && extended !== null && extended > window.liveCancelBy) {
        window.liveCancelBy = Math.min(extended, hardDeadline, maxUntil);
      }
    }
    if (opts?.assetPending?.() && (opts.shouldStop?.() || runtime.stopping() ||
        book.evidence.pendingConflict || book.state.job?.stopRequested || book.state.job?.status !== 'running')) {
      window.protectAsset();
    }
    if (window.cancelling) await window.cancelling;
    const deadline = currentDeadline();
    // 成交推送可能领先查询。仅按已绑定的原号撤余，仍等终态核账后才对冲。
    const known = book.evidence.pendingId;
    // A clean full fill needs a lookup before a redundant cancellation.
    // If the read is inconclusive the normal stopNow path still cancels.
    const full = terminalSeen() && events?.terminal?.status === 'FILLED' && canExpedite();
    if (streamed && known && !book.evidence.pendingIdentityConflict && !window.attempts &&
        (now() >= deadline || (!full && (book.evidence.pendingPositive ||
          ((checkedAsset || resting?.id === known) && opts?.shouldStop?.() && (checkedRefresh || canExpedite())))))) {
      await cancel(known);
    }
    // 丢回执时可能一直没有受理号。未能首撤也要在每次新查原号之前核对截止。
    const limited = window.attempts ? client.readBackoff?.() ?? 0 : 0;
    if (now() + limited >= stopAt()) break;
    if (limited > 0) {
      // 私有推送不能提前解除限频。等待后再次核实截止和最新退避。
      await pollSleep(limited);
      continue;
    }
    let order: Order | null = null;
    let lookupFailed = false, staleCopy = false;
    // A lookup starting after the frame already covers it, even if the
    // original wake was suppressed by rate limiting or another interruption.
    if (terminalSeen()) polling.consumed = true;
    try {
      try {
        order = await client.lookup(watch.intent, watch.orderId, watch);
      } catch (error) {
        if (error instanceof OrderEvidence) {
          if (!error.unrelated) watch.record([{}]);
          throw error;
        }
        if (error instanceof ContractError) throw error;
        lookupFailed = true;
      }
      if (window.cancelling) await window.cancelling;
      if (!order && opts?.receipts) opts.receipts.uncertain = true;
      if (order) {
        rememberEvidence(watch, [order]);
        if (order.terminal) {
          const terminal = order;
          if (placing && terminal.id === watch.orderId && terminal.text === watch.intent.text) placing.stopAssetTimer();
          await runtime.reads.settle(watch.intent.text, () => settleMakerTerminal(book, now, terminal, opts));
          return terminal;
        }
        const verdict = checkResting(order, resting, deferredOpen);
        if (verdict === 'reread') {
          deferredOpen = true;
          order = null;
          book.update(s => logCheck(s.job!, now(), '挂单查询时间落后于已见证据', '丢弃旧活单，按原号再查'));
        } else if (verdict === 'stale') staleCopy = true;
        else resting = { ...order };
      }
    } catch (error) {
      // The fill may have arrived while lookup or settlement was pending.
      // Recheck the current binding and original order before protecting it.
      const report = events?.terminal;
      if (!window.attempts && report?.status === 'FILLED' && terminalSeen() && (!known || known === report.id) &&
          book.state.job?.id === jobId && book.state.job?.pending?.text === watch.intent.text &&
          book.state.binding?.uid === watch.uid) await cancel(report.id);
      throw error;
    }
    const partial = Boolean(streamed && book.evidence.pendingPositive);
    const stopNow = partial || Boolean(opts?.cancelNow)
      || runtime.stopping()
      || Boolean(opts?.shouldStop?.())
      || Boolean(book.state.job?.stopRequested)
      || book.state.job?.status !== 'running'
      || now() >= deadline;
    const knownId = order?.id ?? book.evidence.pendingId;
    if (stopNow && !staleCopy && knownId && window.attempts < MAX_CANCEL_ATTEMPTS && now() >= window.nextAt &&
        (!window.attempts || (!(client.readBackoff?.() ?? 0) && now() < stopAt())) &&
        book.evidence.pendingId === knownId && !book.evidence.pendingIdentityConflict) {
      const cancelRes = await cancel(knownId);
      if (cancelRes === 'sent' && window.attempts === 1 && order && now() < Math.min(deadline, stopAt()) &&
          (canExpedite() || (opts?.cancelNow && !runtime.stopping() && !book.state.job?.stopRequested &&
            !(client.readBackoff?.() ?? 0)))) {
        // One immediate REST confirmation after cancelling a verified live
        // order. A stale reply then falls back to the normal bounded waits.
        continue;
      }
    }
    const end = stopAt();
    if (now() >= end) break;
    // 通知可能在原号查询期间到达，不能再睡一个轮询周期才发起补读。
    if (!stopNow && !window.attempts && !terminalSeen() && opts?.assetPending?.()) continue;
    const backoff = lookupFailed || !window.attempts ? 500 : 250;
    const waitStepMs = Math.min(backoff, Math.max(0, (streamed && !stopNow ? deadline : end) - now()));
    // Stop, network failure and ordinary book noise must not spin the poller (#88).
    if (lookupFailed) await pollSleep(waitStepMs);
    else await waitForTerminal(waitStepMs, stopNow ? pollSleep : interruptibleSleep);
  }
  // 最后一轮等待或慢查期间才取得受理号时，仍按当前身份保护性首撤一次。
  const finalId = book.evidence.pendingId;
  if (finalId && !window.attempts) await cancel(finalId);
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

async function resolveImmediate(runtime: Runtime, client: CrossExClient, opts?: PendingOptions): Promise<Order> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const polling = terminalPolling(runtime, client, watch, opts);
  const { pollSleep, terminalSeen, waitForTerminal } = polling;
  let lookupFailed = false;
  let finalPollAt = 0;
  for (let i = 0; i < 3; i++) {
    if (i === 1) {
      finalPollAt = now() + 750;
      if (lookupFailed) await pollSleep(250);
      else await waitForTerminal(250);
    }
    // An early second lookup must not also bring the last fallback forward.
    if (i === 2) await pollSleep(polling.consumed ? Math.max(500, Math.min(750, finalPollAt - now())) : 500);
    let order: Order | null = null;
    try {
      order = await client.lookup(watch.intent, watch.orderId, watch);
    } catch (error) {
      if (error instanceof OrderEvidence) {
        if (!error.unrelated) watch.record([{}]);
        throw error;
      }
      if (error instanceof ContractError) throw error;
      lookupFailed = true;
      continue;
    }
    if (!order) continue;
    rememberEvidence(watch, [order]);
    if (order.terminal) {
      await runtime.reads.settle(watch.intent.text, () => settleImmediateTerminal(book, now, order, watch, opts));
      return order;
    }
    validateReport(book, order, 'pending', { cancelLaggingOpen: terminalSeen() });
  }
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

export interface SubmissionOptions extends PendingOptions, BatchCharge {
  firstCheck?: Job['hedgeCheck'];
  hedgeQuote?: Quote;
}

export async function submitAndWait(
  runtime: Runtime,
  intent: Intent,
  guard: () => void,
  opts?: SubmissionOptions,
): Promise<Order> {
  const { book, now, client } = runtime;
  // P2-28: 先校验连接与构造客户端再落盘 pending，避免凭据/锁失效造成确定未发单被误留 pending。
  const readApi = client();
  const guarded = () => {
    const cur = book.state.job;
    if (!cur || cur.pending?.text !== intent.text) throw conflict('委托状态已变化，拒绝发单');
    if ((cur.plan.exit || cur.conditionalExit) && !intent.reduceOnly) throw conflict('条件退出仅允许只减委托');
    guard();
  };
  const placeApi = client(guarded);
  guard();
  const shrinking = intent.text.startsWith('cx-i-') && book.state.job?.genericRepair?.shrinkNext;
  book.update(s => {
    s.inBatch = true;
    s.job!.pending = intent;
    s.job!.updatedAt = now();
    Object.assign(s, emptyEvidence());
    s.pendingAt = now();
    if (opts?.hedgeQuote) s.hedgeReference = hedgeReference(intent, opts.hedgeQuote, s.pendingAt);
    reserveBatchIntent(s.job!, intent, opts);
    if (opts?.firstCheck) s.job!.hedgeCheck = { ...opts.firstCheck, firstAt: s.pendingAt };
  });
  const watch = watchEvidence(book)!;
  const waitMs = opts?.waitMs ?? 0;
  const placing = opts?.checkAsset && waitMs > 0 && opts.events
    ? cancellationWindow(runtime, watch, book.state.job?.id, waitMs, opts, readApi) : undefined;
  try {
    try {
      const link = runtime.link;
      const ws = link && link.job === book.state.job?.id && link.binding === book.state.bindingVersion && link.ws.alive
        && link.ws.uid === book.state.binding?.uid && !book.state.job?.plan.dividendMandate &&
        (isMakerTif(intent.tif) || intent.tif === 'IOC') ? link.ws : undefined;
      // 私有下单回执可能先于订阅帧报告满成。仅本次完整回执可让首次查单排在撤余前。
      const events = opts?.events;
      if (ws && events && isMakerTif(intent.tif) && isGenericFirstText(intent.text)) {
        watch.observeFilledAck = report => {
          if (!events.terminal && events.live() && !opts.shouldStop?.() && !book.evidence.pendingOrderRegressed &&
              book.state.pendingAt !== null && report.at >= book.state.pendingAt - 1000 &&
              report.at <= now() + 1000 && now() - report.at < 6000) events.terminal = report;
        };
      }
      const orderId = await placeApi.place(intent, watch, ws, book.state.job?.plan.dividendMandate?.nativeA);
      watch.record([{ orderId }]);
      if (opts?.receipts) {
        opts.receipts.accepted = orderId;
        opts.receipts.acceptedAt = now();
      }
    } catch (error) {
      if (error instanceof OrderRejected) {
        placing?.protectAsset();
        await runtime.reads.settle(intent.text, () => {
          if (hasSubmissionEvidence(book.evidence) || hasUnboundPendingCandidate(book.evidence, book.state.pendingAt)) {
            if (!book.evidence.pendingConflict) watch.record([{ conflict: true }]);
            throw conflict('委托拒绝与已见证据不符，保留原号');
          }
          book.update(s => {
            s.job!.pending = null;
            if (opts?.firstCheck) delete s.job!.hedgeCheck;
            rejectBatchIntent(s, intent, now(), opts?.start);
            if (shrinking) {
              // No verified new exchange order exists to derive another size.
              // Never silently re-expand to the original amount on the next tick.
              const j = s.job!;
              delete j.autoResume;
              j.status = 'review';
              j.nextAt = null;
              j.message = '缩量补差未获受理，已停止自动恢复，请核对原单及持仓';
            }
            pauseLighterLimit(s.job!, error.code);
            Object.assign(s, emptyEvidence());
            s.pendingAt = null;
            s.job!.updatedAt = now();
          });
        });
        throw error;
      }
      // 结果未知：绝不重发，按原号有界核对
      if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
    }
    if (placing) return await resolveMaker(runtime, readApi, waitMs, opts, placing);
    return await resolvePendingOrder(runtime, readApi, opts);
  } finally {
    const cancelling = placing?.closeAssets();
    if (cancelling) await cancelling;
  }
}
