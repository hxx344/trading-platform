import { settlementSchedule, settlementSlot, type SettlementSchedule } from '../vendor/funding-schedule.ts';
import { DAY, type FundingRecord } from './stats.ts';
import type { FundingGap } from './store.ts';
import { listingChanged } from '../vendor/perpetual-price-history.ts';

export interface ContractIdentity { identity: string; listedAt: number | null }

export function matchesContract(stored: ContractIdentity | undefined, identity: string, listedAt?: number | null): boolean {
  return stored?.identity === identity && !listingChanged(stored.listedAt, listedAt);
}

// 连续四笔才确认历史周期。按时间合并相同的连续段，让昨天的小时结算和今天的日结算各用自己的锚点。
function cadenceRuns(records: readonly FundingRecord[]) {
  const runs: { from: number; to: number; schedule: SettlementSchedule }[] = [];
  for (let i = 3; i < records.length; i++) {
    const schedule = settlementSchedule(records.slice(i - 3, i + 1));
    if (!schedule) continue;
    const from = records[i - 3]!.time, to = records[i]!.time, last = runs.at(-1);
    if (last && from <= last.to && last.schedule.interval === schedule.interval) last.to = to;
    else runs.push({ from, to, schedule });
  }
  return runs;
}

/** 核对两条实收记录之间的空段。下一条记录可比整点晚几毫秒，账本仍保留其原时间。 */
function gapOnSchedule(from: number, to: number, following: FundingRecord | undefined, schedule: SettlementSchedule): FundingGap | null {
  if (schedule.interval < 60_000) return { from, to };
  const first = settlementSlot(from - 1, schedule) + schedule.interval;
  let last = settlementSlot(to, schedule);
  if (following && settlementSlot(following.time, schedule) === last) last -= schedule.interval;
  return last >= first ? { from: first, to: last } : null;
}

/** 按 UTC 日记录缺口。每个已证实周期和每条实收记录只向前扫描。 */
export function missingFunding(range: FundingGap, rows: readonly FundingRecord[], stored: readonly FundingRecord[], recent: readonly FundingRecord[],
  terms: { fundingIntervalHours: number | null; nextFundingAt?: number | null; listedAt?: number | null }, now: number, neighbors: readonly FundingRecord[] = []): FundingGap[] {
  const current = settlementSchedule(recent, terms.fundingIntervalHours, terms.nextFundingAt);
  const records = [...new Map([...neighbors, ...stored, ...rows].map(row => [row.time, row])).values()].sort((a, b) => a.time - b.time);
  const runs = cadenceRuns(records), gaps: FundingGap[] = [];
  const listed = terms.listedAt ?? 0;
  let from = Math.max(range.from, Number.isSafeInteger(listed) && listed <= now ? listed : 0), record = 0, run = 0;
  while (from <= range.to) {
    while (record < records.length && records[record]!.time < from) record++;
    const following = records[record];
    if (following?.time === from) { from++; continue; }
    const to = Math.min(range.to, (Math.floor(from / DAY) + 1) * DAY - 1, following ? following.time - 1 : Infinity);
    while (run < runs.length && runs[run]!.to < from) run++;
    const adjacent = runs.slice(Math.max(0, run - 1), run + 1).map(r => ({
      schedule: r.schedule, distance: Math.max(0, from - r.to, r.from - to),
    }));
    const distance = Math.min(...adjacent.map(r => r.distance));
    let missing: FundingGap | null = null;
    if (current && to >= now - DAY && (from >= (runs.at(-1)?.to ?? 0) || distance > DAY)) {
      missing = gapOnSchedule(from, to, following, current);
    } else if (distance > DAY) {
      missing = { from, to }; // 没有邻近的历史周期能证明空段内没有结算。
    } else {
      // 两个周期交界的间隔可能属于任一侧。只有某侧完整解释这段时才能放行。
      for (const candidate of adjacent.filter(r => r.distance <= Math.min(DAY, distance + 60_000))) {
        const gap = gapOnSchedule(from, to, following, candidate.schedule);
        if (!gap) { missing = null; break; }
        missing = missing ? { from: Math.min(missing.from, gap.from), to: Math.max(missing.to, gap.to) } : gap;
      }
    }
    if (missing) gaps.push(missing);
    from = to + 1;
  }
  return gaps;
}
