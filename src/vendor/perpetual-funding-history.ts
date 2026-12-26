// 源自 project-aggregation 工作台 modules/monitor/lib/perpetual-funding-history.ts（提交 c84ba27）。
import type { SettledFundingRecord, FundingHistoryRange } from './exchange-funding-history.mjs';
import { settlementSlot, type SettlementSchedule } from './funding-schedule.ts';
import type { CanonicalWindowStability } from './perpetual-funding-stability.ts';

export const PERPETUAL_FUNDING_REFRESH_MS = 300_000;
export const PERPETUAL_FUNDING_STALE_MS = 615_000;
export const PERPETUAL_FUNDING_LOOKBACK_MS = 32 * 86_400_000;
export const SETTLEMENT_GAP_REASON = '窗口内有结算缺口，待回补后计算';
export const KRAKEN_TAIL_REASON = 'Kraken 末笔结算尚未查到，等待复查';
export type FundingWindowHours = 24 | 72 | 168 | 720;
export interface FundingHistoryPairRequest {
  base: string; longKey: string; shortKey: string;
  longListedAt?: number | null; shortListedAt?: number | null;
}
export interface PerpetualFundingLeg {
  key: string;
  exchange: string;
  symbol: string;
  /** Catalog fingerprint, independent of prices and current funding forecasts. */
  identity: string;
  listedAt?: number | null;
  status: 'pending' | 'ready' | 'error' | 'unsupported';
  fetchedAt: number | null;
  coverage: FundingHistoryRange | null;
  records: SettledFundingRecord[];
  /** Only the latest segment can be corroborated by today's published terms. */
  schedule?: SettlementSchedule | null;
  error: string;
  /** A successful recent window can be read while older chunks are still backfilling. */
  backfillComplete?: boolean;
  nextRefreshAt?: number;
  /** Freshness deadline based on the next expected settlement and its publication grace. */
  freshUntil?: number;
  cacheUpdatedAt?: number;
}
export interface PerpetualFundingHistoryReport {
  schemaVersion: 1;
  generatedAt: number;
  legs: Record<string, PerpetualFundingLeg>;
  storageError?: string;
}
export interface FundingWindowTotal {
  hours: FundingWindowHours;
  longListedAt?: number;
  shortListedAt?: number;
  asOf: number | null;
  freshUntil?: number;
  /** Earliest scheduled reread for two complete archive legs, on the server clock. */
  nextRefreshAt?: number;
  longPercent: number | null;
  shortPercent: number | null;
  netPercent: number | null;
  longCount: number;
  shortCount: number;
  status: 'ready' | 'pending' | 'partial' | 'stale' | 'error' | 'unsupported';
  reason: string;
  /** Optional bidirectional 3/7/30d settled stability attached when requested by scanner-data. */
  stability?: CanonicalWindowStability;
}

export interface SettlementGap extends FundingHistoryRange { interval: number }

/** Only infer holes *between* real settlements. Work in minutes to ignore publication
 * jitter, retaining exact millisecond timestamps and real zeros in the ledger.
 * A run of four evenly spaced records establishes a historical cadence. At a
 * transition either adjacent cadence can explain the distance between records. */
