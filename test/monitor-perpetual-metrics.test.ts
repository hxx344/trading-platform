// Monitor M-5b1: the workbench's market-metrics service inside the perpetual collector, its cache file and its route. The
// service's own rules are the workbench's tests (test/perpetual/{market-metrics,metrics-reader}.test.mjs); these cover what
// this service adds: running state, the switch, the cache across restarts and the write-back at stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPerpetualMonitor } from '../src/monitor/perpetual.ts';
import { PERPETUAL_CACHE_FILE, openPerpetualCache } from '../src/monitor/perpetual-cache.ts';
import type { PerpetualContractCacheEntry } from '../src/vendor/perpetual-market-metrics-service.mjs';
import { parseServiceConfig } from '../src/service/config.ts';
import { closeMonitor, openMonitor, settleMonitor } from '../src/service/monitor.ts';
import { makeTempDir, removeTempDir, withTempDir } from './helpers/temp-dir.ts';
import { BTC_PAIRS as pairs, createMetricsFetch, createPerpetualOptions, expectInspectionRefused as refused, offlineFetch, until, withPerpetualHttpPair } from './helpers/monitor-perpetual.ts';

/** Binance and Bybit with one BTCUSDT quote each; their public 24h tickers and open interest answered from memory. */
function venues() {
  const requests: string[] = [];
  const options = createPerpetualOptions({ metrics: { fetchImpl: createMetricsFetch(requests) as never, intervalMs: 10 } });
  return { options, requests };
}
type Report = { legs: Record<string, { status: string; volume24h: { value: number | null }; openInterest: { value: number | null } }> };
const figures = (report: Report) => Object.fromEntries(Object.entries(report.legs).map(([key, leg]) => [key, [leg.status, leg.volume24h.value, leg.openInterest.value]]));
const ready = { 'binance:BTCUSDT': ['ready', 1234567, 890000], 'bybit:BTCUSDT': ['ready', 765432, 345678] };

test('采集器：运行时读市场指标；未运行 503，组合无效 400；停止时写回缓存，重开后同一服务先给缓存里的数值', async () => {
  const { options, requests } = venues();
  const saved = new Map<string, PerpetualContractCacheEntry>();
  const cache = { loadContractMetrics: (key?: string) => key === undefined ? [...saved.values()] : saved.has(key) ? [saved.get(key)!] : [], saveContractMetrics: (entry: PerpetualContractCacheEntry) => { saved.set(entry.key, structuredClone(entry)); } };
  const perpetual = createPerpetualMonitor({ ...options, cache });
  try {
    assert.deepEqual(await refused(perpetual.marketMetrics(pairs)), [503, '合约价差采集未运行，开启后再读取市场指标']);
    perpetual.start();
    await until(() => perpetual.snapshot().quotes.length === 2, '两腿报价');
    assert.deepEqual((await refused(perpetual.marketMetrics({ pairs: 'x' })))[0], 400);
    assert.deepEqual((await refused(perpetual.marketMetrics({ pairs: Array.from({ length: 31 }, () => pairs.pairs[0]) })))[0], 400, '至多 30 个组合');
    const first = await perpetual.marketMetrics(pairs) as Report;
    assert.deepEqual(Object.keys(first.legs).sort(), ['binance:BTCUSDT', 'bybit:BTCUSDT'], '两腿都登记');
    await until(async () => JSON.stringify(figures(await perpetual.marketMetrics(pairs) as Report)) === JSON.stringify(ready), '两腿指标就绪');
    perpetual.stop();
    await perpetual.settled();
    assert.deepEqual([...saved.keys()].sort(), ['binance:BTCUSDT', 'bybit:BTCUSDT'], '停止时写回两腿');
    assert.deepEqual((await refused(perpetual.marketMetrics(pairs)))[0], 503, '停止后');
    const before = requests.length;
    perpetual.start();
    await until(() => perpetual.snapshot().quotes.length === 2, '重开后两腿报价');
    assert.deepEqual(figures(await perpetual.marketMetrics(pairs) as Report), ready, '重开后先给已有数值');
    assert.ok(requests.length - before <= 3, '30 秒内不重复读取');
  } finally { perpetual.stop(); await perpetual.settled(); }
});

