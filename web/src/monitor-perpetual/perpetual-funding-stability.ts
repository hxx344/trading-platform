// 源自 project-aggregation 工作台 modules/monitor/lib/perpetual-funding-stability.ts（提交 c84ba27）。
import type { SettledFundingRecord } from '../../../src/vendor/exchange-funding-history.mjs';
import { fundingFreshUntil, hasSettlementGap, missingKrakenTail, settlementGaps, KRAKEN_TAIL_REASON, SETTLEMENT_GAP_REASON, type SettlementGap, type FundingWindowHours, type FundingWindowTotal, type PerpetualFundingLeg } from '../../../src/vendor/perpetual-funding-history.ts';

const DAY_MS = 86_400_000;
export type FundingStabilityDays = 3 | 7 | 30;
export type FundingStabilityStatus = FundingWindowTotal['status'];
export interface FundingStabilityDay {
  from: number;
  to: number;
  longPercent: number | null;
  shortPercent: number | null;
  netPercent: number | null;
  longCount: number;
  shortCount: number;
  status: FundingStabilityStatus;
  reason: string;
}
export interface FundingStabilityLegEvent extends SettledFundingRecord { percent: number }
export interface FundingStabilityEvent {
  time: number;
  /** Actual settlement charges, in percent of one leg's equal notional. */
  longPercent: number;
  shortPercent: number;
  netPercent: number;
  cumulativePercent: number;
}
export interface FundingStabilityReport {
  days: FundingStabilityDays;
  from: number | null;
  to: number | null;
  asOf: number | null;
  total: FundingWindowTotal;
  status: FundingStabilityStatus;
  reason: string;
  /** Oldest first; unavailable days contain null amounts, never synthetic zero. */
  daily: FundingStabilityDay[];
  /** Available only when every day of the requested window is covered. */
  events: FundingStabilityEvent[];
  cumulative: { time: number; netPercent: number }[];
  /** Original per-settlement rates, including partial history, without normalization. */
  longEvents: FundingStabilityLegEvent[];
  shortEvents: FundingStabilityLegEvent[];
  positiveDays: number;
  validDays: number;
  totalDays: number;
  /** Overall measures are null for incomplete windows; retained stale/error values keep their status. */
  positiveRatio: number | null;
  worstDayPercent: number | null;
  longestNegativeDays: number | null;
  maxDrawdownPercent: number | null;
  meanDayPercent: number | null;
}

function net(long: number, short: number) {
  const difference = short - long;
  // Equal economic amounts collected at different frequencies can differ by a few ulps.
  return Math.abs(difference) <= Number.EPSILON * 4 * (Math.abs(long) + Math.abs(short)) ? 0 : difference;
}

function normalize(leg: PerpetualFundingLeg): PerpetualFundingLeg {
  const coverage = leg.coverage;
  if (coverage && (!Number.isSafeInteger(coverage.from) || !Number.isSafeInteger(coverage.to) || coverage.from < 0 || coverage.from > coverage.to)) {
    throw Error('历史覆盖时间无效');
  }
  const src = leg.records;
  const len = src.length;
  if (!coverage) {
    for (let i = 0; i < len; i++) {
      const row = src[i]!;
      if (!Number.isSafeInteger(row.time) || row.time < 0 || !Number.isFinite(row.rate) || Math.abs(row.rate) > 1) {
        throw Error('历史结算记录无效');
      }
    }
    return { ...leg, records: [] };
  }

  // Fast path: check if records are already strictly ascending and inside [coverage.from, coverage.to].
  let strictlyAscendingInBounds = true;
  let prevTime = -1;
  for (let i = 0; i < len; i++) {
    const row = src[i]!;
    const t = row.time;
    const r = row.rate;
    if (!Number.isSafeInteger(t) || t < 0 || !Number.isFinite(r) || Math.abs(r) > 1) {
      throw Error('历史结算记录无效');
    }
    if (t < coverage.from || t > coverage.to || t <= prevTime) {
      strictlyAscendingInBounds = false;
    }
    prevTime = t;
  }
  if (strictlyAscendingInBounds) {
    return leg;
  }

  const records = new Map<number, number>();
  for (let i = 0; i < len; i++) {
    const row = src[i]!;
    if (row.time < coverage.from || row.time > coverage.to) continue;
    const existing = records.get(row.time);
    if (existing !== undefined && existing !== row.rate) throw Error('同一时刻的历史结算记录冲突');
    records.set(row.time, row.rate);
  }
  const entries = Array.from(records.entries());
  entries.sort((a, b) => a[0] - b[0]);
  const out = new Array<SettledFundingRecord>(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i]!;
    out[i] = { time: pair[0], rate: pair[1] };
  }
  return { ...leg, records: out };
}

