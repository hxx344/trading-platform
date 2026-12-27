// 除息套利独立 SQLite 状态库（<dataDir>/exdiv-arb.sqlite，不改动 executor-live.sqlite；docs/exdiv-arb.md）。
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openManagedSqlite } from '../core/sqlite-base.ts';
import type { TradeRequestRejectionCode } from '../trade-request.ts';
import {
  applyExemption, autoEntryTerms, BINANCE_VERIFIED_EXEMPT_ETFS, buildSeedEvents,
  computeNyCutoffUtcMs, nyLocalToUtcMs, previousNyseTradingDay,
} from './calendar.ts';
import type {
  ExDivAutoRule, ExDivEvent, ExDivJob, ExDivJobLeg, ExDivPath, ExDivPosition, ExDivSettings,
  ExDivSide, ExDivVenue, KoruRebalanceConfig, KoruRebalanceState, PendingExDivAlertHandoff,
} from './types.ts';

export const EXDIV_DB_FILE = 'exdiv-arb.sqlite';
export const EXDIV_SCHEMA_VERSION = 1;
export const KORU_REBALANCE_CONFIG_META_KEY = 'koru_rebalance_config';
export const KORU_REBALANCE_STATE_META_KEY = 'koru_rebalance_state';
export const PENDING_ALERT_HANDOFFS_META_KEY = 'pending_alert_handoffs';
const MAX_PENDING_ALERT_HANDOFFS = 64;

export interface ExDivMergeMatch {
  eventId: string;
  mode: 'shadow' | 'live';
  path: ExDivPath;
  leg1Venue: ExDivVenue;
  leg1Symbol: string;
  leg1Side: ExDivSide;
  leg2Venue: ExDivVenue;
  leg2Symbol: string;
  leg2Side: ExDivSide;
  shadowDividend?: { settlement: number; usd: number };
  /** 排除指定持仓 ID（如核单恢复合仓时排除临时待核对仓位自身）。 */
  excludePositionId?: string;
}

export interface TradeRequestRecord {
  requestId: string;
  subject: string;
  operation: string;
  state: 'accepted' | 'rejected';
  rejectionCode: TradeRequestRejectionCode | null;
  referenceKind: string;
  referenceId: string;
  payloadHash: string | null;
  responseJson: string;
  acceptedAt: number;
}

export function defaultExDivSettings(nowMs: number = Date.now()): ExDivSettings {
  return {
    mode: 'monitor',
    binanceSource: 'oil',
    defaultNotionalUsd: 500,
    maxSingleNotionalUsd: 2_000,
    maxSlippageBp: 35,
    maxQuoteAgeMs: 25_000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    alertMinNetYieldBp: 60,
    alertOpportunityEnabled: true,
    defaultExitHoldMinutes: 15,
    exemptSymbols: [...BINANCE_VERIFIED_EXEMPT_ETFS].sort(),
    revision: 1,
    updatedAt: nowMs,
  };
}

export function defaultKoruRebalanceConfig(nowMs: number = Date.now()): KoruRebalanceConfig {
  return {
    enabled: false,
    windowStartBeforeCloseMin: 30,
    windowEndBeforeCloseMin: 5,
    minDriftPct: 2,
    minDeltaUsd: 50,
    forceDeltaUsd: 500,
    maxOrderNotionalUsd: 2_000,
    maxSlicesPerRound: 5,
    maxEwyNotionalUsd: 0,
    maxEwyMultiplierOfBase: 1.5,
    minAvailableMarginUsd: 1_000,
    pauseAddAboveDiscountRealizedPct: 85,
    pauseAddAboveDailyFundingBp: 75,
    positionMismatchTolerancePct: 2,
    revision: 0,
    updatedAt: nowMs,
  };
}

export function defaultKoruRebalanceState(): KoruRebalanceState {
  return {
    lastAutoNyDate: null,
    zeroFillAttempts: null,
    lastBlockedCheck: null,
    lastAutoOutcome: null,
    lastAutoJobId: null,
    lastAutoAt: null,
    lastAutoMessage: null,
    lastPositionCheck: null,
  };
}

