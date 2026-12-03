// Monitor M-2b: the Hynix ADR premium. The vendored workbench rules (src/vendor/hynix-market.mjs), the collector on
// monitor.sqlite, the two endpoints and the page's data rules. Since M-2h the quote and the candles are Binance's
// (SKHYUSDT / SKHYNIXUSDT); the Hyperliquid mids only feed the comparison row. Every venue is the stand-in in monitor-fake.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  FIRST_FULL_HOUR, HYNIX_CANDLE_MS as HOUR, alignHynixCandles, fetchHynixCandles, hynixCandleStart, hynixKlinePage, pairHynixKlines, parseHynixBinanceQuote, parseHynixMids,
  validateHyperliquidHynixQuote, validateHynixQuote, validateHynixRows,
} from '../src/vendor/hynix-market.mjs';
import { createMonitorStore, MONITOR_FILE, type MonitorStore } from '../src/monitor/store.ts';
import { createMonitorData } from '../src/market/monitor-data.ts';
import { CANDLE_STALE_MS, QUOTE_STALE_MS } from '../src/monitor/anthropic.ts';
import { HYNIX_CANDLE_KEY, HYNIX_GAP_RETRY_MS, HYNIX_LEGACY_CANDLE_KEY, HYNIX_QUOTE_KEY, createHynixMonitor, hynixError } from '../src/monitor/hynix.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { monitorSummary } from '../src/service/monitor-config.ts';
import { monitorStatus, monitorViews, openMonitor } from '../src/service/monitor.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { HYNIX_SPREAD_CHART, coversHynixRange, hynixHistory, hynixQuote, hynixWarnings } from '../web/src/monitor-hynix.ts';
import { createHarness } from './harness.ts';
import { fakeAnthropicVenues, fakeHynixPrice, venuePrice } from './monitor-fake.ts';

const DAY = 86_400_000;
const candle = (coin: string, t: number, close: number) => ({ t, T: t + HOUR - 1, s: coin, i: '1h', o: '1', h: '1', l: '1', c: String(close), v: '1', n: 1 });
const plain = (rows: readonly { time: number; adr: number; ordinary: number }[]) => rows.map(({ time, adr, ordinary }) => ({ time, adr, ordinary }));
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);

test('报价与换算：ADR 对正股 ÷ 10 的价差与溢价率；缺腿、非正数、非对象拒收；读回时按两腿价格重算', () => {
  const quote = parseHynixMids({ 'xyz:SKHY': '24.15', 'xyz:SKHX': '230', other: '1' }, Date.UTC(2026, 10, 13));
  assert.deepEqual([quote.source, quote.adr, quote.ordinary, quote.equivalent, quote.fetchedAt], ['Hyperliquid', 24.15, 230, 23, '2026-11-13T00:00:00.000Z']);
  close(quote.spread, 1.15); close(quote.premium, 5);
  for (const bad of [null, [], 'x', { 'xyz:SKHY': '24' }, { 'xyz:SKHY': 24.15, 'xyz:SKHX': '230' }, { 'xyz:SKHY': true, 'xyz:SKHX': '230' }, { 'xyz:SKHY': '0', 'xyz:SKHX': '230' }, { 'xyz:SKHY': 'NaN', 'xyz:SKHX': '230' }, { 'xyz:SKHY': '-1', 'xyz:SKHX': '230' }]) assert.throws(() => parseHynixMids(bad, 0), JSON.stringify(bad));
  assert.deepEqual(validateHyperliquidHynixQuote({ ...quote, spread: 99, premium: 99 }), quote, '换算字段按价格重算');
  for (const bad of [{ ...quote, source: 'Binance' }, { ...quote, fetchedAt: 'x' }, { ...quote, adr: '24.15' }, { ...quote, ordinary: 0 }]) assert.throws(() => validateHyperliquidHynixQuote(bad));
  assert.throws(() => validateHynixQuote(quote), /Expected a Binance quote/, '主报价只认 Binance');
});

test('Binance 主报价：两腿标记价按较早一腿的源时间记时；合约名不符、源时间过旧或超前、两腿相差过大、价格无效都拒收', () => {
  const now = Date.UTC(2026, 10, 28, 7), mark = (symbol: string, markPrice: unknown, time: unknown = now) => ({ symbol, markPrice, time });
  const quote = parseHynixBinanceQuote(mark('SKHYUSDT', '24.15', now - 2_000), mark('SKHYNIXUSDT', 230, now - 5_000), now);
  assert.deepEqual([quote.source, quote.adr, quote.ordinary, quote.equivalent, quote.fetchedAt], ['Binance', 24.15, 230, 23, new Date(now - 5_000).toISOString()]);
  close(quote.spread, 1.15); close(quote.premium, 5);
  assert.deepEqual(validateHynixQuote({ ...quote, spread: 99, premium: 99 }), quote, '换算字段按价格重算');
  for (const bad of [{ ...quote, source: 'Hyperliquid' }, { ...quote, fetchedAt: 'x' }, { ...quote, adr: '24.15' }, { ...quote, ordinary: 0 }]) assert.throws(() => validateHynixQuote(bad));
  const ordinary = mark('SKHYNIXUSDT', '230');
  for (const [adr, base] of [
    [mark('SKHYNIXUSDT', '24.15'), ordinary], [mark('SKHYUSDT', '24.15'), mark('SKHYUSDT', '230')],
    [mark('SKHYUSDT', '24.15', now - 120_001), ordinary], [mark('SKHYUSDT', '24.15', now + 60_001), ordinary],
    [mark('SKHYUSDT', '24.15', now - 15_001), ordinary], [mark('SKHYUSDT', '24.15', ''), ordinary], [mark('SKHYUSDT', '0'), ordinary],
    [mark('SKHYUSDT', 'x'), ordinary], [mark('SKHYUSDT', null), ordinary], [mark('SKHYUSDT', '24.15', 1.5), ordinary], [null, ordinary], [[], ordinary],
  ] as [unknown, unknown][]) assert.throws(() => parseHynixBinanceQuote(adr, base, now), JSON.stringify([adr, base]));
  assert.equal(parseHynixBinanceQuote(mark('SKHYUSDT', '24.15', now - 120_000), mark('SKHYNIXUSDT', '230', now - 105_000), now).fetchedAt, new Date(now - 120_000).toISOString(), '界内的源时间照收');
});

