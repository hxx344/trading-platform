// Bitget 50× 跨所四腿 + 海力士护盾 独立 SQLite 状态库（<dataDir>/exdiv-bitget-koru.sqlite）。
// WAL + synchronous=FULL + busy_timeout=2000 + foreign_keys=ON + BEGIN IMMEDIATE + assertWriter + user_version=1 fail-closed。
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openManagedSqlite } from '../../core/sqlite-base.ts';
import { isZero } from '../../decimal.ts';
import type { TradeRequestRejectionCode } from '../../trade-request.ts';
import {
  ALL_SYMBOLS,
  BITGET_KORU_DB_FILE,
  BITGET_KORU_SCHEMA_VERSION,
  BitgetKoruError,
  defaultBitgetKoruConfig,
  type BitgetKoruAccountSource,
  type BitgetKoruConfig,
  type BitgetKoruJob,
  type BitgetKoruOpName,
  type BitgetKoruOrderRecord,
  type BitgetKoruSettledBarrier,
  type BitgetKoruSymbol,
  type BitgetKoruTradeRequestRecord,
  type BitgetKoruVenue,
} from './types.ts';

const REQUIRED_TABLES = [
  'meta',
  'config',
  'ledger_state',
  'jobs',
  'orders',
  'trade_requests',
  'alert_dedup',
  'pool_accounts',
  'account_positions',
] as const;

export interface BitgetKoruPoolAccountRecord {
  /** Bitget 已核实的接口类型，旧记录缺省为经典。 */ uta?: true;
  accountId: string;
  venue: BitgetKoruVenue;
  kind: BitgetKoruAccountSource;
  uid: string;
  mainUid: string | null;
  label: string;
  enabled: boolean;
  accountMode: 'standard' | 'portfolio-margin' | 'cross' | null;
  posMode: 'one-way' | 'hedge' | null;
  maxKoruSharesOverride: number | null;
  maxHynixUsdOverride: number | null;
  warnings: string[];
  createdAt: number;
  updatedAt: number;
}

export interface BitgetKoruAccountPositionRecord {
  venue: BitgetKoruVenue;
  uid: string;
  accountId: string;
  accountSource: BitgetKoruAccountSource;
  status: 'flat' | 'open' | 'attention';
  revision: number;
  attentionReason: string | null;
  ownedQtyBySymbol: Record<BitgetKoruSymbol, string>;
  knownPeerOwnedBySymbol?: Record<BitgetKoruSymbol, string>;
  /** 只减后实仓仍可能是减前读数，须经 L233 双读复核后才可再次减仓。 */
  reductionPending?: boolean;
  avgPxBySymbol: Record<BitgetKoruSymbol, string | null>;
  realizedPnlUsd: number;
  feesUsd: number;
  settledOrderBarriers: Record<string, BitgetKoruSettledBarrier>;
  lastTokenAt: number | null;
  openedAt: number | null;
  closedAt: number | null;
  updatedAt: number;
}

export interface BitgetKoruLedgerState {
  revision: number;
  ledgerBlocked: boolean;
  ledgerBlockedReason: string | null;
  ledgerBlockedUids: string[];
  tokenHolderUid: string | null;
  updatedAt: number;
}

export function emptyQtyBySymbol(): Record<BitgetKoruSymbol, string> {
  return { KORUUSDT: '0', SKHYNIXUSDT: '0', SKHYUSDT: '0' };
}

export function emptyAvgPxBySymbol(): Record<BitgetKoruSymbol, string | null> {
  return { KORUUSDT: null, SKHYNIXUSDT: null, SKHYUSDT: null };
}

export function defaultAccountPositionRecord(
  venue: BitgetKoruVenue,
  uid: string,
  accountId: string,
  accountSource: BitgetKoruAccountSource,
  nowMs: number = Date.now(),
): BitgetKoruAccountPositionRecord {
  return {
    venue,
    uid,
    accountId,
    accountSource,
    status: 'flat',
    revision: 0,
    attentionReason: null,
    ownedQtyBySymbol: emptyQtyBySymbol(),
    knownPeerOwnedBySymbol: emptyQtyBySymbol(),
    avgPxBySymbol: emptyAvgPxBySymbol(),
    realizedPnlUsd: 0,
    feesUsd: 0,
    settledOrderBarriers: {},
    lastTokenAt: null,
    openedAt: null,
    closedAt: null,
    updatedAt: nowMs,
  };
}

