import { confirmedListing } from '../vendor/perpetual-price-history.ts';
import { entryIdentity } from './entry-identity.ts';
import { parseSymbolInfo, type ParsedSymbol } from './pair.ts';
import { BN_PEPE_CONTRACT } from './pepe.ts';
import { PRICE_FX_SYMBOL } from './price-window.ts';
import { decimal, requireData, row, unique } from './public-adapter.ts';
import type { LegSpec } from './types.ts';

const GATE = 'https://api.gateio.ws/api/v4';
const OKX = 'https://www.okx.com/api/v5';
const BYBIT = 'https://api.bybit.com/v5/market';
const HL = 'https://api.hyperliquid.xyz/info';
const LIGHTER = 'https://mainnet.zklighter.elliot.ai/api/v1';
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const KRAKEN = 'https://futures.kraken.com';
const FAPI = { BINANCE: 'https://fapi.binance.com/fapi/v1', ASTER: 'https://fapi.asterdex.com/fapi/v3' };
const SPOT = 'https://api.binance.com/api/v3';
export const USDC_SPOT = {
  venue: 'BINANCE_SPOT', symbol: PRICE_FX_SYMBOL, native: 'USDCUSDT', base: 'USDC', quote: 'USDT',
} as const;

export type PriceRequest = (url: string, body?: object) => Promise<unknown>;
type Contract = ParsedSymbol & { native: string };
export type PriceSource = Contract | typeof USDC_SPOT;
export type PriceMarket = PriceSource & { listedAt: number | null; marketId?: number };

export function priceContract(leg: LegSpec): Contract | null {
  const info = parseSymbolInfo(leg.symbol);
  if (!info || info.venue !== leg.venue) return null;
  // 1000PEPE 不属于等单位入口白名单。保留整份原价，只有图表按已核对的双腿配比换算。
  const native = info.symbol === BN_PEPE_CONTRACT ? '1000PEPEUSDT' : entryIdentity(info.venue, info.base, info.quote)?.native;
  return native ? { ...info, native } : null;
}

function url(endpoint: string, params: Record<string, string | number>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) query.set(key, String(value));
  return endpoint + '?' + query;
}

function epoch(value: unknown) {
  requireData((typeof value === 'number' || typeof value === 'string') && /^(0|[1-9]\d{0,14})$/.test(String(value)));
  return Number(value);
}

function bybitResult(raw: unknown) {
  const data = row(raw), result = row(data.result);
  requireData(data.retCode === 0 && result.category === 'linear');
  return result;
}

function deribitResult(raw: unknown) {
  const data = row(raw);
  requireData(data.jsonrpc === '2.0' && data.testnet !== true && !data.error);
  return row(data.result);
}

