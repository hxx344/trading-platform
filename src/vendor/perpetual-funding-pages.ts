import type { FundingHistoryRange, SettledFundingRecord } from './exchange-funding-history.mjs';

export const MAX_FUNDING_PAGES = 32;
/** Same lower bound as confirmedListing, including the first pre-2020 perpetuals. */
export const FUNDING_HISTORY_START = Date.UTC(2000, 0, 1);
export const BITGET_WINDOW_MS = 32 * 86_400_000;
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
