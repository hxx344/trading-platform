import { settlementSchedule, settlementSlot } from '../vendor/funding-schedule.ts';
import { DAY, HOUR, type FundingRecord } from './stats.ts';
import type { FundingGap } from './store.ts';

function historicalSchedule(records: readonly FundingRecord[], from: number, to: number) {
  const before = records.filter(row => row.time < from).slice(-4);
  const after = records.filter(row => row.time > to).slice(0, 4);
  return (before.length && from - before.at(-1)!.time <= DAY ? settlementSchedule(before) : null)
    ?? (after.length && after[0]!.time - to <= DAY ? settlementSchedule(after) : null)
    ?? settlementSchedule(records.filter(row => row.time >= from && row.time <= to));
}

/** 按 UTC 日记录缺口。重叠刷新和迟到的结算共用当日的一项回补。 */
export function missingFunding(range: FundingGap, rows: readonly FundingRecord[], stored: readonly FundingRecord[], recent: readonly FundingRecord[],
  terms: { fundingIntervalHours: number | null; nextFundingAt?: number | null; listedAt?: number | null }, now: number, neighbors?: readonly FundingRecord[]): FundingGap[] {
  const current = settlementSchedule(recent, terms.fundingIntervalHours, terms.nextFundingAt);
  const records = [...new Map([...(neighbors ?? []), ...stored, ...rows].map(row => [row.time, row])).values()].sort((a, b) => a.time - b.time);
  const gaps: FundingGap[] = [];
  const listed = terms.listedAt ?? 0;
  for (let from = Math.max(range.from, Number.isSafeInteger(listed) && listed <= now ? listed : 0); from <= range.to;) {
    const to = Math.min(range.to, (Math.floor(from / DAY) + 1) * DAY - 1);
    const hasRecord = rows.some(row => row.time >= from && row.time <= to);
    // 不能用今天的周期证明旧日期没有结算。旧空段依靠邻近历史记录核对，远处的锚点无效。
    const oldGap = neighbors !== undefined || !hasRecord;
    const cadence = to >= now - DAY ? current : oldGap && historicalSchedule(records, from, to);
    const schedule = cadence && cadence.interval >= 60_000 ? cadence : null;
    if (!schedule) {
      if (!hasRecord || neighbors) gaps.push({ from, to });
    } else {
      // 最近的增量即使带回重叠区旧记录也要核对到期时点。已登记的缺口要核完整段才能消除。
      const seen = new Set(records.map(row => settlementSlot(row.time, schedule)));
      const oldest = neighbors || !hasRecord ? from : Math.max(from, now - Math.max(2 * HOUR, schedule.interval));
      const first = settlementSlot(oldest - 1, schedule) + schedule.interval;
      for (let slot = first; slot <= to; slot += schedule.interval) {
        if (!seen.has(slot)) gaps.push({ from: slot, to: Math.min(to, slot + schedule.interval - 1) });
      }
    }
    from = to + 1;
  }
  return gaps;
}
