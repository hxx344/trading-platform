import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createBybitConnector } from '../src/live/bybit.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import { type FetchLike } from '../src/live/http.ts';
import { symbolInfo } from './live-fake-binance.ts';
import { instrumentRow as bybitRow } from './live-fake-bybit.ts';
import { instrumentRow as okxRow } from './live-fake-okx.ts';

// Synthetic public catalogs, deliberately different steps and contract units. Live listing evidence is tracked in docs/goldoil.md.
const symbol = 'XAUUSDT', instId = 'XAU-USDT-SWAP';
const catalogs = {
  binance: symbolInfo({ symbol, baseAsset: 'XAU' }),
  bybit: bybitRow({ symbol, baseCoin: 'XAU' }),
  okx: okxRow(instId, { ctVal: '0.01', ctMult: '2' }),
};
type Exchange = keyof typeof catalogs;
const routes = { binance: '/fapi/v1/exchangeInfo', bybit: '/v5/market/instruments-info', okx: '/api/v5/public/instruments' };
function reader(venue: Exchange, row: Record<string, unknown>) {
  const fetchImpl: FetchLike = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, routes[venue]);
    assert.equal(init.method, 'GET');
    if (venue === 'okx') assert.deepEqual(Object.fromEntries(searchParams), { instType: 'SWAP', instId });
    if (venue === 'bybit') assert.deepEqual(Object.fromEntries(searchParams), { category: 'linear', symbol });
    return Response.json(venue === 'binance' ? { symbols: [row] }
      : venue === 'bybit' ? { retCode: 0, result: { category: 'linear', list: [row] } } : { code: '0', data: [row] });
  };
  const factory = { binance: createBinanceConnector, bybit: createBybitConnector, okx: createOkxConnector }[venue];
  return factory({ credentials: () => assert.fail('公开规格不读取凭据'), fetchImpl }).instrument(symbol, { signal: new AbortController().signal });
}

test('XAU 三所公开规格通过各自适配器校验数量单位、步长、最小量和名义额', async () => {
  for (const venue of ['binance', 'bybit', 'okx'] as const) {
    const result = await reader(venue, catalogs[venue]);
    assert.deepEqual([result.symbol, result.kind, result.settleAsset], [symbol, 'linear-perpetual', 'USDT']);
    assert.deepEqual([result.contractSize, result.quantityStep, result.minQuantity, result.minNotional],
      venue === 'okx' ? ['0.02', '1', '1', '0'] : ['1', '0.1', '0.1', '5']);
  }
});

test('2026-12-06 公开 XAU 目录的实际产品行经正式适配器解析', async () => {
  const file = new URL('./fixtures/xau-public-instruments-2026-12-06.json', import.meta.url);
  const observed = JSON.parse(readFileSync(file, 'utf8')) as Record<Exchange, { row: Record<string, unknown> }>;
  for (const venue of ['binance', 'bybit', 'okx'] as const) {
    const spec = await reader(venue, observed[venue].row);
    assert.deepEqual([spec.symbol, spec.kind, spec.settleAsset], [symbol, 'linear-perpetual', 'USDT']);
    assert.deepEqual([spec.contractSize, spec.quantityStep, spec.minQuantity, spec.minNotional],
      venue === 'okx' ? ['0.001', '1', '1', '0'] : ['1', '0.001', '0.001', '5']);
  }
});

test('XAU 合约缺少或错配单位、类型、状态、结算币或数量字段时拒绝', async () => {
  const changes = {
    binance: [{ baseAsset: 'CL' }, { baseAsset: undefined }, { status: 'SETTLING' }, { contractType: 'CURRENT_QUARTER' }, { marginAsset: 'USDC' }, { filters: [] }],
    bybit: [{ baseCoin: 'CL' }, { baseCoin: undefined }, { status: 'Settling' }, { contractType: 'InversePerpetual' }, { settleCoin: 'USDC' }, { lotSizeFilter: {} }],
    okx: [{ ctValCcy: 'CL' }, { ctValCcy: undefined }, { state: 'suspend' }, { ctType: 'inverse' }, { settleCcy: 'USDC' }, { ctVal: undefined }, { ctMult: undefined }],
  };
  for (const venue of ['binance', 'bybit', 'okx'] as const) {
    for (const change of changes[venue]) {
      await assert.rejects(reader(venue, { ...catalogs[venue], ...change }), { kind: 'read-failed' }, venue + ' ' + Object.keys(change));
    }
  }
});
