import { isGenericHedgeText } from './order-identity.ts';
import { ContractError } from '../contracts.ts';
import { AccountDataError, cleanMakerReport, completeOpenOrderList, projectAccountEvidence, pushedOrder } from './client.ts';
import { InvalidOpenProtection, type Market } from './market.ts';
import { openReadCheck } from './open-retry.ts';
import { capturePush, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, requireJobWindow, requirePlan } from './guards.ts';
import { accountMaxLevFor, intentSymbol } from './pair.ts';
import { computePairPricing } from './pair-pricing.ts';
import type { Account, CrossExClient, Job, PairConfig } from './types.ts';
import type { BatchControl, FirstPlan } from './batch-entry.ts';
import {
  isHarmlessGenericPositionPush, isHarmlessGenericAssetPush, isHarmlessGenericCloseAssetPush,
  isHarmlessSettledOrderEcho, classifyPostFirstPush, type HedgeGuardContext,
} from './batch-push.ts';
import { sameSymbolPositions, type PositionHint } from './batch-settlement.ts';
import type { OrderEvents } from './batch-terminal.ts';

// 批前读账、挂单和首腿结清后分开使用推送。批内只保留一份可刷新的保护快照。
export function bufferMakerReads() {
  let initialLink: Runtime['link'];
  let initialVersion: number | undefined;
  const prePushes: Array<{ channel: string; data: Record<string, unknown>; at: number }> = [];
  let preLost = false;
  let preOverflow = false;
  let preFlushed = false;
  let detach: (() => void) | undefined;
  return {
    capture(runtime: Runtime) {
      initialLink = runtime.link;
      initialVersion = initialLink?.version;
      // Buffer private WS pushes during readBatchInputs so harmless routine
      // position/asset ticks do not bump link.version and false-pause the batch.
      if (initialLink && !initialLink.notify) {
        const capturedLink = initialLink;
        capturedLink.notify = (channel, data, at) => {
          if (prePushes.length >= 64) { preOverflow = true; return; }
          prePushes.push({ channel, data, at });
        };
        capturedLink.lost = () => { preLost = true; };
        detach = () => {
          if (!preFlushed && (preOverflow || prePushes.length > 0)) capturedLink.version++;
          if (capturedLink.notify) capturedLink.notify = undefined;
          if (capturedLink.lost) capturedLink.lost = undefined;
        };
      }
    },
    get initialLink() { return initialLink; },
    get initialVersion() { return initialVersion; },
    get preLost() { return preLost; },
    flush(link: Runtime['link'], getUid: () => string | undefined, now: () => number,
      job: Job, pair: PairConfig, opening: boolean, ownedMap: FirstPlan['ownedMap'], state: MakerState) {
      preFlushed = true;
      if (link && (preOverflow || prePushes.length > 0)) {
        const uid = getUid();
        const pushNow = now();
        const preDirty = preOverflow || prePushes.some(({ channel, data }) => {
          if (channel === 'position') {
            return !isHarmlessGenericPositionPush(data, state.currentAccount, pair, ownedMap, uid, pushNow);
          }
          if (channel === 'asset') {
            return opening
              ? !isHarmlessGenericAssetPush(data, state.currentAccount, pair, state.currentPricing.requiredMargin, uid)
              : !isHarmlessGenericCloseAssetPush(data, state.currentAccount, pair, uid);
          }
          if (channel === 'order') {
            return !isHarmlessSettledOrderEcho(data, job, uid, pushNow);
          }
          return true;
        });
        if (preDirty) link.version++;
      }
    },
    replaceDetach(fn: () => void) { detach = fn; },
    detach() { detach?.(); },
  };
}

export type MakerReads = ReturnType<typeof bufferMakerReads>;
interface MakerState {
  streamLost: boolean;
  reprice: boolean;
  currentAccount: Account;
  currentMarket: Market;
  currentPricing: FirstPlan['pricing'];
  liveCancelBy: number;
  accountChanges: number;
  foreignAccountChanges: number;
  hedgeGuardCtx: HedgeGuardContext | null;
}

export type MakerMonitor = ReturnType<typeof observeFirstOrder>;

