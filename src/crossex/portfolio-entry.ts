import Decimal from '../vendor/decimal.mjs';
import { isPairCleanlyMatched } from './generic-exec.ts';
import type { Ledger, RecentExecutions } from './ledger.ts';
import { accountPosFor, intentSymbol, parseSymbolInfo, signedFactor, supportsMinSpread } from './pair.ts';
import { pepeHedge } from './pepe.ts';
import type { Account, EntryBasisUnavailableReason, Order, PairConfig, PortfolioEntryBasis } from './types.ts';

const D = Decimal.clone({ precision: 160 });
type Dec = InstanceType<typeof D>;

const EXECUTED_AMOUNT_TOLERANCE = new D('0.001');
const LEDGER_COST_TOLERANCE = new D('0.001');
const BALANCE_REDUCE = /^(?:koru|cx)-br-/;
const BALANCE_HEDGE = /^(?:koru|cx)-bh-/;
const ADL_REBALANCE = /^cx-reb-adl-/;
const REBALANCE = /^cx-reb-/;
const ADL_EVENT = /^cx-adl-/;

export interface PortfolioEntryInput {
  pair: PairConfig;
  state: Readonly<Ledger> | undefined;
  scope: string | undefined;
  ownedA: string;
  ownedB: string;
  heldA: { eq(value: Decimal.Value): boolean };
  heldB: { eq(value: Decimal.Value): boolean };
  account: Readonly<Account> | undefined;
  now: number;
  blocked?: boolean;
  recent?: Readonly<RecentExecutions> | null;
  readRecent?: () => Readonly<RecentExecutions> | null;
}

export interface PortfolioEntryResult {
  entryBasis?: PortfolioEntryBasis | null;
  entryBasisUnavailableReason?: EntryBasisUnavailableReason;
}

interface CycleEvent {
  rowid: number;
  leg: 'A' | 'B';
  order: Order;
  filled: Dec;
  average: Dec | null;
  reduceOnly: boolean;
}

const freshSnapshot = (at: number, now: number) => Number.isSafeInteger(at) && at <= now && at > now - 6000;

function safeDec(value: string | null | undefined): Dec | null {
  if (typeof value !== 'string' || !/^-?\d{1,80}(?:\.\d{1,200})?$/.test(value)) return null;
  const n = new D(value);
  return n.isFinite() ? n : null;
}

function normalizeZero(value: Dec): string {
  return value.isZero() ? '0' : value.toFixed();
}

function safeOrderSymbol(order: Order): string | undefined {
  try { return intentSymbol(order); } catch { return order.symbol; }
}

function isUnsettled(s: Readonly<Ledger>): boolean {
  return Boolean(
    s.inBatch || s.job?.pending || s.job?.ioc || s.job?.pendingHedge ||
    s.rebalance?.pending || s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending',
  );
}

function hasDividendQtyRatio(pair: PairConfig, s: Readonly<Ledger>): boolean {
  return Boolean(
    pair.navQtyRatio || pair.indexQtyRatio ||
    s.dividendPosition?.pair?.navQtyRatio || s.dividendPosition?.pair?.indexQtyRatio ||
    s.dividendPosition?.dividendMandate?.navQtyRatio || s.dividendPosition?.dividendMandate?.indexQtyRatio,
  );
}

function trustedOrderNotional(order: Order, filled: Dec, average: Dec): Dec {
  const fallback = filled.mul(average);
  const executed = safeDec(order.executedAmount);
  if (executed && executed.gt(0) && executed.minus(fallback).abs().lte(fallback.mul(EXECUTED_AMOUNT_TOLERANCE))) {
    return executed;
  }
  return fallback;
}

function fail(reason: EntryBasisUnavailableReason): PortfolioEntryResult {
  return { entryBasis: null, entryBasisUnavailableReason: reason };
}

