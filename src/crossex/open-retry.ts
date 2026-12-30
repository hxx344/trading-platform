import { ContractError } from '../contracts.ts';
import { AccountDataError, makerBase, OrderEvidence, OrderRejected, ReadFailure, readVeto, TerminalOpenOrdersError } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched, matchedPairPositions, requireJobWindow } from './guards.ts';
import { conflict, type Ledger } from './ledger.ts';
import type { Market } from './market.ts';
import { isLegacyKoruPair, ownedQtyFor, ownedSymbolMap, resolvePair, splitOpenPlan } from './pair.ts';
import { pairWaitRisk } from './pair-pricing.ts';
import { koruWaitRisk } from './pricing.ts';
import { usesKoruOpenRecovery, type Account, type Job } from './types.ts';

const DELAYS = [1, 2, 4, 8, 15, 30, 30, 30] as const;

// Only local error categories may leave the private client. In particular a
// transport exception can contain a signed URL or an entire response body.
export function executionReason(error: unknown, fallback: string) {
  if (error instanceof AccountDataError) return error.detail;
  if (error instanceof ContractError || error instanceof OrderRejected) return error.message;
  if (error instanceof TerminalOpenOrdersError) {
    const asset = error.riskSnapshot && makerBase(error.riskSnapshot)?.assetIssue;
    return fallback + '，open_orders 挂单列表与委托终态不符' + (asset ? '，' + asset.reason : '');
  }
  if (error instanceof OrderEvidence) return '委托身份或成交证据不符';
  if (!(error instanceof ReadFailure)) return fallback;
  const veto = readVeto(error), read = veto?.failedRead ?? error;
  const source = read.source ?? '账户或行情';
  const issue = veto?.assetIssue;
  const cause = error.auth ? '鉴权失败' : read.reason === 'pagination' ? '分页不完整' :
    read.reason === 'invalid' ? '响应数据无效' : read.reason === 'http' ? 'HTTP 查询失败' :
    read.transient ? '读取超时或连接异常' : '读取失败';
  return source + ' ' + cause + (issue ? '，' + issue.reason : '');
}

// 一次残腿会连续写入核仓、中止和恢复三类记录，过短会挤掉最初的原因。
export const PUSH_CHECK_LIMIT = 20;

// 同一原因只留最近一条并累计次数，避免重复记录挤掉其他原因。
export function logCheck(job: Job, at: number, reason: string, result: string, depth?: import('./types.ts').RepairDepth) {
  const history = job.pushChecks ?? [], prior = history.find(c => c.reason === reason);
  const entry = { at, reason, result, ...(depth && { depth }), ...(prior ? { count: (prior.count ?? 1) + 1 } : {}) };
  job.pushChecks = [entry, ...history.filter(c => c !== prior)].slice(0, PUSH_CHECK_LIMIT);
}

export function finishOpenCheck(job: Job, result: string) {
  const retry = job.openRetry;
  if (retry?.checkAt === undefined) return;
  const entry = job.pushChecks?.find(item => item.at === retry.checkAt);
  if (entry) entry.result = '第 ' + retry.attempts + ' 次批前复查' + result;
  delete retry.checkAt;
}

export function openReadCheck(rt: Runtime) {
  const { job, owned, ownedBySymbol } = rt.book.state;
  if (job?.status === 'running' && splitOpenPlan(job.plan)) return { owned, ownedBySymbol, plan: job.plan };
}

export function activeOpenReadCheck(rt: Runtime, jobId: string) {
  const { job, owned, ownedBySymbol, inBatch } = rt.book.state;
  if (job?.id === jobId && (job.status === 'running' || (inBatch && (job.status === 'paused' || job.status === 'stopped'))) && splitOpenPlan(job.plan)) {
    return { owned, ownedBySymbol, plan: job.plan };
  }
}

function isOpenStateMatched(s: Ledger, job: Job) {
  const pair = resolvePair(job.plan);
  const expectedA = new D(job.startOwned ?? '0').plus(job.done);
  if (isLegacyKoruPair(pair)) {
    return matched(s.owned, job.plan.short) && new D(s.owned.GATE).eq(expectedA);
  }
  const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
  const actualA = new D(ownedQtyFor(s, pair.legA.symbol)).abs();
  return matchedPairPositions(ownedMap, pair) && actualA.eq(expectedA);
}

export function partialReadRisk(
  error: ReadFailure,
  job: Job,
  quotes?: Market,
  state?: Pick<Ledger, 'owned' | 'ownedBySymbol'>,
) {
  const partial = readVeto(error);
  if (quotes) {
    const pair = resolvePair(job.plan);
    if (isLegacyKoruPair(pair)) {
      return koruWaitRisk(quotes, job.plan, null, job.done, job.startOwned, partial);
    }
    const ownedMap = ownedSymbolMap(state?.owned ?? { GATE: '0', BINANCE: '0', OKX: '0' }, state?.ownedBySymbol);
    return pairWaitRisk(quotes, job.plan, null, ownedMap, job.done, partial);
  }
  // An idle settlement read has no paired pricing snapshot. Never replace a
  // budget or tier that could veto the remaining plan with a later response.
  if (partial && (partial.available !== undefined || Object.keys(partial.risks).length ||
      Object.keys(partial.risksBySymbol ?? {}).length)) {
    return '核仓时账户数据不完整，须核对余额和持仓档位';
  }
}

