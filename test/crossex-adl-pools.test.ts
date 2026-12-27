import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdlPools, parseGateDepth, parseGateHistory, parseGateTickers, samePool, type AdlPools } from '../src/crossex/adl-pools.ts';
import { crossExModule } from '../src/crossex/module.ts';
import type { CrossExService } from '../src/crossex/service.ts';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const TODAY = Math.floor(NOW / DAY) * DAY;
const GATE_KORU = 'GATE_FUTURE_KORU_USDT', BINANCE_KORU = 'BINANCE_FUTURE_KORU_USDT';
const days = (...amounts: number[]) => amounts.map((b, i) => ({ t: (TODAY - i * DAY) / 1000, b }));
const ticker = (contract: string, total_size: string, extra = {}) =>
  ({ contract, total_size, quanto_multiplier: '10', mark_price: '5', change_percentage: '-1.5', ...extra });

type Reply = unknown | (() => unknown);
function fixture(overrides: Record<string, Reply> = {}, clock = { now: NOW }) {
  const calls: string[] = [];
  const replies: Record<string, Reply> = {
    '/insurance/KORU_USDT': days(143, 142, 141, 140, 139, 138, 137, 130),
    '/insurance/SOXL_USDT': days(143, 142, 141, 140, 139),
    '/insurance/BTC_USDT': days(900, 890, 880, 870, 860),
    '/usdt/tickers': [ticker('KORU_USDT', '200'), ticker('SOXL_USDT', '6000'), ticker('BTC_USDT', '90000')],
    '/contract_stats': [{ long_liq_usd: 10, short_liq_usd: 1 }, { long_liq_usd: 5, short_liq_usd: 2 }],
    '/order_book': { bids: [{ p: '5', s: 10 }, { p: '4', s: 99 }], asks: [{ p: '5.05', s: 20 }, { p: '6', s: 99 }] },
    '/insuranceBalance': { symbols: ['KORUUSDT', 'BTCUSDT'], assets: [{ asset: 'USDT', marginBalance: '316000000', updateTime: NOW }] },
    '/openInterest': { openInterest: '100' },
    '/premiumIndex': { markPrice: '5' },
    '/symbolAdlRisk': { adlRisk: 'LOW', updateTime: NOW },
    '/insurance-fund': { code: '0', data: [{ details: [{ ccy: 'USDT', ts: String(NOW), balance: '478000' }, { ccy: 'USDT', ts: String(NOW - 8 * DAY), balance: '470000' }] }] },
    '/open-interest': { code: '0', data: [{ oiUsd: '8700000' }] },
    '/adlAlert': { retCode: 0, result: { updatedTime: String(NOW), list: [{ symbol: 'KORUUSDT', coin: 'USDT', balance: '4940000', pnlRatio: '-0.1', insurancePnlRatio: '-0.3' }] } },
    '/market/tickers': { retCode: 0, result: { list: [{ symbol: 'KORUUSDT', openInterestValue: '6800000' }] } },
    ...overrides,
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const key = Object.keys(replies).find(k => url.includes(k));
    if (!key) return new Response('', { status: 404 });
    const value = replies[key];
    const body = typeof value === 'function' ? (value as () => unknown)() : value;
    return body instanceof Response ? body : Response.json(body);
  }) as typeof fetch;
  return { calls, clock, pools: createAdlPools({ fetchImpl, now: () => clock.now, paceMs: 0 }) };
}