export interface ExDivStore {
  readonly db: DatabaseSync;
  transaction<T>(fn: () => T): T;
  getSettings(): ExDivSettings;
  saveSettings(next: ExDivSettings): ExDivSettings;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  getKoruRebalanceConfig(): KoruRebalanceConfig;
  saveKoruRebalanceConfig(next: KoruRebalanceConfig): KoruRebalanceConfig;
  getKoruRebalanceState(): KoruRebalanceState;
  saveKoruRebalanceState(next: KoruRebalanceState): KoruRebalanceState;
  getAccountKey(venue: ExDivVenue): string | null;
  saveAccountKey(venue: ExDivVenue, key: string): void;
  listEvents(): ExDivEvent[];
  getEvent(id: string): ExDivEvent | null;
  upsertEvent(event: ExDivEvent): void;
  deleteEvent(id: string): boolean;
  listAutoRules(): ExDivAutoRule[];
  getAutoRuleByEvent(eventId: string): ExDivAutoRule | null;
  upsertAutoRule(rule: ExDivAutoRule): void;
  updateAutoRuleStatus(eventId: string, status: { lastEvaluatedAt: number; lastAction: string | null; lastError: string | null }): boolean;
  deleteAutoRuleByEvent(eventId: string): boolean;
  listPositions(limit?: number): ExDivPosition[];
  listActivePositions(): ExDivPosition[];
  findOpenPositionForMerge(match: ExDivMergeMatch): ExDivPosition | null;
  getPosition(id: string): ExDivPosition | null;
  upsertPosition(pos: ExDivPosition): void;
  listJobs(limit?: number): ExDivJob[];
  listInFlightJobs(): ExDivJob[];
  lastCompletedOpenAt(eventId: string, mode: 'shadow' | 'live'): number | null;
  findLatestJobForPosition(positionId: string): ExDivJob | null;
  dailyRealized(from: number, until: number): { coverage: 'complete' | 'missing'; netUsd: 0 | null; note: string | null };
  getJob(id: string): ExDivJob | null;
  upsertJob(job: ExDivJob): void;
  upsertJobLeg(leg: ExDivJobLeg): void;
  getTradeRequest(requestId: string, subject: string): TradeRequestRecord | null;
  getTradeRequestAnySubject(requestId: string): TradeRequestRecord | null;
  saveTradeRequest(record: TradeRequestRecord): void;
  finishJobRequest(job: ExDivJob, position: ExDivPosition | null): void;
  wasAlertSentRecently(key: string, cooldownMs: number, nowMs: number): boolean;
  markAlertSent(key: string, nowMs: number): void;
  listPendingAlertHandoffs(): PendingExDivAlertHandoff[];
  stagePendingAlertHandoff(item: PendingExDivAlertHandoff): { record: PendingExDivAlertHandoff; created: boolean };
  acknowledgeAlertHandoff(deliveryKey: string, alertKeys: readonly string[], sentAt: number): void;
  discardPendingAlertHandoffs(deliveryKeys: readonly string[]): void;
  close(): void;
}

