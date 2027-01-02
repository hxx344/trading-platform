import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ContractError } from '../contracts.ts';
import { disarmAdl } from './adl-outcome.ts';
import { retainFillEvidence } from './batch-budget.ts';
import { disputedClose } from './batch-rules.ts';
import { completeAccountLists, completeOpenOrderList, confirmedRuleIssue, fokZeroKey, isFatalOrderRejection, makerBase, OrderEvidence, OrderRejected, ReadFailure, readVeto, tightenAccountAvailable } from './client.ts';
import { D, isFlat, matched, requireCurrent, requireJobWindow, requireLeverageReady, requireOwned, requirePlan, residualInfo } from './guards.ts';
import { accountWithKoruVeto, disputedFirstMessage, hasPrivateRead, hasSubmissionEvidence, hasUnboundPendingCandidate, koruVetoWatch, rememberEvidence, validateReport, watchEvidence, type privateReads } from './evidence.ts';
import { MAX_KORU_REFUSALS, hasUnindexedKoruZero, isKoruRepair, rememberKoruRefusal, rememberKoruSettlement, verifyKoruDispute } from './koru-hedge-veto.ts';
import { executePairBatch, reconcileGenericPending } from './generic-exec.ts';
import { verifyBatchPositions } from './batch-positions.ts';
import { hedgeCloseFence } from './batch-settlement.ts';
import { autoCloseSource, discardManualBalance, observeManualBalance, verifyManualBalance } from './service-balance-position.ts';
import { recordFirstLegResult, rejectPause } from './entry-rejects.ts';
import { conflict, correctKoruZero, emptyEvidence, flat, rememberCloseZero, venues, type Book, type Ledger } from './ledger.ts';
import { otherLegResult } from './pair-leverage.ts';
import type { MarketFeed } from './market.ts';
import { canAutoResume, accountLevFor, closeOrderSide, isLegacyExecution, isLegacyKoruPair, isLegacyVenue, legacyKoruSymbol, openOrderSide, pairKey, resolveMakerLeg, resolvePair, resolveRoleSpecs, splitOpenPlan } from './pair.ts';
import { koruWaitRisk, onlyMarketIssues, planHedgeSlice, priceBalance, pricePlan } from './pricing.ts';
import { MarketMoved } from './maker-market.ts';
import { advanceOrWaitOpen, executionReason, finishOpenCheck, logCheck, openReadCheck, readBatchInputs, waitForOpen } from './open-retry.ts';
import { rebalanceAbsentAfter, rebalanceConflictHandoffAfter, resolvePendingRebalance } from './rebalance.ts';
import { applyMakerTerminalDraft, executeMaker, makerGap, readAccountAfterSettled, recoverMaker, requireIntent, type SettledOrder } from './rpi.ts';
import { checkAssetFeed, recordVerifiedIdleLink, recheckMakerGroup, settledMakerGroup, verifyReconnectedPositions, type MakerLink } from './maker-state.ts';
import { advanceKoruFok, applyKoruFill, clearMatchedKoruRepair, inferPendingHedge } from './koru-settlement.ts';
import { awaitingKoruShort, captureKoruFill, checkKoruResidualIdentity, koruDispatchGuard, recordKoruBasis, recordKoruShortCheck,
  rememberKoruPositions, requireKoruHedge, stopKoruPlan, verifyKoruCorrectionPositions, verifyKoruShort } from './koru-basis.ts';
import { koruBalanceKind, koruFokBatch, makerBatch } from './order-identity.ts';
import { iocBatch, isFokMode, isGenericLimitIoc, isJobFok, isMakerMode, isMakerTif, MAKER_MODES, usesKoruOpenRecovery, usesMarketHedge } from './types.ts';
import type { Account, BalancePreview, CrossExClient, EvidenceWatch, Intent, Job, LegacyVenue, Order, Venue } from './types.ts';

export { inferPendingHedge };

const samePositions = (a: Record<LegacyVenue, string>, b: Record<LegacyVenue, string>) =>
  venues.every(v => new D(a[v]).eq(b[v]));

const HEDGE_POLL_MS = 2000;
const HEDGE_BACKOFF_MS = [2000, 4000, 8000, 15_000, 30_000] as const;
const MAX_CONSECUTIVE_REJECTS = 10;

export interface Runtime {
  /** 同绑定全户按合约记录的持仓身份变化次数，初次取得身份不计。 */
  positionEpoch?: (symbol: string) => number;
  /** 当前绑定在本次服务运行期间是否已观察过该合约的非空持仓，不能据此认领仓号。 */
  positionSeen?: (symbol: string) => boolean;
  /** 全户空仓与非空之间的转换次数，首次观察不计，与仓号代次独立。 */
  positionStateEpoch?: (symbol: string) => number;
  /** 本段首条非空回报的身份代次及完整性。null 为已见空仓，undefined 为尚无观察。 */
  positionSegment?: (symbol: string) => Readonly<{ epoch: number; complete: boolean }> | null | undefined;
  /** 分仓之前的原始全户读数，保留私有证据，只可用于否决。 */
  latestAccount?: () => Account | undefined;
  portfolioScope?: string;
  priceRisk?(pricing: import('./pricing.ts').Pricing, market: import('./market.ts').Market, account: import('./types.ts').Account): void;
  checkDividend?: (plan: Job['plan'], market: import('./market.ts').Market, account: Account) => void;
  link?: MakerLink;
  prepareMaker?: () => Promise<void>;
  book: Book;
  reads: ReturnType<typeof privateReads>;
  market: MarketFeed;
  client: (guard?: () => void) => CrossExClient;
  /** 仅供冲突交接双读。普通核单不得扣除外部平仓造成的归属差异。 */
  conflictAccount?: (watch?: EvidenceWatch, requireComplete?: boolean) => Promise<Account>;
  now: () => number;
  pause: (ms: number) => Promise<void>;
  cancelMaker: (intent: Intent, orderId: string) => Promise<void>;
  stopping: () => boolean;
  stopMaker?: () => void;
  /** 急停/停机抢占计数（供通用执行路径即时感知 preemptInFlight / beginStop）。 */
  killFence?: () => number;
  /** ADL 只读订单流的 COMMON 推送缓冲与快结唤醒（只读，不发送写入命令）。 */
  adlOrderPush?: {
    live(): boolean;
    take(text: string, sentAt?: number): { rows: Record<string, unknown>[]; overflow: boolean };
    wait(text: string, ms: number): Promise<boolean>;
    markUnsafe(text: string): void;
  };
  /** 可选平台级 L205 发单前仲裁检查钩子（仅开仓批次触发，返回可选配额释放回调）。补已成交腿时须传 hedge，避免被开仓熔断拦下。 */
  checkL205BeforeOpen?: (plan: Job['plan'], notionalUsd: number | null, reserve?: boolean, singleMargin?: string, purpose?: 'new-risk' | 'hedge') => (() => void) | void;
}

export function transition(state: Ledger, status: Job['status'], message: string, now: number) {
  const job = state.job!;
  if (status !== 'running') finishOpenCheck(job, '已中止，' + message);
  job.status = status;
  job.message = message;
  job.updatedAt = now;
  job.nextAt = status === 'running' ? now + job.plan.intervalSec * 1000 : null;
}
export function markRestart(book: Book, now: number, autoResume = true) {
  const { job, inBatch, rebalance } = book.state;
  const jobInFlight = Boolean(job && (
    job.status === 'running' || job.pending || job.ioc || job.pendingHedge || (inBatch && !rebalance?.pending)
  ));
  if (jobInFlight) {
    const firstDispute = disputedFirstMessage(book);
    const valid = Number.isSafeInteger(job!.validUntil) && now < job!.validUntil && now >= job!.validUntil - 86_400_000;
    const interrupted = job!.autoResume?.checkingConflict;
    const auto = autoResume && valid && !interrupted && !job!.stopRequested && canAutoResume(job!.plan) &&
      (job!.status === 'running' || job!.autoResume?.until === job!.validUntil);
    book.update(s => {
      const { pendingHedge, autoResume: recovery } = s.job!;
      // 旧库中仅凭计次或可见的核零记录无法重建全部原号，仓位也不能据以续发。
      if (s.inBatch && !s.koruRefusals && isLegacyKoruPair(resolvePair(s.job!.plan))) {
        // B 腿挂单的自动计次来自通用执行器，仅检查实际采用 KORU 原号的一键平衡。
        const retry = isLegacyExecution(s.job!.plan) && ((pendingHedge?.consecutiveRejects ?? 0) > 0 ||
          pendingHedge?.lastKind === 'rejected' || (recovery?.tries ?? 0) > (isKoruRepair(s) ? 1 : 0));
        if (retry || hasUnindexedKoruZero(s)) s.koruHistoryMissing = true;
      }
      if (s.koruHistoryMissing || (isKoruRepair(s) && s.pendingConflict)) {
        delete s.job!.autoResume;
        transition(s, 'review', s.koruHistoryMissing ? '本批拒单原号记录缺失，请人工核对并在外部全平后交接'
          : 'KORU 原号 ' + s.job!.pending!.text + ' 存在冲突，请人工核对原单及持仓', now);
        return;
      }
      if (s.closeReview) {
        delete s.job!.autoResume;
        transition(s, 'review', '平仓修复原号 ' + s.closeReview + ' 存在迟到推送冲突，请人工核对原单及持仓', now);
        return;
      }
      // 冲突回报落盘与任务转为待核不是同一笔写入。崩溃后按重启即将进入的待核态判断，
      // 不让仍为 running 的旧快照重新获得自动授权。正常执行和分仓仍须已停发。
      if (s.pendingConflict && s.job!.plan.mode === 'maker' &&
          disputedClose({ ...s, job: { ...s.job!, status: 'review' } })?.intent.orderType === 'MARKET') {
        delete s.job!.autoResume;
        transition(s, 'review', '只减对冲成交待核，已停止自动执行，请按原号核对两腿成交和实仓', now);
        return;
      }
      if (firstDispute) {
        delete s.job!.autoResume;
        transition(s, s.job!.status === 'stopped' && !s.job!.pending ? 'stopped' : 'review', firstDispute, now);
        return;
      }
      if (auto) s.job!.autoResume = { attempts: 0, ...s.job!.autoResume, until: s.job!.validUntil, nextAt: now };
      else delete s.job!.autoResume;
      transition(s, s.inBatch ? 'review' : 'paused', interrupted ? '挂单冲突自动核对中断，请人工核对原单及持仓'
        : auto ? '服务已重启，正在自动核对，通过后继续执行' : '服务已重启，核对后手动继续', now);
    });
  } else if (rebalance?.pending) {
    book.update(s => {
      s.notice = '服务已重启，存在待核调仓委托，请核对后继续';
    });
  }
}

export function postMatchedStatus(job: Job, owned: Record<LegacyVenue, string>): 'completed' | 'paused' | 'stopped' {
  if (new D(job.done).eq(job.plan.qty)) return 'completed';
  if (job.stopRequested || job.status === 'stopped') return 'stopped';
  if (job.plan.action === 'open') {
    const expected = new D(job.startOwned ?? '0').plus(job.done);
    return new D(job.done).lt(job.plan.qty) && new D(owned.GATE).eq(expected) ? 'paused' : 'stopped';
  }
  return new D(job.done).lt(job.plan.qty) && new D(job.plan.qty).minus(job.done).lte(owned.GATE) ? 'paused' : 'stopped';
}

function applyFokTerminalDraft(s: Ledger, order: Order, now: number) {
  if (!isLegacyVenue(order.venue)) throw conflict('非 legacy 合约委托不能写入 legacy 归属');
  const job = s.job!;
  const filled = new D(order.filled);
  if (job.autoCloseSource) {
    // 原意图明确指定 FOK，连接器核实后的旧式 FOK 回报可省略默认的 tif。
    if (job.pending?.tif === 'FOK' && order.terminal && order.id && filled.gt(0) && filled.eq(order.qty) &&
        job.autoCloseSource === autoCloseSource(s, job.pending) && job.autoCloseSource === autoCloseSource(s, order)) {
      job.autoCloseSource = autoCloseSource(s, order, order.id);
    } else delete job.autoCloseSource;
  }
  if (filled.isZero()) {
    discardManualBalance(job, order.text);
    if (isKoruRepair(s)) rememberKoruRefusal(s, order);
    rememberCloseZero(s, order, fokZeroKey(order));
  } else if (isKoruRepair(s)) rememberKoruSettlement(s, order);
  const batch = koruFokBatch(order.text);
  if (batch && order.venue === 'GATE' && filled.gt(0) && filled.eq(order.qty)) {
    s.hedgeVeto = { batch, koruGate: order };
    retainFillEvidence(s, order, batch);
  }
  applyKoruFill(s, order.venue, order.side, filled);
  job.pending = null;
  Object.assign(s, emptyEvidence());
  s.pendingAt = null;
  job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
  if (batch) recordFirstLegResult(job, order);
  job.updatedAt = now;
  advanceKoruFok(job, s.owned, order, filled, now);
}