test('Binance 小时线：每页只收范围内递增的整点整小时 K 线；两腿按小时配对，缺腿、上市首个整点之前与未到结束时刻的不收', () => {
  const t0 = FIRST_FULL_HOUR, bar = (t: number, c: unknown, closeTime = t + HOUR - 1) => [t, '1', '1', '1', c, '1', closeTime, '0', 1, '0', '0', '0'];
  assert.deepEqual(hynixKlinePage([bar(t0, '24.1'), bar(t0 + 2 * HOUR, 24.3)], t0, t0 + 3 * HOUR), [[t0, 24.1], [t0 + 2 * HOUR, 24.3]]);
  assert.deepEqual(hynixKlinePage([], t0, t0 + HOUR), []);
  for (const bad of [{}, null, [[t0, '1']], [bar(t0 + 1, '24')], [bar(t0 - HOUR, '24')], [bar(t0 + 3 * HOUR, '24')], [bar(t0 + HOUR, '24'), bar(t0, '24')], [bar(t0, '24'), bar(t0, '24')],
    [bar(t0, '24', t0 + HOUR)], [bar(t0, '24', t0 + 15 * 60_000 - 1)], [bar(t0, '0')], [bar(t0, 'x')], [bar(t0, null)], [bar(t0, '')], ['x']]) {
    assert.throws(() => hynixKlinePage(bad, t0, t0 + 3 * HOUR), /Invalid Binance candle/, JSON.stringify(bad));
  }
  const adr: [number, number][] = [-1, 0, 2, 3, 4, 5].map(i => [t0 + i * HOUR, 24 + i]);
  const ordinary: [number, number][] = [-1, 0, 1, 2, 4, 5].map(i => [t0 + i * HOUR, 230 + i]);
  assert.deepEqual(pairHynixKlines(adr, ordinary, t0 + 5 * HOUR), [0, 2, 4].map(i => ({ time: t0 + i * HOUR, adr: 24 + i, ordinary: 230 + i })));
  assert.deepEqual(pairHynixKlines(adr, [], t0 + 5 * HOUR), []);
});

