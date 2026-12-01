import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeOpportunity, makeNativeTicket } from '../src/native-spread-form.ts';
import { parseRoute } from '../src/route-parse.ts';

test('原生机会保留两所真实合约与方向，排除别名、倍数和跨计价组合', () => {
  const long = { exchange: 'okx', symbol: 'BTC-USDT-SWAP', base: 'BTC', quoteCurrency: 'USDT' };
  const short = { ...long, exchange: 'binance', symbol: 'BTCUSDT' };
  const row = { base: 'BTC', long, short };
  assert.deepEqual(parseRoute(nativeOpportunity(row)), { page: 'native-spread', pair: { symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance' } });
  for (const change of [{ exchange: 'gate' }, { multiplier: 1000 }, { symbol: 'BTCPUSDT' }, { comparable: false }, { quoteCurrency: 'USDC' }, { delisting: true }]) {
    assert.equal(nativeOpportunity({ ...row, short: { ...short, ...change } }), null);
  }
});
test('手动平仓与自动开平仓请求各自校验适用的参数', () => {
  const form = { symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.0250', mode: 'close', slippage: '10', open: '0.7', close: '-0.05', budget: '200', rounds: '2' };
  assert.equal(makeNativeTicket(form).quantity, '0.025'); assert.equal(makeNativeTicket(form).automation, undefined);
  assert.deepEqual(makeNativeTicket({ ...form, mode: 'auto' }).automation, { openPercent: '0.7', closePercent: '-0.05', maxLegUsdt: '200', rounds: 2 });
  assert.throws(() => makeNativeTicket({ ...form, mode: 'auto', close: '0.7' }));
});
