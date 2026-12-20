import { isTradingVenue, type Venue } from '../../../src/crossex/types.ts';
import { isNativeBase, isVenueExcludedTicker, verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { canonicalBase } from '../../../src/vendor/asset-identity.mjs';

// 监控行与收藏的链接按同一规则还原交易所合约，避免将同名异物当作等量双腿。
export function entryIdentity(venue: Venue, base: string, quote: string) {
  const exchange = venue.toLowerCase();
  if (!isNativeBase(base) || isVenueExcludedTicker(exchange, base) || canonicalBase(exchange, base) !== base) return null;
  const stable = quote === 'USDT' || quote === 'USDC';
  let native: string | false;
  switch (venue) {
    case 'BINANCE': native = stable && base + quote; break;
    case 'BYBIT': native = stable && base + (quote === 'USDC' ? 'PERP' : quote); break;
    case 'GATE': native = quote === 'USDT' && base + '_USDT'; break;
    // OKX 的 CrossEx USDC 映射 X-Perps，并非监控中的 USDC-SWAP。
    case 'OKX': native = quote === 'USDT' && base + '-USDT-SWAP'; break;
    case 'HYPERLIQUID': native = quote === 'USDC' && base; break;
    case 'ASTER': native = quote === 'USDT' && base + quote; break;
    case 'LIGHTER': native = quote === 'USDC' && base; break;
    case 'KRAKEN': native = quote === 'USD' && 'PF_' + (base === 'BTC' ? 'XBT' : base) + 'USD'; break;
    case 'DERIBIT': native = quote === 'USDC' && base + '_USDC-PERPETUAL'; break;
  }
  if (!native) return null;
  const equity = verifiedEquityBase(exchange, native);
  return equity && equity !== base ? null : { native, equity };
}

// 监控没有交易限额数据。当前 HL 目录缺少单笔上限，价差入口只提供主盘行情。
export function entryMarketOnly(venue: Venue) {
  return venue === 'HYPERLIQUID' || !isTradingVenue(venue);
}