export function defaultLedgerState(nowMs: number = Date.now()): BitgetKoruLedgerState {
  return {
    revision: 0,
    ledgerBlocked: false,
    ledgerBlockedReason: null,
    ledgerBlockedUids: [],
    tokenHolderUid: null,
    updatedAt: nowMs,
  };
}

export function hasAnyOwnedQty(pos: BitgetKoruAccountPositionRecord): boolean {
  return ALL_SYMBOLS.some(sym => !isZero(pos.ownedQtyBySymbol[sym] ?? '0'));
}

export interface BitgetKoruStore {
  readonly db: DatabaseSync;
  readonly file: string;
  transaction<T>(fn: () => T): T;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  getConfig(): BitgetKoruConfig;
  saveConfig(next: BitgetKoruConfig): BitgetKoruConfig;
  getLedgerState(): BitgetKoruLedgerState;
  saveLedgerState(next: BitgetKoruLedgerState): BitgetKoruLedgerState;
  listPoolAccounts(venue?: BitgetKoruVenue): BitgetKoruPoolAccountRecord[];
  getPoolAccount(accountId: string): BitgetKoruPoolAccountRecord | null;
  getPoolAccountByVenueUid(venue: BitgetKoruVenue, uid: string): BitgetKoruPoolAccountRecord | null;
  upsertPoolAccount(record: BitgetKoruPoolAccountRecord): BitgetKoruPoolAccountRecord;
  acceptAccountImport(record: BitgetKoruPoolAccountRecord, replaceId: string | undefined, receipt: BitgetKoruTradeRequestRecord): void;
  deletePoolAccount(accountId: string): boolean;
  listAccountPositions(venue?: BitgetKoruVenue): BitgetKoruAccountPositionRecord[];
  getAccountPosition(venue: BitgetKoruVenue, uid: string): BitgetKoruAccountPositionRecord | null;
  saveAccountPosition(record: BitgetKoruAccountPositionRecord): BitgetKoruAccountPositionRecord;
  clearSettledBarrier(venue: BitgetKoruVenue, uid: string, clOrdId: string | null, nowMs: number, windowMs: number): void;
  confirmReductions(positions: BitgetKoruAccountPositionRecord[]): void;
  acceptJob(job: BitgetKoruJob, receipt: BitgetKoruTradeRequestRecord, positions: BitgetKoruAccountPositionRecord[], conflictIds?: string[]): void;
  upsertJob(job: BitgetKoruJob): void;
  getJob(id: string): BitgetKoruJob | null;
  listJobs(limit?: number): BitgetKoruJob[];
  listActiveJobs(): BitgetKoruJob[];
  hasRunningJob(): boolean;
  persistOrderIntent(
    job: BitgetKoruJob,
    order: BitgetKoruOrderRecord,
    accountPosition?: BitgetKoruAccountPositionRecord,
    ledgerState?: BitgetKoruLedgerState,
  ): void;
  recordOrderProgress(
    order: BitgetKoruOrderRecord,
    job?: BitgetKoruJob,
    accountPosition?: BitgetKoruAccountPositionRecord,
    ledgerState?: BitgetKoruLedgerState,
  ): void;
  getOrder(clOrdId: string): BitgetKoruOrderRecord | null;
  listOrdersForJob(jobId: string): BitgetKoruOrderRecord[];
  performanceOrders(): { orders: BitgetKoruOrderRecord[]; gap: boolean };
  listUnresolvedOrders(): BitgetKoruOrderRecord[];
  listUnresolvedOrdersByVenueUid(venue: BitgetKoruVenue, uid: string): BitgetKoruOrderRecord[];
  saveTradeRequest(record: BitgetKoruTradeRequestRecord): void;
  updateTradeRequestResponse(requestId: string, responseJson: string): void;
  getTradeRequest(requestId: string, operation?: string, subject?: string): BitgetKoruTradeRequestRecord | null;
  wasAlertSentRecently(key: string, cooldownMs: number, nowMs: number): boolean;
  markAlertSent(key: string, nowMs: number): void;
  close(): void;
}

