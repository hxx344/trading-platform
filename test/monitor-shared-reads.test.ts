// What the market service's monitor readers share (src/monitor/shared-reads.ts): the Binance funding terms, the Hyperliquid
// xyz contexts, and the spread collector's Binance marks in place of premiumIndex reads. Every venue is the stand-in.
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createMonitorData } from '../src/market/monitor-data.ts';
import assert from 'node:assert/strict';
import { createBinanceGate } from '../src/vendor/anthropic-market.mjs';
import type { PerpetualQuote } from '../src/vendor/perpetual-stream.mjs';
import { createExchangeReader } from '../src/monitor/exchanges.ts';
import { createMarketReaders } from '../src/monitor/market-readers.ts';
import { BinanceCooldown } from '../src/monitor/market-contract.ts';
import { COLLECTED_MARK_MAX_AGE_MS, FUNDING_INFO_TTL_MS, createSharedMarketReads } from '../src/monitor/shared-reads.ts';
import { fakeAnthropicVenues } from './monitor-fake.ts';

const signal = () => new AbortController().signal;
function setup() {
  let t = Date.UTC(2026, 10, 13, 9, 0, 7);
  const now = () => t, venues = fakeAnthropicVenues({ now }), gate = createBinanceGate();
  const collected = new Map<string, PerpetualQuote>();
  const shared = createSharedMarketReads({ fetchImpl: venues.fetch, now, gate, quote: (exchange, symbol) => collected.get(`${exchange}:${symbol}`), signal: signal() });
  const options = { fetchImpl: venues.fetch, now, gate };
  const exchangeOptions = { ...options, log: () => undefined, oilQuote: () => null, hynixQuote: () => null };
  /** A collector row whose mark and funding fields came in one event at `at`. */
  const collect = (symbol: string, mark: number, fundingRate: number, nextFundingAt: number, at = t, overrides: Partial<PerpetualQuote> = {}) => collected.set(`binance:${symbol}`, {
    exchange: 'binance', symbol, base: symbol.replace(/USDT$/, ''), quoteCurrency: 'USDT', multiplier: 1, bid: null, ask: null, mark, last: null,
    fundingRate, fundingIntervalHours: 4, nextFundingAt, sourceTime: at, receivedAt: at, transport: 'ws', markAt: at, fundingAt: at, nextFundingAtUpdatedAt: at, ...overrides,
  });
  return {
    venues, gate, shared, collect, collected, now, advance: (ms: number) => { t += ms; }, count: (key: string) => venues.requests.get(key) ?? 0,
    readers: createMarketReaders({ ...options, shared }), alone: createMarketReaders(options),
    exchanges: () => createExchangeReader({ ...exchangeOptions, shared }), exchangesAlone: () => createExchangeReader(exchangeOptions),
  };
}

test('行情服务：原油卡片与多所对比的 Binance 行共用一次 fundingInfo（15 秒），失败不保留', async () => {
  const { readers, exchanges, venues, count, advance } = setup();
  const oil = await readers.oilQuote(signal());
  assert.deepEqual([oil.brent.fundingIntervalHours, count('quote:brent'), count('quote:wti'), count('quote:funding')], [4, 1, 1, 1]);
  const row = await exchanges().quote('hynix', 'binance');
  assert.deepEqual([row.left.fundingIntervalHours, count('exchange:binance'), count('quote:funding')], [4, 2, 1]);
  advance(FUNDING_INFO_TTL_MS - 1); await readers.oilQuote(signal());
  assert.equal(count('quote:funding'), 1);
  advance(1); venues.down.add('funding');
  // The terms are optional for both: prices stand, rates are withheld, and the failure is asked again next time.
  assert.deepEqual([(await readers.oilQuote(signal())).brent.fundingRate, (await exchanges().quote('hynix', 'binance')).left.fundingRate], [null, null]);
  assert.equal(count('quote:funding'), 3);
  venues.down.delete('funding');
  assert.equal((await readers.oilQuote(signal())).brent.fundingIntervalHours, 4);
});

test('行情服务：海力士主报价在采集器两腿标记价可用时不读 premiumIndex，结果与直接读取一致；标记价过期后照旧读取', async () => {
  const { readers, alone, collect, count, advance, now } = setup();
  const direct = await alone.hynixBinanceQuote(signal()), requests = count('exchange:binance');
  assert.deepEqual([direct.source, direct.fetchedAt, requests], ['Binance', new Date(now()).toISOString(), 2]);
  collect('SKHYUSDT', direct.adr, 0.0001, now() + 3_600_000);
  assert.equal((await readers.hynixBinanceQuote(signal())).fetchedAt, direct.fetchedAt);
  assert.equal(count('exchange:binance'), requests + 2, '只有一腿时两腿都从交易所读');
  collect('SKHYNIXUSDT', direct.ordinary, 0.0001, now() + 3_600_000);
  assert.deepEqual(await readers.hynixBinanceQuote(signal()), direct);
  assert.equal(count('exchange:binance'), requests + 2, '没有读 premiumIndex');
  advance(COLLECTED_MARK_MAX_AGE_MS + 1);
  assert.equal((await readers.hynixBinanceQuote(signal())).fetchedAt, new Date(now()).toISOString());
  assert.equal(count('exchange:binance'), requests + 4, '标记价过期后读 premiumIndex');
});