// Both the normal flow and a restart use this same one-way settlement. Never resubmit on a missing answer.
async function resolvePending(runtime: Runtime, client: CrossExClient): Promise<Order> {
  const { book } = runtime;
  const watch = watchEvidence(book)!;
  let failure: { reason: string; at: number } | undefined;
  try {
    for (let i = 0; i < 3; i++) {
      if (i) await runtime.pause(i * 250);
      const order = await client.lookup(watch.intent, watch.orderId, watch).catch(error => {
        const job = book.state.job;
        if (error instanceof ReadFailure && error.transient && watch.orderId &&
            job?.status === 'running' && job.pending?.text === watch.intent.text && splitOpenPlan(job.plan) &&
            koruFokBatch(watch.intent.text) && !book.blocked && !book.state.pendingConflict &&
            !book.state.pendingIdentityConflict && !runtime.stopping()) {
          failure ??= { reason: 'Gate FOK 原号核对时，' + executionReason(error, '委托查询失败'), at: runtime.now() };
          if (i < 2) return null;
        }
        if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
        throw error;
      });
      if (!order) continue;
      rememberEvidence(watch, [order]);
      if (order.terminal) {
        await runtime.reads.settle(watch.intent.text, () => {
          validateReport(book, order);
          book.update(s => {
            applyFokTerminalDraft(s, order, runtime.now());
            recordKoruShortCheck(book.state, s, order);
            if (failure) logCheck(s.job!, failure.at, failure.reason, '第 ' + (i + 1) + ' 次查询核实原号终态，未重发');
          }, undefined, order);
          runtime.link?.closeEcho?.settle(order);
        });
        return order;
      }
      validateReport(book, order);
    }
  } catch (error) {
    if (failure && !book.blocked) {
      const { at, reason } = failure;
      book.update(s => logCheck(s.job!, at, reason, '原号复查中止，' + executionReason(error, '委托回报未核实')));
    }
    throw error;
  }
  if (failure) book.update(s => logCheck(s.job!, failure!.at, failure!.reason, '原号查询已达上限，终态未确认'));
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

// 两个 FOK 入口都只能登记本次受理号，断线后缺号仍按原客户号查询。
function recordFokAck(watch: EvidenceWatch, id: string | undefined) {
  if (id && watch.orderId && watch.orderId !== id) {
    watch.record([{ conflict: true }]);
    return false;
  }
  if (id) watch.record([{ orderId: id }]);
  return true;
}

// 临发、核仓及关账都要重验。核仓期间也可能有新读取，不能提前清掉本批拒单原号。
function requireKoruVetoClear(book: Book, reviewedClose?: string) {
  const { koruRefusals, koruHistoryMissing } = book.state;
  if (koruHistoryMissing) throw conflict('本批拒单原号记录缺失，请人工核对并在外部全平后交接');
  if (koruRefusals?.length && (hasPrivateRead(book) || koruRefusals.some(r => r.disputed &&
      !(r.restore && r.id && r.intent.text === reviewedClose)))) {
    throw conflict('KORU 拒单原号仍需核对，已停止补发');
  }
}

// 仅在连接器同步临发守卫通过后，OrderRejected 才可能来自交易所。未知发送结果始终查原号。
function hedgeDispatch(runtime: Runtime, guard: () => void) {
  let dispatched = false;
  const api = runtime.client(() => {
    guard();
    const { book } = runtime;
    const refusals = book.state.koruRefusals;
    if (isKoruRepair(book.state) && hasSubmissionEvidence(book.evidence)) {
      throw conflict('临发前已出现该对冲原号的回报，请人工核对');
    }
    if (isKoruRepair(book.state) && refusals && refusals.length >= MAX_KORU_REFUSALS) {
      book.update(s => { delete s.job!.autoResume; });
      throw conflict('本批 KORU 拒单原号已达上限，请人工核对');
    }
    requireKoruVetoClear(book);
    dispatched = true;
  });
  return { api, dispatched: () => dispatched };
}

function rejectWithEvidence(book: Book, intent: Intent) {
  return hasSubmissionEvidence(book.evidence) || (hasUnboundPendingCandidate(book.evidence, book.state.pendingAt) &&
    (isKoruRepair(book.state, intent) || (splitOpenPlan(book.state.job!.plan) && koruFokBatch(intent.text))));
}

function holdRejectedHedge(book: Book, now: number) {
  if (!book.evidence.pendingConflict) watchEvidence(book)!.record([{ conflict: true }]);
  book.update(s => {
    delete s.job!.autoResume;
    transition(s, 'review', 'KORU 委托拒绝与已见证据不符或读取未结束，保留原号，请人工核对', now);
  });
}

async function submit(runtime: Runtime, client: CrossExClient, intent: Intent, basis?: Account, dispatched?: () => boolean) {
  const { book, now } = runtime;
  book.update(s => {
    s.inBatch = true;
    s.job!.pending = intent;
    if (basis) recordKoruBasis(s, intent, basis);
    s.job!.updatedAt = now();
    s.pendingAt = s.job!.updatedAt;
    Object.assign(s, emptyEvidence());
    s.job!.message = '核对 ' + intent.venue + ' 委托';
  });
  if (basis) rememberKoruPositions(runtime);
  const watch = watchEvidence(book)!;
  let id: string | undefined;
  try { id = await client.place(intent, watch); }
  catch (error) {
    if (book.blocked || book.state.job?.pending?.text !== intent.text) throw error;
    if (error instanceof OrderRejected) {
      const hedge = isKoruRepair(book.state, intent);
      const clear = (s: Ledger) => {
        s.job!.pending = null;
        s.pendingAt = null;
        Object.assign(s, emptyEvidence());
        if (intent.venue === 'GATE' && matched(s.owned, s.job!.plan.short)) s.inBatch = false;
      };
      if (hedge && !dispatched?.()) {
        book.update(clear);
        throw error;
      }
      try {
        await runtime.reads.settle(intent.text, () => {
          if (rejectWithEvidence(book, intent)) {
            if (!book.evidence.pendingConflict) watch.record([{ conflict: true }]);
            throw conflict('委托拒绝与已见证据不符，保留原号');
          }
          book.update(s => {
            if (hedge) rememberKoruRefusal(s);
            clear(s);
          });
        }, 'refused');
      } catch (cause) {
        if (hedge && !book.blocked && book.state.job?.pending?.text === intent.text) holdRejectedHedge(book, now());
        throw cause;
      }
      if (!error.fatal) throw error;
      throw conflict(error.message);
    }
    if (error instanceof OrderEvidence) {
      if (!error.unrelated) watch.record([{}]);
      throw conflict('委托受理回执无法匹配，保留原号');
    }
    // A disconnected POST may already have filled. Its original text is durable.
  }
  if (book.blocked || book.state.job?.pending?.text !== intent.text) {
    throw conflict('受理号与已见委托不符，保留原号');
  }
  if (!recordFokAck(watch, id)) throw conflict('受理号与已见委托不符，保留原号');
  const order = await resolvePending(runtime, client);
  if (!id && order.confirmedFokMiss) return { ...order, confirmedFokMiss: undefined };
  return order;
}

// 平衡原号查清后已移入 lastOrders。首次核仓、延迟重读和重启恢复都不能接受截断列表。
function readKoruSettlement(client: CrossExClient, runtime: Runtime) {
  const { book } = runtime;
  const job = book.state.job;
  const manual = job?.manualBalance ?? job?.manualResidual;
  const balance = manual || koruBalanceKind(job?.lastOrders[0]?.text ?? '');
  const read = accountWithKoruVeto(book, client, undefined, balance ? { requireComplete: true } : undefined);
  if (!manual) return read;
  // 同一完整读数上的挂单或滞后数量不能掩盖另一腿换仓。延迟重读前也先落反证。
  return read.then(account => {
    observeManualBalance(runtime, account);
    return account;
  });
}

export async function verifyReconcile(runtime: Runtime, giveUp?: (reason: string) => void): Promise<(s: Ledger) => void> {
  const { book, now } = runtime;
  const closeReview = book.state.closeReview;
  if (book.state.rebalance?.pending) {
    const msg = await resolvePendingRebalance(runtime);
    return (s: Ledger) => {
      s.notice = msg;
      if (!s.job?.pending && !s.job?.ioc && !s.job?.pendingHedge) s.inBatch = false;
    };
  }
  const client = runtime.client();
  const job = book.state.job!;
  // B 腿挂单原任务走通用执行，但手动平衡仍是旧式 KORU FOK，按实际在途或刚结清的原号核仓。
  const original = job.pending ?? job.lastOrders[0];
  const legacyBalance = !job.ioc && isLegacyKoruPair(resolvePair(job.plan)) &&
    (job.manualBalance || job.manualResidual || (original && koruBalanceKind(original.text)));
  const generic = !isLegacyExecution(job.plan);
  if (generic && !legacyBalance) {
    const msg = await reconcileGenericPending(runtime);
    return (s: Ledger) => {
      s.inBatch = false;
      s.notice = msg;
    };
  }
  const entry = job.pending, sentAt = book.state.pendingAt, bindingVersion = book.state.bindingVersion;
  const checkPosition = koruDispatchGuard(runtime, giveUp ?? (reason => stopKoruPlan(book, reason, now())));
  let settled: SettledOrder[] = [];
  if (isMakerMode(job.plan.mode) && (job.ioc || isMakerTif(job.pending?.tif))) {
    settled = await recoverMaker(runtime);
  } else if (job.ioc || (!isFokMode(job.plan.mode) && !isMakerMode(job.plan.mode)) ||
      (job.pending && !isJobFok(job.plan.mode, job.pending))) {
    throw conflict('执行模式与在途委托不符，请人工核对');
  } else if (job.pending) await resolvePending(runtime, client);
  const fence = generic ? hedgeCloseFence(book, job.autoResume?.generic) : undefined;
  if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.check);
  // Read after lookup, never settle a pending order from a position delta alone.
  const account = settled.length
    ? await readAccountAfterSettled(runtime, client, settled)
    : await readKoruSettlement(client, runtime);
  requireCurrent(account, now());
  if (account.uid !== book.state.binding?.uid) throw conflict('账户身份不符');
  if (generic) {
    const disputed = disputedFirstMessage(book);
    if (disputed) throw conflict(disputed);
    fence?.check();
    verifyBatchPositions(runtime, account, 'repair');
  }
  // 已结清的手动单沿用本次原号与核仓依据复核，重启后也只核账，不恢复发单权限。
  if (!giveUp && !job.autoResume && !entry && legacyBalance && job.manualBalance && job.lastOrders[0]) {
    requireManualOrder(book.state, job, bindingVersion, job.lastOrders[0]);
  } else checkKoruResidualIdentity(book, account, now(), giveUp);
  requireOwned(book.state, account, now());
  verifyManualBalance(runtime, account, job);
  const source = book.state.job?.autoResume?.koruBasis ?? book.state.job?.koruPlanBasis;
  if (entry && sentAt && entry.text === source?.text && entry.venue === 'GATE' &&
      source.flatGate && source.gateAt && source.id && !source.gate && source.binding === book.state.bindingVersion &&
      book.state.job!.lastOrders.some(o => o.text === entry.text && o.id === source.id && o.terminal && o.filled === source.filled)) {
    checkPosition(account);
    captureKoruFill(book, account, 'GATE', sentAt);
  }
  if (awaitingKoruShort(book.state)) {
    requireGateAmountClear(book);
    requireKoruVetoClear(book);
    checkPosition(account);
    verifyKoruShort(book, account);
    // 原号已结清，首次空仓归属不能靠后续读数补认，也不应把缺证当作补单失败转入回退。
    if (awaitingKoruShort(book.state)) {
      const reason = '首次空腿持仓与本批原号或建仓时间无法核实';
      giveUp?.(reason);
      throw conflict(reason);
    }
  }
  if (!matched(book.state.owned, book.state.job!.plan.short)) {
    throw conflict('存在残腿，可使用一键平衡、继续等价差补对冲，或到 CrossEx 处理至空仓后交接');
  }
  if (source && giveUp) {
    checkPosition(account);
    requireKoruHedge(book.state, account);
  }
  return (s: Ledger) => {
    // 人工核对期间才出现的反证，不在本次核对范围内。
    if (s.closeReview !== closeReview) throw conflict('核实期间委托或账本已变化，请重新核对');
    requireKoruVetoClear(book, closeReview);
    const rejected = rejectPause(s.job!);
    if (closeReview) s.koruRefusals = s.koruRefusals?.filter(r => r.intent.text !== closeReview || !r.id);
    s.inBatch = false;
    delete s.job!.manualBalance;
    delete s.job!.manualResidual;
    delete s.job!.autoCloseSource;
    if (generic) delete s.job!.genericRepair;
    if (s.job) s.job.pendingHedge = null;
    const repairStop = clearMatchedKoruRepair(s, now());
    if (s.job!.status === 'review') {
      transition(s, postMatchedStatus(s.job!, s.owned), rejected ?? repairStop ?? '两腿与委托已核实，未追加委托', now());
    }
  };
}

