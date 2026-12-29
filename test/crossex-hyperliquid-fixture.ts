import { createMarket } from '../src/crossex/market.ts';
import type { PairConfig } from '../src/crossex/types.ts';
import type { Row } from '../src/crossex/public-adapter.ts';

export const hl = 'HYPERLIQUID_FUTURE_PUMP_USDC';
export const gate = 'GATE_FUTURE_PUMP_USDT';
export function pumpPair(reverse = false): PairConfig {
  const a = { venue: 'GATE', symbol: gate } as const;
  const b = { venue: 'HYPERLIQUID', symbol: hl } as const;
  return {
    id: 'spread', ratioMode: 'qty', ratio: '1',
    legA: { ...(reverse ? b : a), side: 'LONG' },
    legB: { ...(reverse ? a : b), side: 'SHORT' },
  };
}

export function pumpFeed(beforeMeta?: () => Promise<void>, beforeRisk?: () => Promise<void>) {
  const contract: Row = { symbol: hl, exchange_type: 'HYPERLIQUID', business_type: 'FUTURE', state: 'live', tag: '',
    lot_size: '1', tick_size: '0.000001', min_size: '1', min_notional: '10', delist_time: '0',
    max_market_size: null, max_limit_size: null, contract_size: null, support_cross: 'true', support_rpi: 'false', default_leverage: '5' };
  const other = { ...contract, symbol: gate, exchange_type: 'GATE', min_size: '1000', min_notional: null,
    lot_size: '1000', max_market_size: '230000000', max_limit_size: '230000000', support_rpi: 'true' };
  const tier = { min_risk_limit_value: '0', max_risk_limit_value: '20000000', quick_cal_amount: '0',
    leverage_max: '10', maintenance_rate: '0.05', tier: '1' };
  const native: Row = { name: 'PUMP', szDecimals: 0, maxLeverage: 10 };
  const caps: Row[] = [];
  const feed = createMarket(async (input, init) => {
    const url = new URL(String(input));
    switch (url.pathname.split('/').at(-1)) {
      case 'symbols': return Response.json([contract, other]);
      case 'risk_limits': await beforeRisk?.(); return Response.json([hl, gate].map(symbol => ({ symbol, tiers: [tier] })));
      case 'open_capacity': return Response.json(caps);
      case 'PUMP_USDT': return Response.json({ name: 'PUMP_USDT', mark_price: '0.003', type: 'direct',
        status: 'trading', in_delisting: false, quanto_multiplier: '1000', enable_decimal: false });
      case 'order_book': return Response.json({ update: Date.now() / 1000, bids: [{ p: '0.002999', s: 1000 }], asks: [{ p: '0.003', s: 1000 }] });
      case 'info': {
        const request = JSON.parse(String(init?.body));
        if (request.type === 'l2Book') return Response.json({ coin: request.coin, time: Date.now(),
          levels: [[{ px: '0.003001', sz: '1000000' }], [{ px: '0.003002', sz: '1000000' }]] });
        const meta = { universe: [native] };
        if (request.type === 'meta') {
          const result = Response.json(meta);
          await beforeMeta?.();
          return result;
        }
        if (request.type === 'metaAndAssetCtxs') return Response.json([meta, [{ markPx: '0.003001', funding: '0.0001' }]]);
      }
    }
    throw new Error('unexpected public feed request');
  });
  return { feed, caps, contract, native };
}
