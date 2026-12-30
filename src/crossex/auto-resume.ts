import { randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { canCheckMakerConflict, checkMakerConflict } from './auto-conflict.ts';
import { needsRejectCheck } from './entry-rejects.ts';
import { classify, completeOpenOrderList, fokZeroKey, makerBase, pushedOrder, ReadFailure, readVeto, TerminalOpenOrdersError, tightenAccountAvailable } from './client.ts';
import { executeAcceptedBalance, transition, verifyReconcile, type Runtime } from './execution.ts';
import { isPairCleanlyMatched, MAX_GENERIC_REPRICES, MAX_ROUTER_FAILURES, reconcileGenericAccount, RepairDepthError, repairGenericResidual } from './generic-exec.ts';
import { D, matched, requireBalanceReady, requireJobWindow, requireOwned, requirePlan, residualInfo } from './guards.ts';
import { conflict, emptyEvidence, rememberCloseZero, venues, type Book, type Ledger } from './ledger.ts';
import { checkAssetFeed, closePositionId, limitIdleBalance, validIdentity, watchCloseEcho } from './maker-state.ts';
import { executionReason, logCheck } from './open-retry.ts';
import { canAutoResume, closeRestoreGrant, intentSymbol, isLegacyExecution, legacyKoruSymbol, ownedQtyFor, pairKey, resolveMakerLeg, resolvePair, resolveRoleSpecs, splitKoruOpen } from './pair.ts';
import { belowHedgeMinimum, priceBalance } from './pricing.ts';
import { isMakerMode, makerBatch, MAKER_MODES, usesKoruOpenRecovery, type Account, type BalancePreview, type BalanceStrategy, type Intent, type Job, type Order, type PairConfig, type ShortVenue } from './types.ts';

const DELAYS = [2, 5, 10, 20, 30, 60, 60, 120, 120, 300] as const;
// 单腿和未核清的原单每多等一刻都是敞口。首次立即处理，随后快速重试，再逐步退避。
const URGENT_DELAYS = [0, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 30, 30, 60] as const;
const CLOSE_RULE_RETRY_MAX_MS = 600;
// 原单未核清时前几次同样快查，随后退到长间隔，保持数小时的核对时长。
const PENDING_DELAYS = [0, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 60, 120, 120, 300] as const;
const MAX_ATTEMPTS = 40;
const TRIES_PER_STRATEGY = 3;
const MAX_REDUCES = 3;
const MAX_CLOSE_RESTORES = 3;
// 短时拒单或读取故障往往几秒内恢复。单腿持续不足这段时间时继续补齐，不改为减仓。
const HEDGE_MIN_MS = 3000;
// 补齐连续失败后已减到配平，没有敞口。隔开再开仓，避免短时故障几秒内用完减仓次数。
const REOPEN_WAIT_MS = 15_000;
const genericReopenWait = (reduces?: number) => REOPEN_WAIT_MS * Math.max(1, reduces ?? 0);
const NOTICE_AT = 6;
const URGENT_NOTICE_AT = 10;
const STABLE_MS = 600_000;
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
}

/**
 * 系统停下且仍持有自动续跑授权的任务。冲突仅允许全量入账且配平的分批开仓挂单复核。
 * 旧版会原样保留授权字段。有效期对不上，说明用户在旧版里重新继续过，其后的暂停不得被唤醒。
 */
export function autoResumeJob(s: Ledger): Job | undefined {
  const job = s.job, io = s.iocEvidence, adl = s.adl?.incident?.status;
  if (!job?.autoResume || job.plan.exit || job.conditionalExit || job.autoResume.until !== job.validUntil ||
      ((job.chaseCount ?? 0) > MAX_GENERIC_REPRICES && !job.pending && !job.ioc) ||
      !['paused', 'review'].includes(job.status) || job.stopRequested ||
      (s.pendingConflict && !canCheckMakerConflict(s)) || s.pendingIdentityConflict || io?.pendingConflict || io?.pendingIdentityConflict ||
      s.rebalance?.pending || adl === 'checking' || adl === 'pending') return;
  return job;
}

const hasResidual = (s: Ledger) => Boolean(s.job && !s.job.pending && !s.job.ioc && (isLegacyExecution(s.job.plan)
  ? residualInfo(s.owned, s.job.plan.short).kind === 'residual'
  : s.job.genericRepair?.first && !isPairCleanlyMatched(s, resolvePair(s.job.plan))));

const urgent = (s: Ledger) => hasResidual(s) || Boolean(s.job?.pending || s.job?.ioc);
function residualKey(s: Ledger) {
  if (!hasResidual(s)) return;
  const pair = resolvePair(s.job!.plan);
  return ownedQtyFor(s, pair.legA.symbol) + '/' + ownedQtyFor(s, pair.legB.symbol);
}
// 新出现或数量变化的单腿重新计次，不继承同一进度上一次的退避档位。减仓次数仍按任务进度累计。
const used = (s: Ledger) => {
  const auto = s.job!.autoResume!, key = residualKey(s);
  return auto.done !== s.job!.done || (key !== undefined && auto.residual !== key) ? 0 : auto.attempts;
};

