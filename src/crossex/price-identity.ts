import { isKnownEquityTicker } from '../live/native-symbols.ts';
import { entryIdentity } from './entry-identity.ts';
import { parsePairConfig, parseSymbolInfo, VENUE_NAME, type ParsedSymbol } from './pair.ts';
import { pepeHedge } from './pepe.ts';
import type { PairConfig } from './types.ts';

// 对齐 entryIdentity 的主盘映射。Hyperliquid 合约尾缀是结算币，不能用来判断价格单位。
export function quoteOf({ venue, base, quote }: ParsedSymbol) {
  return venue === 'HYPERLIQUID' && !['HYPE', 'PURR'].includes(base) ? 'USDT' : quote;
}

// 仅用于历史图。fxSide 指定需要同一根现货收盘价才能折为 USDT 的那一腿。
export function historyIdentity(input: PairConfig) {
  let pair: PairConfig;
  try { pair = parsePairConfig(input); } catch { return null; }
  if (pair.legA.side === pair.legB.side || pair.ratioMode !== 'qty' || input.navQtyRatio != null || input.indexQtyRatio != null) return null;
  const a = parseSymbolInfo(pair.legA.symbol)!, b = parseSymbolInfo(pair.legB.symbol)!;
  const reverse = pair.legA.side === 'SHORT';
  const long = reverse ? b : a, short = reverse ? a : b;
  const longUnit = quoteOf(long), shortUnit = quoteOf(short);
  let fxSide: 'long' | 'short' | null = null;
  if (longUnit !== shortUnit) {
    if (longUnit === 'USDC' && shortUnit === 'USDT') fxSide = 'long';
    else if (longUnit === 'USDT' && shortUnit === 'USDC') fxSide = 'short';
    else return null;
  }
  const sizes = pepeHedge(pair);
  if (!sizes) {
    if (pair.ratio !== '1' || a.base !== b.base) return null;
    const left = entryIdentity(a.venue, a.base, a.quote), right = entryIdentity(b.venue, b.base, b.quote);
    if (!left || !right || left.equity !== right.equity) return null;
    // 已知股票代码在两份原生目录中均未核实时，不能据此认定是同一种代币。
    if (fxSide && !left.equity && isKnownEquityTicker(a.base)) return null;
  }
  return {
    a, b, unit: fxSide ? 'USDT' : longUnit, fxSide, reverse, sizes, base: sizes ? 'PEPE' : a.base,
    long: VENUE_NAME[long.venue], short: VENUE_NAME[short.venue],
  };
}
