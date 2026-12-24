import assert from 'node:assert/strict';
import test from 'node:test';
import { createBitgetKoruMarket } from '../src/exdiv-arb/bitget-koru/market.ts';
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