export async function reconcile(runtime: Runtime) {
  runtime.book.update(await verifyReconcile(runtime));
}

const SETTLEMENT_DELAY = 120_000;

export function absentAfter(state: Ledger) {
  const at = state.pendingAt;
  const pending = state.job?.pending;
  if (state.job?.status === 'review' && !state.job.ioc && state.inBatch && pending && isJobFok(state.job.plan.mode, pending) &&
    !state.pendingId && state.pendingFill === '0' && state.orderEvidence === false &&
    at !== null && Number.isSafeInteger(at)) {
    return at + SETTLEMENT_DELAY;
  }
  if (!state.job?.pending && !state.job?.ioc) {
    return rebalanceAbsentAfter(state);
  }
  return null;
}

// 只表示最早可申请人工核查的时间。查无须在确认后重新取证，不能用自动核对次数推断。
export function unknownIocHandoffAfter(s: Ledger): number | null {
  const { job, pendingAt: at } = s, intent = job?.pending;
  if (!job || job.status !== 'review' || !intent || !s.inBatch || job.ioc || s.iocEvidence ||
      !isGenericLimitIoc(intent) || isLegacyExecution(job.plan) || !s.binding || !s.bindingVersion ||
      !at || !Number.isSafeInteger(at) || at < 1e12 || at >= 1e13 ||
      s.leverage || s.rebalance?.pending || s.closeReview || job.pendingHedge ||
      ['checking', 'pending', 'review'].includes(s.adl?.incident?.status ?? '') ||
      s.pendingId !== null || s.pendingFill !== '0' || s.pendingUpdate !== 0 || s.pendingOrderUpdate ||
      s.pendingNonTradeUpdate || s.pendingPartialUnsafe || s.pendingPartialAmounts || s.pendingOrderAvg ||
      (s.pendingOrderFill !== undefined && s.pendingOrderFill !== '0') ||
      s.orderEvidence !== false || s.pendingPositive || s.pendingConflict || s.pendingIdentityConflict ||
      s.pendingOrderRegressed || s.pendingVetoId || s.pendingHedgeTerminal || s.pendingRouterOutcome ||
      s.pendingReads !== 0 || Object.keys(s.pendingTrades).length || hasUnboundPendingCandidate(s, at)) return null;
  const pair = resolvePair(job.plan), repair = job.genericRepair;
  const { hedgeSpec } = resolveRoleSpecs(pair, resolveMakerLeg(job.plan));
  const opening = job.plan.action === 'open';
  if (intent.symbol !== hedgeSpec.symbol || intent.venue !== hedgeSpec.venue || intent.reduceOnly !== !opening ||
      intent.side !== (opening ? openOrderSide(hedgeSpec.side) : closeOrderSide(hedgeSpec.side)) ||
      (s.activePair && pairKey(s.activePair) !== pairKey(pair)) ||
      (repair && (repair.batch !== iocBatch(intent.text) || repair.binding !== s.bindingVersion ||
        repair.pair !== pairKey(pair)))) return null;
  return at + SETTLEMENT_DELAY;
}

export function conflictHandoffAfter(state: Ledger): number | null {
  const job = state.job;
  if (job && job.status === 'review') {
    const hasPending = Boolean(job.pending), hasIoc = Boolean(job.ioc);
    if (hasPending || hasIoc) {
      if (hasPending && !state.pendingConflict) return null;
      if (hasIoc && !state.iocEvidence?.pendingConflict) return null;
      const base = Math.max(
        Number.isSafeInteger(job.updatedAt) ? job.updatedAt : 0,
        state.pendingAt !== null && Number.isSafeInteger(state.pendingAt) ? state.pendingAt : 0,
      );
      return base > 0 ? base + SETTLEMENT_DELAY : null;
    }
  }
  if (!job?.pending && !job?.ioc) {
    return rebalanceConflictHandoffAfter(state);
  }
  return null;
}

const SIGNED_DECIMAL = /^-?\d{1,30}(?:\.\d{1,36})?$/;
function parseExpectedPosition(value: unknown): string {
  if (typeof value !== 'string' || !SIGNED_DECIMAL.test(value)) {
    throw conflict('确认持仓格式无效，请刷新后重新核对');
  }
  return new D(value).toFixed();
}

// Explicit operator resolution of a conflicted pending/ioc intent. Never auto-invoked,
// never cancels or resubmits: requires an authoritative terminal lookup plus two fresh,
// 3s-separated zero-open-order snapshots matching the exact post-settlement positions.
export async function verifyResolveConflict(runtime: Runtime, input: Record<string, unknown>) {
  const { book, now, client, pause } = runtime;
  const { binding, job } = book.state;
  const slot = input.slot === 'pending' || input.slot === 'ioc' ? input.slot : null;
  if (!binding || !job || job.status !== 'review' || !slot) {
    throw conflict('当前状态不能核实冲突委托，请刷新后重试');
  }
  const intent = job[slot];
  const current = slot === 'ioc' ? book.iocEvidence : book.evidence;
  if (!intent || !current || intent.text !== input.pendingText) {
    throw conflict('冲突委托原号不符或已变化，请刷新核对');
  }
  if (!current.pendingConflict) {
    throw conflict('该委托无冲突标记，请使用普通「核对订单与持仓」');
  }
  const bindingVersion = book.state.bindingVersion;
  const refusal = book.state.koruRefusals?.find(r => r.intent.text === intent.text);
  if (refusal && (slot !== 'pending' || !isKoruRepair(book.state, intent) || (refusal.restore && refusal.id))) {
    throw conflict('拒单原号仍需人工核对，不得重复结算');
  }
  if (input.uid !== binding.uid || input.revision !== book.revision) {
    throw conflict('账户或任务状态已变化，请刷新后重新确认');
  }
  if (input.positionVersion !== undefined && typeof input.positionVersion !== 'string') {
    throw conflict('持仓身份格式无效，请刷新后重新确认');
  }
  const expected: Record<LegacyVenue, string> = {
    GATE: parseExpectedPosition(input.expectedGate),
    BINANCE: parseExpectedPosition(input.expectedBinance),
    OKX: parseExpectedPosition(input.expectedOkx),
  };
  if (!isLegacyExecution(job.plan)) throw conflict('当前执行模式冲突请使用通用对账或外部全平交接');
  const makerSlot = slot === 'ioc' || (isMakerMode(job.plan.mode) && isMakerTif(intent.tif));
  if (slot === 'ioc') {
    if (job.pending) throw conflict('请先核清 Gate 挂单，再结清对冲冲突');
    requireIntent(job, 'ioc', intent);
  } else if (makerSlot) {
    requireIntent(job, 'pending', intent);
  } else if (!isJobFok(job.plan.mode, intent)) {
    throw conflict('执行模式与在途委托不符，请人工核对');
  }
  const api = client();
  const watch = watchEvidence(book, slot)!;
  const order = await api.lookup(intent, current.pendingId, watch);
  if (!order) throw conflict('未查到该冲突委托，请核对原号或在外部全平后交接');
  rememberEvidence(watch, [order]);
  if (!order.terminal) throw conflict('冲突委托尚未终态，请先到 CrossEx 确认成交或撤单');
  validateReport(book, order, slot, { allowConflict: true });
  const correction = refusal ? await verifyKoruDispute(runtime, api, watch, order, refusal) : undefined;
  if (book.state.bindingVersion !== bindingVersion || book.state.job?.id !== job.id ||
      book.state.job[slot]?.text !== intent.text) throw conflict('核实期间委托或账本已变化，请重新核对');
  const delta = makerSlot && slot === 'pending'
    ? new D(order.filled).minus(job.makerFilled ?? '0')
    : new D(order.filled);
  if (delta.lt(0) || (slot === 'ioc' && delta.gt(makerGap(book.state)))) {
    throw conflict('成交回退或对冲量超出未配对数量');
  }
  if (!isLegacyVenue(order.venue)) throw conflict('非 legacy 合约冲突请使用通用对账核清');
  const projected: Record<LegacyVenue, string> = { ...book.state.owned };
  projected[order.venue] = new D(projected[order.venue]).plus(order.side === 'BUY' ? delta : delta.neg()).toFixed();
  if (correction) {
    const gap = residualInfo(book.state.owned, job.plan.short);
    if (gap.kind !== 'residual' || gap.shortVenue !== job.plan.short || delta.gt(gap.residualQty) ||
        order.venue !== (order.reduceOnly ? gap.excessVenue : gap.missingVenue) ||
        (order.side === 'SELL') !== (gap.residualSide === 'long')) throw conflict('原号成交超出当前可归属残腿，请人工核对');
  }
  const otherIoc = slot === 'pending' ? book.state.job?.ioc ?? null : null;
  const positionsExplainable = (actual: Record<LegacyVenue, string>) => {
    if (!otherIoc) return samePositions(actual, projected);
    return venues.every(v => {
      if (v !== otherIoc.venue) return new D(actual[v]).eq(projected[v]);
      const end = new D(projected[v]).plus(otherIoc.side === 'BUY' ? otherIoc.qty : new D(otherIoc.qty).neg());
      return new D(actual[v]).gte(D.min(projected[v], end)) && new D(actual[v]).lte(D.max(projected[v], end));
    });
  };
  const settledRevision = book.revision;
  let firstShort: string | undefined;
  const verifyAccount = async () => {
    const read = correction ? runtime.reads.begin() : undefined;
    let account;
    try { account = await api.account(read?.watch ?? watch, undefined, correction ? { requireComplete: true } : undefined); }
    finally { read?.finish(); }
    if (account.uid === binding.uid) rememberEvidence(watch, account.openOrders);
    requireCurrent(account, now());
    if (account.uid !== binding.uid) throw conflict('账户身份不符');
    if (book.revision !== settledRevision) throw conflict('核实期间委托或账本已变化，请重新核对');
    if (account.positionVersion !== input.positionVersion) throw conflict('持仓身份已变化，请刷新后重新核实');
    if (correction) {
      if (!completeAccountLists(account)) throw conflict('原号成交后的持仓身份或更新时间无法确认');
      firstShort = verifyKoruCorrectionPositions(book.state, account, order, refusal!.at);
    }
    if (!samePositions(account.positions, expected)) throw conflict('实仓与确认持仓不符，请刷新后重新核对');
    if (!positionsExplainable(account.positions)) {
      throw conflict('实仓与该终态委托结清后的预期持仓不符，不能按终态结清，请核对或在外部全平后交接');
    }
    return account.at;
  };
  const first = await verifyAccount();
  await pause(3000);
  const second = await verifyAccount();
  if (second - first < 3000) throw conflict('两次实仓回读间隔不足');
  const message = '已人工核实并结清冲突委托 ' + intent.text + '（成交 ' + order.filled + ' / ' + order.qty + ' 股），两次实仓复核 ' + first + ' / ' + second;
  return {
    order,
    message,
    change(s: Ledger) {
      const at = now();
      if (!(second <= at && at - second < 6000)) throw conflict('结清前第二次实仓读数已过期，请重新核对');
      const ev = slot === 'ioc' ? s.iocEvidence : s;
      if (book.revision !== settledRevision || book.blocked || s.binding?.uid !== binding.uid ||
          s.job?.id !== job.id || s.job.status !== 'review' || s.job[slot]?.text !== intent.text ||
          !ev?.pendingConflict) {
        throw conflict('核实期间委托或账本已变化，请重新核对');
      }
      validateReport(book, order, slot, { allowConflict: true });
      if (firstShort) {
        const basis = s.job.koruPlanBasis!;
        basis.short = firstShort;
        delete basis.shortCheck;
      }
      if (correction?.zero) {
        correctKoruZero(s, correction.zero);
        s.job.lastOrders = s.job.lastOrders.filter(o => o.text !== intent.text);
      }
      if (makerSlot) applyMakerTerminalDraft(s, slot, order, at, message);
      else applyFokTerminalDraft(s, order, at);
      if (!s.job!.pending && !s.job!.ioc) {
        if (matched(s.owned, s.job!.plan.short)) {
          s.inBatch = false;
          s.job!.pendingHedge = null;
          transition(s, postMatchedStatus(s.job!, s.owned), message, at);
        } else {
          s.inBatch = true;
          const inferred = inferPendingHedge(s, at);
          if (inferred) s.job!.pendingHedge = inferred;
          transition(s, 'review', message + '。存在未配平残腿，可使用一键平衡、继续等价差补对冲或外部全平交接', at);
        }
      } else {
        s.inBatch = true;
        transition(s, 'review', message + '。仍有另一在途委托待核对', at);
      }
    },
  };
}