async function settled(pools: AdlPools, symbol = GATE_KORU) {
  for (let i = 0; i < 100; i++) {
    const [pool] = (await pools.read([symbol])).pools;
    if (pool!.grouping !== 'scanning') return pool!;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('分组核对未结束');
}

test('同池判定要求至少 3 个共同日期且逐日相等，空池和天数不足时无法判断', () => {
  const target = parseGateHistory(days(5, 4, 3, 2));
  assert.equal(samePool(target, parseGateHistory(days(5, 4, 3))), true);
  assert.equal(samePool(target, parseGateHistory(days(5, 4))), null);
  assert.equal(samePool(target, parseGateHistory(days(5, 9))), false);
  assert.equal(samePool(target, parseGateHistory(days(5, 4, 3.01))), false);
  assert.equal(samePool(parseGateHistory(days(0, 0, 0)), parseGateHistory(days(0, 0, 0))), null);
});

test('Gate 持仓按单边折算，坏行不影响其他合约，深度只计 1% 以内', () => {
  const { rows, skipped } = parseGateTickers([
    ticker('KORU_USDT', '200'), ticker('BAD_USDT', 'x'), ticker('NEW_USDT', '2', { change_percentage: 'n/a' }), ticker('FLAT_USDT', '2', { change_percentage: 0 }),
  ]);
  assert.equal(rows.get('FLAT_USDT')!.change, 0);
  assert.equal(rows.get('KORU_USDT')!.notional, 5000);
  assert.equal(rows.get('NEW_USDT')!.change, null);
  assert.deepEqual(skipped, ['BAD_USDT']);
  const book = { bids: [{ p: '100', s: 1 }, { p: '99', s: 2 }, { p: '98', s: 50 }], asks: [{ p: '101', s: 1 }] };
  assert.deepEqual(parseGateDepth(book, 10), { bid: 2980, ask: 1010, capped: true });
  assert.throws(() => parseGateDepth({ bids: [], asks: [] }, 1));
});

test('Gate 先返回单合约容量，分组核对完成后给出同池持仓与主要合约', async t => {
  const f = fixture();
  t.after(() => f.pools.stop());
  const [early] = (await f.pools.read([GATE_KORU])).pools;
  assert.equal(early!.balance!.amount, 143);
  assert.equal(early!.balance!.past!.amount, 130);
  assert.equal(early!.grouping, 'scanning');
  assert.equal(early!.group, undefined);
  const pool = await settled(f.pools);
  assert.deepEqual(pool.group, { count: 2, notional: 155000, unchecked: 0, checkedAt: NOW });
  assert.equal(pool.contractNotional, 5000);
  assert.deepEqual(pool.contracts!.map(c => c.contract), ['SOXL_USDT', 'KORU_USDT']);
  assert.deepEqual(pool.contracts![0]!.liquidated24h, { long: 15, short: 3 });
  assert.deepEqual(pool.contracts![0]!.depth1pct, { bid: 500, ask: 1010, capped: false });
  const before = f.calls.length;
  await Promise.all([f.pools.read([GATE_KORU]), f.pools.read([GATE_KORU])]);
  assert.equal(f.calls.length, before);
});

test('Gate 分组遇限频立即停止，10 分钟内不重试，之后恢复', async t => {
  let limited = true;
  const f = fixture({ '/insurance/SOXL_USDT': () => limited ? new Response('', { status: 429 }) : days(143, 142, 141, 140, 139) });
  t.after(() => f.pools.stop());
  assert.equal((await settled(f.pools)).grouping, 'failed');
  const tries = () => f.calls.filter(u => u.includes('/insurance/SOXL_USDT')).length;
  assert.equal(tries(), 1);
  f.clock.now += 9 * 60_000;
  assert.equal((await settled(f.pools)).grouping, 'failed');
  assert.equal(tries(), 1);
  limited = false;
  f.clock.now += 2 * 60_000;
  assert.equal((await settled(f.pools)).group!.count, 2);
});

test('少量合约核对失败时计入未核对数', async t => {
  const many = Array.from({ length: 20 }, (_, i) => ticker('C' + i + '_USDT', '2'));
  const f = fixture({
    '/usdt/tickers': [ticker('KORU_USDT', '200'), ...many],
    ...Object.fromEntries(many.map(m => ['/insurance/' + m.contract, days(1, 2, 3)])),
    '/insurance/C7_USDT': () => new Response('', { status: 500 }),
  });
  t.after(() => f.pools.stop());
  const pool = await settled(f.pools);
  assert.equal(pool.group!.count, 1);
  assert.equal(pool.group!.unchecked, 1);
});

test('同池合约的持仓数据无效时计入未核对数，其他池的不计', async t => {
  const f = fixture({ '/usdt/tickers': [ticker('KORU_USDT', '200'), ticker('SOXL_USDT', 'x'), ticker('BTC_USDT', 'x')] });
  t.after(() => f.pools.stop());
  const { group } = await settled(f.pools);
  assert.equal(group!.count, 1);
  assert.equal(group!.unchecked, 1);
});

test('新上市合约历史不足 3 天且余额相同时计入未核对数', async t => {
  const f = fixture({ '/insurance/SOXL_USDT': days(143, 142) });
  t.after(() => f.pools.stop());
  const { group } = await settled(f.pools);
  assert.equal(group!.count, 1);
  assert.equal(group!.unchecked, 1);
});

test('失败超过一成判为核对失败，重新核对失败时沿用 2 天内的结果', async t => {
  let broken = false;
  const f = fixture({ '/insurance/BTC_USDT': () => broken ? new Response('', { status: 500 }) : days(900, 890, 880, 870, 860) });
  t.after(() => f.pools.stop());
  assert.equal((await settled(f.pools)).group!.checkedAt, NOW);
  broken = true;
  f.clock.now += DAY + 1;
  const calls = f.calls.length;
  await settled(f.pools);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(f.calls.slice(calls).some(u => u.includes('/insurance/BTC_USDT')));
  assert.equal((await settled(f.pools)).group!.checkedAt, NOW);
  f.clock.now += DAY;
  await settled(f.pools);
  await new Promise(resolve => setTimeout(resolve, 20));
  const expired = await settled(f.pools);
  assert.equal(expired.grouping, 'failed');
  assert.equal(expired.group, undefined);
});

test('停服后中断核对，不再发出请求', async () => {
  const seen: string[] = [];
  const slow = createAdlPools({ now: () => NOW, paceMs: 1000, fetchImpl: (async (input: string) => {
    seen.push(input);
    return Response.json(input.includes('/tickers') ? [ticker('KORU_USDT', '2'), ticker('A_USDT', '2'), ticker('B_USDT', '2')] : days(3, 2, 1));
  }) as typeof fetch });
  await slow.read([GATE_KORU]);
  slow.stop();
  const calls = seen.length;
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(seen.length, calls);
  assert.equal((await slow.read([GATE_KORU])).pools[0]!.grouping, 'failed');
});

test('Binance、OKX、Bybit 读取各自公布的容量与触发信息，单项失败不影响其余', async t => {
  const f = fixture({ '/symbolAdlRisk': () => new Response('', { status: 500 }), '/open-interest': { code: '1', data: [] } });
  t.after(() => f.pools.stop());
  const { pools } = await f.pools.read([BINANCE_KORU, 'OKX_FUTURE_KORU_USDT', 'BYBIT_FUTURE_KORU_USDT', 'HYPERLIQUID_FUTURE_KORU_USDC']);
  assert.equal(pools[0]!.balance!.amount, 316000000);
  assert.equal(pools[0]!.sharedBy, 2);
  assert.equal(pools[0]!.contractNotional, 500);
  assert.equal(pools[0]!.rating, undefined);
  assert.equal(pools[1]!.balance!.past!.amount, 470000);
  assert.equal(pools[1]!.contractNotional, null);
  assert.deepEqual(pools[2]!.drawdown, { ratio: -0.1, trigger: -0.3, at: NOW });
  assert.equal(pools[3]!.supported, false);
});

test('读取全部失败时返回空值而不是旧值或零', async t => {
  const f = fixture({ '/insuranceBalance': { symbols: ['OTHERUSDT'], assets: [] }, '/openInterest': {} });
  t.after(() => f.pools.stop());
  const [pool] = (await f.pools.read([BINANCE_KORU])).pools;
  assert.equal(pool!.balance, null);
  assert.equal(pool!.contractNotional, null);
  assert.equal(pool!.sharedBy, undefined);
});

test('模块停止时一并停止池子读取', () => {
  let stopped = 0;
  const service = { run() {}, busy: () => false, beginStop() { stopped++; } } as unknown as CrossExService;
  const pools: AdlPools = { async read() { return { at: NOW, pools: [] }; }, stop() { stopped++; } };
  crossExModule(service, undefined, pools).beginStop!();
  assert.equal(stopped, 2);
});

test('接口限页面会话，校验并去重合约代码', async () => {
  const seen: string[][] = [];
  const pools: AdlPools = { async read(symbols) { seen.push(symbols); return { at: NOW, pools: [] }; }, stop() {} };
  const route = crossExModule({} as CrossExService, undefined, pools).http!.routes.find(r => r.path === '/api/crossex/adl-pools')!;
  const call = async (symbols: string, access = 'session') => route.handle({
    access, url: new URL('http://x/api/crossex/adl-pools?symbols=' + symbols),
  } as unknown as Parameters<typeof route.handle>[0]);
  await call([GATE_KORU, GATE_KORU, BINANCE_KORU].join(','));
  assert.deepEqual(seen, [[GATE_KORU, BINANCE_KORU]]);
  await assert.rejects(call(GATE_KORU, 'token'), { status: 403 });
  await assert.rejects(call(''), { status: 400 });
  await assert.rejects(call('GATE_FUTURE_../x_USDT'), { status: 400 });
  await assert.rejects(call(['A', 'B', 'C', 'D', 'E'].map(b => 'GATE_FUTURE_' + b + '_USDT').join(',')), { status: 400 });
  assert.equal(seen.length, 1);
});

test('P2-9 Gate /futures/ 请求携带 X-Gate-Size-Decimal: 1 解析小数张盘口深度，分组限速统一使用注入的 now()', async t => {
  const seenHeaders: Array<[string, string | null]> = [];
  let virtualNow = NOW + 500_000_000; // 远大于真实 Date.now()，若混用 Date.now() 会触发长时间 sleep 超时
  const pools = createAdlPools({
    now: () => virtualNow,
    paceMs: 1,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const dec = new Headers(init?.headers).get('X-Gate-Size-Decimal');
      seenHeaders.push([url, dec]);
      virtualNow += 2;
      if (url.includes('/usdt/tickers')) {
        return Response.json([
          { contract: 'BTW_USDT', total_size: dec === '1' ? '2.8' : '2', quanto_multiplier: '100', mark_price: '2.5', change_percentage: '1' },
          { contract: 'A_USDT', total_size: '2', quanto_multiplier: '10', mark_price: '5', change_percentage: '0' },
        ]);
      }
      if (url.includes('/insurance/')) return Response.json(days(50, 49, 48, 47, 46));
      if (url.includes('/contract_stats')) return Response.json([{ long_liq_usd: 1, short_liq_usd: 2 }]);
      if (url.includes('/order_book')) {
        const s = dec === '1' ? '0.2' : '0';
        return Response.json({ bids: [{ p: '2.5', s }], asks: [{ p: '2.51', s: dec === '1' ? '0.4' : '0' }] });
      }
      if (url.includes('/insuranceBalance')) {
        return Response.json({ symbols: ['BTWUSDT'], assets: [{ asset: 'USDT', marginBalance: '1000', updateTime: virtualNow }] });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch,
  });
  t.after(() => pools.stop());

  const pool = await settled(pools, 'GATE_FUTURE_BTW_USDT');
  // total_size 2.8 / 2 * 100 * 2.5 = 350；盘口 0.2 * 100 * 2.5 = 50, 0.4 * 100 * 2.51 = 100.4
  assert.equal(pool.contractNotional, 350);
  const btw = pool.contracts!.find(c => c.contract === 'BTW_USDT')!;
  assert.deepEqual(btw.depth1pct, { bid: 50, ask: 100.4, capped: true });

  await pools.read(['BINANCE_FUTURE_BTW_USDT']);
  for (const [url, dec] of seenHeaders) {
    if (url.includes('gateio.ws/api/v4/futures/')) {
      assert.equal(dec, '1', `${url} 须携带 X-Gate-Size-Decimal: 1`);
    } else {
      assert.equal(dec, null, `${url} 非 Gate 请求不应携带 X-Gate-Size-Decimal`);
    }
  }
});