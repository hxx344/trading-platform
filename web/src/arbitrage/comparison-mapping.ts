import { VENUE_SETTLE_ASSET, type Venue } from '../../../src/core/venues.ts';
import { entryIdentity } from '../../../src/crossex/entry-identity.ts';
import { isVenue, supportsQuote, type ParsedSymbol } from '../../../src/crossex/pair.ts';
import { BN_PEPE_CONTRACT } from '../../../src/crossex/pepe.ts';
import { historyIdentity, quoteOf } from '../../../src/crossex/price-identity.ts';
import { isKnownEquityTicker, nativeBaseOf, nativeVenueSymbol } from '../../../src/live/native-symbols.ts';
import { BINANCE_PEPE } from '../../../src/live/pepe-units.ts';
import type { NativePair } from '../../../src/native-contracts.ts';
import { entrySymbols } from '../crossex/crossex-entry.ts';
import { nativePair } from '../native-pair-route.ts';
import type { Selection } from './selection.ts';

export type Mapped = { native: NativePair; contracts: string };

// A route can transfer two verified legs even if comparing their cash flows requires FX.
export function comparisonIssue([long, short]: [ParsedSymbol, ParsedSymbol]) {
  const a = quoteOf(long), b = quoteOf(short);
  const reasons = [];
  if (a !== b) reasons.push('报价币不同（多 ' + a + ' / 空 ' + b + '）');
  if (long.quote !== short.quote) reasons.push('结算币不同（多 ' + long.quote + ' / 空 ' + short.quote + '）');
  if (reasons.length) return reasons.join('、') + '，缺少同步汇率，无法同量试算。';
}

function contract(venue: Venue, symbol: string, base: string) {
  const code = venue.toUpperCase();
  const raw = nativeVenueSymbol(venue, symbol);
  const settle = VENUE_SETTLE_ASSET[venue];
  if (venue === 'binance' && raw === BINANCE_PEPE) return BN_PEPE_CONTRACT;
  if (!isVenue(code)) return null;
  const identity = entryIdentity(code, base, settle);
  if (!identity || identity.native !== raw || (!identity.equity && isKnownEquityTicker(base))) return null;
  return code + '_FUTURE_' + base + '_' + settle;
}

/** Both directions must round-trip through the native contract, including its actual settlement asset. */
export function mapSelection(selection: Selection): Mapped | { error: string } {
  let native: NativePair | null;
  let expected: string | undefined;
  if (selection.channel === 'crossex') {
    const identity = historyIdentity(selection.pair);
    if (!identity) return { error: '仅支持同标的、等量多空。请核对合约身份、方向和数量配比。' };
    const { a, b, base, reverse } = identity;
    const [long, short] = reverse ? [b, a] : [a, b];
    expected = long.symbol + '/' + short.symbol;
    native = nativePair(base + 'USDT', long.venue.toLowerCase(), short.venue.toLowerCase());
  } else {
    const { symbol, longVenue, shortVenue } = selection.pair;
    native = nativePair(symbol, longVenue, shortVenue);
  }
  if (!native) return { error: '原生跨所不支持该标的、场所或数量单位。' };
  const { symbol, longVenue, shortVenue } = native;
  if (longVenue === 'variational' || shortVenue === 'variational') {
    return { error: 'Variational 按量询价，CrossEx 没有对应的普通订单簿。' };
  }
  const base = nativeBaseOf(symbol)!;
  const long = contract(longVenue, symbol, base);
  const short = contract(shortVenue, symbol, base);
  if (!long || !short) return { error: (long ? '空腿' : '多腿') + '没有可核实的同标的 CrossEx 主盘合约。' };
  const contracts = long + '/' + short;
  if (expected && expected !== contracts) return { error: '两通道的原生合约或结算币不一致。' };
  const symbols = entrySymbols(contracts);
  if (!symbols || !symbols.every(supportsQuote)) return { error: '两腿的标的、结算币或数量单位不匹配。' };
  return { native, contracts };
}
