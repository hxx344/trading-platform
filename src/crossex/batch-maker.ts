import { isGenericHedgeText } from './order-identity.ts';
import { ContractError } from '../contracts.ts';
import { AccountDataError, cleanMakerReport, completeOpenOrderList, makerBase, projectAccountEvidence, pushedOrder } from './client.ts';
import { InvalidOpenProtection, type Market } from './market.ts';
import { openReadCheck } from './open-retry.ts';
import { capturePush, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, requireJobWindow, requirePlan } from './guards.ts';
import { accountMaxLevFor, hasContinuousReprice, intentSymbol, splitOpenPlan } from './pair.ts';
import { computePairPricing } from './pair-pricing.ts';
import { onlyMarketIssues } from './pricing.ts';
import { MAKER_CHASE_DEBOUNCE_MS, MAKER_TTL_MS } from './types.ts';
import type { Account, CrossExClient, Job, MakerAssetChecks, MakerCancelReason, PairConfig } from './types.ts';
import type { BatchControl, FirstPlan } from './batch-entry.ts';
import {
  isHarmlessGenericPositionPush, isHarmlessGenericAssetPush, isHarmlessGenericCloseAssetPush,
  isHarmlessSettledOrderEcho, restingAssetNotice, verifiedQueueEcho, classifyPostFirstPush, type HedgeGuardContext,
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
  assetChecks: MakerAssetChecks;
  asset?: { until: number; release: () => void };
  assetRetryAt?: number;
  reprice?: MakerCancelReason;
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
    streamLost: preLost, currentAccount: account, currentMarket: freshMarket, currentPricing: pricing,
    liveCancelBy: opening && (korea ? plan.korea : (makerMode && !plan.dividendMandate ? runtime.link : undefined))
      ? pricing.expiresAt : Infinity,
    accountChanges: 0, foreignAccountChanges: 0, hedgeGuardCtx: null, assetChecks: {},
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
    link.lost = () => {
      state.streamLost = true;
      state.accountChanges++;
      if (state.asset) events?.rejectAsset?.();
      control.wakePending();
    };
    const unsubscribe = observeMakerPrices(runtime, link, job, control, first, state, ruleRevoked, live, api);
    reads.replaceDetach(() => { unsubscribe(); link.notify = undefined; link.lost = undefined; });
  }
  const refreshCancelBy = opening && !korea && link && market.protectionPair && !plan.dividendMandate
    ? makerRefresh(runtime, link, api, job, control, first, state, events, live, ruleRevoked)
    : undefined;
  const checkAsset = (deadline: number, canWake: () => boolean) => {
    const notice = state.asset;
    if (!notice || !refreshCancelBy) return;
    const until = Math.min(deadline, notice.until);
    return refreshCancelBy(until, canWake, true).then(result => {
      if (state.asset === notice) finishAsset(state, result !== null && now() < until);
    });
  };
  return { state, link, events, positionHint, observing, live, ruleRevoked, refreshCancelBy, checkAsset };
}

function countAsset(state: MakerState, key: keyof MakerAssetChecks) {
  state.assetChecks[key] = (state.assetChecks[key] ?? 0) + 1;
}

function finishAsset(state: MakerState, ok: boolean) {
  if (!state.asset) return;
  state.asset.release();
  state.asset = undefined;
  countAsset(state, ok ? 'refreshed' : 'failed');
  if (!ok) state.reprice ??= 'asset';
}

type Link = NonNullable<Runtime['link']>;

