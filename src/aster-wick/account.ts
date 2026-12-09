import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { cmp } from '../decimal.ts';

export interface WickAccount {
  asterUser: string;
  binanceAccountId: string;
  binanceSource: 'oil' | 'dedicated';
}

export type WickAccountHint = Omit<WickAccount, 'binanceSource'> & { binanceSource?: WickAccount['binanceSource'] };

const hasTable = (db: DatabaseSync, name: string): boolean =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);

export function matchesWickAccount(expected: WickAccount, hint: WickAccountHint): boolean {
  return expected.asterUser.toLowerCase() === hint.asterUser.toLowerCase() &&
    expected.binanceAccountId === hint.binanceAccountId &&
    (hint.binanceSource === undefined || expected.binanceSource === hint.binanceSource);
}

export function wickAccountScope(account: WickAccount): string {
  return createHash('sha256').update(JSON.stringify([account.asterUser.toLowerCase(), account.binanceSource, account.binanceAccountId])).digest('hex');
}

// Old v1 databases only have quantities. Never convert an exchange decimal to a SQLite REAL.
export function pendingClosedOrderIds(db: DatabaseSync): string[] {
  const amounts = !!db.prepare("SELECT 1 FROM pragma_table_info('wick_orders') WHERE name = 'reported_notional'").get();
  const rows = db.prepare(`SELECT client_order_id, filled_qty, accounted_qty,
      ${amounts ? 'reported_notional, accounted_notional' : 'NULL AS reported_notional, NULL AS accounted_notional'}
    FROM wick_orders WHERE mode = 'live' AND closed_at IS NOT NULL AND
      (filled_qty != accounted_qty ${amounts ? 'OR (reported_notional IS NOT NULL AND reported_notional IS NOT accounted_notional)' : ''})`).all();
  return rows.filter(row => cmp(String(row.filled_qty), String(row.accounted_qty)) !== 0 ||
    (row.reported_notional != null && (row.accounted_notional == null ||
      cmp(String(row.reported_notional), String(row.accounted_notional)) !== 0))).map(row => String(row.client_order_id));
}

export function unsettledWickReasons(db: DatabaseSync): string[] {
  const reasons: string[] = [];
  const count = (sql: string): number => Number(db.prepare(sql).get()?.n);
  if (hasTable(db, 'wick_positions')) {
    const live = count("SELECT COUNT(*) AS n FROM wick_positions WHERE mode = 'live' AND status != 'closed'");
    const attention = count("SELECT COUNT(*) AS n FROM wick_positions WHERE status = 'attention'");
    if (live) reasons.push(`本地账本存在 ${live} 笔未平实盘持仓`);
    if (attention) reasons.push(`本地账本存在 ${attention} 笔待人工核对仓位`);
  }
  if (hasTable(db, 'wick_orders')) {
    const open = count("SELECT COUNT(*) AS n FROM wick_orders WHERE closed_at IS NULL AND mode = 'live'");
    if (open) reasons.push(`本地账本存在 ${open} 笔未终结实盘挂单`);
    const pending = pendingClosedOrderIds(db).length;
    if (pending) reasons.push(`本地账本存在 ${pending} 笔已终态但成交待记账的原单`);
  }
  if (hasTable(db, 'wick_hedges')) {
    const hedges = count("SELECT COUNT(*) AS n FROM wick_hedges WHERE status IN ('inflight', 'unknown')");
    if (hedges) reasons.push(`本地账本存在 ${hedges} 笔未结清 Binance 对冲单`);
  }
  return reasons;
}

/**
 * Symbols the ledger still has open on the live account: unclosed live positions, attention positions, unclosed live
 * orders, closed live orders with fills not yet accounted, and inflight/unknown live hedges (docs/aster-wick.md 22.2
 * item 8). Read only; throws when the ledger cannot be read.
 */
