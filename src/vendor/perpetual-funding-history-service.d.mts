// Types for perpetual-funding-history-service.mjs (the workbench's perpetual-funding-history.mjs, c84ba27).
import type { PerpetualFundingHistoryReport, PerpetualFundingLeg } from './perpetual-funding-history.ts';
import type { PerpetualFundingReader } from './perpetual-funding-reader.mjs';
import type { PerpetualContractCacheEntry } from './perpetual-market-metrics-service.mjs';
import type { PerpetualMarket, PerpetualQuote } from './perpetual-stream.mjs';

/** Both optional, as the service calls them (`store?.loadFundingHistory?.(...)`). */
export interface PerpetualFundingHistoryStore {
  loadFundingHistory?(key?: string, limit?: number): PerpetualContractCacheEntry[];
  saveFundingHistory?(entry: PerpetualContractCacheEntry): void;
}
export interface PerpetualFundingHistoryServiceOptions {
  /** Live read-only index, used synchronously. The caller owns resets and removals. */
  quoteIndex?: ReadonlyMap<string, PerpetualQuote>;
  getSnapshot: () => { quotes: PerpetualQuote[] };
  getMarket?: (exchange: string, symbol: string) => PerpetualMarket | undefined | null;
  getQuote?: (exchange: string, symbol: string) => PerpetualQuote | undefined;
  catalogReady?: () => boolean;
  store?: PerpetualFundingHistoryStore | null;
  clock?: () => number;
  reader?: PerpetualFundingReader;
  cacheLimit?: number; maxConcurrent?: number; hostSpacingMs?: number;
}
/** Internal read-only view. Records are shared with the hot cache. */
export interface PerpetualFundingProgress {
  legs: ReadonlyMap<string, PerpetualFundingLeg>;
  /** 全目录任务，独立于页面缓存。只在服务进程内读取。 */
  archive?: ReadonlyMap<string, FundingArchiveProgress>;
  diagnostics?: boolean;
  catalogs?: ReadonlyMap<string, boolean>;
  storageError?: string;
  /** Speed is newly queried historical milliseconds per elapsed millisecond. */
  venues: ReadonlyMap<string, { speed: number | null; deepSpeed?: number | null; cooldownUntil: number; stalled: boolean }>;
}
export interface FundingArchiveProgress {
  exchange: string;
  failed?: boolean;
  recentBlocked?: boolean;
  archiveBlocked?: boolean;
  short?: import('../funding-arb/types.ts').ShortReason;
  recheck?: boolean;
  state: 'pending' | 'active' | 'waiting' | 'error' | 'unsupported' | 'unavailable' | 'idle';
  remaining: number;
  deepRemaining: number | null;
  covered30d: boolean;
  boundary: 'listing' | 'limit' | null;
  gap: boolean;
  records: number;
}
export declare function validateFundingPairs(input: unknown, quotes: Map<string, PerpetualQuote>,
  getMarket: (exchange: string, symbol: string) => PerpetualMarket | undefined | null): Map<string, PerpetualMarket>;
export interface PerpetualFundingHistoryService {
  start(): void;
  stop(): Promise<void>;
  collect(): Promise<void>;
  /** Throws an Error with `status: 400` for an invalid batch. */
  read(input: unknown, options?: { clone?: boolean }): PerpetualFundingHistoryReport;
  progress(): PerpetualFundingProgress | null;
  metrics(): { cached: number; inFlight: number; backfilling: number; storageError: string };
}
export declare function createPerpetualFundingHistoryService(options: PerpetualFundingHistoryServiceOptions): PerpetualFundingHistoryService;
