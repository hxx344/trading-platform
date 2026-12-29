import { parseSymbolInfo, type ParsedSymbol } from '../../../src/crossex/pair.ts';
import type { CatalogResponse, PairConfig } from '../../../src/crossex/types.ts';
import { pepeUnits } from '../../../src/crossex/pepe.ts';
import { entryIdentity } from '../../../src/crossex/entry-identity.ts';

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
    if (matches.length !== 1 || !item || (sizes && item.supportCross !== true) || item.venue !== leg.venue || item.base !== leg.base || item.quote !== leg.quote
      || (leg.venue === 'HYPERLIQUID' && item.tag !== '')) {
      throw new Error('无法在 CrossEx 在售目录中唯一确认 ' + leg.symbol);
    }
  }
  return {
    id: 'spread', ratioMode: 'qty', ratio: sizes?.ratio ?? '1',
    legA: { venue: long.venue, symbol: long.symbol, side: 'LONG' },
    legB: { venue: short.venue, symbol: short.symbol, side: 'SHORT' },
  };
}
