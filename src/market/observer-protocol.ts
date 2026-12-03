import type { VarListingDetail } from '../var-screener/feed.ts';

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

export function validWatchSymbols(symbols: unknown): symbols is string[] {
  return Array.isArray(symbols) && symbols.length <= 20
    && symbols.every(item => typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/.test(item)
      && !!item.replace(/-(?:PERP|SWAP)$/i, ''));
}