test('K 线配对与续读起点：只配同一已收盘整点，上市首个整点之前与未收盘的不收；续读从最后一小时前 48 小时，整轮补读从最早缺口，不早于接口保留的 5000 根', async () => {
  const t0 = FIRST_FULL_HOUR, now = t0 + 5 * HOUR + 1;
  const ordinary = [-1, 0, 1, 2, 4, 5].map(i => candle('xyz:SKHX', t0 + i * HOUR, 230 + i));
  const adr = [-1, 0, 2, 3, 4, 5].map(i => candle('xyz:SKHY', t0 + i * HOUR, 24 + i));
  assert.deepEqual(alignHynixCandles(ordinary, adr, now), [0, 2, 4].map(i => ({ time: t0 + i * HOUR, adr: 24 + i, ordinary: 230 + i })), '缺腿、上市前、未收盘的整点都不收');
  assert.deepEqual(alignHynixCandles([candle('xyz:SKHX', t0 + 1, 230)], [candle('xyz:SKHY', t0 + 1, 24)], now), [], '非整点不收');
  const early = (coin: string, t: number) => ({ ...candle(coin, t, 230), T: t + 60_000 });
  assert.deepEqual(alignHynixCandles([early('xyz:SKHX', t0 + 5 * HOUR)], [early('xyz:SKHY', t0 + 5 * HOUR)], now), [], '收盘时刻提前也要等整点过完');

  const rows = [0, 1, 3, 4, 100].map(i => ({ time: t0 + i * HOUR, adr: 24, ordinary: 230 }));
  const at = t0 + 101 * HOUR + 5;
  assert.equal(hynixCandleStart([], at, false), t0, '首次从上市首个整点');
  assert.equal(hynixCandleStart(rows, at, false), t0 + 52 * HOUR, '续读：最后一小时前 48 小时');
  assert.equal(hynixCandleStart(rows, at, true), t0 + 2 * HOUR, '整轮：从最早缺口');
  assert.equal(hynixCandleStart(rows.slice(1), at, true), t0, '缺第一小时也算缺口');
  const late = t0 + 6000 * HOUR + 5;
  assert.equal(hynixCandleStart([], late, true), t0 + 1001 * HOUR, '不早于最近 5000 根');
  assert.equal(hynixCandleStart(rows, late, true), t0 + 1001 * HOUR);
  const recent = [1001, 1002, 1100].map(i => ({ time: t0 + i * HOUR, adr: 24, ordinary: 230 }));
  assert.equal(hynixCandleStart([rows[0]!, ...recent], late, true), t0 + 1003 * HOUR, '下限之前的缺口读不回来，只在下限之后找缺口');

  // The ADR leg answers correctly; only the ordinary leg's reply is broken, so each rule is what rejects it.
  const reply = (bad: unknown) => async (_url: string, init: RequestInit) => {
    const coin = (JSON.parse(String(init.body)) as { req: { coin: string } }).req.coin;
    return Response.json(coin === 'xyz:SKHY' ? [candle('xyz:SKHY', t0, 24)] : bad);
  };
  assert.deepEqual(await fetchHynixCandles(t0, { fetcher: reply([candle('xyz:SKHX', t0, 230)]), now }), [{ time: t0, adr: 24, ordinary: 230 }]);
  for (const bad of [[], [{ ...candle('xyz:SKHX', t0, 230), i: '15m' }], [candle('xyz:SKHY', t0, 230)], [{ ...candle('xyz:SKHX', t0, 230), T: t0 + HOUR }], [{ ...candle('xyz:SKHX', t0, 230), T: t0 - 1 }], [candle('xyz:SKHX', t0, 0)], [candle('xyz:SKHX', t0, Number.NaN)], {}]) {
    await assert.rejects(fetchHynixCandles(t0, { fetcher: reply(bad), now }), /Unexpected candle response/, JSON.stringify(bad));
  }
  let call = 0;
  const oneSided = async () => Response.json(call++ === 0 ? [candle('xyz:SKHX', t0, 230)] : [candle('xyz:SKHY', t0 + HOUR, 24)]);
  await assert.rejects(fetchHynixCandles(t0, { fetcher: oneSided, now }), /No shared closed candles/);
  await assert.rejects(fetchHynixCandles(t0, { fetcher: async () => new Response('{}', { status: 429 }), now }), /Hyperliquid HTTP 429/);

  const fetchedAt = new Date(t0 + 3 * HOUR).toISOString();
  assert.deepEqual(validateHynixRows(rows.slice(0, 2), fetchedAt), rows.slice(0, 2));
  for (const bad of [[rows[1], rows[0]], [rows[0], rows[0]], [{ ...rows[0], time: t0 + 1 }], [{ ...rows[0], time: t0 - HOUR }], [rows[3]], [{ ...rows[0], adr: null }], 'x']) assert.throws(() => validateHynixRows(bad, fetchedAt), JSON.stringify(bad));
  assert.equal(hynixError(new Error('Hyperliquid HTTP 429')), '接口限流（HTTP 429）');
  assert.equal(hynixError(new Error('Binance HTTP 429 cooldown')), '接口限流（HTTP 429）');
  assert.equal(hynixError(new Error('Binance HTTP 418')), '接口限流（HTTP 418）');
  assert.equal(hynixError(new Error('Binance HTTP 451')), '服务器所在地区被拒绝访问（HTTP 451）');
  assert.equal(hynixError(new Error('Binance HTTP 500')), '接口返回 HTTP 500');
  assert.equal(hynixError(Object.assign(new Error('x'), { name: 'TimeoutError' })), '请求超时');
  assert.equal(hynixError(new Error('Unexpected candle response <html>')), '响应无效或网络失败');
});

function hynixEnv(listedAt?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-monitor-hynix-'));
  const env = { clock: Date.UTC(2026, 10, 13, 8, 7), logs: [] as string[] };
  const venues = fakeAnthropicVenues({ now: () => env.clock, ...(listedAt === undefined ? {} : { listedAt: { skhy: listedAt, skhx: listedAt } }) });
  const store = createMonitorStore({ file: join(dir, MONITOR_FILE), now: () => env.clock });
  const starts: number[] = [];
  // The start of every Binance kline page asked for, and the Hyperliquid requests by type (none may be a candle read).
  const hyperliquid: string[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const target = new URL(url);
    if (target.pathname === '/fapi/v1/klines') starts.push(Number(target.searchParams.get('startTime')));
    if (target.hostname === 'api.hyperliquid.xyz') hyperliquid.push((JSON.parse(String(init.body)) as { type: string }).type);
    return venues.fetch(url, init);
  };
  const monitor = (over: { store?: MonitorStore } = {}) => createHynixMonitor({ store: over.store ?? store, fetchImpl, now: () => env.clock, log: line => env.logs.push(line) });
  return Object.assign(env, { dir, venues, store, starts, hyperliquid, monitor, dispose: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } });
}

