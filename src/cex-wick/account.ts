import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { cmp } from '../decimal.ts';
import type { CatchVenueId, VenueSourceKind } from './types.ts';

export interface WickAccount {
  gateAccountId: string | null;
  gateSource: VenueSourceKind;
  bitgetAccountId: string | null;
  bitgetSource: VenueSourceKind;
  binanceAccountId: string;
  binanceSource: 'oil' | 'dedicated';
}

export type WickAccountHint = Partial<WickAccount> & Pick<WickAccount, 'binanceAccountId'>;

const hasTable = (db: DatabaseSync, name: string): boolean =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);

const normId = (value: string | null | undefined): string => value?.trim() ?? '';

function matchVenueField(
  expectedId: string | null,
  expectedSource: VenueSourceKind,
  hintId: string | null | undefined,
  hintSource: VenueSourceKind | undefined,
): boolean {
  return normId(expectedId) === normId(hintId) && (hintSource === undefined || expectedSource === hintSource);
}

export function matchesWickAccount(expected: WickAccount, hint: WickAccountHint): boolean {
  return expected.binanceAccountId === hint.binanceAccountId &&
    (hint.binanceSource === undefined || expected.binanceSource === hint.binanceSource) &&
    matchVenueField(expected.gateAccountId, expected.gateSource, hint.gateAccountId, hint.gateSource) &&
    matchVenueField(expected.bitgetAccountId, expected.bitgetSource, hint.bitgetAccountId, hint.bitgetSource);
}

export function wickAccountScope(account: WickAccount): string {
  return createHash('sha256').update(JSON.stringify([
    account.gateSource,
    normId(account.gateAccountId),
    account.bitgetSource,
    normId(account.bitgetAccountId),
    account.binanceSource,
    account.binanceAccountId,
  ])).digest('hex');
}

export function pendingClosedOrderIds(db: DatabaseSync): string[] {
  const rows = db.prepare(`SELECT client_order_id, filled_qty, accounted_qty, reported_notional, accounted_notional
    FROM wick_orders WHERE mode = 'live' AND closed_at IS NOT NULL AND
      (filled_qty != accounted_qty OR (reported_notional IS NOT NULL AND reported_notional IS NOT accounted_notional))`).all();
  return rows.filter(row => cmp(String(row.filled_qty), String(row.accounted_qty)) !== 0 ||
    (row.reported_notional != null && (row.accounted_notional == null ||
      cmp(String(row.reported_notional), String(row.accounted_notional)) !== 0))).map(row => String(row.client_order_id));
}

export function unsettledWickVenues(db: DatabaseSync): Set<CatchVenueId> {
  const venues = new Set<CatchVenueId>();
  const addVenue = (raw: unknown): void => {
    if (raw === 'gate' || raw === 'bitget') venues.add(raw);
  };
  if (hasTable(db, 'wick_positions')) {
    for (const row of db.prepare("SELECT DISTINCT venue FROM wick_positions WHERE (mode = 'live' AND status != 'closed') OR status = 'attention'").all() as { venue: unknown }[]) {
      addVenue(row.venue);
    }
  }
  if (hasTable(db, 'wick_orders')) {
    for (const row of db.prepare("SELECT DISTINCT venue FROM wick_orders WHERE mode = 'live' AND closed_at IS NULL").all() as { venue: unknown }[]) {
      addVenue(row.venue);
    }
    const pending = pendingClosedOrderIds(db);
    if (pending.length) {
      const stmt = db.prepare('SELECT venue FROM wick_orders WHERE client_order_id = ?');
      for (const id of pending) addVenue(stmt.get(id)?.venue);
    }
  }
  if (hasTable(db, 'wick_hedges')) {
    for (const row of db.prepare("SELECT DISTINCT venue FROM wick_hedges WHERE mode = 'live' AND status IN ('inflight', 'unknown')").all() as { venue: unknown }[]) {
      addVenue(row.venue);
    }
  }
  return venues;
}