function seedEvents(db: DatabaseSync, now: () => number): void {
  const has = db.prepare('SELECT 1 FROM meta WHERE key = ?');
  const versions = ['seeded_v1', 'seeded_v2', 'seeded_v3', 'seeded_v4'];
  if (versions.every(v => has.get(v))) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const fresh = !has.get('seeded_v1');
    const upgradeV2 = !has.get('seeded_v2');
    const upgradeV3 = !has.get('seeded_v3');
    const upgradeV4 = !has.get('seeded_v4');
    const seedTs = now();
    const seeds = buildSeedEvents(seedTs);
    const rows = db.prepare('SELECT json FROM events').all() as { json: string }[];
    const events = rows.map(row => JSON.parse(row.json) as ExDivEvent);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO events (id, path, ex_date, cutoff_utc_ms, enabled, builtin, json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const addedV3 = new Set(['seed-a-tsll-tsla-2026-12-29', 'seed-a-bito-btc-2026-12-23']);
    const addedV4 = new Set(['seed-a-koru-ewy-2026-12-29']);
    for (const seed of seeds) {
      const shouldInsert = fresh || (upgradeV3 && addedV3.has(seed.id)) || (upgradeV4 && addedV4.has(seed.id));
      if (!shouldInsert) continue;
      if (events.some(e => e.path === seed.path && e.exDate === seed.exDate
        && e.leg1.symbol === seed.leg1.symbol && e.leg2.symbol === seed.leg2.symbol)) continue;
      insert.run(seed.id, seed.path, seed.exDate, seed.cutoffUtcMs, seed.enabled ? 1 : 0, 1, JSON.stringify(seed), seed.updatedAt);
    }
    if (upgradeV2 || upgradeV3) {
      const protectedIds = new Set(db.prepare(`
        SELECT event_id FROM positions WHERE status IN ('open', 'closing', 'attention')
        UNION SELECT event_id FROM jobs WHERE status IN ('pending', 'running', 'attention')
      `).all().map(row => row.event_id));
      const update = db.prepare(`
        UPDATE events SET path = ?, ex_date = ?, cutoff_utc_ms = ?, enabled = ?, json = ?, updated_at = ? WHERE id = ?
      `);
      const bindRule = db.prepare("UPDATE auto_rules SET json = json_set(json, '$.entryTerms', ?) WHERE event_id = ? AND json_extract(json, '$.entryTerms') IS NULL");
      for (const existing of events) {
        // 先绑定旧条件，校准后条件变化的规则只保留退出能力，需重存方可新开。
        if (upgradeV3) bindRule.run(autoEntryTerms(existing), existing.id);
        if (protectedIds.has(existing.id)) continue;
        const seed = existing.builtin && existing.updatedAt === existing.createdAt
          ? seeds.find(s => s.id === existing.id) : undefined;
        const wasDefault = existing.cutoffUtcMs === nyLocalToUtcMs(previousNyseTradingDay(existing.exDate), 20);
        const cutoffUtcMs = upgradeV3 && wasDefault ? computeNyCutoffUtcMs(existing.exDate) : existing.cutoffUtcMs;
        if (!seed && cutoffUtcMs === existing.cutoffUtcMs) continue;
        const e = { ...(seed ?? existing), cutoffUtcMs, createdAt: existing.createdAt, updatedAt: existing.updatedAt };
        update.run(e.path, e.exDate, e.cutoffUtcMs, e.enabled ? 1 : 0, JSON.stringify(e), e.updatedAt, e.id);
      }
    }
    const mark = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)');
    for (const v of versions) mark.run(v, String(seedTs));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function openExDivStore(dataDir: string, now: () => number = Date.now): ExDivStore {
  const file = join(dataDir, EXDIV_DB_FILE);
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: 5_000,
    synchronous: 'NORMAL',
    journalSizeLimitBytes: 67_108_864,
    foreignKeys: true,
    tempStore: 'FILE',
  });
  const { db } = managed;
  try {
    const verRow = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const version = verRow?.user_version ?? 0;
    if (version > EXDIV_SCHEMA_VERSION) {
      throw new Error(`exdiv-arb.sqlite 版本 ${version} 高于当前程序支持的版本 ${EXDIV_SCHEMA_VERSION}，拒绝打开以防损坏数据`);
    }
    if (version === 0) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS events (
          id TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          ex_date TEXT NOT NULL,
          cutoff_utc_ms INTEGER NOT NULL,
          enabled INTEGER NOT NULL,
          builtin INTEGER NOT NULL,
          json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auto_rules (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL,
          json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS positions (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          leg1_symbol TEXT NOT NULL,
          leg2_symbol TEXT NOT NULL,
          json TEXT NOT NULL,
          opened_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exdiv_positions_status ON positions(status, updated_at DESC);
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          position_id TEXT,
          action TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exdiv_jobs_created ON jobs(created_at DESC);
        CREATE TABLE IF NOT EXISTS job_legs (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          leg_index INTEGER NOT NULL,
          client_order_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exdiv_job_legs_job ON job_legs(job_id, leg_index);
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
        PRAGMA user_version = ${EXDIV_SCHEMA_VERSION};
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_exdiv_jobs_event_completed ON jobs(event_id, mode, action, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_exdiv_jobs_inflight ON jobs(created_at DESC) WHERE status IN ('pending', 'running', 'attention');
    `);

    // 首次建库写入默认设置与内置种子事件
    const hasSettings = db.prepare('SELECT 1 FROM settings WHERE id = 1').get();
    if (!hasSettings) {
      const def = defaultExDivSettings(now());
      db.prepare('INSERT INTO settings (id, json, revision, updated_at) VALUES (1, ?, ?, ?)').run(
        JSON.stringify(def),
        def.revision,
        def.updatedAt,
      );
    }
    seedEvents(db, now);
  } catch (err) {
    managed.close();
    throw err;
  }

  let txDepth = 0;
  function transaction<T>(fn: () => T): T {
    if (txDepth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    txDepth++;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    } finally {
      txDepth--;
    }
  }

  function loadLegsForJobs(jobIds: readonly string[]): Map<string, ExDivJobLeg[]> {
    const map = new Map<string, ExDivJobLeg[]>();
    if (!jobIds.length) return map;
    const placeholders = jobIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT job_id, json FROM job_legs WHERE job_id IN (${placeholders}) ORDER BY leg_index ASC, rowid ASC`)
      .all(...jobIds) as { job_id: string; json: string }[];
    for (const row of rows) {
      const list = map.get(row.job_id) ?? [];
      list.push(JSON.parse(row.json) as ExDivJobLeg);
      map.set(row.job_id, list);
    }
    return map;
  }

  function readSettings(): ExDivSettings {
    const row = db.prepare('SELECT json FROM settings WHERE id = 1').get() as { json: string } | undefined;
    const merged = row ? { ...defaultExDivSettings(now()), ...(JSON.parse(row.json) as Partial<ExDivSettings>) } : defaultExDivSettings(now());
    merged.exemptSymbols = Array.isArray(merged.exemptSymbols)
      ? merged.exemptSymbols.filter((s): s is string => typeof s === 'string')
      : defaultExDivSettings(now()).exemptSymbols;
    return merged;
  }

  // 事件豁免状态在读取时按当前名单重新判定，名单增删立即作用于榜单、预览、下单与自动规则门禁。
  function exemptSet(): ReadonlySet<string> {
    return new Set(readSettings().exemptSymbols);
  }

  function parseKoruRebalanceConfig(raw: string | null): KoruRebalanceConfig {
    const def = defaultKoruRebalanceConfig(now());
    if (!raw) return def;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return def;
      const obj = parsed as Partial<KoruRebalanceConfig>;
      const num = (v: unknown, fallback: number, min: number, max: number): number =>
        typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
      const startMin = Math.round(num(obj.windowStartBeforeCloseMin, def.windowStartBeforeCloseMin, 5, 60));
      const endMin = Math.round(num(obj.windowEndBeforeCloseMin, def.windowEndBeforeCloseMin, 1, 30));
      const validWindow = startMin > endMin;
      return {
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : def.enabled,
        windowStartBeforeCloseMin: validWindow ? startMin : def.windowStartBeforeCloseMin,
        windowEndBeforeCloseMin: validWindow ? endMin : def.windowEndBeforeCloseMin,
        minDriftPct: num(obj.minDriftPct, def.minDriftPct, 0.5, 20),
        minDeltaUsd: num(obj.minDeltaUsd, def.minDeltaUsd, 10, 10_000),
        forceDeltaUsd: num(obj.forceDeltaUsd, def.forceDeltaUsd, 50, 100_000),
        maxOrderNotionalUsd: num(obj.maxOrderNotionalUsd, def.maxOrderNotionalUsd, 20, 50_000),
        maxSlicesPerRound: Math.round(num(obj.maxSlicesPerRound, def.maxSlicesPerRound, 1, 20)),
        maxEwyNotionalUsd: num(obj.maxEwyNotionalUsd, def.maxEwyNotionalUsd, 0, 2_000_000),
        maxEwyMultiplierOfBase: num(obj.maxEwyMultiplierOfBase, def.maxEwyMultiplierOfBase, 1.0, 3.0),
        minAvailableMarginUsd: num(obj.minAvailableMarginUsd, def.minAvailableMarginUsd, 0, 1_000_000),
        pauseAddAboveDiscountRealizedPct: num(obj.pauseAddAboveDiscountRealizedPct, def.pauseAddAboveDiscountRealizedPct, 0, 100),
        pauseAddAboveDailyFundingBp: num(obj.pauseAddAboveDailyFundingBp, def.pauseAddAboveDailyFundingBp, 0, 500),
        positionMismatchTolerancePct: num(obj.positionMismatchTolerancePct, def.positionMismatchTolerancePct, 0.1, 10),
        revision: typeof obj.revision === 'number' && Number.isSafeInteger(obj.revision) && obj.revision >= 0 ? obj.revision : def.revision,
        updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : def.updatedAt,
      };
    } catch {
      return def;
    }
  }

  function parseKoruRebalanceState(raw: string | null): KoruRebalanceState {
    const def = defaultKoruRebalanceState();
    if (!raw) return def;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return def;
      const obj = parsed as Partial<KoruRebalanceState>;
      const zfa = obj.zeroFillAttempts;
      const validZfa = zfa && typeof zfa === 'object'
        && typeof zfa.nyDate === 'string'
        && typeof zfa.count === 'number' && Number.isFinite(zfa.count) && zfa.count >= 0
        && typeof zfa.lastAt === 'number' && Number.isFinite(zfa.lastAt)
        ? { nyDate: zfa.nyDate, count: Math.floor(zfa.count), lastAt: zfa.lastAt }
        : null;
      const lbc = obj.lastBlockedCheck;
      const validLbc = lbc && typeof lbc === 'object'
        && typeof lbc.nyDate === 'string'
        && typeof lbc.outcome === 'string'
        && typeof lbc.at === 'number' && Number.isFinite(lbc.at)
        && typeof lbc.configRevision === 'number' && Number.isFinite(lbc.configRevision)
        ? { nyDate: lbc.nyDate, outcome: lbc.outcome, at: lbc.at, configRevision: lbc.configRevision }
        : null;
      const lpc = obj.lastPositionCheck;
      const validLpc = lpc && typeof lpc === 'object'
        && typeof lpc.checkedAt === 'number' && Number.isFinite(lpc.checkedAt)
        && typeof lpc.ok === 'boolean'
        && typeof lpc.localKoruShortQty === 'number' && Number.isFinite(lpc.localKoruShortQty)
        && typeof lpc.remoteKoruShortQty === 'number' && Number.isFinite(lpc.remoteKoruShortQty)
        && typeof lpc.localEwyLongQty === 'number' && Number.isFinite(lpc.localEwyLongQty)
        && typeof lpc.remoteEwyLongQty === 'number' && Number.isFinite(lpc.remoteEwyLongQty)
        ? {
          checkedAt: lpc.checkedAt,
          ok: lpc.ok,
          localKoruShortQty: lpc.localKoruShortQty,
          remoteKoruShortQty: lpc.remoteKoruShortQty,
          localEwyLongQty: lpc.localEwyLongQty,
          remoteEwyLongQty: lpc.remoteEwyLongQty,
          availableMarginUsd: typeof lpc.availableMarginUsd === 'number' && Number.isFinite(lpc.availableMarginUsd)
            ? lpc.availableMarginUsd
            : null,
          reason: typeof lpc.reason === 'string' ? lpc.reason : null,
        }
        : null;
      return {
        lastAutoNyDate: typeof obj.lastAutoNyDate === 'string' ? obj.lastAutoNyDate : null,
        zeroFillAttempts: validZfa,
        lastBlockedCheck: validLbc,
        lastAutoOutcome: typeof obj.lastAutoOutcome === 'string' ? (obj.lastAutoOutcome as KoruRebalanceState['lastAutoOutcome']) : null,
        lastAutoJobId: typeof obj.lastAutoJobId === 'string' ? obj.lastAutoJobId : null,
        lastAutoAt: typeof obj.lastAutoAt === 'number' && Number.isFinite(obj.lastAutoAt) ? obj.lastAutoAt : null,
        lastAutoMessage: typeof obj.lastAutoMessage === 'string' ? obj.lastAutoMessage : null,
        lastPositionCheck: validLpc,
      };
    } catch {
      return def;
    }
  }

  function parsePendingAlertHandoffs(raw: string | null): PendingExDivAlertHandoff[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: PendingExDivAlertHandoff[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const obj = item as Partial<PendingExDivAlertHandoff>;
        if (typeof obj.deliveryKey !== 'string' || !obj.deliveryKey) continue;
        if (obj.category !== 'exdiv-arb-fault' && obj.category !== 'exdiv-arb-progress') continue;
        if (typeof obj.key !== 'string' || !obj.key) continue;
        if (typeof obj.text !== 'string' || !obj.text) continue;
        if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt) || obj.createdAt <= 0) continue;
        if (typeof obj.expiresAt !== 'number' || !Number.isFinite(obj.expiresAt) || obj.expiresAt <= 0) continue;
        if (typeof obj.opportunityGated !== 'boolean') continue;
        const extraKeys = Array.isArray(obj.extraKeys)
          ? [...new Set(obj.extraKeys.filter((k): k is string => typeof k === 'string' && k.length > 0 && k !== obj.key))]
          : [];
        out.push({
          deliveryKey: obj.deliveryKey,
          category: obj.category,
          key: obj.key,
          extraKeys,
          text: obj.text,
          createdAt: obj.createdAt,
          expiresAt: obj.expiresAt,
          opportunityGated: obj.opportunityGated,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  function readPendingAlertHandoffs(): PendingExDivAlertHandoff[] {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(PENDING_ALERT_HANDOFFS_META_KEY) as { value?: unknown } | undefined;
    return parsePendingAlertHandoffs(typeof row?.value === 'string' ? row.value : null);
  }

  function writePendingAlertHandoffs(items: readonly PendingExDivAlertHandoff[]): void {
    if (items.length === 0) {
      db.prepare('DELETE FROM meta WHERE key = ?').run(PENDING_ALERT_HANDOFFS_META_KEY);
      return;
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      PENDING_ALERT_HANDOFFS_META_KEY,
      JSON.stringify(items),
    );
  }

  return {
    db,
    transaction,
    getSettings() {
      return readSettings();
    },
    saveSettings(next) {
      db.prepare('INSERT OR REPLACE INTO settings (id, json, revision, updated_at) VALUES (1, ?, ?, ?)').run(
        JSON.stringify(next),
        next.revision,
        next.updatedAt,
      );
      return next;
    },
    getMeta(key) {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: unknown } | undefined;
      return typeof row?.value === 'string' ? row.value : null;
    },
    setMeta(key, value) {
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
    },
    getKoruRebalanceConfig() {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(KORU_REBALANCE_CONFIG_META_KEY) as { value?: unknown } | undefined;
      return parseKoruRebalanceConfig(typeof row?.value === 'string' ? row.value : null);
    },
    saveKoruRebalanceConfig(next) {
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        KORU_REBALANCE_CONFIG_META_KEY,
        JSON.stringify(next),
      );
      return next;
    },
    getKoruRebalanceState() {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(KORU_REBALANCE_STATE_META_KEY) as { value?: unknown } | undefined;
      return parseKoruRebalanceState(typeof row?.value === 'string' ? row.value : null);
    },
    saveKoruRebalanceState(next) {
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
        KORU_REBALANCE_STATE_META_KEY,
        JSON.stringify(next),
      );
      return next;
    },
    getAccountKey(venue) {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(`active-account:${venue}`);
      return typeof row?.value === 'string' ? row.value : null;
    },
    saveAccountKey(venue, key) {
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`active-account:${venue}`, key);
    },
    listEvents() {
      const rows = db.prepare('SELECT json FROM events ORDER BY enabled DESC, cutoff_utc_ms ASC, id ASC').all() as { json: string }[];
      const exempt = exemptSet();
      return rows.map(r => applyExemption(JSON.parse(r.json) as ExDivEvent, exempt));
    },
    getEvent(id) {
      const row = db.prepare('SELECT json FROM events WHERE id = ?').get(id) as { json: string } | undefined;
      return row ? applyExemption(JSON.parse(row.json) as ExDivEvent, exemptSet()) : null;
    },
    upsertEvent(event) {
      db.prepare(`
        INSERT OR REPLACE INTO events (id, path, ex_date, cutoff_utc_ms, enabled, builtin, json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.id, event.path, event.exDate, event.cutoffUtcMs,
        event.enabled ? 1 : 0, event.builtin ? 1 : 0, JSON.stringify(event), event.updatedAt,
      );
    },
    deleteEvent(id) {
      return transaction(() => {
        db.prepare('DELETE FROM auto_rules WHERE event_id = ?').run(id);
        const res = db.prepare('DELETE FROM events WHERE id = ?').run(id);
        return Number(res.changes) > 0;
      });
    },
    listAutoRules() {
      const rows = db.prepare('SELECT json FROM auto_rules ORDER BY updated_at DESC').all() as { json: string }[];
      return rows.map(r => JSON.parse(r.json) as ExDivAutoRule);
    },
    getAutoRuleByEvent(eventId) {
      const row = db.prepare('SELECT json FROM auto_rules WHERE event_id = ?').get(eventId) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as ExDivAutoRule) : null;
    },
    upsertAutoRule(rule) {
      db.prepare(`
        INSERT INTO auto_rules (id, event_id, enabled, json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO UPDATE SET
          id = excluded.id,
          enabled = excluded.enabled,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(rule.id, rule.eventId, rule.enabled ? 1 : 0, JSON.stringify(rule), rule.updatedAt);
    },
    updateAutoRuleStatus(eventId, status) {
      const row = db.prepare('SELECT json FROM auto_rules WHERE event_id = ?').get(eventId) as { json: string } | undefined;
      if (!row) return false;
      const current = JSON.parse(row.json) as ExDivAutoRule;
      const next: ExDivAutoRule = {
        ...current,
        lastEvaluatedAt: status.lastEvaluatedAt,
        lastAction: status.lastAction,
        lastError: status.lastError,
      };
      db.prepare('UPDATE auto_rules SET json = ? WHERE event_id = ?').run(JSON.stringify(next), eventId);
      return true;
    },
    deleteAutoRuleByEvent(eventId) {
      const res = db.prepare('DELETE FROM auto_rules WHERE event_id = ?').run(eventId);
      return Number(res.changes) > 0;
    },
    listPositions(limit = 100) {
      const rows = db.prepare('SELECT json FROM positions ORDER BY updated_at DESC LIMIT ?').all(limit) as { json: string }[];
      return rows.map(r => JSON.parse(r.json) as ExDivPosition);
    },
    listActivePositions() {
      const rows = db.prepare("SELECT json FROM positions WHERE status IN ('open', 'closing', 'attention') ORDER BY updated_at DESC").all() as { json: string }[];
      return rows.map(r => JSON.parse(r.json) as ExDivPosition);
    },
    findOpenPositionForMerge(match) {
      const rows = db.prepare(
        "SELECT json FROM positions WHERE event_id = ? AND mode = ? AND status = 'open' ORDER BY opened_at ASC, id ASC",
      ).all(match.eventId, match.mode) as { json: string }[];
      for (const row of rows) {
        const pos = JSON.parse(row.json) as ExDivPosition;
        if (match.excludePositionId && pos.id === match.excludePositionId) continue;
        if (pos.path !== match.path) continue;
        if (pos.leg1Venue !== match.leg1Venue || pos.leg1Symbol !== match.leg1Symbol || pos.leg1Side !== match.leg1Side) continue;
        if (pos.leg2Venue !== match.leg2Venue || pos.leg2Symbol !== match.leg2Symbol || pos.leg2Side !== match.leg2Side) continue;
        const a = pos.shadowDividend;
        const b = match.shadowDividend;
        const sameShadowDiv = (!a && !b) || (!!a && !!b && a.settlement === b.settlement && a.usd === b.usd);
        if (!sameShadowDiv) continue;
        return pos;
      }
      return null;
    },
    getPosition(id) {
      const row = db.prepare('SELECT json FROM positions WHERE id = ?').get(id) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as ExDivPosition) : null;
    },
    upsertPosition(pos) {
      db.prepare(`
        INSERT OR REPLACE INTO positions (id, event_id, mode, status, leg1_symbol, leg2_symbol, json, opened_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        pos.id, pos.eventId, pos.mode, pos.status,
        pos.leg1Symbol, pos.leg2Symbol, JSON.stringify(pos), pos.openedAt, pos.updatedAt,
      );
    },
    listJobs(limit = 50) {
      const rows = db.prepare('SELECT id, json FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit) as { id: string; json: string }[];
      const legsByJob = loadLegsForJobs(rows.map(r => r.id));
      return rows.map(r => {
        const job = JSON.parse(r.json) as ExDivJob;
        return { ...job, legs: legsByJob.get(r.id) ?? job.legs ?? [] };
      });
    },
    listInFlightJobs() {
      const rows = db.prepare("SELECT id, json FROM jobs WHERE status IN ('pending', 'running', 'attention') ORDER BY created_at DESC").all() as { id: string; json: string }[];
      const legsByJob = loadLegsForJobs(rows.map(r => r.id));
      return rows.map(r => {
        const job = JSON.parse(r.json) as ExDivJob;
        return { ...job, legs: legsByJob.get(r.id) ?? job.legs ?? [] };
      });
    },
    lastCompletedOpenAt(eventId, mode) {
      const row = db.prepare(
        "SELECT MAX(updated_at) AS ts FROM jobs WHERE event_id = ? AND mode = ? AND action = 'open' AND status = 'completed'",
      ).get(eventId, mode) as { ts?: unknown } | undefined;
      return typeof row?.ts === 'number' && Number.isFinite(row.ts) ? row.ts : null;
    },
    findLatestJobForPosition(positionId) {
      const row = db.prepare("SELECT id, json FROM jobs WHERE position_id = ? ORDER BY status IN ('attention', 'running', 'pending') DESC, created_at DESC, rowid DESC LIMIT 1").get(positionId) as { id: string; json: string } | undefined;
      if (!row) return null;
      const legs = loadLegsForJobs([row.id]).get(row.id) ?? [];
      return { ...(JSON.parse(row.json) as ExDivJob), legs };
    },
    dailyRealized(from, until) {
      const positionRows = db.prepare(`SELECT json FROM positions WHERE mode = 'live' AND (
        updated_at >= ? AND updated_at < ?
        OR json_extract(json, '$.closedAt') >= ? AND json_extract(json, '$.closedAt') < ?
      )`).all(from, until, from, until) as { json: string }[];
      const positionActivity = positionRows.some(row => {
        const pos = JSON.parse(row.json) as ExDivPosition;
        const closedToday = pos.closedAt !== null && pos.closedAt >= from && pos.closedAt < until;
        const updatedToday = pos.updatedAt >= from && pos.updatedAt < until;
        return closedToday || (updatedToday && (pos.status !== 'open' || (pos.realizedPnlUsd !== null && pos.realizedPnlUsd !== 0)));
      });
      const jobRows = db.prepare(`SELECT DISTINCT j.id, j.json FROM jobs j WHERE j.mode = 'live' AND j.action IN ('close', 'rebalance') AND (
        j.updated_at >= ? AND j.updated_at < ?
        OR EXISTS (SELECT 1 FROM job_legs l WHERE l.job_id = j.id AND l.updated_at >= ? AND l.updated_at < ?)
      )`).all(from, until, from, until) as { id: string; json: string }[];
      const legsByJob = loadLegsForJobs(jobRows.map(row => row.id));
      const jobActivity = jobRows.some(row => {
        const job = JSON.parse(row.json) as ExDivJob;
        const legs = legsByJob.get(row.id) ?? [];
        return job.status === 'pending' || job.status === 'running' || job.status === 'attention'
          || legs.some(leg => Number(leg.filledQty) > 0 || leg.status === 'uncertain');
      });
      return positionActivity || jobActivity
        ? { coverage: 'missing' as const, netUsd: null, note: '当日有实盘平仓或调仓活动，逐腿实际手续费与分次盈亏未完整落盘' }
        : { coverage: 'complete' as const, netUsd: 0 as const, note: null };
    },
    getJob(id) {
      const row = db.prepare('SELECT id, json FROM jobs WHERE id = ?').get(id) as { id: string; json: string } | undefined;
      if (!row) return null;
      const legs = loadLegsForJobs([row.id]).get(row.id) ?? [];
      return { ...(JSON.parse(row.json) as ExDivJob), legs };
    },
    upsertJob(job) {
      const { legs, ...rest } = job;
      transaction(() => {
        db.prepare(`
          INSERT INTO jobs (id, request_id, event_id, position_id, action, mode, status, json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            position_id = excluded.position_id,
            status = excluded.status,
            json = excluded.json,
            updated_at = excluded.updated_at
        `).run(
          job.id, job.requestId, job.eventId, job.positionId,
          job.action, job.mode, job.status, JSON.stringify({ ...rest, legs: [] }),
          job.createdAt, job.updatedAt,
        );
        for (const leg of legs) {
          db.prepare(`
            INSERT INTO job_legs (id, job_id, leg_index, client_order_id, status, json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              status = excluded.status,
              json = excluded.json,
              updated_at = excluded.updated_at
          `).run(leg.id, job.id, leg.legIndex, leg.clientOrderId, leg.status, JSON.stringify(leg), leg.updatedAt);
        }
      });
    },
    upsertJobLeg(leg) {
      db.prepare(`
        INSERT INTO job_legs (id, job_id, leg_index, client_order_id, status, json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          json = excluded.json,
          updated_at = excluded.updated_at
      `).run(leg.id, leg.jobId, leg.legIndex, leg.clientOrderId, leg.status, JSON.stringify(leg), leg.updatedAt);
    },
    getTradeRequest(requestId, subject) {
      const row = db.prepare('SELECT * FROM trade_requests WHERE request_id = ? AND subject = ?').get(requestId, subject) as Record<string, unknown> | undefined;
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
    },
    getTradeRequestAnySubject(requestId) {
      const row = db.prepare('SELECT * FROM trade_requests WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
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
    },
    saveTradeRequest(record) {
      db.prepare(`
        INSERT OR IGNORE INTO trade_requests (request_id, subject, operation, state, rejection_code, reference_kind, reference_id, payload_hash, response_json, accepted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.requestId, record.subject, record.operation, record.state,
        record.rejectionCode, record.referenceKind, record.referenceId,
        record.payloadHash, record.responseJson, record.acceptedAt,
      );
    },
    finishJobRequest(job, position) {
      db.prepare(`
        UPDATE trade_requests SET response_json = ?
        WHERE request_id = ? AND state = 'accepted' AND reference_kind = 'job' AND reference_id = ?
      `).run(JSON.stringify({ job, position }), job.requestId, job.id);
    },
    wasAlertSentRecently(key, cooldownMs, nowMs) {
      const row = db.prepare('SELECT sent_at FROM alert_dedup WHERE key = ?').get(key) as { sent_at: number } | undefined;
      return row !== undefined && nowMs - row.sent_at < cooldownMs;
    },
    markAlertSent(key, nowMs) {
      db.prepare('INSERT OR REPLACE INTO alert_dedup (key, sent_at) VALUES (?, ?)').run(key, nowMs);
    },
    listPendingAlertHandoffs() {
      return readPendingAlertHandoffs();
    },
    stagePendingAlertHandoff(item) {
      return transaction(() => {
        const list = readPendingAlertHandoffs();
        const existing = list.find(rec => rec.key === item.key || rec.extraKeys.includes(item.key));
        if (existing) {
          // 只有本轮重新达标才走到这里。沿用交接号防止上次已入飞书队列但本地确认失败时重复发送。
          if (item.key.startsWith('cx-opp:') && (existing.expiresAt <= item.createdAt || existing.text !== item.text)) {
            const replacement = { ...item, deliveryKey: existing.deliveryKey, createdAt: existing.createdAt };
            writePendingAlertHandoffs(list.map(r => r === existing ? replacement : r));
            return { record: replacement, created: false };
          }
          return { record: existing, created: false };
        }
        const next = [...list, item];
        while (next.length > MAX_PENDING_ALERT_HANDOFFS) {
          next.shift();
        }
        writePendingAlertHandoffs(next);
        return { record: item, created: true };
      });
    },
    acknowledgeAlertHandoff(deliveryKey, alertKeys, sentAt) {
      transaction(() => {
        const upsert = db.prepare('INSERT OR REPLACE INTO alert_dedup (key, sent_at) VALUES (?, ?)');
        for (const k of alertKeys) {
          if (k) upsert.run(k, sentAt);
        }
        const list = readPendingAlertHandoffs();
        const remaining = list.filter(rec => rec.deliveryKey !== deliveryKey);
        if (remaining.length !== list.length) {
          writePendingAlertHandoffs(remaining);
        }
      });
    },
    discardPendingAlertHandoffs(deliveryKeys) {
      if (deliveryKeys.length === 0) return;
      const drop = new Set(deliveryKeys);
      transaction(() => {
        const list = readPendingAlertHandoffs();
        const remaining = list.filter(rec => !drop.has(rec.deliveryKey));
        if (remaining.length !== list.length) {
          writePendingAlertHandoffs(remaining);
        }
      });
    },
    close() {
      managed.close();
    },
  };
}
