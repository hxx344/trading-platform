import { canCheckMakerConflict, checkMakerConflict } from './auto-conflict.ts';
import { createKoruRecovery } from './auto-resume-koru.ts';
import { awaitingKoruShort } from './koru-basis.ts';
import { stopAutoResume } from './auto-resume-stop.ts';
import {
  afterReconcile, autoResumeJob, genericRepairStop, genericResidualAction, hasResidual, nextRepairTry,
  recoveryFailure, repairMessages, residualKey,
} from './auto-resume-policy.ts';
import { afterRepairDelay, beginRecoveredFill, beginRecoveryCheck, MAX_ATTEMPTS, MAX_REDUCES } from './batch-budget.ts';
import { isPairCleanlyMatched } from './batch-rules.ts';
import { classify, fokZeroKey, pushedOrder } from './client.ts';
import { needsRejectCheck } from './entry-rejects.ts';
import { accountWithKoruVeto } from './evidence.ts';
import { transition, verifyReconcile, type Runtime } from './execution.ts';
import { reconcileGenericAccount, RepairDepthError, repairGenericResidual } from './generic-exec.ts';
import { D, requireJobWindow, requireOwned, requirePlan } from './guards.ts';
import { conflict, emptyEvidence, type Book, type Ledger } from './ledger.ts';
import { koruRepairBudgetIssue, releaseKoruReduction } from './koru-settlement.ts';
import { watchCloseEcho } from './maker-state.ts';
import { logCheck } from './open-retry.ts';
import { koruBalanceKind, mentionsOrderText } from './order-identity.ts';
import { canAutoResume, closeRestoreGrant, intentSymbol, isLegacyExecution, resolveMakerLeg, resolvePair, resolveRoleSpecs } from './pair.ts';
import { isMakerMode, MAKER_MODES, type Account, type Intent, type Job, type Order, type PairConfig, type ShortVenue } from './types.ts';

export { autoResumeAt, autoResumeJob } from './auto-resume-policy.ts';
export const HEDGE_WAIT_MS = 60_000;

export function grantAutoResume(job: Job, enabled = true) {
  delete job.unknownRejects;
  if (!enabled) {
    delete job.autoResume;
    return;
  }
  if (job.chaseCount !== undefined) job.chaseCount = 0;
  if (canAutoResume(job.plan)) job.autoResume = { attempts: 0, until: job.validUntil,
    ...(!isLegacyExecution(job.plan) && { generic: true as const }) };
  else delete job.autoResume;
  const last = job.lastOrders[0];
  if (job.autoResume && !job.autoResume.generic && job.plan.action === 'open' && !job.pending && !job.ioc &&
      !job.pendingHedge && last?.terminal && koruBalanceKind(last.text) === 'reduce') {
    // 新授权后的首次核对可能由用户直接发起，不能依赖调度器先初始化进度。
    job.autoResume.done = job.done;
    job.autoResume.reduces = 0;
    job.autoResume.koruPriorReduction = last.text;
  }
}

// 通用平仓原号已经按零成交记入 executions，迟到的反证只撤权，不改写成交或覆盖下一单。
export function checkLateMakerClosePush(book: Book, row: Record<string, unknown>, trade: boolean, now: number) {
  const { binding, job, closeReview } = book.state;
  if (!binding || !job || closeReview || row.user_id !== binding.uid || !isMakerMode(job.plan.mode)) return false;
  const { cxPrefix, tif } = MAKER_MODES[job.plan.mode];
  const pending = job.pending;
  let prior: Order | undefined;
  for (const text of [row.text, row.client_order_id]) {
    if (typeof text !== 'string' || !text.startsWith(cxPrefix) || text === pending?.text) continue;
    prior = book.currentMakerExecution('text', text);
    if (prior) break;
  }
  const id = row.order_id;
  if (!prior && typeof id === 'string' && id && id !== book.evidence.pendingId) {
    // 交易所编号只在同合约内比较。已有完整在途原号时交给当前委托的证据检查。
    if (pending && mentionsOrderText(row, pending.text)) return false;
    const { makerSpec } = resolveRoleSpecs(resolvePair(job.plan), resolveMakerLeg(job.plan));
    if ((row.symbol != null && row.symbol !== makerSpec.symbol) ||
        (row.exchange_type != null && row.exchange_type !== makerSpec.venue)) return false;
    prior = book.currentMakerExecution('id', id);
    if (prior && ((row.symbol != null && row.symbol !== intentSymbol(prior)) ||
        (row.exchange_type != null && row.exchange_type !== prior.venue))) return false;
  }
  if (!prior || prior.tif !== tif || !prior.reduceOnly || !prior.terminal || prior.filled !== '0' ||
      (!job.plan.exit && prior.status !== 'CANCELLED')) return false;
  const watch = { uid: binding.uid, intent: prior, orderId: prior.id, record() {} };
  const result = classify(watch, [{ row, trade }]);
  if (!result.conflict && !result.seen.some(o => o.positive)) return false;
  try {
    book.update(s => {
      s.closeReview = prior.text;
      s.job!.updatedAt = now;
      logCheck(s.job!, now, '平仓原号 ' + prior.text + ' 的迟到推送与核零记录冲突', '已停止自动恢复，请核对原单及持仓');
    });
  } catch (error) {
    book.holdCloseReview(prior.text);
    throw error;
  }
  return true;
}