// 人工交接只采纳核实后的现场，不伪造终态或零成交。未知 IOC 与已冲突委托必须分别确认。
const LEGACY_KORU_SYMBOLS = new Set(venues.map(legacyKoruSymbol));
const nonFlatMessage = (positionsBySymbol?: Record<string, string>) =>
  Object.keys(positionsBySymbol ?? {}).some(sym => !LEGACY_KORU_SYMBOLS.has(sym))
    ? '尚未核实全部合约已空仓'
    : '尚未核实三个合约全部平仓';

export async function verifyHandoffConflict(runtime: Runtime, input: Record<string, unknown>) {
  const { book, now, client, pause } = runtime;
  const { binding, job, pendingAt, bindingVersion } = book.state;
  const unknown = input.unknownIoc === true;
  const handoffAfter = unknown ? unknownIocHandoffAfter : conflictHandoffAfter;
  const after = handoffAfter(book.state);
  if (!binding || !job || after === null) {
    throw conflict(unknown ? '对冲原号、任务或证据已变化，不能按结果未知交接' : '仅可在全部未决委托均处于冲突态时执行冲突交接');
  }
  if (input.uid !== binding.uid || input.revision !== book.revision ||
      (unknown ? input.bindingVersion !== bindingVersion : input.unknownIoc !== undefined || input.bindingVersion !== undefined)) {
    throw conflict('账户或任务状态已变化，请刷新后重新确认');
  }
  const wantPending = job.pending?.text;
  const wantIoc = job.ioc?.text;
  if (input.pendingText !== wantPending || input.iocText !== wantIoc) {
    throw conflict('冲突委托原号不符或已变化，请刷新核对');
  }
  if (now() < after) {
    throw conflict('尚未过 120 秒冲突观察等待期，请稍后再交接');
  }
  if (book.state.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
  const expectedRevision = book.revision;
  const watch = unknown ? watchEvidence(book) : undefined;
  const checkUnknown = () => {
    const s = book.state;
    if (!watch || book.blocked || book.revision !== expectedRevision || s.bindingVersion !== bindingVersion ||
        s.binding?.uid !== binding.uid || s.job?.id !== job.id || s.job.pending?.text !== wantPending ||
        unknownIocHandoffAfter(s) !== after || now() < after) throw conflict('对冲交接期间原号或证据已变化，请重新核对');
  };
  // 两轮均先核原号和完整历史，再重读实仓。确认后的三次原号查询只接受明确的 null。
  const proveUnknown = async (checks: number) => {
    checkUnknown();
    const reader = client(), intent = watch!.intent;
    try {
      for (let i = 0; i < checks; i++) {
        const order = await reader.lookup(intent, null, watch);
        if (order !== null) {
          if (order) rememberEvidence(watch, [order]);
          throw conflict('原号已有委托回报，请按原号核对');
        }
        checkUnknown();
      }
      await reader.proveMissing(intent, pendingAt!, watch, 'unknown-ioc-handoff');
    } catch (error) {
      if (error instanceof OrderEvidence && !error.unrelated) watch!.record([{}]);
      throw conflict('未能完整排除对冲原号的委托或成交，请保留原号并继续核对');
    }
    checkUnknown();
  };
  const readAccount = runtime.conflictAccount ?? ((target?: EvidenceWatch) =>
    client().account(target, undefined, unknown ? { requireComplete: true } : undefined));
  const flatRead = async (checks: number) => {
    if (unknown) await proveUnknown(checks);
    const pending = watch ?? (runtime.conflictAccount && watchEvidence(book));
    const ioc = runtime.conflictAccount && watchEvidence(book, 'ioc');
    const start = now();
    const snapshot = await readAccount(pending ?? ioc, unknown);
    if (snapshot.uid === binding.uid && snapshot.openOrders.length) {
      rememberEvidence(pending, snapshot.openOrders);
      rememberEvidence(ioc, snapshot.openOrders);
    }
    requireCurrent(snapshot, now());
    if (snapshot.uid !== binding.uid) throw conflict('账户身份不符');
    if (unknown) {
      checkUnknown();
      if (!snapshot.positionVersion && Object.values(snapshot.peerPositionsBySymbol ?? {}).some(q => !new D(q).isZero())) {
        throw conflict('持仓身份已变化，请刷新后重新核实');
      }
      if (snapshot.at < start || !snapshot.positionsBySymbol || !isFlat(snapshot.positions)) {
        throw conflict('未取得核单后的完整空仓现场，请重新核对');
      }
    }
    if (book.revision !== expectedRevision) throw conflict('核实期间委托或账本已变化，请重新核对');
    if (snapshot.at < after) throw conflict('空仓现场早于 120 秒等待期结束时间，请刷新后重试');
    if (!isFlat(snapshot.positions, snapshot.positionsBySymbol)) throw conflict(nonFlatMessage(snapshot.positionsBySymbol));
    return { at: snapshot.at, version: snapshot.positionVersion, peers: JSON.stringify(snapshot.peerPositionsBySymbol) };
  };
  const { at: first, version, peers } = await flatRead(2);
  await pause(3000);
  const { at: second, version: nextVersion, peers: nextPeers } = await flatRead(1);
  if (peers !== nextPeers || ((unknown || peers) && version !== nextVersion)) throw conflict('核实期间委托或账本已变化，请重新核对');
  if (second - first < 3000) throw conflict('两次空仓现场间隔不足');
  const texts = [wantPending, wantIoc].filter((t): t is string => Boolean(t)).join(' / ');
  const message = (unknown
    ? '已人工核对并交接对冲原号 ' + texts + '，三次查无，成交结果仍未知，未补发，原计划已永久停止'
    : '已人工确认冲突委托（' + texts + '）外部全平并交接') + '，两次空仓复核 ' + first + ' / ' + second;
  return {
    message,
    change(s: Ledger) {
      const at = now();
      if (!(second <= at && at - second < 6000)) throw conflict('交接前第二次空仓读数已过期，请重新核对');
      if (book.revision !== expectedRevision || book.blocked || s.binding?.uid !== binding.uid ||
          s.bindingVersion !== bindingVersion || s.job?.id !== job.id || handoffAfter(s) !== after ||
          s.job.pending?.text !== wantPending || s.job.ioc?.text !== wantIoc || at < after) {
        throw conflict('交接前状态或冲突证据已变化，请重新核对');
      }
      if (unknown) {
        s.job.unknownIocHandoff = { intent: s.job.pending!, sentAt: pendingAt!, first, second };
        disarmAdl(s, message);
        if (s.rebalance) {
          s.rebalance.config.enabled = false;
          delete s.rebalance.authorization;
        }
      }
      s.job.pending = null;
      s.job.ioc = null;
      s.job.pendingHedge = null;
      s.job.stopRequested = true;
      delete s.job.autoResume;
      delete s.koruRefusals;
      delete s.job.genericRepair;
      delete s.job.hedgeCheck;
      delete s.reservation;
      delete s.dividendPosition;
      Object.assign(s, emptyEvidence());
      delete s.iocEvidence;
      s.pendingAt = null;
      s.inBatch = false;
      s.owned = flat();
      s.ownedBySymbol = {};
      transition(s, 'stopped', message, at);
    },
  };
}

// The explicit archive path is unavailable if ANY previous lookup saw a live order,
// an exchange ID or fill. Missing public history, network failures and position deltas
// cannot prove a negative. The original job can never be resumed after archival.
export async function verifyMissing({ book, now, client, pause }: Runtime, text: unknown) {
  const { binding, job, pendingAt } = book.state;
  const after = absentAfter(book.state);
  if (!binding || !job?.pending || job.pending.text !== text || !pendingAt || after === null || now() < after) {
    throw conflict('未决原号不符、仍在等待期或已有受理证据，不能归档');
  }
  const intent = job.pending;
  const watch = watchEvidence(book)!;
  const verify = async () => {
    const api = client();
    if (now() < after || now() - pendingAt > 86_400_000) throw conflict('已超出委托查无核实窗口');
    try { await api.proveMissing(intent, pendingAt, watch); }
    catch (error) {
      if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
      throw conflict('无法完整证明原委托未创建，请保留原号并继续核对');
    }
    const account = await api.account(watch);
    if (account.uid === binding.uid) rememberEvidence(watch, account.openOrders);
    requireCurrent(account, now());
    if (account.uid !== binding.uid || !isFlat(account.positions, account.positionsBySymbol) || account.at < after) {
      const hasNonLegacy = Object.keys(account.positionsBySymbol ?? {}).some(sym => !LEGACY_KORU_SYMBOLS.has(sym));
      throw conflict(hasNonLegacy && account.uid === binding.uid && account.at >= after ? '尚未核实全部合约已空仓' : '须同一专用账户三份合约全部空仓');
    }
    return account.at;
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second - first < 3000 || absentAfter(book.state) !== after || now() - pendingAt > 86_400_000) {
    throw conflict('查无证据不完整或已变化');
  }
  const message = '已人工核实并归档未创建委托 ' + intent.text + '，未补发。两次空仓读取 ' + first + ' / ' + second;
  return {
    message,
    change(s: Ledger) {
      const at = now();
      if (!(second <= at && at - second < 6000)) throw conflict('归档前第二次空仓读数已过期，请重新核对');
      if (s.job?.id !== job.id || s.job.pending?.text !== intent.text || s.binding?.uid !== binding.uid ||
        absentAfter(s) !== after || at < after || at - pendingAt > 86_400_000) {
        throw conflict('归档前出现新证据，须再次核实原号');
      }
      s.job!.pending = null;
      s.pendingAt = null;
      Object.assign(s, emptyEvidence());
      s.inBatch = false;
      transition(s, 'stopped', message + (!isFlat(s.owned, s.ownedBySymbol) ? '。本地仍有已知成交，请单独确认外部全平。' : ''), now());
    },
  };
}

export async function verifyLeverage({ book, now, client, pause }: Runtime, input: Record<string, unknown>) {
  const { leverage, binding, owned } = book.state;
  if (!leverage || !binding || input.pendingRequestId !== leverage.requestId || input.uid !== binding.uid ||
    !Number.isSafeInteger(leverage.requestedAt) || now() - leverage.requestedAt < SETTLEMENT_DELAY) {
    throw conflict('杠杆原号或账户不符，或尚未过 120 秒核实等待期');
  }
  const revision = book.revision;
  if (input.revision !== revision && !(input.revision === undefined && isFlat(owned, book.state.ownedBySymbol))) {
    throw conflict('账户、任务或持仓已变化，请重新确认杠杆');
  }
  const { venue, requestedAt, requestId } = leverage;
  const observed = input.observed;
  if (typeof observed !== 'string' || !/^[1-9]\d{0,2}$/.test(observed)) throw conflict('请先核对实际杠杆');
  const verify = async () => {
    const account = await client().account(undefined, undefined, leverage.pairProgress ? { requireComplete: true } : undefined);
    requireLeverageReady(book.state, account, now());
    const levSymbol = leverage.symbol ?? (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : '');
    const actualLev = levSymbol ? accountLevFor(account, levSymbol) : undefined;
    if (book.revision !== revision || book.state.leverage?.requestId !== requestId || input.positionVersion !== account.positionVersion ||
        account.at < requestedAt + SETTLEMENT_DELAY || !actualLev || !new D(actualLev).eq(observed)) {
      throw conflict('实际杠杆已变化，请重新核对');
    }
    return { at: account.at, other: leverage.pairProgress && otherLegResult(leverage.pairProgress, account) };
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second.at - first.at < 3000) throw conflict('两次杠杆回读间隔不足');
  return '杠杆请求 ' + requestId + ' 已人工核实，' + (leverage.symbol ?? venue) + ' 当前 ' + observed +
    ' 倍，未重发。两次回读 ' + first.at + ' / ' + second.at + (second.other ? '。' + second.other : '');
}

// Delayed position snapshots can be empty immediately after a fill. A regular reconciliation
// never erases ownership. Only an explicit handoff with two independent, flat reads may do so.
export async function verifyHandoff({ book, now, client, pause }: Runtime) {
  const { job, owned, ownedBySymbol, binding, closeReview } = book.state;
  if (!job || job.pending || job.ioc || book.state.rebalance?.pending || job.status === 'running' || isFlat(owned, ownedBySymbol)) throw conflict('请先停止计划并查清全部在途委托');
  const api = client();
  const flatRead = async () => {
    const snapshot = await api.account(koruVetoWatch(book));
    requireCurrent(snapshot, now());
    if (snapshot.uid !== binding?.uid || !isFlat(snapshot.positions, snapshot.positionsBySymbol)) {
      throw conflict(nonFlatMessage(snapshot.positionsBySymbol));
    }
    return snapshot.at;
  };
  if (now() - job.updatedAt < 10_000) throw conflict('成交或任务刚有变化，请等待至少 10 秒再交接');
  const first = await flatRead();
  await pause(3000);
  const second = await flatRead();
  if (second - first < 3000) throw conflict('两次空仓现场间隔不足');
  return (s: Ledger) => {
    if (s.closeReview !== closeReview) throw conflict('核实期间委托或账本已变化，请重新核对');
    if (s.job?.pending || (hasPrivateRead(book) && (s.koruHistoryMissing || s.koruRefusals?.length))) {
      throw conflict('核实期间委托或账本已变化，请重新核对');
    }
    delete s.koruRefusals;
    delete s.koruHistoryMissing;
    delete s.closeReview;
    s.inBatch = false;
    s.owned = flat();
    s.ownedBySymbol = {};
    if (s.job) s.job.pendingHedge = null;
    transition(s, 'stopped', '已人工确认外部全平，空仓复核时间 ' + first + ' / ' + second, now());
  };
}

// 手动一键平衡有独立的预览、临发快照和原号。旧批的换仓反证仍否决自动续跑，
// 但不能替代本次核仓。每次重读均由 readKoruSettlement 先记录本次双腿的反证。
function requireManualOrder(s: Ledger, before: Job, bindingVersion: string, order: Order) {
  const job = s.job, original = before.manualBalance, current = job?.manualBalance;
  if (!s.inBatch || s.bindingVersion !== bindingVersion || job?.id !== before.id || job.autoResume ||
      job.pending || job.ioc || s.pendingConflict || s.pendingIdentityConflict || s.rebalance?.pending ||
      (before.pending ?? before.lastOrders[0])?.text !== order.text ||
      !order.terminal || !order.id || job.lastOrders[0]?.id !== order.id || job.lastOrders[0].text !== order.text ||
      !original?.intent || !original.identities || original.conflict || original.text !== order.text ||
      original.identities.GATE === undefined || original.identities[before.plan.short] === undefined ||
      !current?.identities || current.conflict || current.text !== original.text ||
      current.intent !== original.intent || current.expected !== original.expected) {
    throw conflict('一键平衡原号或持仓依据已变化，请重新核实');
  }
}

async function waitOwned(
  runtime: Runtime,
  before: Record<LegacyVenue, string>,
  initialAccount: Account,
  delays: readonly number[],
  deadline: number,
  onVerified?: (account: Account, waited: boolean) => Promise<void>,
  manual?: { job: Job; bindingVersion: string; order: Order },
): Promise<Account> {
  const { book, client, now, pause } = runtime;
  let account = initialAccount;
  let waited = false;
  const check = () => manual ? requireManualOrder(book.state, manual.job, manual.bindingVersion, manual.order)
    : checkKoruResidualIdentity(book, account, now());
  check();
  for (const delay of delays) {
    const current = now();
    const binding = book.state.binding;
    if (!binding || account.uid !== binding.uid || account.openOrders.length > 0
      || current - account.at < 0 || current - account.at >= 6000
      || !samePositions(account.positions, before)
      || samePositions(account.positions, book.state.owned)) {
      break;
    }
    if (current + delay > deadline) break;
    await pause(delay);
    waited = true;
    account = await readKoruSettlement(client(), runtime);
    check();
  }
  if (onVerified && samePositions(account.positions, book.state.owned)) {
    requireOwned(book.state, account, now());
    await onVerified(account, waited);
  }
  return account;
}

export interface HedgeTickOutcome {
  retryAfterMs?: number;
  transientQuoteError?: string;
}

function requireGateAmountClear(book: Book) {
  const message = disputedFirstMessage(book);
  if (message) throw conflict(message);
}

export async function executeHedgeTick(
  runtime: Runtime,
  opts: { immediate?: boolean; beforeGate?: Record<LegacyVenue, string>; startedAt?: number; entryFence?: number } = {},
): Promise<HedgeTickOutcome> {
  const { book, market, client, now } = runtime;
  const job = book.state.job;
  if (!job || !job.pendingHedge || job.pending || job.ioc) return {};
  const { plan } = job, closing = plan.action === 'close';
  const immediate = Boolean(opts.immediate);
  const fence = opts.entryFence ?? runtime.killFence?.();
  const fenceChanged = () => runtime.stopping() || runtime.killFence?.() !== fence;
  if (fenceChanged()) {
    if (book.state.inBatch && book.state.job?.id === job.id) {
      book.update(s => transition(s, 'review', '任务已暂停或停止，不再补对冲。请核对实际持仓和未决委托', now()));
    }
    return {};
  }
  if (!immediate && (job.status !== 'running' || job.stopRequested)) return {};
  const requireWindow = () => {
    if (fenceChanged() || (!immediate && (book.state.job?.status !== 'running' || book.state.job?.stopRequested))) {
      throw conflict('任务已暂停或停止，不再补对冲');
    }
    if (!Number.isSafeInteger(job.validUntil) || now() >= job.validUntil || now() < job.validUntil - 86_400_000) {
      throw conflict('本次授权已满 24 小时或时钟异常，已停止自动补对冲。可点击「继续等价差补对冲」重新授权，或使用一键平衡');
    }
  };
  let submitted = false;
  try {
    if (!immediate) requireWindow();
    if (book.state.koruRefusals?.length) {
      if (book.state.koruRefusals.length >= MAX_KORU_REFUSALS) {
        book.update(s => {
          delete s.job!.autoResume;
          transition(s, 'review', '本批 KORU 拒单原号已达上限，请人工核对', now());
        });
        return {};
      }
      // 旧拒单可能在另一组的分页中。等已有读取结束后再取新仓位和行情，临发还要重验。
      if (hasPrivateRead(book)) await runtime.reads.settleJob(job.id, requireWindow, book.historyPages.failures);
      if (book.state.job?.pending || book.state.koruRefusals?.some(r => r.disputed)) return {};
    }
    const info = residualInfo(book.state.owned, plan.short);
    if (info.kind === 'matched') {
      const acc = await accountWithKoruVeto(book, client());
      checkKoruResidualIdentity(book, acc, now());
      requireOwned(book.state, acc, now());
      requireKoruVetoClear(book);
      book.update(s => {
        s.inBatch = false;
        s.job!.pendingHedge = null;
        if (new D(s.job!.done).eq(plan.qty)) {
          delete s.job!.openRetry;
          transition(s, 'completed', '计划已完成，两腿成交与持仓已核对', now());
        } else if (s.job!.status === 'running' && isFokMode(s.job!.plan.mode)) {
          delete s.job!.openRetry;
          transition(s, 'running', '本批已核对，等待下一批', now());
        } else transition(s, postMatchedStatus(s.job!, s.owned),
          isMakerMode(s.job!.plan.mode) ? '残腿已补对冲并核对，' + MAKER_MODES[s.job!.plan.mode].label + ' 任务已暂停，如需继续挂单请手动确认继续执行' : '两腿已核对，不再追加委托', now());
      });
      return {};
    }
    if (info.kind === 'abnormal' || info.shortVenue !== plan.short || info.residualSide !== (closing ? 'short' : 'long')) {
      throw conflict(info.kind === 'abnormal' ? info.reason : '残腿方向或场所与当前任务不符');
    }
    const unhedged = info.residualQty;
    const checkPosition = koruDispatchGuard(runtime, reason => stopKoruPlan(book, reason, now()));
    const readShort = () => market.readQuote
      ? market.readQuote(plan.short, { fresh: true, capacity: !closing, funding: false })
      : market.read(plan.short, true);
    let fresh: Awaited<ReturnType<typeof readShort>>;
    let updated: Account;
    const recordSpreadWait = (targetPrice: string | null): HedgeTickOutcome => {
      const currentJob = book.state.job!;
      if (currentJob.status !== 'running' || currentJob.stopRequested || fenceChanged()) {
        book.update(s => transition(s, 'review', '目标价差暂未满足，且任务已暂停或停止。可继续等价差补对冲或一键平衡', now()));
        return {};
      }
      const dirText = closing ? '卖价 <= ' + (targetPrice ?? '—') : '买价 >= ' + (targetPrice ?? '—');
      const msg = '待补对冲 ' + unhedged + ' 股（Gate 均价 ' + currentJob.pendingHedge!.gateAvgPrice
        + '），等待 ' + plan.short + ' 价差达标（' + dirText + '）后自动补对冲';
      if (currentJob.pendingHedge!.lastKind !== 'spread' || currentJob.message !== msg) {
        book.update(s => {
          const cur = s.job!;
          if (cur.pendingHedge) {
            cur.pendingHedge.lastKind = 'spread';
            cur.pendingHedge.lastReason = '等待价差达标（' + dirText + '）';
          }
          cur.message = msg;
          cur.nextAt = now() + HEDGE_POLL_MS;
          cur.updatedAt = now();
        });
      }
      return { retryAfterMs: HEDGE_POLL_MS };
    };

    if (immediate) {
      const started = opts.startedAt ?? now();
      const freshAt = now();
      const quoteRead = Promise.allSettled([readShort()]);
      updated = await accountWithKoruVeto(book, client());
      let refreshed: typeof fresh | undefined;
      if (opts.beforeGate) {
        updated = await waitOwned(
          runtime, opts.beforeGate, updated, [250, 500, 750, 1000], started + 8500,
          async (account, waited) => {
            checkPosition(account);
            captureKoruFill(book, account, 'GATE');
            if (waited && now() - freshAt > 2000) refreshed = await readShort();
          },
        );
      }
      requireOwned(book.state, updated, now());
      const [quote] = await quoteRead;
      checkPosition(updated);
      requireKoruHedge(book.state, updated);
      if (quote.status === 'rejected') throw quote.reason;
      fresh = refreshed ?? quote.value;
      if (now() - started >= 10_000 || now() < started) throw conflict('首腿成交后已超过即时对冲窗口');
    } else {
      fresh = await readShort();
      checkPosition();
      requireGateAmountClear(book);
      const pre = planHedgeSlice(fresh, plan, now(), unhedged, job.pendingHedge.gateAvgPrice);
      if (pre.quoteTransient) return { retryAfterMs: HEDGE_POLL_MS, transientQuoteError: pre.errors[0] };
      if (pre.belowMinOrder) throw conflict(pre.errors[0]);
      if (pre.waitForSpread) return recordSpreadWait(pre.targetPrice);
      if (pre.errors.length) throw conflict(pre.errors[0]);
      updated = await accountWithKoruVeto(book, client());
      if (book.state.job?.id !== job.id || book.state.job.pending) {
        return {};
      }
      if (fenceChanged() || book.state.job.status !== 'running' || book.state.job.stopRequested) {
        if (fenceChanged()) throw conflict('任务已暂停或停止，不再补对冲');
        return {};
      }
      checkKoruResidualIdentity(book, updated, now());
      requireOwned(book.state, updated, now());
      requireKoruHedge(book.state, updated);
      checkPosition(updated);
    }

    requireGateAmountClear(book);
    const slice = planHedgeSlice(fresh, plan, now(), unhedged, book.state.job!.pendingHedge!.gateAvgPrice, updated);
    if (!immediate && slice.quoteTransient) return { retryAfterMs: HEDGE_POLL_MS, transientQuoteError: slice.errors[0] };
    if (slice.waitForSpread) return recordSpreadWait(slice.targetPrice);
    if (slice.errors.length || !slice.qty || !slice.limit) throw conflict(slice.errors[0] ?? '对冲条件未满足');

    // Per L084/L205: hedging an already-filled Gate first leg reduces net exposure; check symbol conflict only, do not reserve duplicate open quota.
    if (!immediate && !closing && runtime.checkL205BeforeOpen) {
      runtime.checkL205BeforeOpen(plan, null, false, undefined, 'hedge');
    }

    const started = opts.startedAt ?? now();
    const guardHedge = () => {
      const cur = book.state.job;
      if (!cur || cur.id !== job.id || !cur.pendingHedge) throw conflict('任务或待补状态已变化');
      requireGateAmountClear(book);
      requireKoruVetoClear(book);
      if (fenceChanged()) throw conflict('任务已暂停或停止，不再补对冲');
      if (!immediate) {
        requireWindow();
        if (cur.status !== 'running' || cur.stopRequested) throw conflict('任务已暂停或停止，不再补对冲');
      } else if (now() - started >= 10_000 || now() < started) {
        throw conflict('首腿成交后已超过即时对冲窗口');
      }
      requireOwned(book.state, updated, now());
      checkPosition(updated);
      if (market.isBookCurrent?.('short' in fresh ? fresh.short : fresh) === false) throw conflict('对冲条件已变化');
      const check = planHedgeSlice(fresh, plan, now(), unhedged, cur.pendingHedge.gateAvgPrice, updated);
      if (check.waitForSpread) throw conflict('对冲盘口价差已变化');
      if (check.errors.length || check.qty !== slice.qty || check.limit !== slice.limit) {
        throw conflict(check.errors[0] ?? '对冲条件已变化');
      }
    };
    const handleNonFatalReject = (reasonText: string): HedgeTickOutcome => {
      const cur = book.state.job!;
      if (cur.status !== 'running' || cur.stopRequested || fenceChanged()) {
        throw conflict('对冲委托未成交（' + reasonText + '），且任务已暂停或停止');
      }
      const nextRejects = (cur.pendingHedge?.consecutiveRejects ?? 0) + 1;
      const nextAttempts = (cur.pendingHedge?.attempts ?? 0) + 1;
      if (nextRejects >= MAX_CONSECUTIVE_REJECTS) {
        book.update(s => {
          if (s.job?.pendingHedge) {
            s.job.pendingHedge.attempts = nextAttempts;
            s.job.pendingHedge.consecutiveRejects = nextRejects;
            s.job.pendingHedge.lastKind = 'rejected';
            s.job.pendingHedge.lastReason = reasonText;
          }
          transition(s, 'review', '对冲委托连续 ' + MAX_CONSECUTIVE_REJECTS + ' 次未成交（' + reasonText + '），已停止自动重试，请核对后继续或一键平衡', now());
        });
        return {};
      }
      const backoff = HEDGE_BACKOFF_MS[Math.min(nextRejects - 1, HEDGE_BACKOFF_MS.length - 1)];
      book.update(s => {
        const current = s.job!;
        if (current.pendingHedge) {
          current.pendingHedge.attempts = nextAttempts;
          current.pendingHedge.consecutiveRejects = nextRejects;
          current.pendingHedge.lastKind = 'rejected';
          current.pendingHedge.lastReason = reasonText;
        }
        current.message = '待补对冲 ' + unhedged + ' 股（第 ' + nextAttempts + ' 次未成交：' + reasonText + '），' + Math.round(backoff / 1000) + ' 秒后重试';
        current.nextAt = now() + backoff;
        current.updatedAt = now();
      });
      return { retryAfterMs: backoff };
    };
    guardHedge();
    const beforeHedge = { ...book.state.owned };
    const batchId = book.state.job!.pendingHedge!.batchId;
    submitted = true;
    let hedge: Order;
    try {
      const dispatch = hedgeDispatch(runtime, guardHedge);
      hedge = await submit(runtime, dispatch.api, {
        fillTick: ('short' in fresh ? fresh.short : fresh).rule?.tick,
        venue: plan.short,
        tif: 'FOK',
        side: closing ? 'BUY' : 'SELL',
        qty: slice.qty,
        price: slice.limit,
        reduceOnly: closing,
        text: 'koru-h-' + batchId + '-' + randomBytes(8).toString('hex'),
      }, undefined, dispatch.dispatched);
    } catch (error) {
      if (error instanceof OrderRejected && !error.fatal && !book.state.job?.pending) {
        return handleNonFatalReject(error.message);
      }
      throw error;
    }

    if (new D(hedge.filled).isZero()) {
      if (isFatalOrderRejection(hedge.rejection)) throw conflict(hedge.rejection!);
      return handleNonFatalReject(hedge.rejection ?? ('对冲委托 ' + hedge.status + ' 未成交，等待价差与深度恢复'));
    }

    const postHedge = await waitOwned(
      runtime, beforeHedge, await accountWithKoruVeto(book, client()), [250, 500, 750], now() + 3000,
    );
    requireOwned(book.state, postHedge, now());
    requireKoruVetoClear(book);
    checkPosition(postHedge);
    captureKoruFill(book, postHedge, plan.short);
    requireKoruHedge(book.state, postHedge);
    if (matched(book.state.owned, plan.short)) {
      book.update(s => {
        s.inBatch = false;
        s.job!.pendingHedge = null;
        if (new D(s.job!.done).eq(plan.qty)) {
          delete s.job!.openRetry;
          transition(s, 'completed', '计划已完成，两腿成交与持仓已核对', now());
        } else if (s.job!.status === 'running' && isFokMode(s.job!.plan.mode)) {
          delete s.job!.openRetry;
          transition(s, 'running', '本批已核对，等待下一批', now());
        } else transition(s, postMatchedStatus(s.job!, s.owned),
          isMakerMode(s.job!.plan.mode) ? '残腿已补对冲并核对，' + MAKER_MODES[s.job!.plan.mode].label + ' 任务已暂停，如需继续挂单请手动确认继续执行' : '在途批次已核对，不再追加委托', now());
      });
      return {};
    }
    const cur = book.state.job!;
    if (cur.status !== 'running' || cur.stopRequested || fenceChanged()) {
      book.update(s => transition(s, 'review', '已部分补对冲，仍有剩余残腿且任务已暂停或停止，请一键平衡或核对', now()));
      return {};
    }
    book.update(s => {
      s.job!.nextAt = now() + HEDGE_POLL_MS;
      s.job!.message = '已部分补对冲，继续等待剩余残腿价差达标';
      s.job!.updatedAt = now();
    });
    return { retryAfterMs: HEDGE_POLL_MS };
  } catch (error) {
    const reason = executionReason(error, '账户、盘口或委托暂时无法核实');
    if (!immediate && !submitted && !(error instanceof ContractError) && !(error instanceof OrderRejected) && !book.state.job?.pending) {
      return { retryAfterMs: HEDGE_POLL_MS, transientQuoteError: reason };
    }
    const reviewMsg = submitted && !book.state.job?.pending && !(error instanceof ContractError) && !(error instanceof OrderRejected)
      ? '对冲已成交但持仓复核暂失败，请核对订单与持仓。' + reason
      : reason + '。请核对实际持仓和未决委托';
    if (book.state.inBatch) book.update(s => transition(s, 'review', reviewMsg, now()));
    return {};
  }
}

export async function executeAcceptedBalance(
  runtime: Runtime,
  preview: BalancePreview,
  intent: Intent,
  beforeBalance: Record<LegacyVenue, string>,
  guardDispatch: () => void,
  onRejected?: (message: string) => void,
  origin: 'automatic' | 'manual' = 'automatic',
): Promise<
  | { status: 'rejected'; message: string; ruleIssue?: string }
  | { status: 'pending'; message: string }
  | { status: 'done'; matched: boolean; message: string; ruleIssue?: string }
> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const { api, dispatched } = hedgeDispatch(runtime, guardDispatch);
  const { job, bindingVersion } = book.state;
  const automaticClose = !!job?.autoResume?.restoreClose;
  // 原号可能在核仓期间被迟到成交重新置为待核。账户快照不能覆盖该决定。
  const interrupted = (revision?: number) => book.state.koruRefusals?.some(r => r.disputed) ||
    automaticClose && (book.blocked || book.state.closeReview ||
    book.state.bindingVersion !== bindingVersion || book.state.job?.id !== job!.id || !book.state.job.autoResume ||
    book.state.job.ioc || (book.state.job.pending && book.state.job.pending.text !== intent.text) ||
    (revision !== undefined && book.revision !== revision));
  const hold = () => ({ status: 'pending' as const, message: book.state.job?.message ?? '原单待核对' });
  let id: string | undefined;
  try {
    id = await api.place(intent, watch);
  } catch (error) {
    if (book.blocked || book.state.job?.pending?.text !== intent.text) {
      return { status: 'pending', message: '一键平衡委托状态待核对，已保留原号' };
    }
    if (error instanceof OrderRejected) {
      // 临发守卫明确未放行：无号候选不能归给这张本地新号，也不能遮住已送达旧号的争议。
      if (isKoruRepair(book.state, intent) && !dispatched()) {
        onRejected?.(error.message);
        return { status: 'rejected', message: error.message };
      }
      let rejected = false;
      try {
        await runtime.reads.settle(intent.text, () => {
          if (isKoruRepair(book.state, intent)) {
            if (rejectWithEvidence(book, intent)) throw conflict('委托拒绝与已见证据不符，保留原号');
            // 原号先入反证索引，随后由原调用方同步清意图并保留其命令回执语义。
            book.update(s => rememberKoruRefusal(s));
          } else if (book.state.orderEvidence || book.state.pendingId) throw conflict('委托拒绝与已见证据不符，保留原号');
          onRejected?.(error.message);
          rejected = true;
        }, 'refused');
      } catch {
        if (isKoruRepair(book.state, intent) && book.state.job?.pending?.text === intent.text) {
          if (!book.blocked) holdRejectedHedge(book, now());
          return hold();
        }
        book.update(s => transition(s, 'review', '一键平衡拒绝与已见证据不符，保留原号，请核对订单与持仓', now()));
        return { status: 'pending', message: '一键平衡拒绝与已见证据不符，保留原号' };
      }
      if (rejected) return { status: 'rejected', message: error.message, ruleIssue: confirmedRuleIssue(error) };
    }
    if (error instanceof OrderEvidence) {
      if (!error.unrelated) watch.record([{}]);
      book.update(s => transition(s, 'review', '一键平衡受理回执无法匹配，保留原号，请核对订单与持仓', now()));
      return { status: 'pending', message: '一键平衡受理回执无法匹配，保留原号' };
    }
    // Disconnected POST: fall through to resolvePending with original text.
  }
  if (book.blocked || book.state.job?.pending?.text !== intent.text) {
    return { status: 'pending', message: '一键平衡受理号与已见委托不符，保留原号' };
  }
  if (!recordFokAck(watch, id)) {
    book.update(s => transition(s, 'review', '一键平衡受理号与已见委托不符，保留原号，请核对订单与持仓', now()));
    return { status: 'pending', message: '一键平衡受理号与已见委托不符，保留原号' };
  }
  let order: Order;
  try {
    order = await resolvePending(runtime, runtime.client());
  } catch (error) {
    if (interrupted()) return hold();
    const reason = error instanceof ContractError ? error.message : '一键平衡结果未确认，请按原编号核对，未重发';
    book.update(s => transition(s, 'review', reason + '。请核对实际持仓和未决委托', now()));
    return { status: 'pending', message: reason };
  }
  if (interrupted()) return hold();
  if (new D(order.filled).isZero()) {
    const msg = '一键平衡 FOK 未成交（' + (order.rejection ?? order.status) + '），仓位无变化，可刷新后重试或调高滑点';
    book.update(s => transition(s, 'review', msg, now()));
    return { status: 'done', matched: false, message: msg, ruleIssue: confirmedRuleIssue(order) };
  }
  const revision = book.revision;
  try {
    const manual = origin === 'manual' ? { job: job!, bindingVersion, order } : undefined;
    const post = await waitOwned(runtime, beforeBalance, await readKoruSettlement(runtime.client(), runtime),
      [250, 500, 750], now() + 3000, undefined, manual);
    requireOwned(book.state, post, now());
    if (manual) requireManualOrder(book.state, manual.job, bindingVersion, order);
    if (manual || book.state.job?.manualBalance) verifyManualBalance(runtime, post, job!);
    requireKoruVetoClear(book);
    if (!interrupted(revision) && job?.autoResume?.koruHedge === intent.text && intent.venue === job.plan.short) {
      koruDispatchGuard(runtime, reason => stopKoruPlan(book, reason, now()))(post);
      captureKoruFill(book, post, job.plan.short);
      requireKoruHedge(book.state, post);
    }
  } catch (error) {
    if (interrupted(revision)) return hold();
    const reason = error instanceof ContractError ? error.message : '一键平衡成交后持仓暂未能核实';
    book.update(s => transition(s, 'review', reason + '。请核对订单与持仓', now()));
    return { status: 'pending', message: reason };
  }
  if (interrupted(revision)) return hold();
  const actionLabel = preview.strategy === 'reduce' ? '只减平仓 ' : '补齐缺失腿 ';
  if (matched(book.state.owned, preview.shortVenue)) {
    const msg = '双腿已一键平衡并核实持仓（' + actionLabel + order.filled + ' 股）';
    book.update(s => {
      delete s.job!.manualBalance;
      delete s.job!.manualResidual;
      delete s.job!.autoCloseSource;
      s.inBatch = false;
      s.job!.pendingHedge = null;
      clearMatchedKoruRepair(s);
      transition(s, postMatchedStatus(s.job!, s.owned), msg, now());
    });
    return { status: 'done', matched: true, message: msg };
  }
  const msg = '已执行一键平衡（' + actionLabel + order.filled + ' 股），仍有剩余残腿，可继续一键平衡';
  // 受单笔上限限制时继续保留本次凭据，下一次预览仍须核实同一余仓。
  book.update(s => transition(s, 'review', msg, now()));
  return { status: 'done', matched: false, message: msg };
}

