import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createPriceHistory } from '../src/crossex/price-history.ts';
import { crossExModule } from '../src/crossex/module.ts';
import type { CrossExService } from '../src/crossex/service.ts';
import type { PairConfig } from '../src/crossex/types.ts';

const minute = 60_000, to = Date.UTC(2026, 11, 30, 1);
const pair = (base = 'BTC'): PairConfig => ({
  id: 'chart', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_' + base + '_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_' + base + '_USDT', side: 'SHORT' },
});
const reverse = (p: PairConfig): PairConfig => ({ ...p, legA: p.legB, legB: p.legA });
const unsupported = { venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', side: 'LONG' } as const;
const oneLeg = (base = 'BTC'): PairConfig => ({ ...pair(base), legA: unsupported });

function feed() {
  const calls: URL[] = [];
  const flags = {
    at: to + 5000, listed: to - 60 * 24 * 60 * minute, invalid: false, missing: false,
    override: (_url: URL, _signal: AbortSignal): Response | undefined | Promise<Response | undefined> => undefined,
  };
  const history = createPriceHistory(async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    assert.equal(url.protocol, 'https:');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal && !init.signal.aborted);
    const override = await flags.override(url, init.signal);
    if (override) return override;
    const params = url.searchParams;
    const granularity = params.get('interval');
    const step = granularity === '1h' ? 60 * minute : Number(granularity?.replace('m', '')) * minute;
    if (url.host === 'api.gateio.ws') {
      assert.equal(new Headers(init.headers).get('X-Gate-Size-Decimal'), '1');
      if (url.pathname.endsWith('/contracts/BTC_USDT')) return Response.json({
        name: 'BTC_USDT', status: 'trading', type: 'direct', in_delisting: false, launch_time: flags.listed / 1000,
      });
      assert.equal(url.pathname, '/api/v4/futures/usdt/candlesticks');
      assert.equal(params.get('contract'), 'BTC_USDT');
      const end = (Number(params.get('to')) + 1) * 1000;
      const bar = (time: number, volume = '1') => ({ t: (time - step) / 1000, c: '23.12', v: volume });
      return Response.json([bar(end + step), bar(end), bar(end - step, '0'), bar(end - 2 * step)]);
    }
    assert.equal(url.host, 'fapi.binance.com');
    if (url.pathname.endsWith('/exchangeInfo')) return Response.json({
      symbols: ['BTC', 'ETH', '1000PEPE'].map(base => ({ symbol: base + 'USDT', pair: base + 'USDT',
        status: 'TRADING', baseAsset: base, quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL',
        onboardDate: flags.invalid ? null : flags.listed })),
    });
    assert.equal(url.pathname, '/fapi/v1/klines');
    const end = Number(params.get('endTime')) + 1, start = Number(params.get('startTime'));
    assert.equal((end - start) / step, Number(params.get('limit')));
    const price = params.get('symbol') === '1000PEPEUSDT' ? '0.01021' : params.get('symbol') === 'ETHUSDT' ? '888' : '24';
    const bar = (time: number, volume = '1') => [time - step, '0', '0', '0', price, volume, time - 1];
    return Response.json([bar(start), bar(start + step), bar(end - step, '0'), bar(end, flags.missing ? '0' : '1'), bar(end + step)]);
  }, () => flags.at);
  const klines = () => calls.filter(url => url.pathname.endsWith('/klines')).map(url => url.searchParams);
  return { history, calls, flags, klines };
}

