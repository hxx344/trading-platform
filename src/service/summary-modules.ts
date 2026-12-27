// The oil and options sections of the scheduled summary card. They take only what the modules' pages already read
// (the oil account snapshots and the executor's job table, the options engine's state view): no venue request, and
// nothing here starts, recovers or settles anything.
import { DatabaseSync } from 'node:sqlite';
import type { SummaryModule } from './summary.ts';
import { VENUE_NAMES, type Venue } from '../contracts.ts';
import { POSITIONS_READ_MS } from '../dual-leg/read-timing.ts';
import { readIncrementalJobCounts } from '../legs/job-history.ts';
import { ACTIVE_STATUSES, type TaskStatus } from '../options/engine.ts';
import { OPTIONS_RECONCILE_MS, OPTIONS_START_REASONS, type OptionsStartReason } from './options.ts';

/** Three missed rounds of the module's account read. */
export const OIL_STALE_MS = 3 * POSITIONS_READ_MS;
export const OPTIONS_STALE_MS = 3 * OPTIONS_RECONCILE_MS;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);

/** One section; a read that throws becomes a section that says it failed instead of leaving the card unsent. */
export function readSection(name: string, read: () => SummaryModule): SummaryModule {
  try { return read(); } catch (error) { return { name, failed: describe(error) }; }
}

interface OilAccountRead { venue: Venue; receivedAt: number | null; error: string | null }
interface JobsDb { prepare(sql: string): { get(): unknown } }

/** Unfinished jobs and attention jobs nobody has acknowledged; the two jobs of a four-leg group count once. */
export function oilJobCounts(db: JobsDb): { unfinished: number; review: number } {
  if (db instanceof DatabaseSync) return readIncrementalJobCounts(db);
  const count = (where: string) => (db.prepare(`SELECT COUNT(DISTINCT COALESCE(json_extract(json, '$.group.id'), id)) AS count FROM jobs WHERE ${where}`).get() as { count: number }).count;
  return { unfinished: count('final = 0'), review: count("status = 'attention' AND json_extract(json, '$.acknowledgedAt') IS NULL") };
}

/**
 * Oil, hynix, goldoil and the native spreads share the executor, so the job counts are theirs together. The read time is
 * the oldest account's last good snapshot: one account behind makes the section old.
 */
export function oilSection({ accounts, jobs }: { accounts: readonly OilAccountRead[]; jobs: { unfinished: number; review: number } }): SummaryModule {
  const times = accounts.map(account => account.receivedAt);
  const readAt = times.length && times.every(at => at !== null) ? Math.min(...(times as number[])) : null;
  const failed = accounts.filter(account => account.error).map(account => `${VENUE_NAMES[account.venue] ?? account.venue} ${account.error}`);
  return {
    name: '原油', status: '运行中', running: true, readAt, staleAfterMs: OIL_STALE_MS, readError: failed.length ? failed.join('；') : null,
    unfinished: jobs.unfinished, review: jobs.review, note: '含海力士、金油与原生跨所任务，四腿按组计；待人工核对的任务已结束，不在未结束之内',
  };
}

interface OptionsStateRead {
  tasks: readonly { status: TaskStatus }[];
  reconciliation: { error: string | null; lastSuccessAt: number | null; pendingOrders: number };
}

/** The read time is the last reconciliation round that read the orders and positions without an error. */
export function optionsSection(options: { running(): { engine: { stateView(): OptionsStateRead } } | undefined; problem(): { reason: OptionsStartReason } | null }): SummaryModule {
  const running = options.running();
  if (!running) {
    const problem = options.problem();
    return { name: '期权', status: problem ? `未启动：${OPTIONS_START_REASONS[problem.reason]}` : '正在启动', running: false, readAt: null, staleAfterMs: OPTIONS_STALE_MS, readError: null, unfinished: null, review: null };
  }
  const state = running.engine.stateView();
  const pending = state.reconciliation.pendingOrders;
  return {
    name: '期权', status: '运行中', running: true, readAt: state.reconciliation.lastSuccessAt, staleAfterMs: OPTIONS_STALE_MS, readError: state.reconciliation.error,
    unfinished: state.tasks.filter(task => ACTIVE_STATUSES.includes(task.status)).length, review: state.tasks.filter(task => task.status === 'recovery_needed').length,
    ...(pending ? { note: `未确认委托 ${pending} 笔` } : {}),
  };
}
