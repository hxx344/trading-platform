// Evidence read back for the one BTCUSDT IOC. The order cumulative and the individual fills can overlap.
import { cmp, fromUnits, units } from '../decimal.ts';
import type { Row } from './client.ts';
import { HEDGE_SYMBOL, perpOrderEvidence, reportedQuantity, venueOrderId, type Hedge, type HedgeEvidence } from './hedge.ts';

interface ExecutionFact {
  id: string;
  linked?: true;
  orderId?: string;
  symbol?: string;
  side?: string;
  kind?: 'trade' | 'funding';
  qty?: string;
}

/** Without an execId, several rows on one order can overlap. Only the largest certain individual size is a floor. */
interface AnonymousFill { orderId: string; linked: boolean; floor: string }

export interface HedgeReconciliation {
  coverage: 'unread' | 'incomplete' | 'complete';
  cursors?: string[];
  /** A crash during a guarded read can lose evidence if the database stopped accepting writes. */
  readGuard?: 'reading' | 'interrupted';
  /** The order reported a fill with missing columns. A corrected cumulative can agree with the identified fills. */
  unverifiedOrderFill?: true;
  executions: ExecutionFact[];
  anonymous?: AnonymousFill[];
  /** Identities explicitly attributed to another link, contract or direction by the link-scoped listings. */
  excluded?: { orderIds: string[]; execIds: string[] };
  /** A possible fill without a recoverable identity (including old aggregate-only journals). */
  unattributedFill?: true;
}

export function restoreHedgeEvidence(hedge: Hedge): HedgeReconciliation {
  if (hedge.reconciliation) return hedge.reconciliation.readGuard === 'reading'
    ? { ...hedge.reconciliation, readGuard: 'interrupted' } : hedge.reconciliation;
  const unattributed = !!hedge.orderId || !!hedge.evidence
    || hedge.message === 'BTC 永续单查不到委托但有成交记录，须到交易所人工核对';
  return { coverage: 'unread', executions: [], ...(unattributed ? { unattributedFill: true } : {}) };
}

const higher = (a: string, b: string): string => cmp(a, b) >= 0 ? a : b;
const execId = (row: Row): string => typeof row.execId === 'string' && row.execId.trim() ? row.execId : '';

function otherIdentity(hedge: Hedge, row: Row): boolean {
  const differs = (value: unknown, expected: string) => typeof value === 'string' && !!value.trim() && value !== expected;
  return differs(row.orderLinkId, hedge.link) || differs(row.symbol, HEDGE_SYMBOL) || differs(row.side, hedge.side);
}

function recordExclusions(journal: HedgeReconciliation, rows: Row[]): HedgeReconciliation {
  if (!rows.length) return journal;
  const orderIds = new Set(journal.excluded?.orderIds), execIds = new Set(journal.excluded?.execIds);
  for (const row of rows) {
    const venue = venueOrderId(row), execution = execId(row);
    if (venue) orderIds.add(venue);
    if (execution) execIds.add(execution);
  }
  if (orderIds.size === (journal.excluded?.orderIds.length ?? 0) && execIds.size === (journal.excluded?.execIds.length ?? 0)) return journal;
  return { ...journal, excluded: { orderIds: [...orderIds], execIds: [...execIds] } };
}

/** Bind the two order identities before attributing any quantity, independently of the order the rows arrived in. */
function summarize(hedge: Hedge, journal: HedgeReconciliation, orderId: string, floor: string, seenOrder: boolean, conflict: boolean, confirmedOrderQty?: string): Partial<Hedge> | null {
  for (const fill of journal.executions) {
    if (!fill.linked || !fill.symbol || !fill.side || !fill.orderId) continue;
    if (orderId && orderId !== fill.orderId) conflict = true;
    else orderId = fill.orderId;
  }
  let total = 0n, incomplete = !!journal.unattributedFill;
  const excludedOrders = new Set(journal.excluded?.orderIds), excludedFills = new Set(journal.excluded?.execIds);
  if (excludedOrders.has(orderId)) conflict = true;
  for (const fill of journal.anonymous ?? []) {
    const owned = fill.linked || (!!orderId && orderId === fill.orderId);
    if (!owned && fill.orderId && (excludedOrders.has(fill.orderId) || orderId)) continue;
    incomplete = true;
    if (owned) {
      floor = higher(floor, fill.floor);
      if (excludedOrders.has(fill.orderId)) conflict = true;
    }
  }
  for (const fill of journal.executions) {
    const owned = fill.linked || (!!orderId && orderId === fill.orderId);
    if (excludedFills.has(fill.id) || (fill.orderId && excludedOrders.has(fill.orderId))) {
      if (owned) conflict = true;
      continue;
    }
    if (fill.kind === 'funding') continue;
    if (!fill.linked && fill.orderId && orderId && fill.orderId !== orderId) continue;
    const matchesOrderId = !!orderId && orderId === fill.orderId;
    const dimensions = !!fill.symbol && !!fill.side;
    if (owned && (dimensions || matchesOrderId) && fill.kind === 'trade' && fill.qty) total += units(fill.qty);
    if (!owned || !dimensions || fill.kind !== 'trade' || !fill.qty) incomplete = true;
  }
  const sent = hedge.orderQty === null ? 0n : units(hedge.orderQty);
  if (journal.unverifiedOrderFill && !incomplete && total > 0n && confirmedOrderQty && units(confirmedOrderQty) === total) {
    journal = { ...journal, unverifiedOrderFill: undefined };
  }
  incomplete ||= !!journal.unverifiedOrderFill;
  if (total > sent || units(floor) > sent) conflict = true;
  const filledQty = conflict ? hedge.filledQty : higher(floor, fromUnits(total));
  let evidence: HedgeEvidence | undefined;
  if (conflict) evidence = 'conflict';
  else if (incomplete) evidence = 'unquantified';
  else if (total > 0n) evidence = 'execution';
  else if (orderId || seenOrder || hedge.evidence) evidence = 'order';
  if (journal === hedge.reconciliation && orderId === hedge.orderId && evidence === hedge.evidence && filledQty === hedge.filledQty) return null;
  return { orderId, evidence, filledQty, reconciliation: journal };
}