test('采集：首轮从上市首个整点读起，重启优先填新收盘，旧缺口独立修复', async () => {
  const env = hynixEnv();
  try {
    const monitor = env.monitor();
    assert.deepEqual([monitor.quote(), monitor.candles(null)], [null, null]);
    await monitor.refreshQuote();
    const quote = monitor.quote()!;
    assert.deepEqual([quote.status, quote.adr, quote.ordinary, quote.fetchedAt, quote.staleAfterMs, quote.lastError], ['live', venuePrice('binance', 'SKHY', env.clock), venuePrice('binance', 'SKHYNIX', env.clock), new Date(env.clock).toISOString(), QUOTE_STALE_MS, null]);
    assert.equal(quote.source, 'Binance');
    close(quote.equivalent, quote.ordinary / 10);
    // The Hyperliquid mids ride along for the comparison row only.
    const side = monitor.hyperliquidQuote()!;
    assert.deepEqual([side.source, side.status, side.adr, side.ordinary, side.lastError], ['Hyperliquid', 'live', fakeHynixPrice('skhy', env.clock), fakeHynixPrice('skhx', env.clock), null]);
    env.clock += QUOTE_STALE_MS + 1;
    assert.equal(monitor.quote()!.status, 'snapshot');

    await monitor.refreshCandles();
    assert.deepEqual(env.starts, [FIRST_FULL_HOUR, FIRST_FULL_HOUR]);
    const all = monitor.candles(null)!;
    const listed = Math.ceil((Date.UTC(2026, 10, 13, 8, 7) - 30 * DAY) / HOUR) * HOUR, lastHour = Math.floor(env.clock / HOUR) * HOUR - HOUR;
    assert.deepEqual([all.status, all.rows[0]!.time, all.rows.at(-1)!.time, all.rows.length, all.windowDays], ['live', listed, lastHour, (lastHour - listed) / HOUR + 1, undefined]);
    assert.deepEqual(all.coverage, { firstObservation: new Date(listed).toISOString(), lastObservation: new Date(lastHour).toISOString(), rows: all.rows.length });
    assert.deepEqual(plain(env.store.hynixCandles()), plain(all.rows));
    assert.deepEqual([all.rows[0]!.adr, all.rows[0]!.ordinary], [venuePrice('binance', 'SKHY', listed), venuePrice('binance', 'SKHYNIX', listed)], '小时线是 Binance 的收盘价');
    assert.deepEqual([...new Set(env.hyperliquid)], ['allMids'], 'Hyperliquid 只读对比报价，不读 K 线');
    assert.equal(env.store.readState(HYNIX_LEGACY_CANDLE_KEY), null, '旧轮次记录不写');
    const week = monitor.candles(7)!;
    assert.deepEqual([week.windowDays, week.rows[0]!.time, week.coverage], [7, lastHour - 7 * DAY, all.coverage]);
    env.clock = Math.floor(env.clock / HOUR) * HOUR + HOUR + CANDLE_STALE_MS + 1;
    assert.equal(monitor.candles(null)!.status, 'snapshot');

    const restarted = env.monitor();
    assert.deepEqual([restarted.quote()!.status, restarted.candles(null)!.status, restarted.candles(null)!.rows.length], ['snapshot', 'snapshot', all.rows.length]);
    env.starts.length = 0;
    env.clock += 2 * HOUR;
    await restarted.refreshCandles();
    assert.deepEqual(env.starts, [lastHour, lastHour], '续读最后一根及新收盘');
    env.starts.length = 0;
    env.clock += 60_000;
    await restarted.refreshCandles();
    assert.deepEqual(env.starts, [FIRST_FULL_HOUR, FIRST_FULL_HOUR], '替身上市时间较晚，调度旧的未成交时段');
    assert.deepEqual([restarted.candles(null)!.status, restarted.candles(null)!.rows.length], ['live', all.rows.length + 3]);
  } finally { env.dispose(); }
});

test('采集失败：报价失败本轮作废并说明原因（日志只记一次，恢复记一次）；K 线任一腿失败保留已存数据；429 说明限流', async () => {
  const env = hynixEnv();
  try {
    const monitor = env.monitor();
    await monitor.refreshQuote(); await monitor.refreshCandles();
    const fetchedAt = monitor.quote()!.fetchedAt, rows = monitor.candles(null)!.rows.length;
    env.clock += HOUR;
    env.venues.down.add('skhy');
    await monitor.refreshQuote(); await monitor.refreshQuote(); await monitor.refreshCandles();
    assert.deepEqual([monitor.quote()!.fetchedAt, monitor.quote()!.lastError], [fetchedAt, '接口返回 HTTP 500']);
    env.clock += QUOTE_STALE_MS;
    assert.equal(monitor.quote()!.status, 'snapshot');
    assert.deepEqual([monitor.candles(null)!.rows.length, monitor.candles(null)!.status, monitor.candles(null)!.lastError], [rows, 'snapshot', 'K 线读取失败：接口返回 HTTP 500']);
    assert.equal(env.logs.filter(line => /海力士报价读取失败/.test(line)).length, 1);
    assert.deepEqual([monitor.hyperliquidQuote()!.status, monitor.hyperliquidQuote()!.lastError], ['snapshot', '接口返回 HTTP 500'], '对比报价各自失效');
    env.venues.down.clear();
    env.venues.hynixStatus = 429;
    await monitor.refreshQuote();
    assert.equal(monitor.quote()!.lastError, '接口限流（HTTP 429）');
    env.venues.hynixStatus = null;
    env.starts.length = 0;
    await monitor.refreshQuote(); await monitor.refreshCandles();
    assert.deepEqual([monitor.quote()!.lastError, monitor.status().candleError, env.starts], ['接口限流（HTTP 429）', 'K 线读取失败：接口限流（HTTP 429）', []], '限流后一分钟内不再请求 Binance');
    assert.equal(monitor.hyperliquidQuote()!.status, 'live', 'Hyperliquid 对比报价不受 Binance 冷却影响');
    env.clock += 60_001;
    await monitor.refreshQuote(); await monitor.refreshCandles();
    assert.deepEqual([monitor.quote()!.status, monitor.quote()!.lastError, monitor.candles(null)!.status, monitor.candles(null)!.lastError], ['live', null, 'live', null]);
    assert.equal(env.logs.filter(line => line === '海力士报价读取已恢复').length, 1);
    assert.ok(env.logs.includes('海力士K 线读取已恢复'));
    assert.ok(env.logs.includes('海力士 Hyperliquid 对比报价读取已恢复'));
    assert.ok(env.logs.includes('海力士K 线读取失败：接口返回 HTTP 500（Binance HTTP 500）'), '日志不重复“K 线读取失败”');
    assert.deepEqual(monitor.status(), { quoteAt: monitor.quote()!.fetchedAt, quoteError: null, candlesAt: monitor.candles(null)!.fetchedAt, candleRows: rows + 1, candleError: null, fundingAt: null, fundingRows: 0, fundingError: null });
  } finally { env.dispose(); }
});

