// Dedicated SQLite persistence for ASTER bilateral GTX unwind (aster-unwind.sqlite).
// Intentionally separated from executor-live.sqlite so rolling back to v0.127.1 never hits schema_newer.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AdlPositionSide } from '../adl-contracts.ts';
import { add, isZero, mul, sub } from '../decimal.ts';
import type { UnwindConfig, UnwindLeg, UnwindOrderState, UnwindTaskStatus, UnwindTimeInForce } from './unwind-contracts.ts';

export const UNWIND_DB_FILE = 'aster-unwind.sqlite';
const UNWIND_SCHEMA_VERSION = 1;
export const UNWIND_RETENTION_DAYS = 90;
const RETENTION_MS = UNWIND_RETENTION_DAYS * 86_400_000;
const FILL_REBUILD_TASK_LIMIT = 12;
const FILL_REBUILD_ORDER_LIMIT = 256;
const NEEDS_FILL_REBUILD = `CASE WHEN json_valid(json) THEN
  json_extract(json, '$.sellLong.missingFillPrice') IS NULL OR json_extract(json, '$.buyShort.missingFillPrice') IS NULL
  ELSE 1 END`;

export class UnwindTaskDataError extends Error {}

interface LegFillTotals {
  filledQty: string;
  filledNotional: string;
  missingFillPrice: boolean;
  missingFillCount?: number;
}

const emptyFillTotals = (): LegFillTotals => ({ filledQty: '0', filledNotional: '0', missingFillPrice: false, missingFillCount: 0 });

function missingPrice(order: UnwindOrderRecord): boolean {
  return !isZero(order.filledQuantity) && (!order.averagePrice || isZero(order.averagePrice));
}

function fillNotional(order: UnwindOrderRecord): string {
  return !order.averagePrice || isZero(order.filledQuantity) ? '0' : mul(order.filledQuantity, order.averagePrice);
}

function knownMissingCount(totals: Pick<UnwindLegRecord, 'missingFillPrice' | 'missingFillCount'>): number | undefined {
  return totals.missingFillCount ?? (totals.missingFillPrice === false ? 0 : undefined);
}

function addOrderFill(totals: LegFillTotals, order: UnwindOrderRecord): void {
  if (isZero(order.filledQuantity)) return;
  totals.filledQty = add(totals.filledQty, order.filledQuantity);
  totals.filledNotional = add(totals.filledNotional, fillNotional(order));
  if (missingPrice(order)) {
    totals.missingFillPrice = true;
    totals.missingFillCount = (totals.missingFillCount ?? 0) + 1;
  }
}

export interface UnwindLegRecord {
  accountId: string;
  pairSide: 'long' | 'short';
  positionSide: AdlPositionSide;
  initialQty: string;
  targetQty: string;
  actualQty: string;
  filledAtActualQty: string;
  filledQty: string;
  filledNotional: string;
  missingFillPrice?: boolean;
  missingFillCount?: number;
  pauseReason: string | null;
}

export interface UnwindMarketSnapshot {
  extBid: string | null;
  extBidQty: string | null;
  extAsk: string | null;
  extAskQty: string | null;
  markPrice?: string | null;
  markAt?: number | null;
  at: number;
  source?: 'ws' | 'rest';
}

export interface UnwindTaskRecord {
  id: string;
  pairId: string;
  symbol: string;
  quoteAsset: string;
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  minNotional: string;
  minPrice: string;
  maxPrice: string;
  status: UnwindTaskStatus;
  config: UnwindConfig;
  sellLong: UnwindLegRecord;
  buyShort: UnwindLegRecord;
  market: UnwindMarketSnapshot | null;
  reason: string | null;
  consecutiveGtxMisses: number;
  lastSceneAt: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  fillRebuild?: { createdAt: number; rowId: number; sellLong: LegFillTotals; buyShort: LegFillTotals };
}