export function unsettledWickReasons(db: DatabaseSync, venue?: CatchVenueId): string[] {
  const reasons: string[] = [];
  const filter = venue ? ' AND venue = ?' : '';
  const args = venue ? [venue] : [];
  const count = (sql: string): number => Number(db.prepare(sql).get(...args)?.n ?? 0);
  if (hasTable(db, 'wick_positions')) {
    const live = count(`SELECT COUNT(*) AS n FROM wick_positions WHERE mode = 'live' AND status != 'closed'${filter}`);
    const attention = count(`SELECT COUNT(*) AS n FROM wick_positions WHERE status = 'attention'${filter}`);
    if (live) reasons.push(`本地账本存在 ${live} 笔未平实盘持仓`);
    if (attention) reasons.push(`本地账本存在 ${attention} 笔待人工核对仓位`);
  }
  if (hasTable(db, 'wick_orders')) {
    const open = count(`SELECT COUNT(*) AS n FROM wick_orders WHERE closed_at IS NULL AND mode = 'live'${filter}`);
    if (open) reasons.push(`本地账本存在 ${open} 笔未终结实盘挂单`);
    let pending = pendingClosedOrderIds(db);
    if (venue && pending.length) {
      const stmt = db.prepare('SELECT venue FROM wick_orders WHERE client_order_id = ?');
      pending = pending.filter(id => stmt.get(id)?.venue === venue);
    }
    if (pending.length) reasons.push(`本地账本存在 ${pending.length} 笔已终态但成交待记账的原单`);
  }
  if (hasTable(db, 'wick_hedges')) {
    const hedges = count(`SELECT COUNT(*) AS n FROM wick_hedges WHERE status IN ('inflight', 'unknown')${filter}`);
    if (hedges) reasons.push(`本地账本存在 ${hedges} 笔未结清 Binance 对冲单`);
  }
  return reasons;
}

export function unsettledWickSymbols(db: DatabaseSync): { all: string[]; byVenue: Record<CatchVenueId, string[]> } {
  const all = new Set<string>();
  const byVenue: Record<CatchVenueId, Set<string>> = { gate: new Set(), bitget: new Set() };
  const addRow = (venueRaw: unknown, symRaw: unknown): void => {
    if (typeof symRaw !== 'string' || !symRaw.trim()) return;
    const sym = symRaw.trim().toUpperCase();
    all.add(sym);
    if (venueRaw === 'gate' || venueRaw === 'bitget') byVenue[venueRaw].add(sym);
  };
  const run = (sql: string): void => {
    for (const row of db.prepare(sql).all() as { venue: unknown; symbol: unknown }[]) addRow(row.venue, row.symbol);
  };
  if (hasTable(db, 'wick_positions')) {
    run("SELECT DISTINCT venue, symbol FROM wick_positions WHERE (mode = 'live' AND status != 'closed') OR status = 'attention'");
  }
  if (hasTable(db, 'wick_orders')) {
    run("SELECT DISTINCT venue, symbol FROM wick_orders WHERE mode = 'live' AND closed_at IS NULL");
    const pending = new Set(pendingClosedOrderIds(db));
    if (pending.size) {
      for (const row of db.prepare("SELECT client_order_id, venue, symbol FROM wick_orders WHERE mode = 'live' AND closed_at IS NOT NULL").all() as { client_order_id: unknown; venue: unknown; symbol: unknown }[]) {
        if (pending.has(String(row.client_order_id))) addRow(row.venue, row.symbol);
      }
    }
  }
  if (hasTable(db, 'wick_hedges')) {
    run("SELECT DISTINCT venue, symbol FROM wick_hedges WHERE mode = 'live' AND status IN ('inflight', 'unknown')");
  }
  return {
    all: [...all].sort(),
    byVenue: {
      gate: [...byVenue.gate].sort(),
      bitget: [...byVenue.bitget].sort(),
    },
  };
}

function parseSavedLedgerAccount(raw: unknown): WickAccount | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const obj = JSON.parse(raw) as Partial<WickAccount>;
    if (typeof obj.binanceAccountId !== 'string' || (obj.binanceSource !== 'oil' && obj.binanceSource !== 'dedicated')) {
      return null;
    }
    return {
      gateAccountId: typeof obj.gateAccountId === 'string' && obj.gateAccountId ? obj.gateAccountId : null,
      gateSource: obj.gateSource === 'platform' ? 'platform' : 'dedicated',
      bitgetAccountId: typeof obj.bitgetAccountId === 'string' && obj.bitgetAccountId ? obj.bitgetAccountId : null,
      bitgetSource: obj.bitgetSource === 'platform' ? 'platform' : 'dedicated',
      binanceAccountId: obj.binanceAccountId,
      binanceSource: obj.binanceSource,
    };
  } catch {
    return null;
  }
}

