// OKX 原生 3× EWY Maker + 1× KORU Taker 独立 SQLite 状态库（<dataDir>/exdiv-okx-koru.sqlite）。
// 严格遵循 WAL + synchronous=FULL + BEGIN IMMEDIATE + assertWriter 唯一写者校验 + user_version=1 向前/回滚安全。
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TradeRequestRejectionCode } from '../../trade-request.ts';
import {
  OKX_KORU_DB_FILE,
  OKX_KORU_SCHEMA_VERSION,
  defaultOkxKoruConfig,
  type OkxKoruConfig,
  type OkxKoruJob,
  type OkxKoruOrderRecord,
  type OkxKoruPosition,
  type OkxKoruRebalanceState,
  type OkxKoruSettledBarrier,
  type OkxKoruTradeRequestRecord,
} from './types.ts';

const MAX_PENDING_ALERTS = 64;

export interface OkxKoruPendingAlert {
  deliveryKey: string;
  category: 'exdiv-arb-fault' | 'exdiv-arb-progress';
  dedupKey: string;
  text: string;
  createdAt: number;
  deliveredAt: number | null;
}

export interface OkxKoruLedgerState {
  revision: number;
  position: OkxKoruPosition;
  rebalanceState: OkxKoruRebalanceState;
  settledOrderBarriers: Record<string, OkxKoruSettledBarrier>;
  pendingAlertHandoffs: OkxKoruPendingAlert[];
  ledgerBlocked: boolean;
  ledgerBlockReason: string | null;
  updatedAt: number;
}

export function defaultOkxKoruPosition(nowMs: number = Date.now()): OkxKoruPosition {
  return {
    status: 'flat',
    revision: 0,
    bindingUid: null,
    accountSource: null,
    posMode: null,
    ewyQty: '0',
    ewyAvgPx: null,
    koruQty: '0',
    koruAvgPx: null,
    initialEwyNotionalUsd: 0,
    realizedPnlUsd: 0,
    feesUsd: 0,
    attentionReason: null,
    openedAt: null,
    closedAt: null,
    updatedAt: nowMs,
  };
}

export function defaultOkxKoruRebalanceState(): OkxKoruRebalanceState {
  return {
    lastAutoNyDate: null,
    lastRunAt: null,
    lastOutcome: null,
    lastMessage: null,
    lastJobId: null,
  };
}

export function defaultOkxKoruLedgerState(nowMs: number = Date.now()): OkxKoruLedgerState {
  return {
    revision: 0,
    position: defaultOkxKoruPosition(nowMs),
    rebalanceState: defaultOkxKoruRebalanceState(),
    settledOrderBarriers: {},
    pendingAlertHandoffs: [],
    ledgerBlocked: false,
    ledgerBlockReason: null,
    updatedAt: nowMs,
  };
}

export interface OkxKoruStore {
  readonly db: DatabaseSync;
  transaction<T>(fn: () => T): T;
  getConfig(): OkxKoruConfig;
  saveConfig(next: OkxKoruConfig): OkxKoruConfig;
  getLedgerState(): OkxKoruLedgerState;
  saveLedgerState(next: OkxKoruLedgerState, expectedRevision?: number): OkxKoruLedgerState;
  persistOrderIntent(job: OkxKoruJob, order: OkxKoruOrderRecord, ledgerState?: OkxKoruLedgerState): void;
  recordOrderProgress(order: OkxKoruOrderRecord, job?: OkxKoruJob, ledgerState?: OkxKoruLedgerState): void;
  getOrder(clOrdId: string): OkxKoruOrderRecord | null;
  listOrdersForJob(jobId: string): OkxKoruOrderRecord[];
  listUnresolvedOrders(): OkxKoruOrderRecord[];
  upsertJob(job: OkxKoruJob): void;
  getJob(id: string): OkxKoruJob | null;
  listJobs(limit?: number): OkxKoruJob[];
  listActiveJobs(): OkxKoruJob[];
  putSettledBarrier(barrier: OkxKoruSettledBarrier): void;
  deleteSettledBarrier(clOrdId: string): void;
  getSettledBarriers(): OkxKoruSettledBarrier[];
  saveTradeRequest(record: OkxKoruTradeRequestRecord): void;
  updateTradeRequestResponse(requestId: string, responseJson: string): void;
  getTradeRequest(requestId: string, subject: string): OkxKoruTradeRequestRecord | null;
  getTradeRequestAnySubject(requestId: string): OkxKoruTradeRequestRecord | null;
  wasAlertSentRecently(key: string, cooldownMs: number, nowMs: number): boolean;
  markAlertSent(key: string, nowMs: number): void;
  enqueuePendingAlert(alert: Omit<OkxKoruPendingAlert, 'deliveredAt'>): { record: OkxKoruPendingAlert; created: boolean };
  markPendingAlertDelivered(deliveryKey: string, nowMs: number): void;
  listPendingAlerts(): OkxKoruPendingAlert[];
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  close(): void;
}

