import { randomUUID } from 'node:crypto';
import { commandDigest, recordCommand, replayedCommand } from './command-receipts.ts';
import { reject, VENUE_NAMES, type Action, type Confirm, type Venue } from '../contracts.ts';
import type { FourLegPreview, Job, JobGroup, PlannedLeg, Preview, NativeSinglePlan, RebalanceCounter } from './executor.ts';
import type { RebalanceMethod } from './pair-balance.ts';
import type { RebalanceHeldLeg } from './rebalance-policy.ts';
import type { PairJobRecords } from './job-history.ts';
import type { Store } from '../store.ts';

export const REBALANCE_ACTION: Record<RebalanceMethod, Action> = { reduce: 'close', add: 'open' };

type ConfirmKind = 'confirm' | 'confirm-four-leg';
interface PreviewRow { session: string; expires_at: number; consumed_job: string | null; json: string }

/** Every symbol a job or preview holds on its account: its legs, and a rebalance's other leg too. */
export function lockResources(value: { legs: readonly PlannedLeg[]; rebalance?: { counter: Pick<RebalanceCounter, 'symbol'> } | NativeSinglePlan }): string[] {
  const resources = value.legs.map(leg => `${leg.accountKey}:${leg.symbol}`);
  const first = value.legs[0], plan = value.rebalance;
  if (first && plan) {
    if ('single' in plan) {
      if (plan.peer) resources.push(`${plan.peer.accountKey}:${first.symbol}`);
    } else resources.push(`${first.accountKey}:${plan.counter.symbol}`);
  }
  return resources;
}