export function canRepeatIdleRead(rt: Runtime, error: unknown) {
  const s = rt.book.state, { job } = s;
  return error instanceof ReadFailure && error.transient && job?.status === 'running' &&
    !job.stopRequested && !job.pending && !job.ioc && !job.pendingHedge && !job.hedgeCheck &&
    splitOpenPlan(job.plan) && isOpenStateMatched(s, job) && !rt.stopping() &&
    !partialReadRisk(error, job);
}

// Wait for both reads. A faster network failure must not hide a sibling's hard failure.
export async function readBatchInputs(
  job: Job,
  market: Promise<Market>,
  account: Promise<Account>,
  state?: Pick<Ledger, 'owned' | 'ownedBySymbol'>,
): Promise<[Market, Account]> {
  const { plan } = job;
  if (!splitOpenPlan(plan)) return Promise.all([market, account]);
  const [quotes, owner] = await Promise.allSettled([market, account]);
  if (quotes.status === 'rejected') {
    if (owner.status === 'rejected' && !(owner.reason instanceof ReadFailure && owner.reason.transient)) throw owner.reason;
    const detail = owner.status === 'rejected' ? executionReason(owner.reason, '账户读取失败') :
      usesKoruOpenRecovery(plan) && makerBase(owner.value)?.assetIssue?.reason;
    throw conflict('批前行情读取失败' + (detail ? '，' + detail : ''));
  }
  if (owner.status === 'rejected' && owner.reason instanceof ReadFailure && owner.reason.transient) {
    const risk = partialReadRisk(owner.reason, job, quotes.value, state);
    if (risk) throw conflict(executionReason(owner.reason, '账户读取失败') + '，' + risk);
  }
  if (owner.status === 'rejected') throw owner.reason;
  return [quotes.value, owner.value];
}

function canRecoverSettledOpen(rt: Runtime, original: Job, fence: number | undefined, settled: boolean) {
  const { book } = rt;
  const s = book.state, job = s.job, at = rt.now();
  if (!job || job.id !== original.id || job.status !== 'running' || job.stopRequested ||
      !splitOpenPlan(job.plan) || rt.stopping() || (rt.killFence?.() ?? 0) !== (fence ?? 0) || book.blocked ||
      (s.inBatch && !settled) || job.pending || job.ioc || job.hedgeCheck || job.pendingHedge ||
      s.rebalance?.pending || s.leverage || s.pendingAt != null || s.iocEvidence || s.orderEvidence ||
      s.pendingId || s.pendingReads || s.pendingConflict || s.pendingIdentityConflict || s.pendingPositive ||
      s.pendingAliases?.length || Object.keys(s.pendingTrades).length || !new D(s.pendingFill).isZero() ||
      !isOpenStateMatched(s, job) || !new D(job.done).lt(job.plan.qty)) return false;
  try { requireJobWindow(job, at); } catch { return false; }
  return true;
}

// Call only before dispatch, after a proven unsent refusal, or after exact zero-fill settlement.
// The existing scheduler starts a new preflight. No order, quote, quota or authorization is reused.
export function waitForOpen(rt: Runtime, original: Job, fence: number | undefined, reason: string, settled = false, accountCheck?: { positionVersion?: string }) {
  if (!canRecoverSettledOpen(rt, original, fence, settled)) return false;
  const { book } = rt, at = rt.now(), job = book.state.job!;
  const used = job.openRetry?.done === job.done ? job.openRetry.attempts : 0;
  const delay = DELAYS[used];
  book.update(draft => {
    const current = draft.job!;
    draft.inBatch = false;
    current.updatedAt = at;
    finishOpenCheck(current, '仍未通过，' + reason);
    if (delay === undefined) {
      current.status = 'paused';
      current.nextAt = null;
      current.message = reason + '，自动复查已达上限，请核对后继续';
      logCheck(current, at, reason, '同一进度自动复查已达上限，已暂停');
      return;
    }
    const seconds = Math.max(current.plan.intervalSec, delay);
    current.openRetry = { done: current.done, attempts: used + 1, version: rt.link?.version, checkAt: at,
      accountCheck: used && current.openRetry?.accountCheck?.positionVersion ? current.openRetry.accountCheck :
        accountCheck ?? (used ? current.openRetry?.accountCheck : undefined) };
    logCheck(current, at, reason, seconds + ' 秒后进行第 ' + (used + 1) + ' 次批前复查，尚未完成');
    current.message = reason + '，' + seconds + ' 秒后自动复查（' + (used + 1) + '/' + DELAYS.length + '）';
    current.nextAt = at + seconds * 1000;
  });
  return true;
}

export function advanceOrWaitOpen(
  rt: Runtime,
  original: Job,
  fence: number | undefined,
  batchStartDone: string,
  reason: string,
  accountCheck?: { positionVersion?: string },
) {
  if (!canRecoverSettledOpen(rt, original, fence, true)) return false;
  const { book } = rt, at = rt.now(), job = book.state.job!;
  const delta = new D(job.done).minus(batchStartDone);
  if (delta.gt(0)) {
    book.update(draft => {
      const current = draft.job!;
      draft.inBatch = false;
      finishOpenCheck(current, '通过，本批已配对 ' + delta.toFixed() + ' 股');
      if (accountCheck) {
        current.openRetry = { done: current.done, attempts: 0, version: rt.link?.version, accountCheck };
      } else {
        delete current.openRetry;
      }
      current.status = 'running';
      current.updatedAt = at;
      current.message = '本批已配对 ' + delta.toFixed() + ' 股并核实（' + reason + '），余量按间隔进入下一批';
      current.nextAt = at + current.plan.intervalSec * 1000;
    });
    return true;
  }
  return waitForOpen(rt, original, fence, reason, true, accountCheck);
}
