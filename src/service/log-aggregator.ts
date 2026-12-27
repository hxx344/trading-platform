// Cross-process log aggregator & query service (executor + market + dex + control + mev-worker).
// Pulls bounded recent log rings from sibling services over private IPC (with strict timeouts and smooth 404
// downgrade for older sibling builds), persists them into logs.sqlite with source + trace_id, and answers
// filtered search, trace correlation, and formula-safe CSV/JSON exports without breaking read-token isolation.
import { anySignal } from '../any-signal.mjs';
import {
  LOG_EXPORT_MAX_ROWS,
  LOG_SOURCES,
  formatLogsCsv,
  type LogLevel,
  type LogSource,
  type ProcessLogEntry,
} from '../core/log-ring.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import {
  LOG_PAGE_MAX,
  type LogFilter,
  type LogPageResult,
  type LogQueryInput,
  type LogRow,
  type ServiceLog,
} from './service-log.ts';

export const REMOTE_LOG_TIMEOUT_MS = 2_000;
export const REMOTE_LOG_SYNC_COOLDOWN_MS = 3_000;
export const REMOTE_LOG_UNSUPPORTED_RETRY_MS = 5 * 60_000;
// Both IPC readers and the default process rings support 500. Reading only the newest
// 200 would permanently advance past still-retained entries after a burst.
const REMOTE_LOG_FETCH_LIMIT = 500;
const MAX_RECENT_FINGERPRINTS = 1_500;

export interface RemoteLogFetchResult {
  supported: boolean;
  instance?: string;
  items: readonly ProcessLogEntry[];
  error?: string;
}

export type RemoteLogReader = (options: {
  since: number;
  limit: number;
  signal: AbortSignal;
}) => Promise<RemoteLogFetchResult>;

export interface LogSourceStatus {
  source: LogSource;
  state: 'local' | 'ok' | 'unsupported' | 'unavailable' | 'unconfigured';
  lastSyncAt: number | null;
  lastError: string | null;
  ingested: number;
}

export interface AggregatedLogPage extends LogPageResult {
  sources: LogSourceStatus[];
}

export interface AggregatedLogQuery extends LogQueryInput {
  access: 'session' | 'read-token';
  format?: 'json' | 'csv' | null;
  signal?: AbortSignal;
}

export interface LogAggregatorOptions {
  serviceLog: ServiceLog;
  remotes?: Partial<Record<Exclude<LogSource, 'executor'>, RemoteLogReader>>;
  now?: () => number;
  timeoutMs?: number;
  syncCooldownMs?: number;
}

interface RemoteCursor {
  instance: string | null;
  lastSeq: number;
  supported: boolean;
  unsupportedAt: number | null;
  lastSyncAt: number | null;
  lastError: string | null;
  ingested: number;
}

function cleanError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactDiagnostic(raw).slice(0, 180);
}

/** Projects a log page back to the legacy 4-field contract for read-only API tokens. */
export function projectReadTokenLogs(page: LogPageResult): {
  items: { id: string; at: number; level: LogLevel; text: string }[];
  next: string | null;
  pendingWrites?: number;
} {
  return {
    items: page.items.map(({ id, at, level, text }) => ({ id, at, level, text })),
    next: page.next,
    ...(page.pendingWrites !== undefined ? { pendingWrites: page.pendingWrites } : {}),
  };
}

