import type { FundingHistoryRange, SettledFundingRecord } from './exchange-funding-history.mjs';
import { settlementSchedule } from './funding-schedule.ts';

export const MAX_FUNDING_PAGES = 32;
/** Same lower bound as confirmedListing, including the first pre-2020 perpetuals. */
export const FUNDING_HISTORY_START = Date.UTC(2000, 0, 1);
export const BITGET_WINDOW_MS = 32 * 86_400_000;

const DAY = 86_400_000;
export const FUNDING_TICK_MS = 200;

/** Throttle idle scans by timer ticks, independently of exchange timestamps.
 * Wake for the next host slot, or within one second even if the clock stalls. */
export function fundingIdleTicks(now: number, deadlines: Iterable<number>) {
  let wait = 1000;
  for (const at of deadlines) if (at > now) wait = Math.min(wait, at - now);
  return Math.ceil(wait / FUNDING_TICK_MS) - 1;
}

/** Only readers supporting the larger, paginated public history windows opt in.
 * Keep hourly Lighter (including its extra anchor) and HL below their page caps. */
export function fundingBackfillWindow(exchange: string, wide = false) {
  if (exchange === 'kraken' || exchange === 'bitget') return 32 * DAY;
  if (wide) switch (exchange) {
    case 'binance': case 'bybit': case 'okx': case 'aster': case 'gate': return 32 * DAY;
    case 'lighter': case 'rh-lighter': case 'hyperliquid': case 'entropy': return 16 * DAY;
  }
  return 4 * DAY;
}

/** Only cover a leading partial interval if the first four actual settlements
 * agree on the cadence and the preceding settlement falls outside the request.
 * Today's terms can differ from that cadence after an interval change. */
export function checkedBackfillRange(range: FundingHistoryRange, rows: readonly SettledFundingRecord[]) {
  const first = rows[0]?.time;
  if (range.to - range.from <= 4 * DAY || first === range.from) return range;
  const cadence = settlementSchedule(rows.slice(0, 4));
  if (first !== undefined && cadence && first - cadence.interval < range.from) return range;
  return { from: first ?? range.to - 4 * DAY, to: range.to };
}
export interface BitgetCursor { page: number; before: number }
/** One numbered page. Coverage assumes all preceding pages were accepted in order.
 * An empty result provides no coverage, and a short last page only proves its own records. */
export interface BitgetFundingPage { records: SettledFundingRecord[]; next: BitgetCursor | null; coverage: FundingHistoryRange | null }
export type FundingProgress = (progress: { coverage: FundingHistoryRange; records: SettledFundingRecord[] }) => void;

/** The cache owner accepts confirmed contiguous history before asking the collector for another numbered page. */
export async function collectBitgetPages(range: FundingHistoryRange, read: (cursor: BitgetCursor | null) => Promise<BitgetFundingPage>, onProgress?: FundingProgress): Promise<SettledFundingRecord[]> {
  const records = new Map<number, number>();
  const within = ({ from, to }: FundingHistoryRange) => [...records].filter(([time]) => time >= from && time <= to).sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));
  let cursor: BitgetCursor | null = null;
  do {
    const page: BitgetFundingPage = await read(cursor);
    if (cursor && !page.records.length) throw new Error('CEX funding history empty continuation page');
    if (page.next && (page.next.page !== (cursor?.page ?? 1) + 1 || (cursor && page.next.before >= cursor.before))) throw new Error('CEX funding history pagination did not advance');
    for (const { time, rate } of page.records) {
      if (records.has(time) && records.get(time) !== rate) throw new Error('Conflicting CEX funding settlements');
      records.set(time, rate);
    }
    if (page.coverage && onProgress) onProgress({ coverage: page.coverage, records: within(page.coverage) });
    if (page.next && page.next.page > MAX_FUNDING_PAGES) throw new Error('CEX funding history pagination exceeded page limit');
    cursor = page.next;
  } while (cursor);
  return within(range);
}
