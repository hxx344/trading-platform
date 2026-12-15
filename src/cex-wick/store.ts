// Independent SQLite persistence for cex-wick (cex-wick.sqlite, user_version = 1).
// Completely separate from executor-live.sqlite and legacy aster-wick.sqlite so rollbacks remain lossless.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ContractError, type PageCursor } from '../contracts.ts';
import { cmp, isZero, mul, sub } from '../decimal.ts';
import {
  bindWickLedger,
  unsettledWickReasons,
  unsettledWickSymbols,
  verifyWickAccount,
  type WickAccount,
  type WickAccountHint,
} from './account.ts';
import {
  DEFAULT_WICK_CONFIG,
  normalizeWickConfig,
  type CatchVenueId,
  type VenueSourceKind,
  type WickCommandRecord,
  type WickConfig,
  type WickConfigRow,
  type WickHedgeRecord,
  type WickMode,
  type WickOrderRecord,
  type WickPersistedStatus,
  type WickPositionRecord,
  type WickRuntimeStateRecord,
  type WickTelemetryRecord,
} from './types.ts';

export const WICK_DB_FILE = 'cex-wick.sqlite';
const WICK_SCHEMA_VERSION = 1;
const TELEMETRY_RETENTION_MS = 14 * 86_400_000;
const COMMAND_RETENTION_MS = 30 * 86_400_000;

export const wickCommandDigest = (payload: unknown): string =>
  createHash('sha256').update(JSON.stringify(payload)).digest('hex');

export interface VenueTelemetryMetrics {
  hedgeCount: number;
  p50RoundTripMs: number | null;
  p90RoundTripMs: number | null;
  maxRoundTripMs: number | null;
  p50WsDelayMs: number | null;
  avgSlipBps: number | null;
  avgAdverseSelectionBps: number | null;
  cancelCount: number;
  momentumCancelCount: number;
  gtxRejectCount: number;
  wsOutageCount: number;
}

export interface WickTelemetrySummary extends VenueTelemetryMetrics {
  hours: number;
  byVenue: Record<CatchVenueId, VenueTelemetryMetrics>;
  equityCurve: { at: number; venue: CatchVenueId; mode: WickMode; symbol: string; netPnlUsd: number; cumNetPnlUsd: number }[];
  recentSamples: WickTelemetryRecord[];
}

