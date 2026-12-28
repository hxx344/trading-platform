import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { NATIVE_SYMBOLS } from '../src/live/native-symbols.ts';
import { NATIVE_FUNDING_MAX_PAIRS } from '../src/native-contracts.ts';
import { createNativeSpreadFunding } from '../src/native-spread/funding.ts';
import type { PerpetualQuoteSnapshot } from '../src/native-spread/details.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const HOUR = 3_600_000;
const close = (actual: number | null, expected: number) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-12, `${actual} ≠ ${expected}`);

function venues(start: number, overrides: { fail?: Set<string>; onRequest?: (host: string) => Promise<void> } = {}) {
  const calls: string[] = [];
  const publicFetch = async (url: string) => {
    const u = new URL(url);
    calls.push(`${u.hostname}${u.pathname}`);
    await overrides.onRequest?.(u.hostname);
    if (overrides.fail?.has(u.hostname)) return json({}, 500);
    const symbol = u.searchParams.get('symbol') ?? u.searchParams.get('instId')!;
    if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol, lastFundingRate: '0.0001', nextFundingTime: start + HOUR });
    if (u.pathname === '/fapi/v1/fundingInfo') return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 4 }]);
    if (u.pathname === '/v5/market/tickers') return json({ retCode: 0, result: { list: [{ symbol, fundingRate: '0.00005', fundingIntervalHour: '8', nextFundingTime: String(start + 2 * HOUR) }] } });
    if (u.pathname === '/api/v5/public/funding-rate') return json({ code: '0', data: [{ instId: symbol, fundingRate: '0.0003', fundingTime: String(start + HOUR), nextFundingTime: String(start + 9 * HOUR) }] });
    return json({}, 404);
  };
  const variationalFetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    calls.push(`var${u.pathname}?${u.searchParams.get('instrument_type')}`);
    assert.equal(new Headers(init.headers).get('cookie'), null);
    if (overrides.fail?.has('variational')) return json({}, 500);
    return json({ predicted_funding_rate: 0.0876, funding_interval_s: 3600, next_funding_time: start + HOUR });
  };
  return { calls, publicFetch: publicFetch as never, variationalFetch: variationalFetch as never };
}

test('资金费差按空腿减多腿计算，结果按腿缓存', async () => {
  let now = Date.UTC(2026, 11, 6);
  const fake = venues(now);
  const read = createNativeSpreadFunding({ fetchImpl: fake.publicFetch, variationalFetch: fake.variationalFetch, now: () => now });
  const view = await read({ pairs: 'btcusdt:binance:variational,BTCUSDT:bybit:okx' });
  assert.equal(view.fetchedAt, now);
  const [first, second] = view.pairs;
  assert.deepEqual([first!.symbol, first!.longVenue, first!.shortVenue], ['BTCUSDT', 'binance', 'variational']);
  // Binance settles BTCUSDT every 4 hours here: 0.01% per period is 0.02% per 8 hours.
  close(first!.long.rate8h, 0.0002);
  assert.equal(first!.long.intervalHours, 4);
  assert.equal(first!.long.source, 'rest');
  close(first!.short.rate8h, 0.00008);
  close(first!.short.annualized, 0.0876);
  close(first!.net8h, -0.00012);
  close(first!.netAnnualized, 0.0876 - 0.219);
  assert.equal(first!.direction, 'pay');
  close(second!.long.rate8h, 0.00005);
  close(second!.short.rate8h, 0.0003);
  assert.equal(second!.short.intervalHours, 8);
  assert.equal(second!.short.nextAt, now + HOUR);
  close(second!.net8h, 0.00025);
  assert.equal(second!.direction, 'earn');
  assert.ok(fake.calls.includes('var/api/funding/v2?perpetual_future'));

  const count = fake.calls.length;
  await read({ pairs: 'BTCUSDT:okx:bybit' });
  assert.equal(fake.calls.length, count, '有效期内不重读');
  now += 46_000;
  await read({ pairs: 'BTCUSDT:binance:bybit' });
  assert.deepEqual(fake.calls.slice(count).sort(), ['api.bybit.com/v5/market/tickers', 'fapi.binance.com/fapi/v1/premiumIndex']);
});

