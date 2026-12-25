// Shapes of the service's own read endpoints as the page reads them (only the fields shown). The server owns the full contracts.
import type { ModuleState } from '../settings/module-switch-form.ts';

export interface Account { venue: string; accountMode: string; accountId: string; credentialVersion: number | string }

// ---- the read-only detail endpoints -------------------------------------------------
/** A row the server could not parse keeps its place in the paging. */
export interface Unreadable { id: string; unreadable: true; preparedAt?: number; createdAt?: number }
export interface HistoryPage<T> { items: (T | Unreadable)[]; next: string | null; pendingWrites?: number }

export interface LoopStatus { name: string; lastOkAt: number | null; failures: number; lastError: string | null; lastErrorAt: number | null }
export interface OutboxRow { id: number; createdAt: number; text: string; attempts: number; nextAt: number; sentAt: number | null; lastError: string | null }
export interface ServiceStatus {
  inFlightJobs?: number | null;
  health: {
    startedAt: number; now: number; generation: number; retired: boolean; schemaVersion: number; walBytes: number; walLimitBytes: number;
    writes: { transactions: number; busy: number; waitBucketsMs: number[]; waitBuckets: number[]; maxWaitMs: number; maxHoldMs: number };
    loops: LoopStatus[];
  };
  /** The main process's shared Aster client (config.json `budget.limitPerMinute`); kept for compatibility after aster-wick retirement. */
  budget?: { usedLastMinute: number; limitPerMinute: number; ipUsedThisMinute: number | null; ipCeiling: number; coolingUntil: number | null; reason: string | null };
  feishu?: { configured: boolean; pending: number; retrying: number; lastSentAt: number | null; lastError: string | null; nextRetryAt: number | null; retentionMs: number; recent: OutboxRow[] };
  summary?: SummaryStatus;
  /** The heartbeat pushed to the second server's main-watch; only with config.json `watch`. */
  watch?: { url: string; lastOkAt: number | null; lastReady: boolean | null; failures: number; lastError: string | null; lastErrorAt: number | null };
  /** The modules the settings page can switch on and off; only where the service has the import helper. */
  modules?: ModuleState[];
}

/** One line of the service log (GET /api/logs). */
export type LogSource = 'executor' | 'market' | 'dex' | 'control' | 'mev-worker';
export interface LogSourceStatus {
  source: LogSource;
  state: 'local' | 'ok' | 'unsupported' | 'unavailable' | 'unconfigured';
  lastSyncAt: number | null;
  lastError: string | null;
  ingested: number;
}
export interface LogLine {
  id: string;
  at: number;
  level: 'alert' | 'problem' | 'info';
  source?: LogSource;
  traceId?: string | null;
  text: string;
}
export interface LogHistoryPage extends HistoryPage<LogLine> {
  sources?: LogSourceStatus[];
}

/** The scheduled summary card's schedule (GET /api/status, and the answer to its two writes). */
export interface SummaryStatus {
  enabled: boolean;
  /** In effect: the page's value once set, else config.json's. */
  intervalMinutes: number;
  configIntervalMinutes: number;
  minIntervalMinutes?: number;
  fromPage: boolean;
  robot: 'scheduled' | 'event' | null;
  nextDueAt: number | null;
  lastSentAt: number | null;
  lastSentRobot: 'scheduled' | 'event' | null;
  lastError: string | null;
  lastErrorAt: number | null;
  rateLimitedUntil?: number | null;
}