test('AAVE 跨币按相同窗口读取两份永续和独立现货，交易方向与缓存不能互相污染', async () => {
  const { history, flags, calls } = feed();
  const config: PairConfig = {
    ...pair('AAVE'), legA: { venue: 'OKX', symbol: 'OKX_FUTURE_AAVE_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_AAVE_USDC', side: 'SHORT' },
  };
  const bnFx = 'api.binance.com';
  let badFx = false;
  flags.override = url => {
    const spot = url.host === bnFx;
    if (url.host === 'www.okx.com') {
      assert.equal(url.searchParams.get('instId'), 'AAVE-USDT-SWAP');
      if (url.pathname.endsWith('/instruments')) return Response.json({ code: '0', data: [{
        instId: 'AAVE-USDT-SWAP', state: 'live', instType: 'SWAP', ctType: 'linear',
        ctValCcy: 'AAVE', settleCcy: 'USDT', listTime: String(flags.listed),
      }] });
      const end = Number(url.searchParams.get('after'));
      return Response.json({ code: '0', data: [[String(end - minute), '', '', '', '92', '1', '', '', '1']] });
    }
    const symbol = spot ? 'USDCUSDT' : 'AAVEUSDC';
    if (url.pathname.endsWith('/exchangeInfo')) return Response.json({ symbols: [spot
      ? { symbol, status: 'TRADING', baseAsset: 'USDC', quoteAsset: badFx ? 'USD' : 'USDT', isSpotTradingAllowed: true }
      : { symbol, pair: symbol, status: 'TRADING', baseAsset: 'AAVE', quoteAsset: 'USDC',
        marginAsset: 'USDC', contractType: 'PERPETUAL', onboardDate: flags.listed }] });
    assert.equal(url.searchParams.get('symbol'), symbol);
    const end = Number(url.searchParams.get('endTime')) + 1;
    const bar = (time: number, volume: string) => [time - minute, '', '', '', spot ? '1.002' : '92', volume, time - 1];
    return Response.json([bar(end, '1'), bar(end - minute, '0'), bar(end + minute, '1')]);
  };
  const [result, back] = await Promise.all([history.read(config, 240), history.read(reverse(config), 240)]);
  assert.equal(calls.length, 6);
  const spotCalls = calls.filter(url => url.host === bnFx);
  assert.equal(spotCalls[0].href, 'https://api.binance.com/api/v3/exchangeInfo?symbol=USDCUSDT');
  assert.equal(spotCalls[1].pathname, '/api/v3/klines');
  for (const url of calls.filter(url => url.pathname.endsWith('/klines'))) {
    assert.equal(url.searchParams.get('interval'), '1m');
    assert.equal(url.searchParams.get('limit'), '240');
    assert.equal(Number(url.searchParams.get('startTime')), result.from);
    assert.equal(Number(url.searchParams.get('endTime')), result.to - 1);
  }
  assert.deepEqual(result.a.points, [{ time: to, close: 92 }]);
  assert.deepEqual(result.b.points, result.a.points);
  assert.deepEqual(result.fx, { symbol: 'BINANCE_SPOT_USDC_USDT', points: [{ time: to, close: 1.002 }] });
  assert.deepEqual(back, { ...result, a: result.b, b: result.a });
  assert.equal((await history.read({ ...config, ratioMode: 'notional' }, 240)).fx, undefined);
  badFx = true;
  flags.at += minute;
  const failed = await history.read(config, 240);
  assert.match(failed.fx!.error!, /现货市场/);
  assert.deepEqual(failed.fx!.points, []);
  assert.equal(failed.a.points.at(-1)?.time, to + minute);
  assert.equal(failed.b.points.at(-1)?.time, to + minute);
  badFx = false;
  flags.at += 10_000;
  assert.equal((await history.read(config, 240)).fx?.points.at(-1)?.time, to + minute);
  assert.equal(Number(calls.at(-1)!.searchParams.get('limit')), 240);
});

test('按需查两所历史成交，反向共享原生合约、窗口只补左右边界且保留断点', async () => {
  const { history, calls, flags, klines } = feed();
  assert.equal(calls.length, 0);
  const [normal, back] = await Promise.all([history.read(pair(), 15), history.read(reverse(pair()), 15)]);
  assert.equal(calls.length, 4);
  assert.deepEqual({ ...normal, a: normal.b, b: normal.a }, back);
  assert.equal(normal.at, flags.at);
  assert.equal(normal.intervalMs, minute);
  assert.equal(normal.to, to);
  assert.equal(normal.from, to - 15 * minute);
  assert.deepEqual(normal.a.points, [{ time: to - 2 * minute, close: 23.12 }, { time: to, close: 23.12 }]);
  assert.deepEqual(normal.b.points, [{ time: to - 14 * minute, close: 24 }, { time: to, close: 24 }]);
  normal.b.points[0].close = 777;
  assert.deepEqual((await history.read(pair(), 15)).b, back.a);
  assert.equal(calls.length, 4);
  await history.read(pair(), 240);
  const [, left] = klines();
  assert.equal(Number(left.get('startTime')), to - 240 * minute);
  assert.equal(Number(left.get('endTime')), to - 15 * minute - 1);
  await history.read(pair(), 60);
  assert.equal(calls.length, 6);
  flags.at += minute;
  const next = await history.read(pair(), 15);
  const tail = klines().at(-1)!;
  assert.equal(Number(tail.get('startTime')), to);
  assert.equal(Number(tail.get('endTime')), to + minute - 1);
  assert.deepEqual(next.b.points.map(x => x.time), [to, to + minute]);
  const later = await history.read(pair(), 1440);
  assert.equal(later.intervalMs, 5 * minute);
  assert.equal(klines().at(-1)!.get('interval'), '5m');
  await history.read(pair(), 15);
  assert.equal(klines().length, 4);
});