test('行情监控的资金费新鲜时不再请求交易所，过期后回到公开接口', async () => {
  let now = Date.UTC(2026, 11, 6);
  const fake = venues(now);
  const quote: PerpetualQuoteSnapshot = {
    exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', bid: 1, ask: 1, mark: 1,
    fundingRate: 0.0004, fundingIntervalHours: 8, nextFundingAt: now + HOUR, receivedAt: now, fundingAt: now,
  };
  const read = createNativeSpreadFunding({ fetchImpl: fake.publicFetch, variationalFetch: fake.variationalFetch, perpetualQuotes: () => [quote], now: () => now });
  const fresh = (await read({ pairs: 'ETHUSDT:binance:bybit' })).pairs[0]!;
  assert.equal(fresh.long.source, 'monitor');
  close(fresh.long.rate8h, 0.0004);
  close(fresh.net8h, 0.00005 - 0.0004);
  assert.deepEqual(fake.calls, ['api.bybit.com/v5/market/tickers']);
  now += 121_000;
  const stale = (await read({ pairs: 'ETHUSDT:binance:bybit' })).pairs[0]!;
  assert.equal(stale.long.source, 'rest');
  assert.equal(stale.long.intervalHours, 8, '不在 fundingInfo 里的合约按 8 小时');
});

test('单腿读取失败只留空该腿，不缓存失败；Variational 失败回退统计快照', async () => {
  const now = Date.UTC(2026, 11, 6);
  const fail = new Set(['api.bybit.com', 'variational']);
  const fake = venues(now, { fail });
  const listing = { category: 'equity', contractType: 'perpetual', fundingAnnualized: 0.0438, fundingIntervalS: 3600 };
  let fetchedAt = now;
  const read = createNativeSpreadFunding({
    fetchImpl: fake.publicFetch, variationalFetch: fake.variationalFetch, now: () => now,
    varScreenerDetail: base => base === 'AAPL' ? { listing, fetchedAt } as never : null,
  });
  const view = await read({ pairs: 'BTCUSDT:binance:bybit,AAPLUSDT:variational:binance,BTCUSDT:variational:binance' });
  const [cex, equity, crypto] = view.pairs;
  assert.equal(cex!.short.rate, null);
  assert.equal(cex!.net8h, null);
  assert.equal(cex!.direction, null);
  close(cex!.long.rate8h, 0.0002);
  assert.equal(equity!.long.source, 'stats');
  close(equity!.long.annualized, 0.0438);
  assert.ok(fake.calls.includes('var/api/funding/v2?perpetual_rwa_future'));
  assert.equal(crypto!.long.rate, null);
  // A snapshot older than ten minutes is not shown as the current rate.
  fetchedAt = now - 10 * 60_000 - 1;
  assert.equal((await read({ pairs: 'AAPLUSDT:variational:binance' })).pairs[0]!.long.rate, null);
  fail.clear();
  const retry = (await read({ pairs: 'BTCUSDT:binance:bybit' })).pairs[0]!;
  close(retry.net8h, 0.00005 - 0.0002);
});

test('缓存和未更新的监控值不能跨结算复用，也不能用同标的另一合约补足', async () => {
  const start = Date.UTC(2026, 11, 6);
  let now = start;
  const fake = venues(start);
  const quote: PerpetualQuoteSnapshot = {
    exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', bid: 1, ask: 1, mark: 1,
    fundingRate: 0.0004, fundingIntervalHours: 8, nextFundingAt: start + 1000, receivedAt: start, fundingAt: start,
  };
  const read = createNativeSpreadFunding({ fetchImpl: fake.publicFetch, variationalFetch: fake.variationalFetch, perpetualQuotes: () => [quote], now: () => now });
  const pair = async () => (await read({ pairs: 'BTCUSDT:binance:bybit' })).pairs[0]!;
  assert.equal((await pair()).long.validUntil, start + 1000);
  now += 1000;
  quote.nextFundingAt = now + 8 * HOUR;
  assert.equal((await pair()).long.source, 'rest');
  now += 46_000;
  quote.fundingAt = now;
  quote.symbol = 'BTCUSDC';
  assert.equal((await pair()).long.source, 'rest');
  now = start + HOUR;
  assert.equal((await pair()).netAnnualized, null);
});

test('一次查询的对外读取并发不超过 6 个', async () => {
  let active = 0, peak = 0;
  const start = Date.UTC(2026, 11, 6);
  const fake = venues(start, { onRequest: async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; } });
  const read = createNativeSpreadFunding({ fetchImpl: fake.publicFetch, variationalFetch: fake.variationalFetch, now: () => start });
  const view = await read({ pairs: NATIVE_SYMBOLS.map(symbol => `${symbol}:bybit:okx`).join(',') });
  assert.equal(view.pairs.length, NATIVE_SYMBOLS.length);
  assert.ok(view.pairs.every(pair => pair.direction === 'earn'));
  assert.ok(peak > 1 && peak <= 6, `并发峰值 ${peak}`);
  // Binance legs share one fundingInfo download on top of their own premiumIndex reads.
  peak = 0;
  await read({ pairs: NATIVE_SYMBOLS.map(symbol => `${symbol}:binance:bybit`).join(',') });
  assert.equal(fake.calls.filter(call => call.endsWith('/fundingInfo')).length, 1);
  assert.ok(peak <= 7, `并发峰值 ${peak}`);
});

