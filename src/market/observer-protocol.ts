import type { VarListingDetail } from '../var-screener/feed.ts';
import {
  FUNDING_HISTORY_HOURS,
  FUNDING_HISTORY_WINDOWS,
  type FundingHistoryHours,
  type FundingHistoryWindow,
} from '../var-screener/model.ts';

export type ObserverGroup = 'news' | 'varScreener';
export const OBSERVER_PROTOCOL = 1;
export const OBSERVER_TIMEOUT_MS = 2_500;
export const VAR_DIRECTORY_TTL_MS = 10 * 60_000;
export const VAR_DIRECTORY_BATCH = 128;

export interface VarDirectoryBatch {
  type: 'directory';
  fetchedAt: number;
  first: boolean;
  last: boolean;
  /** Only a full replacement carries the ordered native bases. */
  bases?: readonly string[];
  rows: readonly VarListingDetail[];
}

export interface VarViewQuery {
  touch: boolean;
  compact: boolean;
  onlyOpen: boolean;
}

export interface VarFundingStatsQuery {
  window: FundingHistoryWindow;
  venue?: string;
  sufficientOnly?: boolean;
}

export interface VarFundingHistoryQuery {
  symbol: string;
  venue: string;
  hours: FundingHistoryHours;
}

export const FUNDING_HISTORY_VENUES = [
  'binance',
  'bybit',
  'okx',
  'bitget',
  'gate',
  'hyperliquid',
  'lighter',
  'aster',
  'kraken',
  'rh-lighter',
  'entropy',
] as const;
const FUNDING_VENUE_SET = new Set<string>(FUNDING_HISTORY_VENUES);
const FUNDING_WINDOW_SET = new Set<string>(FUNDING_HISTORY_WINDOWS);
const FUNDING_HOURS_SET = new Set<number>(FUNDING_HISTORY_HOURS);

export function validFundingWindow(value: unknown): value is FundingHistoryWindow {
  return typeof value === 'string' && FUNDING_WINDOW_SET.has(value);
}

export function validFundingSymbol(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z0-9][A-Z0-9._-]{0,23}$/.test(value);
}

export function validFundingVenue(value: unknown): value is string {
  return typeof value === 'string' && FUNDING_VENUE_SET.has(value);
}

export function validFundingHours(value: unknown): value is FundingHistoryHours {
  return typeof value === 'number' && FUNDING_HOURS_SET.has(value);
}

export function validWatchSymbols(symbols: unknown): symbols is string[] {
  return Array.isArray(symbols) && symbols.length <= 20
    && symbols.every(item => typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/.test(item)
      && !!item.replace(/-(?:PERP|SWAP)$/i, ''));
}
