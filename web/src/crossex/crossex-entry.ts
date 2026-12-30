import { parseSymbolInfo, VENUE_NAME, type ParsedSymbol } from '../../../src/crossex/pair.ts';
import type { CatalogResponse, PairConfig } from '../../../src/crossex/types.ts';
import { pepeUnits } from '../../../src/crossex/pepe.ts';
import { entryIdentity } from '../../../src/crossex/entry-identity.ts';

export const CATALOG_ENTRY_RETRY_DELAYS_MS = [1500, 3000, 6000] as const;

export function catalogEntryPath([long, short]: readonly [ParsedSymbol, ParsedSymbol]): string {
  return '/api/crossex/catalog?symbols=' + encodeURIComponent(long.symbol + ',' + short.symbol);
}

export function isRetryableCatalogError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; name?: unknown };
  if (typeof candidate.status === 'number') {
    return candidate.status === 408 || candidate.status === 429 || candidate.status >= 500;
  }
  if (candidate.name === 'AbortError') return false;
  return error instanceof Error || candidate.name === 'TimeoutError';
}

// URL 只是合约选择。只从在售目录恢复同标的两腿，方向和数量比例固定。
export function entrySymbols(contracts: string): [ParsedSymbol, ParsedSymbol] | null {
  const [a, b, extra] = contracts.split('/');
  const long = parseSymbolInfo(a), short = parseSymbolInfo(b);
  if (extra !== undefined || !long || !short || long.venue === short.venue) return null;
  if (pepeUnits(long.symbol, short.symbol)) return [long, short];
  if (long.base !== short.base) return null;
  const aId = entryIdentity(long.venue, long.base, long.quote);
  const bId = entryIdentity(short.venue, short.base, short.quote);
  return aId && bId && aId.equity === bId.equity ? [long, short] : null;
}

export function resolveEntry([long, short]: [ParsedSymbol, ParsedSymbol], catalog: CatalogResponse): PairConfig {
  const sizes = pepeUnits(long.symbol, short.symbol);
  if (catalog.stale !== false || catalog.error || !Array.isArray(catalog.items)) throw new Error('合约目录不可用或已过期');
  for (const leg of [long, short]) {
    const matches = catalog.items.filter(item => item.symbol === leg.symbol);
    const item = matches[0];
    const name = VENUE_NAME[leg.venue] + ' ' + leg.base + '/' + leg.quote;
    if (!item) throw new Error('CrossEx 在售目录未收录 ' + name);
    if (matches.length !== 1) throw new Error('CrossEx 在售目录中存在多条 ' + name + ' 记录');
    if (item.venue !== leg.venue || item.base !== leg.base || item.quote !== leg.quote
      || (leg.venue === 'HYPERLIQUID' && item.tag !== '')) {
      throw new Error('CrossEx 在售目录中 ' + name + ' 的合约身份不符');
    }
    if (sizes && item.supportCross !== true) throw new Error('CrossEx 未确认 ' + name + ' 支持全仓');
  }
  return {
    id: 'spread', ratioMode: 'qty', ratio: sizes?.ratio ?? '1',
    legA: { venue: long.venue, symbol: long.symbol, side: 'LONG' },
    legB: { venue: short.venue, symbol: short.symbol, side: 'SHORT' },
  };
}