test('切换标的与上市代次不串缓存，未核实新上市时间时撤下旧记录并退避', async () => {
  const { history, calls, flags, klines } = feed();
  const pepe = await history.read(oneLeg('1000PEPE'), 15);
  assert.equal(pepe.b.points.at(-1)?.close, 0.01021);
  assert.match(pepe.a.error!, /不支持/);
  const eth = await history.read(oneLeg('ETH'), 15);
  assert.equal(eth.b.points.at(-1)?.close, 888);
  assert.equal(eth.b.symbol, 'BINANCE_FUTURE_ETH_USDT');
  flags.at += minute;
  flags.listed = to - 3 * minute + 2000;
  const relisted = await history.read(oneLeg('ETH'), 15);
  assert.equal(Number(klines().at(-1)!.get('startTime')), to - 2 * minute);
  assert.deepEqual(relisted.b.points.map(x => x.time), [to - minute, to + minute]);
  flags.at += minute;
  flags.invalid = true;
  const failed = await history.read(oneLeg('ETH'), 15);
  assert.match(failed.b.error!, /上市/);
  assert.deepEqual(failed.b.points, []);
  const n = calls.length;
  assert.deepEqual(await history.read(oneLeg('ETH'), 15), failed);
  assert.equal(calls.length, n);
  flags.at += 10_000;
  flags.invalid = false;
  await history.read(oneLeg('ETH'), 15);
  assert.equal(Number(klines().at(-1)!.get('startTime')), to - 2 * minute);
});

test('最新成交迟到时不补值，退避后只读缺失尾段', async () => {
  const { history, flags, klines } = feed();
  flags.missing = true;
  const sparse = await history.read(oneLeg(), 15);
  assert.deepEqual(sparse.b.points, [{ time: to - 14 * minute, close: 24 }]);
  await history.read(oneLeg(), 15);
  assert.equal(klines().length, 1);
  flags.at += 16_000;
  flags.missing = false;
  const updated = await history.read(oneLeg(), 15);
  assert.equal(klines().at(-1)!.get('limit'), '1');
  assert.equal(updated.b.points.at(-1)?.time, to);
});

test('上游 429 按主机退避，行情故障隔离且拒绝过期正文和超长响应', async () => {
  const { history, calls, flags } = feed();
  flags.override = url => url.host === 'fapi.binance.com' ? new Response('sensitive detail', {
    status: 429, headers: { 'retry-after': '120' },
  }) : undefined;
  const result = await history.read(pair(), 15);
  assert.match(result.b.error!, /限流/);
  assert.ok(result.a.points.length);
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  flags.at += minute;
  assert.match((await history.read(oneLeg('ETH'), 15)).b.error!, /限流/);
  assert.equal(calls.filter(url => url.host === 'fapi.binance.com').length, 1);
  flags.at += 2 * minute;
  flags.override = url => url.pathname.endsWith('/klines') ? Response.json([], { headers: { age: '30' } }) : undefined;
  const stale = await history.read(oneLeg(), 15);
  assert.match(stale.b.error!, /过期/);
  assert.deepEqual(stale.b.points, []);
  flags.at += minute;
  flags.override = url => url.pathname.endsWith('/klines') ? Response.json([], {
    headers: { 'content-length': '99999999' },
  }) : undefined;
  assert.match((await history.read(oneLeg(), 15)).b.error!, /无效/);
});

test('并发查看共享在途读取，取消单个用户不影响其他用户，最后离开立即中止且可重试', async () => {
  const { history, flags, calls } = feed();
  let started!: (signal: AbortSignal) => void;
  const start = new Promise<AbortSignal>(resolve => { started = resolve; });
  flags.override = (_url, signal) => { started(signal); return new Promise(() => {}); };
  const first = new AbortController(), last = new AbortController();
  const a = history.read(oneLeg(), 15, first.signal), b = history.read(oneLeg(), 15, last.signal);
  const inFlight = await start;
  assert.equal(calls.length, 1);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(inFlight.aborted, false);
  last.abort();
  await assert.rejects(b, { name: 'AbortError' });
  assert.equal(inFlight.aborted, true);
  await assert.rejects(history.read(oneLeg(), 15, first.signal), { name: 'AbortError' });
  flags.override = () => undefined;
  assert.equal((await history.read(oneLeg(), 15)).b.points.at(-1)?.close, 24);
});