test('行情服务：采集器的 Binance 标记价在 6 秒内且与资金费同一次推送时代替 premiumIndex，结果与直接读取一致；否则照旧读取', async () => {
  const { readers, alone, exchanges, exchangesAlone, collect, collected, count, advance, gate, now } = setup();
  const direct = await alone.oilQuote(signal()), next = (leg: { nextFundingAt: string | null }) => Date.parse(leg.nextFundingAt!);
  collect('BZUSDT', direct.brent.markPx, direct.brent.fundingRate!, next(direct.brent));
  collect('CLUSDT', direct.wti.markPx, direct.wti.fundingRate!, next(direct.wti));
  const before = [count('quote:brent'), count('quote:wti')];
  assert.deepEqual(await readers.oilQuote(signal()), direct);
  assert.deepEqual([count('quote:brent'), count('quote:wti')], before, '没有读 premiumIndex');

  const row = await exchangesAlone().quote('hynix', 'binance'), requests = count('exchange:binance');
  collect(row.left.symbol, row.left.price, row.left.fundingRate!, next(row.left));
  collect(row.right.symbol, row.right.price, row.right.fundingRate!, next(row.right));
  assert.deepEqual(await exchanges().quote('hynix', 'binance'), row);
  assert.equal(count('exchange:binance'), requests, '没有读 premiumIndex');

  // Each of these makes the collector's row unfit, and the venue is read as before.
  const brent = collected.get('binance:BZUSDT')!;
  const unfit: [string, Partial<PerpetualQuote>][] = [
    ['过旧', { markAt: now() - COLLECTED_MARK_MAX_AGE_MS - 1, fundingAt: now() - COLLECTED_MARK_MAX_AGE_MS - 1, nextFundingAtUpdatedAt: now() - COLLECTED_MARK_MAX_AGE_MS - 1 }],
    ['资金费不是同一次推送', { fundingAt: now() - 3_000 }], ['结算时间不是同一次推送', { nextFundingAtUpdatedAt: now() - 3_000 }],
    ['没有资金费', { fundingRate: null }], ['没有标记价', { mark: null }], ['合约乘数不是 1', { multiplier: 1000 }], ['时间在未来', { markAt: now() + 1, fundingAt: now() + 1, nextFundingAtUpdatedAt: now() + 1 }],
  ];
  let reads = count('quote:brent');
  for (const [label, change] of unfit) {
    collected.set('binance:BZUSDT', { ...brent, ...change });
    assert.deepEqual(await readers.oilQuote(signal()), direct, label);
    assert.equal(count('quote:brent'), ++reads, label);
  }
  collected.delete('binance:BZUSDT');
  await readers.oilQuote(signal());
  assert.equal(count('quote:brent'), ++reads, '采集器没有这个合约');

  // Two legs the collector received too far apart are not a quote either.
  collected.set('binance:BZUSDT', brent); advance(COLLECTED_MARK_MAX_AGE_MS);
  collect('CLUSDT', direct.wti.markPx, direct.wti.fundingRate!, next(direct.wti));
  await readers.oilQuote(signal());
  assert.equal(count('quote:brent'), reads, '6 秒整仍可用');

  // A Binance cooldown answers as it does without the collector: no quote, no request.
  collect('BZUSDT', direct.brent.markPx, direct.brent.fundingRate!, next(direct.brent));
  gate.until = now() + 60_000; gate.status = 429;
  await assert.rejects(readers.oilQuote(signal()), BinanceCooldown);
  assert.equal(count('quote:brent'), reads);
});