test('读回与写入失败：库里的报价无法解析时等新报价；K 线写入失败时内存不前进，下一轮补写；K 线读回失败时下一轮整表重写', async () => {
  const env = hynixEnv();
  try {
    env.store.writeState(HYNIX_QUOTE_KEY, { source: 'Hyperliquid' });
    const monitor = env.monitor();
    assert.equal(monitor.quote(), null);
    assert.ok(env.logs.some(line => /海力士上次报价无法读回/.test(line)));
    let failing = false;
    const flaky = { ...env.store,
      writeHynixCandles: (write: Parameters<MonitorStore['writeHynixCandles']>[0]) => { if (failing) throw new Error('disk I/O error'); return env.store.writeHynixCandles(write); },
      writeState: (key: string, value: unknown) => { if (failing) throw new Error('disk I/O error'); return env.store.writeState(key, value); },
    } as MonitorStore;
    const collector = env.monitor({ store: flaky });
    await collector.refreshCandles();
    const before = collector.candles(null)!.rows.length;
    env.clock += 2 * HOUR;
    failing = true;
    await collector.refreshQuote();
    await collector.refreshCandles();
    assert.equal(collector.quote()!.status, 'live', '报价照常可读，只是没存下');
    assert.equal(collector.candles(null)!.rows.length, before, '写入失败：内存不前进');
    assert.equal(collector.status().candleError, 'K 线保存失败：monitor.sqlite 写入失败');
    assert.ok(env.logs.some(line => /海力士报价保存失败：monitor\.sqlite 写入失败（disk I\/O error）/.test(line)));
    failing = false;
    env.clock += 60_000;
    await collector.refreshCandles();
    const rows = collector.candles(null)!.rows;
    assert.equal(rows.length, before + 2, '下一轮把没存下的 K 线一起写入');
    assert.deepEqual(plain(env.store.hynixCandles()), plain(rows));

    // A row the stand-in never serves (it lists 30 days back) and a changed price: only a full rewrite removes both.
    const [first, ...rest] = env.store.hynixCandles();
    env.store.writeHynixCandles({ rows: [{ time: FIRST_FULL_HOUR, adr: 1, ordinary: 1 }, { ...first!, adr: first!.adr + 1 }], cutoff: FIRST_FULL_HOUR, replace: false, state: { key: HYNIX_CANDLE_KEY, value: {} } });
    assert.equal(env.store.hynixCandles().length, rest.length + 2);
    const reread = env.monitor();
    assert.equal(reread.candles(null), null);
    assert.ok(env.logs.some(line => /海力士 K 线历史无法读回，将重新回补/.test(line)));
    await reread.refreshCandles();
    assert.deepEqual(plain(env.store.hynixCandles()), plain(reread.candles(null)!.rows));
    assert.ok(!env.store.hynixCandles().some(row => row.time === FIRST_FULL_HOUR), '库里多出的行被整表重写清掉');
    assert.equal(env.store.hynixCandles()[0]!.adr, first!.adr, '改过的价格被覆盖');
    assert.equal(reread.candles(null)!.status, 'live');
  } finally { env.dispose(); }
});

test('已查询的空小时推进读取进度，最后共同收盘超期时图表仍显示快照', async () => {
  const env = hynixEnv(FIRST_FULL_HOUR);
  try {
    const collector = env.monitor();
    await collector.refreshCandles();
    const last = collector.candles(null)!.rows.at(-1)!.time;
    for (let hour = 1; hour <= 3; hour++) {
      env.venues.hynixMissing.add(last + hour * HOUR);
      env.clock = last + (hour + 1) * HOUR + CANDLE_STALE_MS + 1;
      await collector.refreshCandles();
      const view = collector.candles(null)!;
      assert.equal(view.rows.at(-1)!.time, last);
      assert.equal(view.status, 'snapshot');
      assert.equal(view.fetchedAt, new Date(env.clock).toISOString());
    }
  } finally { env.dispose(); }
});

test('永久缺口：没有成交的整点不让每轮都从缺口处读起，每小时补读一次', async () => {
  const env = hynixEnv(FIRST_FULL_HOUR);
  try {
    const gap = Math.floor(env.clock / HOUR) * HOUR - 10 * DAY;
    env.venues.hynixMissing.add(gap);
    const collector = env.monitor();
    await collector.refreshCandles();
    assert.ok(!collector.candles(null)!.rows.some(row => row.time === gap));
    env.starts.length = 0;
    env.clock += 60_000;
    await collector.refreshCandles();
    const last = collector.candles(null)!.rows.at(-1)!.time;
    assert.deepEqual(env.starts, [], '新的整点之前不重读');
    env.starts.length = 0;
    env.clock += HYNIX_GAP_RETRY_MS;
    await collector.refreshCandles();
    assert.deepEqual(env.starts, [last, last], '整点先查最新收盘');
    env.starts.length = 0;
    env.clock += 60_000;
    await collector.refreshCandles();
    assert.deepEqual(env.starts, [gap, gap], '随后修复缺口');
  } finally { env.dispose(); }
});