export function observeFirstOrder(
  runtime: Runtime, job: Job, control: BatchControl, reads: MakerReads, first: FirstPlan,
  api: CrossExClient, account: Account, freshMarket: Market,
) {
  const { book, now, market } = runtime;
  const { opening, pair, korea, notRunning } = control;
  const { plan, makerMode, pricing, ownedMap } = first;
  const { initialVersion, preLost } = reads;
  const jobId = control.jobId;
  const state: MakerState = {
    streamLost: preLost, reprice: false, currentAccount: account, currentMarket: freshMarket, currentPricing: pricing,
    liveCancelBy: opening && (korea ? plan.korea : (makerMode && !plan.dividendMandate ? runtime.link : undefined))
      ? pricing.expiresAt : Infinity,
    accountChanges: 0, foreignAccountChanges: 0, hedgeGuardCtx: null,
  };
  // 任一腿交易规则授权被撤销就沿原号撤查。盘口流可能已经撤盘，不能只依赖下一帧。
  const ruleRevoked = () => makerMode && [state.currentMarket.gate, state.currentMarket.short].some(q =>
    (q.venue === 'ASTER' || (q.venue === 'HYPERLIQUID' && q.rule?.hlMaxNotional)) && market.isBookCurrent?.(q) === false);
  const link = makerMode && !plan.dividendMandate ? runtime.link : undefined;
  reads.flush(link, () => book.state.binding?.uid, now, job, pair, opening, ownedMap, state);
  const observing = () => !state.streamLost && !!link && link === runtime.link && link.ws.alive &&
    link.job === jobId && link.binding === book.state.bindingVersion && link.ws.uid === book.state.binding?.uid &&
    link.version === initialVersion;
  const live = () => !notRunning() && observing();
  const events: OrderEvents | undefined = link ? { live } : undefined;
  const positionHint: PositionHint | undefined = link && !korea ? {
    live: () => live() && !book.blocked && !book.state.job?.pending && !book.state.job?.ioc &&
      !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict,
  } : undefined;
  if (link) {
    link.prices.track(market, job.plan, freshMarket);
    link.notify = privateListener(runtime, link, api, control, first, state, positionHint, events, live);
    link.lost = () => { state.streamLost = true; state.accountChanges++; control.wakePending(); };
    const unsubscribe = observeMakerPrices(runtime, link, job, control, first, state, ruleRevoked);
    reads.replaceDetach(() => { unsubscribe(); link.notify = undefined; link.lost = undefined; });
  }
  const refreshCancelBy = opening && !korea && link && market.protectionPair && !plan.dividendMandate
    ? makerRefresh(runtime, link, api, job, control, first, state, events, live, ruleRevoked)
    : undefined;
  return { state, link, events, positionHint, observing, live, ruleRevoked, refreshCancelBy };
}

type Link = NonNullable<Runtime['link']>;

function privateListener(
  runtime: Runtime, link: Link, api: CrossExClient, control: BatchControl, first: FirstPlan,
  state: MakerState, positionHint: PositionHint | undefined, events: OrderEvents | undefined, live: () => boolean,
): NonNullable<Link['notify']> {
  const { book, now } = runtime, jobId = control.jobId;
  const { wakePending, pair, opening, closing } = control;
  const { intentFirst, firstLeg, ownedMap } = first;
  return (channel, data) => {
    if (book.state.job?.id !== jobId || book.state.bindingVersion !== link.binding) return;
    const { hedgeGuardCtx } = state;
    const activePending = book.state.job.pending;
    // 仅提示重读。照常记录账户变化，并在核仓后做原有的临发复核。
    if (channel === 'position' && positionHint && !positionHint.ready && positionHint.live() &&
        hedgeGuardCtx && !hedgeGuardCtx.account && data.symbol === firstLeg.symbol && !(api.readBackoff?.() ?? 0) &&
        typeof data.update_time === 'string' && Number(data.update_time) >= hedgeGuardCtx.firstOrder.at &&
        isHarmlessGenericPositionPush(data, state.currentAccount, pair, hedgeGuardCtx.ownedMap, book.state.binding?.uid, now())) {
      positionHint.ready = true;
      positionHint.wake?.();
    }
    if (activePending?.text !== intentFirst.text) {
      const refsPending = !!activePending && (
        !isGenericHedgeText(activePending.text) ||
        data.text === activePending.text ||
        data.client_order_id === activePending.text ||
        (book.evidence.pendingId != null && data.order_id === book.evidence.pendingId)
      );
      if (refsPending) {
        state.accountChanges++;
      } else {
        const kind = classifyPostFirstPush(
          channel, data, state.currentAccount, pair, book.state.binding?.uid, closing,
          state.currentPricing.requiredMargin, now(), hedgeGuardCtx, book.state.job,
        );
        if (kind === 'critical') state.accountChanges++;
        else if (kind === 'foreign') state.foreignAccountChanges++;
      }
    }
    if (!book.state.job.pending) return;
    const pending = book.state.job.pending;
    if (channel === 'position' || channel === 'asset') {
      if (pending.text === intentFirst.text) {
        const uid = book.state.binding?.uid;
        const harmless = channel === 'position'
          ? isHarmlessGenericPositionPush(data, state.currentAccount, pair, ownedMap, uid, now())
          : opening
            ? isHarmlessGenericAssetPush(data, state.currentAccount, pair, state.currentPricing.requiredMargin, uid)
            : isHarmlessGenericCloseAssetPush(data, state.currentAccount, pair, uid);
        if (!harmless) {
          state.reprice = true;
          wakePending();
        }
      }
      return;
    }
    if (channel !== 'usertrades' && channel !== 'order') return;
    if (data.text !== pending.text && (!book.evidence.pendingId || data.order_id !== book.evidence.pendingId)) {
      state.reprice = true;
      wakePending();
    }
    try { capturePush(book, data, channel === 'usertrades'); }
    catch { state.streamLost = true; }
    if (events && channel === 'order' && data.order_id === book.evidence.pendingId &&
        events.terminal?.text !== pending.text && live() && !book.evidence.pendingConflict) {
      try {
        const order = pushedOrder(data, watchEvidence(book)!);
        if (order.terminal && cleanMakerReport(order) && book.state.pendingAt !== null &&
            order.at >= book.state.pendingAt - 1000 && order.at <= now() + 1000 && now() - order.at < 6000) {
          events.terminal = order;
          events.wake?.();
        }
      } catch { /* Incomplete frames still count as evidence, never as fast confirmation. */ }
    }
    if (book.evidence.pendingPositive || book.evidence.pendingConflict || state.streamLost) wakePending();
  };
}

