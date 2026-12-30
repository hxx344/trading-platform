import { randomUUID } from 'node:crypto';
import type Decimal from '../vendor/decimal.mjs';
import { nextRepairTry, reopenWait } from './batch-budget.ts';
import { D, matched, residualInfo } from './guards.ts';
import type { Ledger } from './ledger.ts';
import { logCheck } from './open-retry.ts';
import { isFokMode, koruBalanceKind, koruFokBatch, makerBatch } from './order-identity.ts';
import { legacyKoruSymbol } from './pair.ts';
import type { Intent, Job, LegacyVenue, Order, PendingHedge } from './types.ts';

// 同步拒单和原号终态共用一次结算。结果不明时保留原号标记，不抢先计次。
export function settleKoruRepair(job: Job, intent: Intent, positive: boolean, now: number) {
  const auto = job.autoResume;
  if (!auto || auto.generic || job.plan.action !== 'open' || intent.side !== 'SELL') return;
  if (intent.reduceOnly) {
    // 零头仍消耗本轮复查次数，不能把它算成补齐失败而切换至回退冷却。
    if (intent.venue !== 'GATE' || settleKoruReduction(job, intent, positive, now) !== 'exhausted') return;
  } else {
    if (intent.venue !== job.plan.short) return;
    if (auto.koruHedge !== intent.text) {
      holdUnprovenRepair(job, hedgeIssue(intent), now);
      return;
    }
    delete auto.koruHedge;
  }
  if (!positive) {
    const next = nextRepairTry(auto, 'open', () => now);
    if (next !== undefined) auto.tries = next;
    // 同步拒绝没有入账终态，不能覆盖上一次按原号核零的计次依据。
    if (!intent.reduceOnly && auto.koruBasis && auto.residual && job.lastOrders[0]?.text === intent.text) {
      auto.koruBasis.bookedHedgeZero = { text: intent.text, tries: auto.tries ?? 0, residual: auto.residual };
    }
  }
}

// 人工平衡与自动修复共用前缀。原号照常结算，不能靠前缀补授权或猜测剩余次数。
const hedgeIssue = (i: Intent) => '补齐原号 ' + i.text + ' 缺少匹配的本批自动补齐计次依据';
const reductionIssue = (i: Intent) => '只减原号 ' + i.text + ' 缺少匹配的本批预扣或冷却依据';

function holdUnprovenRepair(job: Job, reason: string, now: number) {
  delete job.autoResume;
  if (job.status === 'running') job.status = 'review';
  job.nextAt = null;
  job.message = reason + '，已停止自动恢复，请人工核对';
  logCheck(job, now, reason, '停止自动恢复，转人工核对');
  return job.message;
}

// 只结算与本批、本号一起落盘的一次预扣。明确未发或原号核零才退还。
function settleKoruReduction(job: Job, intent: Intent, positive: boolean, now: number) {
  const auto = job.autoResume!;
  const { koruReduction: charge, koruBasis: basis } = auto;
  if (!charge || !basis?.text || charge.text !== intent.text || charge.batch !== basis.text ||
      basis.job !== job.id || basis.action !== job.plan.action || basis.until !== job.validUntil ||
      auto.done !== job.done || !Number.isSafeInteger(auto.reduces) || (auto.reduces ?? 0) < 1 ||
      (charge.reason !== 'exhausted' && charge.reason !== 'dust')) {
    holdUnprovenRepair(job, reductionIssue(intent), now);
    return;
  }
  delete auto.koruReduction;
  if (!positive) {
    auto.reduces = Math.max(0, (auto.reduces ?? 0) - 1);
  } else {
    basis.bookedReduction = { ...charge, at: now, reduces: auto.reduces! };
    if (charge.reason === 'exhausted') auto.lastReductionAt = now;
  }
  return charge.reason;
}

// 仅在核仓、冷却及开仓检查通过，重新转入 running 的事务中调用。只减次数仍按进度累计。
export function releaseKoruReduction(s: Ledger) {
  const job = s.job!, auto = job.autoResume!, basis = auto.koruBasis;
  const booked = basis?.bookedReduction, last = job.lastOrders[0];
  if (!booked || booked.text !== last?.text || booked.batch !== basis.text || auto.generic ||
      job.plan.action !== 'open' || job.pending || job.ioc || job.pendingHedge || s.inBatch || auto.residual) return;
  auto.koruReleasedReduction = {
    ...booked, id: last.id, job: job.id, binding: s.bindingVersion, until: job.validUntil, done: job.done,
  };
}