export function settlementGaps(records: readonly SettledFundingRecord[], schedule?: SettlementSchedule | null, exchange?: string): SettlementGap[] {
  if (records.length < 2) return [];
  const raw = records.map(row => row.time);
  if (raw.some((time, i) => i > 0 && time < raw[i - 1]!)) raw.sort((a, b) => a - b);
  // 已核实的 Kraken PF 按固定整点结算。连续隔小时缺笔不能视为变周期。
  if (exchange === 'kraken') {
    const interval = 3_600_000, gaps: SettlementGap[] = [];
    for (let i = 1; i < raw.length; i++) {
      const from = raw[i - 1]! + interval, to = raw[i]! - interval;
      if (from <= to) gaps.push({ from, to, interval });
    }
    return gaps;
  }
  const times = raw.map(time => Math.floor(time / 60_000) * 60_000);
  const offsetAt = (i: number) => raw[i]! - times[i]!;
  const runs: { start: number; end: number; step: number }[] = [];
  for (let i = 1; i < times.length; i++) {
    const step = times[i]! - times[i - 1]!, previous = runs.at(-1);
    if (previous?.step === step) previous.end = i;
    else runs.push({ start: i - 1, end: i, step });
  }
  const regular = runs.filter(run => run.step > 0 && run.step <= 86_400_000 && run.end - run.start >= 3);
  // A recent interval switch need not have four observations yet. A matching
  // pair on the published grid establishes the new segment after the old one.
  if (schedule && schedule.interval >= 60_000 && schedule.interval <= 86_400_000) {
    const current = { interval: schedule.interval, anchor: Math.floor(schedule.anchor / 60_000) * 60_000 };
    const aligned = (i: number) => settlementSlot(times[i]!, current) === times[i];
    const last = regular.at(-1);
    if (!last || last.step !== current.interval || !aligned(last.end)) {
      const match = runs.find(run => run.start >= (last?.end ?? 0) && run.step === current.interval && aligned(run.start));
      if (match) regular.push(match);
      else if (aligned(times.length - 1) && last?.end !== times.length - 1) {
        regular.push({ start: times.length - 1, end: times.length - 1, step: current.interval });
      }
    }
  }
  const gaps: SettlementGap[] = [];
  let next = 0;
  for (const [index, run] of runs.entries()) {
    while (next < regular.length && regular[next]!.end <= run.start) next++;
    if (run === regular[next]) continue;
    const before = regular[next - 1], after = regular[next];
    const left = before ? run.start - before.end : Infinity, right = after ? after.start - run.end : Infinity;
    const nearest = left < right || (left === right && (before?.step ?? 0) >= (after?.step ?? 0)) ? before : after;
    const interval = nearest?.step ?? Math.max(runs[index - 1]?.step ?? 0, runs[index + 1]?.step ?? 0);
    if (!interval || interval > 86_400_000 || (!nearest && run.step < 2 * interval)) continue;
    for (let i = run.start; i < run.end; i++) {
      // An extra settlement between slots counts towards carry but cannot
      // move the established grid and hide a missing regular settlement.
      const start = times[i]!, end = times[i + 1]!;
      const grid = { interval, anchor: nearest ? times[nearest.start]! : start };
      const from = settlementSlot(start, grid) + interval;
      if (from >= end) continue;
      // Preserve a consistent sub-minute phase for exact (from, to] cutoffs.
      const first = nearest?.start ?? i, last = nearest?.end ?? i + 1;
      const offset = offsetAt(i) === offsetAt(i + 1) ? offsetAt(i)
        : offsetAt(first) === offsetAt(last) ? offsetAt(first) : 0;
      gaps.push({ from: from + offset, to: settlementSlot(end - 1, grid) + offset, interval });
    }
  }
  return gaps;
}

/** (from, to] may cut through a multi-slot gap, including at an exact daily boundary. */
export function hasSettlementGap(gaps: readonly SettlementGap[], from: number, to: number) {
  return gaps.some(gap => {
    if (gap.to <= from || gap.from > to) return false;
    const skipped = Math.max(0, Math.floor((from - gap.from) / gap.interval) + 1);
    return gap.from + skipped * gap.interval <= to;
  });
}

// 两条真实记录间的缺口由 settlementGaps 处理。共同截止可能早于单腿的查询水位。
export function missingKrakenTail(leg: PerpetualFundingLeg, to: number) {
  if (leg.exchange !== 'kraken') return false;
  const slot = Math.floor(to / 3_600_000) * 3_600_000;
  return !leg.records.some(row => row.time >= slot);
}

export function fundingFreshUntil(long?: PerpetualFundingLeg, short?: PerpetualFundingLeg): number {
  const deadline = (leg?: PerpetualFundingLeg) => leg?.freshUntil ?? ((leg?.coverage?.to ?? 0) + PERPETUAL_FUNDING_STALE_MS);
  return Math.min(deadline(long), deadline(short));
}

