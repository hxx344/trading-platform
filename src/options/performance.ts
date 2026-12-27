// The 收益 page's arithmetic: every fill of the service's own orders attributed to the opening it belongs to, the
// exchange's closed-position evidence, and the sampled mark-to-market path. Ported from the workbench
// (modules/greeks/app/performance.py build_performance, commit 0c5a219); the deviations are in docs/options.md §2 (收益).
// Only uniquely attributable, completely reconciled openings held to expiry enter the curve. Amounts are exact decimal
// units throughout and rounded to 8 places only on output.
import { decimal, fromUnits, units } from '../decimal.ts';
import type { ExecutionRecord, Position } from './account.ts';
import type { Row } from './client.ts';
import type { Side, TaskStrategyMode } from './strategy.ts';

const ONE = units('1');
const EPS = units('0.00000001');
const ROUND = 10n ** 10n;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const CONTRACT_PATTERN = /^BTC-\d{1,2}[A-Z]{3}\d{2}-(\d+(?:\.\d+)?)-([CP])(?:-USDT|-USDC)?$/;
const EXPIRY_PATTERN = /^BTC-(\d{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})-\d+(?:\.\d+)?-[CP](?:-USDT|-USDC)?$/;

/** An exchange number as exact units: a decimal string as written, a float by its shortest form (exponent written out). */
export function exact(value: unknown): bigint {
  if (typeof value === 'string') return units(decimal(value));
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('收益数值无效');
  const text = String(value), match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return units(text);
  const [, sign, whole, fraction = '', exponent] = match;
  const digits = whole! + fraction, point = whole!.length + Number(exponent);
  const plain = point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  const [integer, decimals = ''] = plain.split('.');
  // Places beyond the 18 the decimal type keeps are below any exchange precision.
  return units(`${sign}${integer}${decimals.slice(0, 18) ? `.${decimals.slice(0, 18)}` : ''}`);
}
const mul = (left: bigint, right: bigint): bigint => left * right / ONE;
const div = (left: bigint, right: bigint): bigint => left * ONE / right;
const abs = (value: bigint): bigint => value < 0n ? -value : value;
const sum = (values: Iterable<bigint>): bigint => { let total = 0n; for (const value of values) total += value; return total; };
const round = (value: bigint): bigint => (value >= 0n ? value + ROUND / 2n : value - ROUND / 2n) / ROUND * ROUND;
/** Rounded to 8 places, as the workbench's amount(). */
export const amount = (value: bigint): number => Number(fromUnits(round(value)));
/** The same rounding as a canonical decimal string, for storage. */
export const amountText = (value: bigint): string => fromUnits(round(value));

/** Distinguishes closed-position rows by timestamps plus order/fill attributes while collapsing exact duplicates. */
export const closureRowIdentity = (row: Row): string => JSON.stringify([
  row.symbol, row.side, String(row.openTime), String(row.closeTime),
  ...(row.orderId !== undefined ? [String(row.orderId)] : []),
  String(row.qty ?? ''), String(row.avgEntryPrice ?? ''), String(row.totalPnl ?? ''),
]);

export const settlementCurrency = (symbol: string): 'USDT' | 'USDC' => symbol.endsWith('-USDT') ? 'USDT' : 'USDC';

/** 08:00 UTC on the expiry day in the symbol; null when the symbol does not name one. */
export function optionExpiry(symbol: string): number | null {
  const match = EXPIRY_PATTERN.exec(symbol.toUpperCase());
  if (!match) return null;
  const day = Number(match[1]), month = MONTHS.indexOf(match[2]!), year = 2000 + Number(match[3]);
  const time = Date.UTC(year, month, day, 8);
  return new Date(time).getUTCDate() === day ? time : null;
}

/** What the report needs of a task (engine Task satisfies it). */
export interface GroupInput {
  type: 'open' | 'close'; status: string; acceptedAt: number; strategyStatus: 'open' | 'closed' | null; closedAt?: number | null; mode: TaskStrategyMode;
  legs: Record<string, { side: Side; qty: string }>; closureEvidence: Record<string, Row[]>; openingGroup: string | null;
}
/** What the report needs of an order record (engine JournalEntry satisfies it). */
export interface JournalInput { taskId: string; symbol: string; side: Side; filledQty: string; reduceOnly: boolean; terminal: boolean; createdAt?: number; updatedAt?: number }
export interface Sample { time: number; pnl: string; archiveGap?: boolean }
export interface PerformanceInput {
  groups: Readonly<Record<string, GroupInput>>; executions: readonly ExecutionRecord[]; journal: Readonly<Record<string, JournalInput>>;
  /** The latest positions, or null when they are not fresh enough to value a holding. */
  positions: readonly Position[] | null;
  samples: ReadonlyMap<string, readonly Sample[]>; sampleSeconds: number;
}
export interface SamplePoint { time: number; pnl: number; terminal?: true; archiveGap?: boolean }
export interface SeriesPoint extends SamplePoint { groupId: string; cumulative: number }
/** P&L if the remaining legs are held to expiry: null for a side that has no bound (max: profit, min: loss). */
export interface ExpiryPnl { max: number | null; min: number | null }
/** One leg of an expiry payoff: signed quantity (bought +, sold -). */
export interface PayoffLeg { strike: bigint; call: boolean; qty: bigint }

/**
 * The highest and lowest P&L at expiry of legs that all expire together, `base` being everything already fixed (what
 * was realized, the premiums and the fees paid). The payoff is piecewise linear in the settlement price, so its extremes
 * sit at 0 or at a strike; past the highest strike it follows the net call quantity, unbounded when that is not zero.
 */
