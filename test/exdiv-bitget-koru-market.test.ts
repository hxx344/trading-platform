import assert from 'node:assert/strict';
import test from 'node:test';
import { createBitgetKoruMarket } from '../src/exdiv-arb/bitget-koru/market.ts';
import { executionRule, hasMarketRule } from '../src/exdiv-arb/bitget-koru/pricing.ts';
import { KORU_SYMBOL, SKHY_SYMBOL, SKHYNIX_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

function readerWithRules(sides: unknown[]) {
  const h = createFakeBitgetKoruHarness();
  return createBitgetKoruMarket({ now: h.now, fetchImpl: async (url, init) => {
    const response = await h.fetch(url, init);
    if (new URL(url).pathname !== '/fapi/v1/exchangeInfo') return response;
    const info = await response.json() as { symbols: { symbol: string; filters: Record<string, unknown>[] }[] };
    for (const row of info.symbols) {
      const controls = row.symbol === KORU_SYMBOL ? sides : row.symbol === SKHY_SYMBOL ? ['LONG'] : [];
      for (const positionControlSide of controls) row.filters.push({ filterType: 'POSITION_RISK_CONTROL', positionControlSide });
    }
    return Response.json(info);
  } });
}

test('Binance 逐合约读取仓位限制，旧合约没有该过滤器时沿用其他规格', async () => {
  const signal = AbortSignal.timeout(5000);
  for (const side of ['NONE', 'SHORT', 'LONG', 'BOTH']) {
    const market = readerWithRules([side]);
    const leg = await market.fetchLeg('binance', KORU_SYMBOL, signal);
    assert.equal(leg.error, null);
    assert.equal(leg.spec?.positionControlSide, side);
    assert.equal(leg.spec?.marketMaxQuantity, '25000');
    const plain = await market.fetchLeg('binance', SKHYNIX_SYMBOL, signal);
    assert.equal(plain.error, null);
    assert.ok(plain.spec && !('positionControlSide' in plain.spec));
    assert.equal((await market.fetchLeg('binance', SKHY_SYMBOL, signal)).spec?.positionControlSide, 'LONG');
  }
});

test('Binance 仓位限制缺值、非法或重复时不提供该合约规格，其他合约仍可读取', async () => {
  const signal = AbortSignal.timeout(5000);
  for (const sides of [[undefined], [null], [''], ['long'], ['BOTH '], ['UNKNOWN'], [0], [['NONE']], ['NONE', 'SHORT'], ['NONE', 'NONE']]) {
    const market = readerWithRules(sides);
    const invalid = await market.fetchLeg('binance', KORU_SYMBOL, signal);
    assert.match(invalid.error ?? '', /POSITION_RISK_CONTROL/);
    assert.equal(invalid.spec, null);
    assert.equal(invalid.effectiveBookAt, null);
    assert.equal((await market.fetchLeg('binance', SKHY_SYMBOL, signal)).spec?.positionControlSide, 'LONG');
  }
});

test('Bitget UTA 采用 V3 股数和价格实际倍数，市价单独取上限，经典继续使用 V2', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  const paths: string[] = [];
  const market = createBitgetKoruMarket({ now: h.now, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    paths.push(pathname);
    const res = await h.fetch(url, init);
    if (pathname !== '/api/v3/market/instruments') return res;
    assert.equal(searchParams.get('category'), 'USDT-FUTURES');
    assert.equal(searchParams.get('symbol'), KORU_SYMBOL);
    const info = await res.json() as { data: Record<string, unknown>[] };
    Object.assign(info.data[0], { priceMultiplier: '0.02', quantityMultiplier: '0.25', minOrderQty: '0.5',
      maxOrderQty: '25', maxMarketOrderQty: '4', minOrderAmount: '7' });
    return Response.json(info);
  } });
  const signal = AbortSignal.timeout(5000);
  const uta = await market.fetchLeg('bitget', KORU_SYMBOL, signal, true);
  assert.equal(uta.error, null);
  assert.equal(uta.tradingState, 'normal');
  assert.equal(uta.utaTiers, true);
  assert.ok(!paths.includes('/api/v2/mix/market/contracts'));
  assert.ok(uta.spec);
  assert.deepEqual([uta.spec.tickSize, uta.spec.quantityStep, uta.spec.minQuantity, uta.spec.maxQuantity, uta.spec.minNotionalUsd],
    ['0.02', '0.25', '0.5', '25', '7']);
  const rule = executionRule(uta.spec, 'market');
  assert.deepEqual([rule.quantityStep, rule.minQuantity, rule.maxQuantity], ['0.25', '0.5', '4']);
  paths.length = 0;
  const classic = await market.fetchLeg('bitget', KORU_SYMBOL, signal, false);
  assert.equal(classic.spec?.marketMaxQuantity, '50000');
  assert.ok(!paths.includes('/api/v3/market/instruments'));
  assert.equal(classic.utaTiers, undefined);
});

test('V3 规格身份、精度或状态冲突不能回退经典，缺市价上限只保留限价', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  const signal = AbortSignal.timeout(5000);
  const fetchLeg = (changes: Record<string, unknown>) => createBitgetKoruMarket({ now: h.now, fetchImpl: async (url, init) => {
    const res = await h.fetch(url, init);
    if (new URL(url).pathname !== '/api/v3/market/instruments') return res;
    const info = await res.json() as { data: Record<string, unknown>[] };
    Object.assign(info.data[0], changes);
    return Response.json(info);
  } }).fetchLeg('bitget', SKHY_SYMBOL, signal, true);
  for (const changes of [{ symbol: KORU_SYMBOL }, { category: 'SPOT' }, { quoteCoin: 'USDC' }, { baseCoin: 'KORU' },
    { type: 'delivery' }, { status: 'offline' }, { status: 'normal' }, { quantityPrecision: '1' }, { priceMultiplier: '0.001' },
    { quantityMultiplier: '0' }, { minOrderQty: undefined }, { maxOrderQty: '0.001' }]) {
    const leg = await fetchLeg(changes);
    assert.ok(leg.error, JSON.stringify(changes));
    assert.equal(leg.spec, null);
  }
  for (const maxMarketOrderQty of [undefined, '0', '0.001', 'oops']) {
    const leg = await fetchLeg({ maxOrderQty: '0', maxMarketOrderQty, status: 'limit_open' });
    assert.equal(leg.error, null);
    assert.equal(leg.tradingState, 'limit_open');
    assert.ok(leg.spec && Number(leg.spec.maxQuantity) > 100000);
    assert.equal(hasMarketRule(leg.spec), false);
  }
});