// 新批首腿同步拒绝可能没有入账终态，最近一笔仍为上批只减。新批号本身不能证明上批已结清。
function priorReductionCleared(s: Ledger, last: Order, now: number) {
  const job = s.job!, auto = job.autoResume!, basis = auto.koruBasis;
  if (s.inBatch || job.pendingHedge || !matched(s.owned, job.plan.short) || auto.koruReduction ||
      auto.lastReductionAt !== undefined || auto.residual || auto.tries || auto.done !== job.done ||
      (basis && (basis.filled || basis.reduced || basis.bookedReduction ||
        basis.before !== s.owned.GATE || basis.done !== job.done))) return false;
  if (!auto.reduces && auto.koruPriorReduction === last.text) return true;
  const prior = auto.koruReleasedReduction;
  if (!basis || !prior || !prior.batch || prior.batch === basis.text || prior.text !== last.text || prior.id !== last.id ||
      prior.job !== job.id || prior.binding !== s.bindingVersion || prior.until !== job.validUntil || prior.done !== job.done ||
      !Number.isSafeInteger(prior.reduces) || prior.reduces < 1 || prior.reduces !== auto.reduces ||
      !Number.isSafeInteger(prior.at) || prior.at <= 0) return false;
  return prior.reason === 'dust' || (prior.reason === 'exhausted' && now >= prior.at + reopenWait(prior.reduces));
}

// 原号可能已在旧版入账，重启时不再经过结算。配平续开与残腿修复都要能核对这一笔。
export function koruRepairBudgetIssue(s: Ledger, now: number) {
  const job = s.job, auto = job?.autoResume, last = job?.lastOrders[0];
  if (!job || !auto || auto.generic || job.plan.action !== 'open' || job.pending || job.ioc ||
      !last || last.side !== 'SELL') return;
  const basis = auto.koruBasis, kind = koruBalanceKind(last.text);
  const sameBatch = basis?.text && basis.job === job.id && basis.action === job.plan.action &&
    basis.binding === s.bindingVersion && basis.until === job.validUntil && auto.until === job.validUntil && auto.done === job.done;
  if (kind === 'hedge' && last.venue === job.plan.short && !last.reduceOnly && new D(last.filled).isZero()) {
    const zero = basis?.bookedHedgeZero;
    if (!sameBatch || !zero || zero.text !== last.text || !zero.residual || zero.residual !== auto.residual ||
        !Number.isSafeInteger(zero.tries) || zero.tries < 1 || !Number.isSafeInteger(auto.tries) ||
        (auto.tries ?? 0) < zero.tries) return hedgeIssue(last);
  }
  if (kind !== 'reduce' || last.venue !== 'GATE' || !last.reduceOnly || !new D(last.filled).gt(0)) return;
  if (!last.terminal || !last.id) return reductionIssue(last);
  if ((!basis || sameBatch) && priorReductionCleared(s, last, now)) return;
  const booked = basis?.bookedReduction;
  if (!sameBatch || !basis.reduced || new D(basis.reduced).lt(last.filled) ||
      auto.koruReduction || !booked || booked.text !== last.text ||
      booked.batch !== basis.text || !Number.isSafeInteger(booked.reduces) || booked.reduces < 1 ||
      booked.reduces !== auto.reduces || !Number.isSafeInteger(booked.at) || booked.at <= 0) return reductionIssue(last);
  if (booked.reason === 'dust') return;
  if (booked.reason !== 'exhausted') return reductionIssue(last);
  // 等满冷却转为 running 时会清理 lastReductionAt，下一批尚未发单就重启时仍按结算时间核验。
  if (auto.lastReductionAt === undefined && now >= booked.at + reopenWait(booked.reduces)) return;
  if (auto.lastReductionAt !== booked.at) return reductionIssue(last);
}

// 仅供原号结清且实仓核对通过的事务调用。只清本批补齐窗口，保留同一净进度的回退次数。
export function clearMatchedKoruRepair(s: Ledger, now?: number) {
  const job = s.job, auto = job?.autoResume;
  if (!job || !auto || auto.generic || job.pending || job.ioc || s.inBatch || s.closeReview || s.pendingConflict ||
      s.pendingIdentityConflict || s.rebalance?.pending || !matched(s.owned, job.plan.short)) return;
  const issue = koruRepairBudgetIssue(s, now ?? job.updatedAt);
  if (issue) return holdUnprovenRepair(job, issue, now ?? job.updatedAt);
  auto.tries = 0;
  delete auto.residual;
  delete auto.residualAt;
  if (auto.lastReductionAt !== undefined) {
    auto.nextAt = Math.min(auto.until, auto.lastReductionAt + reopenWait(auto.reduces));
  }
}

// 仅供已核实的 KORU 订单在账本草稿内使用。FOK 传本单成交量，
// Maker 传累计量减已记成交的增量，IOC 只在终态传一次实成量。
export function applyKoruFill(
  s: Pick<Ledger, 'owned' | 'ownedBySymbol'>, venue: LegacyVenue, side: Order['side'], delta: Decimal,
) {
  s.owned[venue] = new D(s.owned[venue]).plus(side === 'BUY' ? delta : delta.neg()).toFixed();
  if (s.ownedBySymbol) s.ownedBySymbol[legacyKoruSymbol(venue)] = s.owned[venue];
}

function pendingHedge(batchId: string | undefined, gateFilled: string, gateAvgPrice: string, startedAt: number): PendingHedge {
  return {
    batchId: batchId ?? randomUUID(), gateFilled, gateAvgPrice, hedgedQty: '0',
    startedAt, attempts: 0, consecutiveRejects: 0,
  };
}