test('永久缺口：补读那一轮写入失败时，下一轮照样从缺口补读', async () => {
  const env = hynixEnv(FIRST_FULL_HOUR);
  try {
    const gap = Math.floor(env.clock / HOUR) * HOUR - 10 * DAY;
    env.venues.hynixMissing.add(gap);
    let failing = false;
    const flaky = { ...env.store, writeHynixCandles: (write: Parameters<MonitorStore['writeHynixCandles']>[0]) => { if (failing) throw new Error('disk I/O error'); return env.store.writeHynixCandles(write); } } as MonitorStore;
    const collector = env.monitor({ store: flaky });
    await collector.refreshCandles();
    env.clock += HYNIX_GAP_RETRY_MS;
    await collector.refreshCandles();
    env.clock += 60_000;
    failing = true;
    env.starts.length = 0;
    await collector.refreshCandles();
    assert.deepEqual(env.starts, [gap, gap]);
    failing = false;
    env.starts.length = 0;
    env.clock += 60_000;
    await collector.refreshCandles();
    assert.deepEqual(env.starts, [gap, gap], '没存下的补读轮不算数');
    assert.equal(collector.status().candleError, null);
  } finally { env.dispose(); }
});

test('来源切换：升级前存下的 Hyperliquid 小时线由 Binance 整表重写，旧轮次记录原样保留；旧报价不读回；此后重启照常续读', async () => {
  const env = hynixEnv();
  try {
    const hour = Math.floor(env.clock / HOUR) * HOUR, legacy = { fetchedAt: new Date(env.clock).toISOString(), coverage: { through: hour, repairAfter: 0, repairCursor: 0 } };
    // What v0.122.0 left behind: Hyperliquid closes (one an hour the Binance stand-in never serves), its round state and its quote.
    const old = [FIRST_FULL_HOUR, hour - 3 * HOUR, hour - 2 * HOUR, hour - HOUR].map(time => ({ time, adr: fakeHynixPrice('skhy', time) + 1, ordinary: fakeHynixPrice('skhx', time) }));
    env.store.writeHynixCandles({ rows: old, cutoff: FIRST_FULL_HOUR, replace: true, state: { key: HYNIX_LEGACY_CANDLE_KEY, value: legacy } });
    env.store.writeState(HYNIX_QUOTE_KEY, { source: 'Hyperliquid', fetchedAt: legacy.fetchedAt, adr: 24.15, ordinary: 230 });
    const monitor = env.monitor();
    assert.deepEqual([monitor.quote(), monitor.candles(null)], [null, null], '旧来源的报价与小时线都不展示');
    assert.ok(env.logs.includes('海力士 K 线来源改为 Binance：已存的 4 小时 Hyperliquid 历史将由 Binance 小时线重新回补'));
    assert.ok(!env.logs.some(line => /K 线历史无法读回/.test(line)));
    assert.equal(env.store.hynixCandles().length, 4, '回补成功之前旧行留在库里');
    env.venues.down.add('skhx');
    await monitor.refreshCandles();
    assert.deepEqual([monitor.candles(null), env.store.hynixCandles().length, env.store.readState(HYNIX_CANDLE_KEY)], [null, 4, null], '回补失败时不动旧行');
    env.venues.down.clear();
    env.starts.length = 0;
    await monitor.refreshCandles();
    assert.deepEqual(env.starts, [FIRST_FULL_HOUR, FIRST_FULL_HOUR], '从保留期内最早的整点读起');
    const view = monitor.candles(null)!, stored = env.store.hynixCandles();
    assert.deepEqual(plain(stored), plain(view.rows));
    assert.equal(view.status, 'live');
    assert.ok(stored.length > 700 && !stored.some(row => row.time === FIRST_FULL_HOUR), '旧来源多出的行被清掉');
    for (const row of stored.slice(-3)) assert.deepEqual([row.adr, row.ordinary], [venuePrice('binance', 'SKHY', row.time), venuePrice('binance', 'SKHYNIX', row.time)]);
    assert.deepEqual(env.store.readState(HYNIX_LEGACY_CANDLE_KEY)!.value, legacy, '旧轮次记录留给回滚后的旧版本');

    const restarted = env.monitor();
    assert.deepEqual([restarted.candles(null)!.status, restarted.candles(null)!.rows.length], ['snapshot', stored.length]);
    assert.equal(env.logs.filter(line => /K 线来源改为 Binance/.test(line)).length, 1, '只在切换那一次重写');
    env.starts.length = 0;
    env.clock += HOUR;
    await restarted.refreshCandles();
    assert.deepEqual([env.starts, restarted.candles(null)!.rows.length], [[hour - HOUR, hour - HOUR], stored.length + 1]);
  } finally { env.dispose(); }
});