export function observeHedgeOrder(hedge: Hedge, row: Row): Partial<Hedge> | null {
  if (hedge.evidence === 'conflict') return null;
  let journal = hedge.reconciliation!;
  if (otherIdentity(hedge, row)) journal = recordExclusions(journal, [row]);
  const report = perpOrderEvidence(row, hedge);
  if (!report) return journal === hedge.reconciliation ? null : summarize(hedge, journal, hedge.orderId, hedge.filledQty, false, false);
  if (report.kind === 'unquantified' && !journal.unverifiedOrderFill) journal = { ...journal, unverifiedOrderFill: true };
  const floor = higher(hedge.filledQty, report.filledQty ?? '0');
  const confirmed = report.orderId && report.kind === 'order' && row.orderLinkId === hedge.link ? report.filledQty : undefined;
  return summarize(hedge, journal, hedge.orderId || report.orderId, floor, true, report.kind === 'conflict', confirmed);
}

function executionKind(value: unknown): ExecutionFact['kind'] {
  if (value === 'Trade' || value === 'BlockTrade') return 'trade';
  if (value === 'Funding') return 'funding';
}

function mergeExecution(prior: ExecutionFact | undefined, next: ExecutionFact): ExecutionFact | null {
  if (!prior) return next;
  const keys = ['linked', 'orderId', 'symbol', 'side', 'kind', 'qty'] as const;
  if (keys.some(key => prior[key] !== undefined && next[key] !== undefined && prior[key] !== next[key])) return null;
  if (keys.every(key => next[key] === undefined || prior[key] === next[key])) return prior;
  return { ...prior, ...next };
}

/** Consume raw rows before the transport deduplicates them. A later copy can supply fields absent from the first. */
export function observeHedgeExecutions(hedge: Hedge, rows: Row[]): Partial<Hedge> | null {
  let journal = hedge.reconciliation!;
  if (!rows.length || hedge.evidence === 'conflict') return null;
  journal = recordExclusions(journal, rows.filter(row => otherIdentity(hedge, row)));
  const fills = new Map(journal.executions.map(fill => [fill.id, fill]));
  const anonymous = [...journal.anonymous ?? []];
  let changed = false, seenOrder = false, conflict = false, orderId = hedge.orderId;
  for (const row of rows) {
    const id = execId(row), linked = row.orderLinkId === hedge.link, venueId = venueOrderId(row);
    if (otherIdentity(hedge, row)) {
      if (linked) seenOrder = true;
      if (linked && !venueId && row.symbol === HEDGE_SYMBOL && (row.side === 'Buy' || row.side === 'Sell') && row.side !== hedge.side) conflict = true;
      continue;
    }
    const sameVenue = !!orderId && venueId === orderId;
    seenOrder ||= linked || sameVenue;
    const kind = executionKind(row.execType), qty = reportedQuantity(row.execQty, 'positive');
    const symbol = row.symbol === HEDGE_SYMBOL ? HEDGE_SYMBOL : undefined, side = row.side === hedge.side ? hedge.side : undefined;
    if (linked && symbol && side && venueId) {
      if (orderId && venueId !== orderId) conflict = true;
      else orderId = venueId;
    }
    if (!id) {
      if (kind === 'funding') continue;
      const floor = symbol && side && kind === 'trade' && qty ? qty : '0';
      const index = anonymous.findIndex(fill => fill.orderId === venueId && fill.linked === linked);
      if (index === -1) { anonymous.push({ orderId: venueId, linked, floor }); changed = true; }
      else if (cmp(floor, anonymous[index]!.floor) > 0) { anonymous[index] = { orderId: venueId, linked, floor }; changed = true; }
      continue;
    }
    const prior = fills.get(id);
    const merged = mergeExecution(prior, { id, ...(linked && { linked }), ...(venueId && { orderId: venueId }),
      ...(symbol && { symbol }), ...(side && { side }), ...(kind && { kind }), ...(qty && { qty }) });
    if (!merged) { conflict = true; continue; }
    if (merged !== prior) { fills.set(id, merged); changed = true; }
  }
  if (changed) journal = { ...journal, executions: [...fills.values()], ...(anonymous.length && { anonymous }) };
  return summarize(hedge, journal, orderId, hedge.filledQty, seenOrder, conflict);
}
