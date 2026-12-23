import type { SettledFundingRecord } from './exchange-funding-history.mjs';

const minute = (time: number) => Math.floor(time / 60_000) * 60_000;
const HOUR = 3_600_000;
export const FUNDING_PUBLICATION_GRACE_MS = 60_000;
export type SettlementSchedule = { interval: number; anchor: number };

/** Work from published terms, or a repeated cadence of actual settlements. Raw milliseconds stay in the ledger. */
export function settlementSchedule(records: readonly SettledFundingRecord[], hours?: number | null, next?: number | null): SettlementSchedule | null {
  let interval = typeof hours === 'number' && hours > 0 && hours <= 24 ? Math.round(hours * HOUR) : 0;
  const last = records.length - 1;
  if (!interval && last >= 3) {
    const first = minute(records[last - 3]!.time), second = minute(records[last - 2]!.time);
    const step = second - first;
    if (step >= 60_000 && step <= 24 * HOUR && minute(records[last - 1]!.time) === second + step
      && minute(records[last]!.time) === second + step * 2) interval = step;
  }
  const anchor = typeof next === 'number' && Number.isSafeInteger(next) && next > 0 ? next
    : last >= 0 ? minute(records[last]!.time) : undefined;
  return interval > 0 && anchor !== undefined ? { interval, anchor } : null;
}

export function settlementSlot(at: number, schedule: SettlementSchedule) {
  return schedule.anchor + Math.floor((at - schedule.anchor) / schedule.interval) * schedule.interval;
}

/** Exclude the unobserved pre-listing prefix. After each repair, rotate past it to avoid starving later holes. */
export function fundingGap(records: readonly SettledFundingRecord[], schedule: SettlementSchedule, from: number, last: number, after = 0, verified: readonly { from: number; to: number }[] = []): number | null {
  if (!records.length) return null;
  const seen = new Set(records.map(row => settlementSlot(row.time, schedule)));
  const first = Math.max(settlementSlot(records[0]!.time, schedule), settlementSlot(from - 1, schedule) + schedule.interval);
  let earliest: number | null = null;
  for (let t = first; t <= last; t += schedule.interval) {
    if (seen.has(t) || verified.some(range => range.from <= t && range.to >= t + schedule.interval - 1)) continue;
    if (t > after) return t;
    earliest ??= t;
  }
  return earliest;
}