function checkRepairContamination(
  events: readonly CycleEvent[],
  spreadComparable: boolean,
  sizes: ReturnType<typeof pepeHedge>,
): boolean {
  if (!spreadComparable) {
    const sawReduce = { A: false, B: false };
    for (const ev of events) {
      const text = ev.order.text ?? '';
      if (BALANCE_REDUCE.test(text)) return false;
      if (BALANCE_HEDGE.test(text) && (ev.reduceOnly || sawReduce[ev.leg])) return false;
      if (ev.reduceOnly) sawReduce[ev.leg] = true;
    }
    return true;
  }
  const sizeA = sizes?.a ?? 1;
  const sizeB = sizes?.b ?? 1;
  const unhedgedOpen = { A: new D(0), B: new D(0) };
  const unhedgedClose = { A: new D(0), B: new D(0) };
  for (const ev of events) {
    const leg = ev.leg;
    const other = leg === 'A' ? 'B' : 'A';
    const qty = ev.filled.mul(leg === 'A' ? sizeA : sizeB);
    const text = ev.order.text ?? '';
    const isBr = BALANCE_REDUCE.test(text);
    const isBh = BALANCE_HEDGE.test(text);
    const isAdlReb = ADL_REBALANCE.test(text);
    const isNonAdlReb = !isAdlReb && REBALANCE.test(text);
    const isAdl = ADL_EVENT.test(text);

    if (isNonAdlReb) return false;
    if (isBr) {
      if (!ev.reduceOnly || unhedgedOpen[leg].gt(0) || unhedgedClose[other].lt(qty)) return false;
      unhedgedClose[other] = unhedgedClose[other].minus(qty);
    } else if (isBh) {
      if (ev.reduceOnly || unhedgedClose[leg].gt(0) || unhedgedOpen[other].lt(qty)) return false;
      unhedgedOpen[other] = unhedgedOpen[other].minus(qty);
    } else if (isAdl || isAdlReb || ev.reduceOnly) {
      if (!ev.reduceOnly || unhedgedOpen[leg].gt(0)) return false;
      const matched = D.min(qty, unhedgedClose[other]);
      unhedgedClose[other] = unhedgedClose[other].minus(matched);
      unhedgedClose[leg] = unhedgedClose[leg].plus(qty.minus(matched));
    } else {
      if (unhedgedClose[leg].gt(0)) return false;
      const matched = D.min(qty, unhedgedOpen[other]);
      unhedgedOpen[other] = unhedgedOpen[other].minus(matched);
      unhedgedOpen[leg] = unhedgedOpen[leg].plus(qty.minus(matched));
    }
  }
  return unhedgedOpen.A.isZero() && unhedgedOpen.B.isZero() &&
    unhedgedClose.A.isZero() && unhedgedClose.B.isZero();
}

function replayLegMwa(events: readonly CycleEvent[], leg: 'A' | 'B', expectedAbsQty: Dec): Dec | null {
  let qty = new D(0);
  let value = new D(0);
  for (const ev of events) {
    if (ev.leg !== leg) continue;
    if (!ev.reduceOnly) {
      if (!ev.average || !ev.average.gt(0)) return null;
      qty = qty.plus(ev.filled);
      value = value.plus(trustedOrderNotional(ev.order, ev.filled, ev.average));
    } else {
      const nextQty = qty.minus(ev.filled);
      if (nextQty.lt(0)) return null;
      if (nextQty.isZero()) {
        qty = new D(0);
        value = new D(0);
      } else {
        value = value.mul(nextQty).div(qty);
        qty = nextQty;
      }
    }
  }
  if (!qty.eq(expectedAbsQty) || !value.gt(0)) return null;
  return value;
}