test('隔离阻塞行情并限制并发，无响应时有界超时释放', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { history, flags } = feed();
  flags.override = () => new Promise(() => {});
  const pending = ['BTC', 'ETH', 'SOL', 'SUI', 'DOGE', 'XRP'].map(base => history.read(oneLeg(base), 15));
  await setImmediate();
  assert.match((await history.read(oneLeg('ADA'), 15)).b.error!, /繁忙/);
  t.mock.timers.tick(8100);
  for (const chart of await Promise.all(pending)) assert.match(chart.b.error!, /超时/);
});

test('同名 Lighter 更换市场编号后即使创建时间不变也不拼接上一份历史', async t => {
  let tick = 0, at = to + 10_000, market = 1;
  t.mock.method(performance, 'now', () => tick += 200);
  const config: PairConfig = { ...oneLeg(), legB: { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_BTC_USDC', side: 'SHORT' } };
  const history = createPriceHistory(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/orderBookDetails')) return Response.json({ code: 200, order_book_details: [{
      symbol: 'BTC', market_type: 'perp', status: 'active', market_id: market, market_deployer: 'lighter',
      is_frozen: false, quote_asset_id: 0, multiplier: 1, quote_multiplier: 1, created_at: String(to - 100 * minute),
    }] });
    assert.equal(url.searchParams.get('market_id'), String(market));
    assert.equal(url.searchParams.get('count_back'), '15');
    const end = Number(url.searchParams.get('end_timestamp'));
    return Response.json({ code: 200, r: '1m', c: [{ t: end - minute, v: 1, c: market }] });
  }, () => at);
  assert.deepEqual((await history.read(config, 15)).b.points, [{ time: to, close: 1 }]);
  market++;
  at += minute;
  assert.deepEqual((await history.read(config, 15)).b.points, [{ time: to + minute, close: 2 }]);
});

test('有限缓存淘汰最久未访问的合约，重新访问须再次核实并读取', async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick += 200);
  const { history, calls, klines } = feed();
  await history.read(oneLeg(), 15);
  for (let i = 0; i < 48; i++) await history.read(oneLeg('UNKNOWN' + i), 15);
  assert.equal(calls.length, 50);
  assert.equal((await history.read(oneLeg(), 15)).b.points.at(-1)?.close, 24);
  assert.equal(calls.length, 52);
  assert.equal(klines().length, 2);
});

test('历史行情路由校验登录、固定窗口和两腿，传递取消信号并隔离上游错误', async () => {
  const controller = new AbortController();
  const seen: Array<[string, number, AbortSignal | undefined]> = [];
  const route = crossExModule({} as CrossExService, undefined, undefined, {
    async read(config, minutes, signal) {
      seen.push([config.legB.symbol, minutes, signal]);
      throw new Error('internal diagnostic');
    },
  }).http!.routes.find(r => r.path === '/api/crossex/price-history')!;
  const run = async (query: string, token = false) => route.handle({
    ...(token ? { access: 'read-token' as const } : { access: 'session' as const, sessionId: 'mock' }),
    url: new URL('http://localhost/api/crossex/price-history?' + query),
    method: 'GET', params: [], signal: controller.signal, guardReply() {}, async readJson() {},
  });
  const valid = 'pair=' + encodeURIComponent(JSON.stringify(pair())) + '&minutes=60';
  await assert.rejects(run(valid, true), { status: 403 });
  for (const bad of [valid + '&minutes=15', valid + '0', valid + '&to=1', 'minutes=60', 'pair=bad&minutes=60',
    'pair=' + 'x'.repeat(1025) + '&minutes=60', valid.replace('GATE_FUTURE_BTC', 'GATE_FUTURE_../x')]) {
    await assert.rejects(run(bad), { status: 400 });
  }
  assert.equal(seen.length, 0);
  await assert.rejects(run(valid), { status: 503, message: '历史行情暂不可用，请稍后重试' });
  assert.deepEqual(seen, [[pair().legB.symbol, 60, controller.signal]]);
  controller.abort();
  await assert.rejects(run(valid), { status: 504 });
  assert.equal(seen.length, 2);
});