export function fundingTotalIsFresh(total: Pick<FundingWindowTotal, 'asOf' | 'freshUntil'>, now: number): boolean {
  return total.asOf !== null && total.asOf <= now + 5_000 && now <= (total.freshUntil ?? total.asOf + PERPETUAL_FUNDING_STALE_MS);
}

/** Exact rolling (from, to] settlements; a positive net means receipts for this direction.
 * The denominator is one leg's equal notional, consistent with the holding estimate.
 * Query coverage plus a preceding real settlement avoids presenting a new listing as a full window.
 */
export function fundingWindowTotal(long: PerpetualFundingLeg | undefined, short: PerpetualFundingLeg | undefined, hours: FundingWindowHours, now: number,
  gapCache?: Map<PerpetualFundingLeg, SettlementGap[]>): FundingWindowTotal {
  const result: FundingWindowTotal = { hours, asOf: null, longPercent: null, shortPercent: null, netPercent: null, longCount: 0, shortCount: 0, status: 'pending', reason: '历史结算采集中' };
  if (!long || !short) return result;
  if (long.listedAt != null) result.longListedAt = long.listedAt;
  if (short.listedAt != null) result.shortListedAt = short.listedAt;
  if (long.status === 'unsupported' || short.status === 'unsupported') return { ...result, status: 'unsupported', reason: long.status === 'unsupported' ? long.error : short.error };
  if (!long.coverage || !short.coverage || long.status === 'pending' || short.status === 'pending') {
    const failed = [long, short].find(leg => leg.status === 'error');
    return failed ? { ...result, status: 'error', reason: failed.error || '历史结算读取失败' } : result;
  }
  const asOf = Math.min(long.coverage.to, short.coverage.to), from = asOf - hours * 3_600_000;
  result.asOf = asOf;
  result.freshUntil = fundingFreshUntil(long, short);
  function measure(leg: PerpetualFundingLeg) {
    let count = 0, sum = 0, preceding = false;
    // Four or more regular settlements form one complete run. Check this in the same
    // pass as carry. Keep the full grid logic for jitter, gaps, changes and Kraken.
    const rows = leg.records;
    const step = rows.length >= 4 ? rows[1]!.time - rows[0]!.time : 0;
    let regular = step > 0 && step <= 86_400_000 && step % 60_000 === 0 && leg.exchange !== 'kraken';
    let previous = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!, time = row.time;
      if (regular && i > 0 && time - previous !== step) regular = false;
      previous = time;
      if (time <= from) preceding = true;
      else if (time > from && time <= asOf) { sum += row.rate; count++; }
    }
    const covered = leg.coverage!.from <= from && leg.coverage!.to >= asOf && preceding && count > 0;
    let gaps = gapCache?.get(leg);
    if (!gaps) {
      gaps = regular ? [] : settlementGaps(rows, leg.schedule, leg.exchange);
      gapCache?.set(leg, gaps);
    }
    const gap = hasSettlementGap(gaps, from, asOf);
    const late = missingKrakenTail(leg, asOf);
    return { gap, late, count, percent: covered && !gap && !late ? sum * 100 : null };
  }
  const left = measure(long), right = long === short ? left : measure(short);
  result.longCount = left.count;
  result.shortCount = right.count;
  result.longPercent = left.percent;
  result.shortPercent = right.percent;
  if (left.gap || right.gap) return { ...result, status: 'partial', reason: SETTLEMENT_GAP_REASON };
  if (left.late || right.late) return { ...result, status: 'partial', reason: KRAKEN_TAIL_REASON };
  if (left.percent === null || right.percent === null) return { ...result, status: long.backfillComplete === false || short.backfillComplete === false ? 'pending' : 'partial', reason: long.backfillComplete === false || short.backfillComplete === false ? '正在回补历史结算' : '历史不足或窗口内无结算记录' };
  result.netPercent = result.shortPercent! - result.longPercent!;
  if (!fundingTotalIsFresh(result, now)) return { ...result, status: 'stale', reason: '历史已过期，保留上次累计' };
  if (long.error || short.error) return { ...result, status: 'error', reason: '更新失败，保留上次累计' };
  return { ...result, status: 'ready', reason: '' };
}