test('查询参数校验', async () => {
  const fake = venues(0);
  const read = createNativeSpreadFunding({ fetchImpl: fake.publicFetch, variationalFetch: fake.variationalFetch });
  const many = Array.from({ length: NATIVE_FUNDING_MAX_PAIRS + 1 }, () => 'BTCUSDT:binance:bybit').join(',');
  for (const input of [{}, { pairs: '' }, { pairs: 'BTCUSDT:binance' }, { pairs: 'BTCUSDT:binance:binance' }, { pairs: 'BTCUSDT:binance:kraken' },
    { pairs: 'BTC USDT!:binance:bybit' }, { pairs: 'BTCUSDT:binance:bybit,BTCUSDT:binance:bybit' }, { pairs: many }, { pairs: 'BTCUSDT:binance:bybit', extra: '1' }]) {
    await assert.rejects(read(input), ContractError, JSON.stringify(input).slice(0, 80));
  }
  assert.deepEqual(fake.calls, []);
});

test('P1-22 Binance fundingInfo 共享下载与首请求 signal 解耦：首请求中止既不取消共享下载，也不写入 30s 空表负缓存', async () => {
  const start = Date.UTC(2026, 11, 6);
  let infoCalls = 0;
  let releaseInfo!: () => void;
  let infoEntered!: () => void;
  const infoReady = new Promise<void>(resolve => { infoEntered = resolve; });
  const infoGate = new Promise<void>(resolve => { releaseInfo = resolve; });
  let infoSignalAborted = false;

  const publicFetch = async (url: string, init?: { signal?: AbortSignal }) => {
    const u = new URL(url);
    const symbol = u.searchParams.get('symbol') ?? u.searchParams.get('instId')!;
    if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol, lastFundingRate: '0.0001', nextFundingTime: start + HOUR });
    if (u.pathname === '/fapi/v1/fundingInfo') {
      infoCalls++;
      infoEntered();
      await infoGate;
      infoSignalAborted = Boolean(init?.signal?.aborted);
      return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 4 }]);
    }
    if (u.pathname === '/v5/market/tickers') return json({ retCode: 0, result: { list: [{ symbol, fundingRate: '0.00005', fundingIntervalHour: '8', nextFundingTime: String(start + 2 * HOUR) }] } });
    return json({}, 404);
  };
  const read = createNativeSpreadFunding({ fetchImpl: publicFetch as never, variationalFetch: (async () => json({})) as never, now: () => start });

  // 首请求 A 与并发请求 B 同时拉取；A 主动中止后，共享下载继续完成，B 与后续请求都拿到正确的 4h 周期而非 8h
  const acA = new AbortController();
  const acB = new AbortController();
  const reqA = read({ pairs: 'BTCUSDT:binance:bybit' }, acA.signal);
  await infoReady;
  const reqB = read({ pairs: 'BTCUSDT:binance:bybit' }, acB.signal);
  acA.abort();
  const resA = await reqA;
  assert.equal(resA.pairs[0]!.long.rate, null, '已中止的请求 A 不应写出假费率');
  releaseInfo();
  const resB = await reqB;
  assert.equal(infoSignalAborted, false, '首请求 A 中止不得传导取消共享 fundingInfo 下载');
  assert.equal(infoCalls, 1);
  assert.equal(resB.pairs[0]!.long.intervalHours, 4);
  close(resB.pairs[0]!.long.rate8h, 0.0002);

  // 超时失败也不得写入 30s 空表负缓存：下一次请求立即重拉并恢复 4h
  let now = start;
  let infoAttempt = 0;
  const timeoutFetch = async (url: string, init?: { signal?: AbortSignal }) => {
    const u = new URL(url);
    const symbol = u.searchParams.get('symbol')!;
    if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol, lastFundingRate: '0.0001', nextFundingTime: now + HOUR });
    if (u.pathname === '/fapi/v1/fundingInfo') {
      infoAttempt++;
      if (infoAttempt === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 1 }]);
    }
    if (u.pathname === '/v5/market/tickers') return json({ retCode: 0, result: { list: [{ symbol, fundingRate: '0.00005', fundingIntervalHour: '8', nextFundingTime: String(now + 2 * HOUR) }] } });
    return json({}, 404);
  };
  const readTimeout = createNativeSpreadFunding({ fetchImpl: timeoutFetch as never, variationalFetch: (async () => json({})) as never, now: () => now, timeoutMs: 30 });
  await readTimeout({ pairs: 'BTCUSDT:binance:bybit' });
  now += 50_000; // 过 legCache 45s，但仅过 50ms -> 若写了空表缓存仍会卡在 30s 内；实测 1s 后验证：
  const readTimeout2 = createNativeSpreadFunding({ fetchImpl: timeoutFetch as never, variationalFetch: (async () => json({})) as never, now: () => now, timeoutMs: 30 });
  infoAttempt = 0;
  const first = await readTimeout2({ pairs: 'ETHUSDT:binance:bybit' });
  assert.equal(first.pairs[0]!.long.intervalHours, null, 'fundingInfo 失败时不得猜测 8h 周期');
  assert.equal(first.pairs[0]!.long.rate, null, '缺少周期时不得缓存或输出伪年化费率');
  // 紧接着查 BTCUSDT（未超过 30s，且未命中 BTCUSDT legCache）：由于超时未写负缓存，应立即重拉拿到 1h！
  const second = await readTimeout2({ pairs: 'BTCUSDT:binance:bybit' });
  assert.equal(infoAttempt, 2);
  assert.equal(second.pairs[0]!.long.intervalHours, 1);
  // 紧接着再查 ETHUSDT 也因上次未缓存失败而立即拿到正确的 8h
  const third = await readTimeout2({ pairs: 'ETHUSDT:binance:bybit' });
  assert.equal(third.pairs[0]!.long.intervalHours, 8);
});