function upperBoundTime(records: readonly SettledFundingRecord[], target: number): number {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (records[mid]!.time <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sumRatesSlice(records: readonly SettledFundingRecord[], startIdx: number, endIdx: number): number {
  let total = 0;
  let correction = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const next = records[i]!.rate - correction;
    const updated = total + next;
    correction = (updated - total) - next;
    total = updated;
  }
  return total;
}

function sumLegEventPercents(events: readonly FundingStabilityLegEvent[]): number {
  let total = 0;
  let correction = 0;
  for (let i = 0; i < events.length; i++) {
    const next = events[i]!.percent - correction;
    const updated = total + next;
    correction = (updated - total) - next;
    total = updated;
  }
  return total;
}

/** Actual settled carry for (from, asOf], short receipts minus long charges.
 * Coverage and a real preceding anchor establish an observable window, not proof
 * that an exchange omitted no settlements. Current terms only inform the latest segment.
 */
export function analyzeFundingStability(longInput: PerpetualFundingLeg | undefined, shortInput: PerpetualFundingLeg | undefined,
  days: FundingStabilityDays, now: number): FundingStabilityReport {
  const total: FundingWindowTotal = { hours: days * 24 as FundingWindowHours, asOf: null,
    longPercent: null, shortPercent: null, netPercent: null, longCount: 0, shortCount: 0, status: 'pending', reason: '历史结算采集中' };
  const result: FundingStabilityReport = { days, from: null, to: null, asOf: null, total,
    status: total.status, reason: total.reason, daily: [], events: [], cumulative: [], longEvents: [], shortEvents: [],
    positiveDays: 0, validDays: 0, totalDays: days, positiveRatio: null, worstDayPercent: null,
    longestNegativeDays: null, maxDrawdownPercent: null, meanDayPercent: null };
  const finish = (status: FundingStabilityStatus, reason: string) => {
    result.status = total.status = status; result.reason = total.reason = reason;
    return result;
  };
  if ((days !== 3 && days !== 7 && days !== 30) || !Number.isFinite(now)) return finish('error', '统计窗口或当前时间无效');
  if (!longInput || !shortInput) return result;
  if (longInput.status === 'unsupported' || shortInput.status === 'unsupported') return finish('unsupported',
    (longInput.status === 'unsupported' ? longInput.error : shortInput.error) || '该组合暂不支持历史结算');
  let long: PerpetualFundingLeg, short: PerpetualFundingLeg;
  try { long = normalize(longInput); short = normalize(shortInput); }
  catch (error) { return finish('error', error instanceof Error ? error.message : '历史结算记录无效'); }
  const failed = long.status === 'error' || short.status === 'error' || Boolean(long.error || short.error);
  if (!long.coverage || !short.coverage) return finish(failed ? 'error' : 'pending', long.error || short.error || '历史结算采集中');
  const asOf = Math.min(long.coverage.to, short.coverage.to), from = asOf - days * DAY_MS;
  result.asOf = result.to = total.asOf = asOf; result.from = from;
  if (asOf > now + 5_000) return finish('stale', '历史截止时间超前，暂不计算稳定度');
  total.freshUntil = fundingFreshUntil(long, short);
  const stale = now > total.freshUntil;
  const pending = long.backfillComplete === false || short.backfillComplete === false || long.status === 'pending' || short.status === 'pending';
  const longGaps: SettlementGap[] = settlementGaps(long.records, long.schedule, long.exchange);
  const shortGaps: SettlementGap[] = settlementGaps(short.records, short.schedule, short.exchange);
  const state = (complete: boolean, gap = false, late = false): { status: FundingStabilityStatus; reason: string } => {
    if (gap) return { status: 'partial', reason: SETTLEMENT_GAP_REASON };
    if (late) return { status: 'partial', reason: KRAKEN_TAIL_REASON };
    if (stale) return { status: 'stale', reason: '历史已过期，保留已取得的结算数据' };
    if (failed) return { status: 'error', reason: '更新失败，保留已取得的结算数据' };
    if (!complete) return pending ? { status: 'pending', reason: '正在回补历史结算，完整日之外不补零' }
      : { status: 'partial', reason: '历史覆盖、窗口前结算或每日结算记录不足' };
    return { status: 'ready', reason: '' };
  };

  const longRecs = long.records;
  const shortRecs = short.records;
  const longCov = long.coverage;
  const shortCov = short.coverage;
  let longIdx = upperBoundTime(longRecs, from);
  let shortIdx = upperBoundTime(shortRecs, from);
  const longWindowStart = longIdx;
  const shortWindowStart = shortIdx;

  let hasGap = false;
  let hasLate = false;
  let allLongDaysReady = true;
  let allShortDaysReady = true;
  let validDays = 0;
  let positiveDays = 0;
  let worstDay = Number.POSITIVE_INFINITY;

  for (let day = 0; day < days; day++) {
    const start = from + day * DAY_MS;
    const end = start + DAY_MS;

    const lStart = longIdx;
    while (longIdx < longRecs.length && longRecs[longIdx]!.time <= end) longIdx++;
    const lCount = longIdx - lStart;
    const lGap = longGaps.length > 0 && hasSettlementGap(longGaps, start, end);
    const lCovered = longCov.from <= start && longCov.to >= end && lStart > 0 && lCount > 0;
    const lLate = missingKrakenTail(long, end);
    const lPercent = lCovered && !lGap && !lLate ? sumRatesSlice(longRecs, lStart, longIdx) * 100 : null;
    if (lPercent === null) allLongDaysReady = false;

    const sStart = shortIdx;
    while (shortIdx < shortRecs.length && shortRecs[shortIdx]!.time <= end) shortIdx++;
    const sCount = shortIdx - sStart;
    const sGap = shortGaps.length > 0 && hasSettlementGap(shortGaps, start, end);
    const sCovered = shortCov.from <= start && shortCov.to >= end && sStart > 0 && sCount > 0;
    const sLate = missingKrakenTail(short, end);
    const sPercent = sCovered && !sGap && !sLate ? sumRatesSlice(shortRecs, sStart, shortIdx) * 100 : null;
    if (sPercent === null) allShortDaysReady = false;

    const dayGap = lGap || sGap;
    const dayLate = lLate || sLate;
    if (dayGap) hasGap = true;
    if (dayLate) hasLate = true;

    const netPercent = lPercent === null || sPercent === null ? null : net(lPercent, sPercent);
    if (netPercent !== null) {
      validDays++;
      if (netPercent > 0) positiveDays++;
      if (netPercent < worstDay) worstDay = netPercent;
    }
    const dayState = state(netPercent !== null, dayGap, dayLate);
    result.daily.push({
      from: start,
      to: end,
      longPercent: lPercent,
      shortPercent: sPercent,
      netPercent,
      longCount: lCount,
      shortCount: sCount,
      status: dayState.status,
      reason: dayState.reason,
    });
  }

  const longCount = longIdx - longWindowStart;
  const shortCount = shortIdx - shortWindowStart;
  const longEvents = new Array<FundingStabilityLegEvent>(longCount);
  for (let i = 0; i < longCount; i++) {
    const row = longRecs[longWindowStart + i]!;
    longEvents[i] = { time: row.time, rate: row.rate, percent: row.rate * 100 };
  }
  const shortEvents = new Array<FundingStabilityLegEvent>(shortCount);
  for (let i = 0; i < shortCount; i++) {
    const row = shortRecs[shortWindowStart + i]!;
    shortEvents[i] = { time: row.time, rate: row.rate, percent: row.rate * 100 };
  }
  result.longEvents = longEvents;
  result.shortEvents = shortEvents;
  total.longCount = longCount;
  total.shortCount = shortCount;
  if (allLongDaysReady) total.longPercent = sumLegEventPercents(longEvents);
  if (allShortDaysReady) total.shortPercent = sumLegEventPercents(shortEvents);
  result.validDays = validDays;
  result.positiveDays = positiveDays;
  if (validDays !== days) {
    const status = state(false, hasGap, hasLate);
    return finish(status.status, status.reason);
  }
  total.netPercent = net(total.longPercent!, total.shortPercent!);

  // Linear two-pointer merge over strictly ascending longEvents & shortEvents (zero Map/sort allocations).
  let cumulativeLong = 0, cumulativeShort = 0, longCorrection = 0, shortCorrection = 0, peak = 0, drawdown = 0;
  result.cumulative.push({ time: from, netPercent: 0 });
  let li = 0;
  let si = 0;
  while (li < longCount || si < shortCount) {
    let time: number;
    let longPercent = 0;
    let shortPercent = 0;
    if (si >= shortCount || (li < longCount && longEvents[li]!.time < shortEvents[si]!.time)) {
      const ev = longEvents[li++]!;
      time = ev.time;
      longPercent = ev.percent;
    } else if (li >= longCount || shortEvents[si]!.time < longEvents[li]!.time) {
      const ev = shortEvents[si++]!;
      time = ev.time;
      shortPercent = ev.percent;
    } else {
      const lev = longEvents[li++]!;
      const sev = shortEvents[si++]!;
      time = lev.time;
      longPercent = lev.percent;
      shortPercent = sev.percent;
    }
    const nextLong = longPercent - longCorrection, updatedLong = cumulativeLong + nextLong;
    const nextShort = shortPercent - shortCorrection, updatedShort = cumulativeShort + nextShort;
    longCorrection = (updatedLong - cumulativeLong) - nextLong;
    shortCorrection = (updatedShort - cumulativeShort) - nextShort;
    cumulativeLong = updatedLong;
    cumulativeShort = updatedShort;
    const cumulativePercent = net(cumulativeLong, cumulativeShort);
    if (cumulativePercent > peak) peak = cumulativePercent;
    const dd = peak - cumulativePercent;
    if (dd > drawdown) drawdown = dd;
    result.events.push({ time, longPercent, shortPercent, netPercent: net(longPercent, shortPercent), cumulativePercent });
    result.cumulative.push({ time, netPercent: cumulativePercent });
  }
  if (result.cumulative[result.cumulative.length - 1]!.time < asOf) {
    result.cumulative.push({ time: asOf, netPercent: total.netPercent });
  }
  let negative = 0, longest = 0;
  for (let i = 0; i < result.daily.length; i++) {
    negative = result.daily[i]!.netPercent! < 0 ? negative + 1 : 0;
    if (negative > longest) longest = negative;
  }
  result.positiveRatio = positiveDays / days;
  result.worstDayPercent = worstDay;
  result.longestNegativeDays = longest;
  result.maxDrawdownPercent = drawdown;
  result.meanDayPercent = total.netPercent / days;
  const status = state(true);
  return finish(status.status, status.reason);
}
