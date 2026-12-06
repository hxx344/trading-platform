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

export interface HedgeReconciliation {
  coverage: 'unread' | 'incomplete' | 'complete';
  executions: ExecutionFact[];
  /** A possible fill without a recoverable identity (including old aggregate-only journals). */
  unattributedFill?: true;
}

export function restoreHedgeEvidence(hedge: Hedge): HedgeReconciliation {
  if (hedge.reconciliation) return hedge.reconciliation;
  const unattributed = hedge.evidence === 'execution' || hedge.evidence === 'unquantified'
    || hedge.message === 'BTC 永续单查不到委托但有成交记录，须到交易所人工核对';
  return { coverage: 'unread', executions: [], ...(unattributed ? { unattributedFill: true } : {}) };
}

const higher = (a: string, b: string): string => cmp(a, b) >= 0 ? a : b;

/** Bind the two order identities before attributing any quantity, independently of the order the rows arrived in. */
function summarize(hedge: Hedge, journal: HedgeReconciliation, orderId: string, floor: string, seenOrder: boolean, conflict: boolean): Partial<Hedge> | null {
  for (const fill of journal.executions) {
    if (!fill.linked || !fill.symbol || !fill.side || !fill.orderId) continue;
    if (orderId && orderId !== fill.orderId) conflict = true;
    else orderId = fill.orderId;
  }
  let total = 0n, incomplete = !!journal.unattributedFill;
  for (const fill of journal.executions) {
    if (fill.kind === 'funding') continue;
    if (!fill.linked && fill.orderId && orderId && fill.orderId !== orderId) continue;
    const owned = fill.linked || (!!orderId && orderId === fill.orderId);
    if (owned && fill.symbol && fill.side && fill.kind === 'trade' && fill.qty) total += units(fill.qty);
    else incomplete = true;
  }
  const sent = hedge.orderQty === null ? 0n : units(hedge.orderQty);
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
  const report = perpOrderEvidence(row, hedge);
  if (!report || hedge.evidence === 'conflict') return null;
  let journal = hedge.reconciliation!;
  if (report.kind === 'unquantified' && !journal.unattributedFill) journal = { ...journal, unattributedFill: true };
  const floor = higher(hedge.filledQty, report.filledQty ?? '0');
  return summarize(hedge, journal, hedge.orderId || report.orderId, floor, true, report.kind === 'conflict');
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
  const fills = new Map(journal.executions.map(fill => [fill.id, fill]));
  const venueIds = new Set([hedge.orderId]);
  for (const row of rows) if (row.orderLinkId === hedge.link && row.symbol === HEDGE_SYMBOL && row.side === hedge.side) venueIds.add(venueOrderId(row));
  venueIds.delete('');
  let floor = hedge.filledQty, unattributed = journal.unattributedFill;
  let changed = false, seenOrder = false, conflict = venueIds.size > 1;
  for (const row of rows) {
    const id = typeof row.execId === 'string' && row.execId.trim() ? row.execId : '';
    const linked = row.orderLinkId === hedge.link, venueId = venueOrderId(row), sameVenue = venueIds.has(venueId);
    if (!linked && typeof row.orderLinkId === 'string' && row.orderLinkId.trim()) { if (sameVenue) conflict = true; continue; }
    if ((row.symbol && row.symbol !== HEDGE_SYMBOL) || (row.side && row.side !== hedge.side)) {
      if (sameVenue || (linked && fills.has(id))) conflict = true;
      continue;
    }
    if (!linked && venueId && venueIds.size && !sameVenue) continue;
    seenOrder ||= linked || sameVenue;
    const kind = executionKind(row.execType), qty = reportedQuantity(row.execQty, 'positive');
    const symbol = row.symbol === HEDGE_SYMBOL ? HEDGE_SYMBOL : undefined, side = row.side === hedge.side ? hedge.side : undefined;
    if (!id) {
      if (kind === 'funding') continue;
      unattributed = true;
      if ((linked || sameVenue) && symbol && side && kind === 'trade' && qty) floor = higher(floor, qty);
      continue;
    }
    const prior = fills.get(id);
    const merged = mergeExecution(prior, { id, ...(linked && { linked }), ...(venueId && { orderId: venueId }),
      ...(symbol && { symbol }), ...(side && { side }), ...(kind && { kind }), ...(qty && { qty }) });
    if (!merged) { conflict = true; continue; }
    if (merged !== prior) { fills.set(id, merged); changed = true; }
  }
  if (changed || unattributed !== journal.unattributedFill) journal = { ...journal, executions: [...fills.values()], ...(unattributed && { unattributedFill: true }) };
  return summarize(hedge, journal, hedge.orderId || venueIds.values().next().value || '', floor, seenOrder, conflict);
}