export function openOkxKoruStore(
  dataDir: string,
  now: () => number = Date.now,
  assertWriter?: () => void,
): OkxKoruStore {
  const file = join(dataDir, OKX_KORU_DB_FILE);
  const db = new DatabaseSync(file);

  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON;');
    const verRow = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const version = verRow?.user_version ?? 0;
    if (version > OKX_KORU_SCHEMA_VERSION) {
      throw new Error(
        `${OKX_KORU_DB_FILE} 数据库版本 ${version} 高于当前程序支持的版本 ${OKX_KORU_SCHEMA_VERSION}，拒绝打开（fail-closed）`,
      );
    }
    if (version === 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision INTEGER NOT NULL,
            json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS ledger_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision INTEGER NOT NULL,
            json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            action TEXT NOT NULL,
            status TEXT NOT NULL,
            binding_uid TEXT NOT NULL,
            json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_okx_koru_jobs_created ON jobs(created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_okx_koru_jobs_status ON jobs(status, updated_at DESC);
          CREATE TABLE IF NOT EXISTS orders (
            cl_ord_id TEXT PRIMARY KEY,
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            batch_index INTEGER NOT NULL,
            role TEXT NOT NULL,
            inst_id TEXT NOT NULL,
            remote_ord_id TEXT,
            status TEXT NOT NULL,
            json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_okx_koru_orders_job ON orders(job_id, batch_index ASC, created_at ASC);
          CREATE INDEX IF NOT EXISTS idx_okx_koru_orders_status ON orders(status);
          CREATE TABLE IF NOT EXISTS trade_requests (
            request_id TEXT PRIMARY KEY,
            subject TEXT NOT NULL,
            operation TEXT NOT NULL,
            state TEXT NOT NULL,
            rejection_code TEXT,
            reference_kind TEXT NOT NULL,
            reference_id TEXT NOT NULL,
            payload_hash TEXT,
            response_json TEXT NOT NULL,
            accepted_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS alert_dedup (
            key TEXT PRIMARY KEY,
            sent_at INTEGER NOT NULL
          );
          PRAGMA user_version = ${OKX_KORU_SCHEMA_VERSION};
        `);
        const ts = now();
        const defConfig = defaultOkxKoruConfig(ts);
        db.prepare('INSERT OR IGNORE INTO config (id, revision, json, updated_at) VALUES (1, ?, ?, ?)').run(
          defConfig.revision,
          JSON.stringify(defConfig),
          defConfig.updatedAt,
        );
        const defLedger = defaultOkxKoruLedgerState(ts);
        db.prepare('INSERT OR IGNORE INTO ledger_state (id, revision, json, updated_at) VALUES (1, ?, ?, ?)').run(
          defLedger.revision,
          JSON.stringify(defLedger),
          defLedger.updatedAt,
        );
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    }
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }

  let txDepth = 0;

  function transaction<T>(fn: () => T): T {
    if (txDepth > 0) return fn();
    assertWriter?.();
    db.exec('BEGIN IMMEDIATE');
    txDepth++;
    try {
      const result = fn();
      assertWriter?.();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    } finally {
      txDepth--;
    }
  }

  function readConfig(): OkxKoruConfig {
    const row = db.prepare('SELECT json FROM config WHERE id = 1').get() as { json: string } | undefined;
    if (!row) return defaultOkxKoruConfig(now());
    return { ...defaultOkxKoruConfig(now()), ...(JSON.parse(row.json) as Partial<OkxKoruConfig>) };
  }

  function readLedgerState(): OkxKoruLedgerState {
    const row = db.prepare('SELECT revision, json FROM ledger_state WHERE id = 1').get() as { revision: number; json: string } | undefined;
    const def = defaultOkxKoruLedgerState(now());
    if (!row) return def;
    const parsed = JSON.parse(row.json) as Partial<OkxKoruLedgerState>;
    return {
      revision: Number.isSafeInteger(row.revision) ? row.revision : (parsed.revision ?? def.revision),
      position: { ...def.position, ...(parsed.position ?? {}) },
      rebalanceState: { ...def.rebalanceState, ...(parsed.rebalanceState ?? {}) },
      settledOrderBarriers: parsed.settledOrderBarriers && typeof parsed.settledOrderBarriers === 'object'
        ? { ...parsed.settledOrderBarriers }
        : {},
      pendingAlertHandoffs: Array.isArray(parsed.pendingAlertHandoffs)
        ? parsed.pendingAlertHandoffs.map(item => ({ ...item }))
        : [],
      ledgerBlocked: parsed.ledgerBlocked === true,
      ledgerBlockReason: typeof parsed.ledgerBlockReason === 'string' ? parsed.ledgerBlockReason : null,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : def.updatedAt,
    };
  }

  function writeLedgerStateRaw(next: OkxKoruLedgerState, expectedRevision?: number): OkxKoruLedgerState {
    const updatedAt = next.updatedAt || now();
    if (expectedRevision !== undefined) {
      const nextRev = expectedRevision + 1;
      const stored: OkxKoruLedgerState = { ...next, revision: nextRev, updatedAt };
      const res = db.prepare(
        'UPDATE ledger_state SET revision = ?, json = ?, updated_at = ? WHERE id = 1 AND revision = ?',
      ).run(nextRev, JSON.stringify(stored), updatedAt, expectedRevision);
      if (Number(res.changes) !== 1) {
        throw new Error(`ledger_state 乐观锁冲突（期望版本 ${expectedRevision}）`);
      }
      return stored;
    }
    const row = db.prepare('SELECT revision FROM ledger_state WHERE id = 1').get() as { revision: number } | undefined;
    const nextRev = (row?.revision ?? 0) + 1;
    const stored: OkxKoruLedgerState = { ...next, revision: nextRev, updatedAt };
    db.prepare(
      'INSERT OR REPLACE INTO ledger_state (id, revision, json, updated_at) VALUES (1, ?, ?, ?)',
    ).run(nextRev, JSON.stringify(stored), updatedAt);
    return stored;
  }

  function upsertJobRaw(job: OkxKoruJob): void {
    const { orders: _orders, ...rest } = job;
    db.prepare(`
      INSERT INTO jobs (id, request_id, action, status, binding_uid, json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        binding_uid = excluded.binding_uid,
        json = excluded.json,
        updated_at = excluded.updated_at
    `).run(
      job.id,
      job.requestId,
      job.action,
      job.status,
      job.bindingUid,
      JSON.stringify({ ...rest, orders: [] }),
      job.createdAt,
      job.updatedAt,
    );
  }

  function upsertOrderRaw(order: OkxKoruOrderRecord): void {
    db.prepare(`
      INSERT INTO orders (cl_ord_id, job_id, batch_index, role, inst_id, remote_ord_id, status, json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cl_ord_id) DO UPDATE SET
        remote_ord_id = excluded.remote_ord_id,
        status = excluded.status,
        json = excluded.json,
        updated_at = excluded.updated_at
    `).run(
      order.clOrdId,
      order.jobId,
      order.batchIndex,
      order.role,
      order.instId,
      order.remoteOrdId,
      order.status,
      JSON.stringify(order),
      order.createdAt,
      order.updatedAt,
    );
  }

  function parseOrderRow(json: string): OkxKoruOrderRecord {
    const parsed = JSON.parse(json) as OkxKoruOrderRecord;
    const isTerminalBooked = parsed.status === 'filled' || parsed.status === 'canceled' || parsed.status === 'expired';
    return {
      ...parsed,
      bookedFilledSz: typeof parsed.bookedFilledSz === 'string'
        ? parsed.bookedFilledSz
        : (isTerminalBooked ? (parsed.filledSz ?? '0') : '0'),
      bookedFee: typeof parsed.bookedFee === 'string'
        ? parsed.bookedFee
        : (isTerminalBooked ? (parsed.fee ?? '0') : '0'),
    };
  }

  function loadOrdersByJobs(jobIds: readonly string[]): Map<string, OkxKoruOrderRecord[]> {
    const map = new Map<string, OkxKoruOrderRecord[]>();
    if (jobIds.length === 0) return map;
    const placeholders = jobIds.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT job_id, json FROM orders WHERE job_id IN (${placeholders}) ORDER BY batch_index ASC, created_at ASC, rowid ASC`,
    ).all(...jobIds) as { job_id: string; json: string }[];
    for (const row of rows) {
      const bucket = map.get(row.job_id) ?? [];
      bucket.push(parseOrderRow(row.json));
      map.set(row.job_id, bucket);
    }
    return map;
  }

  function mapTradeRequestRow(row: Record<string, unknown> | undefined): OkxKoruTradeRequestRecord | null {
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      subject: String(row.subject),
      operation: String(row.operation),
      state: row.state as 'accepted' | 'rejected',
      rejectionCode: (row.rejection_code as TradeRequestRejectionCode | null) ?? null,
      referenceKind: String(row.reference_kind),
      referenceId: String(row.reference_id),
      payloadHash: typeof row.payload_hash === 'string' ? row.payload_hash : null,
      responseJson: String(row.response_json),
      acceptedAt: Number(row.accepted_at),
    };
  }

  return {
    db,
    transaction,
    getConfig() {
      return readConfig();
    },
    saveConfig(next) {
      return transaction(() => {
        db.prepare(
          'INSERT OR REPLACE INTO config (id, revision, json, updated_at) VALUES (1, ?, ?, ?)',
        ).run(next.revision, JSON.stringify(next), next.updatedAt);
        return next;
      });
    },
    getLedgerState() {
      return readLedgerState();
    },
    saveLedgerState(next, expectedRevision) {
      return transaction(() => writeLedgerStateRaw(next, expectedRevision));
    },
    persistOrderIntent(job, order, ledgerState) {
      transaction(() => {
        upsertJobRaw(job);
        upsertOrderRaw(order);
        if (ledgerState) writeLedgerStateRaw(ledgerState);
      });
    },
    recordOrderProgress(order, job, ledgerState) {
      transaction(() => {
        if (job) upsertJobRaw(job);
        upsertOrderRaw(order);
        if (ledgerState) writeLedgerStateRaw(ledgerState);
      });
    },
    getOrder(clOrdId) {
      const row = db.prepare('SELECT json FROM orders WHERE cl_ord_id = ?').get(clOrdId) as { json: string } | undefined;
      return row ? parseOrderRow(row.json) : null;
    },
    listOrdersForJob(jobId) {
      const rows = db.prepare(
        'SELECT json FROM orders WHERE job_id = ? ORDER BY batch_index ASC, created_at ASC, rowid ASC',
      ).all(jobId) as { json: string }[];
      return rows.map(r => parseOrderRow(r.json));
    },
    listUnresolvedOrders() {
      const rows = db.prepare(
        "SELECT json FROM orders WHERE status IN ('prepared', 'sending', 'working', 'partially_filled', 'canceling', 'uncertain') ORDER BY created_at ASC, rowid ASC",
      ).all() as { json: string }[];
      return rows.map(r => parseOrderRow(r.json));
    },
    upsertJob(job) {
      transaction(() => {
        upsertJobRaw(job);
        for (const order of job.orders) upsertOrderRaw(order);
      });
    },
    getJob(id) {
      const row = db.prepare('SELECT id, json FROM jobs WHERE id = ?').get(id) as { id: string; json: string } | undefined;
      if (!row) return null;
      const orders = loadOrdersByJobs([row.id]).get(row.id) ?? [];
      return { ...(JSON.parse(row.json) as OkxKoruJob), orders };
    },
    listJobs(limit = 50) {
      const rows = db.prepare('SELECT id, json FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as { id: string; json: string }[];
      const byJob = loadOrdersByJobs(rows.map(r => r.id));
      return rows.map(r => ({ ...(JSON.parse(r.json) as OkxKoruJob), orders: byJob.get(r.id) ?? [] }));
    },
    listActiveJobs() {
      const rows = db.prepare("SELECT id, json FROM jobs WHERE status IN ('running', 'stopping') ORDER BY created_at DESC").all() as { id: string; json: string }[];
      const byJob = loadOrdersByJobs(rows.map(r => r.id));
      return rows.map(r => ({ ...(JSON.parse(r.json) as OkxKoruJob), orders: byJob.get(r.id) ?? [] }));
    },
    putSettledBarrier(barrier) {
      transaction(() => {
        const cur = readLedgerState();
        cur.settledOrderBarriers[barrier.clOrdId] = barrier;
        cur.updatedAt = now();
        writeLedgerStateRaw(cur);
      });
    },
    deleteSettledBarrier(clOrdId) {
      transaction(() => {
        const cur = readLedgerState();
        if (!Object.hasOwn(cur.settledOrderBarriers, clOrdId)) return;
        delete cur.settledOrderBarriers[clOrdId];
        cur.updatedAt = now();
        writeLedgerStateRaw(cur);
      });
    },
    getSettledBarriers() {
      return Object.values(readLedgerState().settledOrderBarriers);
    },
    saveTradeRequest(rec) {
      transaction(() => {
        db.prepare(`
          INSERT OR IGNORE INTO trade_requests (
            request_id, subject, operation, state, rejection_code,
            reference_kind, reference_id, payload_hash, response_json, accepted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          rec.requestId,
          rec.subject,
          rec.operation,
          rec.state,
          rec.rejectionCode,
          rec.referenceKind,
          rec.referenceId,
          rec.payloadHash,
          rec.responseJson,
          rec.acceptedAt,
        );
      });
    },
    updateTradeRequestResponse(requestId, responseJson) {
      transaction(() => {
        db.prepare("UPDATE trade_requests SET response_json = ? WHERE request_id = ? AND state = 'accepted'").run(
          responseJson,
          requestId,
        );
      });
    },
    getTradeRequest(requestId, subject) {
      const row = db.prepare('SELECT * FROM trade_requests WHERE request_id = ? AND subject = ?').get(requestId, subject) as Record<string, unknown> | undefined;
      return mapTradeRequestRow(row);
    },
    getTradeRequestAnySubject(requestId) {
      const row = db.prepare('SELECT * FROM trade_requests WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
      return mapTradeRequestRow(row);
    },
    wasAlertSentRecently(key, cooldownMs, nowMs) {
      const row = db.prepare('SELECT sent_at FROM alert_dedup WHERE key = ?').get(key) as { sent_at: number } | undefined;
      return row !== undefined && nowMs - row.sent_at < cooldownMs;
    },
    markAlertSent(key, nowMs) {
      transaction(() => {
        db.prepare('INSERT OR REPLACE INTO alert_dedup (key, sent_at) VALUES (?, ?)').run(key, nowMs);
      });
    },
    enqueuePendingAlert(alert) {
      return transaction(() => {
        const cur = readLedgerState();
        const existing = cur.pendingAlertHandoffs.find(item => item.deliveryKey === alert.deliveryKey);
        if (existing) {
          return { record: existing, created: false };
        }
        const createdRec: OkxKoruPendingAlert = { ...alert, deliveredAt: null };
        const nextList = [...cur.pendingAlertHandoffs, createdRec];
        if (nextList.length > MAX_PENDING_ALERTS) {
          // 优先裁剪已投递记录，保留未投递的高优故障告警
          const undelivered = nextList.filter(item => item.deliveredAt === null);
          const delivered = nextList.filter(item => item.deliveredAt !== null);
          cur.pendingAlertHandoffs = [
            ...delivered.slice(-Math.max(0, MAX_PENDING_ALERTS - undelivered.length)),
            ...undelivered.slice(-MAX_PENDING_ALERTS),
          ];
        } else {
          cur.pendingAlertHandoffs = nextList;
        }
        cur.updatedAt = now();
        writeLedgerStateRaw(cur);
        return { record: createdRec, created: true };
      });
    },
    markPendingAlertDelivered(deliveryKey, nowMs) {
      transaction(() => {
        const cur = readLedgerState();
        let changed = false;
        cur.pendingAlertHandoffs = cur.pendingAlertHandoffs.filter(item => {
          if (item.deliveryKey === deliveryKey) {
            changed = true;
            return false;
          }
          return true;
        });
        if (!changed) return;
        cur.updatedAt = nowMs;
        writeLedgerStateRaw(cur);
      });
    },
    listPendingAlerts() {
      return readLedgerState().pendingAlertHandoffs.filter(item => item.deliveredAt === null);
    },
    getMeta(key) {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: unknown } | undefined;
      return typeof row?.value === 'string' ? row.value : null;
    },
    setMeta(key, value) {
      transaction(() => {
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
      });
    },
    close() {
      db.close();
    },
  };
}