// 只读原生公开目录。Hyperliquid 的 CrossEx 代码不带分市场，必须先确认 tag 为空。
export async function verifyPriceMarket(contract: PriceSource, request: PriceRequest, at: number): Promise<PriceMarket> {
  const { venue, base, native, quote } = contract;
  const listed = (time: number, marketId?: number) => {
    const listedAt = confirmedListing(time, at);
    requireData(listedAt !== null);
    return { ...contract, listedAt, marketId };
  };
  switch (venue) {
    case 'BINANCE_SPOT': {
      const data = row(await request(url(SPOT + '/exchangeInfo', { symbol: native })));
      const item = unique(data.symbols, r => r.symbol === native);
      requireData(item.status === 'TRADING' && item.isSpotTradingAllowed === true
        && item.baseAsset === base && item.quoteAsset === quote);
      return { ...contract, listedAt: null };
    }
    case 'ASTER':
    case 'BINANCE': {
      const data = row(await request(FAPI[venue] + '/exchangeInfo'));
      const item = unique(data.symbols, r => r.symbol === native);
      requireData(item.status === 'TRADING' && item.pair === native && item.baseAsset === base
        && item.quoteAsset === quote && item.marginAsset === quote
        && (item.contractType === 'PERPETUAL' || (venue === 'BINANCE' && item.contractType === 'TRADIFI_PERPETUAL')));
      return listed(epoch(item.onboardDate));
    }
    case 'GATE': {
      const item = row(await request(GATE + '/futures/usdt/contracts/' + native));
      requireData(item.name === native && item.status === 'trading' && item.type === 'direct' && item.in_delisting === false);
      return listed(epoch(item.launch_time) * 1000);
    }
    case 'OKX': {
      const data = row(await request(url(OKX + '/public/instruments', { instType: 'SWAP', instId: native })));
      const item = unique(data.data, r => r.instId === native);
      requireData(data.code === '0' && item.state === 'live' && item.instType === 'SWAP' && item.ctType === 'linear'
        && item.ctValCcy === base && item.settleCcy === quote && (item.ctMult === '' || item.ctMult === undefined || decimal(item.ctMult) === '1'));
      return listed(epoch(item.listTime));
    }
    case 'BYBIT': {
      const data = bybitResult(await request(url(BYBIT + '/instruments-info', { category: 'linear', symbol: native })));
      const item = unique(data.list, r => r.symbol === native);
      requireData(item.status === 'Trading' && item.contractType === 'LinearPerpetual'
        && item.baseCoin === base && item.quoteCoin === quote && item.settleCoin === quote);
      return listed(epoch(item.launchTime));
    }
    case 'HYPERLIQUID': {
      const rules = await request(url(GATE + '/crossex/rule/symbols', { symbols: contract.symbol }));
      const rule = unique(rules, r => r.symbol === contract.symbol);
      requireData(rule.exchange_type === venue && rule.business_type === 'FUTURE' && rule.state === 'live'
        && epoch(rule.delist_time) === 0 && rule.tag === '' && (rule.contract_size === null || decimal(rule.contract_size) === '1'));
      const { universe, collateralToken } = row(await request(HL, { type: 'meta' }));
      requireData(Array.isArray(universe) && (collateralToken === undefined || epoch(collateralToken) === 0));
      // 主盘的 meta.universe 下标就是原生资产 ID。退市条目仍占原下标，同名重复也拒绝。
      const asset = unique(universe, r => r.name === native);
      requireData((asset.isDelisted === undefined || asset.isDelisted === false) && epoch(asset.szDecimals) <= 6
        && Number(decimal(rule.lot_size)) === 1 / 10 ** Number(asset.szDecimals));
      return { ...contract, listedAt: null, marketId: universe.indexOf(asset) };
    }
    case 'LIGHTER': {
      const data = row(await request(LIGHTER + '/orderBookDetails'));
      const item = unique(data.order_book_details, r => r.symbol === native && r.market_type === 'perp' && r.status === 'active');
      const marketId = epoch(item.market_id);
      requireData(data.code === 200 && marketId <= 32767 && unique(data.order_book_details, r => String(r.market_id) === String(marketId)) === item
        && item.market_deployer === 'lighter' && item.is_frozen === false && epoch(item.quote_asset_id) === 0
        && decimal(item.multiplier) === '1' && decimal(item.quote_multiplier) === '1');
      return listed(epoch(item.created_at), marketId);
    }
    case 'DERIBIT': {
      const item = deribitResult(await request(url(DERIBIT + '/get_instrument', { instrument_name: native })));
      requireData(item.instrument_name === native && item.base_currency === base && item.quote_currency === quote
        && item.settlement_currency === quote && item.kind === 'future' && item.instrument_type === 'linear'
        && item.settlement_period === 'perpetual' && item.state === 'open' && item.is_active === true);
      return listed(epoch(item.creation_timestamp), epoch(item.instrument_id));
    }
    case 'KRAKEN': {
      const data = row(await request(KRAKEN + '/derivatives/api/v3/instruments'));
      const item = unique(data.instruments, r => r.symbol === native);
      requireData(data.result === 'success' && item.type === 'flexible_futures' && item.tradeable === true
        && item.isExpired === false && item.suspended === false && item.lastTradingTime == null
        && typeof item.base === 'string' && item.base.toUpperCase() === base && item.quote === quote
        && item.pair === item.base + ':USD' && decimal(item.contractSize) === '1'
        && typeof item.openingDate === 'string' && item.openingDate.endsWith('Z'));
      return listed(Date.parse(item.openingDate));
    }
  }
}

function amount(value: unknown) {
  requireData(typeof value === 'number' || (typeof value === 'string' && /^\d{1,30}(?:\.\d{1,32})?(?:e[+-]?\d{1,2})?$/i.test(value)));
  const result = Number(value);
  requireData(Number.isFinite(result) && result >= 0);
  return result;
}