test('来源切换：整表回补读到的是空结果时不清旧行、不推进进度，有数据后再重写', async () => {
  const clock = Date.UTC(2026, 10, 13, 8, 7);
  const env = hynixEnv(clock + DAY);
  try {
    const hour = Math.floor(env.clock / HOUR) * HOUR;
    env.store.writeHynixCandles({ rows: [{ time: hour - HOUR, adr: 24, ordinary: 230 }], cutoff: FIRST_FULL_HOUR, replace: true, state: { key: HYNIX_LEGACY_CANDLE_KEY, value: { fetchedAt: new Date(env.clock).toISOString() } } });
    const monitor = env.monitor();
    await monitor.refreshCandles();
    assert.deepEqual([env.starts, monitor.candles(null), env.store.hynixCandles().length, env.store.readState(HYNIX_CANDLE_KEY)], [[FIRST_FULL_HOUR, FIRST_FULL_HOUR], null, 1, null]);
    assert.equal(monitor.status().candleError, 'K 线读取失败：响应无效或网络失败');
    env.starts.length = 0;
    env.clock += 2 * DAY;
    await monitor.refreshCandles();
    assert.deepEqual(env.starts, [FIRST_FULL_HOUR, FIRST_FULL_HOUR], '进度没有推进，仍从头读');
    assert.deepEqual([monitor.candles(null)!.rows[0]!.time, monitor.candles(null)!.status, env.store.hynixCandles().length], [Math.ceil((clock + DAY) / HOUR) * HOUR, 'live', 23]);
  } finally { env.dispose(); }
});

test('行情服务的操作：monitor.hynix.binance.quote / candles 的分发与范围校验；旧操作 monitor.hynix.quote 仍给 Hyperliquid 报价', async () => {
  const env = hynixEnv();
  const data = createMonitorData({ fetchImpl: env.venues.fetch, now: () => env.clock, log: () => undefined });
  try {
    const signal = new AbortController().signal, end = Math.floor(env.clock / HOUR) * HOUR;
    const call = async (op: string, input: unknown) => await data.call(op, input, signal) as { ok: boolean; error?: { message: string }; value?: any };
    const quote = await call('monitor.hynix.binance.quote', null);
    assert.deepEqual([quote.ok, quote.value.source, quote.value.adr, quote.value.ordinary], [true, 'Binance', venuePrice('binance', 'SKHY', env.clock), venuePrice('binance', 'SKHYNIX', env.clock)]);
    assert.equal((await call('monitor.hynix.quote', null)).value.source, 'Hyperliquid');
    assert.equal((await call('monitor.hynix.binance.quote', {})).ok, false, '报价不带参数');
    const rows = await call('monitor.hynix.binance.candles', { start: end - 48 * HOUR, end });
    assert.deepEqual([rows.ok, rows.value.length, rows.value[0].time, rows.value.at(-1).time, rows.value[0].adr], [true, 48, end - 48 * HOUR, end - HOUR, venuePrice('binance', 'SKHY', end - 48 * HOUR)]);
    for (const [input, why] of [[{ start: end - HOUR + 1, end }, '未对齐'], [{ start: end, end }, '空范围'], [{ start: end - HOUR, end: end + HOUR }, '超过当前时刻'], [{ start: end - 402 * DAY, end }, '超过 401 天']] as const) {
      assert.match((await call('monitor.hynix.binance.candles', input)).error!.message, /海力士 K 线范围无效/, why);
    }
    assert.equal((await call('monitor.hynix.binance.candles', { start: end - HOUR, end, extra: 1 })).ok, false, '多余字段');
    assert.equal((await call('monitor.hynix.binance.candles', { start: end - HOUR })).ok, false, '缺字段');
  } finally { data.close?.(); env.dispose(); }
});

