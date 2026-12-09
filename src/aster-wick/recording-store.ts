// Standalone SQLite storage, L214 monotonic cursor writer, retention/disk maintenance,
// and short-lived read-only query/export helpers for aster-wick shadow live recording.
// Completely self-contained (never imports src/varlighter/* to preserve deploy/component-digests.mjs boundary).
import { existsSync, mkdirSync, statSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import {
  WICK_REC_SEALED_ZSTD_LEVEL,
  WICK_REC_SEGMENT_ZSTD_LEVEL,
  decodeWickRecChunk,
  encodeWickRecChunk,
  type WickRecBookRow,
  type WickRecLeg,
  type WickRecStream,
  type WickRecTradeRow,
} from './recording-codec.ts';
import {
  sanitizeErrorText,
  type UniverseSnapshot,
  type WickConfig,
  type WickRecordingEventKind,
  type WickRecordingExportResult,
  type WickRecordingExportTable,
  type WickRecordingSessionRow,
  type WickRecordingSummary,
  type WickRecordingSymbolSummary,
} from './types.ts';

export const WICK_RECORDING_DB_NAME = 'aster-wick-recording.sqlite';
export const WICK_RECORDING_RETENTION_MIN_DAYS = 1;
export const WICK_RECORDING_RETENTION_MAX_DAYS = 30;
export const WICK_RECORDING_RETENTION_DEFAULT_DAYS = 7;
export const WICK_RECORDING_DAY_MS = 86_400_000;
export const WICK_RECORDING_MAINTENANCE_MS = 60_000;
export const WICK_RECORDING_MAX_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB
export const WICK_RECORDING_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const WICK_RECORDING_HYSTERESIS = 0.1;
export const WICK_RECORDING_SEQ_PER_MS = 1_000;
/** Books and trades are stored as one compressed chunk per window; retention drops whole windows. */
export const WICK_RECORDING_WINDOW_MS = 300_000;

// Rows reach the writer a few seconds after their receive time, so a window is merged only once it has settled.
const COMPACT_SETTLE_MS = 10_000;
const COMPACT_WINDOWS_PER_PASS = 4;
// Upper bound on the rows decoded and re-encoded at once, which keeps the recording thread well inside its heap limit.
const COMPACT_MAX_ROWS = 100_000;
// Bounds how much compressed data one export request may decode on the caller's thread.
const EXPORT_CHUNK_BYTES_BUDGET = 1024 * 1024;

const PRUNE_BATCH_LIMIT = 50_000;
const INCREMENTAL_VACUUM_PAGES = 2_000;
const EXPORT_DEFAULT_LIMIT = 1_000;
const EXPORT_MAX_LIMIT = 5_000;
const EXPORT_SCANS_MAX_LIMIT = 200;
const EXPORT_MAX_TS_MS = Math.floor(Number.MAX_SAFE_INTEGER / WICK_RECORDING_SEQ_PER_MS) - 1;
const SYMBOL_RE = /^[A-Z0-9]{1,24}$/;
const KIND_RE = /^[a-z0-9_]{1,40}$/;

export type RecordingVenueCode = 0 | 1; // 0 = binance, 1 = aster

export interface RecordingBookBatchItem {
  venue: RecordingVenueCode;
  symbol: string;
  recvMs: number;
  srcMs: number | null;
  bid: string | null;
  ask: string | null;
  bidQty: string | null;
  askQty: string | null;
  /** When true, insert a continuity gap row (NULL bid/ask) before this tick if prior rows exist. */
  gapBefore?: boolean;
}

export interface RecordingTradeBatchItem {
  symbol: string;
  recvMs: number;
  tradeMs: number | null;
  aggTradeId: number | null;
  price: string | null;
  qty: string | null;
  isBuyerMaker: boolean | null;
  /** When true, insert a continuity gap row (NULL price/qty) before this trade if prior rows exist. */
  gapBefore?: boolean;
}

export interface RecordingEventBatchItem {
  at: number;
  sessionId: string;
  symbol: string;
  kind: WickRecordingEventKind;
  side: 'buy' | 'sell' | null;
  tier: number | null;
  refId: string | null;
  price: string | null;
  qty: string | null;
  anchorPrice: string | null;
  targetBps: number | null;
  basisBps: number | null;
  spreadBps: number | null;
  mom1sBps: number | null;
  mom5sBps: number | null;
  btc60sBps: number | null;
  detailJson: string | null;
}

export interface RecordingSessionOp {
  op: 'start' | 'config' | 'end';
  sessionId: string;
  at: number;
  reason?: string;
  configRevision?: number;
  configJson?: string;
}

export interface RecordingScanBatchItem {
  sessionId: string;
  snapshot: UniverseSnapshot;
}

export interface WickRecordingBatch {
  batchId: number;
  sessions: RecordingSessionOp[];
  books: RecordingBookBatchItem[];
  trades: RecordingTradeBatchItem[];
  scans: RecordingScanBatchItem[];
  events: RecordingEventBatchItem[];
}

export interface WickRecordingStorageStatus {
  retentionMs: number;
  bytes: number;
  freeBytes: number | null;
  full: boolean;
  checkedAt: number;
  pruned: number;
  error: string | null;
}

export interface WickRecordingAck {
  batchId: number;
  ok: boolean;
  written: { books: number; trades: number; events: number; scans: number };
  dropped: number;
  bytes: number;
  freeBytes: number | null;
  full: boolean;
  at: number;
  error: string | null;
}

export interface WickRecordingWriterOptions {
  retentionMs?: number;
  maxBytes?: number;
  minFreeBytes?: number;
  freeBytesOf?: () => number | null;
  bytesOf?: () => number;
  now?: () => number;
  log?: (line: string) => void;
  /** Rows per sealed chunk; tests lower it to exercise windows that seal as several chunks. */
  compactMaxRows?: number;
}

export function recordingDbPath(dataDir: string): string {
  return join(dataDir, WICK_RECORDING_DB_NAME);
}

export function validRecordingRetentionMs(ms: unknown): ms is number {
  return typeof ms === 'number'
    && Number.isFinite(ms)
    && ms >= WICK_RECORDING_RETENTION_MIN_DAYS * WICK_RECORDING_DAY_MS
    && ms <= WICK_RECORDING_RETENTION_MAX_DAYS * WICK_RECORDING_DAY_MS;
}

export function dbFileBytes(dbFile: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      const st = statSync(`${dbFile}${suffix}`);
      if (st.isFile()) total += st.size;
    } catch { /* file may not exist */ }
  }
  return total;
}

function walFileBytes(dbFile: string): number {
  let total = 0;
  for (const suffix of ['-wal', '-shm']) {
    try {
      const st = statSync(`${dbFile}${suffix}`);
      if (st.isFile()) total += st.size;
    } catch { /* file may not exist */ }
  }
  return total;
}

export function diskFreeBytes(dbFile: string): number | null {
  try {
    const dir = dirname(dbFile);
    const stat = statfsSync(existsSync(dir) ? dir : dirname(dir));
    const avail = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(avail) && avail >= 0 ? avail : null;
  } catch {
    return null;
  }
}