test('缓存库：重开后读回，坏行按缺失处理，无效或超长的条目拒绝写入', () => withTempDir('tp-perpetual-cache-', dir => {
  const file = join(dir, PERPETUAL_CACHE_FILE);
  const metric = { key: 'binance:BTCUSDT', lastAccessAt: 2000, value: { volume24h: { value: 0, currency: 'USDT' } }, readerState: { candles: [[1, 10]] } };
  const other = { key: 'bybit:BTCUSDT', lastAccessAt: 1000, value: {} };
  let cache = openPerpetualCache(file);
  try {
    cache.saveContractMetrics(metric); cache.saveContractMetrics(other);
    cache.close(); cache.close();
    cache = openPerpetualCache(file);
    assert.deepEqual(cache.loadContractMetrics('binance:BTCUSDT'), [metric]);
    assert.deepEqual(cache.loadContractMetrics(), [metric, other], '按最近访问在前');
    assert.deepEqual(cache.loadContractMetrics(undefined, 1), [metric]);
    assert.deepEqual(cache.loadContractMetrics('missing'), []);
    const inspection = new DatabaseSync(file);
    try { inspection.prepare('UPDATE contract_metrics_cache SET payload=? WHERE id=?').run(Buffer.from('corrupt'), 'bybit:BTCUSDT'); } finally { inspection.close(); }
    assert.deepEqual(cache.loadContractMetrics(), [metric], '坏行不返回');
    assert.throws(() => cache.saveContractMetrics({ ...metric, lastAccessAt: Number.NaN }), /Invalid/);
    assert.throws(() => cache.saveContractMetrics({ ...metric, key: '' }), /Invalid/);
    assert.throws(() => cache.saveContractMetrics({ ...metric, payload: 'x'.repeat(1_000_001) }), /size limit/);
    assert.deepEqual(cache.loadContractMetrics('binance:BTCUSDT'), [metric], '拒绝的写入不改已有条目');
  } finally { cache.close(); }
}));

test('服务层：缓存库打不开时只存内存并写日志；关闭时一并关掉缓存库，settleMonitor 等停止写回', async () => {
  const config = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { perpetual: {} } }).monitor!;
  const blocked = makeTempDir('tp-perpetual-blocked-');
  mkdirSync(join(blocked, PERPETUAL_CACHE_FILE));
  const lines: string[] = [];
  const { options } = venues();
  const memory = openMonitor(config, blocked, { fetchImpl: offlineFetch, log: line => lines.push(line), perpetualOptions: options });
  const dir = makeTempDir('tp-perpetual-file-');
  const runtime = openMonitor(config, dir, { fetchImpl: offlineFetch, log: () => undefined, perpetualOptions: venues().options });
  try {
    assert.equal(memory.perpetualCache, null);
    assert.ok(lines.some(line => line.includes(PERPETUAL_CACHE_FILE) && line.includes('只存内存')), '写日志');
    memory.perpetual!.start();
    await until(() => memory.perpetual!.snapshot().quotes.length === 2, '内存模式两腿报价');
    await until(async () => JSON.stringify(figures(await memory.perpetual!.marketMetrics(pairs) as Report)) === JSON.stringify(ready), '内存模式指标就绪');
    assert.match(String((await memory.perpetual!.marketMetrics(pairs)).storageError), /perpetual-cache\.sqlite.*只存内存/, '报告带只存内存的提示');
    assert.ok(runtime.perpetualCache);
    runtime.perpetual!.start();
    await until(() => runtime.perpetual!.snapshot().quotes.length === 2, '两腿报价');
    await until(async () => JSON.stringify(figures(await runtime.perpetual!.marketMetrics(pairs) as Report)) === JSON.stringify(ready), '指标就绪');
    assert.equal((await runtime.perpetual!.marketMetrics(pairs)).storageError, undefined, '缓存库正常时不带提示');
    runtime.perpetual!.stop();
    await settleMonitor(runtime);
    assert.deepEqual(runtime.perpetualCache!.loadContractMetrics().map(entry => entry.key).sort(), ['binance:BTCUSDT', 'bybit:BTCUSDT'], '写回缓存库');
    closeMonitor(runtime);
    assert.throws(() => runtime.perpetualCache!.loadContractMetrics(), '缓存库已关闭');
  } finally {
    memory.perpetual?.stop(); runtime.perpetual?.stop();
    await Promise.all([settleMonitor(memory), settleMonitor(runtime)]);
    closeMonitor(memory); closeMonitor(runtime);
    removeTempDir(blocked); removeTempDir(dir);
  }
});

