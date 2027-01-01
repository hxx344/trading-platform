// Evidence read back for the one BTCUSDT IOC. The order cumulative and the individual fills can overlap.
import { cmp, fromUnits, units } from '../decimal.ts';
import type { PerpHistoryWindow, Row } from './client.ts';
import { HEDGE_SYMBOL, perpOrderEvidence, perpOutcome, quantityAttributed, reportedQuantity, venueOrderId, type Hedge, type HedgeEvidence } from './hedge.ts';

interface ExecutionFact {
  id: string;
  linked?: true;
  orderId?: string;
  symbol?: string;
  side?: string;
  kind?: 'trade' | 'funding';
  qty?: string;
  disputed?: true;
  otherOrderIds?: string[];
}

/** A single trade proves at least its own size regardless of whether it has an execId. Never sum these maxima. */
interface FillBound { orderId: string; linked: boolean; floor: string; needsBinding?: true; unidentified?: true }

interface HedgePageQueue {
  cursors?: string[];
  /** Validated cursor edges in this unfinished scan. Refresh the head, then resume any old or newly discovered tail. */
  pages?: [string, string][];
}

export interface HedgeReconciliation extends HedgePageQueue {
  coverage: 'unread' | 'incomplete' | 'complete';
  /** A cursor from the dated listing is valid only with its original pair of timestamps. */
  history?: HedgePageQueue & {
    window: PerpHistoryWindow;
    /** Only for an unfinished, validated batch that exhausted the per-round page budget. */
    resume?: [string, { rows: Row[]; next: string }][];
  };
  sawRows?: true;
  /** A crash during a guarded read can lose evidence if the database stopped accepting writes. */
  readGuard?: 'reading' | 'interrupted';
  rebuilt?: { source: 'interrupted' | 'history'; at: number; from: number; until: number; count: number; position: string | null };
  /** The order reported a fill with missing columns. A corrected cumulative can agree with the identified fills. */
  unverifiedOrderFill?: true;
  executions: ExecutionFact[];
  bounds?: FillBound[];
  anonymous?: FillBound[]; // Older journals only recorded these maxima for anonymous fills.
  /** Identities explicitly attributed to another link, contract or direction by the link-scoped listings. */
  excluded?: { orderIds: string[]; execIds: string[] };
  /** A possible fill without a recoverable identity (including old aggregate-only journals). */
  unattributedFill?: true;
}

/** Only an actual, positively identified IOC terminal can be rebuilt. A fresh, bounded scan must explain both
 * the cumulative and all prior fills. A saved total, a position or a previously complete page is never sufficient. */