function observeMakerPrices(
  runtime: Runtime, link: Link, job: Job, control: BatchControl, first: FirstPlan, state: MakerState, ruleRevoked: () => boolean,
) {
  const { book, now } = runtime;
  const { wakePending, korea } = control;
  const { firstLeg, secondLeg, intentFirst, plan, ownedMap, makerLeg, firstLimit, firstSide } = first;
  return link.prices.onUpdate(event => {
    if (event === 'disconnect') { state.streamLost = true; wakePending(); return; }
    if ((event !== firstLeg.venue && (korea || event !== secondLeg.venue)) ||
        book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive) return;
    if (ruleRevoked()) { wakePending(); return; }
    const snap = link.prices.snapshot(job.plan);
    if (!snap) return;
    if (!korea) {
      // The quote may be clamped by the opposite leg's spread target.
      // Recompute that bound instead of blindly chasing the raw top.
      const current = computePairPricing(snap, plan, state.currentAccount, ownedMap, now(), job.done);
      const limit = makerLeg === 'A' ? current.gateLimit : current.shortLimit;
      if (current.errors.length || current.waitForSpread || !limit || !new D(limit).eq(firstLimit)) {
        state.reprice = true;
        wakePending();
      }
      return;
    }
    const quote = makerLeg === 'A' ? snap.gate : snap.short;
    const top = firstSide === 'BUY' ? quote.bid : quote.ask;
    if (top && !new D(top).eq(firstLimit)) { state.reprice = true; wakePending(); }
  });
}

function makerRefresh(
  runtime: Runtime, link: Link, api: CrossExClient, job: Job, control: BatchControl, first: FirstPlan,
  state: MakerState, events: OrderEvents | undefined, live: () => boolean, ruleRevoked: () => boolean,
) {
  const { book, now, market } = runtime;
  const { notRunning, wakePending } = control;
  const { intentFirst, plan } = first;
  const invalidated = () => !live() || state.reprice || notRunning() || ruleRevoked() ||
    book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive ||
    book.evidence.pendingConflict || book.evidence.pendingIdentityConflict || (api.readBackoff?.() ?? 0) > 0;
  return async (deadline: number, canWake: () => boolean): Promise<number | null> => {
    if (invalidated()) return null;
    let ok: boolean;
    let nextAcc: Account;
    // 在启动两个读取前先安装唤醒。推送、停发或旧截止先到时，立刻按原号
    // 撤查。读取本身仍受原 HTTP 超时约束，晚到的结果不得改动共享快照。
    let active = true;
    const refreshActive = () => active && now() < deadline && live() && !state.reprice &&
      book.state.job?.pending?.text === intentFirst.text && !book.evidence.pendingPositive &&
      !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict;
    let interrupt!: () => void;
    const interrupted = new Promise<null>(resolve => {
      interrupt = () => { active = false; resolve(null); };
    });
    // 仅终态提示要再查一次限频。正成交、风险和停止仍直接中断保活。
    const wakeTerminal = () => { if (canWake()) interrupt(); };
    control.setWake(interrupt);
    if (events) events.wake = wakeTerminal;
    const timer = setTimeout(interrupt, Math.max(0, deadline - now()));
    try {
      const refreshed = await Promise.race([
        interrupted,
        Promise.all([
          link.prices.refreshProtection(market, plan, refreshActive),
          api.account(undefined, openReadCheck(runtime), { refreshActive }),
        ]),
      ]);
      if (!refreshed || !refreshActive()) return null;
      [ok, nextAcc] = refreshed;
    } catch (error) {
      if (error instanceof InvalidOpenProtection || error instanceof AccountDataError || error instanceof ContractError) {
        state.reprice = true;
        wakePending();
      }
      return null;
    } finally {
      active = false;
      clearTimeout(timer);
      control.clearWake(interrupt);
      if (events?.wake === wakeTerminal) events.wake = undefined;
    }
    if (!ok || invalidated()) return null;
    return extendProtection(runtime, link, job, control, first, state, nextAcc, deadline);
  };
}

