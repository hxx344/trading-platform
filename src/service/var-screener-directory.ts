import { isObject } from '../contracts.ts';
import { VAR_DIRECTORY_BATCH, VAR_DIRECTORY_TTL_MS } from '../market/observer-protocol.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import { RAW_TICKER } from '../vendor/variational-stats.ts';

interface Directory {
  fetchedAt: number;
  bases: readonly string[];
  rows: Map<string, VarListingDetail>;
}
interface DirectoryUpdate {
  fetchedAt: number;
  bases?: readonly string[];
  rows: Map<string, VarListingDetail>;
}
const MAX_SYMBOLS = 5_000;
const MAX_FUTURE_MS = 5_000;

function invalid(): never { throw new Error('Var 目录帧无效'); }
const oneOf = (value: unknown, values: readonly string[]): boolean => typeof value === 'string' && values.includes(value);

function validDetail(value: unknown, fetchedAt: number): value is VarListingDetail {
  if (!isObject(value) || value.fetchedAt !== fetchedAt || !isObject(value.listing) || !isObject(value.livePrice)) return false;
  const { listing, livePrice } = value;
  return typeof listing.symbol === 'string' && RAW_TICKER.test(listing.symbol)
    && typeof listing.markPrice === 'number' && Number.isFinite(listing.markPrice) && listing.markPrice > 0
    && oneOf(listing.contractType, ['perpetual', 'swap', 'other'])
    && oneOf(listing.category, ['crypto', 'equity', 'etf', 'commodity', 'index', 'other'])
    && oneOf(value.marketStatus, ['open', 'closed', 'unknown'])
    && oneOf(livePrice.state, ['idle', 'pending', 'live', 'unsupported'])
    && (livePrice.markPrice === null || typeof livePrice.markPrice === 'number' && Number.isFinite(livePrice.markPrice) && livePrice.markPrice > 0)
    && (value.confirmedRwaKind === null || value.confirmedRwaKind === 'equity' || value.confirmedRwaKind === 'etf');
}

/** Publishes only complete baselines, followed by same-snapshot activity updates. */
export function createVarScreenerDirectory(now: () => number) {
  let current: Directory | undefined, pending: DirectoryUpdate | undefined;
  function fresh(): Directory | undefined {
    if (!current) return undefined;
    const age = now() - current.fetchedAt;
    return age >= -MAX_FUTURE_MS && age <= VAR_DIRECTORY_TTL_MS ? current : undefined;
  }
  return {
    apply({ type, fetchedAt, first, last, bases, rows }: Record<string, unknown>) {
      if (type !== 'directory' || typeof fetchedAt !== 'number' || !Number.isSafeInteger(fetchedAt) || fetchedAt <= 0
        || typeof first !== 'boolean' || typeof last !== 'boolean' || !Array.isArray(rows) || rows.length > VAR_DIRECTORY_BATCH) invalid();
      if (first) {
        if (pending) invalid();
        if (bases !== undefined && (!Array.isArray(bases) || bases.length > MAX_SYMBOLS + 32
          || !bases.every(base => typeof base === 'string' && RAW_TICKER.test(base)))) invalid();
        if (bases === undefined && current?.fetchedAt !== fetchedAt) invalid();
        pending = { fetchedAt, bases: bases as string[] | undefined, rows: new Map() };
      } else if (bases !== undefined) invalid();
      if (!pending || pending.fetchedAt !== fetchedAt) invalid();
      for (const row of rows) {
        if (!validDetail(row, fetchedAt) || pending.rows.size >= MAX_SYMBOLS || pending.rows.has(row.listing.symbol)
          || (!pending.bases && !current?.rows.has(row.listing.symbol))) invalid();
        pending.rows.set(row.listing.symbol, row);
      }
      if (last) {
        if (pending.bases) current = { fetchedAt, bases: pending.bases, rows: pending.rows };
        else for (const [symbol, row] of pending.rows) current!.rows.set(symbol, row);
        pending = undefined;
      }
    },
    clear() { current = pending = undefined; },
    listingDetail: (base: string) => fresh()?.rows.get(base.trim().toUpperCase()) ?? null,
    nativeBases: () => fresh()?.bases ?? null,
    allDetails: (): { fetchedAt: number; rows: readonly VarListingDetail[] } | null => {
      const cur = fresh();
      return cur ? { fetchedAt: cur.fetchedAt, rows: [...cur.rows.values()] } : null;
    },
  };
}