export function verifyHedgeHistory(hedge: Hedge, before: Row, after: Row, rows: Row[], window: PerpHistoryWindow) {
  const journal = hedge.reconciliation!;
  if (hedge.symbol !== HEDGE_SYMBOL || !hedge.link || journal.cursors?.length || journal.pages?.length
    || journal.history || hedge.evidence === 'conflict') {
    throw new Error('永续原单身份、已见成交或遗留分页尚未核清');
  }
  const checked = { ...hedge, reconciliation: { ...journal, readGuard: undefined } };
  const first = perpOutcome(before, checked), last = perpOutcome(after, checked);
  if (!first.terminal || !last.terminal || first.orderId !== last.orderId || before.orderStatus !== after.orderStatus
    || cmp(first.filledQty, last.filledQty) || first.avgPrice !== last.avgPrice) {
    throw new Error('永续原单两轮历史终态、累计量或均价不一致');
  }
  if (last.status === 'unfilled' || !['Filled', 'Cancelled', 'PartiallyFilledCanceled'].includes(String(after.orderStatus))) {
    throw new Error('缺少永续原单满成或部分成交撤余的明确终态，不能按零结清');
  }
  // A legacy aggregate or anonymous fill has no identity to retire. Only a proven full fill leaves no
  // possible remainder. Never apply this exception to a cancellation or to a conflicting lower bound.
  if (hedge.evidence === 'unquantified' && (after.orderStatus !== 'Filled' || last.status !== 'filled'
    || !(journal.unattributedFill || journal.bounds?.some(bound => bound.unidentified))
    || journal.bounds?.some(bound => (bound.linked || !bound.orderId || bound.orderId === last.orderId)
      && cmp(bound.floor, last.filledQty) > 0))) {
    throw new Error('旧记录或匿名成交缺少可核对的满成终态，或超过原单成交量');
  }
  if (!hedge.price || [before, after].some(order => reportedQuantity(order.price, 'positive') !== reportedQuantity(hedge.price, 'positive')
    || (order.timeInForce !== undefined && order.timeInForce !== 'IOC')
    || (order.positionIdx !== undefined && order.positionIdx !== 0)
    || (order.reduceOnly !== undefined && order.reduceOnly !== false))) {
    throw new Error('永续历史委托的限价、时效或仓位模式与原单不符');
  }
  const ids = new Set<string>();
  let total = 0n;
  for (const row of rows) {
    const id = execId(row), qty = reportedQuantity(row.execQty, 'positive'), time = Number(row.execTime);
    const price = reportedQuantity(row.execPrice, 'positive');
    if (!id || ids.has(id) || !qty || !price || (hedge.side === 'Buy' ? cmp(price, hedge.price) > 0 : cmp(price, hedge.price) < 0)
      || row.symbol !== HEDGE_SYMBOL || row.side !== hedge.side || row.orderLinkId !== hedge.link
      || venueOrderId(row) !== last.orderId || executionKind(row.execType) !== 'trade'
      || !Number.isSafeInteger(time) || time < Number(window.startTime) || time > Number(window.endTime)) {
      throw new Error('永续逐笔的编号、归属、成交时间、价格或数量缺失、重复或冲突');
    }
    ids.add(id);
    total += units(qty);
  }
  if (total !== units(last.filledQty) || journal.executions.some(fill => fill.kind !== 'funding'
    && (fill.linked || fill.orderId === last.orderId || (!fill.orderId && !journal.excluded?.execIds.includes(fill.id))) && !ids.has(fill.id))) {
    throw new Error('指定时段逐笔未覆盖已见成交，或合计与原单累计量不一致');
  }
  return last;
}

/** Keep only the fields consumed by verifyHedgeHistory, never the whole exchange response. */
export function hedgeHistoryRow(row: Row): Row {
  const fields = ['execId', 'execType', 'execQty', 'execPrice', 'execTime', 'symbol', 'side', 'orderLinkId', 'orderId'];
  return Object.fromEntries(fields.filter(key => typeof row[key] === 'string' || typeof row[key] === 'number').map(key => [key, row[key]]));
}

export function restoreHedgeEvidence(hedge: Hedge): HedgeReconciliation {
  if (hedge.reconciliation) {
    const { anonymous, ...journal } = hedge.reconciliation;
    if (anonymous) journal.bounds = [...journal.bounds ?? [], ...anonymous.map(fill => ({ ...fill, unidentified: true as const }))];
    // Older scans kept a cached edge even for a page explicitly awaiting a retry. Re-read every such cursor.
    if (journal.pages?.length && journal.cursors?.length) {
      const pages = new Map(journal.pages), pending = new Set(journal.cursors);
      for (const cursor of journal.cursors) {
        const successor = pages.get(cursor);
        pages.delete(cursor);
        if (successor && !pages.has(successor)) pending.add(successor);
      }
      journal.pages = [...pages];
      journal.cursors = coverageQueue(pages, pending);
    }
    if (journal.readGuard === 'reading') journal.readGuard = 'interrupted';
    return journal;
  }
  const unattributed = !!hedge.orderId || !!hedge.evidence
    || hedge.message === 'BTC 永续单查不到委托但有成交记录，须到交易所人工核对';
  return { coverage: 'unread', executions: [], ...(unattributed ? { unattributedFill: true } : {}) };
}