const delayMs = (s: Ledger, attempts: number) => {
  const delays = hasResidual(s) ? URGENT_DELAYS
    : (s.job?.pending || s.job?.ioc || s.job?.autoResume?.generic) ? PENDING_DELAYS : DELAYS;
  // 换原号立即查，未知结果按该原号退避。任务累计次数仍按 attempts 熔断。
  const repair = s.job?.autoResume?.generic ? s.job.genericRepair : undefined;
  const checks = repair && s.job?.pending ? repair.pendingChecks ?? 0
    : repair && hasResidual(s) ? repair.residualChecks ?? 0 : attempts;
  return delays[Math.min(checks, delays.length - 1)]! * 1000;
};

export function autoResumeAt(s: Ledger) {
  const job = autoResumeJob(s);
  if (!job) return null;
  const auto = job.autoResume!;
  return auto.nextAt ?? job.updatedAt + delayMs(s, used(s));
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
    if (pending && (pending.text === row.text || pending.text === row.client_order_id)) return false;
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
  const original = (i: Intent) => row.text === i.text || row.client_order_id === i.text;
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

// Recovery runs in review/paused, outside the running batch's openReadCheck.
// Capture the exact account read and private stream before starting either GET.
function hedgeAudit({ runtime, checkLock }: Pick<Deps, 'runtime' | 'checkLock'>) {
  const { book, now, link } = runtime;
  const { job, bindingVersion, binding, owned, ownedBySymbol } = book.state;
  if (!job || !binding) throw conflict('自动补齐时任务或专户已变化');
  const { plan, id, lastOrders } = job;
  let revision = book.revision;
  const close = closeRestoreGrant(job, bindingVersion);
  // 在读账户前写下标志，结束时只承认自己的这一次落盘。读中断、鉴权失败、
  // 挂单列表异常等统一禁买六秒，不依赖私有连接或某个 GET 的错误类型。
  function trackCloseRead(start: boolean, account?: Account) {
    const s = book.state;
    if (!close || s.bindingVersion !== bindingVersion || s.binding?.uid !== binding!.uid || s.job?.id !== id ||
        closeRestoreGrant(s.job, bindingVersion)?.until !== close.until) return;
    const before = book.revision, at = now();
    book.update(draft => {
      const grant = draft.job!.autoResume!.restoreClose!;
      const add = (value: string) => {
        const limits = (grant.limits ?? []).filter(l => l.at > at || (at - l.at < 6000 && new D(l.value).lt(value)));
        grant.limits = [...limits, { value, at }];
      };
      if (start) {
        if (grant.reading) add('0');
        grant.reading = true;
      } else {
        delete grant.reading;
        add(account && account.uid === binding!.uid && !account.openBlocked && !makerBase(account)?.assetIssue
          ? account.available : '0');
      }
    });
    if (before === revision && book.revision === before + 1) revision = book.revision;
  }
  const readFeed = () => plan.action === 'close' ? link?.closeFeed : link?.assetFeed;
  const feed = readFeed(), version = feed?.version;
  function current(a: Account) {
    checkLock();
    if (!link || !feed || runtime.link !== link || readFeed() !== feed || !link.ws.alive ||
        link.job !== id || link.binding !== bindingVersion || link.ws.uid !== binding?.uid || a.uid !== binding?.uid ||
        book.state.bindingVersion !== bindingVersion || book.state.job?.id !== id) {
      throw conflict('自动补齐时任务、连接或专户身份已变化');
    }
    if (link.idleAssetIssue) throw conflict(link.idleAssetIssue.reason);
    if (link.version !== (link.verified?.version ?? 0) || feed.version !== version) throw conflict('自动补齐时专户推送已变化，请重新核实');
    const meta = makerBase(a);
    if (!meta?.auditMaker || !completeOpenOrderList(a.openOrders)) throw conflict('自动补齐时缺少完整的逐币审计或挂单列表');
    if (meta.assetIssue) throw conflict(meta.assetIssue.reason);
    return { meta, link, feed };
  }
  return {
    expected: { owned, ownedBySymbol, plan, ...(plan.action === 'close' && { closeAudit: 'restore' as const }) },
    trackCloseRead,
    // 读取期间的反证先交给同一授权。盘口失败、并发推送或持仓 GET 失败都不能丢失额度。
    remember(value: { available?: string; assetIssue?: { reason: string; retryable: boolean } }) {
      if (!link || runtime.link !== link || link.job !== id || link.binding !== bindingVersion ||
          book.state.job?.id !== id || book.state.bindingVersion !== bindingVersion) return;
      const at = now();
      // 保留仍在六秒内且未被更新的更低读数覆盖的样本，旧低额过期时不能丢掉次低额。
      const available = value.available;
      const samples = (link.repairLimits ?? []).filter(s => at - s.at < 6000 &&
        (available === undefined || new D(s.value).lt(available)));
      if (available !== undefined) samples.push({ value: available, at });
      link.repairLimits = samples;
      const lowest = samples[0];
      if (lowest) limitIdleBalance(link, lowest.value, lowest.at, at);
      if (value.assetIssue && !value.assetIssue.retryable) link.idleAssetIssue ??= { ...value.assetIssue, at };
    },
    verify(a: Account) {
      if (book.revision !== revision) throw conflict('自动补齐核仓期间账本已变化');
      const { meta, link } = current(a);
      for (const v of venues) {
        if (new D(a.positions[v]).isZero()) continue;
        const prior = link.verified?.positions[v];
        if (!validIdentity(a, v) || prior?.some((id, i) => id !== meta.positions[v]?.[i])) {
          throw conflict(v + ' 持仓编号或创建时间缺失或变化');
        }
        // 重启可能只剩部分成交后的撤余回执。取同场所正成交的最晚证据，旧批缓存不能替代它。
        const source = job!.autoResume?.restoreClose?.source;
        const filledAt = Math.max(link.recent?.fillTimes?.[v] ?? 0, (v === 'GATE' ? source?.gateAt : source?.shortAt) ?? 0, ...lastOrders
          .filter(o => o.venue === v && new D(o.filled).gt(0)).map(o => {
            if (source?.gateAt && source.text === o.text && source.id === o.id && source.filled === o.filled) return source.gateAt;
            const credit = link.recent?.increments?.get(o.text);
            return credit?.id === o.id && new D(credit.filled).eq(o.filled) ? credit.at : o.at;
          }));
        if (filledAt && meta.positionUpdates[v]! < filledAt) throw conflict(v + ' 持仓更新时间早于已确认成交');
      }
      if (!new D(a.leverage.GATE).eq(plan.gateLeverage)) throw conflict('挂单腿实际杠杆已变化');
      // 读取完成后统一按一个时点裁决。第一条限制在等盘口期间过期时，次低额仍独立有效。
      const at = now();
      const grant = close && closeRestoreGrant(book.state.job!, bindingVersion);
      if (close && (!grant || grant.reading)) throw conflict('平仓回补额度尚未核清');
      // 落盘时间来自本机。回拨时保留低额，不能套用外部推送的未来时间过滤。
      for (const limit of grant?.limits ?? []) {
        if (at - limit.at < 6000) a = tightenAccountAvailable(a, limit.value);
      }
      for (const limit of [link.idleAvailable, ...link.repairLimits ?? []]) {
        if (limit && at >= limit.at - 1000 && at - limit.at < 6000) a = tightenAccountAvailable(a, limit.value);
      }
      const issue = checkAssetFeed(link, a, version, book, feed);
      if (issue) throw conflict(issue);
      return a;
    },
    beforeSend(a: Account) {
      const { feed } = current(a);
      // checkAssetFeed consumes covered pushes and applies retained limits once.
      if (feed.pending.size || feed.zeros.size || feed.gap) throw conflict('自动补齐临发前资产推送尚未核实');
    },
  };
}

// 只能退回已结清的 Gate 卖出量。Binance 的实际买回量才是平仓进度。
// 授权和已发次数可跨重启，触发本轮回补的明确拒单只能来自当前调用栈。
function requireCloseRestore(s: Ledger, qty: string) {
  const job = s.job!, { plan, done } = job, grant = closeRestoreGrant(job, s.bindingVersion);
  const source = grant?.source;
  if (!grant || !s.binding || !s.activePair || pairKey(s.activePair) !== pairKey(resolvePair(plan)) ||
      s.dividendPosition || s.leverage || s.rebalance?.pending || job.hedgeCheck || job.pending || job.ioc ||
      s.pendingReads || s.iocEvidence?.pendingReads || job.pendingHedge?.manual ||
      !source?.id || !source.gateAt || !source.gate || !source.short || !source.filled ||
      makerBatch(source.text, 'POC')?.prefix !== 'koru' || new D(source.filled).lt(qty) ||
      !new D(source.before).minus(source.filled).eq(s.owned.GATE) ||
      !new D(source.before).plus(source.done).eq(grant.base) ||
      !new D(source.filled).minus(new D(done).minus(source.done)).eq(qty) ||
      !new D(grant.base).minus(done).eq(new D(s.owned.BINANCE).neg()) ||
      !new D(s.owned.GATE).plus(qty).eq(new D(s.owned.BINANCE).neg()) ||
      !new D(qty).gt(0) || new D(qty).gt(plan.slice) || new D(qty).gt(new D(plan.qty).minus(done))) {
    throw conflict('平仓回补授权、原单或持仓进度不符');
  }
  if (!Number.isSafeInteger(grant.sent) || grant.sent < 0 || (grant.done === done && grant.sent >= MAX_CLOSE_RESTORES)) {
    throw conflict('同一平仓进度已达回补上限，继续只减仓');
  }
  return grant;
}

export async function runAutoResume({ runtime, lock, checkLock, guardL205, notify }: Deps) {
  const { book, now, market, client } = runtime;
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
    const message = reason + '，已停止自动恢复，请人工核对后继续';
    book.update(s => {
      delete s.job!.autoResume;
      s.job!.message = message;
      s.job!.updatedAt = now();
      logCheck(s.job!, now(), reason, '已停止自动恢复，转人工核对');
    });
    try { notify?.('cx-auto-' + job.id + '-' + book.revision, '【CrossEx 分批任务】' + message); }
    catch { /* 通知故障不得影响账本 */ }
  }

  function countTry() {
    if (!authorized()) return;
    const a = book.state.job!.autoResume!, next = (a.tries ?? 0) + 1;
    if (plan.action === 'open' && next === TRIES_PER_STRATEGY && now() - (a.residualAt ?? 0) < HEDGE_MIN_MS) return;
    book.update(s => { s.job!.autoResume!.tries = next; });
  }

  // 用户选定「继续等价差」后，恢复只能回到等价差，不得改按滑点补齐或减仓。
  async function resumeSpreadWait() {
    const account = await client().account();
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

  // 只看本轮已结清的减仓单。下一轮若读账户失败或原单未决，不能沿用上次的短间隔。
  let closeRuleIssue: string | undefined;
  let restoring = false;
  let closeBackoff = 0;
  async function settleResidual(restore?: { qty: string; prior: Account }): Promise<void> {
    const restoreQty = restore?.qty;
    const auto = book.state.job!.autoResume!;
    const opening = plan.action === 'open';
    const api = client();
    // 同账户的其他读取可能在等待或取价期间触发限频。读取和临发共用同一连接的截止时间。
    function checkCloseBackoff() {
      if (opening) return;
      closeBackoff = api.readBackoff?.() ?? 0;
      if (closeBackoff > 0) throw conflict('接口限频');
    }
    checkCloseBackoff();
    // 每轮平仓先只减。只有刚核清的规则拒单才能在本轮再走一次等量买开。
    let strategy: BalanceStrategy = restore || (opening && Math.floor((auto.tries ?? 0) / TRIES_PER_STRATEGY) % 2 === 0) ? 'hedge' : 'reduce';
    const local = residualInfo(book.state.owned, plan.short);
    if (local.kind !== 'residual') throw conflict(local.kind === 'abnormal' ? local.reason : '两腿持仓已平衡，等待复查');
    if (opening && local.residualSide === 'short') return giveUp('开仓任务的空腿多于多腿，不属于正常分批单腿');
    if (restoreQty) {
      checkLock();
      requireCloseRestore(book.state, restoreQty);
      if (local.residualSide !== 'short' || local.residualQty !== restoreQty || local.shortVenue !== plan.short) {
        throw conflict('残腿方向或场所与任务不符');
      }
    }
    const exhausted = opening && strategy === 'reduce';
    let target = strategy === 'reduce' ? local.reduceOrder : local.hedgeOrder;
    const readTarget = async (target: typeof local.reduceOrder | typeof local.hedgeOrder) => {
      if (market.readQuote) return market.readQuote(target.venue, { fresh: true, capacity: !target.reduceOnly, funding: false });
      const snap = await market.read(local.shortVenue, true);
      return target.venue === 'GATE' ? snap.gate : snap.short;
    };
    const closeGrant = !opening && closeRestoreGrant(book.state.job!, binding);
    const auditOpen = !!restoreQty || (strategy === 'hedge' && usesKoruOpenRecovery(plan) && splitKoruOpen(plan));
    if (!restore && (auditOpen || closeGrant) && !runtime.link) {
      // A restarted process must subscribe before reading the recovery snapshot.
      try { await runtime.prepareMaker?.(); }
      catch (error) {
        if (opening) {
          if (alive()) countTry();
          throw error;
        }
        // 失败只禁止买开。保留正常只减出口，不能在拒单后补订阅追认本轮授权。
      }
      if (!alive()) return;
    }
    // 只减本身不执行开仓审计，但本轮即使未能取价或被拒，也不能丢掉读到的低额。
    const audit = auditOpen || closeGrant ? hedgeAudit({ runtime, checkLock }) : undefined;
    if (restore) {
      const meta = makerBase(restore.prior);
      if (meta?.assetIssue) throw conflict(meta.assetIssue.reason);
      if (restore.prior.openBlocked) throw conflict(restore.prior.openBlocked);
    }
    // 与账户并行预取减仓腿盘口。零头改为减仓时无需再等一轮行情。
    const reduceQuote = opening && strategy === 'hedge' ? readTarget(local.reduceOrder).catch(() => undefined) : undefined;
    const readAccount = async () => {
      let observed: Account | undefined;
      if (closeGrant) audit!.trackCloseRead(true);
      try {
        const a = await api.account(undefined, auditOpen ? audit!.expected : closeGrant ? {
          plan, owned: book.state.owned, ownedBySymbol: book.state.ownedBySymbol, closeAudit: 'reduce',
        } : undefined);
        if (audit && a.uid === book.state.binding?.uid) audit.remember({ available: a.available, assetIssue: makerBase(a)?.assetIssue });
        observed = a;
        return a;
      } catch (error) {
        const partial = error instanceof ReadFailure && readVeto(error);
        if (partial) audit?.remember(partial);
        if (error instanceof TerminalOpenOrdersError && error.riskSnapshot &&
            error.uid === book.state.binding?.uid && error.riskSnapshot.uid === error.uid) {
          const snapshot = error.riskSnapshot;
          audit?.remember({ available: snapshot.available, assetIssue: makerBase(snapshot)?.assetIssue });
        }
        throw error;
      } finally {
        if (closeGrant) audit!.trackCloseRead(false, observed);
      }
    };
    const [quoteRead, accountRead] = await Promise.allSettled([readTarget(target), readAccount()]);
    if (accountRead.status === 'rejected') throw accountRead.reason;
    if (quoteRead.status === 'rejected') throw quoteRead.reason;
    let quote = quoteRead.value, account = accountRead.value;
    if (!alive()) return;
    if (opening && strategy === 'hedge' && belowHedgeMinimum(quote, plan, local.residualQty, plan.slippageBps)) {
      const reducing = await reduceQuote;
      if (!alive()) return;
      if (!reducing) throw conflict('零头低于补齐腿最小委托量，减仓腿盘口读取失败');
      strategy = 'reduce';
      target = local.reduceOrder;
      quote = reducing;
    }
    requireOwned(book.state, account, now());
    let release: (() => void) | void = undefined;
    const before = { ...book.state.owned };
    const price = () => {
      if (restoreQty && (quote.venue !== 'GATE' || quote.symbol !== legacyKoruSymbol('GATE') || quote.halted ||
          !quote.bid || !quote.ask || !new D(quote.bid).gt(0) || !new D(quote.ask).gt(quote.bid) ||
          !quote.mark || !new D(quote.mark).gt(0))) throw conflict('平仓回补合约或盘口不符');
      return priceBalance(quote, {
        strategy, side: target.side, reduceOnly: target.reduceOnly, qty: local.residualQty,
        slippageBps: plan.slippageBps, feeBps: plan.feeBps,
      }, now(), account);
    };
    let view: BalancePreview, intent: Intent;
    try {
      if (closeGrant && target.reduceOnly && closeGrant.source) {
        const expected = target.venue === 'GATE' ? closeGrant.source.gate : closeGrant.source.short;
        if (expected && closePositionId(account, target.venue) !== expected) {
          throw conflict(target.venue + ' 持仓编号或创建时间缺失或变化');
        }
      }
      if (strategy === 'hedge' && audit) account = audit.verify(account);
      if (restore) {
        const source = requireCloseRestore(book.state, restore.qty).source!;
        for (const v of ['GATE', 'BINANCE'] as const) {
          if (new D(book.state.owned[v]).isZero()) continue;
          const id = v === 'GATE' ? source.gate : source.short;
          if (closePositionId(restore.prior, v) !== id || closePositionId(account, v) !== id) {
            throw conflict(v + ' 持仓编号或创建时间缺失或变化');
          }
        }
      }
      const info = requireBalanceReady(book.state, account, now(), strategy, plan.short);
      if (info.residualQty !== local.residualQty || info.excessVenue !== local.excessVenue || info.shortVenue !== plan.short) {
        throw conflict('残腿方向或场所与任务不符');
      }
      const planned = target.venue === 'GATE' ? plan.gateLeverage : plan.shortLeverage;
      if (strategy === 'hedge' && !new D(account.leverage[target.venue]).eq(planned)) throw conflict('补齐腿实际杠杆已变化');
      if (restoreQty && !new D(account.leverage[plan.short]).eq(plan.shortLeverage)) throw conflict('空腿实际杠杆已变化');
      const quoted = price();
      if (quoted.errors.length || !quoted.qty || !quoted.limitPrice || !quoted.worstPrice || !quoted.estimatedNotional) {
        throw conflict(quoted.errors[0] ?? '无法生成单腿处理报价');
      }
      if (strategy === 'hedge') {
        if (restoreQty && quoted.qty !== restoreQty) throw conflict('回补委托须等于本批残腿股数');
        const worst = D.max(quoted.limitPrice, quote.mark!, target.side === 'BUY' ? quote.ask! : quote.bid!);
        const amount = Number(worst.times(quoted.qty).toFixed(2, D.ROUND_UP));
        if (!Number.isFinite(amount) || amount <= 0) throw conflict('自动补齐额度无法核实');
        release = guardL205(plan.short, amount, true, undefined, quoted.requiredMargin ?? String(amount), 'hedge');
      }
      view = {
        previewId: randomUUID(), expiresAt: now(), revision: book.revision, strategy, venue: target.venue, side: target.side,
        qty: quoted.qty, reduceOnly: target.reduceOnly, tif: 'FOK', limitPrice: quoted.limitPrice, worstPrice: quoted.worstPrice,
        slippageBps: plan.slippageBps, estimatedNotional: quoted.estimatedNotional, requiredMargin: quoted.requiredMargin,
        residualSide: info.residualSide, residualVenue: info.excessVenue, shortVenue: info.shortVenue,
        residualQty: info.residualQty, account,
      };
      intent = {
        tif: 'FOK', venue: target.venue, side: target.side, qty: quoted.qty, price: quoted.limitPrice,
        reduceOnly: target.reduceOnly, text: (strategy === 'reduce' ? 'koru-br-' : 'koru-bh-') + randomUUID(),
      };
    } catch (error) {
      countTry();
      throw error;
    }
    let sent = false;
    try {
      book.update(s => {
        if (restoreQty) {
          const grant = requireCloseRestore(s, restoreQty);
          grant.sent = grant.done === s.job!.done ? grant.sent + 1 : 1;
          grant.done = s.job!.done;
          logCheck(s.job!, now(), closeRuleIssue + '，只减仓委托已拒绝', '尝试买开 Gate 回补 ' + restoreQty + ' 股');
        }
        s.inBatch = true;
        s.job!.pending = intent;
        s.pendingAt = now();
        Object.assign(s, emptyEvidence());
        s.job!.message = restoreQty ? '买开 Gate 回补 ' + restoreQty + ' 股，核对委托'
          : strategy === 'hedge' ? '自动补齐缺失腿，核对委托' : '自动减掉多出的一腿，核对委托';
        s.job!.updatedAt = now();
        // 先计次再发送。回执丢失后由原号核对补记成交时，也不能漏掉减仓次数。
        if (opening && strategy === 'reduce') s.job!.autoResume!.reduces = (s.job!.autoResume!.reduces ?? 0) + 1;
      });
      sent = true;
      const revision = book.revision;
      if (closeGrant && runtime.link?.closeFeed) watchCloseEcho(runtime.link, intent);
      const outcome = await executeAcceptedBalance(runtime, view, intent, before, () => {
        if (!alive() || book.revision !== revision || book.state.job?.pending?.text !== intent.text) {
          throw conflict('任务或委托状态已变化，不再处理单腿');
        }
        requireJobWindow(book.state.job, now());
        if (restoreQty && !closeRestoreGrant(book.state.job, binding)) throw conflict('平仓回补授权已撤销');
        checkCloseBackoff();
        requireOwned(book.state, account, now());
        if (strategy === 'hedge') audit?.beforeSend(account);
        const current = price();
        if (market.isBookCurrent?.(quote) === false || current.errors.length || current.qty !== intent.qty ||
            current.limitPrice !== intent.price) throw conflict('单腿处理条件已变化');
      }, message => {
        if (runtime.link?.closeEcho?.text === intent.text) delete runtime.link.closeEcho;
        book.update(s => {
          rememberCloseZero(s);
          s.job!.pending = null;
          s.pendingAt = null;
          Object.assign(s, emptyEvidence());
          s.job!.message = message;
          s.job!.updatedAt = now();
        });
      });
      const filled = !new D(before[target.venue]).eq(book.state.owned[target.venue]);
      if (outcome.status === 'pending') throw conflict(outcome.message);
      if (!filled) {
        if (opening && strategy === 'reduce' && authorized()) book.update(s => { s.job!.autoResume!.reduces!--; });
        countTry();
        if (!opening && intent.reduceOnly) {
          closeRuleIssue = outcome.ruleIssue;
          if (closeRuleIssue && alive() && closeRestoreGrant(book.state.job!, binding) &&
              local.residualSide === 'short' && intent.venue === 'BINANCE' && intent.qty === local.residualQty) {
            restoring = true;
            return settleResidual({ qty: local.residualQty, prior: account });
          }
        }
        throw conflict(outcome.message);
      }
      if (!authorized()) return;
      book.update(s => {
        const a = s.job!.autoResume!;
        if (restoreQty) logCheck(s.job!, now(), '只减被拒后买开 Gate 回补 ' + restoreQty + ' 股',
          '已核实成交，平仓进度保持 ' + s.job!.done + ' 股');
        a.tries = 0;
        delete a.residual;
        delete a.residualAt;
        a.nextAt = now() + (exhausted && matched(s.owned, plan.short) ? REOPEN_WAIT_MS * (a.reduces ?? 1) : 0);
      });
    } finally {
      if (release && (!sent || (!book.state.job?.pending && !book.state.job?.ioc))) {
        try { release(); } catch { /* best effort */ }
      }
    }
  }

  const checkingConflict = book.state.pendingConflict;
  book.update(s => {
    const j = s.job!, a = j.autoResume!, at = now(), key = residualKey(s);
    if (checkingConflict) {
      a.checkingConflict = true;
      j.message = '正在按原号核对满成挂单、同批对冲和两腿实仓';
    }
    if (a.done !== j.done) Object.assign(a, { done: j.done, attempts: 0, tries: 0, reduces: 0 });
    else if (key !== undefined && a.residual !== key) Object.assign(a, { attempts: 0, tries: 0 });
    else if (a.at !== undefined && at - a.at > STABLE_MS + plan.intervalSec * 1000) a.attempts = 0;
    // 原单未核清时保留标记，核清后仍是同一处单腿就继续累计，避免反复清零绕过次数上限。
    if (key !== undefined) {
      if (a.residual !== key) {
        a.residualAt = at;
        if (j.genericRepair) j.genericRepair.residualChecks = 0;
      }
      if (j.genericRepair) j.genericRepair.residualChecks = (j.genericRepair.residualChecks ?? 0) + 1;
      a.residual = key;
    } else if (!j.pending && !j.ioc) {
      delete a.residual;
      delete a.residualAt;
    }
    if (j.pending && a.generic && j.genericRepair) {
      j.genericRepair.pendingChecks = (j.genericRepair.pendingChecks ?? 0) + 1;
    }
    a.attempts++;
    a.at = at;
    delete a.nextAt;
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
      // 单腿处理自己会读取并核对实仓。没有未决原单时不重复读一轮账户。
      if (!hasResidual(book.state)) {
        const pending = book.state.job!.pending;
        if (pending?.tif === 'FOK' && /^koru-b[rh]-/.test(pending.text) && closeRestoreGrant(book.state.job!, binding)) {
          if (!runtime.link) {
            try { await runtime.prepareMaker?.(); } catch { /* 仍可按原号查询 */ }
          }
          if (!alive()) return;
          if (runtime.link?.closeFeed) watchCloseEcho(runtime.link, pending);
        }
        try { change = await verifyReconcile(runtime); }
        catch (error) {
          if (!alive() || !hasResidual(book.state)) throw error;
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
      if (!change) return await (book.state.job!.pendingHedge?.manual ? resumeSpreadWait() : settleResidual());
      book.update(change);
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
          book.update(s => {
            const a = s.job!.autoResume!;
            // A 腿入账已推进进度。同步计次基准，避免下一次复查抹掉本轮失败。
            if (a.done !== s.job!.done) Object.assign(a, { done: s.job!.done, attempts: 1, reduces: 0 });
            a.tries = 0;
            a.residual = residualKey(s);
            a.residualAt = now();
            s.job!.genericRepair!.residualChecks = 1;
          });
        }
        const repairState = book.state.job!.genericRepair;
        const inRollback = Boolean(repairState?.first && new D(repairState.reduced).gt(0));
        const auto = book.state.job!.autoResume!;
        const exhausted = (repairState?.routerRejects?.length ?? 0) >= MAX_ROUTER_FAILURES;
        if (exhausted && plan.action === 'open' && !inRollback) {
          // Exact refusals can arrive faster than countTry's minimum exposure
          // window. Wait out the same window without sending another hedge.
          const key = residualKey(book.state), at = now();
          const since = auto.residual === key && auto.residualAt !== undefined ? auto.residualAt : at;
          if (at - since < HEDGE_MIN_MS) {
            book.update(s => {
              const j = s.job!, grant = j.autoResume!;
              grant.residual = key;
              grant.residualAt = since;
              grant.nextAt = Math.min(grant.until, since + HEDGE_MIN_MS);
              j.message = '本批路由拒单已达上限，等待原只减回退窗口后复核持仓';
            });
            return;
          }
        }
        const reduce = plan.action === 'close' || inRollback || (auto.tries ?? 0) >= TRIES_PER_STRATEGY || exhausted;
        try {
          const result = await repairGenericResidual(runtime, allow, reduce, MAX_REDUCES);
          if (!result) return giveUp('当前组合存在单腿，合约归属、原批次或剩余修复额度无法确认');
          if (!alive()) return;
          book.update(s => {
            const a = s.job!.autoResume!;
            const isPartial = result === 'partial_hedged' || result === 'partial_reduced';
            const isReduced = result === 'reduced' || result === 'partial_reduced';
            a.nextAt = now() + (isPartial ? 250 : isReduced ? genericReopenWait(a.reduces) : 0);
            s.job!.message = result === 'partial_reduced'
              ? '已部分只减本批多出的一腿，继续减仓对齐'
              : result === 'partial_hedged'
                ? '已部分补齐本批差额，继续补齐剩余量'
                : result === 'reduced'
                  ? '已只减本批多出的一腿，等待自动复核'
                  : '已补齐本批差额，等待自动复核';
          });
          return;
        } catch (error) {
          const current = book.state.job;
          if (alive() && !current?.pending && (current?.genericRepair?.reductionRefusals ?? 0) >= MAX_REDUCES) {
            return giveUp('只减修复连续 ' + MAX_REDUCES + ' 次未获受理');
          }
          if (error instanceof ContractError && (error.code === 'repair_slices_exhausted' || error.code === 'repair_dust')) {
            return giveUp(error.message);
          }
          if (!reduce && alive() && !book.state.job!.pending) countTry();
          throw error;
        }
      }
    }
    const settled = book.state.job!;
    if (settled.status === 'completed' || settled.status === 'stopped') return;
    if (settled.status !== 'paused' || book.state.inBatch) throw conflict('委托或两腿仍待核对');
    // 原号迟到结算或记账后重启，可能没有经历同步修复的等待分支。
    // 仅在核实两腿配平后拦截重开，不能拖慢在途查单和剩余单腿只减。
    const grant = settled.autoResume!;
    if (plan.action === 'open' && grant.lastReductionAt !== undefined) {
      const deadline = grant.lastReductionAt + genericReopenWait(grant.reduces);
      if (now() < deadline) {
        book.update(s => {
          s.job!.autoResume!.nextAt = Math.min(grant.until, deadline);
          s.job!.message = '已只减本批多出的一腿，等待自动复核';
        });
        return;
      }
    }
    if (plan.action === 'open' && (settled.autoResume?.reduces ?? 0) >= MAX_REDUCES) {
      return giveUp('同一进度已连续 ' + MAX_REDUCES + ' 次补齐失败并减仓');
    }
    const restored = closeRestoreGrant(settled, binding);
    if (restored && restored.done === settled.done && restored.sent >= MAX_CLOSE_RESTORES) {
      return giveUp('已配平，同一平仓进度已达回补上限');
    }
    const account = verified ?? await client().account();
    if (!alive()) return;
    requireJobWindow(settled, now());
    requirePlan(book.state, account, plan, now(), settled.done, settled.startOwned ?? '0');
    if (plan.action === 'open') guardL205(plan.short, null, false, resolvePair(plan));
    book.update(s => {
      delete s.job!.openRetry;
      delete s.job!.autoResume!.lastReductionAt;
      transition(s, 'running', '已自动核清委托和两腿持仓，继续执行', now());
    });
  } catch (error) {
    if (!authorized()) return;
    // 走到新批次复核时两腿已配平。熔断只能人工解除，继续重试会在解除后自行开仓。
    if (error instanceof ContractError && (error.code === 'loss_breaker_open' || error.code === 'loss_breaker_unknown')) {
      return giveUp(error.message);
    }
    const residual = hasResidual(book.state);
    const detail = executionReason(error, '账户、盘口或委托暂时无法核实');
    const reason = closeBackoff > 0 && residual ? '接口限频'
      : closeRuleIssue ? closeRuleIssue + '，只减仓委托已拒绝' + (restoring ? '。Gate 回补未完成，' + detail : '') : detail;
    if (checkingConflict || !autoResumeJob(book.state)) {
      if (['paused', 'review'].includes(book.state.job!.status)) giveUp(reason);
      return;
    }
    // 核清首腿后进度可能已推进，提示和通知均使用当前进度的实际次数。
    const { attempts } = book.state.job!.autoResume!;
    const hurried = urgent(book.state), delay = delayMs(book.state, attempts);
    const retry = closeBackoff > 0 && residual ? closeBackoff
      : closeRuleIssue && residual ? Math.min(delay, CLOSE_RULE_RETRY_MAX_MS) : delay;
    const wait = Math.max(limitedMs(), retry);
    book.update(s => {
      const j = s.job!;
      j.autoResume!.nextAt = now() + wait;
      j.updatedAt = now();
      j.message = reason + '。' + wait / 1000 + ' 秒后自动恢复（' + attempts + '/' + MAX_ATTEMPTS + '）';
      logCheck(j, now(), '自动恢复时，' + reason, '继续自动复查',
        error instanceof RepairDepthError ? error.depth : undefined);
    });
    if (attempts >= (hurried ? URGENT_NOTICE_AT : NOTICE_AT)) {
      try {
        notify?.('cx-auto-wait-' + job.id + '-' + book.state.job!.done,
          '【CrossEx 分批任务】' + reason + '。已自动恢复 ' + attempts + ' 次仍未通过，系统会继续重试，需要人工处理时请先点暂停');
      } catch { /* 通知故障不得影响账本 */ }
    }
  }
}
