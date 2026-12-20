// 借鉴工作台 7745181 modules/monitor/lib/crossex-import.ts。只传两份合约代码，不传委托参数。
import { isMarketSupportedVenue, isTradingVenue, type Venue } from '../../../src/crossex/types.ts';
import { verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { canonicalBase } from '../../../src/vendor/asset-identity.mjs';
import { normalizedFunding8h, quoteIsFresh, quotePrice, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualQuote } from '../../../src/vendor/perpetual-types.ts';
import type { NativeSpreadImportOptions } from '../native-spread/native-spread-form.ts';

type Options = Omit<NativeSpreadImportOptions, 'connected'>;
type Result = { href: string; reason: null; marketOnly: boolean } | { href: null; reason: string; marketOnly: false };

function contract(leg: PerpetualQuote, base: string, venue: Venue): string | null {
  const quote = leg.quoteCurrency;
  const settle = venue === 'HYPERLIQUID' ? 'USDC' : quote;
  const kraken = venue === 'KRAKEN';
  if ((leg.settlementCurrency !== undefined && leg.settlementCurrency !== settle)
    || (leg.counterCurrency !== undefined && leg.counterCurrency !== settle)
    || (leg.collateralCurrency !== undefined && leg.collateralCurrency !== (kraken ? 'MULTI' : settle))
    || (leg.rawBase !== undefined && (kraken ? canonicalBase(leg.exchange, leg.rawBase) : leg.rawBase) !== base)
    || canonicalBase(leg.exchange, base) !== base) return null;

  const stable = quote === 'USDT' || quote === 'USDC';
  let native: string | false;
  switch (venue) {
    case 'BINANCE': native = stable && base + quote; break;
    case 'BYBIT': native = stable && base + (quote === 'USDC' ? 'PERP' : quote); break;
    case 'GATE': native = quote === 'USDT' && base + '_USDT'; break;
    // OKX 的 CrossEx USDC 映射 X-Perps，并非监控中的 USDC-SWAP。
    case 'OKX': native = quote === 'USDT' && base + '-USDT-SWAP'; break;
    case 'HYPERLIQUID': native = quote === (['HYPE', 'PURR'].includes(base) ? 'USDC' : 'USDT') && leg.settlementCurrency === 'USDC' && base; break;
    case 'ASTER': native = quote === 'USDT' && base + quote; break;
    case 'LIGHTER': native = quote === 'USDC' && base; break;
    case 'KRAKEN': native = quote === 'USD' && 'PF_' + (base === 'BTC' ? 'XBT' : base) + 'USD'; break;
    case 'DERIBIT': native = quote === 'USDC' && base + '_USDC-PERPETUAL'; break;
  }
  if (!native || native !== leg.symbol) return null;
  const equity = verifiedEquityBase(leg.exchange, native);
  if (leg.assetClass === 'equity' ? equity !== base : leg.assetClass !== 'crypto' || equity !== null) return null;
  return venue + '_FUTURE_' + base + '_' + settle;
}

export function prepareCrossExImport(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>, options: Options): Result {
  const unavailable = (reason: string): Result => ({ href: null, reason, marketOnly: false });
  const { long, short } = row;
  const base = long.assetClass === 'equity' ? row.base.replace(/^EQUITY:/, '') : row.base;
  if (!/^[A-Z0-9]{1,30}$/.test(base) || long.assetClass !== short.assetClass || long.base !== row.base
    || short.base !== row.base || long.exchange === short.exchange) return unavailable('仅支持同标的跨所组合');

  const symbols: string[] = [];
  let marketOnly = false;
  for (const [side, leg, action] of [['多腿', long, 'buy'], ['空腿', short, 'sell']] as const) {
    const venue = leg.exchange.toUpperCase();
    if (!isMarketSupportedVenue(venue) || venue.toLowerCase() !== leg.exchange) return unavailable(side + '场所未接入');
    if (leg.multiplier !== 1 || leg.contractKind === 'quanto' || leg.comparable === false || !leg.identitySource?.trim()) return unavailable(side + '非已核对的等量合约');
    if (leg.delisting || (leg.delistingAt ?? 0) > 0) return unavailable(side + '已公告下架');
    const symbol = contract(leg, base, venue);
    if (!symbol) return unavailable(side + '合约不匹配');
    const sourceAt = options.priceMode === 'book' ? leg.bidAskAt : leg.markAt;
    if ((sourceAt ?? 0) > options.now + 5000 || !quoteIsFresh(leg, options.priceMode, options.now, options.staleAfterMs)
      || quotePrice(leg, options.priceMode, action) === null) return unavailable(side + '报价无效或已过期');
    if (options.opportunityKind === 'funding' && normalizedFunding8h(leg, options.now) === null) return unavailable(side + '资金费资料不完整');
    symbols.push(symbol);
    marketOnly ||= !isTradingVenue(venue);
  }
  return { href: '#/crossex/' + symbols.join('/'), reason: null, marketOnly };
}
