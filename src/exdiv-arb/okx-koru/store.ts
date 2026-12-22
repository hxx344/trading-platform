// OKX 原生 3× EWY Maker + 1× KORU Taker 独立 SQLite 状态库（<dataDir>/exdiv-okx-koru.sqlite）。
// 严格遵循 WAL + synchronous=FULL + BEGIN IMMEDIATE + assertWriter 唯一写者校验 + user_version=2 单事务无损迁移与 fail-closed。
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../../contracts.ts';
import { isZero } from '../../decimal.ts';
import type { TradeRequestRejectionCode } from '../../trade-request.ts';
import { aggregatePositions } from './pricing.ts';
import {
  OKX_KORU_DB_FILE,
  OKX_KORU_SCHEMA_VERSION,
  defaultOkxKoruConfig,
  type OkxKoruAccountPositionRecord,
  type OkxKoruAccountSource,
  type OkxKoruConfig,
  type OkxKoruJob,
  type OkxKoruOrderRecord,
  type OkxKoruPoolAccountKind,
  type OkxKoruPoolAccountRecord,
  type OkxKoruPosition,
  type OkxKoruPositionStatus,
  type OkxKoruRebalanceState,
  type OkxKoruSettledBarrier,
  type OkxKoruTradeRequestRecord,
  type OkxPosMode,
} from './types.ts';

const MAX_PENDING_ALERTS = 64;
const POOL_REVISION_META_KEY = 'pool_revision';

const POOL_ACCOUNTS_DDL = `
  CREATE TABLE IF NOT EXISTS pool_accounts (
    account_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    uid TEXT NOT NULL UNIQUE,
    main_uid TEXT,
    label TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    max_ewy_shares TEXT,
    max_koru_shares TEXT,
    pos_mode TEXT,
    json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const ACCOUNT_POSITIONS_DDL = `
  CREATE TABLE IF NOT EXISTS account_positions (
    uid TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    account_source TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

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
  ledgerBlockedUids?: string[];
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
    autoFailNyDate: null,
    autoFailCount: 0,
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
    ledgerBlockedUids: [],
    updatedAt: nowMs,
  };
}

export function defaultOkxKoruAccountPositionRecord(
  uid: string,
  accountId: string,
  accountSource: OkxKoruAccountSource,
  nowMs: number = Date.now(),
): OkxKoruAccountPositionRecord {
  return {
    uid,
    accountId,
    accountSource,
    position: defaultOkxKoruPosition(nowMs),
    rebalanceState: defaultOkxKoruRebalanceState(),
    settledOrderBarriers: {},
    updatedAt: nowMs,
  };
}

function defaultMigratedAccountId(source: OkxKoruAccountSource): string {
  if (source === 'native') return 'slot-native';
  if (source === 'oil') return 'slot-oil';
  return 'dedicated';
}

function defaultMigratedAccountLabel(source: OkxKoruAccountSource): string {
  if (source === 'native') return '复用交易账户（native OKX）';
  if (source === 'oil') return '复用托管全仓（oil OKX）';
  return '专用全仓账户';
}

function parseAccountSource(value: unknown): OkxKoruAccountSource {
  if (value === 'native' || value === 'oil' || value === 'dedicated') return value;
  return 'dedicated';
}

function parsePosMode(value: unknown): OkxPosMode | null {
  if (value === 'one-way' || value === 'hedge') return value;
  return null;
}

function parsePositionStatus(value: unknown): OkxKoruPositionStatus {
  if (value === 'open' || value === 'attention' || value === 'flat') return value;
  return 'flat';
}

function parseOptionalNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export interface OkxKoruStore {
  readonly db: DatabaseSync;
  transaction<T>(fn: () => T): T;
  getConfig(): OkxKoruConfig;
  saveConfig(next: OkxKoruConfig): OkxKoruConfig;
  getLedgerState(): OkxKoruLedgerState;
  saveLedgerState(next: OkxKoruLedgerState, expectedRevision?: number): OkxKoruLedgerState;
  getPoolRevision(): number;
  listPoolAccounts(): OkxKoruPoolAccountRecord[];
  getPoolAccount(accountId: string): OkxKoruPoolAccountRecord | null;
  getPoolAccountByUid(uid: string): OkxKoruPoolAccountRecord | null;
  upsertPoolAccount(
    record: OkxKoruPoolAccountRecord,
    opts?: { bumpRevision?: boolean; expectedPoolRevision?: number },
  ): { record: OkxKoruPoolAccountRecord; poolRevision: number };
  deletePoolAccount(
    accountId: string,
    opts?: { expectedPoolRevision?: number },
  ): { deleted: boolean; poolRevision: number };
  listAccountPositions(): OkxKoruAccountPositionRecord[];
  getAccountPosition(uid: string): OkxKoruAccountPositionRecord | null;
  saveAccountPosition(
    record: OkxKoruAccountPositionRecord,
    expectedPositionRevision?: number,
  ): OkxKoruAccountPositionRecord;
  putAccountSettledBarrier(uid: string, barrier: OkxKoruSettledBarrier): void;
  deleteAccountSettledBarrier(uid: string, clOrdId: string): void;
  getAccountSettledBarriers(uid: string): OkxKoruSettledBarrier[];
  listAllSettledBarriers(): OkxKoruSettledBarrier[];
  persistOrderIntent(
    job: OkxKoruJob,
    order: OkxKoruOrderRecord,
    ledgerState?: OkxKoruLedgerState,
    accountPosition?: OkxKoruAccountPositionRecord,
  ): void;
  recordOrderProgress(
    order: OkxKoruOrderRecord,
    job?: OkxKoruJob,
    ledgerState?: OkxKoruLedgerState,
    accountPosition?: OkxKoruAccountPositionRecord,
  ): void;
  getOrder(clOrdId: string): OkxKoruOrderRecord | null;
  listOrdersForJob(jobId: string): OkxKoruOrderRecord[];
  listUnresolvedOrders(): OkxKoruOrderRecord[];
  listUnresolvedOrdersByUid(uid: string): OkxKoruOrderRecord[];
  listUnresolvedOrderUids(): string[];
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
    if (version < 0 || version > OKX_KORU_SCHEMA_VERSION) {
      throw new Error(
        `${OKX_KORU_DB_FILE} 数据库版本 ${version} 高于当前程序支持的版本 ${OKX_KORU_SCHEMA_VERSION}，拒绝打开（fail-closed）`,
      );
    }

    if (version === 0) {
      assertWriter?.();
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
            uid TEXT NOT NULL DEFAULT '',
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
          CREATE INDEX IF NOT EXISTS idx_okx_koru_orders_uid_status ON orders(uid, status);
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
          ${POOL_ACCOUNTS_DDL}
          ${ACCOUNT_POSITIONS_DDL}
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
        db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(POOL_REVISION_META_KEY, '0');
        db.exec(`PRAGMA user_version = ${OKX_KORU_SCHEMA_VERSION};`);
        assertWriter?.();
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    } else if (version === 1) {
      // v1 -> v2 单事务无损迁移
      assertWriter?.();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
          ${POOL_ACCOUNTS_DDL}
          ${ACCOUNT_POSITIONS_DDL}
        `);
        const orderCols = db.prepare('PRAGMA table_info(orders)').all() as { name: string }[];
        if (!orderCols.some(col => col.name === 'uid')) {
          db.exec("ALTER TABLE orders ADD COLUMN uid TEXT NOT NULL DEFAULT ''");
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_okx_koru_orders_uid_status ON orders(uid, status)');
        db.exec(`
          UPDATE orders
          SET uid = COALESCE((SELECT binding_uid FROM jobs WHERE jobs.id = orders.job_id), '')
          WHERE uid = ''
        `);

        const ts = now();
        const ledgerRow = db.prepare('SELECT revision, json, updated_at FROM ledger_state WHERE id = 1').get() as {
          revision: number;
          json: string;
          updated_at: number;
        } | undefined;
        if (ledgerRow) {
          const defLedger = defaultOkxKoruLedgerState(ts);
          const parsedLedger = JSON.parse(ledgerRow.json) as Partial<OkxKoruLedgerState>;
          const mergedPos: OkxKoruPosition = {
            ...defLedger.position,
            ...(parsedLedger.position ?? {}),
          };
          const bindingUid = typeof mergedPos.bindingUid === 'string' && mergedPos.bindingUid.trim().length > 0
            ? mergedPos.bindingUid.trim()
            : null;
          if (bindingUid !== null) {
            const accountSource = parseAccountSource(mergedPos.accountSource);
            const accountId = defaultMigratedAccountId(accountSource);
            const migratedRebalance: OkxKoruRebalanceState = {
              ...defaultOkxKoruRebalanceState(),
              ...(parsedLedger.rebalanceState ?? {}),
            };
            const rawBarriers = parsedLedger.settledOrderBarriers && typeof parsedLedger.settledOrderBarriers === 'object'
              ? parsedLedger.settledOrderBarriers
              : {};
            const migratedBarriers: Record<string, OkxKoruSettledBarrier> = {};
            for (const [clOrdId, barrier] of Object.entries(rawBarriers)) {
              if (!barrier || typeof barrier !== 'object') continue;
              migratedBarriers[clOrdId] = {
                ...barrier,
                bindingUid: barrier.bindingUid || bindingUid,
                accountId: barrier.accountId || accountId,
              };
            }
            const posUpdatedAt = typeof mergedPos.updatedAt === 'number' && Number.isFinite(mergedPos.updatedAt)
              ? mergedPos.updatedAt
              : (typeof ledgerRow.updated_at === 'number' ? ledgerRow.updated_at : ts);
            const normalizedPos: OkxKoruPosition = {
              ...mergedPos,
              bindingUid,
              accountSource,
              status: parsePositionStatus(mergedPos.status),
              posMode: parsePosMode(mergedPos.posMode),
              revision: Number.isSafeInteger(mergedPos.revision) && mergedPos.revision >= 0 ? mergedPos.revision : 0,
              updatedAt: posUpdatedAt,
            };
            const accountPosRecord: OkxKoruAccountPositionRecord = {
              uid: bindingUid,
              accountId,
              accountSource,
              position: normalizedPos,
              rebalanceState: migratedRebalance,
              settledOrderBarriers: migratedBarriers,
              updatedAt: posUpdatedAt,
            };
            db.prepare(`
              INSERT OR IGNORE INTO account_positions (uid, account_id, account_source, status, revision, json, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
              accountPosRecord.uid,
              accountPosRecord.accountId,
              accountPosRecord.accountSource,
              accountPosRecord.position.status,
              accountPosRecord.position.revision,
              JSON.stringify(accountPosRecord),
              accountPosRecord.updatedAt,
            );

            // 同步补齐 ledger_state(id=1) 镜像内 barrier 的 bindingUid（不改变原有 revision / updated_at）
            if (Object.keys(migratedBarriers).length > 0) {
              const patchedLedger: OkxKoruLedgerState = {
                revision: Number.isSafeInteger(ledgerRow.revision) ? ledgerRow.revision : (parsedLedger.revision ?? defLedger.revision),
                position: normalizedPos,
                rebalanceState: migratedRebalance,
                settledOrderBarriers: migratedBarriers,
                pendingAlertHandoffs: Array.isArray(parsedLedger.pendingAlertHandoffs)
                  ? parsedLedger.pendingAlertHandoffs.map(item => ({ ...item }))
                  : [],
                ledgerBlocked: parsedLedger.ledgerBlocked === true,
                ledgerBlockReason: typeof parsedLedger.ledgerBlockReason === 'string' ? parsedLedger.ledgerBlockReason : null,
                ledgerBlockedUids: Array.isArray(parsedLedger.ledgerBlockedUids)
                  ? [...new Set(parsedLedger.ledgerBlockedUids.filter((u): u is string => typeof u === 'string' && u.trim().length > 0))]
                  : (parsedLedger.ledgerBlocked === true ? [bindingUid] : []),
                updatedAt: typeof parsedLedger.updatedAt === 'number' ? parsedLedger.updatedAt : ledgerRow.updated_at,
              };
              db.prepare('UPDATE ledger_state SET json = ? WHERE id = 1').run(JSON.stringify(patchedLedger));
            }

            // 若 pool_accounts 中尚无该 UID，自动插入对应默认槽位记录（零密钥）
            const existingPool = db.prepare('SELECT account_id FROM pool_accounts WHERE uid = ?').get(bindingUid) as {
              account_id: string;
            } | undefined;
            if (!existingPool) {
              const poolRec: OkxKoruPoolAccountRecord = {
                accountId,
                kind: accountSource,
                uid: bindingUid,
                mainUid: null,
                label: defaultMigratedAccountLabel(accountSource),
                enabled: true,
                maxEwySharesOverride: null,
                maxKoruSharesOverride: null,
                posMode: normalizedPos.posMode,
                createdAt: ts,
                updatedAt: ts,
              };
              db.prepare(`
                INSERT OR IGNORE INTO pool_accounts (
                  account_id, kind, uid, main_uid, label, enabled,
                  max_ewy_shares, max_koru_shares, pos_mode, json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                poolRec.accountId,
                poolRec.kind,
                poolRec.uid,
                poolRec.mainUid,
                poolRec.label,
                1,
                null,
                null,
                poolRec.posMode,
                JSON.stringify(poolRec),
                poolRec.createdAt,
                poolRec.updatedAt,
              );
            }
          }
        }

        db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(POOL_REVISION_META_KEY, '0');
        db.exec(`PRAGMA user_version = ${OKX_KORU_SCHEMA_VERSION};`);
        assertWriter?.();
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

  function readPoolRevisionRaw(): number {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(POOL_REVISION_META_KEY) as { value?: unknown } | undefined;
    if (!row || typeof row.value !== 'string') return 0;
    const parsed = Number(row.value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  function writePoolRevisionRaw(nextRev: number): void {
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(POOL_REVISION_META_KEY, String(nextRev));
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
    const mergedPos = { ...def.position, ...(parsed.position ?? {}) };
    const parsedBlockedUids = Array.isArray(parsed.ledgerBlockedUids)
      ? [...new Set(parsed.ledgerBlockedUids.filter((u): u is string => typeof u === 'string' && u.trim().length > 0))]
      : null;
    const legacyBlockedFallback = parsed.ledgerBlocked === true
      ? (
        mergedPos.bindingUid
        && (
          mergedPos.status !== 'flat'
          || !isZero(mergedPos.ewyQty)
          || !isZero(mergedPos.koruQty)
        )
          ? [mergedPos.bindingUid]
          : ['*']
      )
      : [];
    return {
      revision: Number.isSafeInteger(row.revision) ? row.revision : (parsed.revision ?? def.revision),
      position: mergedPos,
      rebalanceState: { ...def.rebalanceState, ...(parsed.rebalanceState ?? {}) },
      settledOrderBarriers: parsed.settledOrderBarriers && typeof parsed.settledOrderBarriers === 'object'
        ? { ...parsed.settledOrderBarriers }
        : {},
      pendingAlertHandoffs: Array.isArray(parsed.pendingAlertHandoffs)
        ? parsed.pendingAlertHandoffs.map(item => ({ ...item }))
        : [],
      ledgerBlocked: parsed.ledgerBlocked === true,
      ledgerBlockReason: typeof parsed.ledgerBlockReason === 'string' ? parsed.ledgerBlockReason : null,
      ledgerBlockedUids: parsedBlockedUids ?? legacyBlockedFallback,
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

  function parsePoolAccountRow(row: Record<string, unknown>): OkxKoruPoolAccountRecord {
    const rawJson = typeof row.json === 'string' ? row.json : '';
    const parsed = rawJson ? (JSON.parse(rawJson) as Partial<OkxKoruPoolAccountRecord>) : {};
    const kind: OkxKoruPoolAccountKind = parseAccountSource(row.kind);
    return {
      accountId: String(row.account_id),
      kind,
      uid: String(row.uid),
      mainUid: typeof row.main_uid === 'string' && row.main_uid.length > 0 ? row.main_uid : null,
      label: String(row.label),
      enabled: Number(row.enabled) !== 0,
      maxEwySharesOverride: parseOptionalNumber(row.max_ewy_shares),
      maxKoruSharesOverride: parseOptionalNumber(row.max_koru_shares),
      posMode: parsePosMode(row.pos_mode) ?? parsePosMode(parsed.posMode),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  function parseAccountPositionRow(row: Record<string, unknown>): OkxKoruAccountPositionRecord {
    const updatedAt = Number(row.updated_at);
    const accountSource = parseAccountSource(row.account_source);
    const def = defaultOkxKoruAccountPositionRecord(String(row.uid), String(row.account_id), accountSource, updatedAt);
    const rawJson = typeof row.json === 'string' ? row.json : '';
    const parsed = rawJson ? (JSON.parse(rawJson) as Partial<OkxKoruAccountPositionRecord>) : {};
    const parsedPos: Partial<OkxKoruPosition> = parsed.position ?? {};
    const rowRev = Number(row.revision);
    const revision = Number.isSafeInteger(rowRev) && rowRev >= 0
      ? rowRev
      : (typeof parsedPos.revision === 'number' && Number.isSafeInteger(parsedPos.revision)
        ? parsedPos.revision
        : def.position.revision);
    const status = parsePositionStatus(typeof row.status === 'string' && row.status ? row.status : parsedPos.status);
    const rawBarriers = parsed.settledOrderBarriers && typeof parsed.settledOrderBarriers === 'object'
      ? parsed.settledOrderBarriers
      : {};
    const barriers: Record<string, OkxKoruSettledBarrier> = {};
    for (const [clOrdId, barrier] of Object.entries(rawBarriers)) {
      if (!barrier || typeof barrier !== 'object') continue;
      barriers[clOrdId] = { ...barrier };
    }
    return {
      uid: String(row.uid),
      accountId: String(row.account_id),
      accountSource,
      position: {
        ...def.position,
        ...parsedPos,
        status,
        revision,
        posMode: parsePosMode(parsedPos.posMode),
      },
      rebalanceState: {
        ...def.rebalanceState,
        ...(parsed.rebalanceState ?? {}),
      },
      settledOrderBarriers: barriers,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : updatedAt,
    };
  }

  function readAllAccountPositionsRaw(): OkxKoruAccountPositionRecord[] {
    const rows = db.prepare(
      'SELECT uid, account_id, account_source, status, revision, json, updated_at FROM account_positions ORDER BY account_id ASC, uid ASC',
    ).all() as Record<string, unknown>[];
    return rows.map(parseAccountPositionRow);
  }

  function readAccountPositionRaw(uid: string): OkxKoruAccountPositionRecord | null {
    const row = db.prepare(
      'SELECT uid, account_id, account_source, status, revision, json, updated_at FROM account_positions WHERE uid = ?',
    ).get(uid) as Record<string, unknown> | undefined;
    return row ? parseAccountPositionRow(row) : null;
  }

  function mergeAllBarriersFromAccounts(
    allAccountPositions: readonly OkxKoruAccountPositionRecord[],
    curLedgerBarriers: Record<string, OkxKoruSettledBarrier>,
    deletedClOrdId?: string,
  ): Record<string, OkxKoruSettledBarrier> {
    const knownUids = new Set<string>();
    const merged: Record<string, OkxKoruSettledBarrier> = {};
    for (const rec of allAccountPositions) {
      knownUids.add(rec.uid);
      for (const [clOrdId, barrier] of Object.entries(rec.settledOrderBarriers)) {
        merged[clOrdId] = {
          ...barrier,
          bindingUid: barrier.bindingUid || rec.uid,
          accountId: barrier.accountId || rec.accountId,
        };
      }
    }
    // 保留尚未关联到 account_positions 的一期兼容屏障（但排除本次显式删除的 clOrdId）
    for (const [clOrdId, barrier] of Object.entries(curLedgerBarriers)) {
      if (clOrdId === deletedClOrdId) continue;
      if (Object.hasOwn(merged, clOrdId)) continue;
      if (!barrier.bindingUid || !knownUids.has(barrier.bindingUid)) {
        merged[clOrdId] = { ...barrier };
      }
    }
    return merged;
  }

  function syncLedgerStateMirrorRaw(
    updatedAt: number,
    opts?: { bumpPositionRevision?: boolean; preferredRebalanceState?: OkxKoruRebalanceState; deletedClOrdId?: string },
  ): void {
    const allAccountPositions = readAllAccountPositionsRaw();
    const curLedger = readLedgerState();
    const mergedBarriers = mergeAllBarriersFromAccounts(
      allAccountPositions,
      curLedger.settledOrderBarriers,
      opts?.deletedClOrdId,
    );

    if (opts?.bumpPositionRevision === false) {
      writeLedgerStateRaw({
        ...curLedger,
        settledOrderBarriers: mergedBarriers,
        updatedAt,
      });
      return;
    }

    const aggregated = aggregatePositions(allAccountPositions, updatedAt);
    aggregated.revision = Math.max(curLedger.position.revision + 1, aggregated.revision);

    let latestRebalance = curLedger.rebalanceState;
    let bestRunAt = curLedger.rebalanceState.lastRunAt ?? -1;
    for (const rec of allAccountPositions) {
      const runAt = rec.rebalanceState.lastRunAt ?? -1;
      if (runAt > bestRunAt) {
        bestRunAt = runAt;
        latestRebalance = { ...rec.rebalanceState };
      }
    }
    if (opts?.preferredRebalanceState) {
      const prefRunAt = opts.preferredRebalanceState.lastRunAt ?? -1;
      if (prefRunAt >= bestRunAt && (prefRunAt >= 0 || opts.preferredRebalanceState.lastOutcome !== null)) {
        latestRebalance = { ...opts.preferredRebalanceState };
      }
    }

    writeLedgerStateRaw({
      ...curLedger,
      position: aggregated,
      rebalanceState: latestRebalance,
      settledOrderBarriers: mergedBarriers,
      updatedAt,
    });
  }

  function saveAccountPositionRaw(
    record: OkxKoruAccountPositionRecord,
    expectedPositionRevision?: number,
  ): OkxKoruAccountPositionRecord {
    const uid = typeof record.uid === 'string' ? record.uid.trim() : '';
    if (!uid) {
      throw new ContractError(400, 'invalid_value', 'account_positions.uid 不能为空');
    }
    const existingRow = db.prepare('SELECT revision FROM account_positions WHERE uid = ?').get(uid) as {
      revision: number;
    } | undefined;

    if (expectedPositionRevision !== undefined) {
      const actualRev = existingRow?.revision ?? 0;
      if (actualRev !== expectedPositionRevision) {
        throw new ContractError(
          409,
          'position_revision_conflict',
          `account_positions 乐观锁冲突（账户 ${record.accountId}，期望版本 ${expectedPositionRevision}，当前 ${actualRev}）`,
        );
      }
    }

    const baseRev = existingRow?.revision ?? 0;
    const inputRev = Number.isSafeInteger(record.position.revision) && record.position.revision >= 0
      ? record.position.revision
      : 0;
    const nextRev = Math.max(baseRev + 1, inputRev);
    const updatedAt = record.updatedAt || now();

    const normalizedBarriers: Record<string, OkxKoruSettledBarrier> = {};
    for (const [clOrdId, barrier] of Object.entries(record.settledOrderBarriers ?? {})) {
      if (!barrier || typeof barrier !== 'object') continue;
      normalizedBarriers[clOrdId] = {
        ...barrier,
        bindingUid: barrier.bindingUid || uid,
        accountId: barrier.accountId || record.accountId,
      };
    }

    const stored: OkxKoruAccountPositionRecord = {
      uid,
      accountId: record.accountId,
      accountSource: record.accountSource,
      position: {
        ...record.position,
        revision: nextRev,
        updatedAt: record.position.updatedAt || updatedAt,
      },
      rebalanceState: { ...record.rebalanceState },
      settledOrderBarriers: normalizedBarriers,
      updatedAt,
    };

    if (existingRow !== undefined && expectedPositionRevision !== undefined) {
      const res = db.prepare(`
        UPDATE account_positions
        SET account_id = ?, account_source = ?, status = ?, revision = ?, json = ?, updated_at = ?
        WHERE uid = ? AND revision = ?
      `).run(
        stored.accountId,
        stored.accountSource,
        stored.position.status,
        nextRev,
        JSON.stringify(stored),
        updatedAt,
        uid,
        expectedPositionRevision,
      );
      if (Number(res.changes) !== 1) {
        throw new ContractError(
          409,
          'position_revision_conflict',
          `account_positions 乐观锁冲突（账户 ${record.accountId}，期望版本 ${expectedPositionRevision}）`,
        );
      }
    } else {
      db.prepare(`
        INSERT INTO account_positions (uid, account_id, account_source, status, revision, json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(uid) DO UPDATE SET
          account_id = excluded.account_id,
          account_source = excluded.account_source,
          status = excluded.status,
          revision = excluded.revision,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(
        stored.uid,
        stored.accountId,
        stored.accountSource,
        stored.position.status,
        nextRev,
        JSON.stringify(stored),
        updatedAt,
      );
    }

    syncLedgerStateMirrorRaw(updatedAt, {
      bumpPositionRevision: true,
      preferredRebalanceState: stored.rebalanceState,
    });

    return stored;
  }

  function writeAccountBarriersOnlyRaw(record: OkxKoruAccountPositionRecord): void {
    db.prepare(`
      INSERT INTO account_positions (uid, account_id, account_source, status, revision, json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET
        json = excluded.json,
        updated_at = excluded.updated_at
    `).run(
      record.uid,
      record.accountId,
      record.accountSource,
      record.position.status,
      record.position.revision,
      JSON.stringify(record),
      record.updatedAt,
    );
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
    const uid = typeof order.bindingUid === 'string' ? order.bindingUid : '';
    db.prepare(`
      INSERT INTO orders (cl_ord_id, job_id, uid, batch_index, role, inst_id, remote_ord_id, status, json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cl_ord_id) DO UPDATE SET
        uid = CASE WHEN excluded.uid <> '' THEN excluded.uid ELSE orders.uid END,
        remote_ord_id = excluded.remote_ord_id,
        status = excluded.status,
        json = excluded.json,
        updated_at = excluded.updated_at
    `).run(
      order.clOrdId,
      order.jobId,
      uid,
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

  function parseOrderRow(json: string, fallbackUid?: string): OkxKoruOrderRecord {
    const parsed = JSON.parse(json) as OkxKoruOrderRecord;
    const isTerminalBooked = parsed.status === 'filled' || parsed.status === 'canceled' || parsed.status === 'expired';
    const effectiveUid = (typeof parsed.bindingUid === 'string' && parsed.bindingUid.length > 0)
      ? parsed.bindingUid
      : (typeof fallbackUid === 'string' && fallbackUid.length > 0 ? fallbackUid : undefined);
    return {
      ...parsed,
      ...(effectiveUid !== undefined ? { bindingUid: effectiveUid } : {}),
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
      `SELECT job_id, uid, json FROM orders WHERE job_id IN (${placeholders}) ORDER BY batch_index ASC, created_at ASC, rowid ASC`,
    ).all(...jobIds) as { job_id: string; uid: string; json: string }[];
    for (const row of rows) {
      const bucket = map.get(row.job_id) ?? [];
      bucket.push(parseOrderRow(row.json, row.uid));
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
    getPoolRevision() {
      return readPoolRevisionRaw();
    },
    listPoolAccounts() {
      const rows = db.prepare(`
        SELECT account_id, kind, uid, main_uid, label, enabled,
               max_ewy_shares, max_koru_shares, pos_mode, json, created_at, updated_at
        FROM pool_accounts
        ORDER BY created_at ASC, account_id ASC
      `).all() as Record<string, unknown>[];
      return rows.map(parsePoolAccountRow);
    },
    getPoolAccount(accountId) {
      const row = db.prepare(`
        SELECT account_id, kind, uid, main_uid, label, enabled,
               max_ewy_shares, max_koru_shares, pos_mode, json, created_at, updated_at
        FROM pool_accounts
        WHERE account_id = ?
      `).get(accountId) as Record<string, unknown> | undefined;
      return row ? parsePoolAccountRow(row) : null;
    },
    getPoolAccountByUid(uid) {
      const row = db.prepare(`
        SELECT account_id, kind, uid, main_uid, label, enabled,
               max_ewy_shares, max_koru_shares, pos_mode, json, created_at, updated_at
        FROM pool_accounts
        WHERE uid = ?
      `).get(uid) as Record<string, unknown> | undefined;
      return row ? parsePoolAccountRow(row) : null;
    },
    upsertPoolAccount(record, opts) {
      return transaction(() => {
        const accountId = typeof record.accountId === 'string' ? record.accountId.trim() : '';
        const uid = typeof record.uid === 'string' ? record.uid.trim() : '';
        if (!accountId || !uid) {
          throw new ContractError(400, 'invalid_value', 'pool_accounts 缺少有效的 accountId 或 uid');
        }
        const curRev = readPoolRevisionRaw();
        if (opts?.expectedPoolRevision !== undefined && curRev !== opts.expectedPoolRevision) {
          throw new ContractError(
            409,
            'pool_revision_conflict',
            `账户池版本冲突（期望 ${opts.expectedPoolRevision}，当前 ${curRev}），请刷新后重试`,
          );
        }
        const uidOwner = db.prepare('SELECT account_id FROM pool_accounts WHERE uid = ?').get(uid) as {
          account_id: string;
        } | undefined;
        if (uidOwner && uidOwner.account_id !== accountId) {
          throw new ContractError(
            409,
            'duplicate_uid',
            `该 OKX UID 已被池账户 ${uidOwner.account_id} 占用，严禁重复添加同一真实账户`,
          );
        }

        const existing = db.prepare('SELECT created_at FROM pool_accounts WHERE account_id = ?').get(accountId) as {
          created_at: number;
        } | undefined;
        const ts = now();
        const clean: OkxKoruPoolAccountRecord = {
          accountId,
          kind: parseAccountSource(record.kind),
          uid,
          mainUid: typeof record.mainUid === 'string' && record.mainUid.length > 0 ? record.mainUid : null,
          label: record.label,
          enabled: Boolean(record.enabled),
          maxEwySharesOverride: record.maxEwySharesOverride ?? null,
          maxKoruSharesOverride: record.maxKoruSharesOverride ?? null,
          posMode: parsePosMode(record.posMode),
          createdAt: existing ? Number(existing.created_at) : (record.createdAt || ts),
          updatedAt: record.updatedAt || ts,
        };

        db.prepare(`
          INSERT INTO pool_accounts (
            account_id, kind, uid, main_uid, label, enabled,
            max_ewy_shares, max_koru_shares, pos_mode, json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(account_id) DO UPDATE SET
            kind = excluded.kind,
            uid = excluded.uid,
            main_uid = excluded.main_uid,
            label = excluded.label,
            enabled = excluded.enabled,
            max_ewy_shares = excluded.max_ewy_shares,
            max_koru_shares = excluded.max_koru_shares,
            pos_mode = excluded.pos_mode,
            json = excluded.json,
            updated_at = excluded.updated_at
        `).run(
          clean.accountId,
          clean.kind,
          clean.uid,
          clean.mainUid,
          clean.label,
          clean.enabled ? 1 : 0,
          clean.maxEwySharesOverride === null ? null : String(clean.maxEwySharesOverride),
          clean.maxKoruSharesOverride === null ? null : String(clean.maxKoruSharesOverride),
          clean.posMode,
          JSON.stringify(clean),
          clean.createdAt,
          clean.updatedAt,
        );

        const shouldBump = opts?.bumpRevision !== false;
        const nextRev = shouldBump ? curRev + 1 : curRev;
        if (shouldBump) {
          writePoolRevisionRaw(nextRev);
        }
        return { record: clean, poolRevision: nextRev };
      });
    },
    deletePoolAccount(accountId, opts) {
      return transaction(() => {
        const curRev = readPoolRevisionRaw();
        if (opts?.expectedPoolRevision !== undefined && curRev !== opts.expectedPoolRevision) {
          throw new ContractError(
            409,
            'pool_revision_conflict',
            `账户池版本冲突（期望 ${opts.expectedPoolRevision}，当前 ${curRev}），请刷新后重试`,
          );
        }
        const res = db.prepare('DELETE FROM pool_accounts WHERE account_id = ?').run(accountId);
        const deleted = Number(res.changes) > 0;
        if (!deleted) {
          return { deleted: false, poolRevision: curRev };
        }
        const nextRev = curRev + 1;
        writePoolRevisionRaw(nextRev);
        return { deleted: true, poolRevision: nextRev };
      });
    },
    listAccountPositions() {
      return readAllAccountPositionsRaw();
    },
    getAccountPosition(uid) {
      return readAccountPositionRaw(uid);
    },
    saveAccountPosition(record, expectedPositionRevision) {
      return transaction(() => saveAccountPositionRaw(record, expectedPositionRevision));
    },
    putAccountSettledBarrier(uid, barrier) {
      transaction(() => {
        const cleanUid = typeof uid === 'string' ? uid.trim() : '';
        if (!cleanUid) {
          throw new ContractError(400, 'invalid_value', 'settled barrier uid 不能为空');
        }
        const ts = now();
        let rec = readAccountPositionRaw(cleanUid);
        if (!rec) {
          const poolRow = db.prepare('SELECT account_id, kind FROM pool_accounts WHERE uid = ?').get(cleanUid) as {
            account_id: string;
            kind: string;
          } | undefined;
          const accountId = poolRow?.account_id ?? barrier.accountId ?? 'dedicated';
          const accountSource = poolRow
            ? parseAccountSource(poolRow.kind)
            : accountId === 'slot-native'
              ? 'native'
              : accountId === 'slot-oil'
                ? 'oil'
                : 'dedicated';
          rec = defaultOkxKoruAccountPositionRecord(cleanUid, accountId, accountSource, ts);
        }
        rec.settledOrderBarriers[barrier.clOrdId] = {
          ...barrier,
          bindingUid: barrier.bindingUid || cleanUid,
          accountId: barrier.accountId || rec.accountId,
        };
        rec.updatedAt = ts;
        writeAccountBarriersOnlyRaw(rec);
        syncLedgerStateMirrorRaw(ts, { bumpPositionRevision: false });
      });
    },
    deleteAccountSettledBarrier(uid, clOrdId) {
      transaction(() => {
        const cleanUid = typeof uid === 'string' ? uid.trim() : '';
        if (!cleanUid) return;
        const ts = now();
        const rec = readAccountPositionRaw(cleanUid);
        let changed = false;
        if (rec && Object.hasOwn(rec.settledOrderBarriers, clOrdId)) {
          delete rec.settledOrderBarriers[clOrdId];
          rec.updatedAt = ts;
          writeAccountBarriersOnlyRaw(rec);
          changed = true;
        }
        const curLedger = readLedgerState();
        if (changed || Object.hasOwn(curLedger.settledOrderBarriers, clOrdId)) {
          syncLedgerStateMirrorRaw(ts, { bumpPositionRevision: false, deletedClOrdId: clOrdId });
        }
      });
    },
    getAccountSettledBarriers(uid) {
      const rec = readAccountPositionRaw(uid);
      if (rec) return Object.values(rec.settledOrderBarriers);
      return Object.values(readLedgerState().settledOrderBarriers).filter(b => b.bindingUid === uid);
    },
    listAllSettledBarriers() {
      const allPositions = readAllAccountPositionsRaw();
      const curLedger = readLedgerState();
      return Object.values(mergeAllBarriersFromAccounts(allPositions, curLedger.settledOrderBarriers));
    },
    persistOrderIntent(job, order, ledgerState, accountPosition) {
      transaction(() => {
        upsertJobRaw(job);
        upsertOrderRaw(order);
        if (ledgerState) writeLedgerStateRaw(ledgerState);
        if (accountPosition) saveAccountPositionRaw(accountPosition);
      });
    },
    recordOrderProgress(order, job, ledgerState, accountPosition) {
      transaction(() => {
        if (job) upsertJobRaw(job);
        upsertOrderRaw(order);
        if (ledgerState) writeLedgerStateRaw(ledgerState);
        if (accountPosition) saveAccountPositionRaw(accountPosition);
      });
    },
    getOrder(clOrdId) {
      const row = db.prepare('SELECT uid, json FROM orders WHERE cl_ord_id = ?').get(clOrdId) as {
        uid: string;
        json: string;
      } | undefined;
      return row ? parseOrderRow(row.json, row.uid) : null;
    },
    listOrdersForJob(jobId) {
      const rows = db.prepare(
        'SELECT uid, json FROM orders WHERE job_id = ? ORDER BY batch_index ASC, created_at ASC, rowid ASC',
      ).all(jobId) as { uid: string; json: string }[];
      return rows.map(r => parseOrderRow(r.json, r.uid));
    },
    listUnresolvedOrders() {
      const rows = db.prepare(
        "SELECT uid, json FROM orders WHERE status IN ('prepared', 'sending', 'working', 'partially_filled', 'canceling', 'uncertain') ORDER BY created_at ASC, rowid ASC",
      ).all() as { uid: string; json: string }[];
      return rows.map(r => parseOrderRow(r.json, r.uid));
    },
    listUnresolvedOrdersByUid(uid) {
      const rows = db.prepare(
        "SELECT uid, json FROM orders WHERE uid = ? AND status IN ('prepared', 'sending', 'working', 'partially_filled', 'canceling', 'uncertain') ORDER BY created_at ASC, rowid ASC",
      ).all(uid) as { uid: string; json: string }[];
      return rows.map(r => parseOrderRow(r.json, r.uid));
    },
    listUnresolvedOrderUids() {
      const rows = db.prepare(
        "SELECT DISTINCT uid FROM orders WHERE uid <> '' AND status IN ('prepared', 'sending', 'working', 'partially_filled', 'canceling', 'uncertain') ORDER BY uid ASC",
      ).all() as { uid: string }[];
      return rows.map(r => r.uid);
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
        const ts = now();
        if (typeof barrier.bindingUid === 'string' && barrier.bindingUid.trim().length > 0) {
          const uid = barrier.bindingUid.trim();
          const rec = readAccountPositionRaw(uid);
          if (rec) {
            rec.settledOrderBarriers[barrier.clOrdId] = {
              ...barrier,
              bindingUid: uid,
              accountId: barrier.accountId || rec.accountId,
            };
            rec.updatedAt = ts;
            writeAccountBarriersOnlyRaw(rec);
            syncLedgerStateMirrorRaw(ts, { bumpPositionRevision: false });
            return;
          }
        }
        const cur = readLedgerState();
        cur.settledOrderBarriers[barrier.clOrdId] = barrier;
        cur.updatedAt = ts;
        writeLedgerStateRaw(cur);
      });
    },
    deleteSettledBarrier(clOrdId) {
      transaction(() => {
        const ts = now();
        let changedAccount = false;
        for (const rec of readAllAccountPositionsRaw()) {
          if (Object.hasOwn(rec.settledOrderBarriers, clOrdId)) {
            delete rec.settledOrderBarriers[clOrdId];
            rec.updatedAt = ts;
            writeAccountBarriersOnlyRaw(rec);
            changedAccount = true;
          }
        }
        const cur = readLedgerState();
        const hadInLedger = Object.hasOwn(cur.settledOrderBarriers, clOrdId);
        if (!changedAccount && !hadInLedger) return;
        if (changedAccount) {
          syncLedgerStateMirrorRaw(ts, { bumpPositionRevision: false, deletedClOrdId: clOrdId });
          return;
        }
        delete cur.settledOrderBarriers[clOrdId];
        cur.updatedAt = ts;
        writeLedgerStateRaw(cur);
      });
    },
    getSettledBarriers() {
      const allPositions = readAllAccountPositionsRaw();
      const curLedger = readLedgerState();
      return Object.values(mergeAllBarriersFromAccounts(allPositions, curLedger.settledOrderBarriers));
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