export function unsettledWickSymbols(db: DatabaseSync): string[] {
  const symbols = new Set<string>();
  const add = (sql: string): void => {
    for (const row of db.prepare(sql).all() as { symbol: unknown }[]) {
      if (typeof row.symbol === 'string' && row.symbol.trim()) symbols.add(row.symbol.trim().toUpperCase());
    }
  };
  if (hasTable(db, 'wick_positions')) {
    add("SELECT DISTINCT symbol FROM wick_positions WHERE (mode = 'live' AND status != 'closed') OR status = 'attention'");
  }
  if (hasTable(db, 'wick_orders')) {
    add("SELECT DISTINCT symbol FROM wick_orders WHERE mode = 'live' AND closed_at IS NULL");
    const pending = new Set(pendingClosedOrderIds(db));
    if (pending.size) {
      for (const row of db.prepare("SELECT client_order_id, symbol FROM wick_orders WHERE mode = 'live' AND closed_at IS NOT NULL AND filled_qty != '0'").all() as { client_order_id: unknown; symbol: unknown }[]) {
        if (pending.has(String(row.client_order_id)) && typeof row.symbol === 'string' && row.symbol.trim()) symbols.add(row.symbol.trim().toUpperCase());
      }
    }
  }
  if (hasTable(db, 'wick_hedges')) {
    add("SELECT DISTINCT symbol FROM wick_hedges WHERE mode = 'live' AND status IN ('inflight', 'unknown')");
  }
  return [...symbols].sort();
}

export function verifyWickAccount(db: DatabaseSync, next: WickAccount, last: WickAccountHint | null, reasons: string[]): void {
  if (reasons.length === 0) return;
  const ledger = hasTable(db, 'wick_ledger_account') && db.prepare('SELECT scope FROM wick_ledger_account WHERE id = 1').get();
  const saved = hasTable(db, 'wick_runtime_state') && db.prepare(
    'SELECT aster_account_id AS asterUser, binance_source AS binanceSource, binance_account_id AS binanceAccountId FROM wick_runtime_state WHERE id = 1'
  ).get() as WickAccount | undefined;
  // Only prior ledger evidence can authorize recovery. Neither the new config nor fresh credentials prove old ownership.
  const matches = ledger ? ledger.scope === wickAccountScope(next) :
    ((last || saved) && (!last || matchesWickAccount(next, last)) && (!saved || matchesWickAccount(next, saved)));
  if (!matches) throw new ContractError(409, 'unsettled_db_account_mismatch',
    `${reasons.join('；')}，请使用经原账本记录确认的 Aster 账户和 Binance 账户核对结清`);
}

export function bindWickLedger(db: DatabaseSync, account: WickAccount, last: WickAccountHint | null): string {
  const scope = wickAccountScope(account);
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT scope FROM wick_ledger_account WHERE id = 1').get();
    if (previous?.scope !== scope) {
      const reasons = unsettledWickReasons(db);
      verifyWickAccount(db, account, last, reasons);
      if (!previous && reasons.length) {
        // Historical settled orders may span multiple accounts. Only adopt current outstanding work with proven ownership.
        db.prepare(`UPDATE wick_orders SET account_scope = ? WHERE mode = 'live' AND account_scope IS NULL AND
          (closed_at IS NULL OR position_id IN (SELECT id FROM wick_positions WHERE mode = 'live' AND status != 'closed'))`).run(scope);
        const adopt = db.prepare('UPDATE wick_orders SET account_scope = ? WHERE client_order_id = ? AND account_scope IS NULL');
        for (const id of pendingClosedOrderIds(db)) adopt.run(scope, id);
      }
      db.prepare('INSERT INTO wick_ledger_account(id,scope) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET scope = excluded.scope').run(scope);
    }
    // A database may have been written by an older binary after rollback, or copied with mixed evidence.
    const unowned = db.prepare(`SELECT 1 FROM wick_orders WHERE mode = 'live' AND closed_at IS NULL AND account_scope IS NOT ? LIMIT 1`).get(scope);
    const owner = db.prepare('SELECT account_scope FROM wick_orders WHERE client_order_id = ?');
    if (unowned || pendingClosedOrderIds(db).some(id => owner.get(id)?.account_scope !== scope)) {
      throw new ContractError(409, 'unsettled_db_account_mismatch', '本地未结实盘原单缺少一致的账户归属，请使用原账户核对');
    }
    db.exec('COMMIT');
    return scope;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