export function expiryRange(legs: readonly PayoffLeg[], base: bigint): { max: bigint | null; min: bigint | null } {
  let max: bigint | null = null, min: bigint | null = null;
  for (const spot of new Set([0n, ...legs.map(leg => leg.strike)])) {
    let pnl = base;
    for (const leg of legs) {
      const intrinsic = leg.call ? spot - leg.strike : leg.strike - spot;
      if (intrinsic > 0n) pnl += mul(intrinsic, leg.qty);
    }
    if (max === null || pnl > max) max = pnl;
    if (min === null || pnl < min) min = pnl;
  }
  const slope = sum(legs.filter(leg => leg.call).map(leg => leg.qty));
  return { max: slope > EPS ? null : max, min: slope < -EPS ? null : min };
}

export type GroupStatus = 'open' | 'closed' | 'pending';
export type ClosureKind = 'early' | 'expiry' | 'unknown' | 'holding';
export interface GroupReport {
  id: string; openedAt: number | null; strategyMode: TaskStrategyMode | null; closedAt: number | null; currency: string; status: GroupStatus; issues: string[];
  legCount: number; openPremium: number | null; openFee: number | null; closeFee: number | null; deliveryFee: number;
  netPnl: number | null; floatingPnl: number | null; markToMarketPnl: number | null;
  /** Held to expiry from here, fees paid so far included and the delivery fee not; null when closed, unreconciled, or the remaining legs do not share one expiry. */
  expiryPnl: ExpiryPnl | null;
  expiry: number | null; maxExpiry: number | null; eligible: boolean;
  closureKind: ClosureKind; exclusionReason: string; remainingQty: number; source: 'executions' | 'exchange_closed_positions';
  fills: ExecutionRecord[]; samples: SamplePoint[]; sampleCount: number;
}
export interface SeriesReport {
  currency: string; points: SeriesPoint[]; totalPnl: number; closedCount: number; wins: number; maxDrawdown: number;
  sampleSeconds: number; sampledCount: number; unsampledCount: number;
}
/**
 * All combinations still held in one settlement currency, including those pending reconciliation.
 * markToMarketPnl is null unless every one of them is valued.
 * expiryPnl is exact ('combined') when they all expire together; otherwise the combinations of each expiry are merged
 * and the extremes of the expiries added ('sum', an outer bound). It is null when any combination has none.
 */
export interface HoldingReport {
  currency: string; openCount: number; valuedCount: number; markToMarketPnl: number | null;
  expiryPnl: ExpiryPnl | null; expiryBasis: 'combined' | 'sum' | null;
}
export interface PerformanceReport { groups: GroupReport[]; series: SeriesReport[]; holdings: HoldingReport[]; unassignedCloses: number }
/** Net P&L realized inside a time range, USDT and USDC both counted at 1 USD; null exactly when coverage is missing. */
export interface DailyRealized { netUsd: number | null; coverage: 'complete' | 'partial' | 'missing'; note: string | null }

/**
 * One reduction of a held leg (`key` names the leg, not the closing order). pnl is null when the reduction is known but
 * its amount is not; it then happened somewhere between `start` and `at`, which are equal for a fill or an evidence row.
 */
interface Closing { key: string; start: number; at: number; qty: bigint; pnl: bigint | null }
interface GroupFacts {
  issues: string[]; evidence: Closing[]; evidenceTimes: number[]; retired: boolean; retiredAt: number | null;
  held: { key: string; qty: bigint; expiry: number | null }[];
}
interface Evaluation {
  report: PerformanceReport; facts: Map<string, GroupFacts>;
  /** By opening task; '' holds closes whose amounts are incomplete and that name no opening. */
  closings: Map<string, Closing[]>;
  unassignedTimes: number[];
  unresolvedClose: boolean;
}

interface Lot { execution: ExecutionRecord; remaining: bigint; qty: bigint; price: bigint; fee: bigint }
interface Bucket {
  id: string; meta: GroupInput | null; lots: Lot[]; closes: ExecutionRecord[]; issues: string[];
  openFee: bigint; closeFee: bigint; premium: bigint; realized: bigint; opened: number | null; closed: number | null; currencies: Set<string>;
  legOpenFee: Map<string, bigint>; legCloseFee: Map<string, bigint>; legPremium: Map<string, bigint>; legRealized: Map<string, bigint>;
}
const legKey = (symbol: string, side: string): string => `${symbol}|${side}`;
const splitLeg = (key: string): [string, string] => [key.slice(0, key.lastIndexOf('|')), key.slice(key.lastIndexOf('|') + 1)];
const SIDES = new Set(['Buy', 'Sell']);
/** A finished opening that filled nothing (failed / stopped) is not a combination opening. */
const NOTHING_FILLED = new Set(['failed', 'stopped']);

export const buildPerformance = (input: PerformanceInput): PerformanceReport => evaluate(input).report;