const SCHEMA_DDL = `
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
    ledger_blocked INTEGER NOT NULL DEFAULT 0,
    ledger_blocked_reason TEXT,
    token_holder_uid TEXT,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bk_jobs_status ON jobs(status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_bk_jobs_created ON jobs(created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_bk_jobs_active ON jobs(created_at DESC) WHERE status IN ('running', 'attention');
  CREATE TABLE IF NOT EXISTS orders (
    cl_ord_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    venue TEXT NOT NULL,
    account_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    role TEXT NOT NULL,
    symbol TEXT NOT NULL,
    remote_ord_id TEXT,
    status TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bk_orders_job ON orders(job_id);
  CREATE INDEX IF NOT EXISTS idx_bk_orders_venue_uid ON orders(venue, uid, status);
  CREATE INDEX IF NOT EXISTS idx_bk_orders_active ON orders(created_at ASC) WHERE status IN ('intent','working','partially_filled','uncertain');
  CREATE TABLE IF NOT EXISTS trade_requests (
    request_id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    subject TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    rejection_code TEXT,
    response_json TEXT NOT NULL,
    reference_kind TEXT NOT NULL,
    reference_id TEXT NOT NULL,
    accepted_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS alert_dedup (
    key TEXT PRIMARY KEY,
    sent_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pool_accounts (
    account_id TEXT PRIMARY KEY,
    venue TEXT NOT NULL,
    kind TEXT NOT NULL,
    uid TEXT NOT NULL,
    main_uid TEXT,
    label TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    max_koru_shares TEXT,
    max_hynix_usd TEXT,
    pos_mode TEXT,
    json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(venue, uid)
  );
  CREATE TABLE IF NOT EXISTS account_positions (
    venue TEXT NOT NULL,
    uid TEXT NOT NULL,
    account_id TEXT NOT NULL,
    account_source TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(venue, uid)
  );
`;

const UNRESOLVED_WHERE_SQL = "status IN ('intent','working','partially_filled','uncertain')";