// 仅已结清的分批开仓可在下一批开始前暂停。单看两腿等量，不能排除首仓缺证或在途委托。
function settledKoruOpenBasis(book: Book, rechecking?: Order[]) {
  const s = book.state;
  const job = s.job!, basis = job.autoResume?.koruBasis ?? job.koruPlanBasis;
  if (!splitOpenPlan(job.plan) || !usesKoruOpenRecovery(job.plan) || job.status !== 'running' ||
      s.inBatch || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck || s.pendingAt != null ||
      s.rebalance?.pending || s.reservation || s.iocEvidence || hasSubmissionEvidence(s) || s.pendingAliases?.length ||
      s.pendingReads || s.pendingFill !== '0' || Object.keys(s.pendingTrades).length ||
      s.closeReview || s.koruHistoryMissing || s.koruRefusals?.length ||
      !matched(s.owned, job.plan.short) || !new D(job.done).lt(job.plan.qty)) return;
  if (basis && (!basis.gate || !basis.short || !basis.id || basis.gateRevoked || basis.job !== job.id ||
      basis.binding !== s.bindingVersion || basis.action !== 'open' || basis.pair !== pairKey(resolvePair(job.plan)))) return;
  // 只在拒绝时查执行账。IOC 可先于挂单终态入账，后续补齐则按本任务首腿之后的结算顺序核对。
  const { rows, contiguousFrom } = book.recentExecutions(10_000);
  // 批间手动暂停已撤销自动恢复依据，核零撤单也没有成交时间。仅在复查原号本身被拒时，
  // 核对本任务执行账的最近一组和累计进度，只裁决停发状态，不据此补录仓号或重新授权。
  if (rechecking && (!basis || basis.filled === '0')) {
    const [gate] = rechecking;
    if (makerBatch(gate.text, gate.tif)?.prefix !== 'koru') return;
    if (basis && (basis.text !== gate.text || basis.id !== gate.id || gate.filled !== '0' ||
        basis.done !== job.done || basis.before !== s.owned.GATE)) return;
    const records = rows.filter(r => r.jobId === job.id);
    const orders = records.map(r => r.order).reverse();
    if (!isDeepStrictEqual(settledMakerGroup({ ...job, lastOrders: orders }), rechecking)) return;
    const ids = new Set<string>();
    let opened = new D(0), hedged = new D(0);
    for (const { rowid, binding, hedgeConflict, order } of records) {
      const key = order.venue + ':' + order.id;
      if (rowid < contiguousFrom || binding !== s.bindingVersion || hedgeConflict || !order.terminal ||
          order.reduceOnly || !isLegacyVenue(order.venue) || !order.id || ids.has(key) ||
          (order.symbol && order.symbol !== legacyKoruSymbol(order.venue))) return;
      ids.add(key);
      const qty = new D(order.filled);
      if (order.status === 'FILLED' ? !qty.gt(0) || !qty.eq(order.qty)
        : order.status !== 'CANCELLED' || qty.lt(0) || !qty.lt(order.qty)) return;
      if (order.venue === 'GATE' && order.side === 'BUY') opened = opened.plus(qty);
      else if (order.venue === job.plan.short && order.side === 'SELL') hedged = hedged.plus(qty);
      else return;
    }
    return opened.eq(job.done) && hedged.eq(job.done) && opened.plus(job.startOwned ?? '0').eq(s.owned.GATE);
  }
  if (!basis?.gateAt || !basis.shortAt) return;
  const first = rows.find(r => r.jobId === job.id && r.order.text === basis.text);
  if (!first || first.binding !== basis.binding || first.hedgeConflict || first.rowid < contiguousFrom) return;
  const gate = first.order, batch = makerBatch(gate.text, gate.tif);
  if (batch?.mode !== 'maker' || batch.prefix !== 'koru' || gate.venue !== 'GATE' || gate.side !== 'BUY' ||
      gate.reduceOnly || (gate.symbol && gate.symbol !== legacyKoruSymbol('GATE')) ||
      !gate.terminal || !['FILLED', 'CANCELLED'].includes(gate.status) || gate.id !== basis.id ||
      gate.filled !== basis.filled || !new D(gate.filled).gt(0) || !new D(basis.done).plus(gate.filled).eq(job.done) ||
      !new D(basis.before).plus(gate.filled).eq(s.owned.GATE)) return;
  const ids = new Set<string>();
  let filled = new D(0);
  for (const { rowid, order, jobId, binding, hedgeConflict } of rows) {
    if (jobId !== job.id || rowid === first.rowid) continue;
    const ioc = iocBatch(order.text) === batch.id;
    if (!ioc && rowid < first.rowid) continue;
    if (rowid < contiguousFrom || binding !== basis.binding || hedgeConflict || !order.terminal ||
        order.venue !== job.plan.short || order.side !== 'SELL' || order.reduceOnly || !order.id || ids.has(order.id) ||
        (order.symbol && order.symbol !== legacyKoruSymbol(job.plan.short))) return;
    const qty = new D(order.filled);
    if (order.status === 'FILLED' ? !qty.gt(0) || !qty.eq(order.qty)
      : order.status !== 'CANCELLED' || qty.lt(0) || !qty.lt(order.qty)) return;
    if (ioc) {
      if (order.tif !== 'IOC' || order.orderType !== 'MARKET') return;
    } else if (koruBalanceKind(order.text) !== 'hedge' || (order.tif && order.tif !== 'FOK') ||
        order.orderType === 'MARKET' || (order.status === 'CANCELLED' && !qty.isZero())) return;
    ids.add(order.id);
    filled = filled.plus(qty);
  }
  if (!filled.eq(gate.filled)) return;
  return true;
}

