import { createMarket } from '../src/crossex/market.ts';
import type { Row } from '../src/crossex/public-adapter.ts';
import type { PairConfig } from '../src/crossex/types.ts';

export const bybit = 'BYBIT_FUTURE_MAGMA_USDT', aster = 'ASTER_FUTURE_MAGMA_USDT';
export const magma: PairConfig = { id: 'spread', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
  legB: { venue: 'ASTER', symbol: aster, side: 'SHORT' } };

// 按公开合约目录构造，价格、账户及成交均为替身。
export function magmaFeed() {
  const contract: Row = { symbol: aster, exchange_type: 'ASTER', business_type: 'FUTURE', state: 'live', tag: '',
    min_size: '1', min_notional: '5', lot_size: '1', tick_size: '0.0000100', max_limit_size: '1000000',
    max_market_size: '300000', contract_size: null, default_leverage: '2', delist_time: '0', support_cross: 'true', support_rpi: 'false' };
  const other = { ...contract, symbol: bybit, exchange_type: 'BYBIT', tick_size: '0.00010',
    max_market_size: '55000', max_limit_size: '275000', support_rpi: 'true' };
  const tier = { min_risk_limit_value: '0', max_risk_limit_value: '5000000', quick_cal_amount: '0',
    leverage_max: '2', maintenance_rate: '0.25', tier: '1' };
  const lot = { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' };
  const filters = [lot, { filterType: 'PRICE_FILTER', tickSize: '0.0000100', minPrice: '0.0000100', maxPrice: '200' },
    { filterType: 'MIN_NOTIONAL', notional: '5' }, { filterType: 'PERCENT_PRICE', multiplierDown: '0.9000', multiplierUp: '1.1000' }];
  const native: Row = { symbol: 'MAGMAUSDT', pair: 'MAGMAUSDT', baseAsset: 'MAGMA', marginAsset: 'USDT', quoteAsset: 'USDT',
    status: 'TRADING', contractType: 'PERPETUAL', orderTypes: ['LIMIT', 'MARKET'], timeInForce: ['GTC', 'IOC', 'GTX'], filters };
  const caps: Row[] = [];
  const flags = { stale: false, beforeNative: async () => {}, beforeCatalog: async () => {} };
  const feed = createMarket(async input => {
    const url = new URL(String(input)), now = Date.now();
    switch (url.pathname.split('/').at(-1)) {
      case 'symbols': await flags.beforeCatalog(); return Response.json([contract, other]);
      case 'risk_limits': return Response.json([aster, bybit].map(symbol => ({ symbol, tiers: [tier] })));
      case 'open_capacity': return Response.json(caps);
      case 'exchangeInfo': await flags.beforeNative(); return Response.json({ symbols: [native] });
      case 'depth': return Response.json({ T: now - (flags.stale ? 6000 : 0), lastUpdateId: 30, s: url.searchParams.get('symbol'),
        bids: [['1.0001', '5000']], asks: [['1.0002', '5000']] });
      case 'premiumIndex': return Response.json({ symbol: url.searchParams.get('symbol'), time: now, markPrice: '1',
        lastFundingRate: '0.001', nextFundingTime: now + 600000 });
      case 'orderbook': return Response.json({ retCode: 0, result: { s: url.searchParams.get('symbol'), ts: now,
        b: [['0.9999', '5000']], a: [['1', '5000']] } });
      case 'tickers': return Response.json({ retCode: 0, time: now, result: { category: 'linear',
        list: [{ symbol: url.searchParams.get('symbol'), markPrice: '1' }] } });
      default: throw new Error('未预期的公开查询');
    }
  });
  return { feed, contract, other, native, filters, lot, tier, caps, flags };
}