// 同步拒单后原号可能已离开 pending，此时迟到的正成交仍须阻止下一次调度。
// 只有已按原号结清、逐字段一致的核零回声可以免于使连接版本失效。
export function checkLateClosePush(book: Book, row: Record<string, unknown>, trade: boolean, at: number, now: number) {
  const { binding, closeZeros, job } = book.state;
  if (!binding || !job || row.user_id !== binding.uid) return false;
  const original = (i: Intent) => mentionsOrderText(row, i.text);
  // 订单号只在合约内有意义。完整客户端号优先，错配字段仍交给 classify 判冲突。
  const prior = closeZeros?.find(({ intent }) => original(intent)) ??
    (job.pending && original(job.pending) ? undefined : closeZeros?.find(({ intent, id }) =>
      id && row.order_id === id && (row.symbol == null || row.symbol === intentSymbol(intent)) &&
      (row.exchange_type == null || row.exchange_type === intent.venue)));
  if (!prior || prior.intent.text === job.pending?.text) return false;
  const { intent, id, key } = prior;
  const watch = { uid: binding.uid, intent, orderId: id ?? null, record() {} };
  if (!trade && key && id && Number.isSafeInteger(at) && at <= now + 1000 && now - at < 6000) {
    try {
      const o = pushedOrder(row, watch);
      if (o.at <= now + 1000 && now - o.at < 6000 && fokZeroKey(o) === key) return true;
    } catch { /* 检查原号冲突 */ }
  }
  const { conflict: disputed, seen } = classify(watch, [{ row, trade }]);
  const positive = seen.some(o => o.positive);
  if (!job.autoResume || (!disputed && !positive && (id || !seen.length))) return false;
  book.update(s => {
    const j = s.job!;
    delete j.autoResume;
    s.inBatch = true;
    s.closeReview = intent.text;
    // 只有同步拒绝尚无入账终态，才可恢复原号。已有另一张委托时绝不覆盖它。
    if (!id && !j.pending && !j.ioc && !s.rebalance?.pending) {
      j.pending = intent;
      s.pendingAt = prior.at;
      if (prior.reservation) s.reservation = prior.reservation;
      Object.assign(s, emptyEvidence(), { orderEvidence: true, pendingPositive: positive, pendingConflict: disputed });
    }
    const reason = '平仓修复原号 ' + intent.text + ' 的迟到推送与拒绝或核零记录冲突';
    logCheck(j, now, reason, '已停止自动恢复，需人工核对原单及持仓');
    transition(s, 'review', reason + '，请人工核对原单及持仓', now);
  });
  return false;
}

interface Deps {
  runtime: Runtime;
  lock: () => Promise<void>;
  checkLock: () => void;
  guardL205: (short: ShortVenue, notionalUsd: number | null, reserve: boolean, pair?: PairConfig, singleMargin?: string, purpose?: 'new-risk' | 'hedge') => (() => void) | void;
  notify?: (key: string, text: string) => void;
}

