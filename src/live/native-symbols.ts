import { BINANCE_PEPE } from './pepe-units.ts';
import { verifiedEquityTicker, verifiedEquityUnderlying } from '../vendor/perpetual-equities.mjs';
import {
  EXCLUDED_NATIVE_BASES, isDynamicNativeSymbol, isNativeBase, isNativeSymbol,
  NATIVE_BASE_PATTERN, NATIVE_BASES, NATIVE_SYMBOLS, nativeBaseOf, normalizeNativeSymbol,
} from './native-symbol-rules.ts';

export {
  EXCLUDED_NATIVE_BASES, isDynamicNativeSymbol, isNativeBase, isNativeSymbol,
  NATIVE_BASE_PATTERN, NATIVE_BASES, NATIVE_SYMBOLS, nativeBaseOf, normalizeNativeSymbol,
};
export function nativeVenueSymbol(venue: string, baseOrSymbol: string): string {
  const base = baseOrSymbol.endsWith('USDT') && baseOrSymbol.length > 4 ? baseOrSymbol.slice(0, -4) : baseOrSymbol;
  if (venue === 'binance' && base === 'PEPE') return BINANCE_PEPE;
  if (venue === 'variational' || venue === 'lighter' || venue === 'rh-lighter') return base;
  // Hyperliquid：主盘合约名就是标的；已核对的 HIP-3 股票 / ETF 合约在 io 盘，名为 io:<标的>。
  if (venue === 'hyperliquid') return verifiedEquityTicker('entropy', `io:${base}`) === base ? `io:${base}` : base;
  // Hyperliquid XYZ：trade.xyz HIP-3 盘，合约名固定为 xyz:<标的>。
  if (venue === 'hl-xyz') return `xyz:${base}`;
  // Gate：USDT 线性永续合约名固定为 <标的>_USDT。
  if (venue === 'gate') return `${base}_USDT`;
  // Bitget：已核对的股票 / ETF 合约名是 <代码>STOCKUSDT；加密合约与其余情况是 <标的>USDT。
  if (venue === 'bitget') return verifiedEquityTicker('bitget', `${base}STOCKUSDT`) === base ? `${base}STOCKUSDT` : base + 'USDT';
  return venue === 'okx' ? base + '-USDT-SWAP' : base + 'USDT';
}
/** Venue identifiers used to resolve verified equity/ETF perpetual tickers across venues. */
const EQUITY_CATALOG_VENUES = ['binance', 'bybit', 'okx', 'bitget', 'gate', 'aster', 'lighter', 'rh-lighter', 'entropy', 'hl-xyz'] as const;
/** Dedicated oil/gold-oil contracts excluded from native cross-exchange portfolio display. */
export const DEDICATED_COMMODITY_BASES = new Set(['CL', 'BZ', 'XAU']);
export function isDedicatedCommodityBase(base: string): boolean {
  return DEDICATED_COMMODITY_BASES.has(base.trim().toUpperCase());
}
/** Resolves the verified shared equity/ETF ticker for one venue contract symbol, or null when unverified. */
export function verifiedEquityBase(venue: string, venueSymbol: string): string | null {
  return verifiedEquityTicker(venue, venueSymbol);
}
/** Resolves the venue's official equity underlying ticker for one verified contract symbol, or null when unverified. */
export function verifiedEquityUnderlyingOf(venue: string, venueSymbol: string): string | null {
  return verifiedEquityUnderlying(venue, venueSymbol);
}
/** Resolves the shared equity/ETF ticker (e.g. BRKB -> BRK.B) if `base` matches any verified listing across venues. */
export function knownEquityTickerOf(base: string): string | null {
  const clean = base.trim().toUpperCase();
  if (!clean) return null;
  const compact = clean.replace(/\./g, '');
  const candidates: [string, string][] = [
    ['lighter', clean],
    ['rh-lighter', clean],
    ['entropy', `io:${clean}`],
    ['hl-xyz', `xyz:${clean}`],
    ['binance', `${clean}USDT`],
    ...(compact !== clean ? [['binance', `${compact}USDT`] as [string, string]] : []),
    ['bybit', `${clean}USDT`],
    ['bybit', `${compact}STOCKUSDT`],
    ...(compact !== clean ? [['bybit', `${compact}USDT`] as [string, string]] : []),
    ['okx', `${clean}-USDT-SWAP`],
    ...(compact !== clean ? [['okx', `${compact}-USDT-SWAP`] as [string, string]] : []),
    ['bitget', `${clean}USDT`],
    ['bitget', `${compact}STOCKUSDT`],
    ['gate', `${clean}_USDT`],
    ['aster', `${clean}USDT`],
  ];
  for (const [venue, symbol] of candidates) {
    const ticker = verifiedEquityTicker(venue, symbol);
    if (ticker) return ticker;
  }
  for (const venue of EQUITY_CATALOG_VENUES) {
    const ticker = verifiedEquityTicker(venue, clean);
    if (ticker) return ticker;
  }
  return null;
}
/** Whether `base` belongs to any verified cross-venue equity/ETF perpetual ticker. */
export function isKnownEquityTicker(base: string): boolean {
  return knownEquityTickerOf(base) !== null;
}

/** 与行情目录一致，拒绝已知同名异物。 */
export function isVenueExcludedTicker(targetVenue: string, ticker: string): boolean {
  if (targetVenue === 'aster' && (ticker === 'MEME' || ticker === 'AI')) return true;
  if (targetVenue === 'gate' && ticker === 'EDGE') return true;
  if (targetVenue === 'lighter' && ticker === 'AI') return true;
  if (targetVenue === 'rh-lighter' && (ticker === 'OPENAI' || ticker === 'ANTHROPIC' || ticker === 'SHEIN')) return true;
  return false;
}
