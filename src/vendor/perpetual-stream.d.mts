// Types for perpetual-stream.mjs, from the workbench's lib/perpetual-types.ts (c84ba27) and the functions' signatures.
export type PerpetualExchangeKind = 'cex' | 'dex';
export type PerpetualExchangeStatus = 'connecting' | 'live' | 'stale' | 'error' | 'disabled';
export type PerpetualStatus = 'live' | 'partial' | 'snapshot' | 'connecting' | 'unavailable';

export interface PerpetualExchange {
  id: string; name: string; kind: PerpetualExchangeKind; status: PerpetualExchangeStatus; marketCount: number; quoteCount: number;
  lastMessageAt: number | null; error: string | null; freshBookCount?: number; staleBookCount?: number; missingBookCount?: number;
}

/** One contract's public quote; prices per base asset (the contract multiplier taken out), rates decimal per interval, times epoch ms. */
export interface PerpetualQuote {
  exchange: string; symbol: string; base: string; quoteCurrency: string; multiplier?: number;
  bid: number | null; ask: number | null; bidSize?: number | null; askSize?: number | null; mark: number | null; last: number | null; equityIndex?: number | null; equityIndexAt?: number;
  fundingRate: number | null; fundingIntervalHours: number | null; nextFundingAt: number | null;
  sourceTime: number | null; receivedAt: number; transport: 'ws' | 'rest';
  bidAt?: number; askAt?: number; bidAskAt?: number; markAt?: number; lastAt?: number; fundingAt?: number;
  equityEvidence?: import('./perpetual-types.ts').EquityEvidence;
  fundingIntervalHoursUpdatedAt?: number; nextFundingAtUpdatedAt?: number;
  /** Uncapped rate time for settlement only, when a venue is slightly ahead of receipt. */
  fundingVenueAt?: number;
  displayBase?: string; contractUnit?: string; collateralCurrency?: string; marketId?: number;
  rawBase?: string; settlementCurrency?: string; counterCurrency?: string; contractKind?: 'linear' | 'quanto';
  historyIdentity?: string | null;
  metricsIdentity?: string | null; comparable?: boolean; assetClass?: string | null; identitySource?: string | null; identityVerified?: boolean | null;
  listedAt?: number | null;
  delisting?: boolean; delistingAt?: number | null; reduceOnly?: boolean; reduceOnlyAt?: number | null; takerFeeRate?: number | null; takerFeeAt?: number | null; takerFeeSource?: string | null;
}

export interface PerpetualSnapshot {
  schemaVersion: 1; monitorId: 'perpetual'; streamId: string; sequence: number; status: PerpetualStatus; generatedAt: number; staleAfterMs: number;
  exchanges: PerpetualExchange[]; quotes: PerpetualQuote[]; storageError?: string | null;
}
export type PerpetualQuoteChanges = { [K in keyof PerpetualQuote]?: PerpetualQuote[K] | null };
export interface PerpetualPatch extends Omit<PerpetualSnapshot, 'quotes'> {
  type: 'patch'; baseSequence?: number; patches: [string, PerpetualQuoteChanges][]; removed: string[];
}
export interface PerpetualDelta extends Omit<PerpetualSnapshot, 'quotes'> { type: 'delta'; updates: PerpetualQuote[]; removed: string[] }

/** A parser's partial update: the fields it carries replace older ones (by their own times). */
export type PerpetualUpdate = Partial<PerpetualQuote> & {
  exchange: string; symbol: string; base: string; quoteCurrency: string;
  equitySourceUs?: [number, number] | null;
};
/** A contract from a venue's directory (discoverMarkets). */
export interface PerpetualMarket {
  id: string; exchange: string; symbol: string; base: string; quoteCurrency: string; multiplier?: number; contractUnit?: string;
  /** A complete Bybit discovery reports null when the directory supplies no period. */
  fundingIntervalHours?: number | null;
  /** Epoch milliseconds when confirmed. Missing and null both mean unconfirmed. */
  listedAt?: number | null;
  comparable?: boolean; delisting?: boolean; delistingAt?: number | null; reduceOnly?: boolean; reduceOnlyAt?: number | null; contractSize?: number | null; [key: string]: unknown;
}

export const MAX_FUTURE_MS: number;
export const CONTRACT_METADATA_FIELDS: readonly ['rawBase', 'settlementCurrency', 'counterCurrency', 'contractKind'];
export const PERPETUAL_STALE_MS: number;
export function equitySourceWindow(value: unknown, unit?: 'ms' | 'us' | 's'): [number, number] | null;
export function perpetualPriceIdentity(market: PerpetualMarket): string;
export function createPerpetualPatch(snapshot: PerpetualSnapshot, previous: Map<string, PerpetualQuote>, freshnessMs?: number): PerpetualPatch;
export function createPerpetualChangedPatch(metadata: Omit<PerpetualSnapshot, 'quotes'> | PerpetualSnapshot, quotes: Map<string, PerpetualQuote>, previous: Map<string, PerpetualQuote>, keys: Iterable<string>, freshnessMs?: number): PerpetualPatch;
export function createPerpetualDelta(snapshot: PerpetualSnapshot, previous: Map<string, PerpetualQuote>, freshnessMs?: number): PerpetualDelta;
export interface IpcPerpetualQuoteDiff {
  set: Partial<PerpetualQuote> | null;
  unset: string[] | null;
  hasChanges: boolean;
}
export type IpcPerpetualQuotePatchTuple = [key: string, set: Partial<PerpetualQuote> | null, unset: string[] | null, bookTime: [number, number] | null, fundingTime?: number | null];
export function diffIpcPerpetualQuote(prev: PerpetualQuote | undefined, next: PerpetualQuote): IpcPerpetualQuoteDiff;
export function applyIpcPerpetualQuote(prev: PerpetualQuote | undefined, set: Partial<PerpetualQuote> | null, unset: readonly string[] | null): PerpetualQuote;
export function mergePerpetualQuote(previous: PerpetualQuote | undefined, update: PerpetualUpdate, now?: number, catalogHours?: number | null): PerpetualQuote | undefined;
export function fundingRateSourceAt(quote: PerpetualQuote | undefined): number | null;
export function carryBybitFunding(published: PerpetualQuote | undefined, pending: PerpetualQuote): PerpetualQuote | undefined;
export function withMarketMetadata(quote: PerpetualQuote, market: PerpetualMarket | undefined, observedAt?: number): PerpetualQuote;