export function openBitgetKoruStore(
  dataDir: string,
  now: () => number = Date.now,
  assertWriter?: () => void,
): BitgetKoruStore {
  const file = join(dataDir, BITGET_KORU_DB_FILE);
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: 5_000,
    synchronous: 'FULL',
    journalSizeLimitBytes: 67_108_864,
    foreignKeys: true,
    tempStore: 'FILE',
  });
  const { db } = managed;

  try {
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = Number(versionRow?.user_version ?? 0);
    if (!Number.isInteger(version) || version < 0 || version > BITGET_KORU_SCHEMA_VERSION) {
      throw new Error(`exdiv-bitget-koru.sqlite schema user_version=${version} 不受支持（仅支持 ${BITGET_KORU_SCHEMA_VERSION}），已 fail-closed 拒载`);
    }

    const tx = <T>(fn: () => T): T => {
      assertWriter?.();
      db.exec('BEGIN IMMEDIATE;');
      try {
        const result = fn();
        db.exec('COMMIT;');
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore rollback error */ }
        throw err;
      }
    };

    if (version === 0) {
      tx(() => {
        db.exec(SCHEMA_DDL);
        const t = now();
        const cfg = defaultBitgetKoruConfig(t);
        db.prepare('INSERT OR IGNORE INTO config(id, revision, json, updated_at) VALUES (1, ?, ?, ?)').run(
          cfg.revision, JSON.stringify(cfg), t,
        );
        const ledger = defaultLedgerState(t);
        db.prepare(
          'INSERT OR IGNORE INTO ledger_state(id, revision, ledger_blocked, ledger_blocked_reason, token_holder_uid, json, updated_at) VALUES (1, ?, 0, NULL, NULL, ?, ?)',
        ).run(ledger.revision, JSON.stringify(ledger), t);
        db.exec(`PRAGMA user_version = ${BITGET_KORU_SCHEMA_VERSION};`);
      });
    } else {
      const existing = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name),
      );
      for (const table of REQUIRED_TABLES) {
        if (!existing.has(table)) {
          throw new Error(`exdiv-bitget-koru.sqlite 缺少必需表 ${table}，已 fail-closed 拒载`);
        }
      }
      const ledgerRow = db.prepare('SELECT id FROM ledger_state WHERE id = 1').get() as { id: number } | undefined;
      if (!ledgerRow) {
        throw new Error('exdiv-bitget-koru.sqlite 缺少 ledger_state(id=1) 记录，已 fail-closed 拒载');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bk_jobs_created ON jobs(created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_bk_jobs_active ON jobs(created_at DESC) WHERE status IN ('running', 'attention');
        CREATE INDEX IF NOT EXISTS idx_bk_orders_active ON orders(created_at ASC) WHERE status IN ('intent','working','partially_filled','uncertain');
      `);
    }

    const saveJobRow = (job: BitgetKoruJob): void => {
      const stripped: BitgetKoruJob = { ...job, orders: [] };
      db.prepare(`
        INSERT INTO jobs(id, request_id, action, status, json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          request_id = excluded.request_id,
          action = excluded.action,
          status = excluded.status,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(job.id, job.requestId, job.action, job.status, JSON.stringify(stripped), job.createdAt, job.updatedAt);
    };

    const saveOrderRow = (order: BitgetKoruOrderRecord): void => {
      const uid = order.uid ?? order.accountId;
      db.prepare(`
        INSERT INTO orders(cl_ord_id, job_id, venue, account_id, uid, role, symbol, remote_ord_id, status, json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cl_ord_id) DO UPDATE SET
          remote_ord_id = excluded.remote_ord_id,
          status = excluded.status,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(
        order.clOrdId, order.jobId, order.venue, order.accountId, uid,
        order.role, order.symbol, order.remoteOrdId, order.status,
        JSON.stringify(order), order.createdAt, order.updatedAt,
      );
    };

    const saveAccountPositionRow = (record: BitgetKoruAccountPositionRecord): void => {
      db.prepare(`
        INSERT INTO account_positions(venue, uid, account_id, account_source, status, revision, json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(venue, uid) DO UPDATE SET
          account_id = excluded.account_id,
          account_source = excluded.account_source,
          status = excluded.status,
          revision = excluded.revision,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(
        record.venue, record.uid, record.accountId, record.accountSource,
        record.status, record.revision, JSON.stringify(record), record.updatedAt,
      );
    };

    const saveLedgerRow = (next: BitgetKoruLedgerState): void => {
      db.prepare(`
        INSERT INTO ledger_state(id, revision, ledger_blocked, ledger_blocked_reason, token_holder_uid, json, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          revision = excluded.revision,
          ledger_blocked = excluded.ledger_blocked,
          ledger_blocked_reason = excluded.ledger_blocked_reason,
          token_holder_uid = excluded.token_holder_uid,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(
        next.revision,
        next.ledgerBlocked ? 1 : 0,
        next.ledgerBlockedReason,
        next.tokenHolderUid,
        JSON.stringify(next),
        next.updatedAt,
      );
    };

    const parseOrderRow = (row: { json: string }): BitgetKoruOrderRecord =>
      JSON.parse(row.json) as BitgetKoruOrderRecord;

    const listOrdersForJob = (jobId: string): BitgetKoruOrderRecord[] => {
      const rows = db.prepare('SELECT json FROM orders WHERE job_id = ? ORDER BY rowid ASC').all(jobId) as { json: string }[];
      return rows.map(parseOrderRow);
    };

    const hydrateJob = (row: { json: string; id: string }): BitgetKoruJob => {
      const base = JSON.parse(row.json) as BitgetKoruJob;
      return { ...base, orders: listOrdersForJob(row.id) };
    };

    const getMeta = (key: string): string | null => {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
      return row ? row.value : null;
    };

    const setMeta = (key: string, value: string): void => {
      tx(() => {
        db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
      });
    };

    const getConfig = (): BitgetKoruConfig => {
      const row = db.prepare('SELECT json FROM config WHERE id = 1').get() as { json: string } | undefined;
      if (!row) return defaultBitgetKoruConfig(now());
      const parsed = JSON.parse(row.json) as Partial<BitgetKoruConfig>;
      const base = defaultBitgetKoruConfig(now());
      return {
        ...base,
        ...parsed,
        fees: { ...base.fees, ...(parsed.fees ?? {}) },
        caps: { ...base.caps, ...(parsed.caps ?? {}) },
        dividendTerms: { ...base.dividendTerms, ...(parsed.dividendTerms ?? {}) },
      };
    };

    const saveConfig = (next: BitgetKoruConfig): BitgetKoruConfig => tx(() => {
      db.prepare(`
        INSERT INTO config(id, revision, json, updated_at) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, json = excluded.json, updated_at = excluded.updated_at
      `).run(next.revision, JSON.stringify(next), next.updatedAt);
      return next;
    });

    const getLedgerState = (): BitgetKoruLedgerState => {
      const row = db.prepare('SELECT json FROM ledger_state WHERE id = 1').get() as { json: string } | undefined;
      if (!row) {
        throw new Error('exdiv-bitget-koru.sqlite 缺少 ledger_state(id=1) 记录，已 fail-closed 拒载');
      }
      const parsed = JSON.parse(row.json) as Partial<BitgetKoruLedgerState>;
      return {
        ...defaultLedgerState(now()),
        ...parsed,
        ledgerBlockedUids: Array.isArray(parsed.ledgerBlockedUids) ? [...parsed.ledgerBlockedUids] : [],
      };
    };

    const saveLedgerState = (next: BitgetKoruLedgerState): BitgetKoruLedgerState => tx(() => {
      saveLedgerRow(next);
      return next;
    });

    const listPoolAccounts = (venue?: BitgetKoruVenue): BitgetKoruPoolAccountRecord[] => {
      const rows = venue
        ? (db.prepare('SELECT json FROM pool_accounts WHERE venue = ? ORDER BY created_at ASC, account_id ASC').all(venue) as { json: string }[])
        : (db.prepare('SELECT json FROM pool_accounts ORDER BY venue ASC, created_at ASC, account_id ASC').all() as { json: string }[]);
      return rows.map(r => JSON.parse(r.json) as BitgetKoruPoolAccountRecord);
    };

    const getPoolAccount = (accountId: string): BitgetKoruPoolAccountRecord | null => {
      const row = db.prepare('SELECT json FROM pool_accounts WHERE account_id = ?').get(accountId) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as BitgetKoruPoolAccountRecord) : null;
    };

    const getPoolAccountByVenueUid = (venue: BitgetKoruVenue, uid: string): BitgetKoruPoolAccountRecord | null => {
      const row = db.prepare('SELECT json FROM pool_accounts WHERE venue = ? AND uid = ?').get(venue, uid) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as BitgetKoruPoolAccountRecord) : null;
    };

    const savePoolAccountRow = (record: BitgetKoruPoolAccountRecord): BitgetKoruPoolAccountRecord => {
      db.prepare(`
        INSERT INTO pool_accounts(account_id, venue, kind, uid, main_uid, label, enabled, max_koru_shares, max_hynix_usd, pos_mode, json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          venue = excluded.venue,
          kind = excluded.kind,
          uid = excluded.uid,
          main_uid = excluded.main_uid,
          label = excluded.label,
          enabled = excluded.enabled,
          max_koru_shares = excluded.max_koru_shares,
          max_hynix_usd = excluded.max_hynix_usd,
          pos_mode = excluded.pos_mode,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(
        record.accountId,
        record.venue,
        record.kind,
        record.uid,
        record.mainUid,
        record.label,
        record.enabled ? 1 : 0,
        record.maxKoruSharesOverride !== null ? String(record.maxKoruSharesOverride) : null,
        record.maxHynixUsdOverride !== null ? String(record.maxHynixUsdOverride) : null,
        record.posMode,
        JSON.stringify(record),
        record.createdAt,
        record.updatedAt,
      );
      // 单号从专户导入或切回专户时，只更新已核清空仓的展示归属，保留历次成交和费用。
      if (record.venue === 'bitget' || record.venue === 'binance') {
        const pos = getAccountPosition(record.venue, record.uid);
        if (pos && (pos.accountId !== record.accountId || pos.accountSource !== record.kind)
          && pos.status === 'flat' && !pos.reductionPending && !hasAnyOwnedQty(pos)
          && !listUnresolvedOrdersByVenueUid(record.venue, record.uid).length) {
          saveAccountPositionRow({ ...pos, accountId: record.accountId, accountSource: record.kind,
            revision: pos.revision + 1, updatedAt: record.updatedAt });
        }
      }
      return record;
    };

    const deletePoolAccount = (accountId: string): boolean => tx(() => {
      const res = db.prepare('DELETE FROM pool_accounts WHERE account_id = ?').run(accountId);
      return Number(res.changes) > 0;
    });

    const listAccountPositions = (venue?: BitgetKoruVenue): BitgetKoruAccountPositionRecord[] => {
      const rows = venue
        ? (db.prepare('SELECT json FROM account_positions WHERE venue = ? ORDER BY uid ASC').all(venue) as { json: string }[])
        : (db.prepare('SELECT json FROM account_positions ORDER BY venue ASC, uid ASC').all() as { json: string }[]);
      return rows.map(r => {
        const parsed = JSON.parse(r.json) as BitgetKoruAccountPositionRecord;
        return { ...parsed, knownPeerOwnedBySymbol: { ...emptyQtyBySymbol(), ...(parsed.knownPeerOwnedBySymbol ?? {}) } };
      });
    };

    const getAccountPosition = (venue: BitgetKoruVenue, uid: string): BitgetKoruAccountPositionRecord | null => {
      const row = db.prepare('SELECT json FROM account_positions WHERE venue = ? AND uid = ?').get(venue, uid) as { json: string } | undefined;
      if (!row) return null;
      const parsed = JSON.parse(row.json) as BitgetKoruAccountPositionRecord;
      return { ...parsed, knownPeerOwnedBySymbol: { ...emptyQtyBySymbol(), ...(parsed.knownPeerOwnedBySymbol ?? {}) } };
    };

    const saveAccountPosition = (record: BitgetKoruAccountPositionRecord): BitgetKoruAccountPositionRecord => tx(() => {
      saveAccountPositionRow(record);
      return record;
    });

    const upsertJob = (job: BitgetKoruJob): void => {
      tx(() => saveJobRow(job));
    };

    const getJob = (id: string): BitgetKoruJob | null => {
      const row = db.prepare('SELECT id, json FROM jobs WHERE id = ?').get(id) as { id: string; json: string } | undefined;
      return row ? hydrateJob(row) : null;
    };

    const listJobs = (limit = 30): BitgetKoruJob[] => {
      const rows = db.prepare('SELECT id, json FROM jobs ORDER BY created_at DESC, id DESC LIMIT ?').all(Math.max(1, Math.min(200, limit))) as { id: string; json: string }[];
      return rows.map(hydrateJob);
    };

    const listActiveJobs = (): BitgetKoruJob[] => {
      const rows = db.prepare("SELECT id, json FROM jobs WHERE status IN ('running', 'attention') ORDER BY created_at DESC").all() as { id: string; json: string }[];
      return rows.map(hydrateJob);
    };

    const persistOrderIntent = (
      job: BitgetKoruJob,
      order: BitgetKoruOrderRecord,
      accountPosition?: BitgetKoruAccountPositionRecord,
      ledgerState?: BitgetKoruLedgerState,
    ): void => {
      tx(() => {
        saveJobRow(job);
        saveOrderRow(order);
        if (accountPosition) saveAccountPositionRow(accountPosition);
        if (ledgerState) saveLedgerRow(ledgerState);
      });
    };

    const recordOrderProgress = (
      order: BitgetKoruOrderRecord,
      job?: BitgetKoruJob,
      accountPosition?: BitgetKoruAccountPositionRecord,
      ledgerState?: BitgetKoruLedgerState,
    ): void => {
      tx(() => {
        saveOrderRow(order);
        if (job) saveJobRow(job);
        if (accountPosition) saveAccountPositionRow(accountPosition);
        if (ledgerState) saveLedgerRow(ledgerState);
      });
    };

    const getOrder = (clOrdId: string): BitgetKoruOrderRecord | null => {
      const row = db.prepare('SELECT json FROM orders WHERE cl_ord_id = ?').get(clOrdId) as { json: string } | undefined;
      return row ? parseOrderRow(row) : null;
    };

    const listUnresolvedOrders = (): BitgetKoruOrderRecord[] => {
      const rows = db.prepare(`SELECT json FROM orders WHERE ${UNRESOLVED_WHERE_SQL} ORDER BY created_at ASC`).all() as { json: string }[];
      return rows.map(parseOrderRow);
    };

    const listUnresolvedOrdersByVenueUid = (venue: BitgetKoruVenue, uid: string): BitgetKoruOrderRecord[] => {
      const rows = db.prepare(`SELECT json FROM orders WHERE venue = ? AND uid = ? AND ${UNRESOLVED_WHERE_SQL} ORDER BY created_at ASC`).all(venue, uid) as { json: string }[];
      return rows.map(parseOrderRow);
    };

    const saveTradeRequestRow = (record: BitgetKoruTradeRequestRecord): void => {
        const existing = db.prepare('SELECT payload_hash, operation, subject FROM trade_requests WHERE request_id = ?').get(record.requestId) as
          | { payload_hash: string; operation: string; subject: string }
          | undefined;
        if (existing) {
          if (existing.payload_hash !== record.payloadHash || existing.operation !== record.operation || existing.subject !== record.subject) {
            throw new BitgetKoruError(409, 'request_id_conflict', '请求编号 requestId 已被用于其他内容或会话');
          }
          return;
        }
        db.prepare(`
          INSERT INTO trade_requests(request_id, operation, subject, payload_hash, state, rejection_code, response_json, reference_kind, reference_id, accepted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.requestId, record.operation, record.subject, record.payloadHash,
          record.state, record.rejectionCode, record.responseJson,
          record.referenceKind, record.referenceId, record.acceptedAt,
        );
    };

    const updateTradeRequestResponse = (requestId: string, responseJson: string): void => {
      tx(() => {
        db.prepare('UPDATE trade_requests SET response_json = ? WHERE request_id = ?').run(responseJson, requestId);
      });
    };

    const getTradeRequest = (
      requestId: string,
      operation?: string,
      subject?: string,
    ): BitgetKoruTradeRequestRecord | null => {
      const row = db.prepare(`
        SELECT request_id, operation, subject, payload_hash, state, rejection_code, response_json, reference_kind, reference_id, accepted_at
        FROM trade_requests WHERE request_id = ?
      `).get(requestId) as {
        request_id: string;
        operation: string;
        subject: string;
        payload_hash: string;
        state: 'accepted' | 'rejected';
        rejection_code: TradeRequestRejectionCode | null;
        response_json: string;
        reference_kind: string;
        reference_id: string;
        accepted_at: number;
      } | undefined;
      if (!row) return null;
      if (operation && row.operation !== operation) return null;
      if (subject !== undefined && (!subject || row.subject !== subject)) return null;
      return {
        requestId: row.request_id,
        operation: row.operation as BitgetKoruOpName,
        subject: row.subject,
        payloadHash: row.payload_hash,
        state: row.state,
        rejectionCode: row.rejection_code,
        responseJson: row.response_json,
        referenceKind: row.reference_kind,
        referenceId: row.reference_id,
        acceptedAt: row.accepted_at,
      };
    };

    const wasAlertSentRecently = (key: string, cooldownMs: number, nowMs: number): boolean => {
      const row = db.prepare('SELECT sent_at FROM alert_dedup WHERE key = ?').get(key) as { sent_at: number } | undefined;
      return row !== undefined && nowMs - row.sent_at < cooldownMs;
    };

    const markAlertSent = (key: string, nowMs: number): void => {
      tx(() => {
        db.prepare('INSERT INTO alert_dedup(key, sent_at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET sent_at = excluded.sent_at').run(key, nowMs);
      });
    };

    return {
      db,
      file,
      transaction: tx,
      getMeta,
      setMeta,
      getConfig,
      saveConfig,
      getLedgerState,
      saveLedgerState,
      listPoolAccounts,
      getPoolAccount,
      getPoolAccountByVenueUid,
      upsertPoolAccount: record => tx(() => savePoolAccountRow(record)),
      acceptAccountImport: (record, replaceId, receipt) => tx(() => {
        if (replaceId && replaceId !== record.accountId) {
          db.prepare('DELETE FROM pool_accounts WHERE account_id = ? AND venue = ?').run(replaceId, record.venue);
        }
        savePoolAccountRow(record);
        saveTradeRequestRow(receipt);
      }),
      deletePoolAccount,
      listAccountPositions,
      getAccountPosition,
      saveAccountPosition,
      clearSettledBarrier: (venue, uid, clOrdId, nowMs, windowMs) => tx(() => {
        // 等待挂单列表期间另一组合约可能已成交。只在当前事务内修改最新屏障。
        const pos = getAccountPosition(venue, uid);
        if (!pos) return;
        let changed = false;
        for (const [key, barrier] of Object.entries(pos.settledOrderBarriers)) {
          if (key !== clOrdId && nowMs - barrier.settledAt <= windowMs) continue;
          delete pos.settledOrderBarriers[key];
          changed = true;
        }
        if (changed) saveAccountPositionRow({ ...pos, updatedAt: nowMs });
      }),
      confirmReductions: positions => tx(() => {
        for (const pos of positions) {
          delete pos.reductionPending;
          pos.revision++;
          pos.updatedAt = now();
          saveAccountPositionRow(pos);
        }
      }),
      acceptJob: (job, receipt, positions, conflictIds = []) => tx(() => {
        for (const id of conflictIds) {
          const order = getOrder(id);
          if (job.action !== 'handoff' || positions.length || !order || order.conflictHandoffId
            || !(order.ownerConflict || order.receiptConflict)) throw new Error('待接管冲突原单已变化');
          saveOrderRow({ ...order, conflictHandoffId: job.id });
        }
        for (const pos of positions) saveAccountPositionRow(pos);
        saveJobRow(job);
        saveTradeRequestRow(receipt);
      }),
      upsertJob,
      getJob,
      listJobs,
      listActiveJobs,
      hasRunningJob: () => Boolean(db.prepare("SELECT 1 FROM jobs WHERE status = 'running' LIMIT 1").get()),
      persistOrderIntent,
      recordOrderProgress,
      getOrder,
      listOrdersForJob,
      performanceOrders() {
        const rows = db.prepare('SELECT json FROM orders ORDER BY rowid DESC LIMIT 5001').all();
        const orders = rows.slice(0, 5000).reverse().map(r => JSON.parse(String(r.json)) as BitgetKoruOrderRecord);
        return { orders, gap: rows.length > 5000 };
      },
      listUnresolvedOrders,
      listUnresolvedOrdersByVenueUid,
      saveTradeRequest: record => tx(() => saveTradeRequestRow(record)),
      updateTradeRequestResponse,
      getTradeRequest,
      wasAlertSentRecently,
      markAlertSent,
      close: () => managed.close(),
    };
  } catch (err) {
    managed.close();
    throw err;
  }
}