test('P1-4 fundingInfo 返回 500 或非数组时绝不猜 8h 且不写负缓存；Bybit/OKX 缺周期也不猜 8h', async () => {
  const start = Date.UTC(2026, 11, 6);
  let fundingInfoMode: 'error' | 'non-array' | 'ok' = 'non-array';
  let fundingInfoCalls = 0;
  const publicFetch = async (url: string) => {
    const u = new URL(url);
    const symbol = u.searchParams.get('symbol') ?? u.searchParams.get('instId')!;
    if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol, lastFundingRate: '0.0001', nextFundingTime: start + HOUR });
    if (u.pathname === '/fapi/v1/fundingInfo') {
      fundingInfoCalls++;
      if (fundingInfoMode === 'error') return json({ msg: 'down' }, 500);
      if (fundingInfoMode === 'non-array') return json({ code: -1003, msg: 'rate limited' }, 200);
      return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 1 }]);
    }
    if (u.pathname === '/v5/market/tickers') {
      return json({ retCode: 0, result: { list: [{ symbol, fundingRate: '0.00005', nextFundingTime: String(start + 2 * HOUR) }] } });
    }
    if (u.pathname === '/api/v5/public/funding-rate') {
      return json({ code: '0', data: [{ instId: symbol, fundingRate: '0.0003', fundingTime: String(start + HOUR) }] });
    }
    return json({}, 404);
  };
  const read = createNativeSpreadFunding({ fetchImpl: publicFetch as never, variationalFetch: (async () => json({})) as never, now: () => start });

  const r1 = await read({ pairs: 'BTCUSDT:binance:bybit,BTCUSDT:okx:bybit' });
  assert.equal(r1.pairs[0]!.long.intervalHours, null, 'fundingInfo 返回非数组对象不得猜 8h');
  assert.equal(r1.pairs[0]!.long.rate, null);
  assert.equal(r1.pairs[0]!.short.intervalHours, null, 'Bybit 缺 fundingIntervalHour 不得猜 8h');
  assert.equal(r1.pairs[1]!.long.intervalHours, null, 'OKX 缺 nextFundingTime 不得猜 8h');

  fundingInfoMode = 'error';
  const r2 = await read({ pairs: 'BTCUSDT:binance:bybit' });
  assert.equal(r2.pairs[0]!.long.intervalHours, null, 'fundingInfo HTTP 500 不得猜 8h');
  assert.equal(fundingInfoCalls, 2);

  fundingInfoMode = 'ok';
  const r3 = await read({ pairs: 'BTCUSDT:binance:bybit' });
  assert.equal(fundingInfoCalls, 3);
  assert.equal(r3.pairs[0]!.long.intervalHours, 1, '恢复后立即取回真实 1h 周期');
  close(r3.pairs[0]!.long.rate8h, 0.0008);
});