export interface UnwindOrderRecord {
  clientOrderId: string;
  taskId: string;
  leg: UnwindLeg;
  accountId: string;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: AdlPositionSide;
  timeInForce?: UnwindTimeInForce;
  price: string;
  quantity: string;
  orderId: string | null;
  filledQuantity: string;
  averagePrice: string | null;
  fillReportAt?: number;
  state: UnwindOrderState;
  settled: boolean;
  cancels: number;
  cancelNotSentSince: number | null;
  queries: number;
  unknownMissingReads: number;
  exhausted?: boolean;
  exhaustedAt?: number | null;
  note: string | null;
  preparedAt: number;
  sentAt: number | null;
  recoveryStartedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface UnwindOrderPageCursor {
  createdAt: number;
  rowId: number;
  upto: number;
}

export interface UnwindOrderPage {
  orders: UnwindOrderRecord[];
  next: UnwindOrderPageCursor | null;
  upto: number;
}

export interface UnwindLegOrderTotals {
  orders: number;
  filledOrders: number;
  filledQty: string;
  unsettledOrders: number;
  missingPriceOrders: number;
}

export interface UnwindOrderTotals {
  total: number;
  legs: Record<UnwindLeg, UnwindLegOrderTotals> | null;
}

export interface UnwindCommandRow {
  requestId: string;
  kind: string;
  digest: string;
  taskId: string;
  acceptedAt: number;
  responseJson: string;
  sessionDigest: string | null;
}

export const commandDigest = (payload: unknown): string => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

export interface UnwindStore {
  readonly db: DatabaseSync;
  tx<T>(fn: () => T): T;
  getTask(id: string): UnwindTaskRecord | null;
  getActiveTaskForPair(pairId: string): UnwindTaskRecord | null;
  listActiveTasks(): UnwindTaskRecord[];
  listTasksForPair(pairId: string, limit?: number): { tasks: UnwindTaskRecord[]; errors: string[] };
  insertTask(task: UnwindTaskRecord): void;
  updateTask(task: UnwindTaskRecord): void;
  rebuildLegacyFills(at: number, log: (line: string) => void): void;
  getOrder(clientOrderId: string): UnwindOrderRecord | null;
  listOpenOrders(taskId: string): UnwindOrderRecord[];
  listTaskOrders(taskId: string, limit?: number): UnwindOrderRecord[];
  pageTaskOrders(taskId: string, cursor: UnwindOrderPageCursor | null, limit: number): UnwindOrderPage;
  taskOrderTotals(taskId: string, upto: number, scanLimit: number): UnwindOrderTotals;
  insertOrder(order: UnwindOrderRecord): void;
  updateOrder(order: UnwindOrderRecord): void;
  getCommand(requestId: string): UnwindCommandRow | null;
  saveCommand(row: UnwindCommandRow): void;
  bindCommandSession(requestId: string, sessionDigest: string): void;
  prune(cutoff?: number): void;
  close(): void;
}

export function openUnwindStore(dir: string): UnwindStore {
  const db = new DatabaseSync(join(dir, UNWIND_DB_FILE));
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE;');
    const currentVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (currentVersion > UNWIND_SCHEMA_VERSION) throw new Error(`拆单数据库版本 ${currentVersion} 高于当前程序支持的版本`);
    if (currentVersion === 0) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS unwind_tasks (
          id TEXT PRIMARY KEY,
          pair_id TEXT NOT NULL,
          symbol TEXT NOT NULL,
          status TEXT NOT NULL,
          final INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          json TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS unwind_tasks_active_pair ON unwind_tasks(pair_id) WHERE final = 0;
        CREATE INDEX IF NOT EXISTS unwind_tasks_pair_created ON unwind_tasks(pair_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS unwind_orders (
          client_order_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES unwind_tasks(id),
          leg TEXT NOT NULL,
          account_id TEXT NOT NULL,
          state TEXT NOT NULL,
          settled INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS unwind_orders_task ON unwind_orders(task_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS unwind_orders_open ON unwind_orders(task_id) WHERE settled = 0;

        CREATE TABLE IF NOT EXISTS unwind_commands (
          request_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          digest TEXT NOT NULL,
          task_id TEXT NOT NULL,
          accepted_at INTEGER NOT NULL,
          response_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS unwind_commands_accepted ON unwind_commands(accepted_at);
        PRAGMA user_version = ${UNWIND_SCHEMA_VERSION};
      `);
    }
    // The old v1 binary keeps using its original command columns.
    db.exec(`CREATE TABLE IF NOT EXISTS unwind_command_sessions (
      request_id TEXT PRIMARY KEY REFERENCES unwind_commands(request_id) ON DELETE CASCADE,
      session_digest TEXT NOT NULL
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS unwind_tasks_rebuild_fills_safe ON unwind_tasks(created_at DESC) WHERE ${NEEDS_FILL_REBUILD};
      DROP INDEX IF EXISTS unwind_tasks_rebuild_fills;
      CREATE TABLE IF NOT EXISTS unwind_fill_rebuild_errors (
        task_id TEXT PRIMARY KEY REFERENCES unwind_tasks(id) ON DELETE CASCADE, retry_at INTEGER NOT NULL, reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS unwind_fill_retry ON unwind_fill_rebuild_errors(retry_at)`);
  } catch (error) {
    db.close();
    throw error;
  }

  const tx = <T>(fn: () => T): T => {
    if (db.isTransaction) throw new Error('不允许嵌套事务');
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };

  const isFinal = (status: UnwindTaskStatus): number => (status === 'completed' || status === 'canceled' ? 1 : 0);
  function parseTask(row: Record<string, unknown>): UnwindTaskRecord {
    try {
      const task = JSON.parse(String(row.json)) as UnwindTaskRecord;
      if (task?.id === row.id && task.sellLong && task.buyShort && task.config) return task;
    } catch { /* Keep the stored bytes and identify the affected task. */ }
    throw new UnwindTaskDataError(`拆单任务 ${row.id} 的记录损坏，原记录已保留，请核对`);
  }
  const taskFrom = (row: Record<string, unknown> | undefined) => row ? parseTask(row) : null;
  const parseOrder = (row: { json: string } | undefined): UnwindOrderRecord | null => (row ? JSON.parse(row.json) as UnwindOrderRecord : null);

  // The existing (task_id, created_at DESC) index orders timestamp ties by rowid.
  const rebuildTasks = db.prepare(`SELECT id FROM unwind_tasks WHERE ${NEEDS_FILL_REBUILD}
    AND NOT EXISTS (SELECT 1 FROM unwind_fill_rebuild_errors e WHERE e.task_id=unwind_tasks.id) ORDER BY created_at DESC LIMIT ?`);
  const failedTasks = db.prepare('SELECT task_id AS id FROM unwind_fill_rebuild_errors WHERE retry_at<=? ORDER BY retry_at, rowid LIMIT ?');
  const anyFailure = db.prepare('SELECT 1 FROM unwind_fill_rebuild_errors LIMIT 1');
  const saveFailure = db.prepare(`INSERT INTO unwind_fill_rebuild_errors(task_id,retry_at,reason) VALUES(?,?,?)
    ON CONFLICT(task_id) DO UPDATE SET retry_at=excluded.retry_at, reason=excluded.reason`);
  const clearFailure = db.prepare('DELETE FROM unwind_fill_rebuild_errors WHERE task_id=?');
  const rebuildOrders = db.prepare(`SELECT rowid, created_at, json FROM unwind_orders
    WHERE task_id = :task AND created_at = :at AND rowid > :row
    UNION ALL SELECT rowid, created_at, json FROM unwind_orders WHERE task_id = :task AND created_at < :at
    ORDER BY created_at DESC, rowid ASC LIMIT :size`);
  let fillsRebuilt = false;
  // Pages share one rowid ceiling so orders inserted while paging cannot shift the set; same order as rebuildOrders.
  const orderPage = db.prepare(`SELECT rowid, created_at, json FROM unwind_orders
    WHERE task_id = :task AND rowid <= :upto AND created_at = :at AND rowid > :row
    UNION ALL SELECT rowid, created_at, json FROM unwind_orders WHERE task_id = :task AND rowid <= :upto AND created_at < :at
    ORDER BY created_at DESC, rowid ASC LIMIT :size`);
  const orderCeiling = db.prepare('SELECT coalesce(max(rowid), 0) AS upto FROM unwind_orders WHERE task_id = ?');
  const orderCount = db.prepare('SELECT count(*) AS n FROM unwind_orders WHERE task_id = ? AND rowid <= ?');
  const orderFills = db.prepare('SELECT json FROM unwind_orders WHERE task_id = ? AND rowid <= ?');
  const parseTaskOrder = (taskId: string, json: string): UnwindOrderRecord => {
    try {
      const order = JSON.parse(json) as UnwindOrderRecord;
      if (order?.taskId === taskId && (order.leg === 'sellLong' || order.leg === 'buyShort')) return order;
    } catch { /* Reported below with the task it belongs to. */ }
    throw new UnwindTaskDataError(`拆单任务 ${taskId} 有委托记录损坏，原记录已保留，请核对`);
  };

  return {
    db,
    tx,
    getTask: id => taskFrom(db.prepare('SELECT id,json FROM unwind_tasks WHERE id = ?').get(id)),
    getActiveTaskForPair: pairId => taskFrom(db.prepare('SELECT id,json FROM unwind_tasks WHERE pair_id = ? AND final = 0').get(pairId)),
    listActiveTasks() {
      const tasks: UnwindTaskRecord[] = [];
      for (const row of db.prepare('SELECT id,json FROM unwind_tasks WHERE final=0 ORDER BY created_at ASC').all()) {
        try { tasks.push(parseTask(row)); }
        catch (error) { if (!(error instanceof UnwindTaskDataError)) throw error; }
      }
      return tasks;
    },
    listTasksForPair(pairId, limit = 15) {
      const tasks: UnwindTaskRecord[] = [], errors: string[] = [];
      for (const row of db.prepare(`SELECT t.id,t.json,e.reason FROM unwind_tasks t
        LEFT JOIN unwind_fill_rebuild_errors e ON e.task_id=t.id WHERE t.pair_id=? ORDER BY t.created_at DESC LIMIT ?`).all(pairId, limit)) {
        try { tasks.push(parseTask(row)); }
        catch (error) {
          if (!(error instanceof UnwindTaskDataError)) throw error;
          errors.push(error.message);
          continue;
        }
        if (row.reason) errors.push(String(row.reason));
      }
      return { tasks, errors };
    },
    insertTask(task) {
      db.prepare('INSERT INTO unwind_tasks (id, pair_id, symbol, status, final, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(task.id, task.pairId, task.symbol, task.status, isFinal(task.status), task.createdAt, task.updatedAt, JSON.stringify(task));
    },
    updateTask(task) {
      if (task.sellLong.missingFillPrice == null || task.buyShort.missingFillPrice == null) fillsRebuilt = false;
      db.prepare('UPDATE unwind_tasks SET status = ?, final = ?, updated_at = ?, json = ? WHERE id = ?')
        .run(task.status, isFinal(task.status), task.updatedAt, JSON.stringify(task), task.id);
    },
    rebuildLegacyFills(at, log) {
      if (fillsRebuilt) return;
      const candidates = rebuildTasks.all(FILL_REBUILD_TASK_LIMIT);
      candidates.push(...failedTasks.all(at, FILL_REBUILD_TASK_LIMIT - candidates.length));
      if (!candidates.length) fillsRebuilt = !anyFailure.get();
      let remaining = FILL_REBUILD_ORDER_LIMIT;
      for (const row of candidates) {
        if (!remaining) break;
        const id = String(row.id);
        try {
          tx(() => {
            const task = this.getTask(id);
            if (!task || (task.sellLong.missingFillPrice != null && task.buyShort.missingFillPrice != null)) {
              clearFailure.run(id);
              return;
            }
            // Older cursors with a missing price boolean do not say how many original orders lacked prices.
            const previous = task.fillRebuild;
            const canResume = previous && knownMissingCount(previous.sellLong) !== undefined && knownMissingCount(previous.buyShort) !== undefined;
            const cursor = canResume ? previous : {
              createdAt: Number.MAX_SAFE_INTEGER, rowId: 0, sellLong: emptyFillTotals(), buyShort: emptyFillTotals(),
            };
            const rows = rebuildOrders.all({ task: task.id, at: cursor.createdAt, row: cursor.rowId, size: remaining });
            remaining -= rows.length; // A failed write still consumed these reads.
            for (const item of rows) {
              const order = JSON.parse(item.json as string) as UnwindOrderRecord;
              addOrderFill(cursor[order.leg], order);
              cursor.createdAt = item.created_at as number;
              cursor.rowId = item.rowid as number;
            }
            if (remaining === 0) {
              task.fillRebuild = cursor;
            } else {
              // A leg with an existing verified total remains current through per-order deltas.
              for (const leg of ['sellLong', 'buyShort'] as const) {
                if (task[leg].missingFillPrice == null) Object.assign(task[leg], cursor[leg]);
              }
              delete task.fillRebuild;
            }
            this.updateTask(task);
            clearFailure.run(id);
          });
        } catch (error) {
          const reason = error instanceof UnwindTaskDataError ? error.message : `拆单任务 ${id} 的历史成交汇总失败，保留原记录稍后重试`;
          saveFailure.run(id, at + 60_000, reason);
          log(reason);
        }
      }
    },
    getOrder: clientOrderId => parseOrder(db.prepare('SELECT json FROM unwind_orders WHERE client_order_id = ?').get(clientOrderId) as { json: string } | undefined),
    // Sort only open rows, preserving the history index's reverse-rowid order for equal creation times.
    listOpenOrders: taskId => (db.prepare('SELECT json FROM unwind_orders INDEXED BY unwind_orders_open WHERE task_id = ? AND settled = 0 ORDER BY created_at ASC, rowid DESC')
      .all(taskId) as { json: string }[]).map(row => JSON.parse(row.json) as UnwindOrderRecord),
    listTaskOrders: (taskId, limit = 50) => (db.prepare('SELECT json FROM unwind_orders WHERE task_id = ? ORDER BY created_at DESC LIMIT ?').all(taskId, limit) as { json: string }[]).map(row => JSON.parse(row.json) as UnwindOrderRecord),
    pageTaskOrders(taskId, cursor, limit) {
      const upto = cursor?.upto ?? Number((orderCeiling.get(taskId) as { upto: number }).upto);
      const rows = orderPage.all({
        task: taskId, upto, at: cursor?.createdAt ?? Number.MAX_SAFE_INTEGER, row: cursor?.rowId ?? 0, size: limit + 1,
      }) as { rowid: number; created_at: number; json: string }[];
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        orders: page.map(row => parseTaskOrder(taskId, row.json)),
        next: rows.length > limit && last ? { createdAt: Number(last.created_at), rowId: Number(last.rowid), upto } : null,
        upto,
      };
    },
    taskOrderTotals(taskId, upto, scanLimit) {
      const total = Number((orderCount.get(taskId, upto) as { n: number }).n);
      if (total > scanLimit) return { total, legs: null };
      const empty = (): UnwindLegOrderTotals => ({ orders: 0, filledOrders: 0, filledQty: '0', unsettledOrders: 0, missingPriceOrders: 0 });
      const legs: Record<UnwindLeg, UnwindLegOrderTotals> = { sellLong: empty(), buyShort: empty() };
      for (const row of orderFills.all(taskId, upto) as { json: string }[]) {
        const order = parseTaskOrder(taskId, row.json);
        const leg = legs[order.leg];
        leg.orders++;
        if (!order.settled) leg.unsettledOrders++;
        if (isZero(order.filledQuantity)) continue;
        leg.filledOrders++;
        leg.filledQty = add(leg.filledQty, order.filledQuantity);
        if (missingPrice(order)) leg.missingPriceOrders++;
      }
      return { total, legs };
    },
    insertOrder(order) {
      db.prepare('INSERT INTO unwind_orders (client_order_id, task_id, leg, account_id, state, settled, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(order.clientOrderId, order.taskId, order.leg, order.accountId, order.state, order.settled ? 1 : 0, order.createdAt, order.updatedAt, JSON.stringify(order));
    },
    updateOrder(order) {
      db.prepare('UPDATE unwind_orders SET state = ?, settled = ?, updated_at = ?, json = ? WHERE client_order_id = ?')
        .run(order.state, order.settled ? 1 : 0, order.updatedAt, JSON.stringify(order), order.clientOrderId);
    },
    getCommand(requestId) {
      const row = db.prepare(`SELECT c.request_id AS requestId, c.kind, c.digest, c.task_id AS taskId, c.accepted_at AS acceptedAt,
        c.response_json AS responseJson, s.session_digest AS sessionDigest
        FROM unwind_commands c LEFT JOIN unwind_command_sessions s ON s.request_id = c.request_id
        WHERE c.request_id = ?`).get(requestId) as UnwindCommandRow | undefined;
      return row ?? null;
    },
    saveCommand(row) {
      db.prepare('INSERT INTO unwind_commands (request_id, kind, digest, task_id, accepted_at, response_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run(row.requestId, row.kind, row.digest, row.taskId, row.acceptedAt, row.responseJson);
      if (row.sessionDigest !== null) this.bindCommandSession(row.requestId, row.sessionDigest);
    },
    bindCommandSession(requestId, sessionDigest) {
      db.prepare('INSERT INTO unwind_command_sessions (request_id, session_digest) VALUES (?, ?)').run(requestId, sessionDigest);
    },
    prune(cutoff = Date.now() - RETENTION_MS) {
      tx(() => {
        const eligible = `final=1 AND updated_at<? AND json_valid(json)
          AND NOT EXISTS (SELECT 1 FROM unwind_fill_rebuild_errors e WHERE e.task_id=unwind_tasks.id)`;
        db.prepare(`DELETE FROM unwind_orders WHERE task_id IN (SELECT id FROM unwind_tasks WHERE ${eligible})`).run(cutoff);
        db.prepare(`DELETE FROM unwind_tasks WHERE ${eligible}`).run(cutoff);
        db.prepare(`DELETE FROM unwind_commands WHERE accepted_at < ?
        AND NOT EXISTS (SELECT 1 FROM unwind_command_sessions s WHERE s.request_id = unwind_commands.request_id)`).run(cutoff);
      });
    },
    close() {
      if (db.isOpen) db.close();
    },
  };
}

// Called inside the same transaction as the updated original order. Each path changes one order's contribution.
export function updateLegFillTotals(s: UnwindStore, task: UnwindTaskRecord, before: UnwindOrderRecord, after: UnwindOrderRecord): void {
  const qty = sub(after.filledQuantity, before.filledQuantity);
  const notional = sub(fillNotional(after), fillNotional(before));
  const missing = Number(missingPrice(after)) - Number(missingPrice(before));
  const applyDelta = (totals: Pick<UnwindLegRecord, 'filledQty' | 'filledNotional' | 'missingFillPrice' | 'missingFillCount'>) => {
    totals.filledQty = add(totals.filledQty, qty);
    totals.filledNotional = add(totals.filledNotional, notional);
    if (totals.missingFillPrice === undefined) return; // The old notional remains hidden until its bounded rebuild finishes.
    const count = knownMissingCount(totals);
    if (count !== undefined && count + missing >= 0) {
      totals.missingFillCount = count + missing;
      totals.missingFillPrice = totals.missingFillCount > 0;
    } else if (missing < 0) {
      // A legacy 'true' cannot tell us whether this was the last unpriced order.
      delete totals.missingFillPrice;
      delete totals.missingFillCount;
    }
  };
  applyDelta(task[before.leg]);
  const cursor = task.fillRebuild;
  if (!cursor) return;
  if (knownMissingCount(cursor.sellLong) === undefined || knownMissingCount(cursor.buyShort) === undefined) {
    delete task.fillRebuild;
    return;
  }
  // The rebuild reads created_at DESC, rowid ASC. Unvisited rows will supply their updated contribution when scanned.
  const key = s.db.prepare('SELECT created_at, rowid FROM unwind_orders WHERE client_order_id=?').get(before.clientOrderId)!;
  if (Number(key.created_at) > cursor.createdAt || (Number(key.created_at) === cursor.createdAt && Number(key.rowid) <= cursor.rowId)) {
    applyDelta(cursor[before.leg]);
  }
}
