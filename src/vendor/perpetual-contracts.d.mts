import type { PerpetualMarket } from './perpetual-stream.mjs';

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export interface PerpetualRequestOptions { fetchImpl?: Fetcher; signal?: AbortSignal; now?: number }
export function normalizeUnderlying(rawBase: string, exchange?: string): { base: string; multiplier: number };
export function discoverLinearContracts(exchangeId: 'gate' | 'bybit', options?: PerpetualRequestOptions): Promise<PerpetualMarket[]>;
export function reduceOnlyMetadata(exchange: string, row: unknown, now?: number): { reduceOnly: boolean; reduceOnlyAt: number | null };