export async function executeBatch(runtime: Runtime): Promise<HedgeTickOutcome> {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  if (!isLegacyExecution(job.plan)) {
    return await executePairBatch(runtime);
  }
  const { plan } = job, closing = plan.action === 'close';
  const batchStartDone = job.done;
  const split = splitOpenPlan(plan);
  let betweenBatches = split && usesKoruOpenRecovery(plan) && new D(job.done).gt(0);
  let rechecking: Order[] | undefined;
  const checkPosition = koruDispatchGuard(runtime, reason => {
    // 已配平的批间拒绝由下方 catch 一次提交暂停、撤权和复查结果。
    if (!betweenBatches) stopKoruPlan(book, reason, now());
  });
  const sameJob = () => book.state.job?.id === job.id && book.state.job.status === 'running';
  const fence = runtime.killFence?.();
  let marketMoved = false;
  let firstFok = false;
  let preflightAsset: string | undefined;
  const requireWindow = () => {
    requireJobWindow(job, now());
    if (runtime.stopping() || runtime.killFence?.() !== fence || book.state.job?.stopRequested) {
      throw conflict('急停已生效，计划暂停');
    }
  };
  let releaseL205Quota: (() => void) | undefined;
  try {
    requireWindow();
    if (book.state.inBatch || job.pending || job.ioc) throw conflict('上批尚未结清');
    if (job.openRetry?.done === job.done && job.openRetry.version !== undefined &&
        runtime.link?.version !== job.openRetry.version) throw conflict('挂单前专户状态有变化，请重新核对');
    if (isMakerMode(plan.mode)) await runtime.prepareMaker?.();
    if (!sameJob()) return {};
    requireWindow();
    const link = isMakerMode(plan.mode) ? runtime.link : undefined;
    const version = link?.version;
    const unchanged = () => !link || (link === runtime.link && link.ws.alive && link.version === version &&
      link.job === job.id && link.binding === book.state.bindingVersion && link.ws.uid === book.state.binding?.uid);
    const api = client();
    let initial, account;
    const checkAssets = split && usesKoruOpenRecovery(plan) && !!link;
    // A failed positions GET supplies no digest. It must still force the
    // entire barrier and use the last verified, same-job position IDs.
    const accountCheck = job.openRetry?.done === job.done ? job.openRetry.accountCheck : undefined;
    const assetVersion = accountCheck?.positionVersion;
    const unverifiedPush = link && link.version !== (link.verified?.version ?? 0);
    if (accountCheck) {
      if (!link || !checkAssets || !unchanged()) throw conflict('挂单前专户状态有变化，请重新核对');
      const group = link.lastGroup.length ? link.lastGroup : settledMakerGroup(job);
      if (group.length) {
        if (!link.lastGroup.length) rechecking = group;
        await recheckMakerGroup(api, group, true);
        rechecking = undefined;
      } else if (new D(job.done).gt(0) || job.lastOrders.length) throw conflict('挂单前专户状态有变化，请重新核对');
      if (!sameJob()) return {};
      requireWindow();
    }
    const assetRead = link?.assetFeed?.version;
    try {
      [initial, account] = await readBatchInputs(job,
        link ? link.prices.read(market, plan, true) : market.read(plan.short, true),
        api.account(undefined, openReadCheck(runtime)),
        book.state);
    } catch (error) {
      if (error instanceof ReadFailure && error.transient && unchanged()) {
        const partial = checkAssets ? readVeto(error) : undefined;
        const detail = executionReason(error, '账户或行情读取暂时失败');
        if (checkAssets && unverifiedPush) throw conflict(detail + '，批间存在未核实的专户推送');
        if (checkAssets && !partial?.positions && !assetVersion && venues.some(v =>
          !new D(book.state.owned[v]).isZero() && !link?.verified?.positions[v]?.every(Boolean))) {
          throw conflict(detail + '，缺少可复核的持仓身份');
        }
        if (partial?.positions && ((assetVersion && assetVersion !== partial.positionVersion) || venues.some(v => {
          if (new D(book.state.owned[v]).isZero()) return false;
          const current = partial.positions![v], old = link?.verified?.positions[v];
          return !current?.[0] || !current[1] || (old && old.some((id, i) => id !== current[i]));
        }))) throw conflict(detail + '，同期持仓编号或创建时间不符');
        if (waitForOpen(runtime, job, fence, detail, false, checkAssets ? { positionVersion: partial?.positionVersion } : undefined)) return {};
      }
      throw error;
    }
    if (!sameJob()) return {};
    if (checkAssets) preflightAsset = makerBase(account)?.assetIssue?.reason;
    if (link) verifyReconnectedPositions(link, account);
    requireWindow();
    if (link?.idleAvailable && now() >= link.idleAvailable.at - 1000 && now() - link.idleAvailable.at < 6000) {
      account = tightenAccountAvailable(account, link.idleAvailable.value);
    }
    const base = job.startOwned ?? '0';
    const pendingAsset = checkAssets ? checkAssetFeed(link, account, assetRead, book) : undefined;
    requirePlan(book.state, account, plan, now(), job.done, base);
    checkPosition(account);
    if (job.autoResume?.koruBasis || job.koruPlanBasis) requireKoruHedge(book.state, account);
    if (checkAssets) {
      const meta = makerBase(account);
      const issue = meta?.assetIssue ?? (pendingAsset ? { reason: pendingAsset, retryable: true } : undefined);
      const changedIdentity = venues.some(v => {
        const prior = link?.verified?.positions[v];
        return prior && !new D(account.positions[v]).isZero() && prior.some((id, i) => id !== meta?.positions[v]?.[i]);
      });
      if (accountCheck || issue || !meta || unverifiedPush || link?.idleAssetIssue || changedIdentity || !completeOpenOrderList(account.openOrders)) {
        const before = account.positionVersion ?? 'flat';
        const reason = issue?.reason ?? '专户资产归属未核实';
        const problem = link?.idleAssetIssue ? '专户推送已变化，' + link.idleAssetIssue.reason :
          unverifiedPush || !unchanged() ? '专户推送或连接已变化' :
          !completeOpenOrderList(account.openOrders) ? 'open_orders 挂单列表被过滤或分页不完整' :
          (assetVersion && before !== assetVersion) || venues.some(v => {
            if (new D(account.positions[v]).isZero()) return false;
            const id = meta?.positions[v], prior = link?.verified?.positions[v];
            return !id?.[0] || !id[1] || (prior && (id[0] !== prior[0] || id[1] !== prior[1]));
          }) ? '持仓编号或创建时间缺失或变化' :
          koruWaitRisk(initial, plan, account, job.done, base);
        if (issue?.retryable && !problem && waitForOpen(runtime, job, fence, '批前核仓时，' + reason, false, { positionVersion: before })) return {};
        if (issue || !meta || problem) {
          const cause = (issue || !meta ? reason : '批前核仓复查') + (problem ? '，' + problem : '');
          throw conflict(cause);
        }
      }
    }
    if (link) recordVerifiedIdleLink(link, account, book.state.owned, book.state.job?.lastOrders);
    if (job.openRetry?.checkAt !== undefined) book.update(s => finishOpenCheck(s.job!, '通过，账户和持仓已核实，继续试算'));
    let snapshot;
    try { snapshot = link?.prices.latest(initial, plan) ?? initial; }
    catch (error) {
      if (error instanceof MarketMoved && split && unchanged() && !koruWaitRisk(initial, plan, account, job.done, base) &&
          waitForOpen(runtime, job, fence, '执行盘口已更新')) return {};
      throw error;
    }
    const price = pricePlan(snapshot, plan, now(), account, job.done, base);
    if (!closing) runtime.priceRisk?.(price, snapshot, account);
    if (price.waitForSpread) {
      book.update(s => transition(s, 'running', '等待最低价差，下次按间隔复查', now()));
      return {};
    }
    if (price.errors.length || !price.gateLimit || (!usesMarketHedge(plan) && !price.shortLimit)) {
      if (split && onlyMarketIssues(price) && unchanged()) {
        const risk = koruWaitRisk(snapshot, plan, account, job.done, base);
        if (risk) throw conflict(risk);
        if (waitForOpen(runtime, job, fence, price.errors[0])) return {};
      }
      throw conflict(price.errors[0] ?? '本批未取得保护价');
    }
    if (isMakerMode(plan.mode)) {
      const { label } = MAKER_MODES[plan.mode];
      betweenBatches = false;
      const outcome = await executeMaker(runtime, price, () => {
        requireWindow();
        requirePlan(book.state, account, plan, now(), job.done, base);
        if (link && (!link.ws.alive || link.version !== version || link.assetFeed?.pending.size)) throw conflict('挂单前专户状态有变化，请重新核对');
        if (market.isBookCurrent?.(snapshot.gate) === false || market.isBookCurrent?.(snapshot.short) === false) throw conflict(label + ' 发送条件失效');
        link?.prices.guard(snapshot.gate, snapshot.short);
        if (!sameJob()) throw conflict(label + ' 发送条件失效');
        if (now() >= price.expiresAt) throw new MarketMoved(label + ' 发送条件失效');
      }, account, snapshot);
      if (outcome.marketMiss && unchanged() && waitForOpen(runtime, job, fence, outcome.message)) return {};
      const activeLink = runtime.link;
      const linkOk = !link || Boolean(
        activeLink && activeLink.ws.alive && !activeLink.idleAssetIssue && activeLink.job === job.id &&
        activeLink.binding === book.state.bindingVersion &&
        activeLink.ws.uid === book.state.binding?.uid &&
        activeLink.verified?.version === activeLink.version,
      );
      if (outcome.recoverable && split && linkOk) {
        const latestSnap = activeLink?.prices.snapshot(plan) ?? snapshot;
        let checkedAccount = activeLink?.assetFeed?.pending.size ? null : (outcome.verifiedBase ?? activeLink?.verified?.base ?? null);
        if (checkedAccount && activeLink?.idleAvailable &&
            now() >= activeLink.idleAvailable.at - 1000 && now() - activeLink.idleAvailable.at < 6000) {
          checkedAccount = tightenAccountAvailable(checkedAccount, activeLink.idleAvailable.value);
        }
        const currentDone = book.state.job?.done ?? job.done;
        const risk = koruWaitRisk(latestSnap, plan, checkedAccount, currentDone, base);
        const needAccCheck = outcome.needsAccountCheck && checkAssets ? {} : undefined;
        if (!risk && advanceOrWaitOpen(runtime, job, fence, batchStartDone, outcome.message, needAccCheck)) {
          if (book.state.job?.status === 'running') {
            if (outcome.commitIdleRecovery && !outcome.commitIdleRecovery()) {
              outcome.abortIdleRecovery?.('自动复查提交前专户推送或状态已变化，已暂停');
              book.update(s => {
                delete s.job!.openRetry;
                transition(s, 'paused', outcome.message + '，专户状态已变化，计划暂停', now());
              });
            }
          } else {
            outcome.abortIdleRecovery?.('同一进度自动复查已达上限，已暂停');
          }
          return {};
        }
        outcome.abortIdleRecovery?.(risk ?? '未满足自动复查条件，计划暂停');
      } else if (outcome.abortIdleRecovery) {
        outcome.abortIdleRecovery(!linkOk ? '专户私有连接或推送状态已变化，计划暂停' : '未满足自动复查条件，计划暂停');
      }
      book.update(s => {
        const current = s.job!;
        s.inBatch = false;
        if (new D(current.done).eq(plan.qty)) {
          delete current.openRetry;
          transition(s, 'completed', '计划已完成，' + label + '、' + (usesMarketHedge(plan) ? '市价对冲' : 'IOC') + '与双腿持仓已核对', now());
        } else if (current.status !== 'running') {
          transition(s, current.status, rejectPause(current) ?? '余单与两腿已核实，不再追加委托', now());
        } else if (runtime.stopping() || runtime.killFence?.() !== fence || current.stopRequested) {
          const stopped = Boolean(current.stopRequested);
          transition(s, stopped ? 'stopped' : 'paused',
            (runtime.stopping() && !stopped ? '服务正在停止' : '急停已生效') + '，余单已核实，计划' + (stopped ? '已停止' : '暂停'), now());
        } else {
          if (!outcome.pause) delete current.openRetry;
          transition(s, outcome.pause ? 'paused' : 'running', outcome.message, now());
          if (!outcome.pause && outcome.retryAfterMs !== undefined && current.status === 'running') {
            current.nextAt = now() + Math.min(plan.intervalSec * 1000, outcome.retryAfterMs);
          }
        }
      });
      return {};
    }
    if (!closing && runtime.checkL205BeforeOpen) {
      const est = Number(new D(price.next).times(price.gateLimit).toFixed(2));
      const releaseFn = runtime.checkL205BeforeOpen(plan, Number.isFinite(est) && est > 0 ? est : null);
      if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
    }
    if (!isFokMode(plan.mode)) throw conflict('执行模式无效');
    const started = now(), qty = price.next;
    const batchId = randomUUID();
    const beforeGate = { ...book.state.owned };
    firstFok = true;
    const gate = await submit(runtime, client(() => {
      requireWindow();
      checkPosition(account);
      requirePlan(book.state, account, plan, now(), job.done, base);
      marketMoved = now() >= price.expiresAt;
      if (!sameJob() || marketMoved || market.isBookCurrent?.(snapshot.gate) === false
        || market.isBookCurrent?.(snapshot.short) === false) throw conflict('首腿发送条件失效');
    }), { venue: 'GATE', fillTick: snapshot.gate.rule?.tick, side: closing ? 'SELL' : 'BUY', qty, price: price.gateLimit, reduceOnly: closing, text: 'koru-f-' + batchId }, account);
    firstFok = false;
    if (new D(gate.filled).isZero()) {
      if (!book.state.job?.stopRequested && runtime.killFence?.() === fence && !runtime.stopping() &&
          gate.confirmedFokMiss && waitForOpen(runtime, job, fence, 'Gate 限价 FOK 已核实零成交', true)) return {};
      book.update(s => {
        s.inBatch = false;
        if (s.job!.status === 'running') {
          const stopped = Boolean(s.job!.stopRequested);
          transition(s, stopped ? 'stopped' : 'paused',
            stopped ? '急停已生效，Gate 限价 FOK 未成交，已停止'
              : gate.rejection ? 'Gate 限价 FOK 被拒：' + gate.rejection + '，已暂停' : 'Gate 限价全成或撤单未成交，已暂停', now());
        }
      });
      return {};
    }
    if (!new D(gate.filled).eq(qty)) throw conflict('Gate 全成或撤单异常部分成交，请核对残腿');

    // No new batches after pause/stop. Finish the exact hedge of this confirmed Gate fill,
    // or enter persisted pendingHedge wait if spread/liquidity is temporarily insufficient.
    return await executeHedgeTick(runtime, { immediate: true, beforeGate, startedAt: started, entryFence: fence });
  } catch (error) {
    if (!book.state.job?.stopRequested && runtime.killFence?.() === fence && !runtime.stopping()) {
      if (firstFok && error instanceof OrderRejected && error.marketMiss &&
          waitForOpen(runtime, job, fence, 'Gate 限价 FOK 流动性不足')) return {};
      if (firstFok && marketMoved && error instanceof ContractError &&
          waitForOpen(runtime, job, fence, '临发盘口已变化')) return {};
    }
    let reason = executionReason(error, '账户、盘口或委托暂时无法核实');
    const asset = runtime.link?.job === job.id ? runtime.link.idleAssetIssue : undefined;
    for (const detail of [preflightAsset, asset?.reason]) {
      if (detail && !reason.includes(detail)) reason += '，' + detail;
    }
    if (betweenBatches && sameJob() && !book.state.inBatch && !settledKoruOpenBasis(book, rechecking)) {
      stopKoruPlan(book, reason, now());
      return {};
    }
    if (book.state.inBatch) book.update(s => transition(s, 'review', reason + '。请核对实际持仓和未决委托', now()));
    else if (sameJob()) book.update(s => {
      if (betweenBatches) {
        // 重连、账户部分失败和完整读数均可能先报告换仓。批前拒绝统一撤权，保留原仓供手动继续复核。
        if (s.job!.autoResume?.koruBasis) s.job!.koruPlanBasis = s.job!.autoResume.koruBasis;
        delete s.job!.autoResume;
        reason = reason.replace(/，请人工核对$/, '') + '，已停止自动恢复，请人工核对后继续';
      }
      transition(s, s.job!.stopRequested ? 'stopped' : 'paused', reason, now());
      if (split && usesKoruOpenRecovery(plan) && !s.job!.pushChecks?.[0]?.reason.includes(reason)) {
        logCheck(s.job!, asset?.at ?? now(), '批前核仓时，' + reason, '未通过，禁止新增委托');
      }
    });
    return {};
  } finally {
    if (releaseL205Quota && !book.state.job?.pending && !book.state.job?.ioc) {
      try { releaseL205Quota(); } catch { /* best effort */ }
    }
  }
}

export { priceBalance };