test('接口：metrics 用 POST；须登录与页面请求标记；未运行 503，组合无效 400，未配置 404，关闭后 423', () => withPerpetualHttpPair('tp-perpetual-metrics-', venues().options, async ({ runtime, urls, cookies, call }) => {
  const metrics = (index: number, payload?: unknown, marker = true) => call(index, 'metrics', payload, marker);
  assert.equal((await fetch(`${urls[0]}/api/monitor/perpetual/metrics`, { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: JSON.stringify(pairs) })).status, 401, '须登录');
  assert.equal((await metrics(0, pairs, false)).status, 403, '须带页面请求标记');
  assert.deepEqual(await metrics(0, pairs), { status: 503, body: { code: 'unavailable', message: '合约价差采集未运行，开启后再读取市场指标' } });
  runtime.perpetual!.start();
  await until(() => runtime.perpetual!.snapshot().quotes.length === 2, '两腿报价');
  await until(async () => { const answer = await metrics(0, pairs); return answer.status === 200 && JSON.stringify(figures(answer.body as Report)) === JSON.stringify(ready); }, '接口给出两腿指标');
  const invalid = await metrics(0, { pairs: [{ base: 'BTC', longKey: 1 }] });
  assert.deepEqual([invalid.status, invalid.body.code], [400, 'invalid_request']);
  const raw = async (body: string) => { const response = await fetch(`${urls[0]}/api/monitor/perpetual/metrics`, { method: 'POST', headers: { cookie: cookies[0], 'x-pa-executor': '1', 'content-type': 'application/json' }, body }); return [response.status, (await response.json() as Record<string, unknown>).code]; };
  assert.deepEqual(await raw('{"pairs":'), [400, 'invalid_json'], '非法 JSON');
  assert.deepEqual(await raw(JSON.stringify({ pairs: [], pad: 'x'.repeat(20_000) })), [413, 'body_too_large'], '请求体超过上限');
  assert.equal((await metrics(0)).status, 404, 'metrics 不接受 GET');
  assert.equal((await metrics(1, pairs)).status, 404, '未配置合约价差');
  runtime.control.update('perpetual', { enabled: false, revision: 0 });
  assert.equal((await metrics(0, pairs)).status, 423, '关闭后');
}));

test('服务层：写回迟迟不结束时 settleMonitor 至多等 limitMs 就返回，停机不被拖住', async () => {
  const started = Date.now();
  await settleMonitor({ perpetual: { settled: () => new Promise<void>(() => undefined) } } as never, 50);
  assert.ok(Date.now() - started < 1_000, '按上限返回');
  await settleMonitor({ perpetual: null } as never);
});

test('运行监控即可预热跨所指标，首次打开筛选直接读到结果', async () => {
  const { options, requests } = venues();
  const monitor = createPerpetualMonitor(options);
  try {
    monitor.start();
    await until(() => requests.length >= 3, '浏览器没有登记过筛选时两所已采集');
    await new Promise(resolve => setImmediate(resolve));
    const first = await monitor.scannerData({ ...pairs, metrics: true, historyHours: [] });
    assert.deepEqual(figures({ legs: first.metrics }), ready);
    assert.equal(requests.length, 3);
  } finally { monitor.stop(); await monitor.settled(); }
});
