import { VENUE_SETTLE_ASSET, type Venue } from '../../../src/core/venues.ts';
import { decimal } from '../../../src/decimal.ts';
import { knownEquityTickerOf, nativeBaseOf, nativeVenueSymbol, isVenueExcludedTicker, verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { BINANCE_PEPE, nativePairSupported } from '../../../src/live/pepe-units.ts';
import { spreadPercent } from '../../../src/native-contracts.ts';
import type { NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { PRICE_HOUR_MS, validatePerpetualPriceHistory, type PerpetualPriceHistoryReport } from '../../../src/vendor/perpetual-price-history.ts';

export function matchesNativeDetails(data: NativeSpreadDetails, symbol: string, long: Venue, short: Venue) {
  return data.symbol === symbol && nativeBaseOf(symbol) === data.base && long !== short
    && data.longVenue === long && data.shortVenue === short
    && [data.long, data.short].every((leg, index) => leg.side === (index ? 'short' : 'long')
      && leg.venue === (index ? short : long) && leg.venueSymbol === nativeVenueSymbol(leg.venue, symbol)
      && leg.settleAsset === VENUE_SETTLE_ASSET[leg.venue]);
}

function venueTicker(venue: Venue, symbol: string) {
  const native = nativeVenueSymbol(venue, symbol);
  const exchange = venue === 'hyperliquid' && native.startsWith('io:') ? 'entropy' : venue;
  return { key: exchange + ':' + native, ticker: verifiedEquityBase(exchange, native) };
}

export function nativePricePair(symbol: string, long: Venue, short: Venue) {
  const base = nativeBaseOf(symbol);
  if (!base || long === short || !nativePairSupported(symbol, long, short)
    || long === 'variational' || short === 'variational') return null;
  const a = venueTicker(long, symbol), b = venueTicker(short, symbol);
  if (a.ticker !== b.ticker || (a.ticker && a.ticker !== base)
    || [long, short].some(venue => isVenueExcludedTicker(venue, base))) return null;
  return { base: a.ticker ? 'EQUITY:' + base : base, longKey: a.key, shortKey: b.key };
}

type Pair = NonNullable<ReturnType<typeof nativePricePair>>;

// The monitor's candle reader has already converted 1000PEPE to USDT per PEPE.
export function readNativeHistory(value: unknown, pair: Pair, now: number) {
  if (!validatePerpetualPriceHistory(value, now)) return null;
  for (const key of [pair.longKey, pair.shortKey]) {
    const leg = value.legs[key];
    if (!leg) return null;
    const [, , base, , , multiplier, , collateral] = JSON.parse(leg.identity);
    const settle = leg.exchange === 'entropy' ? 'USDC' : VENUE_SETTLE_ASSET[leg.exchange as Venue];
    if (base !== pair.base || multiplier !== (key === 'binance:' + BINANCE_PEPE ? 1000 : 1)
      || (collateral != null && collateral !== settle)
      || (leg.currency !== settle && !(leg.exchange === 'hyperliquid' && leg.currency === 'USDT'))) return null;
  }
  return value;
}

export type NativePoint = { time: number; open?: number; close?: number; reference?: number };
export type NativeSample = { time: number; open: number; close: number; longAt: number; shortAt: number; varQty?: string };

// Var is absent from the static equity table. Only the authenticated, size-specific
// quote for the service-confirmed asset and the verified peer is a live sample.
function varSampleQuantity(data: NativeSpreadDetails, quantity: string, now: number) {
  const { symbol, base, longVenue, shortVenue } = data;
  const [leg, peer] = longVenue === 'variational' ? [data.long, data.short] : [data.short, data.long];
  const quote = leg.indicative;
  if (!matchesNativeDetails(data, symbol, longVenue, shortVenue) || !nativePairSupported(symbol, longVenue, shortVenue)
    || isVenueExcludedTicker(peer.venue, base) || leg.authRequired !== false || !quote || !leg.assetClass
    || (peer.assetClass && leg.assetClass !== peer.assetClass)
    || leg.depthKind !== 'olp_tiers' || leg.bid !== quote.bid || leg.ask !== quote.ask
    || !Number.isSafeInteger(quote.receivedAt) || now - quote.receivedAt > 30_000
    || quote.receivedAt > Math.min(now, data.fetchedAt) + 5_000
    || !leg.quoteTime || leg.quoteTime > quote.receivedAt + 2_000) return null;
  const { ticker } = venueTicker(peer.venue, symbol);
  if (leg.assetClass === 'equity' ? knownEquityTickerOf(base) !== base || ticker !== base : ticker !== null) return null;
  const actual = decimal(quote.qty, 'positive');
  if (!quantity.trim()) return data.quantity === null ? actual : null;
  const expected = decimal(quantity.trim(), 'positive');
  return data.quantity === expected && actual === expected ? actual : null;
}

export function nativeSample(data: NativeSpreadDetails, now: number, quantity = ''): NativeSample | null {
  const { long, short } = data;
  const longAt = long.quoteTime, shortAt = short.quoteTime;
  if (!longAt || !shortAt || !Number.isSafeInteger(data.fetchedAt) || !Number.isFinite(now)
    || data.fetchedAt > now + 5_000 || now - data.fetchedAt > 30_000
    || Math.abs(longAt - shortAt) > 5_000 || (long.assetClass && short.assetClass && long.assetClass !== short.assetClass)
    || [long, short].some(leg => leg.quoteStale || !Number.isSafeInteger(leg.quoteTime)
      || leg.quoteTime! > data.fetchedAt + 5_000 || now - leg.quoteTime! > 30_000
      || (leg.depthKind === 'olp_tiers' && !leg.indicative)
      || !(Number(leg.bid) > 0 && Number(leg.ask) >= Number(leg.bid)))) return null;
  const books = [{ bid: long.bid!, ask: long.ask! }, { bid: short.bid!, ask: short.ask! }] as const;
  try {
    const hasVar = long.venue === 'variational' || short.venue === 'variational';
    const varQty = hasVar ? varSampleQuantity(data, quantity, now) : null;
    if (hasVar && !varQty) return null;
    return {
      time: Math.max(longAt, shortAt), longAt, shortAt,
      ...(varQty ? { varQty } : {}),
      open: Number(spreadPercent('open', books)), close: Number(spreadPercent('close', books)),
    };
  } catch { return null; }
}

export type NativeTrail = { rows: NativePoint[]; last?: NativeSample; gap: boolean };
export function appendNativeSample(previous: NativeTrail, sample: NativeSample | null, now: number): NativeTrail {
  const { last, rows } = previous;
  const first = rows.findIndex(row => row.time > now - 900_000 && row.open !== undefined);
  const kept = first === 0 || !rows.length ? rows : first < 0 ? [] : rows.slice(first);
  if (!sample || (last && (sample.longAt < last.longAt || sample.shortAt < last.shortAt))) {
    return previous.gap && kept === rows ? previous : { rows: kept, last, gap: true };
  }
  if (sample.time === last?.time) {
    if (previous.gap || (sample.shortAt === last.shortAt && sample.longAt === last.longAt)) return previous;
    return { rows: [...kept.slice(0, -1), sample], last: sample, gap: false };
  }
  const next = [...kept];
  if (last && next.length && (previous.gap || sample.time - last.time > 12_000)) {
    next.push({ time: (last.time + sample.time) / 2 });
  }
  next.push(sample);
  return { rows: next, last: sample, gap: false };
}

// Pair only matching UTC hour ends. Missing rows deliberately break the SVG path.
export function nativeHistoryWindow(data: PerpetualPriceHistoryReport, pair: Pair, days: 7 | 30, now: number) {
  const end = Math.floor(now / PRICE_HOUR_MS) * PRICE_HOUR_MS;
  const prices = (key: string) => new Map(data.legs[key].points.map(p => [p.time, p.close]));
  const buy = prices(pair.longKey), sell = prices(pair.shortKey);
  const rows: NativePoint[] = [];
  const values: number[] = [];
  for (let i = days * 24 - 1; i >= 0; i--) {
    const time = end - i * PRICE_HOUR_MS;
    const a = buy.get(time), b = sell.get(time);
    const difference = a && b ? (b - a) / a * 100 : NaN;
    if (Number.isFinite(difference)) {
      rows.push({ time, reference: difference });
      values.push(difference);
    } else rows.push({ time });
  }
  values.sort((a, b) => a - b);
  return { rows, values, last: rows.findLast(row => row.reference !== undefined) };
}

export function nativePercentiles(values: number[], sample: NativeSample | null) {
  if (values.length < 24) return null;
  const quantile = (p: number) => {
    const i = p * (values.length - 1), floor = Math.floor(i);
    return values[floor] + (values[Math.ceil(i)] - values[floor]) * (i - floor);
  };
  // Equal prices count toward the empirical CDF, including float round-off on decimal prices.
  const rank = (spread: number) => 100 * values.filter(v => v <= spread + 1e-10).length / values.length;
  return {
    p10: quantile(.1), p50: quantile(.5), p90: quantile(.9),
    open: sample ? rank(sample.open) : null, close: sample ? rank(sample.close) : null,
  };
}