export async function runAutoResume({ runtime, lock, checkLock, guardL205, notify }: Deps) {
  const { book, now, client } = runtime;
  const job = book.state.job!, { plan } = job;
  const fence = runtime.killFence?.(), binding = book.state.bindingVersion;
  const sameTask = () => {
    const s = book.state;
    return s.job?.id === job.id && !s.job.stopRequested && s.bindingVersion === binding &&
      runtime.killFence?.() === fence && !runtime.stopping() && !book.blocked;
  };
  const authorized = () => sameTask() && Boolean(book.state.job?.autoResume);
  const alive = () => authorized() && Boolean(autoResumeJob(book.state));
  const limitedMs = () => {
    try { return client().readBackoff?.() ?? 0; }
    catch { return 0; } // 没有可用连接时按常规间隔重试
  };
  // 只有首次限频等待不计次。之后平仓单腿遇到新增限频时照常消耗一次复查预算。
  const first = limitedMs();
  if (job.autoResume!.nextAt === undefined && first > 0) {
    book.update(s => {
      s.job!.autoResume!.nextAt = now() + first;
      s.job!.message = '接口限频，' + first / 1000 + ' 秒后自动恢复';
    });
    return;
  }

  function giveUp(reason: string) {
    const message = stopAutoResume(book, reason, now());
    try { notify?.('cx-auto-' + job.id + '-' + book.revision, '【CrossEx 分批任务】' + message); }
    catch { /* 通知故障不得影响账本 */ }
  }

  function countTry() {
    if (!authorized()) return;
    const next = nextRepairTry(book.state.job!.autoResume!, plan.action, now);
    if (next === undefined) return;
    book.update(s => { s.job!.autoResume!.tries = next; });
  }

  // 用户选定「继续等价差」后，恢复只能回到等价差，不得改按滑点补齐或减仓。
  async function resumeSpreadWait() {
    const account = await accountWithKoruVeto(book, client());
    if (!alive()) return;
    requireOwned(book.state, account, now());
    if (plan.action === 'open') {
      if (book.state.leverage) throw conflict('杠杆变更结果待核对');
      if (account.openBlocked) throw conflict(account.openBlocked);
      if (!new D(account.leverage[plan.short]).eq(plan.shortLeverage)) throw conflict('补齐腿实际杠杆已变化');
      guardL205(plan.short, null, false, undefined, undefined, 'hedge');
    }
    book.update(s => {
      s.inBatch = true;
      s.job!.pendingHedge!.consecutiveRejects = 0;
      transition(s, 'running', '已自动核清委托，继续等价差补对冲', now());
      s.job!.nextAt = now();
    });
  }

  const { settleResidual, close } = createKoruRecovery(runtime, plan, binding, {
    checkLock, authorized, alive, countTry, giveUp,
    reserveHedge: (amount, margin) => guardL205(plan.short, amount, true, undefined, margin, 'hedge'),
  });

  const checkingConflict = book.state.pendingConflict;
  book.update(s => {
    const j = s.job!, a = j.autoResume!, at = now(), key = residualKey(s);
    if (checkingConflict) {
      a.checkingConflict = true;
      j.message = '正在按原号核对满成挂单、同批对冲和两腿实仓';
    }
    beginRecoveryCheck(j, at, key, plan.intervalSec);
  });
  try { requireJobWindow(job, now()); }
  catch { return giveUp('本次确认已满 24 小时或时钟异常'); }
  if (book.state.job!.autoResume!.attempts > MAX_ATTEMPTS) return giveUp('同一进度自动恢复 ' + MAX_ATTEMPTS + ' 次仍未通过');
  try {
    await lock();
    if (checkingConflict) {
      const guard = () => {
        checkLock();
        if (!alive() || !book.state.job?.autoResume?.checkingConflict || !canCheckMakerConflict(book.state)) {
          throw conflict('自动核对期间委托证据或授权已变化');
        }
      };
      guard();
      return await checkMakerConflict(runtime, guard, () => {
        if ((book.state.job!.autoResume!.reduces ?? 0) >= MAX_REDUCES) throw conflict('已达到自动减仓次数上限');
        guardL205(plan.short, null, false, resolvePair(plan), undefined, 'hedge');
      });
    }
    if (!alive()) return;
    let verified: Account | undefined;
    if (isLegacyExecution(plan)) {
      let change: ((s: Ledger) => void) | undefined;
      // 首次建空的原号已核清但身份未核实，必须先核仓，不能消耗补单预算。
      if (!hasResidual(book.state) || awaitingKoruShort(book.state)) {
        const pending = book.state.job!.pending;
        if (pending?.tif === 'FOK' && koruBalanceKind(pending.text) && closeRestoreGrant(book.state.job!, binding)) {
          if (!runtime.link) {
            try { await runtime.prepareMaker?.(); } catch { /* 仍可按原号查询 */ }
          }
          if (!alive()) return;
          if (runtime.link?.closeFeed) watchCloseEcho(runtime.link, pending);
        }
        try { change = await verifyReconcile(runtime, giveUp); }
        catch (error) {
          const key = residualKey(book.state);
          if (!alive() || key === undefined || awaitingKoruShort(book.state)) throw error;
          // 查清原号后才出现的缺口，从本轮修复开始计次。原号核零仍是同一缺口，不重复计次。
          const current = book.state.job!, auto = current.autoResume!;
          if (auto.done !== current.done || auto.residual !== key) {
            book.update(s => beginRecoveryCheck(s.job!, now(), key, plan.intervalSec));
          }
        }
        if (!alive()) {
          // The original order may have revoked renewal during verification. Commit
          // only the verified flat/matched result, never resume or repair on this path.
          if (change && sameTask() && needsRejectCheck(book.state, job)) {
            checkLock();
            book.update(change);
          }
          return;
        }
      }
      if (!change) {
        if (book.state.job!.pendingHedge?.manual) return await resumeSpreadWait();
        const issue = koruRepairBudgetIssue(book.state, now());
        if (issue) return giveUp(issue);
        return await settleResidual();
      }
      book.update(change);
      if (!authorized()) return;
    } else {
      const resolvingFirst = Boolean(book.state.job?.pending && isMakerMode(plan.mode) &&
        book.state.job.genericRepair && !book.state.job.genericRepair.first);
      const checked = await reconcileGenericAccount(runtime);
      if (!alive()) return;
      checkLock();
      if (book.revision === checked.revision) verified = checked.account;
      if (!isPairCleanlyMatched(book.state, resolvePair(plan))) {
        const allow = () => {
          checkLock();
          if (!alive()) throw conflict('自动修复期间任务、账户或授权已变化');
        };
        // 本轮查原单才发现首腿成交时，进入本批补差前就建立时间窗。
        // 包括升级前留下的原单，不能沿用上一批 tries，也不能反复重置同一笔未决。
        if (resolvingFirst && book.state.job?.genericRepair?.first) {
          book.update(s => beginRecoveredFill(s, residualKey, now));
        }
        // 本轮可能刚按原号核零。先复核实仓，再等待下一次只减，不能在同一轮立即重发。
        const retryAt = book.state.job!.genericRepair?.closeRetryAt;
        if (retryAt && retryAt > now()) {
          book.update(s => {
            s.job!.autoResume!.nextAt = retryAt;
            s.job!.message = '平仓只减修复未成交，等待重新核对持仓和行情';
          });
          return;
        }
        const action = genericResidualAction(book.state, plan.action, now);
        if (action.kind === 'wait') {
          book.update(s => {
            const j = s.job!, grant = j.autoResume!;
            grant.residual = action.key;
            grant.residualAt = action.since;
            grant.nextAt = Math.min(grant.until, action.deadline);
            j.message = '本批路由拒单已达上限，等待原只减回退窗口后复核持仓';
          });
          return;
        }
        const { reduce } = action;
        try {
          const result = await repairGenericResidual(runtime, allow, reduce, MAX_REDUCES);
          if (!result) return giveUp('当前组合存在单腿，合约归属、原批次或剩余修复额度无法确认');
          if (!alive()) return;
          book.update(s => {
            const a = s.job!.autoResume!;
            a.nextAt = now() + afterRepairDelay(result, a.reduces);
            s.job!.message = repairMessages[result];
          });
          return;
        } catch (error) {
          const reason = genericRepairStop(book.state.job, alive(), error);
          if (reason !== undefined) return giveUp(reason);
          if (!reduce && alive() && !book.state.job!.pending) countTry();
          throw error;
        }
      }
    }
    const next = afterReconcile(book.state, plan.action, binding, now);
    if (next.kind === 'done') return;
    if (next.kind === 'stop') return giveUp(next.reason);
    if (next.kind === 'wait') {
      book.update(s => {
        s.job!.autoResume!.nextAt = next.nextAt;
        s.job!.message = repairMessages.reduced;
      });
      return;
    }
    const { settled } = next;
    const account = verified ?? await client().account();
    if (!alive()) return;
    requireJobWindow(settled, now());
    requirePlan(book.state, account, plan, now(), settled.done, settled.startOwned ?? '0');
    if (plan.action === 'open') guardL205(plan.short, null, false, resolvePair(plan));
    book.update(s => {
      delete s.job!.openRetry;
      if (isLegacyExecution(plan)) releaseKoruReduction(s);
      delete s.job!.autoResume!.lastReductionAt;
      transition(s, 'running', '已自动核清委托和两腿持仓，继续执行', now());
    });
  } catch (error) {
    if (!authorized()) return;
    const failure = recoveryFailure(book.state, error, checkingConflict, close);
    if (failure.kind === 'done') return;
    if (failure.kind === 'stop') return giveUp(failure.reason);
    const { reason, retry, attempts, warn } = failure;
    const retryAt = book.state.job!.genericRepair?.closeRetryAt;
    const wait = Math.max(limitedMs(), retry, retryAt ? retryAt - now() : 0);
    book.update(s => {
      const j = s.job!;
      j.autoResume!.nextAt = now() + wait;
      j.updatedAt = now();
      j.message = reason + '。' + wait / 1000 + ' 秒后自动恢复（' + attempts + '/' + MAX_ATTEMPTS + '）';
      logCheck(j, now(), '自动恢复时，' + reason, '继续自动复查',
        error instanceof RepairDepthError ? error.depth : undefined);
    });
    if (warn) {
      try {
        notify?.('cx-auto-wait-' + job.id + '-' + book.state.job!.done,
          '【CrossEx 分批任务】' + reason + '。已自动恢复 ' + attempts + ' 次仍未通过，系统会继续重试，需要人工处理时请先点暂停');
      } catch { /* 通知故障不得影响账本 */ }
    }
  }
}