export interface WickRecordingStore {
  readonly file: string;
  readonly db: DatabaseSync;
  close(): void;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS rec_symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS rec_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  start_reason TEXT NOT NULL,
  end_reason TEXT,
  config_revision INTEGER NOT NULL,
  config_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rec_sessions_started ON rec_sessions(started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_rec_sessions_sid ON rec_sessions(session_id, id DESC);

CREATE TABLE IF NOT EXISTS rec_books (
  venue INTEGER NOT NULL,
  sym_id INTEGER NOT NULL,
  k INTEGER NOT NULL,
  src_ms INTEGER,
  bid TEXT,
  ask TEXT,
  bid_qty TEXT,
  ask_qty TEXT,
  PRIMARY KEY (venue, sym_id, k)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rec_agg_trades (
  sym_id INTEGER NOT NULL,
  k INTEGER NOT NULL,
  trade_ms INTEGER,
  agg_trade_id INTEGER,
  price TEXT,
  qty TEXT,
  is_buyer_maker INTEGER,
  PRIMARY KEY (sym_id, k)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rec_universe_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  scanned_at INTEGER NOT NULL,
  active_count INTEGER NOT NULL,
  excluded_count INTEGER NOT NULL,
  l205_count INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_rec_universe_scans_at ON rec_universe_scans(scanned_at, id);

CREATE TABLE IF NOT EXISTS rec_universe_items (
  scan_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  status TEXT NOT NULL,
  tier TEXT,
  score REAL,
  aster_vol_24h REAL,
  bin_vol_24h REAL,
  aster_depth_50 REAL,
  bin_depth_50 REAL,
  bin_slip_bps REAL,
  aster_mid TEXT,
  bin_mid TEXT,
  live_basis_bps REAL,
  ema_basis_bps REAL,
  aster_funding_pct REAL,
  bin_funding_pct REAL,
  next_funding_time INTEGER,
  basis_paused INTEGER,
  funding_paused INTEGER,
  exclude_category TEXT,
  exclude_reason TEXT,
  PRIMARY KEY (scan_id, symbol)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rec_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  kind TEXT NOT NULL,
  side TEXT,
  tier INTEGER,
  ref_id TEXT,
  price TEXT,
  qty TEXT,
  anchor_price TEXT,
  target_bps REAL,
  basis_bps REAL,
  spread_bps REAL,
  mom_1s_bps REAL,
  mom_5s_bps REAL,
  btc_60s_bps REAL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_rec_events_at ON rec_events(at, id);
CREATE INDEX IF NOT EXISTS idx_rec_events_sym_kind ON rec_events(symbol, kind, at);

CREATE TABLE IF NOT EXISTS rec_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  win INTEGER NOT NULL,
  sealed INTEGER NOT NULL,
  row_count INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rec_chunks_win ON rec_chunks(win, sealed);

CREATE TABLE IF NOT EXISTS rec_chunk_legs (
  stream INTEGER NOT NULL,
  sym_id INTEGER NOT NULL,
  k_max INTEGER NOT NULL,
  chunk_id INTEGER NOT NULL,
  k_min INTEGER NOT NULL,
  row_count INTEGER NOT NULL,
  PRIMARY KEY (stream, sym_id, k_max)
) WITHOUT ROWID;
`;

export function openWickRecordingStore(dbFile: string): WickRecordingStore {
  mkdirSync(dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 2000;
    PRAGMA journal_size_limit = 16777216;
    PRAGMA cache_size = -1024;
    PRAGMA temp_store = FILE;
  `);
  db.exec(SCHEMA_SQL);
  const userVer = Number((db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0);
  if (userVer === 0) db.exec('PRAGMA user_version = 1');

  let closed = false;
  return {
    file: dbFile,
    db,
    close() {
      if (closed) return;
      closed = true;
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
      db.close();
    },
  };
}

/**
 * Allocate strictly monotonic receive key `k = ms * 1000 + seq` (L214).
 * Returns null if single-millisecond sequence capacity (1000 rows/ms) is exhausted.
 */
function allocateNextKey(recvMs: number, tailK: number | undefined): number | null {
  const safeMs = Math.max(0, Math.floor(recvMs));
  if (tailK === undefined) return safeMs * WICK_RECORDING_SEQ_PER_MS;
  const tailMs = Math.floor(tailK / WICK_RECORDING_SEQ_PER_MS);
  if (safeMs > tailMs) return safeMs * WICK_RECORDING_SEQ_PER_MS;
  const seq = tailK % WICK_RECORDING_SEQ_PER_MS;
  if (seq >= WICK_RECORDING_SEQ_PER_MS - 1) return null;
  return tailK + 1;
}

export interface WickRecordingWriter {
  writeBatch(batch: WickRecordingBatch): WickRecordingAck;
  maintain(nowMs?: number): WickRecordingStorageStatus;
  setRetentionMs(ms: number): boolean;
  storageStatus(): WickRecordingStorageStatus;
}

export function createWickRecordingWriter(
  store: WickRecordingStore,
  options: WickRecordingWriterOptions = {},
): WickRecordingWriter {
  const { db, file } = store;
  const maxBytes = options.maxBytes ?? WICK_RECORDING_MAX_BYTES;
  const minFreeBytes = options.minFreeBytes ?? WICK_RECORDING_MIN_FREE_BYTES;
  const getFreeBytes = options.freeBytesOf ?? (() => diskFreeBytes(file));
  const now = options.now ?? Date.now;
  const log = options.log;
  const compactMaxRows = options.compactMaxRows ?? COMPACT_MAX_ROWS;

  const pageCountStmt = db.prepare('PRAGMA page_count');
  const freelistCountStmt = db.prepare('PRAGMA freelist_count');
  const pageSizeStmt = db.prepare('PRAGMA page_size');
  const usedDbBytes = (): number => {
    try {
      const count = Number((pageCountStmt.get() as { page_count?: number } | undefined)?.page_count ?? 0);
      const free = Number((freelistCountStmt.get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0);
      const pageSize = Number((pageSizeStmt.get() as { page_size?: number } | undefined)?.page_size ?? 4096);
      return Math.max(0, count - free) * pageSize + walFileBytes(file);
    } catch {
      return dbFileBytes(file);
    }
  };
  const getBytes = options.bytesOf ?? usedDbBytes;

  let retentionMs = validRecordingRetentionMs(options.retentionMs)
    ? options.retentionMs
    : WICK_RECORDING_RETENTION_DEFAULT_DAYS * WICK_RECORDING_DAY_MS;
  let full = false;
  let lastBytes = getBytes();
  let lastFreeBytes = getFreeBytes();
  let checkedAt = now();
  let lastError: string | null = null;
  let lastFullLogAt = -Infinity;

  // Symbol -> id cache (only committed mappings)
  const symbolIds = new Map<string, number>();
  // L214 committed tail keys per leg; cleared on rollback so SQLite remains the single source of truth
  const bookTails = new Map<string, number | undefined>();
  const tradeTails = new Map<number, number | undefined>();
  // Legs that hit per-ms sequence overflow and must emit a gap before next accepted row
  const overflowBookGap = new Set<string>();
  const overflowTradeGap = new Set<number>();
  const failedCompactWins = new Set<number>();

  const stmts = {
    getSym: db.prepare('SELECT id FROM rec_symbols WHERE symbol = ?'),
    insertSym: db.prepare('INSERT OR IGNORE INTO rec_symbols(symbol) VALUES (?)'),
    listSyms: db.prepare('SELECT id, symbol FROM rec_symbols'),
    maxBookK: db.prepare('SELECT MAX(k) AS k FROM rec_books WHERE venue = ? AND sym_id = ?'),
    maxTradeK: db.prepare('SELECT MAX(k) AS k FROM rec_agg_trades WHERE sym_id = ?'),
    maxLegK: db.prepare('SELECT MAX(k_max) AS k FROM rec_chunk_legs WHERE stream = ? AND sym_id = ?'),
    insertChunk: db.prepare('INSERT INTO rec_chunks(win, sealed, row_count, data) VALUES (?, ?, ?, ?)'),
    insertChunkLeg: db.prepare(`
      INSERT INTO rec_chunk_legs(stream, sym_id, k_max, chunk_id, k_min, row_count) VALUES (?, ?, ?, ?, ?, ?)
    `),
    deleteChunkLeg: db.prepare('DELETE FROM rec_chunk_legs WHERE stream = ? AND sym_id = ? AND k_max = ?'),
    deleteChunk: db.prepare('DELETE FROM rec_chunks WHERE id = ?'),
    expiredChunkRows: db.prepare('SELECT COALESCE(SUM(row_count), 0) AS n FROM rec_chunks WHERE win < ?'),
    pruneChunks: db.prepare('DELETE FROM rec_chunks WHERE win < ?'),
    pruneChunkLegs: db.prepare('DELETE FROM rec_chunk_legs WHERE k_max < ?'),
    compactWins: db.prepare('SELECT DISTINCT win FROM rec_chunks WHERE win < ? AND sealed = 0 ORDER BY win LIMIT ?'),
    winChunks: db.prepare('SELECT id, row_count FROM rec_chunks WHERE win = ? AND sealed = 0 ORDER BY id'),
    chunkData: db.prepare('SELECT data FROM rec_chunks WHERE id = ?'),
    insertSession: db.prepare(`
      INSERT INTO rec_sessions(session_id, started_at, ended_at, start_reason, end_reason, config_revision, config_json)
      VALUES (?, ?, NULL, ?, NULL, ?, ?)
    `),
    endOpenSessions: db.prepare(`
      UPDATE rec_sessions SET ended_at = ?, end_reason = ?
      WHERE session_id = ? AND ended_at IS NULL
    `),
    closeStaleSessions: db.prepare(`
      UPDATE rec_sessions SET ended_at = ?, end_reason = ?
      WHERE ended_at IS NULL
    `),
    insertScan: db.prepare(`
      INSERT INTO rec_universe_scans(session_id, scanned_at, active_count, excluded_count, l205_count, error)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    insertScanItem: db.prepare(`
      INSERT OR REPLACE INTO rec_universe_items(
        scan_id, symbol, status, tier, score, aster_vol_24h, bin_vol_24h,
        aster_depth_50, bin_depth_50, bin_slip_bps, aster_mid, bin_mid,
        live_basis_bps, ema_basis_bps, aster_funding_pct, bin_funding_pct,
        next_funding_time, basis_paused, funding_paused, exclude_category, exclude_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertEvent: db.prepare(`
      INSERT INTO rec_events(
        at, session_id, symbol, kind, side, tier, ref_id, price, qty, anchor_price,
        target_bps, basis_bps, spread_bps, mom_1s_bps, mom_5s_bps, btc_60s_bps, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    pruneBooks: db.prepare(`
      DELETE FROM rec_books WHERE venue = ? AND sym_id = ? AND k IN (
        SELECT k FROM rec_books WHERE venue = ? AND sym_id = ? AND k < ? LIMIT ?
      )
    `),
    pruneTrades: db.prepare(`
      DELETE FROM rec_agg_trades WHERE sym_id = ? AND k IN (
        SELECT k FROM rec_agg_trades WHERE sym_id = ? AND k < ? LIMIT ?
      )
    `),
    pruneEvents: db.prepare(`
      DELETE FROM rec_events WHERE id IN (SELECT id FROM rec_events WHERE at < ? LIMIT ?)
    `),
    listExpiredScanIds: db.prepare(`SELECT id FROM rec_universe_scans WHERE scanned_at < ? LIMIT 200`),
    deleteScanItems: db.prepare(`DELETE FROM rec_universe_items WHERE scan_id = ?`),
    deleteScan: db.prepare(`DELETE FROM rec_universe_scans WHERE id = ?`),
    pruneSessions: db.prepare(`
      DELETE FROM rec_sessions WHERE id IN (
        SELECT id FROM rec_sessions WHERE ended_at IS NOT NULL AND ended_at < ? LIMIT 500
      )
    `),
  } satisfies Record<string, StatementSync>;

  function loadExistingSymbols(): void {
    const rows = stmts.listSyms.all() as { id: number; symbol: string }[];
    for (const r of rows) symbolIds.set(r.symbol, r.id);
  }
  loadExistingSymbols();

  function evaluateSpace(at: number): void {
    lastBytes = getBytes();
    lastFreeBytes = getFreeBytes();
    checkedAt = at;
    const prevFull = full;
    if (!full) {
      if (lastBytes >= maxBytes || (lastFreeBytes !== null && lastFreeBytes <= minFreeBytes)) {
        full = true;
      }
    } else {
      const bytesOk = lastBytes <= Math.floor(maxBytes * (1 - WICK_RECORDING_HYSTERESIS));
      const freeOk = lastFreeBytes === null || lastFreeBytes >= Math.ceil(minFreeBytes * (1 + WICK_RECORDING_HYSTERESIS));
      if (bytesOk && freeOk) full = false;
    }
    if (full && (!prevFull || at - lastFullLogAt >= 600_000)) {
      lastFullLogAt = at;
      log?.(`aster-wick 录制空间到达上限，暂暂停写入（库体积 ${(lastBytes / 1048576).toFixed(1)} MiB，剩余 ${lastFreeBytes === null ? '未知' : `${(lastFreeBytes / 1048576).toFixed(0)} MiB`}）`);
    } else if (!full && prevFull) {
      log?.('aster-wick 录制空间已恢复，重新开启写入');
    }
  }

  function resolveSymbolId(symbol: string, stagedSyms: Map<string, number>): number {
    const cached = stagedSyms.get(symbol) ?? symbolIds.get(symbol);
    if (cached !== undefined) return cached;
    stmts.insertSym.run(symbol);
    const row = stmts.getSym.get(symbol) as { id: number } | undefined;
    if (!row) throw new Error(`无法创建录制币种索引 ${symbol}`);
    stagedSyms.set(symbol, row.id);
    return row.id;
  }

  // Rows written before chunk storage still live in rec_books / rec_agg_trades, so a leg's tail is the larger of both.
  function committedTail(stream: WickRecStream, symId: number): number | undefined {
    const legacy = (stream === 2 ? stmts.maxTradeK.get(symId) : stmts.maxBookK.get(stream, symId)) as { k: number | null } | undefined;
    const chunk = stmts.maxLegK.get(stream, symId) as { k: number | null } | undefined;
    const a = typeof legacy?.k === 'number' ? legacy.k : undefined;
    const b = typeof chunk?.k === 'number' ? chunk.k : undefined;
    if (a === undefined) return b;
    return b === undefined ? a : Math.max(a, b);
  }

  function readBookTail(venue: RecordingVenueCode, symId: number, stagedTails: Map<string, number | undefined>): number | undefined {
    const key = `${venue}:${symId}`;
    if (stagedTails.has(key)) return stagedTails.get(key);
    if (bookTails.has(key)) return bookTails.get(key);
    const val = committedTail(venue, symId);
    stagedTails.set(key, val);
    return val;
  }

  function readTradeTail(symId: number, stagedTails: Map<number, number | undefined>): number | undefined {
    if (stagedTails.has(symId)) return stagedTails.get(symId);
    if (tradeTails.has(symId)) return tradeTails.get(symId);
    const val = committedTail(2, symId);
    stagedTails.set(symId, val);
    return val;
  }

  function insertChunk(win: number, sealed: boolean, legs: readonly WickRecLeg[]): void {
    const present = legs.filter(l => l.rows.length > 0);
    if (present.length === 0) return;
    const data = encodeWickRecChunk(present, sealed ? WICK_REC_SEALED_ZSTD_LEVEL : WICK_REC_SEGMENT_ZSTD_LEVEL);
    const rowCount = present.reduce((sum, l) => sum + l.rows.length, 0);
    const chunkId = Number(stmts.insertChunk.run(win, sealed ? 1 : 0, rowCount, data).lastInsertRowid);
    for (const leg of present) {
      stmts.insertChunkLeg.run(leg.stream, leg.symId, leg.rows[leg.rows.length - 1]!.k, chunkId, leg.rows[0]!.k, leg.rows.length);
    }
  }

  /**
   * Merge the per-batch segments of a settled window into sealed chunks compressed at the high level.
   * Segments are taken in write order and a sealed chunk stops growing at COMPACT_MAX_ROWS, so memory stays bounded
   * however busy the window was. Chunks sealed earlier are left alone; rows that arrive late get a chunk of their own.
   */
  function compactWindow(win: number): void {
    const pending = stmts.winChunks.all(win) as { id: number; row_count: number }[];
    let group: number[] = [];
    let rows = 0;
    for (const c of pending) {
      if (group.length > 0 && rows + c.row_count > compactMaxRows) {
        sealSegments(win, group);
        group = [];
        rows = 0;
      }
      group.push(c.id);
      rows += c.row_count;
    }
    if (group.length > 0) sealSegments(win, group);
  }

  function sealSegments(win: number, ids: readonly number[]): void {
    const merged = new Map<string, WickRecLeg>();
    const oldLegs: [number, number, number][] = [];
    for (const id of ids) {
      const c = stmts.chunkData.get(id) as { data: Uint8Array } | undefined;
      if (!c) continue;
      for (const leg of decodeWickRecChunk(c.data)) {
        if (leg.rows.length === 0) continue;
        oldLegs.push([leg.stream, leg.symId, leg.rows[leg.rows.length - 1]!.k]);
        const key = `${leg.stream}:${leg.symId}`;
        const into = merged.get(key);
        if (!into) {
          merged.set(key, leg);
          continue;
        }
        const target = into.rows as { k: number }[];
        for (const row of leg.rows) target.push(row);
      }
    }
    for (const leg of merged.values()) {
      const rows = leg.rows as { k: number }[];
      if (rows.some((r, i) => i > 0 && r.k <= rows[i - 1]!.k)) rows.sort((a, b) => a.k - b.k);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [stream, symId, kMax] of oldLegs) stmts.deleteChunkLeg.run(stream, symId, kMax);
      for (const id of ids) stmts.deleteChunk.run(id);
      insertChunk(win, true, [...merged.values()]);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function applySessionOps(sessions: readonly RecordingSessionOp[]): void {
    for (const s of sessions) {
      if (s.op === 'start') {
        stmts.closeStaleSessions.run(s.at, 'interrupted');
        stmts.insertSession.run(s.sessionId, s.at, s.reason ?? 'shadow_start', s.configRevision ?? 1, s.configJson ?? '{}');
      } else if (s.op === 'config') {
        stmts.endOpenSessions.run(s.at, s.reason ?? 'config_updated', s.sessionId);
        stmts.insertSession.run(s.sessionId, s.at, s.reason ?? 'config_updated', s.configRevision ?? 1, s.configJson ?? '{}');
      } else if (s.op === 'end') {
        stmts.endOpenSessions.run(s.at, s.reason ?? 'shadow_stop', s.sessionId);
      }
    }
  }

  function writeBatch(batch: WickRecordingBatch): WickRecordingAck {
    const at = now();
    evaluateSpace(at);
    const totalInput = batch.books.length + batch.trades.length + batch.events.length + batch.scans.length;
    if (full) {
      // Still persist tiny session start/end metadata so rec_sessions never leaks unclosed rows when disk is full
      if (batch.sessions.length > 0) {
        try {
          db.exec('BEGIN IMMEDIATE');
          try {
            applySessionOps(batch.sessions);
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw err;
          }
        } catch { /* ignore session metadata write error under full disk */ }
      }
      return {
        batchId: batch.batchId,
        ok: totalInput === 0,
        written: { books: 0, trades: 0, events: 0, scans: 0 },
        dropped: totalInput,
        bytes: lastBytes,
        freeBytes: lastFreeBytes,
        full: true,
        at,
        error: totalInput > 0 ? '录制空间达到上限，已暂停写入' : null,
      };
    }

    const stagedSyms = new Map<string, number>();
    const stagedBookTails = new Map<string, number | undefined>();
    const stagedTradeTails = new Map<number, number | undefined>();
    const stagedOverflowBook = new Set<string>(overflowBookGap);
    const stagedOverflowTrade = new Set<number>(overflowTradeGap);

    let writtenBooks = 0;
    let writtenTrades = 0;
    let writtenEvents = 0;
    let writtenScans = 0;
    let dropped = 0;

    const stagedWindows = new Map<number, Map<string, WickRecLeg>>();
    const stageRow = (stream: WickRecStream, symId: number, row: WickRecBookRow | WickRecTradeRow): void => {
      const win = Math.floor(Math.floor(row.k / WICK_RECORDING_SEQ_PER_MS) / WICK_RECORDING_WINDOW_MS);
      let legs = stagedWindows.get(win);
      if (!legs) {
        legs = new Map();
        stagedWindows.set(win, legs);
      }
      const key = `${stream}:${symId}`;
      let leg = legs.get(key);
      if (!leg) {
        leg = { stream, symId, rows: [] } as WickRecLeg;
        legs.set(key, leg);
      }
      (leg.rows as (WickRecBookRow | WickRecTradeRow)[]).push(row);
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      applySessionOps(batch.sessions);

      for (const b of batch.books) {
        const symId = resolveSymbolId(b.symbol, stagedSyms);
        const legKey = `${b.venue}:${symId}`;
        let tail = readBookTail(b.venue, symId, stagedBookTails);
        const needGap = (b.gapBefore === true || stagedOverflowBook.has(legKey)) && tail !== undefined;
        const isExplicitGap = b.bid === null && b.ask === null;

        if (needGap && !isExplicitGap) {
          const gapK = allocateNextKey(b.recvMs, tail);
          if (gapK === null) {
            dropped++;
            stagedOverflowBook.add(legKey);
            continue;
          }
          stageRow(b.venue, symId, { k: gapK, srcMs: null, bid: null, ask: null, bidQty: null, askQty: null });
          tail = gapK;
          stagedBookTails.set(legKey, tail);
          stagedOverflowBook.delete(legKey);
          writtenBooks++;
        }

        const nextK = allocateNextKey(b.recvMs, tail);
        if (nextK === null) {
          dropped++;
          stagedOverflowBook.add(legKey);
          continue;
        }
        stageRow(b.venue, symId, { k: nextK, srcMs: b.srcMs, bid: b.bid, ask: b.ask, bidQty: b.bidQty, askQty: b.askQty });
        stagedBookTails.set(legKey, nextK);
        if (isExplicitGap) stagedOverflowBook.delete(legKey);
        writtenBooks++;
      }

      for (const t of batch.trades) {
        const symId = resolveSymbolId(t.symbol, stagedSyms);
        let tail = readTradeTail(symId, stagedTradeTails);
        const needGap = (t.gapBefore === true || stagedOverflowTrade.has(symId)) && tail !== undefined;
        const isExplicitGap = t.price === null && t.qty === null;

        if (needGap && !isExplicitGap) {
          const gapK = allocateNextKey(t.recvMs, tail);
          if (gapK === null) {
            dropped++;
            stagedOverflowTrade.add(symId);
            continue;
          }
          stageRow(2, symId, { k: gapK, tradeMs: null, aggTradeId: null, price: null, qty: null, isBuyerMaker: null });
          tail = gapK;
          stagedTradeTails.set(symId, tail);
          stagedOverflowTrade.delete(symId);
          writtenTrades++;
        }

        const nextK = allocateNextKey(t.recvMs, tail);
        if (nextK === null) {
          dropped++;
          stagedOverflowTrade.add(symId);
          continue;
        }
        stageRow(2, symId, { k: nextK, tradeMs: t.tradeMs, aggTradeId: t.aggTradeId, price: t.price, qty: t.qty, isBuyerMaker: t.isBuyerMaker });
        stagedTradeTails.set(symId, nextK);
        if (isExplicitGap) stagedOverflowTrade.delete(symId);
        writtenTrades++;
      }

      for (const [win, legs] of stagedWindows) insertChunk(win, false, [...legs.values()]);

      for (const sc of batch.scans) {
        const snap = sc.snapshot;
        const info = stmts.insertScan.run(
          sc.sessionId,
          snap.scannedAt,
          snap.active.length,
          snap.excluded.length,
          snap.l205BlockedSymbols.length,
          snap.error,
        );
        const scanId = Number(info.lastInsertRowid);
        for (const u of snap.active) {
          stmts.insertScanItem.run(
            scanId, u.symbol, 'active', u.tier, u.score, u.asterVol24hUsd, u.binanceVol24hUsd,
            u.asterDepth50BpsUsd, u.binanceDepth50BpsUsd, u.binanceSlipBps, u.asterMid, u.binanceMid,
            u.liveBasisBps, u.emaBasisBps, u.asterFundingRatePct, u.binanceFundingRatePct,
            u.nextFundingTime, u.basisPaused ? 1 : 0, u.fundingPaused ? 1 : 0, null, null,
          );
        }
        for (const ex of snap.excluded) {
          stmts.insertScanItem.run(
            scanId, ex.symbol, 'excluded', null, null, null, null,
            null, null, null, null, null,
            null, null, null, null,
            null, null, null, ex.category, ex.reason,
          );
        }
        writtenScans++;
      }

      for (const ev of batch.events) {
        stmts.insertEvent.run(
          ev.at, ev.sessionId, ev.symbol, ev.kind, ev.side, ev.tier, ev.refId,
          ev.price, ev.qty, ev.anchorPrice, ev.targetBps, ev.basisBps, ev.spreadBps,
          ev.mom1sBps, ev.mom5sBps, ev.btc60sBps, ev.detailJson,
        );
        writtenEvents++;
      }

      db.exec('COMMIT');

      for (const [k, v] of stagedSyms) symbolIds.set(k, v);
      for (const [k, v] of stagedBookTails) bookTails.set(k, v);
      for (const [k, v] of stagedTradeTails) tradeTails.set(k, v);
      overflowBookGap.clear();
      for (const k of stagedOverflowBook) overflowBookGap.add(k);
      overflowTradeGap.clear();
      for (const k of stagedOverflowTrade) overflowTradeGap.add(k);

      lastBytes = getBytes();
      lastError = null;
      return {
        batchId: batch.batchId,
        ok: true,
        written: { books: writtenBooks, trades: writtenTrades, events: writtenEvents, scans: writtenScans },
        dropped,
        bytes: lastBytes,
        freeBytes: lastFreeBytes,
        full,
        at,
        error: null,
      };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      // L214: discard in-memory tail caches after failed transaction so next batch re-reads committed SQLite tails
      bookTails.clear();
      tradeTails.clear();
      symbolIds.clear();
      try { loadExistingSymbols(); } catch { /* ignore */ }
      const msg = sanitizeErrorText(error, 160);
      lastError = msg;
      return {
        batchId: batch.batchId,
        ok: false,
        written: { books: 0, trades: 0, events: 0, scans: 0 },
        dropped: totalInput,
        bytes: getBytes(),
        freeBytes: getFreeBytes(),
        full,
        at,
        error: msg,
      };
    }
  }

  function maintain(nowMs: number = now()): WickRecordingStorageStatus {
    const cutoffMs = Math.max(0, Math.floor(nowMs - retentionMs));
    const cutoffK = cutoffMs * WICK_RECORDING_SEQ_PER_MS;
    let pruned = 0;
    try {
      // Read symbol table directly from SQLite so maintenance never stalls even if in-memory cache was cleared
      const symRows = stmts.listSyms.all() as { id: number; symbol: string }[];
      for (const r of symRows) symbolIds.set(r.symbol, r.id);
      const symIds = symRows.map(r => r.id);
      let budget = PRUNE_BATCH_LIMIT;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const symId of symIds) {
          if (budget <= 0) break;
          for (const venue of [0, 1] as const) {
            if (budget <= 0) break;
            const r = stmts.pruneBooks.run(venue, symId, venue, symId, cutoffK, budget);
            const ch = Number(r.changes ?? 0);
            pruned += ch;
            budget -= ch;
          }
          if (budget <= 0) break;
          const rt = stmts.pruneTrades.run(symId, symId, cutoffK, budget);
          const cht = Number(rt.changes ?? 0);
          pruned += cht;
          budget -= cht;
        }
        if (budget > 0) {
          const re = stmts.pruneEvents.run(cutoffMs, Math.min(budget, 10_000));
          pruned += Number(re.changes ?? 0);
        }
        const expiredScans = stmts.listExpiredScanIds.all(cutoffMs) as { id: number }[];
        for (const row of expiredScans) {
          stmts.deleteScanItems.run(row.id);
          stmts.deleteScan.run(row.id);
          pruned++;
        }
        const rs = stmts.pruneSessions.run(cutoffMs);
        pruned += Number(rs.changes ?? 0);
        const cutoffWin = Math.floor(cutoffMs / WICK_RECORDING_WINDOW_MS);
        const expiredRows = Number((stmts.expiredChunkRows.get(cutoffWin) as { n: number }).n ?? 0);
        if (expiredRows > 0) {
          stmts.pruneChunks.run(cutoffWin);
          stmts.pruneChunkLegs.run(cutoffWin * WICK_RECORDING_WINDOW_MS * WICK_RECORDING_SEQ_PER_MS);
          pruned += expiredRows;
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }

      let compacted = 0;
      const settledWin = Math.floor((nowMs - COMPACT_SETTLE_MS) / WICK_RECORDING_WINDOW_MS);
      const dueWins = (stmts.compactWins.all(settledWin, COMPACT_WINDOWS_PER_PASS + failedCompactWins.size) as { win: number }[])
        .map(r => r.win)
        .filter(win => !failedCompactWins.has(win))
        .slice(0, COMPACT_WINDOWS_PER_PASS);
      for (const win of dueWins) {
        try {
          compactWindow(win);
          compacted++;
        } catch (err) {
          // The window stays readable as separate chunks; skip it for this process so later windows still merge.
          failedCompactWins.add(win);
          log?.(`aster-wick 录制分块合并失败（窗口 ${win}）：${sanitizeErrorText(err, 120)}`);
        }
      }

      if (pruned > 0) {
        bookTails.clear();
        tradeTails.clear();
      }
      if (pruned > 0 || compacted > 0) {
        try { db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`); } catch { /* ignore */ }
      }
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {
        try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
      }
      evaluateSpace(nowMs);
      lastError = null;
    } catch (err) {
      lastError = sanitizeErrorText(err, 160);
      evaluateSpace(nowMs);
    }
    return {
      retentionMs,
      bytes: lastBytes,
      freeBytes: lastFreeBytes,
      full,
      checkedAt,
      pruned,
      error: lastError,
    };
  }

  function setRetentionMs(ms: number): boolean {
    if (!validRecordingRetentionMs(ms)) return false;
    retentionMs = ms;
    return true;
  }

  function storageStatus(): WickRecordingStorageStatus {
    return {
      retentionMs,
      bytes: lastBytes,
      freeBytes: lastFreeBytes,
      full,
      checkedAt,
      pruned: 0,
      error: lastError,
    };
  }

  return { writeBatch, maintain, setRetentionMs, storageStatus };
}

// ---- Short-lived read-only HTTP query & export helpers ---------------------------------------------

function openReadOnlyIfExists(dbFile: string): DatabaseSync | null {
  if (!existsSync(dbFile)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500; PRAGMA query_only = ON;');
    return db;
  } catch {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    return null;
  }
}

function hasChunkTables(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'rec_chunk_legs'").get() !== undefined;
}

/**
 * Rows of one leg with lowerExclusive < k < upperExclusive, ascending. Stops once limit + 1 rows are in hand
 * or the decode budget is spent; `horizon` is then the last key the returned rows are complete up to.
 */
function readChunkRows<Row extends { k: number }>(
  db: DatabaseSync,
  stream: WickRecStream,
  symId: number,
  lowerExclusive: number,
  upperExclusive: number,
  limit: number,
  bytesBudget: number,
): { rows: Row[]; horizon: number | null } {
  const rows: Row[] = [];
  if (!hasChunkTables(db)) return { rows, horizon: null };
  const iter = db.prepare(`
    SELECT l.k_max AS k_max, c.data AS data
    FROM rec_chunk_legs l JOIN rec_chunks c ON c.id = l.chunk_id
    WHERE l.stream = ? AND l.sym_id = ? AND l.k_max > ? AND l.k_min < ?
    ORDER BY l.k_max ASC
  `).iterate(stream, symId, lowerExclusive, upperExclusive) as IterableIterator<{ k_max: number; data: Uint8Array }>;
  let bytes = 0;
  let lastKMax: number | null = null;
  for (const chunk of iter) {
    if (rows.length > limit || (bytes > 0 && bytes + chunk.data.length > bytesBudget)) {
      return { rows, horizon: lastKMax };
    }
    bytes += chunk.data.length;
    for (const leg of decodeWickRecChunk(chunk.data, { stream, symId })) {
      for (const row of leg.rows as unknown as Row[]) {
        if (row.k > lowerExclusive && row.k < upperExclusive) rows.push(row);
      }
    }
    lastKMax = chunk.k_max;
  }
  return { rows, horizon: null };
}

function mergeExportPage<Row extends { k: number }>(
  legacy: readonly Row[],
  chunked: { rows: Row[]; horizon: number | null },
  limit: number,
): { page: Row[]; hasMore: boolean; nextAfter: string | null } {
  const all = legacy.length === 0 ? chunked.rows : [...legacy, ...chunked.rows].sort((a, b) => a.k - b.k);
  const hasMore = all.length > limit || chunked.horizon !== null;
  const page = all.length > limit ? all.slice(0, limit) : all;
  const last = page[page.length - 1];
  const cursor = all.length > limit ? last?.k : chunked.horizon ?? last?.k;
  return { page, hasMore, nextAfter: hasMore && cursor !== undefined ? String(cursor) : null };
}

export function queryWickRecordingSummary(dbFile: string, hoursRaw: number, nowMs: number = Date.now()): WickRecordingSummary {
  const hours = Math.max(1, Math.min(720, Number.isFinite(hoursRaw) ? Math.round(hoursRaw) : 24));
  const fromAt = Math.max(0, nowMs - hours * 3_600_000);
  const empty: WickRecordingSummary = {
    exists: false,
    hours,
    fromAt,
    toAt: nowMs,
    bytes: null,
    counts: { sessions: 0, books: 0, trades: 0, scans: 0, events: 0 },
    eventKinds: {},
    symbolsCount: 0,
    earliestAt: null,
    latestAt: null,
    topSymbols: [],
  };
  const db = openReadOnlyIfExists(dbFile);
  if (!db) return empty;
  try {
    const fromK = fromAt * WICK_RECORDING_SEQ_PER_MS;
    const syms = db.prepare('SELECT id, symbol FROM rec_symbols').all() as { id: number; symbol: string }[];
    const sessions = Number((db.prepare('SELECT COUNT(*) AS c FROM rec_sessions WHERE started_at >= ? OR ended_at IS NULL OR ended_at >= ?').get(fromAt, fromAt) as { c: number }).c ?? 0);
    const scans = Number((db.prepare('SELECT COUNT(*) AS c FROM rec_universe_scans WHERE scanned_at >= ?').get(fromAt) as { c: number }).c ?? 0);
    const eventRows = db.prepare('SELECT kind, COUNT(*) AS c FROM rec_events WHERE at >= ? GROUP BY kind').all(fromAt) as { kind: string; c: number }[];
    const eventKinds: Record<string, number> = {};
    let events = 0;
    for (const r of eventRows) {
      eventKinds[r.kind] = Number(r.c);
      events += Number(r.c);
    }

    // Use indexed per-symbol range counts on rec_books / rec_agg_trades to avoid full table scans
    const countBookStmt = db.prepare('SELECT COUNT(*) AS c, MIN(k) AS min_k, MAX(k) AS max_k FROM rec_books WHERE venue = ? AND sym_id = ? AND k >= ?');
    const countTradeStmt = db.prepare('SELECT COUNT(*) AS c, MIN(k) AS min_k, MAX(k) AS max_k FROM rec_agg_trades WHERE sym_id = ? AND k >= ?');
    const countLegStmt = hasChunkTables(db)
      ? db.prepare('SELECT COALESCE(SUM(row_count), 0) AS c, MIN(k_min) AS min_k, MAX(k_max) AS max_k FROM rec_chunk_legs WHERE stream = ? AND sym_id = ? AND k_max >= ?')
      : null;
    // A chunk straddling the range start counts whole, so its earliest key is clamped to the range.
    const chunkCount = (stream: WickRecStream, symId: number): number => {
      if (!countLegStmt) return 0;
      const r = countLegStmt.get(stream, symId, fromK) as { c: number; min_k: number | null; max_k: number | null };
      const cnt = Number(r.c ?? 0);
      if (cnt > 0) {
        trackK(typeof r.min_k === 'number' ? Math.max(r.min_k, fromK) : null);
        trackK(r.max_k);
      }
      return cnt;
    };
    let books = 0;
    let trades = 0;
    let minMs: number | null = null;
    let maxMs: number | null = null;
    let activeSyms = 0;
    const trackK = (k: number | null | undefined) => {
      if (typeof k !== 'number' || !Number.isFinite(k)) return;
      const ms = Math.floor(k / WICK_RECORDING_SEQ_PER_MS);
      if (minMs === null || ms < minMs) minMs = ms;
      if (maxMs === null || ms > maxMs) maxMs = ms;
    };
    for (const s of syms) {
      let symHasData = false;
      for (const venue of [0, 1] as const) {
        const rb = countBookStmt.get(venue, s.id, fromK) as { c: number; min_k: number | null; max_k: number | null };
        const cnt = Number(rb.c ?? 0);
        if (cnt > 0) {
          books += cnt;
          symHasData = true;
          trackK(rb.min_k);
          trackK(rb.max_k);
        }
        const chunkBooks = chunkCount(venue, s.id);
        if (chunkBooks > 0) {
          books += chunkBooks;
          symHasData = true;
        }
      }
      const rt = countTradeStmt.get(s.id, fromK) as { c: number; min_k: number | null; max_k: number | null };
      const tcnt = Number(rt.c ?? 0);
      if (tcnt > 0) {
        trades += tcnt;
        symHasData = true;
        trackK(rt.min_k);
        trackK(rt.max_k);
      }
      const chunkTrades = chunkCount(2, s.id);
      if (chunkTrades > 0) {
        trades += chunkTrades;
        symHasData = true;
      }
      if (symHasData) activeSyms++;
    }

    const evRange = db.prepare('SELECT MIN(at) AS min_at, MAX(at) AS max_at FROM rec_events WHERE at >= ?').get(fromAt) as { min_at: number | null; max_at: number | null };
    if (typeof evRange.min_at === 'number' && (minMs === null || evRange.min_at < minMs)) minMs = evRange.min_at;
    if (typeof evRange.max_at === 'number' && (maxMs === null || evRange.max_at > maxMs)) maxMs = evRange.max_at;

    const symAggRows = db.prepare(`
      SELECT
        symbol,
        SUM(CASE WHEN kind = 'wick_spike' THEN 1 ELSE 0 END) AS spikes,
        MAX(CASE WHEN kind = 'wick_spike' THEN ABS(spread_bps) ELSE NULL END) AS max_spike_bps,
        SUM(CASE WHEN kind = 'momentum_cancel' THEN 1 ELSE 0 END) AS momentum_cancels,
        SUM(CASE WHEN kind = 'shadow_fill' THEN 1 ELSE 0 END) AS shadow_fills,
        SUM(CASE WHEN kind = 'shadow_close' THEN 1 ELSE 0 END) AS shadow_closes
      FROM rec_events
      WHERE at >= ? AND symbol != 'ALL'
      GROUP BY symbol
      ORDER BY shadow_fills DESC, spikes DESC, momentum_cancels DESC, symbol ASC
      LIMIT 15
    `).all(fromAt) as {
      symbol: string;
      spikes: number;
      max_spike_bps: number | null;
      momentum_cancels: number;
      shadow_fills: number;
      shadow_closes: number;
    }[];

    const topSymbols: WickRecordingSymbolSummary[] = symAggRows.map(r => ({
      symbol: r.symbol,
      spikes: Number(r.spikes ?? 0),
      maxSpikeBps: r.max_spike_bps === null ? null : Number(Number(r.max_spike_bps).toFixed(2)),
      momentumCancels: Number(r.momentum_cancels ?? 0),
      shadowFills: Number(r.shadow_fills ?? 0),
      shadowCloses: Number(r.shadow_closes ?? 0),
    }));

    return {
      exists: true,
      hours,
      fromAt,
      toAt: nowMs,
      bytes: dbFileBytes(dbFile),
      counts: { sessions, books, trades, scans, events },
      eventKinds,
      symbolsCount: activeSyms,
      earliestAt: minMs,
      latestAt: maxMs,
      topSymbols,
    };
  } finally {
    db.close();
  }
}

export function queryWickRecordingSessions(dbFile: string, limitRaw: number): WickRecordingSessionRow[] {
  const limit = Math.max(1, Math.min(100, Number.isInteger(limitRaw) ? limitRaw : 50));
  const db = openReadOnlyIfExists(dbFile);
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT id, session_id, started_at, ended_at, start_reason, end_reason, config_revision, config_json
      FROM rec_sessions
      ORDER BY started_at DESC, id DESC
      LIMIT ?
    `).all(limit) as {
      id: number;
      session_id: string;
      started_at: number;
      ended_at: number | null;
      start_reason: string;
      end_reason: string | null;
      config_revision: number;
      config_json: string;
    }[];
    return rows.map(r => {
      let config: WickConfig | null = null;
      try { config = JSON.parse(r.config_json) as WickConfig; } catch { config = null; }
      return {
        id: r.id,
        sessionId: r.session_id,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        startReason: r.start_reason,
        endReason: r.end_reason,
        configRevision: r.config_revision,
        config,
      };
    });
  } finally {
    db.close();
  }
}

export interface WickRecordingExportQuery {
  table: WickRecordingExportTable;
  symbol?: string | null;
  venue?: 'binance' | 'aster' | null;
  kind?: string | null;
  from?: number | null;
  to?: number | null;
  after?: string | null;
  limit?: number;
}

export function parseWickRecordingExportQuery(searchParams: URLSearchParams): WickRecordingExportQuery {
  const rawTable = searchParams.get('table');
  if (rawTable !== 'events' && rawTable !== 'scans' && rawTable !== 'books' && rawTable !== 'trades') {
    throw new ContractError(400, 'invalid_table', 'table 须为 events、scans、books 或 trades');
  }
  const rawSym = searchParams.get('symbol')?.trim().toUpperCase() || null;
  if (rawSym !== null && !SYMBOL_RE.test(rawSym)) {
    throw new ContractError(400, 'invalid_symbol', 'symbol 格式无效');
  }
  const rawVenue = searchParams.get('venue')?.trim().toLowerCase() || null;
  let venue: 'binance' | 'aster' | null = null;
  if (rawVenue !== null) {
    if (rawVenue !== 'binance' && rawVenue !== 'aster') {
      throw new ContractError(400, 'invalid_venue', 'venue 须为 binance 或 aster');
    }
    venue = rawVenue;
  }
  if (rawTable === 'books' && (!rawSym || !venue)) {
    throw new ContractError(400, 'missing_filter', '导出 books 须同时指定 symbol 与 venue (binance 或 aster)');
  }
  if (rawTable === 'trades' && !rawSym) {
    throw new ContractError(400, 'missing_filter', '导出 trades 须指定 symbol');
  }

  const rawKind = searchParams.get('kind')?.trim() || null;
  if (rawKind !== null && !KIND_RE.test(rawKind)) {
    throw new ContractError(400, 'invalid_kind', 'kind 格式无效');
  }

  const parseOptInt = (name: string): number | null => {
    const raw = searchParams.get(name);
    if (raw === null || raw === '') return null;
    if (!/^\d{1,16}$/.test(raw)) throw new ContractError(400, 'invalid_range', `${name} 须为非负整数`);
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n > EXPORT_MAX_TS_MS) {
      throw new ContractError(400, 'invalid_range', `${name} 超出允许时间戳范围`);
    }
    return n;
  };
  const from = parseOptInt('from');
  const to = parseOptInt('to');
  if (from !== null && to !== null && from > to) {
    throw new ContractError(400, 'invalid_range', 'from 不能大于 to');
  }

  const rawAfter = searchParams.get('after');
  let after: string | null = null;
  if (rawAfter !== null && rawAfter !== '') {
    if (!/^\d{1,19}$/.test(rawAfter) || !Number.isSafeInteger(Number(rawAfter))) {
      throw new ContractError(400, 'invalid_cursor', 'after 游标格式无效');
    }
    after = rawAfter;
  }

  const maxLimit = rawTable === 'scans' ? EXPORT_SCANS_MAX_LIMIT : EXPORT_MAX_LIMIT;
  const rawLimit = searchParams.get('limit');
  let limit = Math.min(EXPORT_DEFAULT_LIMIT, maxLimit);
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d{1,5}$/.test(rawLimit)) throw new ContractError(400, 'invalid_limit', `limit 须为 1–${maxLimit} 的整数`);
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) {
      throw new ContractError(400, 'invalid_limit', `limit 须为 1–${maxLimit} 的整数`);
    }
    limit = parsed;
  }

  return { table: rawTable, symbol: rawSym, venue, kind: rawKind, from, to, after, limit };
}

export function queryWickRecordingExport(
  dbFile: string,
  query: WickRecordingExportQuery,
  chunkBytesBudget: number = EXPORT_CHUNK_BYTES_BUDGET,
): WickRecordingExportResult {
  const maxLimit = query.table === 'scans' ? EXPORT_SCANS_MAX_LIMIT : EXPORT_MAX_LIMIT;
  const limit = Math.max(1, Math.min(maxLimit, query.limit ?? Math.min(EXPORT_DEFAULT_LIMIT, maxLimit)));
  const fromBound = query.from !== null && query.from !== undefined ? Math.max(0, Math.min(EXPORT_MAX_TS_MS, Math.floor(query.from))) : null;
  const toBound = query.to !== null && query.to !== undefined ? Math.max(0, Math.min(EXPORT_MAX_TS_MS, Math.floor(query.to))) : null;
  const afterNum = query.after !== null && query.after !== undefined ? Number(query.after) : null;
  const db = openReadOnlyIfExists(dbFile);
  if (!db) return { table: query.table, items: [], nextAfter: null, hasMore: false };

  try {
    if (query.table === 'events') {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (afterNum !== null) { clauses.push('id > ?'); params.push(afterNum); }
      if (fromBound !== null) { clauses.push('at >= ?'); params.push(fromBound); }
      if (toBound !== null) { clauses.push('at <= ?'); params.push(toBound); }
      if (query.symbol) { clauses.push('symbol = ?'); params.push(query.symbol); }
      if (query.kind) { clauses.push('kind = ?'); params.push(query.kind); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(`
        SELECT id, at, session_id, symbol, kind, side, tier, ref_id, price, qty, anchor_price,
               target_bps, basis_bps, spread_bps, mom_1s_bps, mom_5s_bps, btc_60s_bps, detail_json
        FROM rec_events ${where}
        ORDER BY id ASC
        LIMIT ?
      `).all(...params, limit + 1) as Record<string, unknown>[];
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const items = page.map(r => {
        let detail: unknown = null;
        if (typeof r.detail_json === 'string') {
          try { detail = JSON.parse(r.detail_json); } catch { detail = null; }
        }
        return {
          id: r.id,
          at: r.at,
          sessionId: r.session_id,
          symbol: r.symbol,
          kind: r.kind,
          side: r.side,
          tier: r.tier,
          refId: r.ref_id,
          price: r.price,
          qty: r.qty,
          anchorPrice: r.anchor_price,
          targetBps: r.target_bps,
          basisBps: r.basis_bps,
          spreadBps: r.spread_bps,
          mom1sBps: r.mom_1s_bps,
          mom5sBps: r.mom_5s_bps,
          btc60sBps: r.btc_60s_bps,
          detail,
        };
      });
      const last = page[page.length - 1];
      return { table: 'events', items, nextAfter: hasMore && last ? String(last.id) : null, hasMore };
    }

    if (query.table === 'scans') {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (afterNum !== null) { clauses.push('id > ?'); params.push(afterNum); }
      if (fromBound !== null) { clauses.push('scanned_at >= ?'); params.push(fromBound); }
      if (toBound !== null) { clauses.push('scanned_at <= ?'); params.push(toBound); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const scanRows = db.prepare(`
        SELECT id, session_id, scanned_at, active_count, excluded_count, l205_count, error
        FROM rec_universe_scans ${where}
        ORDER BY id ASC
        LIMIT ?
      `).all(...params, limit + 1) as {
        id: number;
        session_id: string;
        scanned_at: number;
        active_count: number;
        excluded_count: number;
        l205_count: number;
        error: string | null;
      }[];
      const hasMore = scanRows.length > limit;
      const page = hasMore ? scanRows.slice(0, limit) : scanRows;
      const byScanId = new Map<number, Record<string, unknown>[]>();
      if (page.length > 0) {
        const placeholders = page.map(() => '?').join(', ');
        const scanIds = page.map(s => s.id);
        const subRows = (query.symbol
          ? db.prepare(`SELECT * FROM rec_universe_items WHERE scan_id IN (${placeholders}) AND symbol = ? ORDER BY scan_id ASC, symbol ASC`).all(...scanIds, query.symbol)
          : db.prepare(`SELECT * FROM rec_universe_items WHERE scan_id IN (${placeholders}) ORDER BY scan_id ASC, status ASC, score DESC, symbol ASC`).all(...scanIds)
        ) as Record<string, unknown>[];
        for (const u of subRows) {
          const sid = Number(u.scan_id);
          let list = byScanId.get(sid);
          if (!list) {
            list = [];
            byScanId.set(sid, list);
          }
          list.push(u);
        }
      }
      const items = page.map(s => {
        const sub = byScanId.get(s.id) ?? [];
        return {
          id: s.id,
          sessionId: s.session_id,
          scannedAt: s.scanned_at,
          activeCount: s.active_count,
          excludedCount: s.excluded_count,
          l205Count: s.l205_count,
          error: s.error,
          items: sub.map(u => ({
            symbol: u.symbol,
            status: u.status,
            tier: u.tier,
            score: u.score,
            asterVol24hUsd: u.aster_vol_24h,
            binanceVol24hUsd: u.bin_vol_24h,
            asterDepth50BpsUsd: u.aster_depth_50,
            binanceDepth50BpsUsd: u.bin_depth_50,
            binanceSlipBps: u.bin_slip_bps,
            asterMid: u.aster_mid,
            binanceMid: u.bin_mid,
            liveBasisBps: u.live_basis_bps,
            emaBasisBps: u.ema_basis_bps,
            asterFundingRatePct: u.aster_funding_pct,
            binanceFundingRatePct: u.bin_funding_pct,
            nextFundingTime: u.next_funding_time,
            basisPaused: u.basis_paused === null ? null : Boolean(u.basis_paused),
            fundingPaused: u.funding_paused === null ? null : Boolean(u.funding_paused),
            excludeCategory: u.exclude_category,
            excludeReason: u.exclude_reason,
          })),
        };
      });
      const last = page[page.length - 1];
      return { table: 'scans', items, nextAfter: hasMore && last ? String(last.id) : null, hasMore };
    }

    const symRow = db.prepare('SELECT id FROM rec_symbols WHERE symbol = ?').get(query.symbol!) as { id: number } | undefined;
    if (!symRow) return { table: query.table, items: [], nextAfter: null, hasMore: false };

    const lowerExclusive = Math.max(
      afterNum ?? -1,
      fromBound !== null ? fromBound * WICK_RECORDING_SEQ_PER_MS - 1 : -1,
    );
    const upperExclusive = toBound !== null ? (toBound + 1) * WICK_RECORDING_SEQ_PER_MS : Number.MAX_SAFE_INTEGER;

    if (query.table === 'books') {
      const venueCode: RecordingVenueCode = query.venue === 'aster' ? 1 : 0;
      const chunked = readChunkRows<WickRecBookRow>(db, venueCode, symRow.id, lowerExclusive, upperExclusive, limit, chunkBytesBudget);
      const legacy = (db.prepare(`
        SELECT k, src_ms AS srcMs, bid, ask, bid_qty AS bidQty, ask_qty AS askQty
        FROM rec_books
        WHERE venue = ? AND sym_id = ? AND k > ? AND k < ? AND k <= ?
        ORDER BY k ASC
        LIMIT ?
      `).all(venueCode, symRow.id, lowerExclusive, upperExclusive, chunked.horizon ?? Number.MAX_SAFE_INTEGER, limit + 1) as unknown as WickRecBookRow[]);
      const { page, hasMore, nextAfter } = mergeExportPage(legacy, chunked, limit);
      const items = page.map(r => ({
        venue: query.venue,
        symbol: query.symbol,
        k: r.k,
        recvMs: Math.floor(r.k / WICK_RECORDING_SEQ_PER_MS),
        srcMs: r.srcMs,
        bid: r.bid,
        ask: r.ask,
        bidQty: r.bidQty,
        askQty: r.askQty,
        gap: r.bid === null && r.ask === null,
      }));
      return { table: 'books', items, nextAfter, hasMore };
    }

    // trades
    const chunked = readChunkRows<WickRecTradeRow>(db, 2, symRow.id, lowerExclusive, upperExclusive, limit, chunkBytesBudget);
    const legacy = (db.prepare(`
      SELECT k, trade_ms AS tradeMs, agg_trade_id AS aggTradeId, price, qty, is_buyer_maker AS maker
      FROM rec_agg_trades
      WHERE sym_id = ? AND k > ? AND k < ? AND k <= ?
      ORDER BY k ASC
      LIMIT ?
    `).all(symRow.id, lowerExclusive, upperExclusive, chunked.horizon ?? Number.MAX_SAFE_INTEGER, limit + 1) as {
      k: number; tradeMs: number | null; aggTradeId: number | null; price: string | null; qty: string | null; maker: number | null;
    }[]).map((r): WickRecTradeRow => ({
      k: r.k,
      tradeMs: r.tradeMs,
      aggTradeId: r.aggTradeId,
      price: r.price,
      qty: r.qty,
      isBuyerMaker: r.maker === null ? null : r.maker === 1,
    }));
    const { page, hasMore, nextAfter } = mergeExportPage(legacy, chunked, limit);
    const items = page.map(r => ({
      symbol: query.symbol,
      k: r.k,
      recvMs: Math.floor(r.k / WICK_RECORDING_SEQ_PER_MS),
      tradeMs: r.tradeMs,
      aggTradeId: r.aggTradeId,
      price: r.price,
      qty: r.qty,
      isBuyerMaker: r.isBuyerMaker,
      gap: r.price === null && r.qty === null,
    }));
    return { table: 'trades', items, nextAfter, hasMore };
  } finally {
    db.close();
  }
}