function evaluate({ groups, executions, journal, positions, samples, sampleSeconds }: PerformanceInput): Evaluation {
  const expiries = new Map<string, number | null>();
  const expiryFor = (symbol: string): number | null => {
    if (!expiries.has(symbol)) expiries.set(symbol, optionExpiry(symbol));
    return expiries.get(symbol)!;
  };
  const meta = (id: string | null | undefined): GroupInput | undefined => id && Object.hasOwn(groups, id) ? groups[id] : undefined;
  const groupOfLink = (link: string): string | null => Object.hasOwn(journal, link) ? journal[link]!.taskId : null;

  const journalByGroup = new Map<string, JournalInput[]>(), pendingCloses = new Set<string>();
  const closeQuantities = new Map<string, Map<string, bigint>>();
  for (const entry of Object.values(journal)) {
    journalByGroup.set(entry.taskId, [...journalByGroup.get(entry.taskId) ?? [], entry]);
    const group = meta(entry.taskId);
    if (group && !entry.terminal && group.openingGroup) pendingCloses.add(group.openingGroup);
    if (entry.reduceOnly && group?.openingGroup) {
      const key = legKey(entry.symbol, entry.side === 'Buy' ? 'Sell' : 'Buy');
      const quantities = closeQuantities.get(group.openingGroup) ?? new Map<string, bigint>();
      try { quantities.set(key, (quantities.get(key) ?? 0n) + exact(entry.filledQty)); }
      catch { pendingCloses.add(group.openingGroup); }
      closeQuantities.set(group.openingGroup, quantities);
    }
  }
  const buckets = new Map<string, Bucket>();
  const bucket = (id: string, group: GroupInput | null): Bucket => ({
    id, meta: group, lots: [], closes: [], issues: [], openFee: 0n, closeFee: 0n, premium: 0n, realized: 0n, opened: null, closed: null, currencies: new Set(),
    legOpenFee: new Map(), legCloseFee: new Map(), legPremium: new Map(), legRealized: new Map(),
  });
  for (const [id, group] of Object.entries(groups)) if (group.type === 'open') buckets.set(id, bucket(id, group));

  const ordered = [...new Map(executions.map(item => [item.execId, item])).values()].sort((a, b) => a.execTime - b.execTime || (a.execId < b.execId ? -1 : a.execId > b.execId ? 1 : 0));
  const closeExecByGroup = new Map<string, Map<string, number>>();
  const closings = new Map<string, Closing[]>(), filledByLink = new Map<string, bigint>(), unassignedTimes: number[] = [];
  const addClosing = (opening: string, closing: Closing): void => {
    const list = closings.get(opening);
    if (list) list.push(closing); else closings.set(opening, [closing]);
  };
  const addFill = (opening: string, fill: ExecutionRecord, qty: bigint, pnl: bigint | null): void =>
    addClosing(opening, { key: legKey(fill.symbol, fill.side === 'Buy' ? 'Sell' : 'Buy'), start: fill.execTime, at: fill.execTime, qty, pnl });
  let unassigned = 0;
  for (const execution of ordered) {
    const groupId = groupOfLink(execution.orderLinkId) ?? execution.taskId;
    const group = meta(groupId);
    const isClose = execution.reduceOnly || group?.type === 'close' || execution.orderLinkId.startsWith('tpo-close-') || (execution.closedSize ?? 0) > 0;
    if (!isClose && !groupId) continue; // Unrelated trades are not strategy returns.
    if (execution.execType !== 'Trade' && execution.execType !== 'BlockTrade') continue; // Delivery comes from closed-position evidence.
    let qty: bigint, price: bigint, fee: bigint;
    try {
      qty = exact(execution.execQty); price = exact(execution.execPrice); fee = exact(execution.execFee);
      if (qty <= 0n || price < 0n || !SIDES.has(execution.side) || !execution.symbol.startsWith('BTC-') || !Number.isSafeInteger(execution.execTime)) throw new Error('invalid');
    } catch {
      if (groupId && buckets.has(groupId)) buckets.get(groupId)!.issues.push('成交数据不完整');
      if (isClose) addFill(group?.openingGroup ?? execution.openingGroup ?? '', execution, 0n, null);
      continue;
    }
    filledByLink.set(execution.orderLinkId, (filledByLink.get(execution.orderLinkId) ?? 0n) + qty);
    const currency = settlementCurrency(execution.symbol);
    const currencyOk = execution.feeCurrency === currency || (!execution.feeCurrency && fee === 0n);
    if (!isClose) {
      const target = buckets.get(groupId!) ?? bucket(groupId!, null);
      buckets.set(groupId!, target);
      if (!currencyOk) target.issues.push('手续费币种无法换算');
      target.currencies.add(currency);
      const openKey = legKey(execution.symbol, execution.side);
      const legPrem = (execution.side === 'Sell' ? 1n : -1n) * mul(qty, price);
      target.lots.push({ execution, remaining: qty, qty, price, fee });
      target.openFee += fee;
      target.premium += legPrem;
      target.legOpenFee.set(openKey, (target.legOpenFee.get(openKey) ?? 0n) + fee);
      target.legPremium.set(openKey, (target.legPremium.get(openKey) ?? 0n) + legPrem);
      target.opened = Math.min(target.opened ?? execution.execTime, execution.execTime);
      continue;
    }
    const opening = group?.openingGroup ?? execution.openingGroup;
    if (!opening) { unassigned += 1; unassignedTimes.push(execution.execTime); continue; } // A matching symbol alone cannot prove a manual close belongs here.
    const closeLeg = legKey(execution.symbol, execution.side === 'Buy' ? 'Sell' : 'Buy');
    const perLeg = closeExecByGroup.get(opening) ?? new Map<string, number>();
    perLeg.set(closeLeg, Math.max(perLeg.get(closeLeg) ?? 0, execution.execTime));
    closeExecByGroup.set(opening, perLeg);
    const target = buckets.get(opening);
    const lots = target ? target.lots.filter(lot => lot.execution.symbol === execution.symbol && lot.execution.side !== execution.side && lot.remaining > EPS) : [];
    if (!lots.length) {
      target?.issues.push('平仓成交缺少对应开仓记录');
      unassigned += 1;
      if (target) addFill(opening, execution, qty, null);
      else unassignedTimes.push(execution.execTime);
      continue;
    }
    if (sum(lots.map(lot => lot.remaining)) + EPS < qty || (execution.closedSize !== null && abs(exact(execution.closedSize) - qty) > EPS)) {
      target!.issues.push('平仓数量与开仓记录不符');
      addFill(opening, execution, qty, null);
      continue;
    }
    if (!currencyOk) target!.issues.push('手续费币种无法换算');
    let remaining = qty, pnl = -fee;
    for (const lot of lots) {
      const matched = remaining < lot.remaining ? remaining : lot.remaining;
      pnl += (execution.side === 'Sell' ? 1n : -1n) * mul(price - lot.price, matched) - div(mul(lot.fee, matched), lot.qty);
      lot.remaining -= matched;
      remaining -= matched;
      if (remaining <= EPS) break;
    }
    addFill(opening, execution, qty, pnl);
    target!.realized += pnl;
    target!.closeFee += fee;
    target!.legRealized.set(closeLeg, (target!.legRealized.get(closeLeg) ?? 0n) + pnl);
    target!.legCloseFee.set(closeLeg, (target!.legCloseFee.get(closeLeg) ?? 0n) + fee);
    target!.closes.push(execution);
    target!.closed = execution.execTime;
  }

  let unresolvedClose = false;
  for (const [link, entry] of Object.entries(journal)) {
    const group = meta(entry.taskId);
    if (!entry.reduceOnly && group?.type !== 'close') continue;
    let missing: bigint;
    try { missing = exact(entry.filledQty) - (filledByLink.get(link) ?? 0n); } catch { unresolvedClose = true; continue; }
    if (!entry.terminal) unresolvedClose = true;
    else if (missing > EPS) addClosing(group?.openingGroup ?? '', {
      key: legKey(entry.symbol, entry.side === 'Buy' ? 'Sell' : 'Buy'), start: entry.createdAt ?? 0, at: entry.updatedAt ?? Infinity, qty: missing, pnl: null,
    });
  }

  const earlyGroups = new Set<string>();
  for (const item of ordered) {
    const opening = item.openingGroup ?? meta(groupOfLink(item.orderLinkId) ?? item.taskId)?.openingGroup;
    const expiry = expiryFor(item.symbol);
    if (opening && buckets.has(opening) && expiry !== null && item.execTime < expiry) earlyGroups.add(opening);
  }
  const remainingOwners = new Map<string, string>(), sharedPositions = new Set<string>();
  const positionsByLeg = new Map<string, Position[]>(), evidenceOwners = new Map<string, Set<string>>();
  for (const position of positions ?? []) {
    const key = legKey(position.symbol, position.side);
    positionsByLeg.set(key, [...positionsByLeg.get(key) ?? [], position]);
  }
  for (const [id, group] of Object.entries(groups)) for (const rows of Object.values(group.closureEvidence ?? {})) for (const row of rows) {
    const identity = closureRowIdentity(row);
    evidenceOwners.set(identity, (evidenceOwners.get(identity) ?? new Set()).add(id));
  }

  const rows: GroupReport[] = [], facts = new Map<string, GroupFacts>();
  const payoffs = new Map<string, { legs: PayoffLeg[]; base: bigint; expiry: number; range: { max: bigint | null; min: bigint | null } }>();
  const marks = new Map<string, bigint>();
  for (const [id, item] of buckets) {
    const group = item.meta, lots = item.lots;
    const evidence = group?.closureEvidence ?? {};
    const actual = new Map<string, bigint>();
    for (const lot of lots) { const key = legKey(lot.execution.symbol, lot.execution.side); actual.set(key, (actual.get(key) ?? 0n) + lot.qty); }
    const journalFills = new Map<string, bigint>();
    for (const entry of journalByGroup.get(id) ?? []) {
      if (entry.reduceOnly) continue;
      const key = legKey(entry.symbol, entry.side);
      try { journalFills.set(key, (journalFills.get(key) ?? 0n) + exact(entry.filledQty)); } catch { item.issues.push('开仓成交仍待确认'); }
      if (!entry.terminal) item.issues.push('开仓成交仍待确认');
    }
    const fromLegs = (): Map<string, bigint> => {
      const legs = new Map<string, bigint>();
      for (const [symbol, leg] of Object.entries(group?.legs ?? {})) {
        try { legs.set(legKey(symbol, leg.side), exact(leg.qty)); } catch { /* A leg without a quantity sets no target. */ }
      }
      return legs;
    };
    // Only a journal fill, never a planned leg, proves exposure when the trade ledger is incomplete.
    if (group && NOTHING_FILLED.has(group.status) && !lots.length && !Object.keys(evidence).length && ![...journalFills.values()].some(qty => qty > EPS)) continue;
    const expected = journalFills.size || !group ? journalFills : fromLegs();
    for (const [key, qty] of expected) if (abs((actual.get(key) ?? 0n) - qty) > EPS) item.issues.push('开仓成交历史尚未补齐');
    let closed = lots.length > 0 && lots.every(lot => lot.remaining <= EPS);
    let source: GroupReport['source'] = 'executions', deliveryFee = 0n;
    let earlyClose = item.closes.some(close => { const expiry = expiryFor(close.symbol); return expiry !== null && close.execTime < expiry; });
    earlyClose ||= earlyGroups.has(id); // Even an unmatched partial fill is evidence of an early reduction.
    let verifiedExpiry = false;
    // Exchange closure evidence replaces, never adds to, fill-based P&L. Cross-expiry groups can retire front legs via
    // exchange closure evidence while back legs stay open (or later close early via executions), so evidence is validated
    // per leg: when every target leg has valid evidence the whole group uses exchange closure evidence (identical to the
    // single-expiry path); when only a subset of legs have evidence, those legs use closure evidence while remaining legs
    // keep fill-based accounting and live MTM sampling.
    const targets = expected.size ? expected : actual.size ? actual : fromLegs();
    const evidencedKeys = new Set<string>();
    let evidenceClosings: Closing[] = [];
    if (Object.keys(evidence).length && targets.size) {
      const CLOCK_SKEW_SLACK_MS = 60_000;
      const minOpenedAt = group ? Math.max(0, group.acceptedAt - CLOCK_SKEW_SLACK_MS) : 0;
      const priorClosedIds = group ? Object.entries(groups)
        .filter(([otherId, other]) => otherId !== id && other.strategyStatus === 'closed' && other.closedAt != null && other.closedAt <= group.acceptedAt)
        .map(([otherId]) => otherId) : [];
      const activeTargets = [...targets.entries()].filter(([, qty]) => qty > EPS);
      const allTargetsEvidenced = activeTargets.length > 0 && activeTargets.every(([key]) => (evidence[key]?.length ?? 0) > 0);
      try {
        let net = 0n, openingFee = 0n, closingFee = 0n, delivery = 0n, premium = 0n;
        const opened: number[] = [], closedTimes: number[] = [], currencies = new Set<string>(), seen = new Set<string>();
        let expiryVerified = true, evidenceEarly = false;
        const amounts: { row: Row; qty: bigint; sell: boolean }[] = [];
        for (const [key, qty] of activeTargets) {
          const legRows = evidence[key] ?? [];
          if (!legRows.length) {
            if (allTargetsEvidenced) throw new Error('Closure quantity mismatch');
            expiryVerified = false;
            continue;
          }
          const [symbol, side] = splitLeg(key);
          const priorCloseExec = priorClosedIds.reduce((max, otherId) => Math.max(max, closeExecByGroup.get(otherId)?.get(key) ?? 0), 0);
          let total = 0n;
          for (const row of legRows) {
            const identity = closureRowIdentity(row);
            if (seen.has(identity)) continue;
            seen.add(identity);
            const owners = evidenceOwners.get(identity);
            if (row.symbol !== symbol || row.side !== side || owners?.size !== 1 || !owners.has(id)) throw new Error('Ambiguous closure evidence');
            const openedAt = Number(row.openTime), closedAt = Number(row.closeTime);
            if (!Number.isSafeInteger(openedAt) || !Number.isSafeInteger(closedAt) || closedAt < openedAt || (group && openedAt < minOpenedAt) || (priorCloseExec > 0 && openedAt <= priorCloseExec)) throw new Error('Invalid closure times');
            const expiry = expiryFor(symbol);
            evidenceEarly ||= expiry !== null && closedAt < expiry;
            expiryVerified &&= expiry !== null && closedAt >= expiry;
            const rowQty = exact(row.qty);
            if (rowQty <= 0n) throw new Error('Invalid closure quantity');
            total += rowQty;
            amounts.push({ row, qty: rowQty, sell: side === 'Sell' });
            opened.push(openedAt);
            closedTimes.push(closedAt);
            currencies.add(settlementCurrency(symbol));
          }
          if (abs(total - qty) > EPS) throw new Error('Closure quantity mismatch');
          evidencedKeys.add(key);
        }
        // A leg's verified retirement survives incomplete monetary fields in older exchange records.
        if (!amounts.length) throw new Error('No closure amounts');
        for (const { row, qty, sell } of amounts) {
          net += exact(row.totalPnl);
          openingFee += exact(row.totalOpenFee);
          const fee = exact(row.totalCloseFee);
          closingFee += fee;
          evidenceEarly ||= fee !== 0n;
          delivery += exact(row.deliveryFee);
          premium += (sell ? 1n : -1n) * mul(exact(row.avgEntryPrice), qty);
        }
        evidenceClosings = amounts.map(({ row, qty }) => ({
          key: legKey(String(row.symbol), String(row.side)), start: Number(row.closeTime), at: Number(row.closeTime), qty, pnl: exact(row.totalPnl),
        }));
        if (allTargetsEvidenced) {
          Object.assign(item, { realized: net, openFee: openingFee, closeFee: closingFee, premium, opened: Math.min(...opened), closed: Math.max(...closedTimes), currencies, issues: [] });
          closed = true; source = 'exchange_closed_positions'; deliveryFee = delivery;
          earlyClose ||= evidenceEarly;
          verifiedExpiry = expiryVerified && !earlyClose;
        } else {
          // Partial retirement (e.g. cross-expiry front leg expired while back leg stays open or closed via trade).
          let combinedRealized = net, combinedOpenFee = openingFee, combinedCloseFee = closingFee, combinedPremium = premium;
          const combinedCurrencies = new Set(currencies);
          let remainingLegsClosed = true;
          for (const [key] of activeTargets) {
            if (evidencedKeys.has(key)) continue;
            const [symbol] = splitLeg(key);
            combinedCurrencies.add(settlementCurrency(symbol));
            combinedRealized += item.legRealized.get(key) ?? 0n;
            combinedOpenFee += item.legOpenFee.get(key) ?? 0n;
            combinedCloseFee += item.legCloseFee.get(key) ?? 0n;
            combinedPremium += item.legPremium.get(key) ?? 0n;
            const legLots = lots.filter(lot => legKey(lot.execution.symbol, lot.execution.side) === key);
            if (!legLots.length || legLots.some(lot => lot.remaining > EPS)) remainingLegsClosed = false;
          }
          item.realized = combinedRealized;
          item.openFee = combinedOpenFee;
          item.closeFee = combinedCloseFee;
          item.premium = combinedPremium;
          item.opened = Math.min(...opened, ...(item.opened === null ? [] : [item.opened]));
          item.currencies = combinedCurrencies;
          deliveryFee = delivery;
          earlyClose ||= evidenceEarly;
          if (remainingLegsClosed) {
            closed = true;
            item.closed = Math.max(...closedTimes, ...(item.closed === null ? [] : [item.closed]));
          }
        }
      } catch {
        if (!closed) item.issues.push('交割或平仓收益待核对');
      }
    }
    // The engine retires a group after a completed close or verified exchange closure. Missing amounts
    // on an already retired group must not bring it back into holdings. For active groups a missing leg
    // can remain even when every lot currently in the trade ledger has already been matched.
    const remaining = new Map<string, bigint>();
    if (group?.strategyStatus !== 'closed') {
      for (const lot of lots) {
        const key = legKey(lot.execution.symbol, lot.execution.side);
        if (!evidencedKeys.has(key)) remaining.set(key, (remaining.get(key) ?? 0n) + lot.remaining);
      }
      for (const [key, qty] of journalFills) {
        const missing = qty - (actual.get(key) ?? 0n);
        if (missing <= EPS || evidencedKeys.has(key)) continue;
        remaining.set(key, (remaining.get(key) ?? 0n) + missing);
        item.currencies.add(settlementCurrency(splitLeg(key)[0]));
        closed = false;
      }
      // A terminal reduce-only order can lead its fills. Count the confirmed reduction once, without
      // pretending to know its price or fee. Contradictory quantities cannot prove that a leg is flat.
      for (const [key, qty] of closeQuantities.get(id) ?? []) {
        if (evidencedKeys.has(key)) continue;
        const opened = actual.get(key) ?? 0n, journalQty = journalFills.get(key) ?? 0n;
        const left = remaining.get(key) ?? 0n;
        const missing = qty - ((opened > journalQty ? opened : journalQty) - left);
        if (missing <= EPS) continue;
        item.issues.push('平仓成交历史尚未补齐');
        if (missing <= left) remaining.set(key, left - missing);
      }
    }
    if (group?.strategyStatus === 'closed' && !closed) item.issues.push('已结束组合的成交或交割记录不完整');
    if (!lots.length && source === 'executions') item.issues.push('等待实际开仓成交记录');
    if (item.currencies.size !== 1) item.issues.push('结算币种待核对');
    if (pendingCloses.has(id)) item.issues.push('平仓成交仍待确认');
    const issues = [...new Set(item.issues)];
    facts.set(id, {
      issues, evidence: evidenceClosings, evidenceTimes: Object.values(evidence).flat().map(row => Number(row.closeTime)),
      retired: group?.strategyStatus === 'closed', retiredAt: group?.closedAt ?? null,
      held: [...new Set([...actual.keys(), ...journalFills.keys()])].filter(key => !evidencedKeys.has(key)).flatMap(key => {
        const opened = actual.get(key) ?? 0n, journalQty = journalFills.get(key) ?? 0n;
        const reduced = sum((closings.get(id) ?? []).filter(closing => closing.key === key).map(closing => closing.qty));
        const qty = (opened > journalQty ? opened : journalQty) - reduced;
        return qty > EPS ? [{ key, qty, expiry: expiryFor(splitLeg(key)[0]) }] : [];
      }),
    });
    // Determine ownership only after confirmed reductions and retirements, including pending groups.
    if (!closed) for (const [key, qty] of remaining) {
      if (qty <= EPS) continue;
      const owner = remainingOwners.get(key);
      if (owner === undefined) remainingOwners.set(key, id);
      else { sharedPositions.add(owner); sharedPositions.add(id); }
    }
    const activeLots = evidencedKeys.size ? lots.filter(lot => !evidencedKeys.has(legKey(lot.execution.symbol, lot.execution.side))) : lots;
    let floating: bigint | null = null;
    if (positions && !closed && activeLots.length && !issues.length) {
      let total = 0n, complete = true;
      for (const [key, qty] of remaining) {
        if (qty <= EPS) continue;
        const [symbol, side] = splitLeg(key);
        const matches = (positionsByLeg.get(key) ?? []).filter(position => { try { return abs(exact(position.size) - qty) <= EPS; } catch { return false; } });
        if (matches.length !== 1) { complete = false; break; }
        // This combination's own cost, not the account-wide average.
        const mark = exact(matches[0]!.markPrice);
        total += sum(activeLots.filter(lot => lot.execution.symbol === symbol && lot.execution.side === side).map(lot => (side === 'Buy' ? 1n : -1n) * mul(mark - lot.price, lot.remaining)));
      }
      if (complete) floating = total;
    }
    const currency = item.currencies.size === 1 ? [...item.currencies][0]! : '待确认';
    const legSymbols = [...(actual.size ? actual : targets).keys()].map(key => splitLeg(key)[0]);
    const parsedExpiries = legSymbols.map(expiryFor);
    const allValidExpiries = parsedExpiries.length > 0 && parsedExpiries.every((value): value is number => value !== null);
    const expirySet = new Set(parsedExpiries);
    const expiry = expirySet.size === 1 ? [...expirySet][0]! : null;
    const maxExpiry = allValidExpiries ? Math.max(...parsedExpiries) : null;
    const multiExpiry = allValidExpiries && expirySet.size > 1;
    const eligible = closed && !issues.length && verifiedExpiry && expiry !== null;
    const closureKind: ClosureKind = earlyClose ? 'early' : (eligible || (closed && !issues.length && verifiedExpiry && multiExpiry)) ? 'expiry' : closed ? 'unknown' : 'holding';
    const exclusionReason = eligible ? '' : earlyClose ? '有提前平仓（含部分减仓），整组不纳入综合统计' : closed && multiExpiry && verifiedExpiry && !issues.length ? '跨到期日组合不纳入单一到期日综合统计' : closed ? '到期结算证据待核实' : '持仓尚未到期结束';
    const remainingFees = sum(activeLots.map(lot => div(mul(lot.fee, lot.remaining), lot.qty)));
    const known = lots.length > 0 || source !== 'executions';
    const markToMarket = floating !== null && !issues.length ? item.realized + floating - remainingFees : null;
    if (markToMarket !== null) marks.set(id, markToMarket);
    const heldLots = activeLots.filter(lot => lot.remaining > EPS);
    if (!closed && !issues.length && heldLots.length) {
      const heldExpiries = new Set(heldLots.map(lot => expiryFor(lot.execution.symbol)));
      const heldExpiry = heldExpiries.size === 1 ? [...heldExpiries][0]! : null;
      const legs: PayoffLeg[] = [];
      let base = item.realized - remainingFees;
      for (const lot of heldLots) {
        const contract = CONTRACT_PATTERN.exec(lot.execution.symbol.toUpperCase());
        if (!contract) { legs.length = 0; break; }
        const sign = lot.execution.side === 'Buy' ? 1n : -1n;
        legs.push({ strike: units(contract[1]!), call: contract[2] === 'C', qty: sign * lot.remaining });
        base -= sign * mul(lot.price, lot.remaining);
      }
      if (heldExpiry !== null && legs.length) payoffs.set(id, { legs, base, expiry: heldExpiry, range: expiryRange(legs, base) });
    }
    const payoff = payoffs.get(id);
    rows.push({
      id, openedAt: item.opened ?? group?.acceptedAt ?? null, strategyMode: group?.mode ?? null,
      closedAt: closed && item.closed !== null ? item.closed : null, currency,
      status: issues.length ? 'pending' : closed ? 'closed' : 'open', issues, legCount: (actual.size ? actual : targets).size,
      openPremium: known ? amount(item.premium) : null, openFee: known ? amount(item.openFee) : null, closeFee: known ? amount(item.closeFee) : null,
      deliveryFee: amount(deliveryFee), netPnl: issues.length ? null : amount(item.realized), floatingPnl: floating === null ? null : amount(floating),
      markToMarketPnl: markToMarket === null ? null : amount(markToMarket),
      expiryPnl: payoff ? { max: payoff.range.max === null ? null : amount(payoff.range.max), min: payoff.range.min === null ? null : amount(payoff.range.min) } : null,
      expiry, maxExpiry, eligible, closureKind, exclusionReason,
      remainingQty: closed ? 0 : amount(sum([...remaining.values()].filter(qty => qty > EPS))), source,
      fills: [...lots.map(lot => lot.execution), ...item.closes], samples: [], sampleCount: 0,
    });
  }
  rows.sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
  for (const row of rows) {
    if (sharedPositions.has(row.id)) {
      row.floatingPnl = row.markToMarketPnl = null;
      marks.delete(row.id);
    }
    let history: SamplePoint[] = [...samples.get(row.id) ?? []].map(sample => ({ ...sample, pnl: Number(sample.pnl) })) /* stored by amountText, already rounded */.sort((a, b) => a.time - b.time);
    if (row.status === 'closed' && row.closedAt !== null) {
      history = history.filter(sample => sample.time < row.closedAt!);
      history.push({ time: row.closedAt, pnl: row.netPnl!, terminal: true });
    }
    row.samples = history;
    row.sampleCount = history.filter(point => !point.terminal).length;
  }
  const series: SeriesReport[] = [];
  for (const currency of [...new Set(rows.filter(row => row.eligible).map(row => row.currency))].sort()) {
    const completed = rows.filter(row => row.eligible && row.currency === currency);
    // Each archived interval still represents continuous raw sampling for the portfolio,
    // including times when another group contributed a mark or settlement in its interior.
    const continuous = new Map<number, number>();
    for (const group of completed) {
      for (let i = 1; i < group.samples.length; i++) {
        const previous = group.samples[i - 1], point = group.samples[i];
        if (point.archiveGap === false) continuous.set(previous.time, Math.max(continuous.get(previous.time) ?? 0, point.time));
      }
    }
    let coveredUntil = -Infinity;
    const timeline = completed.flatMap(row => row.samples.map(point => ({ ...point, groupId: row.id }))).sort((a, b) => a.time - b.time || (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
    let total = 0n, peak = 0n, drawdown = 0n;
    const latest = new Map<string, bigint>(), points: SeriesPoint[] = [];
    for (let index = 0; index < timeline.length;) {
      const time = timeline[index]!.time, simultaneous: typeof timeline = [];
      while (index < timeline.length && timeline[index]!.time === time) simultaneous.push(timeline[index++]!);
      for (const point of simultaneous) {
        const value = exact(point.pnl);
        total += value - (latest.get(point.groupId) ?? 0n);
        latest.set(point.groupId, value);
      }
      if (total > peak) peak = total;
      if (peak - total > drawdown) drawdown = peak - total;
      const { archiveGap: _gap, ...last } = simultaneous.at(-1)!;
      points.push({ ...last, ...(time <= coveredUntil ? { archiveGap: false } : {}), cumulative: amount(total) });
      coveredUntil = Math.max(coveredUntil, continuous.get(time) ?? -Infinity);
    }
    series.push({
      currency, points, totalPnl: amount(total), closedCount: completed.length, wins: completed.filter(row => row.netPnl! > 0).length, maxDrawdown: amount(drawdown),
      sampleSeconds, sampledCount: completed.reduce((count, row) => count + row.sampleCount, 0), unsampledCount: completed.filter(row => row.sampleCount === 0).length,
    });
  }
  const holdings: HoldingReport[] = [];
  const outstanding = rows.filter(row => row.remainingQty > 0);
  for (const currency of [...new Set(outstanding.map(row => row.currency))].sort()) {
    const open = outstanding.filter(row => row.currency === currency);
    const valued = open.filter(row => marks.has(row.id));
    const held = open.flatMap(row => payoffs.get(row.id) ?? []);
    let range: { max: bigint | null; min: bigint | null } | null = null, basis: HoldingReport['expiryBasis'] = null;
    if (held.length === open.length) {
      // Groups that expire together offset each other exactly; across expiries only each expiry's own extremes can be added.
      const byExpiry = [...new Set(held.map(item => item.expiry))].map(expiry => {
        const together = held.filter(item => item.expiry === expiry);
        return expiryRange(together.flatMap(item => item.legs), sum(together.map(item => item.base)));
      });
      const total = (side: 'max' | 'min'): bigint | null => byExpiry.some(item => item[side] === null) ? null : sum(byExpiry.map(item => item[side]!));
      range = { max: total('max'), min: total('min') };
      basis = byExpiry.length === 1 ? 'combined' : 'sum';
    }
    holdings.push({
      currency, openCount: open.length, valuedCount: valued.length,
      markToMarketPnl: valued.length === open.length ? amount(sum(valued.map(row => marks.get(row.id)!))) : null,
      expiryPnl: range ? { max: range.max === null ? null : amount(range.max), min: range.min === null ? null : amount(range.min) } : null, expiryBasis: basis,
    });
  }
  return { report: { groups: rows, series, holdings, unassignedCloses: unassigned }, facts, closings, unassignedTimes, unresolvedClose };
}

/**
 * What one leg had realized before `time`; null when it cannot be proven. Evidence decides once it covers every fill up
 * to then. Before that the fills do: one evidence row can close a leg that had already been reduced on earlier days, and
 * its whole amount must not land on the day of the row.
 */
function realizedBefore(time: number, fills: readonly Closing[], evidence: readonly Closing[]): bigint | null {
  const reduced = fills.filter(item => item.start < time), proven = evidence.filter(item => item.at < time);
  const total = (items: readonly Closing[]): bigint | null => items.some(item => item.pnl === null) ? null : sum(items.map(item => item.pnl!));
  if (!proven.length) return total(reduced);
  return sum(proven.map(item => item.qty)) + EPS >= sum(reduced.map(item => item.qty)) ? total(proven) : null;
}

/**
 * Net P&L realized in [from, until), from every closing fill and the exchange's closed-position evidence. An opening
 * whose problem predates the range and that realized nothing in it has no effect; anything realized in the range that
 * cannot be priced makes the whole result missing, never 0. Opening alone realizes nothing: its fee is charged pro rata
 * to the closes. The BTC perpetual beside an opening is not in the option ledger and is not counted.
 */
export function dailyRealized(input: PerformanceInput, from: number, until: number, now: number): DailyRealized {
  if (!(from < until)) throw new RangeError('统计区间无效');
  const { facts, closings, unassignedTimes, unresolvedClose } = evaluate({ ...input, samples: new Map() });
  const missing = (note: string): DailyRealized => ({ netUsd: null, coverage: 'missing', note });
  const within = (time: number): boolean => time >= from && time < until;
  if (unresolvedClose) return missing('有减仓委托的结果还没有确认');

  let net = 0n;
  const expectedPositions = new Map<string, bigint>();
  for (const id of new Set([...facts.keys(), ...closings.keys()])) {
    const fact = facts.get(id), fills = closings.get(id) ?? [], evidence = fact?.evidence ?? [];
    const retiredAt = fact?.retired ? fact.retiredAt : null;
    if (fact && !(retiredAt !== null && retiredAt < from)) for (const leg of fact.held) {
      if (leg.expiry !== null && leg.expiry <= now) {
        if (within(leg.expiry)) return missing(`组合 ${id} 有合约当日到期，还没有可核对的交割净额`);
      } else if (!fact.retired) expectedPositions.set(leg.key, (expectedPositions.get(leg.key) ?? 0n) + leg.qty);
    }
    const changed = [...fills, ...evidence].filter(item => item.at >= from && item.start < until);
    if (!changed.length && !fact?.evidenceTimes.some(within) && !(retiredAt !== null && within(retiredAt))) continue;
    if (fact?.issues.length) return missing(`组合 ${id} 当日有平仓或结束，但${fact.issues.join('、')}`);
    for (const key of new Set(changed.map(item => item.key))) {
      const legFills = fills.filter(item => item.key === key), legEvidence = evidence.filter(item => item.key === key);
      const before = realizedBefore(from, legFills, legEvidence), after = realizedBefore(until, legFills, legEvidence);
      if (before === null || after === null) return missing(id ? `组合 ${id} 当日的平仓成交不完整` : '当日有平仓委托缺少成交明细');
      net += after - before;
    }
  }

  const notes: string[] = [];
  const unassigned = unassignedTimes.filter(within).length;
  if (unassigned) notes.push(`当日有 ${unassigned} 笔平仓成交无法归属到组合，未计入`);
  if (!input.positions && expectedPositions.size) notes.push('持仓读数过期，无法核对是否有未入账的平仓');
  if (input.positions) for (const [key, qty] of expectedPositions) {
    const live = sum(input.positions.filter(position => legKey(position.symbol, position.side) === key).map(position => exact(position.size)));
    if (live + EPS < qty) { notes.push('持仓少于成交台账，可能有未入账的平仓'); break; }
  }
  return { netUsd: amount(net), coverage: notes.length ? 'partial' : 'complete', note: notes.length ? notes.join('；') : null };
}

/**
 * At most about `limit` points for a chart: the first and last, every terminal point, both sides of every gap longer
 * than `gapMs`, and the lowest and highest of each equal slice. `gapBefore` marks where the line breaks, since the
 * spacing of thinned points no longer shows the gaps.
 */
export function thinPoints<T extends { time: number; terminal?: true; archiveGap?: boolean }>(points: readonly T[], limit: number, gapMs: number, value: (point: T) => number): (T & { gapBefore?: true })[] {
  const gap = points.map((point, index) => index > 0 && point.time - points[index - 1]!.time > gapMs && point.archiveGap !== false);
  const keep = new Set<number>();
  if (points.length <= limit) points.forEach((_, index) => keep.add(index));
  else {
    keep.add(0).add(points.length - 1);
    points.forEach((point, index) => { if (point.terminal) keep.add(index); if (gap[index]) keep.add(index - 1).add(index); });
    const slices = Math.max(1, Math.floor(limit / 2)), size = Math.ceil(points.length / slices);
    for (let start = 0; start < points.length; start += size) {
      let low = start, high = start;
      for (let index = start; index < Math.min(points.length, start + size); index++) {
        if (value(points[index]!) < value(points[low]!)) low = index;
        if (value(points[index]!) > value(points[high]!)) high = index;
      }
      keep.add(low).add(high);
    }
  }
  const result: (T & { gapBefore?: true })[] = [];
  let broken = false;
  points.forEach((point, index) => {
    broken ||= gap[index]!;
    if (!keep.has(index)) return;
    result.push(broken && result.length ? { ...point, gapBefore: true } : { ...point });
    broken = false;
  });
  return result;
}