/** Confirmation methods run inside the caller's fenced write on this SQLite connection. */
export function createAcceptance<View>({
  db, now, generation, draining, accountMatches, requireRebalanceAuthority, checkPlanNotional, checkPairOwnership, jobFields, readJob, jobView, acceptedEvent,
}: {
  db: Store['db'];
  now: () => number;
  generation: () => number;
  draining: () => boolean;
  accountMatches: (leg: PlannedLeg) => boolean;
  requireRebalanceAuthority: (venue: Venue, accountKey: string, held?: readonly RebalanceHeldLeg[]) => void;
  checkPlanNotional: (plan: Preview, action: Action, jobId: string) => void;
  checkPairOwnership: (plan: Preview, session: string) => void;
  jobFields: PairJobRecords['jobFields'];
  readJob: (id: string) => Job;
  jobView: (id: string) => View;
  acceptedEvent: (jobId: string, detail: Record<string, unknown>, job: Job) => void;
}) {
  function pendingPreview(id: string, session: string): Preview | FourLegPreview {
    if (draining()) reject('shutting_down', '服务正在停止，不再受理新任务', 503);
    const row = db.prepare('SELECT session,expires_at,consumed_job,json FROM previews WHERE id=?').get(id) as PreviewRow | undefined;
    if (!row || row.session !== session || Number(row.expires_at) <= now() || row.consumed_job) return reject('preview_invalid', '预览已过期、已提交或不属于本会话，请重新预览', 409);
    return JSON.parse(row.json) as Preview | FourLegPreview;
  }

  function currentPreview(id: string, session: string): Preview {
    const plan = pendingPreview(id, session);
    if (plan.writerGeneration !== generation()) reject('preview_generation', '执行器已重启或换代，请重新预览', 409);
    if (Object.hasOwn(plan, 'fourLeg')) reject('preview_invalid', '四腿预览须用四腿确认', 409);
    return plan as Preview;
  }

  function previousConfirm(requestId: string, kind: ConfirmKind, digest: string, session: string): string | null {
    return replayedCommand(db, requestId, kind, digest, session)?.job_id ?? null;
  }

  function consumePreview(previewId: string, jobId: string, requestId: string, kind: ConfirmKind, digest: string, session: string, acceptedAt?: number): void {
    db.prepare('UPDATE previews SET consumed_job = ? WHERE id = ?').run(jobId, previewId);
    recordCommand(db, { requestId, kind, digest, session, target: jobId, acceptedAt: acceptedAt ?? now() });
  }

  function confirmInTransaction(body: Confirm, session: string, sampleAcceptanceTime?: () => number) {
    const kind = 'confirm', payload = commandDigest({ kind, previewId: body.previewId, confirmLive: body.confirmLive });
    const existing = previousConfirm(body.requestId, kind, payload, session);
    if (existing !== null) {
      try { return { accepted: true as const, duplicate: true, job: jobView(existing) }; }
      catch { return reject('trade_request_result_unavailable', '原请求已受理，任务详情暂不可读', 503); }
    }
    const plan = currentPreview(body.previewId, session);
    checkPairOwnership(plan, session);
    const job = insertJob(plan, plan.id, body.requestId, { sampleAcceptanceTime });
    consumePreview(plan.id, job.id, body.requestId, kind, payload, session, sampleAcceptanceTime ? job.createdAt : undefined);
    return { accepted: true as const, duplicate: false, job: jobView(job.id) };
  }

  /**
   * Inside confirm's write transaction: the plan's accounts as previewed and its symbols free, then the job, its locks and
   * its accepted event. Any refusal rolls the whole transaction back.
   */
  function insertJob(plan: Preview, previewId: string, requestId: string, {
    group, sampleAcceptanceTime,
  }: { group?: JobGroup & { jobId: string }; sampleAcceptanceTime?: () => number } = {}): Job {
    for (const leg of plan.legs) {
      if (!accountMatches(leg)) reject('binding_changed', `${VENUE_NAMES[leg.venue]} 账户绑定已变化，请重新预览`, 409);
      if (db.prepare('SELECT 1 FROM locks WHERE resource = ?').get(`${leg.accountKey}:${leg.symbol}`)) reject('symbol_locked', group ? `${VENUE_NAMES[leg.venue]} ${leg.symbol} 已有未结束任务，四腿整体不确认` : '所选合约已有未结束任务', 409);
    }
    // A rebalance also holds its other leg, which no leg of the plan names.
    for (const resource of lockResources(plan).slice(plan.legs.length)) if (db.prepare('SELECT 1 FROM locks WHERE resource = ?').get(resource)) reject('symbol_locked', '另一腿合约已有未结束任务', 409);
    if (plan.rebalance && !('single' in plan.rebalance)) {
      const target = plan.legs[0], counter = plan.rebalance.counter;
      requireRebalanceAuthority(target.venue, target.accountKey, [
        { symbol: target.symbol, long: target.side === 'long' ? target.baseline : '0', short: target.side === 'short' ? target.baseline : '0', contractSize: target.instrument.contractSize },
        {
          symbol: counter.symbol,
          long: counter.side === 'long' ? counter.quantity : '0',
          short: counter.side === 'short' ? counter.quantity : '0',
          ...('counterContractSize' in plan && plan.counterContractSize ? { contractSize: plan.counterContractSize } : {}),
        },
      ]);
    }
    const action = plan.rebalance ? REBALANCE_ACTION[plan.rebalance.method] : plan.intent.action;
    const id = group?.jobId ?? randomUUID();
    // Inside the write transaction, so two confirms cannot both fit under the running total.
    checkPlanNotional(plan, action, id);
    const fields = jobFields(plan);
    const insert = db.prepare('INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, 0, 1, ?, ?, ?)');
    // Validate any caller-provided acceptance time after the reads, just before writing the job.
    const acceptedAt = sampleAcceptanceTime?.();
    const base = { id, ...fields, status: 'accepted' as const, reason: null, createdAt: acceptedAt ?? now(), deadlineAt: (acceptedAt ?? now()) + plan.intent.timeoutMs, previewId, requestId, action, holdNewSends: false, acknowledgedAt: null, hedgeWaitSince: null };
    const job: Job = plan.rebalance
      ? { ...base, legs: plan.legs, rebalance: 'single' in plan.rebalance ? plan.rebalance : { method: plan.rebalance.method, counter: plan.rebalance.counter } }
      : { ...base, legs: plan.legs, ...(plan.batches && plan.intent.batches ? { batches: plan.batches, batchIntervalMs: plan.intent.batches.intervalMs, batchDoneAt: null } : {}), ...(group ? { group: { id: group.id, index: group.index, peer: group.peer }, peerHalt: null } : {}) };
    insert.run(job.id, job.status, job.createdAt, job.createdAt, JSON.stringify(job));
    for (const resource of lockResources(job)) db.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run(resource, job.id);
    acceptedEvent(job.id, { previewId, requestId, ...(group ? { group: group.id, peer: group.peer } : {}) }, job);
    return job;
  }

  /** Both jobs, locks and the receipt belong to the same fenced transaction. */
  function confirmFourInTransaction(body: Confirm, session: string, payload: string) {
    const kind = 'confirm-four-leg';
    const existing = previousConfirm(body.requestId, kind, payload, session);
    if (existing !== null) {
      try {
        const first = readJob(existing), group = first.group ?? reject('group_missing', '四腿任务缺少分组', 500);
        return { accepted: true as const, duplicate: true, group: group.id, jobs: [jobView(first.id), jobView(group.peer)] };
      } catch { return reject('trade_request_result_unavailable', '原请求已受理，四腿任务详情暂不可读', 503); }
    }
    const plan = pendingPreview(body.previewId, session) as FourLegPreview;
    if (plan.fourLeg !== true) reject('preview_invalid', '这不是四腿预览，请用普通确认', 409);
    if (plan.writerGeneration !== generation()) reject('preview_generation', '执行器已重启或换代，请重新预览', 409);
    const group = randomUUID(), ids = [randomUUID(), randomUUID()] as const;
    const jobs = plan.parts.map((part, index) => insertJob(part, plan.id, body.requestId, { group: { id: group, index: index as 0 | 1, peer: ids[1 - index] as string, jobId: ids[index] as string } }));
    consumePreview(plan.id, jobs[0]!.id, body.requestId, kind, payload, session);
    return { accepted: true as const, duplicate: false, group, jobs: jobs.map(job => jobView(job.id)) };
  }

  /** Receipt lookup for callers recovering the result of an earlier confirm. */
  function confirmedJob(requestId: string, previewId: string, session: string): string | null {
    const kind = 'confirm';
    return replayedCommand(db, requestId, kind, commandDigest({ kind, previewId, confirmLive: true }), session, { acceptedOnly: true })?.job_id ?? null;
  }

  return { currentPreview, confirmInTransaction, confirmFourInTransaction, confirmedJob };
}
