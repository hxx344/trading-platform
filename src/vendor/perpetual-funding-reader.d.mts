// Types for perpetual-funding-reader.mjs (the workbench's funding reader, c84ba27): only what the history service calls.
import type { FundingHistoryRange, SettledFundingRecord } from './exchange-funding-history.mjs';
import type { BitgetCursor, BitgetFundingPage } from './perpetual-funding-pages.ts';
import type { PerpetualMarket } from './perpetual-stream.mjs';

export interface PerpetualFundingReaderOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  clock?: () => number; requestSpacingMs?: number; wideHistory?: boolean;
}
export interface PerpetualFundingReader {
  wideHistory?: boolean;
  (market: PerpetualMarket, range: FundingHistoryRange, options?: {
    signal?: AbortSignal; onProgress?: (progress: { coverage: FundingHistoryRange; records: SettledFundingRecord[] }) => void;
  }): Promise<SettledFundingRecord[]>;
  bitgetPage?(market: PerpetualMarket, range: FundingHistoryRange, cursor: BitgetCursor | null, options?: { signal?: AbortSignal }): Promise<BitgetFundingPage>;
}
export declare function fundingHistorySupported(market: PerpetualMarket): boolean;
export declare function createPerpetualFundingReader(options?: PerpetualFundingReaderOptions): PerpetualFundingReader & Required<Pick<PerpetualFundingReader, 'bitgetPage'>>;