async function page(market: PriceMarket, request: PriceRequest, step: number, start: number, end: number) {
  const { native, venue } = market;
  const minutes = step / 60_000, interval = minutes === 60 ? '1h' : minutes + 'm', limit = (end - start) / step;
  switch (venue) {
    case 'BINANCE_SPOT':
    case 'BINANCE':
    case 'ASTER': {
      const api = venue === 'BINANCE_SPOT' ? SPOT : FAPI[venue];
      return request(url(api + '/klines', { symbol: native, interval, startTime: start, endTime: end - 1, limit }));
    }
    case 'GATE':
      return request(url(GATE + '/futures/usdt/candlesticks', { contract: native, interval, from: start / 1000, to: end / 1000 - 1 }));
    case 'BYBIT': {
      const data = bybitResult(await request(url(BYBIT + '/kline', { category: 'linear', symbol: native, interval: minutes,
        start, end: end - 1, limit })));
      requireData(data.symbol === native);
      return data.list;
    }
    case 'OKX': {
      const data = row(await request(url(OKX + '/market/history-candles', { instId: native, bar: minutes === 60 ? '1H' : interval,
        before: start - 1, after: end, limit })));
      requireData(data.code === '0');
      return data.data;
    }
    case 'HYPERLIQUID':
      return request(HL, { type: 'candleSnapshot', req: { coin: native, interval, startTime: start, endTime: end - 1 } });
    case 'LIGHTER': {
      // 公共 CDN 可能忽略 start_timestamp。按本页实际根数指定 count_back，明确使用开盘时间和成交价。
      const data = row(await request(url(LIGHTER + '/candles', { market_id: market.marketId!, resolution: interval,
        start_timestamp: start, end_timestamp: end, count_back: limit, set_timestamp_to_end: 'false', merge_mark_price: 'false' })));
      requireData(data.code === 200 && data.r === interval && (data.market_id === undefined || epoch(data.market_id) === market.marketId));
      return data.c;
    }
    case 'KRAKEN': {
      const data = row(await request(url(KRAKEN + '/api/charts/v1/trade/' + native + '/' + interval,
        { from: start / 1000, to: end / 1000 - 1, count: limit })));
      requireData(data.more_candles === false);
      return data.candles;
    }
    case 'DERIBIT': {
      const result = deribitResult(await request(url(DERIBIT + '/get_tradingview_chart_data', { instrument_name: native,
        resolution: minutes, start_timestamp: start, end_timestamp: end - 1 })));
      const { ticks, close, volume } = result;
      requireData(Array.isArray(ticks) && ticks.length <= 1000 && Array.isArray(close) && Array.isArray(volume)
        && ticks.length === close.length && close.length === volume.length
        && (result.status === 'ok' || (result.status === 'no_data' && !ticks.length)));
      return ticks.map((time, i) => ({ time, close: close[i], volume: volume[i] }));
    }
  }
}

function candle(market: PriceMarket, raw: unknown, step: number) {
  const { venue } = market;
  if (venue === 'KRAKEN' || venue === 'DERIBIT') {
    const record = row(raw);
    return { open: epoch(record.time), close: record.close, volume: record.volume };
  }
  if (venue === 'GATE' || venue === 'HYPERLIQUID' || venue === 'LIGHTER') {
    const record = row(raw), open = epoch(record.t) * (venue === 'GATE' ? 1000 : 1);
    if (venue === 'HYPERLIQUID') {
      requireData(record.s === market.native && record.i === (step === 3_600_000 ? '1h' : step / 60_000 + 'm')
        && epoch(record.T) === open + step - 1);
    }
    // Lighter 省略数值为零的字段。
    return { open, close: record.c, volume: venue === 'LIGHTER' && record.v === undefined ? 0 : record.v };
  }
  requireData(Array.isArray(raw) && raw.length >= 6);
  const open = epoch(raw[0]);
  if (venue === 'BINANCE' || venue === 'BINANCE_SPOT' || venue === 'ASTER') requireData(epoch(raw[6]) === open + step - 1);
  if (venue === 'OKX') {
    requireData(raw[8] === '0' || raw[8] === '1');
    if (raw[8] === '0') return null;
  }
  return { open, close: raw[4], volume: raw[5] };
}

// 交易所时间参数均按开盘请求。只交付 (from, to] 内已收盘且确有成交的原单位价格。
export async function tradeCloses(market: PriceMarket, request: PriceRequest, step: number, from: number, to: number) {
  const max = market.venue === 'OKX' ? 300 : market.venue === 'LIGHTER' ? 500 : 1000;
  const points = new Map<number, number>();
  for (let start = from; start < to;) {
    const end = Math.min(to, start + step * max);
    const rows = await page(market, request, step, start, end);
    requireData(Array.isArray(rows) && rows.length <= max);
    for (const raw of rows) {
      const bar = candle(market, raw, step);
      if (!bar) continue;
      const { open } = bar;
      requireData(open % step === 0 && open >= 1e12);
      const time = open + step;
      if (open < start || time > end || !amount(bar.volume)) continue;
      const close = amount(bar.close);
      requireData(close > 0 && close <= 1e20 && (!points.has(time) || points.get(time) === close));
      points.set(time, close);
    }
    start = end;
  }
  return points;
}