const higher = (a: string, b: string): string => cmp(a, b) >= 0 ? a : b;
const execId = (row: Row): string => typeof row.execId === 'string' && row.execId.trim() ? row.execId : '';

/** Known edges constitute coverage only when every discovered path ends. Failed or cyclic pages need actual reads. */
function coverageQueue(pages: Map<string, string>, pending: Set<string>): string[] {
  const examined = new Set<string>(), cyclic = new Set<string>();
  for (const first of pages.keys()) {
    let cursor = first;
    const path = new Set<string>();
    while (cursor && pages.has(cursor) && !examined.has(cursor) && !path.has(cursor)) {
      path.add(cursor);
      cursor = pages.get(cursor)!;
    }
    if (cursor && !pages.has(cursor)) pending.add(cursor);
    if (path.has(cursor)) {
      const start = cursor;
      do { cyclic.add(cursor); cursor = pages.get(cursor)!; } while (cursor !== start);
    }
    for (const member of path) examined.add(member);
  }
  for (const cursor of cyclic) pending.add(cursor);
  // A failed/unread page has no outgoing edge. A validated page only needs retrying while it belongs to a cycle.
  return [...pending].filter(cursor => !pages.has(cursor) || cyclic.has(cursor));
}

function setQueue(journal: HedgeReconciliation, dated: boolean, patch: HedgePageQueue): HedgeReconciliation {
  if (dated) return { ...journal, history: { ...journal.history!, ...patch } };
  return { ...journal, ...patch };
}

export function verifiedHedgePage(journal: HedgeReconciliation, cursor: string, next: string, dated = false): HedgeReconciliation {
  const queue = dated ? journal.history! : journal;
  const pages = new Map(queue.pages), pending = new Set(queue.cursors);
  if (cursor) {
    pages.set(cursor, next);
    pending.delete(cursor); // Only reading this very page retires its explicit obligation.
  }
  if (next && !pages.has(next)) pending.add(next);
  const cursors = coverageQueue(pages, pending);
  return setQueue(journal, dated, { pages: [...pages], cursors });
}

