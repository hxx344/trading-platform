// Copied from project_aggregation modules/asset/lib/hub-fills-replay.ts at 7745181, unchanged (imports renamed).
import type { Fill, ReadFill } from './fills-types.ts';
import type { Position } from './positions-types.ts';
import { add, compare, negate, sign, subtract } from './positions-cycle.ts';

// Signed Binance/Bybit requests use recvWindow, OKX uses signature expiry; all allow <=60s.
// Use that conservative clock bound, and no upper bound: fills read after the snapshot may already be reflected.
const SNAPSHOT_CLOCK_BOUND_MS = 60_000;

export class FillConflict extends Error {
  readonly records: readonly ReadFill[];
  constructor(previous: ReadFill, incoming: ReadFill) { super(); this.records = [previous, incoming]; }
}
const DIGITS_ONLY = /^\d+$/;
const numericId = (fill: ReadFill) => fill.id.slice(fill.id.lastIndexOf(':') + 1);
interface FillSortKey {
  timeMs: number;
  symbol: string;
  numId: bigint | null;
  order: number;
  id: string;
}
function sortKeyOf(fill: ReadFill): FillSortKey {
  const raw = numericId(fill);
  return {
    timeMs: Date.parse(fill.time),
    symbol: fill.symbol,
    numId: DIGITS_ONLY.test(raw) ? BigInt(raw) : null,
    order: fill.order ?? 0,
    id: fill.id,
  };
}
function compareSortKeys(a: FillSortKey, b: FillSortKey): number {
  const time = b.timeMs - a.timeMs;
  if (time) return time;
  if (a.symbol === b.symbol && a.numId !== null && b.numId !== null) {
    return a.numId === b.numId ? 0 : a.numId > b.numId ? -1 : 1;
  }
  return a.order - b.order || a.id.localeCompare(b.id);
}
export function fillsNewestFirst(a: ReadFill, b: ReadFill) {
  const time = Date.parse(b.time) - Date.parse(a.time);
  if (time) return time;
  const x = numericId(a), y = numericId(b);
  if (a.symbol === b.symbol && DIGITS_ONLY.test(x) && DIGITS_ONLY.test(y)) return BigInt(x) === BigInt(y) ? 0 : BigInt(x) > BigInt(y) ? -1 : 1;
  return (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id);
}
function identity(fill: ReadFill) {
  // Page order is evidence for equal timestamps, not part of immutable exchange content.
  return JSON.stringify([fill.id, fill.symbol, fill.base, fill.time, fill.side, fill.positionSide, fill.quantity, fill.quantityUnit,
    fill.price, fill.priceCurrency, fill.fee, fill.feeCurrency, fill.realizedPnl, fill.sizeAfter ?? null]);
}
export function verifyFill(existing: ReadFill | undefined, fill: ReadFill) {
  if (existing && (identity(existing) !== identity(fill) || (existing.orderId && fill.orderId && existing.orderId !== fill.orderId))) {
    throw new FillConflict(existing, fill);
  }
}
export function mergeFills(previous: readonly ReadFill[], incoming: readonly ReadFill[], lookbackStart: number) {
  const byId = new Map<string, ReadFill>();
  const keys = new Map<string, FillSortKey>();
  const ingest = (list: readonly ReadFill[]) => {
    for (const fill of list) {
      const timeMs = Date.parse(fill.time);
      if (timeMs < lookbackStart) continue;
      const existing = byId.get(fill.id);
      verifyFill(existing, fill);
      const merged = existing?.orderId && !fill.orderId ? { ...fill, orderId: existing.orderId } : fill;
      byId.set(fill.id, merged);
      const raw = numericId(merged);
      keys.set(fill.id, {
        timeMs,
        symbol: merged.symbol,
        numId: DIGITS_ONLY.test(raw) ? BigInt(raw) : null,
        order: merged.order ?? 0,
        id: merged.id,
      });
    }
  };
  ingest(previous);
  ingest(incoming);
  return [...byId.values()].sort((a, b) => compareSortKeys(keys.get(a.id)!, keys.get(b.id)!));
}
export function replayFills(fills: readonly ReadFill[], positions: readonly Position[] | null, snapshotStart: number, exchange: string) {
  const groups = new Map<string, { fill: ReadFill; key: FillSortKey }[]>();
  const symbolModes = new Map<string, number>();
  const keyById = new Map<string, FillSortKey>();
  for (const fill of fills) {
    const sk = sortKeyOf(fill);
    keyById.set(fill.id, sk);
    const modeBit = fill.positionSide === 'net' ? 1 : 2;
    symbolModes.set(fill.symbol, (symbolModes.get(fill.symbol) ?? 0) | modeBit);
    const gKey = `${fill.symbol.length}:${fill.symbol}:${fill.positionSide ?? ''}`;
    let group = groups.get(gKey);
    if (!group) { group = []; groups.set(gKey, group); }
    group.push({ fill, key: sk });
  }
  const positionsBySymbol = new Map<string, Position[]>();
  if (positions) {
    for (const item of positions) {
      let list = positionsBySymbol.get(item.instrumentId);
      if (!list) { list = []; positionsBySymbol.set(item.instrumentId, list); }
      list.push(item);
    }
  }
  const result: Fill[] = [];
  let skew = false;
  const nearCutoff = snapshotStart - SNAPSHOT_CLOCK_BOUND_MS;
  for (const group of groups.values()) {
    group.sort((a, b) => compareSortKeys(a.key, b.key));
    const { symbol, positionSide } = group[0]!.fill;
    const held = positionsBySymbol.get(symbol) ?? [];
    // The position response may reflect any instant during the read, not only its start.
    let nearSnapshot = false;
    for (let i = 0; i < group.length; i++) {
      if (group[i]!.key.timeMs >= nearCutoff) { nearSnapshot = true; break; }
    }
    skew ||= nearSnapshot;
    let invalid = positions === null || nearSnapshot || (exchange === 'bybit' && new Set(held.map(item => item.side)).size > 1);
    // A mode change inside the history window cannot be reconstructed as independent legs.
    invalid ||= (symbolModes.get(symbol) ?? 0) === 3;
    let current = '0';
    for (const item of held) {
      const leg = item.positionSide;
      if (exchange !== 'bybit' && leg && (leg === 'net') !== (positionSide === 'net')) invalid = true;
      if (positionSide === 'net' || (leg ?? item.side) === positionSide) current = add(current, item.side === 'short' ? negate(item.quantity) : item.quantity);
    }
    const projected: Fill[] = [];
    for (const { fill } of group) {
      const { sizeAfter } = fill, publicFill = { ...fill };
      delete publicFill.sizeAfter; delete publicFill.order;
      const after = current, before = subtract(after, fill.side === 'buy' ? fill.quantity : negate(fill.quantity));
      if (exchange === 'bybit' && (sizeAfter === null || sizeAfter === undefined || compare(sizeAfter, after) !== 0)) invalid = true;
      if ((positionSide === 'long' && (sign(before) < 0 || sign(after) < 0)) || (positionSide === 'short' && (sign(before) > 0 || sign(after) > 0))) invalid = true;
      projected.push({ ...publicFill, positionBefore: before, positionAfter: after }); current = before;
    }
    if (invalid) {
      for (const fill of projected) result.push({ ...fill, positionBefore: null, positionAfter: null });
    } else {
      for (const fill of projected) result.push(fill);
    }
  }
  return { fills: result.sort((a, b) => compareSortKeys(keyById.get(a.id)!, keyById.get(b.id)!)), skew };
}