function privateListener(
  runtime: Runtime, link: Link, api: CrossExClient, control: BatchControl, first: FirstPlan,
  state: MakerState, positionHint: PositionHint | undefined, events: OrderEvents | undefined, live: () => boolean,
): NonNullable<Link['notify']> {
  const { book, now } = runtime, jobId = control.jobId;
  const { wakePending, pair, opening, closing } = control;
  const { intentFirst, firstLeg, ownedMap } = first;
  return (channel, data, at) => {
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
          if (channel === 'asset' && opening && !state.reprice) {
            const t = now(), e = book.evidence, job = book.state.job;
            const eligible = pending.tif === 'POC' && !pending.reduceOnly && !control.korea &&
              job.plan.mode === 'maker' && splitOpenPlan(job.plan) && hasContinuousReprice(job) &&
              live() && !book.blocked && e.pendingId && !e.pendingPositive && e.pendingFill === '0' &&
              !e.pendingOrderRegressed && !e.pendingConflict && !e.pendingIdentityConflict &&
              Number.isSafeInteger(at) && at >= state.currentAccount.at && at <= t + 1000 &&
              t < state.liveCancelBy && t < job.validUntil && !(api.readBackoff?.() ?? 0);
            const notice = eligible && restingAssetNotice(data, state.currentAccount, pair, state.currentPricing.requiredMargin, uid);
            if (notice === 'echo') {
              countAsset(state, 'echo');
              return;
            }
            if (notice === 'refresh' && runtime.market.protectionPair && e.pendingOrderUpdate &&
                !state.asset && t >= (state.assetRetryAt ?? 0)) {
              const until = t + 350;
              const release = events?.armAssetTimeout?.(until, () => {
                finishAsset(state, false);
                wakePending();
              });
              if (release) {
                state.asset = { until, release };
                state.assetRetryAt = t + 1000;
                wakePending();
                return;
              }
            }
            const meta = makerBase(state.currentAccount);
            countAsset(state, !meta?.genericSingleUsdt && meta?.queueAvailable === undefined ? 'unverified' :
              data.coin === 'USDT' ? 'usdt' : 'other');
          }
          state.reprice ??= channel;
          if (channel === 'asset') events?.rejectAsset?.();
          wakePending();
        }
      }
      return;
    }
    if (channel !== 'usertrades' && channel !== 'order') return;
    const unmatched = data.text !== pending.text && (!book.evidence.pendingId || data.order_id !== book.evidence.pendingId);
    try { capturePush(book, data, channel === 'usertrades'); }
    catch { state.streamLost = true; }
    if (unmatched) {
      const evidence = book.evidence, sent = book.state.pendingAt, current = book.state.job;
      const echo = channel === 'order' && opening && pending.text === intentFirst.text && live() &&
        current?.pending?.text === intentFirst.text && hasContinuousReprice(current) &&
        evidence.pendingId && sent !== null && !evidence.pendingPositive && !evidence.pendingOrderRegressed &&
        !evidence.pendingConflict && !evidence.pendingIdentityConflict && evidence.pendingFill === '0' &&
        verifiedQueueEcho(data, current, pending, link.ws.uid, evidence.pendingId, sent, now());
      if (!echo) {
        state.reprice ??= channel === 'order' ? 'order' : 'trade';
        wakePending();
      }
    }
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

// 只允许向更容易成交的方向跟进一跳。原单更贵买入或更低卖出时必须立即撤核。
function immediateWithdrawal(
  runtime: Runtime, first: FirstPlan, state: MakerState, snap: Market, limit: string, until: number,
): MakerCancelReason | undefined {
  const { book, market, now } = runtime;
  const { makerLeg, firstLimit, plan, ownedMap, pricing, intentFirst } = first;
  const job = book.state.job, sent = book.state.pendingAt, e = book.evidence;
  const maker = makerLeg === 'A' ? snap.gate : snap.short;
  if (!job || job.pending?.text !== intentFirst.text || !hasContinuousReprice(job) || plan.action !== 'open' ||
      first.firstSide === first.secondSide || book.blocked || sent === null || !e.pendingId ||
      e.pendingConflict || e.pendingIdentityConflict || e.pendingOrderRegressed || e.pendingPositive ||
      e.pendingFill !== '0' || !maker.rule || new D(limit).minus(firstLimit).abs().gt(maker.rule.tick)) return 'chase';
  if (until >= Math.min(job.validUntil, state.liveCancelBy, sent + MAKER_TTL_MS)) return 'chase';
  if (!new D(firstLimit).mod(maker.rule.tick).isZero() || !new D(limit).mod(maker.rule.tick).isZero() ||
      market.isBookCurrent?.(snap.gate) === false || market.isBookCurrent?.(snap.short) === false) return 'market';
  const account = state.currentAccount, at = now();
  requireJobWindow(job, at);
  requirePlan(book.state, account, plan, at, job.done, job.startOwned ?? '0');
  const held = computePairPricing(snap, plan, account, ownedMap, at, job.done, firstLimit);
  const px = makerLeg === 'A' ? held.gateLimit : held.shortLimit;
  if (held.next !== pricing.next || held.nextB !== pricing.nextB) return 'size';
  if (held.errors.length || held.waitForSpread || !px || !new D(px).eq(firstLimit) ||
      until >= held.expiresAt ||
      !held.requiredMargin || !state.currentPricing.requiredMargin ||
      new D(held.requiredMargin).gt(state.currentPricing.requiredMargin)) return 'risk';
  runtime.checkL205BeforeOpen?.(plan, null, false);
}