export function inferPendingHedge(state: Ledger, now: number): PendingHedge | null {
  const job = state.job;
  if (!job || job.pending || job.ioc || job.stopRequested) return null;
  const info = residualInfo(state.owned, job.plan.short);
  if (info.kind !== 'residual') return null;
  const expectedSide = job.plan.action === 'open' ? 'long' : 'short';
  if (info.residualSide !== expectedSide || info.shortVenue !== job.plan.short) return null;
  if (job.pendingHedge && new D(job.pendingHedge.gateAvgPrice).gt(0)) {
    const existing = job.pendingHedge;
    const unhedged = new D(existing.gateFilled).minus(existing.hedgedQty);
    if (unhedged.eq(info.residualQty)) return existing;
    return {
      ...existing,
      gateFilled: info.residualQty,
      hedgedQty: '0',
      consecutiveRejects: 0,
    };
  }
  const wantSide = job.plan.action === 'open' ? 'BUY' : 'SELL';
  const wantReduce = job.plan.action === 'close';
  const gateOrder = job.lastOrders.find(o =>
    o.venue === 'GATE' && o.side === wantSide && o.reduceOnly === wantReduce
    && new D(o.filled).gt(0) && o.average !== null && new D(o.average).gt(0),
  );
  if (!gateOrder?.average) return null;
  const batch = makerBatch(gateOrder.text, gateOrder.tif)?.id ?? koruFokBatch(gateOrder.text);
  return pendingHedge(batch, info.residualQty, gateOrder.average, now);
}

// 必须先将本笔实成写入草稿，再依据更新后的两腿数量判断是否配平。
// 平衡单可能补齐对侧，也可能回退首腿，不能一律推进任务股数。
export function advanceKoruFok(
  job: Job, owned: Ledger['owned'], order: Order, filled: Decimal, now: number,
) {
  const balance = koruBalanceKind(order.text);
  if (balance) settleKoruRepair(job, order, filled.gt(0), now);
  const source = job.autoResume?.koruBasis ?? job.koruPlanBasis;
  if (source && filled.gt(0)) {
    if (order.text === source.text && order.venue === 'GATE') {
      source.id = order.id;
      source.filled = order.filled;
      source.gateAt = order.at;
    } else if (order.venue === job.plan.short) {
      source.shortAt = Math.max(source.shortAt ?? 0, order.at);
    } else if (balance === 'reduce' && order.venue === 'GATE') {
      source.reduced = new D(source.reduced ?? '0').plus(filled).toFixed();
    }
  }
  if (balance) {
    if (filled.gt(0)) {
      const advancesOpen = job.plan.action === 'open' && balance === 'hedge' && order.venue === job.plan.short;
      const advancesClose = job.plan.action === 'close' && balance === 'reduce' && order.venue === job.plan.short;
      if (advancesOpen || advancesClose) {
        const nextDone = filled.plus(job.done);
        if (nextDone.lte(job.plan.qty)) job.done = nextDone.toFixed();
        if (job.pendingHedge) {
          const nextHedged = new D(job.pendingHedge.hedgedQty).plus(filled);
          job.pendingHedge.hedgedQty = nextHedged.toFixed();
          if (nextHedged.gte(job.pendingHedge.gateFilled) && matched(owned, job.plan.short)) {
            if (isFokMode(job.plan.mode)) job.batches++;
          }
        }
      } else if (job.pendingHedge) {
        const nextGate = D.max(0, new D(job.pendingHedge.gateFilled).minus(filled));
        job.pendingHedge.gateFilled = nextGate.toFixed();
      }
      if (matched(owned, job.plan.short)) job.pendingHedge = null;
    }
    return;
  }
  if (order.venue === 'GATE') {
    if (filled.gt(0) && filled.eq(order.qty) && order.average !== null && new D(order.average).gt(0)) {
      job.pendingHedge = pendingHedge(koruFokBatch(order.text), order.filled, order.average, now);
    }
    return;
  }
  if (filled.gt(0)) {
    job.done = filled.plus(job.done).toFixed();
    if (job.pendingHedge) {
      const nextHedged = new D(job.pendingHedge.hedgedQty).plus(filled);
      job.pendingHedge.hedgedQty = nextHedged.toFixed();
      job.pendingHedge.attempts++;
      job.pendingHedge.consecutiveRejects = 0;
      if (nextHedged.gte(job.pendingHedge.gateFilled) && matched(owned, job.plan.short)) {
        job.pendingHedge = null;
        if (isFokMode(job.plan.mode)) job.batches++;
      } else {
        job.pendingHedge.lastKind = 'partial';
        job.pendingHedge.lastReason = '已补对冲 ' + nextHedged.toFixed() + ' / ' + job.pendingHedge.gateFilled + ' 股，继续等待剩余对冲';
      }
    } else {
      job.batches++;
    }
  }
}