function accountsCompatibleForUnsettled(
  next: WickAccount,
  reference: WickAccount | WickAccountHint,
  unsettledVenues: Set<CatchVenueId>,
): boolean {
  if (next.binanceAccountId !== reference.binanceAccountId) return false;
  if (reference.binanceSource !== undefined && next.binanceSource !== reference.binanceSource) return false;
  if (unsettledVenues.has('gate')) {
    if (!next.gateAccountId || !matchVenueField(next.gateAccountId, next.gateSource, reference.gateAccountId, reference.gateSource)) {
      return false;
    }
  }
  if (unsettledVenues.has('bitget')) {
    if (!next.bitgetAccountId || !matchVenueField(next.bitgetAccountId, next.bitgetSource, reference.bitgetAccountId, reference.bitgetSource)) {
      return false;
    }
  }
  return true;
}

export function verifyWickAccount(db: DatabaseSync, next: WickAccount, last: WickAccountHint | null, reasons: string[]): void {
  if (reasons.length === 0) return;
  const ledger = hasTable(db, 'wick_ledger_account')
    ? db.prepare('SELECT scope, account_json FROM wick_ledger_account WHERE id = 1').get() as { scope?: string; account_json?: string | null } | undefined
    : undefined;
  const saved = hasTable(db, 'wick_runtime_state')
    ? db.prepare(`SELECT gate_account_id AS gateAccountId, gate_source AS gateSource,
        bitget_account_id AS bitgetAccountId, bitget_source AS bitgetSource,
        binance_source AS binanceSource, binance_account_id AS binanceAccountId
      FROM wick_runtime_state WHERE id = 1`).get() as WickAccount | undefined
    : undefined;
  const unsettledVenues = unsettledWickVenues(db);
  const nextScope = wickAccountScope(next);

  let matches = false;
  if (ledger?.scope) {
    if (ledger.scope === nextScope) {
      matches = true;
    } else {
      const prior = parseSavedLedgerAccount(ledger.account_json);
      matches = Boolean(prior && accountsCompatibleForUnsettled(next, prior, unsettledVenues));
    }
  } else {
    matches = Boolean((last || saved) &&
      (!last || accountsCompatibleForUnsettled(next, last, unsettledVenues)) &&
      (!saved || accountsCompatibleForUnsettled(next, saved, unsettledVenues)));
  }

  if (!matches) {
    throw new ContractError(409, 'unsettled_db_account_mismatch',
      `${reasons.join('；')}，请使用经原账本记录确认的原接针账户与 Binance 账户核对结清`);
  }
}

export function bindWickLedger(db: DatabaseSync, account: WickAccount, last: WickAccountHint | null): string {
  const scope = wickAccountScope(account);
  const accountJson = JSON.stringify(account);
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT scope, account_json FROM wick_ledger_account WHERE id = 1').get() as {
      scope?: string;
      account_json?: string | null;
    } | undefined;
    if (previous?.scope !== scope) {
      const reasons = unsettledWickReasons(db);
      verifyWickAccount(db, account, last, reasons);
      if (reasons.length > 0) {
        // Re-bind remaining outstanding orders for unaffected-venue additions under verified ownership.
        const activeOrders = db.prepare(`UPDATE wick_orders SET account_scope = ? WHERE mode = 'live' AND
          (closed_at IS NULL OR position_id IN (SELECT id FROM wick_positions WHERE mode = 'live' AND status != 'closed'))`);
        activeOrders.run(scope);
        const adopt = db.prepare('UPDATE wick_orders SET account_scope = ? WHERE client_order_id = ?');
        for (const id of pendingClosedOrderIds(db)) adopt.run(scope, id);
      }
      db.prepare(`INSERT INTO wick_ledger_account(id, scope, account_json) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET scope = excluded.scope, account_json = excluded.account_json`).run(scope, accountJson);
    } else if (!previous.account_json) {
      db.prepare('UPDATE wick_ledger_account SET account_json = ? WHERE id = 1').run(accountJson);
    }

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