test('行情服务：Anthropic 卡片与多所对比共用 Hyperliquid xyz 的一次应答，卡片只用 2 秒内的；被拒时卡片照原样记该腿失败', async () => {
  const { readers, alone, exchanges, venues, count, advance } = setup();
  const reader = exchanges();
  const [card, row] = await Promise.all([readers.anthropicQuote(signal()), reader.quote('oil', 'hyperliquid')]);
  assert.ok(card.xyz !== null && row.exchange === 'hyperliquid');
  assert.equal(count('quote:xyz'), 1, '并发只发一次');
  assert.deepEqual(card.xyz, (await alone.anthropicQuote(signal())).xyz);
  const requests = count('quote:xyz');
  advance(1_999); await readers.anthropicQuote(signal());
  assert.equal(count('quote:xyz'), requests, '2 秒内卡片复用');
  advance(1); await readers.anthropicQuote(signal());
  assert.equal(count('quote:xyz'), requests + 1, '满 2 秒卡片重读');
  advance(4_999); await exchanges().quote('hynix', 'hyperliquid').catch(() => undefined); await exchanges().quote('oil', 'hyperliquid');
  assert.equal(count('quote:xyz'), requests + 1, '5 秒内对比复用卡片读到的应答');

  advance(10_000); venues.down.add('xyz');
  const [refused, expected] = [await readers.anthropicQuote(signal()), await alone.anthropicQuote(signal())];
  assert.deepEqual([refused.xyz, refused.errors.xyz], [null, expected.errors.xyz]);
  assert.match(String(refused.errors.xyz), /500/);
});
test('行情服务在途共享读取：取消一位原油读者及时返回，停服才中止底层 fundingInfo', async () => {
  const venues = fakeAnthropicVenues({ now: Date.now });
  let reportStarted!: (life: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { reportStarted = resolve; });
  let requests = 0;
  const data = createMonitorData({ log: () => {}, fetchImpl: async (url, init) => {
    if (!url.includes('/fundingInfo')) return venues.fetch(url, init);
    requests++;
    const life = init.signal!;
    reportStarted(life);
    return new Promise<Response>((_, reject) => life.addEventListener('abort', () => reject(life.reason), { once: true }));
  } });
  const caller = new AbortController();
  let returned = false;
  const read = (signal: AbortSignal) => data.call('monitor.oil.quote', null, signal);
  const first = assert.rejects(read(caller.signal), { name: 'AbortError' }).then(() => { returned = true; });
  const other = assert.rejects(read(new AbortController().signal), { name: 'AbortError' });
  const life = await started;
  try {
    await flush();
    caller.abort();
    await flush();
    assert.equal(life.aborted, false);
    assert.equal(returned, true);
  } finally {
    data.close();
    await Promise.all([first, other]);
  }
  assert.equal(life.aborted, true);
  assert.equal(requests, 1);
});

test('金油目录由行情服务拥有，单读者取消不打断同轮报价，停服释放实际请求', async () => {
  let signalRead!: AbortSignal, requests = 0;
  const data = createMonitorData({ log: () => {}, fetchImpl: async (url, init) => {
    assert.ok(url.endsWith('/exchangeInfo'));
    requests++;
    signalRead = init.signal!;
    return new Promise<Response>((_, reject) => signalRead.addEventListener('abort', () => reject(signalRead.reason), { once: true }));
  } });
  const caller = new AbortController();
  const read = (signal: AbortSignal) => data.call('monitor.goldoil.quote', null, signal);
  const first = assert.rejects(read(caller.signal), { name: 'AbortError' });
  const second = assert.rejects(read(new AbortController().signal), { name: 'AbortError' });
  try {
    await flush();
    caller.abort();
    await first;
    assert.equal(signalRead.aborted, false);
  } finally { data.close(); await second; }
  assert.equal(signalRead.aborted, true);
  assert.equal(requests, 1);
});

test('审计回归[#77 §六 P1-1]：shared-reads 锚定请求发起时间 startedAt，过期在途请求不再被后续更严 maxAge 合并复用', async () => {
  let t = Date.UTC(2026, 10, 13, 10, 0, 0);
  const now = () => t;
  const venues = fakeAnthropicVenues({ now });
  let releaseFirst!: () => void;
  let xyzCalls = 0;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const shared = createSharedMarketReads({
    now,
    gate: createBinanceGate(),
    quote: () => undefined,
    signal: signal(),
    fetchImpl: async (url, init) => {
      if (url.includes('hyperliquid.xyz/info')) {
        xyzCalls += 1;
        if (xyzCalls === 1) await firstGate;
      }
      return venues.fetch(url, init);
    },
  });

  const startedAt = t;
  const firstRead = shared.xyzContexts(2_000);
  await flush();
  assert.equal(xyzCalls, 1);

  // 时钟前移 3s（超过 2s maxAge）：第二个请求不得合并到已过期的在途请求，必须发起新请求
  t += 3_000;
  const secondStartedAt = t;
  const secondRead = await shared.xyzContexts(2_000);
  assert.equal(xyzCalls, 2, '超过 maxAgeMs 的慢在途请求不得被新调用方复用');
  assert.equal(secondRead.receivedAt, secondStartedAt, 'L049：receivedAt 须锚定请求发起时刻');

  releaseFirst();
  const firstResult = await firstRead;
  assert.equal(firstResult.receivedAt, startedAt, '慢请求落账时间戳必须是发起时的 startedAt 而非完成时刻');

  // 慢请求迟到完成不得覆盖更新的缓存条目：再前移 1s（距 secondStartedAt 仅 1s < 2s）应命中 secondRead 缓存
  t += 1_000;
  const cached = await shared.xyzContexts(2_000);
  assert.equal(xyzCalls, 2);
  assert.equal(cached.receivedAt, secondStartedAt);
});