export function failedHedgePage(journal: HedgeReconciliation, cursor: string, rawNext: string, dated = false): HedgeReconciliation {
  const queue = dated ? journal.history! : journal;
  const pages = new Map(queue.pages), pending = new Set(queue.cursors);
  // An invalid envelope can reveal a real branch. Neither that branch nor the failed page has a reliable current edge.
  for (const key of [cursor, rawNext]) {
    if (!key) continue;
    const oldNext = pages.get(key);
    pages.delete(key);
    if (oldNext && !pages.has(oldNext)) pending.add(oldNext);
    if (key === cursor) pending.delete(key); // Move an attempted page behind other work.
    pending.add(key);
  }
  return setQueue(journal, dated, { cursors: coverageQueue(pages, pending), pages: [...pages] });
}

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
  for (const fill of journal.bounds ?? []) {
    const bound = !!orderId && orderId === fill.orderId, owned = fill.linked || bound;
    if (fill.linked && orderId && fill.orderId && !bound) conflict = true;
    if (!owned && fill.orderId && (excludedOrders.has(fill.orderId) || orderId)) continue;
    incomplete ||= !!fill.unidentified;
    if (owned) {
      if (quantityAttributed(fill.linked, bound, !fill.needsBinding)) floor = higher(floor, fill.floor);
      if (excludedOrders.has(fill.orderId)) conflict = true;
    }
  }
  for (const fill of journal.executions) {
    const bound = !!orderId && (orderId === fill.orderId || fill.otherOrderIds?.includes(orderId) === true);
    const owned = !!fill.linked || bound;
    if (fill.linked && orderId && fill.orderId && !bound) conflict = true;
    if (!owned && fill.orderId && orderId) continue;
    if (owned && fill.disputed) conflict = true;
    if (excludedFills.has(fill.id) || (fill.orderId && excludedOrders.has(fill.orderId))) {
      if (owned) conflict = true;
      continue;
    }
    if (fill.kind === 'funding') continue;
    const dimensions = !!fill.symbol && !!fill.side;
    if (quantityAttributed(!!fill.linked, bound, dimensions) && fill.kind === 'trade' && fill.qty) total += units(fill.qty);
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

function mergeExecution(prior: ExecutionFact | undefined, next: ExecutionFact): ExecutionFact {
  if (!prior) return next;
  const keys = ['linked', 'orderId', 'symbol', 'side', 'kind', 'qty'] as const;
  if (keys.every(key => next[key] === undefined || prior[key] === next[key])) return prior;
  const disputed = keys.some(key => prior[key] !== undefined && next[key] !== undefined && prior[key] !== next[key]);
  // A disagreement belongs to this execution. Only an execution later attributed to the hedge can block its terminal.
  const merged = { ...next, ...prior };
  if (disputed) merged.disputed = true;
  if (next.orderId && prior.orderId && next.orderId !== prior.orderId) merged.otherOrderIds = [...new Set([...prior.otherOrderIds ?? [], next.orderId])];
  return merged;
}

/** Consume raw rows before the transport deduplicates them. A later copy can supply fields absent from the first. */
export function observeHedgeExecutions(hedge: Hedge, rows: Row[], nextCursor?: string, unreadableRows = false, dated = false): Partial<Hedge> | null {
  let journal = hedge.reconciliation!;
  if (hedge.evidence === 'conflict') return null;
  if (rows.length && !journal.sawRows) journal = { ...journal, sawRows: true };
  const queue = dated ? journal.history! : journal;
  if (nextCursor && !queue.cursors?.includes(nextCursor) && !queue.pages?.some(([cursor]) => cursor === nextCursor)) {
    journal = setQueue(journal, dated, { cursors: [...queue.cursors ?? [], nextCursor] });
  }
  if (unreadableRows && !journal.unattributedFill) journal = { ...journal, unattributedFill: true };
  if (!rows.length && journal === hedge.reconciliation) return null;
  journal = recordExclusions(journal, rows.filter(row => otherIdentity(hedge, row)));
  const fills = new Map(journal.executions.map(fill => [fill.id, fill]));
  const bounds = [...journal.bounds ?? []];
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
    // Keep the raw single-fill lower bound before attempting identity-based deduplication or total attribution.
    if ((kind === 'trade' && qty) || (!id && kind !== 'funding')) {
      const floor = kind === 'trade' && qty ? qty : '0';
      const needsBinding = !symbol || !side;
      const index = bounds.findIndex(fill => fill.orderId === venueId && fill.linked === linked && !!fill.needsBinding === needsBinding);
      const prior = bounds[index];
      if (!prior || cmp(floor, prior.floor) > 0 || (!id && !prior.unidentified)) {
        const sample: FillBound = { orderId: venueId, linked, floor: higher(prior?.floor ?? '0', floor),
          ...(needsBinding && { needsBinding: true }), ...((!id || prior?.unidentified) && { unidentified: true }) };
        if (prior) bounds[index] = sample; else bounds.push(sample);
        changed = true;
      }
    }
    if (!id) continue;
    const prior = fills.get(id);
    const merged = mergeExecution(prior, { id, ...(linked && { linked }), ...(venueId && { orderId: venueId }),
      ...(symbol && { symbol }), ...(side && { side }), ...(kind && { kind }), ...(qty && { qty }) });
    if (merged !== prior) { fills.set(id, merged); changed = true; }
  }
  if (changed) journal = { ...journal, executions: [...fills.values()], ...(bounds.length && { bounds }) };
  return summarize(hedge, journal, orderId, hedge.filledQty, seenOrder, conflict);
}