export function computePortfolioEntryBasis(input: PortfolioEntryInput): PortfolioEntryResult {
  const { pair, state: s, scope, account, now, blocked } = input;
  const qtyA = safeDec(input.ownedA);
  const qtyB = safeDec(input.ownedB);
  if (!qtyA || !qtyB) return fail('unverified');
  if (qtyA.isZero() && qtyB.isZero()) return {};

  const symA = pair.legA.symbol;
  const symB = pair.legB.symbol;
  if (!s || !scope || !s.binding?.uid || symA === symB || blocked) return fail('unverified');
  if (
    isUnsettled(s) ||
    s.costs?.maker ||
    s.job?.status === 'review' ||
    s.adl?.incident?.status === 'review' ||
    s.pendingConflict ||
    s.iocEvidence?.pendingConflict ||
    s.closeReview
  ) {
    return fail('unverified');
  }

  const dirA = signedFactor(pair.legA.side);
  const dirB = signedFactor(pair.legB.side);
  if (qtyA.times(dirA).lte(0) || qtyB.times(dirB).lte(0) || !isPairCleanlyMatched(s, pair)) {
    return fail('unverified');
  }

  if (!account || !freshSnapshot(account.at, now) || account.uid !== s.binding.uid) {
    return fail('unverified');
  }
  const actualA = safeDec(accountPosFor(account, symA));
  const actualB = safeDec(accountPosFor(account, symB));
  if (!actualA || !actualB || !input.heldA.eq(actualA) || !input.heldB.eq(actualB)) {
    return fail('unverified');
  }

  const costs = s.costs?.binding === s.bindingVersion ? s.costs : undefined;
  const legCostA = costs?.legs?.[symA];
  const legCostB = costs?.legs?.[symB];
  // L054: a snapshot predating a recorded fill cannot verify that fill.
  if ((legCostA && Number.isSafeInteger(legCostA.at) && legCostA.at > 0 && account.at < legCostA.at) ||
      (legCostB && Number.isSafeInteger(legCostB.at) && legCostB.at > 0 && account.at < legCostB.at)) {
    return fail('unverified');
  }

  const costQtyA = safeDec(legCostA?.qty);
  const costQtyB = safeDec(legCostB?.qty);
  const costValA = safeDec(legCostA?.value);
  const costValB = safeDec(legCostB?.value);
  const costAtA = legCostA?.at;
  const costAtB = legCostB?.at;
  if (
    !costs || !legCostA || !legCostB ||
    !costQtyA || !costQtyA.eq(qtyA) || !costQtyB || !costQtyB.eq(qtyB) ||
    !costValA || !costValA.gt(0) || !costValB || !costValB.gt(0) ||
    typeof costAtA !== 'number' || !Number.isSafeInteger(costAtA) || costAtA <= 0 ||
    typeof costAtB !== 'number' || !Number.isSafeInteger(costAtB) || costAtB <= 0
  ) {
    return fail('missing-basis');
  }

  const recent = input.recent !== undefined ? input.recent : (input.readRecent?.() ?? null);
  if (!recent) return fail('history-truncated');

  const floor = s.bindingExecFloor ?? 0;
  const scoped = recent.groups.get(scope) ?? [];
  const relevant: { rowid: number; leg: 'A' | 'B'; order: Order }[] = [];
  for (const rec of scoped) {
    if (rec.binding !== s.bindingVersion || rec.rowid <= floor) continue;
    const sym = safeOrderSymbol(rec.order);
    if (sym === symA) relevant.push({ rowid: rec.rowid, leg: 'A', order: rec.order });
    else if (sym === symB) relevant.push({ rowid: rec.rowid, leg: 'B', order: rec.order });
  }

  let remA = qtyA;
  let remB = qtyB;
  const events: CycleEvent[] = [];
  for (let i = relevant.length - 1; i >= 0; i--) {
    const rec = relevant[i]!;
    if (rec.rowid < recent.contiguousFrom) return fail('history-truncated');
    const { order, leg } = rec;
    const filled = safeDec(order.filled);
    if (!filled || filled.lt(0)) return fail('missing-basis');
    if (filled.isZero()) continue;
    // L054: a snapshot predating any fill in the active cycle (e.g. ADL reduce keeping older cost.at) cannot verify it.
    if (Number.isSafeInteger(order.at) && order.at > 0 && account.at < order.at) {
      return fail('unverified');
    }
    if (!order.terminal || (order.side !== 'BUY' && order.side !== 'SELL') || typeof order.reduceOnly !== 'boolean') {
      return fail('missing-basis');
    }
    const dir = leg === 'A' ? dirA : dirB;
    const delta = order.side === 'BUY' ? filled : filled.neg();
    const isOpen = delta.times(dir).gt(0);
    if (isOpen !== !order.reduceOnly) return fail('missing-basis');
    const currentRem = leg === 'A' ? remA : remB;
    const prevRem = currentRem.minus(delta);
    if (prevRem.times(dir).lt(0)) return fail('missing-basis');
    let average: Dec | null = null;
    if (!order.reduceOnly) {
      average = safeDec(order.average);
      if (!average || !average.gt(0)) return fail('missing-basis');
    } else if (order.average !== null && order.average !== undefined && order.average !== '') {
      average = safeDec(order.average);
    }
    events.push({ rowid: rec.rowid, leg, order, filled, average, reduceOnly: order.reduceOnly });
    if (leg === 'A') remA = prevRem;
    else remB = prevRem;
    if (remA.isZero() && remB.isZero()) break;
  }

  if (!remA.isZero() || !remB.isZero() || events.length === 0) {
    return fail('history-truncated');
  }
  events.reverse();

  const sizes = pepeHedge(pair);
  const parsedA = parseSymbolInfo(symA);
  const parsedB = parseSymbolInfo(symB);
  const ratioDec = safeDec(pair.ratio);
  const sameBaseOneToOne = Boolean(parsedA && parsedB && parsedA.base === parsedB.base && ratioDec?.eq(1));
  const spreadComparable = supportsMinSpread(pair) && !hasDividendQtyRatio(pair, s) && Boolean(sizes || sameBaseOneToOne);

  if (!checkRepairContamination(events, spreadComparable, sizes)) {
    return fail('repair-adjusted');
  }

  const absA = qtyA.abs();
  const absB = qtyB.abs();
  const valueA = replayLegMwa(events, 'A', absA);
  const valueB = replayLegMwa(events, 'B', absB);
  if (!valueA || !valueB) return fail('missing-basis');
  if (
    valueA.minus(costValA).abs().gt(costValA.mul(LEDGER_COST_TOLERANCE)) ||
    valueB.minus(costValB).abs().gt(costValB.mul(LEDGER_COST_TOLERANCE))
  ) {
    return fail('missing-basis');
  }

  const rawAvgA = valueA.div(absA);
  const rawAvgB = valueB.div(absB);
  const avgPriceA = normalizeZero(rawAvgA.toDecimalPlaces(12));
  const avgPriceB = normalizeZero(rawAvgB.toDecimalPlaces(12));

  if (!spreadComparable) {
    return { entryBasis: { avgPriceA, avgPriceB, spreadBps: null, spreadUnavailableReason: 'non-spread-pair' } };
  }
  if (!parsedA || !parsedB || parsedA.quote !== parsedB.quote) {
    return { entryBasis: { avgPriceA, avgPriceB, spreadBps: null, spreadUnavailableReason: 'cross-quote' } };
  }

  const sizeA = sizes?.a ?? 1;
  const sizeB = sizes?.b ?? 1;
  const unitA = rawAvgA.div(sizeA);
  const unitB = rawAvgB.div(sizeB);
  const buyUnit = pair.legA.side === 'LONG' ? unitA : unitB;
  const sellUnit = pair.legA.side === 'LONG' ? unitB : unitA;
  const spreadDec = absA.mul(sizeA).eq(absB.mul(sizeB))
    ? (() => {
      const buyVal = pair.legA.side === 'LONG' ? valueA : valueB;
      const sellVal = pair.legA.side === 'LONG' ? valueB : valueA;
      return sellVal.minus(buyVal).div(buyVal).mul(10_000).toDecimalPlaces(8);
    })()
    : sellUnit.minus(buyUnit).div(buyUnit).mul(10_000).toDecimalPlaces(8);

  return { entryBasis: { avgPriceA, avgPriceB, spreadBps: normalizeZero(spreadDec) } };
}