export function createLogAggregator({
  serviceLog,
  remotes = {},
  now = Date.now,
  timeoutMs = REMOTE_LOG_TIMEOUT_MS,
  syncCooldownMs = REMOTE_LOG_SYNC_COOLDOWN_MS,
}: LogAggregatorOptions) {
  const cursors = new Map<Exclude<LogSource, 'executor'>, RemoteCursor>();
  for (const source of LOG_SOURCES) {
    if (source === 'executor') continue;
    cursors.set(source, {
      instance: null,
      lastSeq: 0,
      supported: true,
      unsupportedAt: null,
      lastSyncAt: null,
      lastError: null,
      ingested: 0,
    });
  }

  // Bounded dedup set across sibling restarts so overlapping ring entries are not written twice.
  const fingerprints = new Set<string>();
  const rememberFingerprint = (key: string): boolean => {
    if (fingerprints.has(key)) return false;
    fingerprints.add(key);
    if (fingerprints.size > MAX_RECENT_FINGERPRINTS) {
      const oldest = fingerprints.values().next().value;
      if (oldest !== undefined) fingerprints.delete(oldest);
    }
    return true;
  };

  let inFlightSync: Promise<void> | null = null;
  let lastGlobalSyncAt = -Infinity;

  async function pullOne(source: Exclude<LogSource, 'executor'>, reader: RemoteLogReader): Promise<void> {
    const cursor = cursors.get(source)!;
    const at = now();
    if (!cursor.supported && cursor.unsupportedAt !== null && at >= cursor.unsupportedAt && at - cursor.unsupportedAt < REMOTE_LOG_UNSUPPORTED_RETRY_MS) {
      return;
    }
    const callSignal = anySignal([], timeoutMs);
    // A reader without an instance cannot prove that its sequence did not reset.
    const requestedSince = cursor.instance ? cursor.lastSeq : 0;
    try {
      let result = await reader({ since: requestedSince, limit: REMOTE_LOG_FETCH_LIMIT, signal: callSignal });
      if (!result.supported) {
        cursor.supported = false;
        cursor.unsupportedAt = now();
        cursor.lastSyncAt = now();
        cursor.lastError = null;
        return;
      }
      cursor.supported = true;
      cursor.unsupportedAt = null;
      cursor.lastSyncAt = now();
      if (result.error) {
        cursor.lastError = cleanError(result.error);
        return;
      }
      const remoteInstance = typeof result.instance === 'string' && result.instance ? result.instance : null;
      if (cursor.instance && remoteInstance !== cursor.instance) {
        cursor.instance = remoteInstance;
        cursor.lastSeq = 0;
        if (requestedSince > 0) {
          // Sibling restarted with a fresh seq counter: immediately replay from seq 0 on the same bounded signal
          // so startup lines 1..oldLastSeq are never skipped even when the restarted sibling already passed oldLastSeq.
          const replay = await reader({ since: 0, limit: REMOTE_LOG_FETCH_LIMIT, signal: callSignal });
          cursor.lastSyncAt = now();
          if (!replay.supported) {
            cursor.supported = false;
            cursor.unsupportedAt = now();
            cursor.lastError = null;
            return;
          }
          if (replay.error) {
            cursor.lastError = cleanError(replay.error);
            return;
          }
          cursor.instance = typeof replay.instance === 'string' && replay.instance ? replay.instance : null;
          result = replay;
        }
      } else if (remoteInstance) {
        cursor.instance = remoteInstance;
      }
      cursor.lastError = null;

      const sorted = [...result.items].sort((a, b) => a.seq - b.seq);
      for (const item of sorted) {
        if (cursor.instance && item.seq <= cursor.lastSeq) continue;
        // Different requests can log identical text in one millisecond. Only older
        // readers without a process identity need a content-based replay key.
        const fp = cursor.instance
          ? JSON.stringify([source, cursor.instance, item.seq])
          : JSON.stringify([source, item.seq, item.at, item.level, item.traceId, item.text]);
        if (rememberFingerprint(fp)) {
          serviceLog.append(item.text, {
            source,
            at: item.at,
            level: item.level,
            traceId: item.traceId,
          });
          cursor.ingested += 1;
        }
        if (item.seq > cursor.lastSeq) cursor.lastSeq = item.seq;
      }
    } catch (error) {
      cursor.lastSyncAt = now();
      cursor.lastError = cleanError(error);
    }
  }

  async function awaitWithSignal(work: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      await work;
      return;
    }
    if (signal.aborted) return;
    let onAbort!: () => void;
    const aborted = new Promise<void>(resolve => {
      onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([work, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function syncRemote({ force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    if (signal?.aborted) return;
    const configured = (Object.entries(remotes) as [Exclude<LogSource, 'executor'>, RemoteLogReader | undefined][])
      .filter((entry): entry is [Exclude<LogSource, 'executor'>, RemoteLogReader] => typeof entry[1] === 'function');
    if (!configured.length) return;
    const at = now();
    if (!force && at >= lastGlobalSyncAt && at - lastGlobalSyncAt < syncCooldownMs) return;
    if (inFlightSync) {
      await awaitWithSignal(inFlightSync, signal);
      return;
    }
    // Shared IPC sync runs under its own bounded timeout so one caller aborting cannot cancel sibling pulls or poison cooldown.
    const work = Promise.allSettled(configured.map(([source, reader]) => pullOne(source, reader)))
      .then(() => { lastGlobalSyncAt = now(); })
      .finally(() => { if (inFlightSync === work) inFlightSync = null; });
    inFlightSync = work;
    await awaitWithSignal(work, signal);
  }

  function sourceStatuses(): LogSourceStatus[] {
    const list: LogSourceStatus[] = [
      { source: 'executor', state: 'local', lastSyncAt: now(), lastError: null, ingested: 0 },
    ];
    for (const source of LOG_SOURCES) {
      if (source === 'executor') continue;
      const reader = remotes[source];
      const cursor = cursors.get(source)!;
      if (!reader) {
        list.push({ source, state: source === 'mev-worker' ? 'local' : 'unconfigured', lastSyncAt: null, lastError: null, ingested: cursor.ingested });
      } else if (!cursor.supported) {
        list.push({ source, state: 'unsupported', lastSyncAt: cursor.lastSyncAt, lastError: null, ingested: cursor.ingested });
      } else if (cursor.lastError) {
        list.push({ source, state: 'unavailable', lastSyncAt: cursor.lastSyncAt, lastError: cursor.lastError, ingested: cursor.ingested });
      } else {
        list.push({ source, state: 'ok', lastSyncAt: cursor.lastSyncAt, lastError: null, ingested: cursor.ingested });
      }
    }
    return list;
  }

  async function queryPage(input: AggregatedLogQuery): Promise<AggregatedLogPage> {
    if (input.access === 'read-token') {
      // Read-only tokens never trigger cross-process IPC fanout and only receive executor's local log page.
      const base = serviceLog.query({
        filter: input.filter ?? 'all',
        before: input.before ?? null,
        limit: input.limit ?? 100,
        maxLimit: LOG_PAGE_MAX,
        source: 'executor',
      });
      return { ...base, sources: [] };
    }
    // Skip remote pull when filtering strictly to executor-only logs.
    if (input.source !== 'executor') {
      await syncRemote({ signal: input.signal });
    }
    const isExport = input.format === 'csv' || input.format === 'json';
    const maxLimit = isExport ? LOG_EXPORT_MAX_ROWS : LOG_PAGE_MAX;
    const defaultLimit = isExport ? 500 : 100;
    const page = serviceLog.query({
      filter: input.filter ?? 'all',
      before: input.before ?? null,
      limit: input.limit ?? defaultLimit,
      maxLimit,
      q: input.q ?? null,
      source: input.source ?? null,
      from: input.from ?? null,
      to: input.to ?? null,
      traceId: input.traceId ?? null,
    });
    return { ...page, sources: sourceStatuses() };
  }

  async function exportCsv(input: Omit<AggregatedLogQuery, 'access' | 'format'>): Promise<{
    csv: string;
    count: number;
    truncated: boolean;
  }> {
    const page = await queryPage({ ...input, access: 'session', format: 'csv' });
    const limit = Math.min(LOG_EXPORT_MAX_ROWS, Math.max(1, Math.floor(input.limit ?? 500)));
    const formatted = formatLogsCsv(page.items, { maxRows: limit });
    return {
      csv: formatted.csv,
      count: formatted.count,
      truncated: formatted.truncated || page.next !== null,
    };
  }

  function legacyPage(filter: LogFilter, before: number | null, limit: number): {
    items: { id: string; at: number; level: LogLevel; text: string }[];
    next: string | null;
    pendingWrites?: number;
  } {
    return projectReadTokenLogs(serviceLog.page({ filter, before, limit }));
  }

  return {
    syncRemote,
    query: queryPage,
    exportCsv,
    sources: sourceStatuses,
    legacyPage,
    /** Helper for tests or internal callers that need to read raw structured rows directly. */
    rows: (input: LogQueryInput): LogRow[] => serviceLog.query(input).items,
  };
}

export type LogAggregator = ReturnType<typeof createLogAggregator>;