test('配置与接口：monitor.hynix 不带设置；只配海力士时其他市场 404；海力士接口 503 → 200，days 窗口与覆盖范围', async () => {
  const secretsFile = '/etc/tp/secrets.json';
  const config = parseServiceConfig({ secretsFile, monitor: { hynix: {} } });
  assert.deepEqual(config.monitor, { hynix: {} });
  assert.equal(monitorSummary(config.monitor), '，行情监控 海力士溢价（Binance SKHY / SKHYNIX）');
  for (const hynix of [{ refreshMs: 1 }, null, 1, []]) assert.throws(() => parseServiceConfig({ secretsFile, monitor: { hynix } }), /monitor\.hynix 无效/, JSON.stringify(hynix));

  const dir = mkdtempSync(join(tmpdir(), 'tp-monitor-hynix-'));
  // The clock is the test's: a 429 from Binance starts a one-minute cooldown that the recovery below has to outlast.
  let clock = Date.now();
  const venues = fakeAnthropicVenues({ now: () => clock });
  const runtime = openMonitor(config.monitor!, dir, { fetchImpl: venues.fetch, now: () => clock, log: () => undefined });
  const h = createHarness();
  const server = createExecutorServer({ executor: h.ex, accessToken: 'monitor-token-0003', views: { monitor: monitorViews(runtime) } });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = ((await fetch(`${base}/login?token=monitor-token-0003`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const get = async (path: string) => { const response = await fetch(base + path, { headers: { cookie } }); return { status: response.status, body: await response.json() as Record<string, any> }; };
    assert.equal((await fetch(`${base}/api/monitor/hynix/quote`)).status, 401);
    assert.deepEqual(await get('/api/monitor/state'), { status: 200, body: { markets: ['hynix'], anthropic: null, controls: { hynix: { market: 'hynix', enabled: true, revision: 0, error: null } } } });
    assert.deepEqual([(await get('/api/monitor/oil/candles?days=x')).status, (await get('/api/monitor/oil/quote')).body.message], [404, '本服务没有配置原油行情监控']);
    assert.deepEqual([(await get('/api/monitor/hynix/quote')).status, (await get('/api/monitor/hynix/quote')).body.message], [503, '尚未取得海力士报价，后台正在采集']);
    assert.equal((await get('/api/monitor/hynix/candles?days=7')).status, 503);
    for (const days of ['0', 'x', '401']) assert.equal((await get(`/api/monitor/hynix/candles?days=${days}`)).body.code, 'invalid_days', days);
    venues.hynixStatus = 429;
    await Promise.all([runtime.hynix!.refreshQuote(), runtime.hynix!.refreshCandles()]);
    assert.deepEqual(await get('/api/monitor/hynix/quote'), { status: 503, body: { code: 'quote_unavailable', message: '接口限流（HTTP 429）' } });
    assert.deepEqual(await get('/api/monitor/hynix/candles?known='), { status: 503, body: { code: 'candles_unavailable', message: 'K 线读取失败：接口限流（HTTP 429）' } });
    venues.hynixStatus = null;
    clock += 60_001;
    await runtime.hynix!.refreshQuote();
    await runtime.hynix!.refreshCandles();
    const quote = await get('/api/monitor/hynix/quote');
    assert.deepEqual([quote.status, quote.body.status, quote.body.source], [200, 'live', 'Binance']);
    const all = (await get('/api/monitor/hynix/candles')).body, week = (await get('/api/monitor/hynix/candles?days=7')).body;
    assert.deepEqual([all.status, all.windowDays, week.windowDays, week.coverage], ['live', undefined, 7, all.coverage]);
    // The page's rules accept what the service sends.
    assert.equal(hynixHistory(all).points.length, all.rows.length);
    assert.equal(hynixHistory(week).windowDays, 7);
    assert.equal(hynixQuote(quote.body).status, 'live');
    assert.deepEqual(Object.keys(monitorStatus(runtime)), ['anthropic', 'oil', 'goldoil', 'hynix', 'perpetual', 'controls']);
    assert.deepEqual([monitorStatus(runtime).oil, monitorStatus(runtime).hynix!.candleRows], [null, all.rows.length]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose();
    runtime.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('页面数据规则：K 线换算为溢价率与价差；缺口与过时提示照工作台；覆盖范围须与窗口一致；窗口够大才沿用旧读数', () => {
  const t0 = FIRST_FULL_HOUR, fetchedAt = new Date(t0 + 10 * HOUR).toISOString();
  const rows = [0, 1, 4].map(i => ({ time: t0 + i * HOUR, adr: 24.15, ordinary: 230 + i * 0 }));
  const coverage = { firstObservation: new Date(t0).toISOString(), lastObservation: new Date(t0 + 4 * HOUR).toISOString(), rows: 3 };
  const history = hynixHistory({ rows, fetchedAt, status: 'live', coverage, lastError: null });
  const { points } = history;
  assert.deepEqual([points.length, points[0]!.equivalent, history.status, history.windowDays], [3, 23, 'live', null]);
  assert.deepEqual(hynixWarnings(points, points, t0 + 5 * HOUR), ['历史行情存在 1 处缺口，图表保留断点；区间均值仅基于可用时段。']);
  // Only the hours the range shows count: a gap in the indicator warmup read before the range is not a gap of the range.
  assert.deepEqual(hynixWarnings(points.slice(2), points, t0 + 5 * HOUR), []);
  close(points[0]!.premium, 5); close(points[0]!.spread, 1.15);
  assert.deepEqual(hynixWarnings(points.slice(2), points, t0 + 8 * HOUR), ['最近一个共同小时距今超过 2 小时，请留意行情时间。']);
  assert.deepEqual(hynixWarnings(points.slice(0, 1), points, t0 + 5 * HOUR), [], 'staleness looks at the last hour read, not the last hour shown');
  assert.equal(hynixHistory({ rows, fetchedAt, status: 'snapshot', coverage, lastError: 'K 线读取失败：请求超时' }).lastError, 'K 线读取失败：请求超时');
  for (const bad of [
    { rows, fetchedAt, coverage: { ...coverage, rows: 4 } },
    { rows, fetchedAt, coverage: { ...coverage, lastObservation: fetchedAt } },
    { rows, fetchedAt, coverage: { ...coverage, firstObservation: new Date(t0 + HOUR).toISOString() } },
    { rows: [], fetchedAt, coverage },
    { rows, fetchedAt, coverage, windowDays: 0 },
    { rows, coverage },
  ]) assert.throws(() => hynixHistory(bad), JSON.stringify(bad));
  const windowed = hynixHistory({ rows: rows.slice(1), fetchedAt, status: 'live', windowDays: 28, coverage });
  assert.deepEqual([windowed.windowDays, windowed.coverage.rows], [28, 3]);
  assert.deepEqual([coversHynixRange(windowed, 7), coversHynixRange(windowed, 30), coversHynixRange(windowed, null), coversHynixRange(history, 30)], [true, false, false, true]);
  assert.throws(() => hynixQuote({ source: 'Hyperliquid', fetchedAt, adr: 1 }));
  assert.deepEqual([HYNIX_SPREAD_CHART.modes, HYNIX_SPREAD_CHART.intervalMs, HYNIX_SPREAD_CHART.tick.premium!(1.234)], [['premium', 'spread', 'price'], HOUR, '1.23%']);
});