function observeMakerPrices(
  runtime: Runtime, link: Link, job: Job, control: BatchControl, first: FirstPlan, state: MakerState, ruleRevoked: () => boolean,
  live: () => boolean, api: CrossExClient,
) {
  const { book, now } = runtime;
  const { wakePending, korea } = control;
  const { firstLeg, secondLeg, intentFirst, plan, ownedMap, makerLeg, firstLimit, firstSide } = first;
  let timer: ReturnType<typeof setTimeout> | undefined, due = 0;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    due = 0;
  };
  const withdraw = (reason: MakerCancelReason) => {
    clear();
    if (book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive) return;
    state.reprice ??= reason;
    wakePending();
  };
  const unsubscribe = link.prices.onUpdate(event => {
    if (event === 'disconnect') { state.streamLost = true; wakePending(); return; }
    if ((event !== firstLeg.venue && (korea || event !== secondLeg.venue)) ||
        book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive || state.reprice) return;
    if (ruleRevoked()) { wakePending(); return; }
    const snap = link.prices.snapshot(job.plan);
    if (!snap) { if (timer !== undefined) withdraw('market'); return; }
    if (!korea) {
      // The quote may be clamped by the opposite leg's spread target.
      // Recompute that bound instead of blindly chasing the raw top.
      const current = computePairPricing(snap, plan, state.currentAccount, ownedMap, now(), job.done);
      const limit = makerLeg === 'A' ? current.gateLimit : current.shortLimit;
      if (current.errors.length || current.waitForSpread || !limit) return withdraw(
        current.waitForSpread || onlyMarketIssues(current) ? 'market' : 'risk');
      if (plan.mode === 'maker' && splitOpenPlan(plan) &&
          (current.next !== first.pricing.next || current.nextB !== first.pricing.nextB)) return withdraw('size');
      const atOriginal = new D(limit).eq(firstLimit);
      if (atOriginal && !due) return;
      if (firstSide === 'BUY' ? new D(limit).lt(firstLimit) : new D(limit).gt(firstLimit)) return withdraw('priceGuard');
      // 只在首次偏移启动定时器。后续推送不能滚动延长窗口，静默时也必须唤醒原号撤查。
      const t = now();
      const until = due || t + MAKER_CHASE_DEBOUNCE_MS;
      try {
        if (t >= until || !live() || (api.readBackoff?.() ?? 0) > 0) return withdraw('chase');
        const reason = immediateWithdrawal(runtime, first, state, snap, limit, until);
        if (reason) return withdraw(reason);
        // 回摆只消除追价动机。复核期间超时或已有风险信号，仍须原号撤查。
        if (now() >= until) return withdraw('chase');
        if (atOriginal) return clear();
      } catch { return withdraw('risk'); }
      if (timer === undefined) {
        due = until;
        timer = setTimeout(() => withdraw('chase'), Math.max(0, due - now()));
      }
      return;
    }
    const quote = makerLeg === 'A' ? snap.gate : snap.short;
    const top = firstSide === 'BUY' ? quote.bid : quote.ask;
    if (top && !new D(top).eq(firstLimit)) { state.reprice ??= 'chase'; wakePending(); }
  });
  return () => { clear(); unsubscribe(); };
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
  return async (deadline: number, canWake: () => boolean, assetOnly = false): Promise<number | null> => {
    if (invalidated() || now() >= deadline) return null;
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
        state.reprice ??= 'refresh';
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
    return extendProtection(runtime, link, job, control, first, state, nextAcc, deadline, assetOnly);
  };
}