function extendProtection(
  runtime: Runtime, link: Link, job: Job, control: BatchControl, first: FirstPlan,
  state: MakerState, nextAcc: Account, deadline: number,
) {
  const { book, now, market } = runtime;
  const { wakePending, pair: { legA, legB } } = control;
  const { intentFirst, firstLeg, plan, ownedMap, pricing, makerLeg, firstLimit } = first;
  const reprice = () => {
    state.reprice = true;
    wakePending();
    return null;
  };
  const t = now();
  if (nextAcc.uid !== book.state.binding?.uid || nextAcc.openBlocked ||
      !Number.isSafeInteger(nextAcc.at) || t - nextAcc.at < 0 || t - nextAcc.at >= 6000) {
    return reprice();
  }
  if (!completeOpenOrderList(nextAcc.openOrders)) {
    return reprice();
  }
  // 挂单已离场（成交或撤单）时不延长有效期也不抢发多余撤单，直接交给紧随其后的 lookup 读取终态。
  if (nextAcc.openOrders.length === 0) return null;
  if (!sameSymbolPositions(nextAcc, ownedMap) || nextAcc.positionVersion !== state.currentAccount.positionVersion) {
    return reprice();
  }
  const own = nextAcc.openOrders.length === 1 ? nextAcc.openOrders[0]! : undefined;
  const sameOwn = Boolean(
    own && cleanMakerReport(own) && book.evidence.pendingId && own.id === book.evidence.pendingId &&
    own.text === intentFirst.text && intentSymbol(own) === firstLeg.symbol && own.venue === firstLeg.venue &&
    own.side === intentFirst.side && own.tif === intentFirst.tif && own.reduceOnly === intentFirst.reduceOnly &&
    (own.orderType ?? 'LIMIT') === 'LIMIT' && new D(own.price).eq(intentFirst.price) &&
    new D(own.qty).eq(intentFirst.qty) && own.filled === '0' && own.average === null &&
    !own.rejection && !own.rejectionCode && !own.terminal && ['NEW', 'OPEN'].includes(own.status),
  );
  if (!sameOwn) {
    return reprice();
  }
  const cleanAcc: Account = { ...nextAcc, openOrders: [] };
  try {
    projectAccountEvidence(nextAcc, cleanAcc);
    requireJobWindow(book.state.job!, t);
    requirePlan(book.state, cleanAcc, plan, t, job.done, job.startOwned ?? '0');
  } catch {
    return reprice();
  }
  if (accountMaxLevFor(cleanAcc, legA.symbol) === null || accountMaxLevFor(cleanAcc, legB.symbol) === null) {
    return reprice();
  }
  const nextSnap = link.prices.snapshot(plan);
  if (!nextSnap) return null;
  if (market.isBookCurrent?.(nextSnap.gate) === false || market.isBookCurrent?.(nextSnap.short) === false) {
    return reprice();
  }
  const nextPricing = computePairPricing(nextSnap, plan, cleanAcc, ownedMap, t, job.done);
  const nextLimit = makerLeg === 'A' ? nextPricing.gateLimit : nextPricing.shortLimit;
  if (nextPricing.errors.length || nextPricing.waitForSpread || !nextLimit ||
      !new D(nextLimit).eq(firstLimit) || nextPricing.next !== pricing.next ||
      nextPricing.nextB !== pricing.nextB || !nextPricing.requiredMargin ||
      (pricing.requiredMargin && new D(nextPricing.requiredMargin).gt(pricing.requiredMargin))) {
    return reprice();
  }
  if (now() >= deadline) return null;
  try {
    runtime.priceRisk?.(nextPricing, nextSnap, cleanAcc);
    runtime.checkL205BeforeOpen?.(plan, null, false);
  } catch {
    return reprice();
  }
  const nextDeadline = Math.min(nextPricing.expiresAt, book.state.job!.validUntil);
  if (now() >= deadline || nextDeadline <= state.liveCancelBy) return null;
  state.currentAccount = cleanAcc;
  state.currentMarket = nextSnap;
  state.currentPricing = nextPricing;
  state.liveCancelBy = nextDeadline;
  return nextDeadline;
}