export interface WickStore {
  readonly db: DatabaseSync;
  tx<T>(fn: () => T): T;
  getConfig(): WickConfigRow;
  saveConfig(config: WickConfig, expectedRevision: number, updatedAt: number): WickConfigRow | null;
  getRuntimeState(): WickRuntimeStateRecord | null;
  saveRuntimeState(state: WickRuntimeStateRecord): void;
  clearRuntimeState(): void;
  upsertOrder(order: WickOrderRecord): void;
  bindOrderPosition(clientOrderId: string, positionId: string, updatedAt: number): void;
  getOrder(clientOrderId: string): WickOrderRecord | null;
  claimOrderFill(order: WickOrderRecord, qty: string, avg: string | null, reportAt: number): { qty: string; notional: string } | null;
  settleOrderAccounting(clientOrderId: string, accountedQty: string, accountedNotional: string | null, accountedAt: number): void;
  listUnaccountedOrders(): WickOrderRecord[];
  listActiveOrders(mode?: WickMode, venue?: CatchVenueId): WickOrderRecord[];
  listOrdersForPosition(positionId: string): WickOrderRecord[];
  pageOrdersForPosition(positionId: string, mode: WickMode, after: { at: number; id: string } | null, limit: number): { items: WickOrderRecord[]; hasMore: boolean };
  upsertPosition(pos: WickPositionRecord): void;
  getPosition(id: string): WickPositionRecord | null;
  listActivePositions(mode?: WickMode, venue?: CatchVenueId): WickPositionRecord[];
  listAttentionPositions(): WickPositionRecord[];
  listClosedPositions(options: { before?: PageCursor | null; limit: number; mode?: WickMode | 'all'; venue?: CatchVenueId | 'all' }): { items: WickPositionRecord[]; hasMore: boolean };
  dailyClosedStats(sinceMs: number, mode: WickMode, venue?: CatchVenueId): { netPnlUsd: number; wins: number; losses: number; total: number; consecutiveLosses: number };
  insertHedge(hedge: WickHedgeRecord): void;
  markLiveHedgeRetry(hedge: WickHedgeRecord, sentAt: number): void;
  updateHedge(hedge: WickHedgeRecord): void;
  getHedge(clientOrderId: string): WickHedgeRecord | null;
  listUnsettledHedges(): WickHedgeRecord[];
  listHedgesForPosition(positionId: string): WickHedgeRecord[];
  pageHedgesForPosition(positionId: string, mode: WickMode, after: { at: number; id: string } | null, limit: number): { items: WickHedgeRecord[]; hasMore: boolean };
  insertTelemetry(row: WickTelemetryRecord): void;
  telemetrySummary(hours: number, nowMs: number, mode?: WickMode | 'all'): WickTelemetrySummary;
  getCommand(requestId: string): WickCommandRecord | null;
  saveCommand(row: WickCommandRecord): void;
  bindCommandSession(requestId: string, sessionDigest: string): void;
  prune(nowMs?: number): void;
  close(): void;
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

const mapCommand = (row: Record<string, unknown>): WickCommandRecord => ({
  requestId: String(row.request_id),
  operation: String(row.operation),
  digest: String(row.digest),
  state: row.state === 'rejected' ? 'rejected' : 'accepted',
  rejectionCode: row.rejection_code === 'invalid_request' || row.rejection_code === 'precondition_failed' || row.rejection_code === 'not_permitted'
    ? row.rejection_code
    : null,
  referenceKind: String(row.reference_kind),
  referenceId: String(row.reference_id),
  acceptedAt: Number(row.accepted_at),
  responseJson: String(row.response_json),
  sessionDigest: row.session_digest === null ? null : String(row.session_digest),
});

interface TelemetryAccumulator {
  rt: number[];
  ws: number[];
  slips: number[];
  adverse: number[];
  cancelCount: number;
  momentumCancelCount: number;
  gtxRejectCount: number;
  wsOutageCount: number;
}

const makeTelemetryAccumulator = (): TelemetryAccumulator => ({
  rt: [],
  ws: [],
  slips: [],
  adverse: [],
  cancelCount: 0,
  momentumCancelCount: 0,
  gtxRejectCount: 0,
  wsOutageCount: 0,
});

function addTelemetrySample(acc: TelemetryAccumulator, sample: WickTelemetryRecord): void {
  if (sample.kind === 'hedge') {
    if (sample.roundTripMs !== null) acc.rt.push(sample.roundTripMs);
    if (sample.wsDelayMs !== null) acc.ws.push(sample.wsDelayMs);
    if (sample.actualSlipBps !== null) acc.slips.push(sample.actualSlipBps);
    if (sample.adverseSelectionBps !== null && sample.adverseSelectionBps !== undefined) {
      acc.adverse.push(sample.adverseSelectionBps);
    }
  } else if (sample.kind === 'cancel') acc.cancelCount++;
  else if (sample.kind === 'momentum_cancel') acc.momentumCancelCount++;
  else if (sample.kind === 'gtx_reject') acc.gtxRejectCount++;
  else if (sample.kind === 'ws_outage') acc.wsOutageCount++;
}

function finalizeTelemetryAccumulator(acc: TelemetryAccumulator): VenueTelemetryMetrics {
  acc.rt.sort((a, b) => a - b);
  acc.ws.sort((a, b) => a - b);
  const avgSlipBps = acc.slips.length ? acc.slips.reduce((s, v) => s + v, 0) / acc.slips.length : null;
  const avgAdverse = acc.adverse.length ? acc.adverse.reduce((s, v) => s + v, 0) / acc.adverse.length : null;
  return {
    hedgeCount: acc.rt.length,
    p50RoundTripMs: percentile(acc.rt, 0.5),
    p90RoundTripMs: percentile(acc.rt, 0.9),
    maxRoundTripMs: acc.rt.length ? acc.rt[acc.rt.length - 1]! : null,
    p50WsDelayMs: percentile(acc.ws, 0.5),
    avgSlipBps: avgSlipBps === null ? null : Number(avgSlipBps.toFixed(2)),
    avgAdverseSelectionBps: avgAdverse === null ? null : Number(avgAdverse.toFixed(2)),
    cancelCount: acc.cancelCount,
    momentumCancelCount: acc.momentumCancelCount,
    gtxRejectCount: acc.gtxRejectCount,
    wsOutageCount: acc.wsOutageCount,
  };
}

export function openWickStore(
  dir: string,
  now: () => number = Date.now,
  account?: WickAccount,
  last: WickAccountHint | null = null,
  options?: { shadowOnly?: boolean },
): WickStore {
  const shadowOnly = Boolean(options?.shadowOnly);
  let scope: string | null = null;
  const db = new DatabaseSync(join(dir, WICK_DB_FILE));
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-2048; PRAGMA temp_store=FILE;');
    const currentVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (currentVersion > WICK_SCHEMA_VERSION) {
      throw new Error(`CEX 接针数据库版本 ${currentVersion} 高于当前程序支持版本 ${WICK_SCHEMA_VERSION}`);
    }
    if (account && currentVersion !== 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'wick_ledger_account'").get()) {
      verifyWickAccount(db, account, last, unsettledWickReasons(db));
    }
    if (currentVersion === 0) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS wick_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          revision INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS wick_ledger_account (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          scope TEXT NOT NULL,
          account_json TEXT
        );

        CREATE TABLE IF NOT EXISTS wick_runtime_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          desired_status TEXT NOT NULL,
          desired_mode TEXT NOT NULL,
          gate_account_id TEXT,
          gate_source TEXT NOT NULL DEFAULT 'dedicated',
          bitget_account_id TEXT,
          bitget_source TEXT NOT NULL DEFAULT 'dedicated',
          binance_source TEXT NOT NULL,
          binance_account_id TEXT NOT NULL,
          pause_reason TEXT,
          halt_reason TEXT,
          loss_cooldown_until INTEGER,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS wick_orders (
          client_order_id TEXT PRIMARY KEY,
          exchange_order_id TEXT,
          venue TEXT NOT NULL,
          mode TEXT NOT NULL,
          symbol TEXT NOT NULL,
          role TEXT NOT NULL,
          tier INTEGER NOT NULL,
          side TEXT NOT NULL,
          price TEXT NOT NULL,
          qty TEXT NOT NULL,
          filled_qty TEXT NOT NULL,
          accounted_qty TEXT NOT NULL DEFAULT '0',
          accounted_notional TEXT,
          accounted_at INTEGER,
          report_at INTEGER,
          reported_notional TEXT,
          order_type TEXT,
          account_scope TEXT,
          status_at INTEGER,
          needs_status_check INTEGER NOT NULL DEFAULT 0,
          price_at INTEGER,
          avg_price TEXT,
          fee_usd TEXT,
          anchor_price TEXT NOT NULL,
          target_bps REAL NOT NULL,
          status TEXT NOT NULL,
          position_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          closed_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS wick_orders_active ON wick_orders(venue, mode, status) WHERE closed_at IS NULL;
        CREATE INDEX IF NOT EXISTS wick_orders_position ON wick_orders(position_id);
        CREATE INDEX IF NOT EXISTS wick_orders_unaccounted ON wick_orders(client_order_id)
          WHERE mode = 'live' AND closed_at IS NOT NULL
            AND (filled_qty != accounted_qty OR (reported_notional IS NOT NULL AND reported_notional IS NOT accounted_notional));

        CREATE TABLE IF NOT EXISTS wick_positions (
          id TEXT PRIMARY KEY,
          venue TEXT NOT NULL,
          mode TEXT NOT NULL,
          symbol TEXT NOT NULL,
          direction TEXT NOT NULL,
          status TEXT NOT NULL,
          catch_qty TEXT NOT NULL,
          catch_avg_price TEXT NOT NULL,
          catch_notional TEXT,
          catch_close_notional TEXT,
          catch_closed_qty TEXT NOT NULL,
          catch_close_avg_price TEXT,
          binance_qty TEXT NOT NULL,
          binance_avg_price TEXT,
          binance_notional TEXT,
          binance_close_notional TEXT,
          binance_closed_qty TEXT NOT NULL,
          binance_close_avg_price TEXT,
          residual_qty TEXT NOT NULL,
          catch_maker_fee_rate TEXT,
          catch_taker_fee_rate TEXT,
          binance_taker_fee_rate TEXT,
          trigger_bin_mid TEXT,
          post_delay_bin_mid TEXT,
          adverse_selection_bps REAL,
          shadow_hedge_delay_ms INTEGER,
          entry_spread_bps REAL,
          exit_spread_bps REAL,
          realized_pnl_usd TEXT,
          fees_usd TEXT,
          net_pnl_usd TEXT,
          opened_at INTEGER NOT NULL,
          hedged_at INTEGER,
          unwinding_at INTEGER,
          closed_at INTEGER,
          attention_reason TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS wick_positions_status ON wick_positions(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS wick_positions_venue_status ON wick_positions(venue, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS wick_positions_closed ON wick_positions(closed_at DESC, id DESC) WHERE status = 'closed';

        CREATE TABLE IF NOT EXISTS wick_hedges (
          client_order_id TEXT PRIMARY KEY,
          position_id TEXT NOT NULL REFERENCES wick_positions(id),
          venue TEXT NOT NULL,
          mode TEXT NOT NULL,
          role TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL,
          order_type TEXT NOT NULL,
          limit_price TEXT,
          qty TEXT NOT NULL,
          filled_qty TEXT NOT NULL,
          avg_price TEXT,
          accounted_notional TEXT,
          fee_usd TEXT,
          status TEXT NOT NULL,
          remote_id TEXT,
          sent_at INTEGER NOT NULL,
          ack_at INTEGER,
          fill_trigger_at INTEGER NOT NULL,
          trigger_bin_mid TEXT,
          post_delay_bin_mid TEXT,
          adverse_selection_bps REAL,
          hedge_delay_ms INTEGER,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS wick_hedges_position ON wick_hedges(position_id, sent_at ASC);
        CREATE INDEX IF NOT EXISTS wick_hedges_unsettled ON wick_hedges(status) WHERE status IN ('inflight', 'unknown');

        CREATE TABLE IF NOT EXISTS wick_telemetry (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          venue TEXT NOT NULL,
          mode TEXT NOT NULL,
          kind TEXT NOT NULL,
          symbol TEXT NOT NULL,
          ws_delay_ms REAL,
          prep_ms REAL,
          round_trip_ms REAL,
          expected_slip_bps REAL,
          actual_slip_bps REAL,
          trigger_bin_mid TEXT,
          post_delay_bin_mid TEXT,
          adverse_selection_bps REAL,
          note TEXT
        );
        CREATE INDEX IF NOT EXISTS wick_telemetry_at ON wick_telemetry(at DESC);

        CREATE TABLE IF NOT EXISTS wick_commands (
          request_id TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          digest TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'accepted',
          rejection_code TEXT,
          reference_kind TEXT NOT NULL,
          reference_id TEXT NOT NULL,
          accepted_at INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          session_digest TEXT
        );
        CREATE INDEX IF NOT EXISTS wick_commands_accepted ON wick_commands(accepted_at DESC);

        PRAGMA user_version = ${WICK_SCHEMA_VERSION};
      `);
    }
    if (shadowOnly) {
      const reasons = unsettledWickReasons(db);
      if (reasons.length > 0) {
        throw new ContractError(
          409,
          'unsettled_live_ledger',
          `${reasons.join('；')}，请先接入原实盘账户核对结清，再切回免 API 观察模式`,
        );
      }
    } else if (account) {
      scope = bindWickLedger(db, account, last);
    }
    const existingCfg = db.prepare('SELECT id FROM wick_config WHERE id = 1').get();
    if (!existingCfg) {
      db.prepare('INSERT INTO wick_config (id, revision, updated_at, json) VALUES (1, 1, ?, ?)').run(now(), JSON.stringify(DEFAULT_WICK_CONFIG));
    }
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }

  let positionsVer = 0;
  let telemetryVer = 0;
  const dailyStatsCache = new Map<string, {
    ver: number;
    sinceMs: number;
    value: { netPnlUsd: number; wins: number; losses: number; total: number; consecutiveLosses: number };
  }>();
  const activePositionsCache = new Map<string, { ver: number; value: WickPositionRecord[] }>();
  type TelemetryStatsPart = Omit<WickTelemetrySummary, 'hours' | 'equityCurve'>;
  const telemetryStatsCache = new Map<string, {
    ver: number;
    sinceLo: number;
    validUntilSince: number;
    value: TelemetryStatsPart;
  }>();
  const equityCurveCache = new Map<string, {
    ver: number;
    sinceLo: number;
    validUntilSince: number;
    value: WickTelemetrySummary['equityCurve'];
  }>();

  const invalidatePositions = (): void => {
    positionsVer++;
    dailyStatsCache.clear();
    activePositionsCache.clear();
    equityCurveCache.clear();
  };
  const invalidateTelemetry = (): void => {
    telemetryVer++;
    telemetryStatsCache.clear();
  };

  let depth = 0;
  function tx<T>(fn: () => T): T {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      invalidatePositions();
      invalidateTelemetry();
      throw error;
    } finally {
      depth--;
    }
  }

  const stmtGetConfig = db.prepare('SELECT revision, updated_at, json FROM wick_config WHERE id = 1');
  const stmtSaveConfig = db.prepare('UPDATE wick_config SET revision = revision + 1, updated_at = ?, json = ? WHERE id = 1 AND revision = ?');
  const stmtGetRuntimeState = db.prepare('SELECT * FROM wick_runtime_state WHERE id = 1');
  const stmtSaveRuntimeState = db.prepare(`
    INSERT INTO wick_runtime_state (
      id, desired_status, desired_mode, gate_account_id, gate_source, bitget_account_id, bitget_source,
      binance_source, binance_account_id, pause_reason, halt_reason, loss_cooldown_until, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      desired_status = excluded.desired_status,
      desired_mode = excluded.desired_mode,
      gate_account_id = excluded.gate_account_id,
      gate_source = excluded.gate_source,
      bitget_account_id = excluded.bitget_account_id,
      bitget_source = excluded.bitget_source,
      binance_source = excluded.binance_source,
      binance_account_id = excluded.binance_account_id,
      pause_reason = excluded.pause_reason,
      halt_reason = excluded.halt_reason,
      loss_cooldown_until = excluded.loss_cooldown_until,
      updated_at = excluded.updated_at
  `);
  const stmtClearRuntimeState = db.prepare('DELETE FROM wick_runtime_state WHERE id = 1');
  const stmtUpsertOrder = db.prepare(`
    INSERT INTO wick_orders (
      client_order_id, exchange_order_id, venue, mode, symbol, role, tier, side, price, qty, filled_qty, accounted_qty,
      avg_price, fee_usd, anchor_price, target_bps, status, position_id, created_at, updated_at, closed_at,
      accounted_notional, accounted_at, report_at, order_type, reported_notional, account_scope, status_at, needs_status_check, price_at
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? IS NULL OR ? = (SELECT scope FROM wick_ledger_account WHERE id = 1)
    ON CONFLICT(client_order_id) DO UPDATE SET
      exchange_order_id = COALESCE(excluded.exchange_order_id, wick_orders.exchange_order_id),
      price = excluded.price,
      anchor_price = excluded.anchor_price,
      target_bps = excluded.target_bps,
      price_at = excluded.price_at,
      filled_qty = excluded.filled_qty,
      avg_price = excluded.avg_price,
      fee_usd = COALESCE(excluded.fee_usd, wick_orders.fee_usd),
      report_at = excluded.report_at,
      status_at = excluded.status_at,
      needs_status_check = excluded.needs_status_check,
      reported_notional = excluded.reported_notional,
      status = excluded.status,
      position_id = COALESCE(excluded.position_id, wick_orders.position_id),
      updated_at = excluded.updated_at,
      closed_at = excluded.closed_at
    WHERE excluded.account_scope IS NULL OR wick_orders.account_scope = excluded.account_scope
  `);
  const stmtGetOrder = db.prepare('SELECT * FROM wick_orders WHERE client_order_id = ?');
  const stmtBindOrderPosition = db.prepare('UPDATE wick_orders SET position_id = COALESCE(position_id, ?), updated_at = ? WHERE client_order_id = ?');
  const stmtUpdateOrderFill = db.prepare('UPDATE wick_orders SET accounted_qty = ?, accounted_notional = ?, accounted_at = ? WHERE client_order_id = ?');
  const stmtUnaccounted = db.prepare(`SELECT * FROM wick_orders WHERE mode = 'live' AND closed_at IS NOT NULL
    AND (filled_qty != accounted_qty OR (reported_notional IS NOT NULL AND reported_notional IS NOT accounted_notional))`);
  const stmtListActiveOrdersAll = db.prepare('SELECT * FROM wick_orders WHERE closed_at IS NULL ORDER BY created_at DESC');
  const stmtListActiveOrdersMode = db.prepare('SELECT * FROM wick_orders WHERE closed_at IS NULL AND mode = ? ORDER BY created_at DESC');
  const stmtListActiveOrdersVenue = db.prepare('SELECT * FROM wick_orders WHERE closed_at IS NULL AND venue = ? ORDER BY created_at DESC');
  const stmtListActiveOrdersModeVenue = db.prepare('SELECT * FROM wick_orders WHERE closed_at IS NULL AND mode = ? AND venue = ? ORDER BY created_at DESC');
  const stmtListOrdersForPosition = db.prepare('SELECT * FROM wick_orders WHERE position_id = ? ORDER BY created_at ASC');
  const stmtPageOrders = db.prepare('SELECT * FROM wick_orders WHERE position_id = ? AND mode = ? ORDER BY created_at ASC, client_order_id ASC LIMIT ?');
  const stmtPageOrdersAfter = db.prepare(`SELECT * FROM wick_orders WHERE position_id = ? AND mode = ?
    AND (created_at > ? OR (created_at = ? AND client_order_id > ?)) ORDER BY created_at ASC, client_order_id ASC LIMIT ?`);
  const stmtUpsertPosition = db.prepare(`
    INSERT INTO wick_positions (
      id, venue, mode, symbol, direction, status, catch_qty, catch_avg_price, catch_notional, catch_close_notional,
      catch_closed_qty, catch_close_avg_price, binance_qty, binance_avg_price, binance_notional, binance_close_notional,
      binance_closed_qty, binance_close_avg_price, residual_qty, catch_maker_fee_rate, catch_taker_fee_rate, binance_taker_fee_rate,
      trigger_bin_mid, post_delay_bin_mid, adverse_selection_bps, shadow_hedge_delay_ms,
      entry_spread_bps, exit_spread_bps, realized_pnl_usd, fees_usd, net_pnl_usd,
      opened_at, hedged_at, unwinding_at, closed_at, attention_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      catch_qty = excluded.catch_qty,
      catch_avg_price = excluded.catch_avg_price,
      catch_notional = excluded.catch_notional,
      catch_close_notional = excluded.catch_close_notional,
      catch_closed_qty = excluded.catch_closed_qty,
      catch_close_avg_price = excluded.catch_close_avg_price,
      binance_qty = excluded.binance_qty,
      binance_avg_price = excluded.binance_avg_price,
      binance_notional = excluded.binance_notional,
      binance_close_notional = excluded.binance_close_notional,
      binance_closed_qty = excluded.binance_closed_qty,
      binance_close_avg_price = excluded.binance_close_avg_price,
      residual_qty = excluded.residual_qty,
      trigger_bin_mid = COALESCE(excluded.trigger_bin_mid, wick_positions.trigger_bin_mid),
      post_delay_bin_mid = COALESCE(excluded.post_delay_bin_mid, wick_positions.post_delay_bin_mid),
      adverse_selection_bps = COALESCE(excluded.adverse_selection_bps, wick_positions.adverse_selection_bps),
      shadow_hedge_delay_ms = COALESCE(excluded.shadow_hedge_delay_ms, wick_positions.shadow_hedge_delay_ms),
      entry_spread_bps = excluded.entry_spread_bps,
      exit_spread_bps = excluded.exit_spread_bps,
      realized_pnl_usd = excluded.realized_pnl_usd,
      fees_usd = excluded.fees_usd,
      net_pnl_usd = excluded.net_pnl_usd,
      hedged_at = excluded.hedged_at,
      unwinding_at = excluded.unwinding_at,
      closed_at = excluded.closed_at,
      attention_reason = excluded.attention_reason,
      updated_at = excluded.updated_at
  `);
  const stmtGetPosition = db.prepare('SELECT * FROM wick_positions WHERE id = ?');
  const stmtListActivePositionsAll = db.prepare("SELECT * FROM wick_positions WHERE status != 'closed' ORDER BY opened_at DESC");
  const stmtListActivePositionsMode = db.prepare("SELECT * FROM wick_positions WHERE status != 'closed' AND mode = ? ORDER BY opened_at DESC");
  const stmtListActivePositionsVenue = db.prepare("SELECT * FROM wick_positions WHERE status != 'closed' AND venue = ? ORDER BY opened_at DESC");
  const stmtListActivePositionsModeVenue = db.prepare("SELECT * FROM wick_positions WHERE status != 'closed' AND mode = ? AND venue = ? ORDER BY opened_at DESC");
  const stmtListAttentionPositions = db.prepare("SELECT * FROM wick_positions WHERE status = 'attention' ORDER BY updated_at DESC");
  const stmtListClosedAll = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedAllBefore = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND (closed_at < ? OR (closed_at = ? AND id < ?)) ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedMode = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND mode = ? ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedModeBefore = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND mode = ? AND (closed_at < ? OR (closed_at = ? AND id < ?)) ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedVenue = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND venue = ? ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedVenueBefore = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND venue = ? AND (closed_at < ? OR (closed_at = ? AND id < ?)) ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedModeVenue = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND mode = ? AND venue = ? ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtListClosedModeVenueBefore = db.prepare("SELECT * FROM wick_positions WHERE status = 'closed' AND mode = ? AND venue = ? AND (closed_at < ? OR (closed_at = ? AND id < ?)) ORDER BY closed_at DESC, id DESC LIMIT ?");
  const stmtDailyClosedStatsAll = db.prepare(
    "SELECT net_pnl_usd FROM wick_positions WHERE status = 'closed' AND mode = ? AND closed_at >= ? AND net_pnl_usd IS NOT NULL ORDER BY closed_at DESC, id DESC",
  );
  const stmtDailyClosedStatsVenue = db.prepare(
    "SELECT net_pnl_usd FROM wick_positions WHERE status = 'closed' AND mode = ? AND venue = ? AND closed_at >= ? AND net_pnl_usd IS NOT NULL ORDER BY closed_at DESC, id DESC",
  );
  const stmtInsertHedge = db.prepare(`
    INSERT INTO wick_hedges (
      client_order_id, position_id, venue, mode, role, attempt, symbol, side, order_type, limit_price,
      qty, filled_qty, avg_price, accounted_notional, fee_usd, status, remote_id, sent_at, ack_at, fill_trigger_at,
      trigger_bin_mid, post_delay_bin_mid, adverse_selection_bps, hedge_delay_ms, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtMarkLiveHedgeRetry = db.prepare(`
    UPDATE wick_hedges SET sent_at = ?
    WHERE client_order_id = ? AND position_id = ? AND venue = ? AND mode = 'live' AND role = ? AND attempt = ?
      AND symbol = ? AND side = ? AND order_type = ? AND limit_price IS ? AND qty = ? AND sent_at = ?
      AND status = 'inflight' AND remote_id IS NULL AND filled_qty = '0' AND ack_at IS NULL
      AND EXISTS (SELECT 1 FROM wick_positions WHERE id = wick_hedges.position_id AND status NOT IN ('attention', 'closed'))
  `);
  const stmtUpdateHedge = db.prepare(`
    UPDATE wick_hedges SET
      filled_qty = ?, avg_price = ?, fee_usd = ?, status = ?, remote_id = ?, ack_at = ?, accounted_notional = ?,
      trigger_bin_mid = ?, post_delay_bin_mid = ?, adverse_selection_bps = ?, hedge_delay_ms = ?, error = ?
    WHERE client_order_id = ?
  `);
  const stmtGetHedge = db.prepare('SELECT * FROM wick_hedges WHERE client_order_id = ?');
  const stmtListUnsettledHedges = db.prepare("SELECT * FROM wick_hedges WHERE status IN ('inflight', 'unknown') ORDER BY sent_at ASC");
  const stmtListHedgesForPosition = db.prepare('SELECT * FROM wick_hedges WHERE position_id = ? ORDER BY sent_at ASC');
  const stmtPageHedges = db.prepare('SELECT * FROM wick_hedges WHERE position_id = ? AND mode = ? ORDER BY sent_at ASC, client_order_id ASC LIMIT ?');
  const stmtPageHedgesAfter = db.prepare(`SELECT * FROM wick_hedges WHERE position_id = ? AND mode = ?
    AND (sent_at > ? OR (sent_at = ? AND client_order_id > ?)) ORDER BY sent_at ASC, client_order_id ASC LIMIT ?`);
  const stmtInsertTelemetry = db.prepare(`
    INSERT INTO wick_telemetry (
      at, venue, mode, kind, symbol, ws_delay_ms, prep_ms, round_trip_ms, expected_slip_bps, actual_slip_bps,
      trigger_bin_mid, post_delay_bin_mid, adverse_selection_bps, note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtTelemetryAll = db.prepare('SELECT * FROM wick_telemetry WHERE at >= ? ORDER BY at DESC LIMIT 2000');
  const stmtTelemetryMode = db.prepare('SELECT * FROM wick_telemetry WHERE at >= ? AND mode = ? ORDER BY at DESC LIMIT 2000');
  const stmtClosedCurveAll = db.prepare(
    "SELECT closed_at, venue, mode, symbol, net_pnl_usd FROM wick_positions WHERE status = 'closed' AND closed_at >= ? AND net_pnl_usd IS NOT NULL ORDER BY closed_at ASC LIMIT 2000",
  );
  const stmtClosedCurveMode = db.prepare(
    "SELECT closed_at, venue, mode, symbol, net_pnl_usd FROM wick_positions WHERE status = 'closed' AND closed_at >= ? AND net_pnl_usd IS NOT NULL AND mode = ? ORDER BY closed_at ASC LIMIT 2000",
  );
  const stmtGetCommand = db.prepare('SELECT * FROM wick_commands WHERE request_id = ?');
  const stmtSaveCommand = db.prepare(`
    INSERT INTO wick_commands (
      request_id, operation, digest, state, rejection_code, reference_kind, reference_id, accepted_at, response_json, session_digest
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtBindCommandSession = db.prepare('UPDATE wick_commands SET session_digest = ? WHERE request_id = ? AND session_digest IS NULL');
  const stmtPruneTelemetry = db.prepare('DELETE FROM wick_telemetry WHERE at < ?');
  const stmtPruneCommands = db.prepare('DELETE FROM wick_commands WHERE accepted_at < ?');

  const mapOrder = (row: Record<string, unknown>): WickOrderRecord => ({
    clientOrderId: String(row.client_order_id),
    exchangeOrderId: row.exchange_order_id === null ? null : String(row.exchange_order_id),
    venue: row.venue as CatchVenueId,
    mode: row.mode as WickMode,
    symbol: String(row.symbol),
    role: row.role as WickOrderRecord['role'],
    tier: Number(row.tier),
    side: row.side as 'buy' | 'sell',
    price: String(row.price),
    qty: String(row.qty),
    filledQty: String(row.filled_qty),
    accountedQty: String(row.accounted_qty ?? '0'),
    accountedNotional: row.accounted_notional as string | null,
    accountedAt: row.accounted_at as number | null,
    reportAt: row.report_at as number | null,
    statusAt: row.status_at as number | null,
    priceAt: row.price_at === null || row.price_at === undefined ? null : Number(row.price_at),
    needsStatusCheck: row.needs_status_check === 1,
    orderType: row.order_type as WickOrderRecord['orderType'],
    avgPrice: row.avg_price === null ? null : String(row.avg_price),
    feeUsd: row.fee_usd === null || row.fee_usd === undefined ? null : String(row.fee_usd),
    anchorPrice: String(row.anchor_price),
    targetBps: Number(row.target_bps),
    status: row.status as WickOrderRecord['status'],
    positionId: row.position_id === null ? null : String(row.position_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
  });

  const mapPosition = (row: Record<string, unknown>): WickPositionRecord => ({
    id: String(row.id),
    venue: row.venue as CatchVenueId,
    mode: row.mode as WickMode,
    symbol: String(row.symbol),
    direction: row.direction as WickPositionRecord['direction'],
    status: row.status as WickPositionRecord['status'],
    catchQty: String(row.catch_qty),
    catchAvgPrice: String(row.catch_avg_price),
    catchNotional: row.catch_notional as string | null,
    catchCloseNotional: row.catch_close_notional as string | null,
    catchClosedQty: String(row.catch_closed_qty),
    catchCloseAvgPrice: row.catch_close_avg_price === null ? null : String(row.catch_close_avg_price),
    binanceQty: String(row.binance_qty),
    binanceAvgPrice: row.binance_avg_price === null ? null : String(row.binance_avg_price),
    binanceNotional: row.binance_notional as string | null,
    binanceCloseNotional: row.binance_close_notional as string | null,
    binanceClosedQty: String(row.binance_closed_qty),
    binanceCloseAvgPrice: row.binance_close_avg_price === null ? null : String(row.binance_close_avg_price),
    residualQty: String(row.residual_qty),
    catchMakerFeeRate: row.catch_maker_fee_rate === null ? null : String(row.catch_maker_fee_rate),
    catchTakerFeeRate: row.catch_taker_fee_rate === null ? null : String(row.catch_taker_fee_rate),
    binanceTakerFeeRate: row.binance_taker_fee_rate === null ? null : String(row.binance_taker_fee_rate),
    triggerBinMid: row.trigger_bin_mid === null ? null : String(row.trigger_bin_mid),
    postDelayBinMid: row.post_delay_bin_mid === null ? null : String(row.post_delay_bin_mid),
    adverseSelectionBps: row.adverse_selection_bps === null ? null : Number(row.adverse_selection_bps),
    shadowHedgeDelayMs: row.shadow_hedge_delay_ms === null ? null : Number(row.shadow_hedge_delay_ms),
    entrySpreadBps: row.entry_spread_bps === null ? null : Number(row.entry_spread_bps),
    exitSpreadBps: row.exit_spread_bps === null ? null : Number(row.exit_spread_bps),
    realizedPnlUsd: row.realized_pnl_usd === null ? null : String(row.realized_pnl_usd),
    feesUsd: row.fees_usd === null ? null : String(row.fees_usd),
    netPnlUsd: row.net_pnl_usd === null ? null : String(row.net_pnl_usd),
    openedAt: Number(row.opened_at),
    hedgedAt: row.hedged_at === null ? null : Number(row.hedged_at),
    unwindingAt: row.unwinding_at === null ? null : Number(row.unwinding_at),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    attentionReason: row.attention_reason === null ? null : String(row.attention_reason),
    updatedAt: Number(row.updated_at),
  });

  const mapHedge = (row: Record<string, unknown>): WickHedgeRecord => ({
    clientOrderId: String(row.client_order_id),
    positionId: String(row.position_id),
    venue: row.venue as CatchVenueId,
    mode: row.mode as WickMode,
    role: row.role as WickHedgeRecord['role'],
    attempt: Number(row.attempt),
    symbol: String(row.symbol),
    side: row.side as 'buy' | 'sell',
    orderType: row.order_type as 'LIMIT_IOC' | 'MARKET',
    limitPrice: row.limit_price === null ? null : String(row.limit_price),
    qty: String(row.qty),
    filledQty: String(row.filled_qty),
    avgPrice: row.avg_price === null ? null : String(row.avg_price),
    accountedNotional: row.accounted_notional as string | null,
    feeUsd: row.fee_usd === null ? null : String(row.fee_usd),
    status: row.status as WickHedgeRecord['status'],
    remoteId: row.remote_id === null ? null : String(row.remote_id),
    sentAt: Number(row.sent_at),
    ackAt: row.ack_at === null ? null : Number(row.ack_at),
    fillTriggerAt: Number(row.fill_trigger_at),
    triggerBinMid: row.trigger_bin_mid === null ? null : String(row.trigger_bin_mid),
    postDelayBinMid: row.post_delay_bin_mid === null ? null : String(row.post_delay_bin_mid),
    adverseSelectionBps: row.adverse_selection_bps === null ? null : Number(row.adverse_selection_bps),
    hedgeDelayMs: row.hedge_delay_ms === null ? null : Number(row.hedge_delay_ms),
    error: row.error === null ? null : String(row.error),
  });

  return {
    db,
    tx,

    getConfig(): WickConfigRow {
      const row = stmtGetConfig.get() as { revision: number; updated_at: number; json: string };
      return {
        config: normalizeWickConfig(JSON.parse(row.json), DEFAULT_WICK_CONFIG),
        revision: row.revision,
        updatedAt: row.updated_at,
      };
    },

    saveConfig(config: WickConfig, expectedRevision: number, updatedAt: number): WickConfigRow | null {
      return tx(() => {
        const res = stmtSaveConfig.run(updatedAt, JSON.stringify(config), expectedRevision);
        if (Number(res.changes) === 0) return null;
        return { config, revision: expectedRevision + 1, updatedAt };
      });
    },

    getRuntimeState(): WickRuntimeStateRecord | null {
      const row = stmtGetRuntimeState.get() as Record<string, unknown> | undefined;
      if (!row) return null;
      const desiredStatus = String(row.desired_status) as WickPersistedStatus;
      const desiredMode = String(row.desired_mode) as WickMode;
      const binanceSource = String(row.binance_source);
      const gateSource = String(row.gate_source ?? 'dedicated') as VenueSourceKind;
      const bitgetSource = String(row.bitget_source ?? 'dedicated') as VenueSourceKind;
      if (
        !['stopped', 'shadow', 'running', 'paused', 'halted'].includes(desiredStatus)
        || (desiredMode !== 'shadow' && desiredMode !== 'live')
        || (binanceSource !== 'oil' && binanceSource !== 'dedicated' && binanceSource !== 'none')
        || (gateSource !== 'dedicated' && gateSource !== 'platform')
        || (bitgetSource !== 'dedicated' && bitgetSource !== 'platform')
      ) {
        return null;
      }
      const rawCooldown = row.loss_cooldown_until === null ? null : Number(row.loss_cooldown_until);
      const rawUpdatedAt = Number(row.updated_at);
      return {
        desiredStatus,
        desiredMode,
        gateAccountId: row.gate_account_id === null ? null : String(row.gate_account_id),
        gateSource,
        bitgetAccountId: row.bitget_account_id === null ? null : String(row.bitget_account_id),
        bitgetSource,
        binanceSource,
        binanceAccountId: String(row.binance_account_id),
        pauseReason: row.pause_reason === null ? null : String(row.pause_reason),
        haltReason: row.halt_reason === null ? null : String(row.halt_reason),
        lossCooldownUntil: rawCooldown !== null && Number.isFinite(rawCooldown) ? rawCooldown : null,
        updatedAt: Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : 0,
      };
    },

    saveRuntimeState(state: WickRuntimeStateRecord): void {
      if (shadowOnly && (state.desiredMode === 'live' || state.desiredStatus === 'running')) {
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式禁止写入实盘运行态');
      }
      stmtSaveRuntimeState.run(
        state.desiredStatus,
        state.desiredMode,
        state.gateAccountId,
        state.gateSource,
        state.bitgetAccountId,
        state.bitgetSource,
        state.binanceSource,
        state.binanceAccountId,
        state.pauseReason,
        state.haltReason,
        state.lossCooldownUntil,
        state.updatedAt,
      );
    },

    clearRuntimeState(): void {
      stmtClearRuntimeState.run();
    },

    upsertOrder(order: WickOrderRecord): void {
      if (shadowOnly && order.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式禁止写入实盘挂单记录');
      }
      const result = stmtUpsertOrder.run(
        order.clientOrderId, order.exchangeOrderId, order.venue, order.mode, order.symbol, order.role, order.tier, order.side,
        order.price, order.qty, order.filledQty, order.accountedQty, order.avgPrice, order.feeUsd ?? null,
        order.anchorPrice, order.targetBps, order.status, order.positionId, order.createdAt, order.updatedAt, order.closedAt,
        order.accountedNotional ?? (isZero(order.accountedQty) ? '0' : null), order.accountedAt ?? null, order.reportAt ?? null, order.orderType ?? null,
        order.avgPrice ? mul(order.filledQty, order.avgPrice) : null, order.mode === 'live' ? scope : null,
        order.statusAt === undefined ? order.reportAt ?? null : order.statusAt,
        order.needsStatusCheck ? 1 : 0,
        order.priceAt === undefined ? (order.statusAt ?? order.reportAt ?? null) : order.priceAt,
        scope, scope,
      );
      if (!result.changes) throw new Error('接针原单的账户归属与当前配置不一致');
    },

    getOrder(clientOrderId: string): WickOrderRecord | null {
      const row = stmtGetOrder.get(clientOrderId) as Record<string, unknown> | undefined;
      if (row?.mode === 'live' && scope && row.account_scope !== scope) throw new Error('接针原单的账户归属未经当前账本确认');
      return row ? mapOrder(row) : null;
    },

    bindOrderPosition(clientOrderId: string, positionId: string, updatedAt: number): void {
      stmtBindOrderPosition.run(positionId, updatedAt, clientOrderId);
    },

    claimOrderFill(order, qty, avg, reportAt) {
      const growth = cmp(qty, order.accountedQty);
      if (growth < 0 || isZero(qty)) return null;
      if (!avg || cmp(avg, '0') <= 0) {
        if (growth === 0) return null;
        throw new Error(`委托 ${order.clientOrderId} 累计成交 ${qty} 缺少成交均价，须核对原单`);
      }
      if (order.accountedNotional == null && !isZero(order.accountedQty)) {
        throw new Error(`委托 ${order.clientOrderId} 缺少已记账金额，须核对旧账`);
      }
      const amount = mul(qty, avg);
      const notional = sub(amount, order.accountedNotional ?? '0');
      if (growth === 0) {
        if (reportAt < (order.accountedAt ?? 0)) return null;
        if (isZero(notional) && reportAt === order.accountedAt) return null;
        if (!isZero(notional) && reportAt === order.accountedAt) throw new Error(`委托 ${order.clientOrderId} 同一时刻的成交金额冲突`);
      } else if (cmp(notional, '0') <= 0) {
        throw new Error(`委托 ${order.clientOrderId} 新增成交的金额无效`);
      }
      stmtUpdateOrderFill.run(qty, amount, reportAt, order.clientOrderId);
      return growth === 0 && isZero(notional) ? null : { qty: sub(qty, order.accountedQty), notional };
    },

    settleOrderAccounting(clientOrderId: string, accountedQty: string, accountedNotional: string | null, accountedAt: number): void {
      stmtUpdateOrderFill.run(accountedQty, accountedNotional, accountedAt, clientOrderId);
    },

    listUnaccountedOrders() {
      return (stmtUnaccounted.all() as Record<string, unknown>[]).map(mapOrder).filter(o => cmp(o.filledQty, o.accountedQty) !== 0 ||
        (o.avgPrice && (o.accountedNotional == null || cmp(mul(o.filledQty, o.avgPrice), o.accountedNotional) !== 0)));
    },

    listActiveOrders(mode?: WickMode, venue?: CatchVenueId): WickOrderRecord[] {
      const rows = mode && venue
        ? stmtListActiveOrdersModeVenue.all(mode, venue)
        : mode
          ? stmtListActiveOrdersMode.all(mode)
          : venue
            ? stmtListActiveOrdersVenue.all(venue)
            : stmtListActiveOrdersAll.all();
      return (rows as Record<string, unknown>[]).map(mapOrder);
    },

    listOrdersForPosition(positionId: string): WickOrderRecord[] {
      const rows = stmtListOrdersForPosition.all(positionId);
      return (rows as Record<string, unknown>[]).map(mapOrder);
    },

    pageOrdersForPosition(positionId, mode, after, limit) {
      const cap = Math.min(Math.max(1, Math.trunc(limit)), 100);
      const rows = (after
        ? stmtPageOrdersAfter.all(positionId, mode, after.at, after.at, after.id, cap + 1)
        : stmtPageOrders.all(positionId, mode, cap + 1)) as Record<string, unknown>[];
      const hasMore = rows.length > cap;
      return { items: (hasMore ? rows.slice(0, cap) : rows).map(mapOrder), hasMore };
    },

    upsertPosition(pos: WickPositionRecord): void {
      if (shadowOnly && pos.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式禁止写入实盘仓位记录');
      }
      stmtUpsertPosition.run(
        pos.id, pos.venue, pos.mode, pos.symbol, pos.direction, pos.status,
        pos.catchQty, pos.catchAvgPrice, pos.catchNotional ?? null, pos.catchCloseNotional ?? null,
        pos.catchClosedQty, pos.catchCloseAvgPrice,
        pos.binanceQty, pos.binanceAvgPrice, pos.binanceNotional ?? null, pos.binanceCloseNotional ?? null,
        pos.binanceClosedQty, pos.binanceCloseAvgPrice, pos.residualQty,
        pos.catchMakerFeeRate, pos.catchTakerFeeRate, pos.binanceTakerFeeRate,
        pos.triggerBinMid ?? null, pos.postDelayBinMid ?? null, pos.adverseSelectionBps ?? null, pos.shadowHedgeDelayMs ?? null,
        pos.entrySpreadBps, pos.exitSpreadBps, pos.realizedPnlUsd, pos.feesUsd, pos.netPnlUsd,
        pos.openedAt, pos.hedgedAt, pos.unwindingAt, pos.closedAt, pos.attentionReason, pos.updatedAt,
      );
      invalidatePositions();
    },

    getPosition(id: string): WickPositionRecord | null {
      const row = stmtGetPosition.get(id) as Record<string, unknown> | undefined;
      return row ? mapPosition(row) : null;
    },

    listActivePositions(mode?: WickMode, venue?: CatchVenueId): WickPositionRecord[] {
      const cacheKey = `${mode ?? 'all'}:${venue ?? 'all'}`;
      const cached = activePositionsCache.get(cacheKey);
      if (cached && cached.ver === positionsVer) return cached.value.map(pos => ({ ...pos }));
      const rows = mode && venue
        ? stmtListActivePositionsModeVenue.all(mode, venue)
        : mode
          ? stmtListActivePositionsMode.all(mode)
          : venue
            ? stmtListActivePositionsVenue.all(venue)
            : stmtListActivePositionsAll.all();
      const value = (rows as Record<string, unknown>[]).map(mapPosition);
      activePositionsCache.set(cacheKey, { ver: positionsVer, value });
      return value.map(pos => ({ ...pos }));
    },

    listAttentionPositions(): WickPositionRecord[] {
      const rows = stmtListAttentionPositions.all();
      return (rows as Record<string, unknown>[]).map(mapPosition);
    },

    listClosedPositions({ before, limit, mode = 'all', venue = 'all' }): { items: WickPositionRecord[]; hasMore: boolean } {
      const cap = Math.min(Math.max(1, Math.trunc(limit)), 100);
      let rows: Record<string, unknown>[];
      if (mode === 'all' && venue === 'all') {
        rows = (before ? stmtListClosedAllBefore.all(before.at, before.at, before.id, cap + 1) : stmtListClosedAll.all(cap + 1)) as Record<string, unknown>[];
      } else if (mode !== 'all' && venue === 'all') {
        rows = (before ? stmtListClosedModeBefore.all(mode, before.at, before.at, before.id, cap + 1) : stmtListClosedMode.all(mode, cap + 1)) as Record<string, unknown>[];
      } else if (mode === 'all' && venue !== 'all') {
        rows = (before ? stmtListClosedVenueBefore.all(venue, before.at, before.at, before.id, cap + 1) : stmtListClosedVenue.all(venue, cap + 1)) as Record<string, unknown>[];
      } else {
        rows = (before ? stmtListClosedModeVenueBefore.all(mode, venue, before.at, before.at, before.id, cap + 1) : stmtListClosedModeVenue.all(mode, venue, cap + 1)) as Record<string, unknown>[];
      }
      const hasMore = rows.length > cap;
      const items = (hasMore ? rows.slice(0, cap) : rows).map(mapPosition);
      return { items, hasMore };
    },

    dailyClosedStats(sinceMs: number, mode: WickMode, venue?: CatchVenueId) {
      const cacheKey = `${mode}:${venue ?? 'all'}`;
      const cached = dailyStatsCache.get(cacheKey);
      if (cached && cached.ver === positionsVer && cached.sinceMs === sinceMs) {
        return { ...cached.value };
      }
      const rows = (venue
        ? stmtDailyClosedStatsVenue.all(mode, venue, sinceMs)
        : stmtDailyClosedStatsAll.all(mode, sinceMs)) as { net_pnl_usd: string }[];
      let netPnlUsd = 0, wins = 0, losses = 0, consecutiveLosses = 0;
      let streakBroken = false;
      for (const row of rows) {
        const pnl = Number(row.net_pnl_usd);
        if (!Number.isFinite(pnl)) continue;
        netPnlUsd += pnl;
        if (pnl >= 0) {
          wins++;
          streakBroken = true;
        } else {
          losses++;
          if (!streakBroken) consecutiveLosses++;
        }
      }
      const value = { netPnlUsd, wins, losses, total: rows.length, consecutiveLosses };
      dailyStatsCache.set(cacheKey, { ver: positionsVer, sinceMs, value });
      return { ...value };
    },

    insertHedge(hedge: WickHedgeRecord): void {
      if (shadowOnly && hedge.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式禁止写入实盘对冲记录');
      }
      stmtInsertHedge.run(
        hedge.clientOrderId, hedge.positionId, hedge.venue, hedge.mode, hedge.role, hedge.attempt, hedge.symbol,
        hedge.side, hedge.orderType, hedge.limitPrice, hedge.qty, hedge.filledQty, hedge.avgPrice,
        hedge.accountedNotional ?? (isZero(hedge.filledQty) ? '0' : null), hedge.feeUsd, hedge.status,
        hedge.remoteId, hedge.sentAt, hedge.ackAt, hedge.fillTriggerAt,
        hedge.triggerBinMid ?? null, hedge.postDelayBinMid ?? null, hedge.adverseSelectionBps ?? null, hedge.hedgeDelayMs ?? null,
        hedge.error,
      );
    },

    markLiveHedgeRetry(hedge, sentAt): void {
      if (shadowOnly || hedge.mode !== 'live' || !stmtMarkLiveHedgeRetry.run(
        sentAt, hedge.clientOrderId, hedge.positionId, hedge.venue, hedge.role, hedge.attempt,
        hedge.symbol, hedge.side, hedge.orderType, hedge.limitPrice, hedge.qty, hedge.sentAt,
      ).changes) throw new Error('Binance 校时后对冲原单或仓位已变化，禁止重发');
    },

    updateHedge(hedge: WickHedgeRecord): void {
      if (shadowOnly && hedge.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式禁止更新实盘对冲记录');
      }
      stmtUpdateHedge.run(
        hedge.filledQty, hedge.avgPrice, hedge.feeUsd, hedge.status, hedge.remoteId, hedge.ackAt,
        hedge.accountedNotional ?? null, hedge.triggerBinMid ?? null, hedge.postDelayBinMid ?? null,
        hedge.adverseSelectionBps ?? null, hedge.hedgeDelayMs ?? null, hedge.error, hedge.clientOrderId,
      );
    },

    getHedge(clientOrderId: string): WickHedgeRecord | null {
      const row = stmtGetHedge.get(clientOrderId) as Record<string, unknown> | undefined;
      return row ? mapHedge(row) : null;
    },

    listUnsettledHedges(): WickHedgeRecord[] {
      const rows = stmtListUnsettledHedges.all();
      return (rows as Record<string, unknown>[]).map(mapHedge);
    },

    listHedgesForPosition(positionId: string): WickHedgeRecord[] {
      const rows = stmtListHedgesForPosition.all(positionId);
      return (rows as Record<string, unknown>[]).map(mapHedge);
    },

    pageHedgesForPosition(positionId, mode, after, limit) {
      const cap = Math.min(Math.max(1, Math.trunc(limit)), 100);
      const rows = (after
        ? stmtPageHedgesAfter.all(positionId, mode, after.at, after.at, after.id, cap + 1)
        : stmtPageHedges.all(positionId, mode, cap + 1)) as Record<string, unknown>[];
      const hasMore = rows.length > cap;
      return { items: (hasMore ? rows.slice(0, cap) : rows).map(mapHedge), hasMore };
    },

    insertTelemetry(row: WickTelemetryRecord): void {
      if (shadowOnly && row.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式禁止写入实盘遥测记录');
      }
      stmtInsertTelemetry.run(
        row.at, row.venue, row.mode, row.kind, row.symbol, row.wsDelayMs, row.prepMs, row.roundTripMs,
        row.expectedSlipBps, row.actualSlipBps,
        row.triggerBinMid ?? null, row.postDelayBinMid ?? null, row.adverseSelectionBps ?? null, row.note,
      );
      invalidateTelemetry();
    },

    telemetrySummary(hours: number, nowMs: number, mode: WickMode | 'all' = 'all'): WickTelemetrySummary {
      const safeHours = Number.isFinite(hours) ? Math.trunc(hours) : 24;
      const clampedHours = Math.min(Math.max(1, safeHours), 336);
      const since = nowMs - clampedHours * 3_600_000;
      const cacheKey = `${clampedHours}:${mode}`;

      let telEntry = telemetryStatsCache.get(cacheKey);
      if (!telEntry || telEntry.ver !== telemetryVer || since < telEntry.sinceLo || since > telEntry.validUntilSince) {
        const rows = (mode === 'all'
          ? stmtTelemetryAll.all(since)
          : stmtTelemetryMode.all(since, mode)) as Record<string, unknown>[];
        const allAcc = makeTelemetryAccumulator();
        const venueAcc: Record<CatchVenueId, TelemetryAccumulator> = {
          gate: makeTelemetryAccumulator(),
          bitget: makeTelemetryAccumulator(),
        };
        const recentSamples: WickTelemetryRecord[] = [];
        let minTelemetryAt = Infinity;
        for (const r of rows) {
          const at = Number(r.at);
          if (at < minTelemetryAt) minTelemetryAt = at;
          const venue = r.venue as CatchVenueId;
          const sample: WickTelemetryRecord = {
            id: Number(r.id),
            at,
            venue,
            mode: r.mode as WickMode,
            kind: r.kind as WickTelemetryRecord['kind'],
            symbol: String(r.symbol),
            wsDelayMs: r.ws_delay_ms === null ? null : Number(r.ws_delay_ms),
            prepMs: r.prep_ms === null ? null : Number(r.prep_ms),
            roundTripMs: r.round_trip_ms === null ? null : Number(r.round_trip_ms),
            expectedSlipBps: r.expected_slip_bps === null ? null : Number(r.expected_slip_bps),
            actualSlipBps: r.actual_slip_bps === null ? null : Number(r.actual_slip_bps),
            triggerBinMid: r.trigger_bin_mid === null ? null : String(r.trigger_bin_mid),
            postDelayBinMid: r.post_delay_bin_mid === null ? null : String(r.post_delay_bin_mid),
            adverseSelectionBps: r.adverse_selection_bps === null ? null : Number(r.adverse_selection_bps),
            note: r.note === null ? null : String(r.note),
          };
          if (recentSamples.length < 100) recentSamples.push(sample);
          addTelemetrySample(allAcc, sample);
          if (venue === 'gate' || venue === 'bitget') addTelemetrySample(venueAcc[venue], sample);
        }
        const totalMetrics = finalizeTelemetryAccumulator(allAcc);
        if (telemetryStatsCache.size >= 24) telemetryStatsCache.clear();
        telEntry = {
          ver: telemetryVer,
          sinceLo: since,
          validUntilSince: rows.length === 0 ? Infinity : minTelemetryAt,
          value: {
            ...totalMetrics,
            byVenue: {
              gate: finalizeTelemetryAccumulator(venueAcc.gate),
              bitget: finalizeTelemetryAccumulator(venueAcc.bitget),
            },
            recentSamples,
          },
        };
        telemetryStatsCache.set(cacheKey, telEntry);
      }

      let curveEntry = equityCurveCache.get(cacheKey);
      if (!curveEntry || curveEntry.ver !== positionsVer || since < curveEntry.sinceLo || since > curveEntry.validUntilSince) {
        const closedRows = (mode === 'all'
          ? stmtClosedCurveAll.all(since)
          : stmtClosedCurveMode.all(since, mode)) as { closed_at: number; venue: CatchVenueId; mode: WickMode; symbol: string; net_pnl_usd: string }[];
        let cum = 0;
        const equityCurve = closedRows.map(item => {
          const net = Number(item.net_pnl_usd ?? '0');
          cum += Number.isFinite(net) ? net : 0;
          return {
            at: item.closed_at,
            venue: item.venue,
            mode: item.mode,
            symbol: item.symbol,
            netPnlUsd: Number.isFinite(net) ? Number(net.toFixed(4)) : 0,
            cumNetPnlUsd: Number(cum.toFixed(4)),
          };
        });
        if (equityCurveCache.size >= 24) equityCurveCache.clear();
        curveEntry = {
          ver: positionsVer,
          sinceLo: since,
          validUntilSince: closedRows.length === 0 ? Infinity : closedRows[0]!.closed_at,
          value: equityCurve,
        };
        equityCurveCache.set(cacheKey, curveEntry);
      }

      return {
        hours: clampedHours,
        ...telEntry.value,
        equityCurve: curveEntry.value.map(item => ({ ...item })),
        recentSamples: telEntry.value.recentSamples.map(item => ({ ...item })),
      };
    },

    getCommand(requestId: string): WickCommandRecord | null {
      const row = stmtGetCommand.get(requestId) as Record<string, unknown> | undefined;
      return row ? mapCommand(row) : null;
    },

    saveCommand(row: WickCommandRecord): void {
      stmtSaveCommand.run(
        row.requestId, row.operation, row.digest, row.state, row.rejectionCode, row.referenceKind, row.referenceId,
        row.acceptedAt, row.responseJson, row.sessionDigest,
      );
    },

    bindCommandSession(requestId: string, sessionDigest: string): void {
      stmtBindCommandSession.run(sessionDigest, requestId);
    },

    prune(nowMs: number = now()): void {
      const telRes = stmtPruneTelemetry.run(nowMs - TELEMETRY_RETENTION_MS);
      if (Number(telRes.changes) > 0) invalidateTelemetry();
      stmtPruneCommands.run(nowMs - COMMAND_RETENTION_MS);
    },

    close(): void {
      dailyStatsCache.clear();
      activePositionsCache.clear();
      telemetryStatsCache.clear();
      equityCurveCache.clear();
      try { db.close(); } catch { /* ignore */ }
    },
  };
}

/** Clear persisted runtime intent without creating cex-wick.sqlite when absent. */
export function clearWickRuntimeState(dir: string): void {
  const file = join(dir, WICK_DB_FILE);
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wick_runtime_state'").get();
    if (table) db.prepare('DELETE FROM wick_runtime_state').run();
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * Read-only view of cex-wick.sqlite for the main thread while the worker thread owns the writer (L063).
 * Never creates files/tables and never writes.
 */
export function openWickLedgerReader(dir: string): {
  command(requestId: string): WickCommandRecord | null;
  liveOrderSymbols(): { all: string[]; byVenue: Record<CatchVenueId, string[]> };
  unsettledLiveSymbols(): { all: string[]; byVenue: Record<CatchVenueId, string[]> };
  close(): void;
} | null {
  const file = join(dir, WICK_DB_FILE);
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000;');
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }
  return {
    command(requestId) {
      const row = db.prepare('SELECT * FROM wick_commands WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
      return row ? mapCommand(row) : null;
    },
    liveOrderSymbols() {
      const all = new Set<string>();
      const byVenue: Record<CatchVenueId, Set<string>> = { gate: new Set(), bitget: new Set() };
      const rows = db.prepare("SELECT DISTINCT venue, symbol FROM wick_orders WHERE mode = 'live' AND closed_at IS NULL").all() as { venue: unknown; symbol: unknown }[];
      for (const row of rows) {
        if (typeof row.symbol === 'string' && row.symbol) {
          const sym = row.symbol.toUpperCase();
          all.add(sym);
          if (row.venue === 'gate' || row.venue === 'bitget') byVenue[row.venue].add(sym);
        }
      }
      return {
        all: [...all].sort(),
        byVenue: { gate: [...byVenue.gate].sort(), bitget: [...byVenue.bitget].sort() },
      };
    },
    unsettledLiveSymbols() {
      return unsettledWickSymbols(db);
    },
    close() {
      try { db.close(); } catch { /* ignore */ }
    },
  };
}