function extendProtection(
  runtime: Runtime, link: Link, job: Job, control: BatchControl, first: FirstPlan,
  state: MakerState, nextAcc: Account, deadline: number, assetOnly: boolean,
) {
  const { book, now, market } = runtime;
  const { wakePending, pair: { legA, legB } } = control;
  const { intentFirst, firstLeg, plan, ownedMap, pricing, makerLeg, firstLimit } = first;
  const reprice = (reason: MakerCancelReason) => {
    state.reprice ??= reason;
    wakePending();
    return null;
  };
  const t = now();
  if (nextAcc.uid !== book.state.binding?.uid || nextAcc.openBlocked ||
      !Number.isSafeInteger(nextAcc.at) || t - nextAcc.at < 0 || t - nextAcc.at >= 6000) {
    return reprice('risk');
  }
  if (!completeOpenOrderList(nextAcc.openOrders)) {
    return reprice('order');
  }
  // 挂单已离场（成交或撤单）时不延长有效期也不抢发多余撤单，直接交给紧随其后的 lookup 读取终态。
  if (nextAcc.openOrders.length === 0) return null;
  if (!sameSymbolPositions(nextAcc, ownedMap) || nextAcc.positionVersion !== state.currentAccount.positionVersion) {
    return reprice('position');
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
    return reprice('order');
  }
  const cleanAcc: Account = { ...nextAcc, openOrders: [] };
  try {
    projectAccountEvidence(nextAcc, cleanAcc);
    requireJobWindow(book.state.job!, t);
    requirePlan(book.state, cleanAcc, plan, t, job.done, job.startOwned ?? '0');
  } catch {
    return reprice('risk');
  }
  if (accountMaxLevFor(cleanAcc, legA.symbol) === null || accountMaxLevFor(cleanAcc, legB.symbol) === null) {
    return reprice('risk');
  }
  const nextSnap = link.prices.snapshot(plan);
  if (!nextSnap) return null;
  if (market.isBookCurrent?.(nextSnap.gate) === false || market.isBookCurrent?.(nextSnap.short) === false) {
    return reprice('market');
  }
  const nextPricing = computePairPricing(nextSnap, plan, cleanAcc, ownedMap, t, job.done);
  const nextLimit = makerLeg === 'A' ? nextPricing.gateLimit : nextPricing.shortLimit;
  if (nextPricing.errors.length || nextPricing.waitForSpread || !nextLimit ||
      !new D(nextLimit).eq(firstLimit) || nextPricing.next !== pricing.next ||
      nextPricing.nextB !== pricing.nextB || !nextPricing.requiredMargin ||
      (pricing.requiredMargin && new D(nextPricing.requiredMargin).gt(pricing.requiredMargin))) {
    return reprice('refresh');
  }
  if (now() >= deadline) return null;
  try {
    runtime.priceRisk?.(nextPricing, nextSnap, cleanAcc);
    runtime.checkL205BeforeOpen?.(plan, null, false);
  } catch {
    return reprice('risk');
  }
  const nextDeadline = Math.min(nextPricing.expiresAt, book.state.job!.validUntil);
  if (assetOnly) {
    // 补读必须覆盖通知且真实报告可用余额，不能借本次检查推迟原撤查时钟。
    const meta = makerBase(nextAcc), primary = meta?.assets.get('CROSSEX/USDT');
    const debit = meta && D.max(0, new D(meta.rawAvailable).minus(nextAcc.available));
    const required = D.max(pricing.requiredMargin ?? 0, state.currentPricing.requiredMargin ?? 0, nextPricing.requiredMargin);
    if (!meta?.genericSingleUsdt || !primary?.available || !primary.balance || !debit ||
        !nextAcc.maintenanceMargin || new D(nextAcc.maintenanceMargin).gt(nextAcc.initialMargin) ||
        !state.asset || nextAcc.at < state.asset.until - 350 ||
        now() >= deadline || nextDeadline <= now() ||
        !hasContinuousReprice(book.state.job!) || book.evidence.pendingOrderRegressed ||
        D.min(meta.rawAvailable, primary.available, primary.balance,
          new D(nextAcc.equity).minus(nextAcc.initialMargin)).minus(debit).lt(required)) return null;
    state.currentAccount = cleanAcc;
    return state.liveCancelBy;
  }
  if (now() >= deadline || nextDeadline <= state.liveCancelBy) return null;
  state.currentAccount = cleanAcc;
  state.currentMarket = nextSnap;
  state.currentPricing = nextPricing;
  state.liveCancelBy = nextDeadline;
  return nextDeadline;
}
