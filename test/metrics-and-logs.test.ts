import { CONTROL_COUNTERS_HEADER, createRuntimeCounters, createRuntimeDeltas, countersFrom } from '../src/core/runtime-metrics.ts';
import { createHealthWatch } from '../src/service/health-watch.ts';
// Tests for Wave 2 observability & logging (docs/observability.md):
// 1. 60s time-series metrics persistence (metrics-history.sqlite), 7-day & bounded pruning, downsampling, trend warnings, corrupt DB degradation.
// 2. Cross-process log aggregation (executor/market/dex/control/mev-worker), backward-compatible logs.sqlite upgrade & rollback,
//    traceId extraction & cross-process stitching, keyword/source/time filters, CSV formula injection defense, and read-token isolation.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  LOG_EXPORT_MAX_BYTES,
  LOG_EXPORT_MAX_ROWS,
  createProcessLogRing,
  extractTraceId,
  formatLogsCsv,
  formatLogsJson,
  sanitizeCsvCell,
  type ProcessLogEntry,
} from '../src/core/log-ring.ts';
import { createControl } from '../src/control/main.ts';
import { dexLogs } from '../src/dex/ipc.ts';
import { createDexServer } from '../src/dex/server.ts';
import type { HostStatus } from '../src/host-status.ts';
import { CONTROL_HEADER } from '../src/http-public.ts';
import { marketLogs } from '../src/market/ipc.ts';
import { createMarketServer } from '../src/market/server.ts';
import { READ_SCOPES, createReadTokens, readTokenAllows } from '../src/read-token.ts';
import { isImmutableView } from '../src/read-view-server.ts';
import { createLogAggregator } from '../src/service/log-aggregator.ts';
import {
  METRICS_HISTORY_FILE,
  METRICS_MAX_POINTS,
  METRICS_RETENTION_MS,
  METRICS_VIEW_CACHE_TTL_MS,
  computeMetricsAlerts,
  createMetricsSampler,
  createRestTelemetryTracker,
  metricsOpenError,
  openMetricsHistory,
  scanSqliteFootprint,
  type MetricsPoint,
} from '../src/service/metrics-history.ts';
import { createRuntimeSamples } from '../src/service/runtime-samples.ts';
import { createObservabilityWiring } from '../src/service/obs-wiring.ts';
import { createServiceLog } from '../src/service/service-log.ts';
import { buildChartGeometry, formatSignedMib, memorySeries, metricsHistoryPath, runtimeSeries } from '../web/src/operations/metrics-trend-model.ts';
import {
  buildLogsUrl,
  buildTraceTimeline,
  formatOffsetMs,
  matchesLogCriteria,
  mergeCsvExportText,
  mergeJsonExportText,
  mergeLogRows,
  mergeLogSources,
  toControlLogLines,
} from '../web/src/operations/logs-query-model.ts';
import { fileURLToPath } from 'node:url';
import { readSourceGraph, runtimeGraph } from './architecture-graph.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';

const START = Date.UTC(2026, 11, 18, 4, 0, 0);
const MiB = 1024 * 1024;

function tempSocket(dir: string, label: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\tp-obs-${label}-${randomUUID()}`
    : join(dir, `${label}.sock`);
}

function makeHostStatus(at: number, rssBytes = 160 * MiB, loopP99 = 14.5): HostStatus {
  return {
    generatedAt: at,
    cpu: { usagePercent: 22.4, cores: 4, loadAverage: [0.5, 0.4, 0.3] },
    memory: {
      totalBytes: 8 * 1024 * MiB,
      availableBytes: 5 * 1024 * MiB,
      usedBytes: 3 * 1024 * MiB,
      usedPercent: 37.5,
      swap: null,
    },
    disks: [{ id: 'data', label: '数据目录', totalBytes: 100 * 1024 * MiB, availableBytes: 60 * 1024 * MiB, usedBytes: 40 * 1024 * MiB, usedPercent: 40 }],
    uptimeSeconds: 86_400,
    process: { rssBytes, heapUsedBytes: 64 * MiB, uptimeSeconds: 3_600, loopDelayMs: { mean: 4.1, p99: loopP99, max: 35 } },
  };
}

test('时序指标：采样落盘、SQLite PRAGMA 护栏、7 天裁剪与降采样保峰', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-metrics-hist-'));
  const file = join(dir, METRICS_HISTORY_FILE);
  const clock = { now: START };
  writeFileSync(join(dir, 'executor-live.sqlite'), Buffer.alloc(120_000, 1));
  writeFileSync(join(dir, 'executor-live.sqlite-wal'), Buffer.alloc(30_000, 2));
  writeFileSync(join(dir, 'monitor.sqlite'), Buffer.alloc(45_000, 3));
  writeFileSync(join(dir, 'ignore-me.txt'), Buffer.alloc(99_999, 4));

  const history = openMetricsHistory({ file, now: () => clock.now, log() {} });
  try {
    // 校验 SQLite 护栏 PRAGMA（WAL + 4 MiB journal_size_limit + -512 cache_size + FILE temp_store）
    const pragmas = history.pragmas();
    assert.equal(pragmas.journalMode, 'wal');
    assert.equal(pragmas.journalSizeLimit, 4194304);
    assert.equal(pragmas.cacheSize, -512);
    assert.equal(pragmas.tempStore, 1);

    const tracker = createRestTelemetryTracker();
    tracker.observeLogLine('Binance 永续资金费接口限流 HTTP 429', 'problem');
    tracker.observeLogLine('Binance WAF 403 冷却中', 'problem');
    tracker.observeLogLine('Gate 盘口读取失败 HTTP 502', 'problem');
    let wsTotal = 4;
    const sampler = createMetricsSampler(history, {
      dataDir: dir,
      readHost: async () => makeHostStatus(clock.now, 190 * MiB, 18.2),
      readMarketProcess: () => ({ rss: 130 * MiB, heapUsed: 50 * MiB, loopDelayMs: 9.5 }),
      readDexProcess: () => ({ rss: 210 * MiB, heapUsed: 80 * MiB, loopDelayMs: 11.1 }),
      readPerpetual: () => ({
        running: true,
        quotes: 300,
        clients: 1,
        connections: 6,
        venues: [
          { id: 'binance', status: 'live', marketCount: 200, reconnects: wsTotal, lastMessageAt: clock.now, error: null, lastProtocolError: null },
          { id: 'bybit', status: 'disabled', marketCount: 0, reconnects: 99, lastMessageAt: null, error: null, lastProtocolError: null },
        ],
      }),
      restTracker: tracker,
      now: () => clock.now,
    });

    await sampler.sampleOnce();
    clock.now += 60_000;
    wsTotal = 7; // +3 reconnects
    tracker.record('okx', '429');
    await sampler.sampleOnce();

    // 模拟永续采集器重启后 reconnects 归零，delta 不得出现负数
    clock.now += 60_000;
    wsTotal = 2;
    await sampler.sampleOnce();

    const view = history.query({ range: '1h' });
    assert.equal(view.available, true);
    assert.equal(view.points.length, 3);
    assert.equal(view.summary.totalRest429, 2);
    assert.equal(view.summary.totalRest403, 1);
    assert.equal(view.summary.totalRestErrors, 1);
    assert.equal(view.summary.totalWsReconnects, 5); // 0 + 3 + 2
    assert.equal(view.points[0]!.wsLiveVenues, 1);
    assert.equal(view.points[0]!.wsTotalVenues, 1);
    assert.ok(view.latest);
    assert.equal(view.latest.memAvailBytes, 5 * 1024 * MiB);
    assert.equal(view.points[0]?.marketHeapBytes, 50 * MiB);
    // executor-live.sqlite (120k + 30k wal) 应合并展示且仅返回文件名，不含路径
    const topExec = view.latest.sqliteTop.find(f => f.name === 'executor-live.sqlite');
    assert.equal(topExec?.bytes, 150_000);
    assert.ok(!JSON.stringify(view).includes(dir), '指标响应严禁包含绝对路径');

    // 验证 7 天保留期自动裁剪
    clock.now += METRICS_RETENTION_MS + 120_000;
    await sampler.sampleOnce();
    history.prune(clock.now);
    const afterPrune = history.query({ range: '7d' });
    assert.equal(afterPrune.points.length, 1);

    // 验证大样本量降采样不超过 METRICS_MAX_POINTS 且保留峰值
    const base = clock.now;
    for (let i = 1; i <= 400; i++) {
      clock.now = base + i * 60_000;
      history.record({
        ts: clock.now,
        cpuPct: i === 200 ? 91.5 : 15,
        memUsedPct: 40,
        memAvailBytes: 4 * 1024 * MiB,
        diskUsedPct: 45,
        execRssBytes: i === 200 ? 310 * MiB : 150 * MiB,
        execHeapBytes: (i === 201 ? 140 : 70) * MiB,
        execLoopP99Ms: i === 200 ? 88 : 10,
        marketRssBytes: null,
        marketHeapBytes: null,
        marketLoopP99Ms: null,
        dexRssBytes: null,
        dexHeapBytes: null,
        dexLoopP99Ms: null,
        rest429Delta: 1,
        rest403Delta: 0,
        restErrorDelta: 0,
        wsReconnectDelta: 1,
        wsReconnectTotal: i,
        wsLiveVenues: 8,
        wsTotalVenues: 8,
        sqliteTotalBytes: 20 * MiB,
        sqliteTop: [{ name: 'logs.sqlite', bytes: 20 * MiB }],
      });
    }
    const downsampled = history.query({ range: '24h' });
    assert.ok(downsampled.points.length <= METRICS_MAX_POINTS);
    assert.equal(downsampled.summary.totalRest429, 400);
    assert.ok(downsampled.points.some(pt => pt.execRssBytes === 310 * MiB), '降采样须保留 RSS 峰值');
    assert.ok(downsampled.points.some(pt => pt.execHeapBytes === 140 * MiB), 'JS 堆单独保峰');
    assert.ok(downsampled.points.some(pt => pt.execLoopP99Ms === 88), '降采样须保留事件循环 p99 峰值');

    const footprint = await scanSqliteFootprint(dir);
    assert.ok(footprint.totalBytes !== null && footprint.totalBytes >= 195_000);
    assert.ok(footprint.top.every(item => !item.name.includes('/') && !item.name.includes('\\')));
  } finally {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('事件循环告警说明实际命中次数，区分中位数触发、等于阈值和缺样', () => {
  const alert = (...values: (number | null)[]) => computeMetricsAlerts(
    healthyPoints().slice(0, values.length).map((p, i) => ({ ...p, execLoopP99Ms: values[i]! })),
  ).find(a => a.id === 'loop-executor');
  const spike = alert(51.4, 59, 52.8, 337.9, 210);
  assert.equal(spike?.severity, 'critical');
  assert.equal(spike?.value, 59);
  assert.equal(spike?.detail, '近 5 分钟 5 次有效采样中，2 次达到 120 ms，中位数 59.0 ms');
  assert.doesNotMatch(spike!.title, /持续/);
  assert.match(alert(null, 100, 140)?.detail ?? '', /2 次有效采样中，中位数 120.0 ms 达到 120 ms 阈值/);
  assert.match(alert(50, 50, 50, null)?.detail ?? '', /3 次达到 50 ms/);
  assert.match(alert(40, 60, 40, 60)?.detail ?? '', /中位数 50.0 ms 达到 50 ms/);
  assert.equal(alert(null, null, null), undefined);
  assert.equal(alert(10, 10, 10, 130, 10), undefined);
});

test('MCP 运行采样有限容量，按时间向前翻页，同毫秒替换，时钟回拨与过期明确标记', () => {
  let now = START;
  const samples = createRuntimeSamples(() => now);
  assert.equal(samples.page(null).stale, true);
  const sample = { ...healthyPoints()[0]!, rest429Delta: 0, rest403Delta: 0, restErrorDelta: 0,
    wsReconnectDelta: 0, wsReconnectTotal: 0, sqliteTop: [{ name: 'sensitive.sqlite', bytes: 123 }] };
  for (let i = 0; i <= 1440; i++) samples.append({ ...sample, ts: now = START + i * 60_000 });
  samples.append({ ...sample, ts: now, execLoopP99Ms: 100 }, {
    radar: { symbols: 4, points: 10, bytes: 1024 }, funding: { hydrating: true, series: 28 },
  });
  const page = samples.page(null);
  assert.equal(page.stale, false);
  assert.equal(page.points.length, 90);
  const last = page.points.at(-1)!;
  assert.deepEqual([last.radarSymbols, last.radarPoints, last.radarArrayBytes, last.fundingHydrating, last.fundingSeries, last.p99Ms],
    [4, 10, 1024, 1, 28, 100]);
  assert.doesNotMatch(JSON.stringify(page), /sqlite|sensitive/i);
  assert.equal(samples.page(page.nextBefore).points.at(-1)!.ts, page.nextBefore! - 60_000);
  assert.equal(samples.page(START + 60_000).points.length, 0);
  now += 121_000;
  assert.equal(samples.page(null).stale, true);
  now = START;
  assert.equal(samples.page(null).stale, true);
  samples.append({ ...sample, ts: now });
  assert.deepEqual(samples.page(null).points.map(p => p.ts), [START]);
});

function healthyPoints(): MetricsPoint[] {
  return Array.from({ length: 6 }, (_, i) => ({
    ts: START + i * 60_000,
    cpuPct: 12,
    memUsedPct: 35,
    memAvailBytes: 3000 * MiB,
    diskUsedPct: 40,
    execRssBytes: 180 * MiB,
    execHeapBytes: 70 * MiB,
    execLoopP99Ms: 12,
    marketRssBytes: 140 * MiB,
    marketHeapBytes: 55 * MiB,
    marketLoopP99Ms: 10,
    dexRssBytes: 220 * MiB,
    dexHeapBytes: 90 * MiB,
    dexLoopP99Ms: 15,
    rest429: 0,
    rest403: 0,
    restErrors: 0,
    wsReconnects: 0,
    wsLiveVenues: 11,
    wsTotalVenues: 11,
    sqliteTotalBytes: 40 * MiB + i * MiB,
  }));
}

test('时序指标：趋势预警识别高水位 RSS、SQLite 急增、事件循环 p99 偏高、429/403 突增与 WS 重连风暴', () => {
  const healthy = healthyPoints();
  assert.deepEqual(computeMetricsAlerts(healthy), []);

  const degraded: MetricsPoint[] = healthy.map((pt, i) => ({
    ...pt,
    memAvailBytes: 400 * MiB,
    memUsedPct: 95,
    execRssBytes: 460 * MiB,
    marketLoopP99Ms: 135,
    rest429: i >= 3 ? 6 : 0,
    rest403: i === 5 ? 4 : 0,
    wsReconnects: i >= 2 ? 4 : 0,
    sqliteTotalBytes: 50 * MiB + i * 120 * MiB,
  }));
  const alerts = computeMetricsAlerts(degraded);
  const byMetric = new Map(alerts.map(a => [a.metric, a]));
  assert.equal(byMetric.get('rss')?.severity, 'critical');
  assert.equal(byMetric.get('loop_delay')?.severity, 'critical');
  assert.equal(byMetric.get('rate_limit')?.severity, 'critical');
  assert.equal(byMetric.get('ws_reconnect')?.severity, 'critical');
  assert.equal(byMetric.get('sqlite')?.severity, 'critical');
});

test('内存预警只使用同点余量和 RSS，区分余量充足、相对紧张、未知与短暂尖峰', () => {
  const high = healthyPoints().map(p => ({ ...p, execRssBytes: 581 * MiB, marketRssBytes: 448 * MiB, dexRssBytes: 560 * MiB }));
  const levels = (points: MetricsPoint[]) => computeMetricsAlerts(points).map(a => [a.id, a.severity]);
  assert.deepEqual(levels(high), [['rss-executor', 'warn'], ['rss-dex', 'warn']]);
  const low = high.map(p => ({ ...p, memAvailBytes: 512 * MiB, memUsedPct: 94 }));
  assert.deepEqual(levels(low), [
    ['host-memory', 'warn'], ['rss-executor', 'critical'], ['rss-market', 'warn'], ['rss-dex', 'critical'],
  ]);
  assert.deepEqual(levels(high.map(p => ({ ...p, memAvailBytes: 1024 * MiB, memUsedPct: 90 }))), levels(low));
  assert.deepEqual(levels(high.map(p => ({ ...p, memAvailBytes: 3072 * MiB, memUsedPct: 93 }))), levels(high));
  assert.deepEqual(levels(healthyPoints().map(p => ({ ...p, memAvailBytes: 256 * MiB }))), [['host-memory', 'critical']]);
  assert.deepEqual(levels(low.slice(0, 2)), [], '两个点不宣称持续超线');
  assert.deepEqual(levels(low.map((p, i) => i < 3 ? { ...p, execRssBytes: 0, marketRssBytes: 0, dexRssBytes: 0 } : high[i]!)), levels(high));
  const unknown = computeMetricsAlerts(high.map(p => ({ ...p, memAvailBytes: null })));
  assert.equal(unknown[0]?.severity, 'critical');
  assert.match(unknown[0]!.detail, /可用内存信息不足/);
  assert.deepEqual(levels(high.map(p => ({ ...p, memAvailBytes: 600 * MiB, memUsedPct: null }))), levels(high.map(p => ({ ...p, memAvailBytes: null }))));
  assert.deepEqual(computeMetricsAlerts(low, { recentAnchorTs: START + 11 * 60_000 }), []);
});

test('SQLite 总量与增长独立触发，缺测不计作 0', () => {
  const points = healthyPoints();
  const alerts = (start: number | null, end: number | null) => computeMetricsAlerts([
    { ...points[0]!, sqliteTotalBytes: start === null ? null : Math.round(start * MiB) },
    { ...points[1]!, sqliteTotalBytes: end === null ? null : Math.round(end * MiB) },
  ]).map(a => [a.id, a.severity, a.threshold / MiB]);
  const total = ['sqlite-total', 'critical', 2048];
  assert.deepEqual(alerts(2716.3, 2800.4), [total]);
  assert.deepEqual(alerts(2800, 2800), [total]);
  assert.deepEqual(alerts(3000, 2048), [total]);
  assert.deepEqual(alerts(1536, 2048), [total, ['sqlite-growth', 'critical', 512]]);
  assert.deepEqual(alerts(1920, 2048), [total, ['sqlite-growth', 'warn', 128]]);
  assert.deepEqual(alerts(100, 132), [['sqlite-growth', 'warn', 32]]);
  assert.deepEqual(alerts(200, 260), [['sqlite-growth', 'warn', 60]]);
  assert.deepEqual(alerts(200, 259), []);
  assert.deepEqual(alerts(100, null), []);
  assert.deepEqual(alerts(null, 1000), []);
  assert.deepEqual(alerts(null, 2100), [total]);
});

test('SQLite 分库按真实首尾计算，覆盖前五之外、合并 WAL/SHM、增减、旧榜单和失败恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-metrics-files-'));
  const dataDir = join(dir, 'files');
  const file = join(dir, METRICS_HISTORY_FILE);
  let now = START;
  const history = openMetricsHistory({ file, now: () => now, log() {} });
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); history.close(); rmSync(dir, { recursive: true, force: true }); });
  const sampler = createMetricsSampler(history, {
    dataDir, readHost: async () => makeHostStatus(now), restTracker: createRestTelemetryTracker(), now: () => now,
  });
  mkdirSync(dataDir);
  for (let i = 0; i < 5; i++) writeFileSync(join(dataDir, `big${i}.sqlite`), Buffer.alloc(10_000));
  const put = (name: string, bytes: number) => writeFileSync(join(dataDir, name), Buffer.alloc(bytes));
  put('small.sqlite', 100);
  put('small.sqlite-wal', 30);
  put('small.sqlite-shm', 20);
  put('removed.sqlite', 2000);
  await sampler.sampleOnce();
  const query = () => history.query({ range: '1h' });
  assert.equal(query().latest!.sqliteByFile.rows.length, 7);
  assert.ok(query().latest!.sqliteByFile.rows.every(f => f.growthBytes === null));
  const raw = db.prepare('SELECT sqlite_top_json FROM metrics_samples WHERE ts = ?').get(START)!;
  const saved = JSON.parse(String(raw.sqlite_top_json));
  assert.equal(saved.length, 5);
  assert.deepEqual(saved, query().latest!.sqliteTop, '旧版 SELECT * 只读取前五名');
  const extra = db.prepare('SELECT files_json FROM metrics_sqlite_extra WHERE ts = ?');
  assert.equal(JSON.parse(String(extra.get(START)!.files_json)).length, 2);
  await sampler.sampleOnce();
  assert.equal(query().latest!.sqliteByFile.rows.length, 7, '同一时间重新写入不重复或丢失明细');
  now += 60_000;
  put('small.sqlite-wal', 9900);
  await sampler.sampleOnce();
  now += 60_000;
  put('small.sqlite-wal', 430);
  put('big1.sqlite', 9000);
  put('new.sqlite', 200);
  rmSync(join(dataDir, 'removed.sqlite'));
  await sampler.sampleOnce();
  const view = query();
  const report = view.latest!.sqliteByFile;
  assert.equal(report.from, START);
  assert.equal(report.to, now);
  assert.equal(report.coverage, 'complete');
  assert.equal(view.latest!.sqliteTop.length, 5);
  const row = (name: string) => report.rows.find(f => f.name === name);
  assert.deepEqual(row('small.sqlite'), { name: 'small.sqlite', startBytes: 150, endBytes: 550, growthBytes: 400 });
  assert.equal(row('new.sqlite')?.growthBytes, 200);
  assert.equal(row('removed.sqlite')?.growthBytes, -2000);
  assert.equal(row('big1.sqlite')?.growthBytes, -1000);
  assert.equal(report.rows.reduce((n, f) => n + f.growthBytes!, 0), view.summary.sqliteGrowthBytes);

  const replaceFirst = db.prepare('UPDATE metrics_samples SET sqlite_top_json = ? WHERE ts = ?');
  replaceFirst.run(JSON.stringify(saved), START);
  assert.equal(extra.get(START), undefined, '回滚后同一时刻改写旧列使原清单失效');
  const legacy = query().latest!.sqliteByFile;
  assert.equal(legacy.coverage, 'partial');
  assert.equal(legacy.rows.find(f => f.name === 'small.sqlite')?.growthBytes, null);
  assert.equal(legacy.rows.find(f => f.name === 'big1.sqlite')?.growthBytes, -1000);
  replaceFirst.run(JSON.stringify([{ name: '../private.sqlite', bytes: 9000 }]), START);
  assert.ok(!JSON.stringify(query()).includes('private.sqlite'));
  replaceFirst.run('broken', START);
  assert.ok(query().latest!.sqliteByFile.rows.every(f => f.growthBytes === null));
  now += 60_000;
  rmSync(dataDir, { recursive: true });
  await sampler.sampleOnce();
  assert.equal(query().latest!.sqliteByFile.coverage, 'unavailable');
  assert.equal(query().points.at(-1)!.sqliteTotalBytes, null);
  assert.equal(query().summary.sqliteGrowthBytes, null);
  now += 60_000;
  mkdirSync(dataDir);
  put('recovered.sqlite', 4096);
  await sampler.sampleOnce();
  now = START + 3600_000 + 3 * 60_000;
  assert.equal(query().summary.sqliteGrowthBytes, null, '区间起点为失败扫描，恢复不能报成从零增长');
  assert.equal(query().latest!.sqliteByFile.rows[0]?.startBytes, null);
  assert.ok(extra.get(START + 60_000));
  history.prune(now + METRICS_RETENTION_MS);
  assert.equal(db.prepare('SELECT count(*) AS n FROM metrics_sqlite_extra').get()!.n, 0);
});

test('大量分库明细不进入旧版全量读取的列，附表写入失败时不留下半条采样', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-metrics-extra-'));
  const file = join(dir, METRICS_HISTORY_FILE);
  const history = openMetricsHistory({ file, now: () => START, log() {} });
  const admin = new DatabaseSync(file);
  t.after(() => { admin.close(); history.close(); rmSync(dir, { recursive: true, force: true }); });
  const sampler = createMetricsSampler(history, {
    dataDir: dir, now: () => START, readHost: async () => makeHostStatus(START), restTracker: createRestTelemetryTracker(),
  });
  const initial = await sampler.sampleOnce();
  const files = Array.from({ length: 512 }, (_, i) => ({ name: String(i).padStart(113, 'x') + '.sqlite', bytes: 4096 }));
  const sample = { ...initial, sqliteFiles: files, sqliteTotalBytes: 512 * 4096 };
  admin.exec("CREATE TRIGGER fail_extra BEFORE INSERT ON metrics_sqlite_extra BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.equal(history.record(sample), false);
  assert.equal(history.query().latest!.sqliteTotalBytes, initial.sqliteTotalBytes);
  assert.equal(history.query().writes.failing, true);
  admin.exec('DROP TRIGGER fail_extra');
  assert.equal(history.record(sample), true);
  assert.equal(history.query().latest!.sqliteByFile.rows.length, 512);
  const row = admin.prepare('SELECT * FROM metrics_samples').get()!;
  assert.ok(String(row.sqlite_top_json).length < 1024);
  assert.equal(JSON.parse(String(row.sqlite_top_json)).length, 5);
});

test('进程堆与 RSS 对照跳过失败、过期和未来快照，缺口断线', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-metrics-fresh-'));
  let now = START;
  const probe = { ok: true, checkedAt: START, lastOkAt: START, restarts: 0, error: null, process: { rss: 410 * MiB, heapUsed: 80 * MiB, loopDelayMs: 10 } };
  const obs = createObservabilityWiring({
    dataDir, now: () => now, readHost: async () => makeHostStatus(START),
    health: { view: () => ({ control: null, market: probe, dex: probe, incidents: [] }) }, log() {},
  });
  t.after(() => { obs.close(); rmSync(dataDir, { recursive: true, force: true }); });
  await obs.sampler!.sampleOnce();
  now += 60_000;
  await obs.sampler!.sampleOnce();
  now += 60_000;
  probe.checkedAt = now;
  probe.ok = false;
  await obs.sampler!.sampleOnce();
  now += 60_000;
  probe.ok = true;
  probe.checkedAt = now + 1;
  await obs.sampler!.sampleOnce();
  now += 60_000;
  probe.checkedAt = now;
  await obs.sampler!.sampleOnce();
  const view = obs.metricsHistory('1h');
  assert.equal(view.latest!.memAvailBytes, null);
  assert.equal(view.latest!.memUsedPct, null);
  assert.equal(view.points.at(-1)!.execHeapBytes, null);
  assert.deepEqual(view.points.map(p => p.marketRssBytes), [410 * MiB, null, null, null, 410 * MiB]);
  assert.deepEqual(view.points.map(p => p.dexHeapBytes), [80 * MiB, null, null, null, 80 * MiB]);
  const geom = buildChartGeometry(view.points, memorySeries('market'), view.from, view.to, 64);
  assert.equal(geom.seriesPaths.length, 2);
  assert.ok(geom.seriesPaths.every(s => /^M[\d.]+ [\d.]+ M[\d.]+ [\d.]+$/.test(s.path)));
  assert.ok(geom.seriesPaths.every(s => s.isolated.length === 2));
  const lone = buildChartGeometry([view.points[1]!, view.points[0]!, view.points[1]!].map((p, index) =>
    ({ ...p, ts: START + index * 60_000 })), memorySeries('market'), START, now, 64);
  assert.ok(lone.seriesPaths.every(s => s.isolated.length === 1 && s.isolated[0]!.x === lone.xOf(START + 60_000)));
  const gap = buildChartGeometry([view.points[0]!, view.points.at(-1)!], memorySeries('dex'), START - METRICS_RETENTION_MS, now, 64);
  assert.ok(gap.seriesPaths.every(s => s.path.split('M').length === 3), '7 天视图里仅有两次原始采样时，不得连接缺失的分钟');
  assert.equal(formatSignedMib(4096), '+4.0 KiB');
  assert.equal(formatSignedMib(-4096), '-4.0 KiB');
  assert.equal(formatSignedMib(null), '—');
});

test('时序指标：坏库降级、写库失败恢复与诊断脱敏不泄露路径', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-metrics-bad-'));
  try {
    const badDir = join(dir, 'corrupt');
    mkdirSync(badDir);
    const badFile = join(badDir, METRICS_HISTORY_FILE);
    writeFileSync(badFile, 'not a valid sqlite database payload');
    const logs: string[] = [];
    const obs = createObservabilityWiring({
      dataDir: badDir,
      readHost: async () => makeHostStatus(START),
      health: { view: () => ({ market: null, control: null, incidents: [] }) },
      log: line => logs.push(line),
      now: () => START,
    });
    try {
      const view = obs.metricsHistory('24h');
      assert.equal(view.available, false);
      assert.ok(view.error && view.error.length > 0);
      assert.ok(!view.error.includes(badDir), '坏库错误不得暴露完整数据目录路径');
      assert.equal(logs.length, 1);
    } finally {
      obs.close();
    }

    const sanitized = metricsOpenError(new Error(`unable to open ${badFile} token=secret123`), badFile);
    assert.ok(!sanitized.includes(badDir));
    assert.ok(!sanitized.includes('secret123'));

    // 写库失败降级与恢复
    const okFile = join(dir, 'retry.sqlite');
    const history = openMetricsHistory({ file: okFile, now: () => START, log() {} });
    const admin = new DatabaseSync(okFile);
    try {
      admin.exec("CREATE TRIGGER block_metrics BEFORE INSERT ON metrics_samples BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const ok1 = history.record({
        ts: START, cpuPct: 10, memUsedPct: 20, memAvailBytes: 1000, diskUsedPct: 30,
        execRssBytes: 100 * MiB, execHeapBytes: 40 * MiB, execLoopP99Ms: 5,
        marketRssBytes: null, marketHeapBytes: null, marketLoopP99Ms: null,
        dexRssBytes: null, dexHeapBytes: null, dexLoopP99Ms: null,
        rest429Delta: 0, rest403Delta: 0, restErrorDelta: 0,
        wsReconnectDelta: 0, wsReconnectTotal: 0, wsLiveVenues: null, wsTotalVenues: null,
        sqliteTotalBytes: 1000, sqliteTop: [],
      });
      assert.equal(ok1, false);
      assert.equal(history.query({ range: '1h' }).writes.failing, true);
      admin.exec('DROP TRIGGER block_metrics');
      const ok2 = history.record({
        ts: START + 60_000, cpuPct: 10, memUsedPct: 20, memAvailBytes: 1000, diskUsedPct: 30,
        execRssBytes: 100 * MiB, execHeapBytes: 40 * MiB, execLoopP99Ms: 5,
        marketRssBytes: null, marketHeapBytes: null, marketLoopP99Ms: null,
        dexRssBytes: null, dexHeapBytes: null, dexLoopP99Ms: null,
        rest429Delta: 0, rest403Delta: 0, restErrorDelta: 0,
        wsReconnectDelta: 0, wsReconnectTotal: 0, wsLiveVenues: null, wsTotalVenues: null,
        sqliteTotalBytes: 1000, sqliteTop: [],
      });
      assert.equal(ok2, true);
      assert.equal(history.query({ range: '1h' }).writes.failing, false);
    } finally {
      admin.close();
      history.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('日志存储：向后兼容旧版 logs.sqlite 升级与回滚写入，自动提取 traceId 与跨源筛选', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-logs-compat-'));
  const file = join(dir, 'logs.sqlite');
  try {
    // 先创建 v0.307.1 旧版 4 列表结构并写入旧日志
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE lines (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT NOT NULL, text TEXT NOT NULL);
      INSERT INTO lines (at, level, text) VALUES (${START}, 'info', '旧版启动日志');`);
    legacy.close();

    const clock = { now: START + 10_000 };
    const log = createServiceLog({ file, now: () => clock.now });
    try {
      const uuid = 'a1b2c3d4-e5f6-4789-abcd-1234567890ef';
      assert.equal(extractTraceId(`提交订单 requestId=${uuid} 成功`), uuid);
      assert.equal(extractTraceId('原油任务 jobId=job-oil-9988 执行完成'), 'job-oil-9988');
      assert.equal(extractTraceId('对冲委托 orderId=ORD776655 成交'), 'ORD776655');
      assert.equal(extractTraceId('收到响应 HTTP 403 与代码 1006'), null);

      log.append(`收到下单请求 requestId=${uuid} symbol=CL`);
      clock.now += 500;
      log.append(`行情快照就绪 requestId=${uuid} bid=70.1`, { source: 'market' });
      clock.now += 500;
      log.append(`DEX 转发完成 requestId=${uuid}`, { source: 'dex' });
      clock.now += 500;
      log.append(`mev-remote: 区块扫描超时 100% _wildcard_ orderId=ORD776655`);

      // 验证旧版行回填为 source='executor'
      const execOnly = log.query({ source: 'executor' });
      assert.ok(execOnly.items.some(row => row.text === '旧版启动日志'));
      assert.ok(execOnly.items.every(row => row.source === 'executor'));

      // 验证 mev-remote 自动归类为 mev-worker 且 %/_ 关键词不被当作 SQL 通配符
      const mevRows = log.query({ source: 'mev-worker', q: '100% _wildcard_' });
      assert.equal(mevRows.items.length, 1);
      assert.equal(mevRows.items[0]!.traceId, 'ORD776655');

      // 验证跨进程 traceId 串联
      const traced = log.query({ traceId: uuid });
      assert.equal(traced.items.length, 3);
      assert.deepEqual(traced.items.map(r => r.source).sort(), ['dex', 'executor', 'market']);

      // 验证时间窗筛选
      const windowed = log.query({ from: START + 10_200, to: START + 11_100 });
      assert.equal(windowed.items.length, 2);

      // 模拟回滚至 v0.307.1：旧版 3 列 INSERT 仍可无损写入
      const rollbackDb = new DatabaseSync(file);
      try {
        rollbackDb.prepare('INSERT INTO lines (at, level, text) VALUES (?, ?, ?)').run(START + 20_000, 'info', '回滚后旧版写入');
      } finally {
        rollbackDb.close();
      }
      assert.ok(log.query({ source: 'executor', q: '回滚后旧版写入' }).items.length === 1);
    } finally {
      log.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('跨进程日志聚合：market 与 dex 环形缓冲拉取、去重、旧版 404 平滑降级与超时隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-logs-ipc-'));
  const marketSock = tempSocket(dir, 'market');
  const dexSock = tempSocket(dir, 'dex');
  const legacySock = tempSocket(dir, 'legacy404');
  const slowSock = tempSocket(dir, 'slow');

  const marketRing = createProcessLogRing({ source: 'market', now: () => START + 1_000 });
  const dexRing = createProcessLogRing({ source: 'dex', now: () => START + 2_000 });
  const trace = 'req-trace-cross-001';
  marketRing.append(`行情推送更新 traceId=${trace}`);
  dexRing.append(`DEX 价差评估失败 traceId=${trace}`);

  const marketServer = createMarketServer({}, 'test-market', { logs: opts => marketRing.list(opts) });
  const dexServer = createDexServer({
    page: async () => ({ status: 200, body: {} }),
    token: () => true,
    tokenDigest: () => null,
    crash: () => null,
    logs: opts => dexRing.list(opts),
  }, 'test-dex');
  const legacy404Server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: '未知操作' }));
  });
  const slowServer = createServer((_req, _res) => { /* intentionally hang to test timeout */ });

  marketServer.server.listen(marketSock);
  dexServer.server.listen(dexSock);
  legacy404Server.listen(legacySock);
  slowServer.listen(slowSock);
  await Promise.all([
    once(marketServer.server, 'listening'),
    once(dexServer.server, 'listening'),
    once(legacy404Server, 'listening'),
    once(slowServer, 'listening'),
  ]);

  const watch = createHealthWatch({ marketSocketPath: marketSock, dexSocketPath: dexSock, notify() {} });
  await watch.tick();
  assert.ok(watch.counters().market?.instance);
  assert.ok(watch.counters().dex?.instance);
  assert.ok(!JSON.stringify(watch.view()).includes(watch.counters().market!.instance));
  const serviceLog = createServiceLog({ file: join(dir, 'logs.sqlite'), now: () => START + 3_000 });
  serviceLog.append(`执行器开始下单 traceId=${trace}`);

  try {
    // 验证真实 IPC 读取
    const mRes = await marketLogs(marketSock);
    assert.equal(mRes.supported, true);
    assert.equal(mRes.items.length, 1);
    assert.equal(mRes.items[0]!.traceId, trace);

    const dRes = await dexLogs(dexSock);
    assert.equal(dRes.supported, true);
    assert.equal(dRes.items.length, 1);
    assert.equal(dRes.items[0]!.level, 'problem');

    // 验证旧版 404 平滑降级
    const oldMarket = await marketLogs(legacySock);
    assert.equal(oldMarket.supported, false);
    assert.deepEqual(oldMarket.items, []);
    const oldDex = await dexLogs(legacySock);
    assert.equal(oldDex.supported, false);
    assert.deepEqual(oldDex.items, []);

    // 验证慢节点有界超时不阻塞
    const started = performance.now();
    const timedOut = await marketLogs(slowSock, { timeoutMs: 250 });
    assert.ok(performance.now() - started < 1_500);
    assert.ok(timedOut.error);

    // 验证聚合器同步、去重、跨进程 Trace 串联与 404 状态展示
    const aggregator = createLogAggregator({
      serviceLog,
      remotes: {
        market: opts => marketLogs(marketSock, opts),
        dex: opts => dexLogs(dexSock, opts),
        control: async () => ({ supported: false, items: [] }),
      },
      syncCooldownMs: 0,
    });
    const first = await aggregator.query({ access: 'session', traceId: trace });
    assert.equal(first.items.length, 3);
    assert.deepEqual(first.items.map(item => item.source).sort(), ['dex', 'executor', 'market']);
    assert.equal(first.sources.find(s => s.source === 'control')?.state, 'unsupported');
    assert.equal(first.sources.find(s => s.source === 'market')?.state, 'ok');

    // 二次同步不应重复入库
    const second = await aggregator.query({ access: 'session', traceId: trace });
    assert.equal(second.items.length, 3);
  } finally {
    serviceLog.close();
    await marketServer.close();
    dexServer.close();
    legacy404Server.close();
    legacy404Server.closeAllConnections();
    slowServer.close();
    slowServer.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CSV 导出：防公式注入（= + - @ 制表符/前导空格/换行）与有界行数限制', () => {
  assert.equal(sanitizeCsvCell('=CMD|\' /C calc\'!A0'), `"'=CMD|' /C calc'!A0"`);
  assert.equal(sanitizeCsvCell('+1+1'), `"'` + `+1+1"`);
  assert.equal(sanitizeCsvCell('-2+3'), `"'-2+3"`);
  assert.equal(sanitizeCsvCell('@SUM(A1:A2)'), `"'@SUM(A1:A2)"`);
  assert.equal(sanitizeCsvCell('   =HYPERLINK("http://evil")'), `"'   =HYPERLINK(""http://evil"")"`);
  assert.equal(sanitizeCsvCell('\t=1+1'), `"'\t=1+1"`);
  assert.equal(sanitizeCsvCell('line1\n=EVIL()\rline2'), 'line1 =EVIL() line2');

  const { csv, count, truncated } = formatLogsCsv([
    { id: '1', at: START, level: 'problem', source: 'executor', traceId: '=BAD_TRACE', text: '=1+1,"quoted"\ninjected' },
    { id: '2', at: START + 1000, level: 'info', source: 'market', traceId: 'req-ok-1', text: '+SUM(1,2)' },
    { id: '3', at: START + 2000, level: 'alert', source: 'dex', traceId: null, text: '@alert_formula' },
  ], { maxRows: 2 });
  assert.equal(count, 2);
  assert.equal(truncated, true);
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines.length, 3, '表头 + 2 行数据，内嵌换行绝不能伪造新行');
  assert.equal(lines[0], 'id,timestamp,at_ms,source,level,trace_id,text');
  assert.ok(lines[1]!.includes(`"'=BAD_TRACE"`));
  assert.ok(lines[1]!.includes(`"'=1+1,""quoted"" injected"`));
  assert.ok(lines[2]!.includes(`"'+SUM(1,2)"`));
  assert.ok(LOG_EXPORT_MAX_ROWS <= 2_000);
});

test('HTTP 接口与权限隔离：/api/metrics/history 与扩展 /api/logs 对只读令牌 403，会话正常检索与 CSV/JSON 导出', async () => {
  const h = createHarness();
  bindAccounts(h.ex);
  const tokens = createReadTokens({ dir: h.dir, log() {} });
  const fullToken = tokens.generate({ name: '全范围测试', scopes: [...READ_SCOPES] }).token;
  const serviceLog = createServiceLog({ file: join(h.dir, 'logs.sqlite'), now: () => START });
  const obs = createObservabilityWiring({
    dataDir: h.dir,
    readHost: async () => makeHostStatus(START, 200 * MiB, 16.5),
    health: { view: () => ({ market: null, control: null, incidents: [] }) },
    serviceLog,
    now: () => START,
    log() {},
  });
  await obs.sampler?.sampleOnce();

  const trace = 'req-http-trace-42';
  const addr = '0x' + 'ab'.repeat(20);
  serviceLog.append(`账户 ${addr} 提交订单 traceId=${trace}`);
  serviceLog.append(`=HYPERLINK("http://evil") 限流触发 traceId=${trace}`, { source: 'market', level: 'problem' });
  serviceLog.append('普通日志条目', { source: 'dex', level: 'info' });

  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'obs-http-access-token',
    readTokens: tokens,
    views: {
      metricsHistory: obs.metricsHistory,
      runtimeMetrics: obs.runtimeMetrics,
      logs: (filter, before, limit) => serviceLog.page({ filter, before, limit }),
      logsQuery: obs.logsQuery,
    },
    log() {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. 未登录一律 401
    for (const p of ['/api/metrics/history', '/api/logs', '/api/logs/control']) {
      assert.equal((await fetch(base + p)).status, 401, p);
    }

    const readRuntime = (token: string, query = '') => fetch(base + '/api/metrics/runtime' + query, { headers: { authorization: 'Bearer ' + token } });
    assert.equal((await fetch(base + '/api/metrics/runtime')).status, 401);
    const sys = tokens.generate({ name: '运行采样', scopes: ['system'] }).token;
    const other = tokens.generate({ name: '无系统', scopes: ['public', 'portfolio'] }).token;
    assert.equal((await readRuntime(other)).status, 403);
    for (const invalid of ['?before=0', '?before=-1', '?before=1&before=2', '?before=1.5', '?before=9007199254740992', '?q=raw']) {
      assert.ok([400, 403].includes((await readRuntime(sys, invalid)).status));
    }
    const response = await readRuntime(sys);
    assert.equal(response.status, 200);
    const page = await response.json() as ReturnType<typeof obs.runtimeMetrics>;
    assert.equal(page.points.length, 1);
    assert.equal(page.points[0]?.p99Ms, 16.5);
    assert.ok(page.points[0]!.heapTotalBytes >= page.points[0]!.heapUsedBytes);
    assert.doesNotMatch(JSON.stringify(page), /sqlite|trace|byvenue|token|account|hostName|instance|lastError/i);
    assert.equal((await readRuntime(sys, '?before=' + START).then(r => r.json()) as typeof page).points.length, 0);
    // 2. 只读令牌：/api/metrics/history、/api/logs/control 与扩展日志查询参数一律 403
    assert.equal(readTokenAllows(new URL('http://localhost/api/metrics/history')), false);
    assert.equal(readTokenAllows(new URL('http://localhost/api/logs/control')), false);
    const tokGet = (path: string) => fetch(base + path, { headers: { authorization: `Bearer ${fullToken}` } });
    for (const denied of [
      '/api/metrics/history',
      '/api/metrics/history?range=1h',
      '/api/logs/control',
      '/api/logs?q=订单',
      '/api/logs?source=market',
      '/api/logs?traceId=' + trace,
      '/api/logs?from=' + START,
      '/api/logs?format=csv',
      '/api/logs?format=json',
      '/api/logs?filter=problems',
    ]) {
      assert.equal((await tokGet(denied)).status, 403, `只读令牌应拒绝 ${denied}`);
    }

    // 只读令牌原有的 /api/logs?limit=10 保持 200 且保留脱敏投影（无 traceId/source 字段、无明文 0x 地址）
    const tokLegacy = await tokGet('/api/logs?limit=10');
    assert.equal(tokLegacy.status, 200);
    const tokBodyText = await tokLegacy.text();
    assert.ok(!tokBodyText.includes(addr), '只读令牌响应不得包含明文 0x 地址');
    const tokParsed = JSON.parse(tokBodyText) as { items: Record<string, unknown>[] };
    assert.ok(tokParsed.items.length >= 1);
    for (const row of tokParsed.items) {
      assert.deepEqual(Object.keys(row).sort(), ['at', 'id', 'level', 'text']);
    }

    // 3. 页面会话登录
    const login = await fetch(`${base}/login?token=obs-http-access-token`, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const sesGet = (path: string) => fetch(base + path, { headers: { cookie } });

    // /api/metrics/history
    const metricsRes = await sesGet('/api/metrics/history?range=6h');
    assert.equal(metricsRes.status, 200);
    const metricsBody = await metricsRes.json() as { available: boolean; range: string; points: unknown[] };
    assert.equal(metricsBody.available, true);
    assert.equal(metricsBody.range, '6h');
    assert.equal(metricsBody.points.length, 1);
    assert.equal((await sesGet('/api/metrics/history?range=30d')).status, 400);
    assert.equal((await sesGet('/api/metrics/history?range=1h&extra=1')).status, 400);

    // /api/logs/control（单进程执行面直连模式返回 available: false 且带 CONTROL_HEADER 供拆分控制面交接）
    const ctrlStandalone = await sesGet('/api/logs/control');
    assert.equal(ctrlStandalone.status, 200);
    assert.equal(ctrlStandalone.headers.get(CONTROL_HEADER), '1');
    const ctrlBody = await ctrlStandalone.json() as { source: string; available: boolean; items: unknown[] };
    assert.deepEqual(ctrlBody, { source: 'control', available: false, items: [] });
    assert.equal((await sesGet('/api/logs/control?limit=301')).status, 400);
    assert.equal((await sesGet('/api/logs/control?since=bad')).status, 400);
    assert.equal((await sesGet('/api/logs/control?extra=1')).status, 400);

    // /api/logs 跨进程筛选与 traceId 串联
    const traceRes = await sesGet(`/api/logs?traceId=${encodeURIComponent(trace)}`);
    assert.equal(traceRes.status, 200);
    const traceJson = await traceRes.json() as { items: { source: string; traceId: string }[] };
    assert.equal(traceJson.items.length, 2);
    assert.deepEqual(traceJson.items.map(r => r.source).sort(), ['executor', 'market']);

    const marketOnly = await (await sesGet('/api/logs?source=market&q=限流')).json() as { items: { source: string }[] };
    assert.equal(marketOnly.items.length, 1);
    assert.equal(marketOnly.items[0]!.source, 'market');

    // /api/logs?format=csv（公式注入转义 + text/csv 头）
    const csvRes = await sesGet(`/api/logs?traceId=${encodeURIComponent(trace)}&format=csv`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') ?? '', /^text\/csv/i);
    assert.match(csvRes.headers.get('content-disposition') ?? '', /attachment;/i);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes(`"'=HYPERLINK(""http://evil"") 限流触发 traceId=${trace}"`));

    // /api/logs?format=json
    const jsonExportRes = await sesGet(`/api/logs?traceId=${encodeURIComponent(trace)}&format=json&limit=500`);
    assert.equal(jsonExportRes.status, 200);
    const jsonExport = await jsonExportRes.json() as { count: number; items: unknown[] };
    assert.equal(jsonExport.count, 2);

    // 参数边界校验
    assert.equal((await sesGet('/api/logs?limit=201')).status, 400);
    assert.equal((await sesGet('/api/logs?format=csv&limit=2001')).status, 400);
    assert.equal((await sesGet('/api/logs?format=xml')).status, 400);
    assert.equal((await sesGet('/api/logs?source=unknown')).status, 400);
    assert.equal((await sesGet(`/api/logs?from=${START + 100}&to=${START}`)).status, 400);
    assert.equal((await sesGet('/api/logs?traceId=bad%20space')).status, 400);
    assert.equal((await sesGet('/api/logs?unknownParam=1')).status, 400);
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    obs.close();
    serviceLog.close();
    h.dispose();
  }
});

test('前端纯模型函数：SVG 曲线几何、URL 构建与 Trace 时间线顺序', () => {
  assert.equal(metricsHistoryPath('7d'), '/api/metrics/history?range=7d');
  const geom = buildChartGeometry(
    [
      {
        ts: START, cpuPct: 10, memUsedPct: 30, diskUsedPct: 40,
        execRssBytes: 150 * MiB, execHeapBytes: 60 * MiB, execLoopP99Ms: 12,
        marketRssBytes: null, marketHeapBytes: null, marketLoopP99Ms: null,
        dexRssBytes: null, dexHeapBytes: null, dexLoopP99Ms: null,
        rest429: 0, rest403: 0, restErrors: 0, wsReconnects: 0, wsLiveVenues: 5, wsTotalVenues: 5, sqliteTotalBytes: 20 * MiB,
      },
      {
        ts: START + 60_000, cpuPct: 15, memUsedPct: 32, diskUsedPct: 40,
        execRssBytes: 180 * MiB, execHeapBytes: 70 * MiB, execLoopP99Ms: 25,
        marketRssBytes: null, marketHeapBytes: null, marketLoopP99Ms: null,
        dexRssBytes: null, dexHeapBytes: null, dexLoopP99Ms: null,
        rest429: 2, rest403: 1, restErrors: 0, wsReconnects: 1, wsLiveVenues: 5, wsTotalVenues: 5, sqliteTotalBytes: 25 * MiB,
      },
    ],
    [{ id: 'exec', label: '执行器', toneClass: 'series-1', valueOf: p => (p.execRssBytes ?? 0) / MiB, format: v => `${v}` }],
    START,
    START + 3_600_000,
    64,
  );
  assert.equal(geom.seriesPaths.length, 1);
  assert.deepEqual(geom.seriesPaths[0]!.isolated, []);
  assert.match(geom.seriesPaths[0]!.path, /^M[\d.]+ [\d.]+ L[\d.]+ [\d.]+$/);

  assert.equal(buildLogsUrl({ filter: 'all', source: 'all', q: '', traceId: '', fromMs: null, toMs: null }), '/api/logs');
  assert.equal(buildLogsUrl({ filter: 'problems', source: 'all', q: '', traceId: '', fromMs: null, toMs: null }), '/api/logs/problems');
  assert.equal(
    buildLogsUrl({ filter: 'problems', source: 'dex', q: '超时', traceId: 'req-1', fromMs: 1000, toMs: 2000 }, { format: 'csv', limit: 500 }),
    '/api/logs?filter=problems&source=dex&q=%E8%B6%85%E6%97%B6&traceId=req-1&from=1000&to=2000&format=csv&limit=500',
  );

  const steps = buildTraceTimeline([
    { id: '3', at: START + 1_250, level: 'info', source: 'dex', traceId: 't1', text: 'step3' },
    { id: '1', at: START, level: 'info', source: 'executor', traceId: 't1', text: 'step1' },
    { id: '2', at: START + 320, level: 'problem', source: 'market', traceId: 't1', text: 'step2' },
  ]);
  assert.deepEqual(steps.map(s => [s.source, formatOffsetMs(s.offsetMs)]), [
    ['executor', '+0 ms'],
    ['market', '+320 ms'],
    ['dex', '+1.25 s'],
  ]);
});

test('架构边界守卫：执行面观测/日志模块严禁导入 src/varlighter/ 或独立 mev-worker 运行时', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const runtime = runtimeGraph(readSourceGraph(root));
  for (const entry of [
    'src/service/obs-wiring.ts',
    'src/service/log-aggregator.ts',
    'src/service/metrics-history.ts',
    'src/service/service-log.ts',
    'src/dex/ipc.ts',
  ]) {
    const reachable = new Set<string>([entry]);
    for (const file of reachable) {
      for (const target of runtime.get(file) ?? []) reachable.add(target);
    }
    const leakedDex = [...reachable].filter(file => file.startsWith('src/varlighter/'));
    assert.deepEqual(leakedDex, [], `${entry} 不得导入 src/varlighter/`);
    const leakedMev = [...reachable].filter(file => file.startsWith('src/mev-worker/') && !['src/mev-worker/auth.ts', 'src/mev-worker/protocol.ts'].includes(file));
    assert.deepEqual(leakedMev, [], `${entry} 不得导入 mev-worker 独立运行时`);
  }
});

test('P1-1 真实拆分控制面集成：createControl + createExecutorServer 握手、权限隔离与版本不匹配拒绝', async () => {
  const h = createHarness();
  bindAccounts(h.ex);
  const releaseDir = mkdtempSync(join(tmpdir(), 'tp-ctrl-logs-rel-'));
  mkdirSync(join(releaseDir, 'web', 'dist'), { recursive: true });
  writeFileSync(join(releaseDir, 'web', 'dist', 'index.html'), '<title>control</title>');
  writeFileSync(join(releaseDir, 'VERSION'), 'v0.307.1 0123456789ab\n');

  const tokens = createReadTokens({ dir: h.dir, log() {} });
  const fullToken = tokens.generate({ name: '控制面日志越权校验', scopes: [...READ_SCOPES] }).token;
  const serviceLog = createServiceLog({ file: join(h.dir, 'logs.sqlite'), now: () => START });
  const obs = createObservabilityWiring({
    dataDir: h.dir,
    readHost: async () => makeHostStatus(START),
    health: { view: () => ({ market: null, control: null, incidents: [] }) },
    serviceLog,
    now: () => START,
    log() {},
  });

  const trace = 'req-split-control-77';
  const controlRing = createProcessLogRing({ source: 'control', now: () => START + 500 });
  controlRing.append(`控制面转发下单 traceId=${trace}`);
  controlRing.append(`=HYPERLINK("http://evil") 页面资源切换失败 traceId=${trace}`);

  const socketPath = tempSocket(h.dir, 'split-exec');
  const control = createControl({ current: releaseDir, socketPath, logRing: controlRing, log() {} });
  await once(control.server.listen(0, '127.0.0.1'), 'listening');
  const controlPort = (control.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${controlPort}`;

  let observed = '';
  const health = createHealthWatch({ controlPort, notify() {} });
  const execServer = createExecutorServer({
    executor: h.ex,
    accessToken: 'split-ctrl-access-token',
    ready: () => true,
    readTokens: tokens,
    browserPort: controlPort,
    executionBuild: 'development',
    views: {
      observeControl: (raw, id) => { observed = raw; health.observeControl(raw, id); },
      metricsHistory: obs.metricsHistory,
      logs: (filter, before, limit) => serviceLog.page({ filter, before, limit }),
      logsQuery: obs.logsQuery,
    },
    log() {},
  });
  await once(execServer.listen(socketPath), 'listening');

  // 另起一对版本不匹配的拆分实例，验证 executionBuild 不一致时绝不泄露控制面日志
  const mismatchSock = tempSocket(h.dir, 'split-mismatch');
  const mismatchCtrl = createControl({ current: releaseDir, socketPath: mismatchSock, logRing: controlRing, log() {} });
  await once(mismatchCtrl.server.listen(0, '127.0.0.1'), 'listening');
  const mismatchPort = (mismatchCtrl.server.address() as AddressInfo).port;
  const mismatchExec = createExecutorServer({
    executor: h.ex,
    accessToken: 'split-ctrl-access-token',
    browserPort: mismatchPort,
    executionBuild: 'f'.repeat(64),
    views: { logsQuery: obs.logsQuery },
    log() {},
  });
  await once(mismatchExec.listen(mismatchSock), 'listening');

  try {
    const ready = await fetch(base + '/api/ready', { headers: { [CONTROL_COUNTERS_HEADER]: 'forged' } });
    assert.deepEqual(await ready.json(), { ready: true });
    assert.equal(ready.headers.get(CONTROL_COUNTERS_HEADER), null);
    assert.ok(countersFrom(JSON.parse(observed)), '控制面仅透传本机计数，不信任客户端头');
    assert.equal(health.counters().control, null);
    await health.tick();
    assert.equal(health.counters().control?.instance, countersFrom(JSON.parse(observed))!.instance);
    // 1. 未登录一律 401，绝不泄露控制面日志
    const anon = await fetch(`${base}/api/logs/control`);
    assert.equal(anon.status, 401);
    assert.ok(!(await anon.text()).includes(trace));

    // 2. 只读令牌一律 403，绝不泄露控制面日志
    const tokRes = await fetch(`${base}/api/logs/control`, { headers: { authorization: `Bearer ${fullToken}` } });
    assert.equal(tokRes.status, 403);
    assert.ok(!(await tokRes.text()).includes(trace));

    // 3. 登录页面会话 200 返回真实控制面环形缓冲，且对外响应不泄露内部交接头
    const login = await fetch(`${base}/login?token=split-ctrl-access-token`, { redirect: 'manual' });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const okRes = await fetch(`${base}/api/logs/control?limit=50`, { headers: { cookie } });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get(CONTROL_HEADER), null, '对外响应不得暴露内部交接头');
    const body = await okRes.json() as {
      source: string;
      available: boolean;
      items: { seq: number; source: string; traceId: string | null; level: string; text: string }[];
    };
    assert.equal(body.source, 'control');
    assert.equal(body.available, true);
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0]!.traceId, trace);
    assert.equal(body.items[1]!.level, 'problem');

    // 4. since 游标增量拉取与非法参数 400
    const deltaRes = await fetch(`${base}/api/logs/control?since=${body.items[0]!.seq}&limit=50`, { headers: { cookie } });
    assert.equal(deltaRes.status, 200);
    const delta = await deltaRes.json() as { available: boolean; items: { seq: number }[] };
    assert.equal(delta.available, true);
    assert.equal(delta.items.length, 1);
    assert.equal(delta.items[0]!.seq, body.items[1]!.seq);
    assert.equal((await fetch(`${base}/api/logs/control?limit=999`, { headers: { cookie } })).status, 400);
    assert.equal((await fetch(`${base}/api/logs/control?extra=1`, { headers: { cookie } })).status, 400);

    // 5. 执行面构建版本不匹配时返回 503，绝不触发控制面日志回填
    const mismatchRes = await fetch(`http://127.0.0.1:${mismatchPort}/api/logs/control`, { headers: { cookie } });
    assert.equal(mismatchRes.status, 503);
    assert.ok(!(await mismatchRes.text()).includes(trace));
  } finally {
    control.close();
    mismatchCtrl.close();
    execServer.closeAllConnections();
    mismatchExec.closeAllConnections();
    await Promise.all([control.server, execServer, mismatchCtrl.server, mismatchExec].map(s => new Promise<void>(r => s.close(() => r()))));
    obs.close();
    serviceLog.close();
    rmSync(releaseDir, { recursive: true, force: true });
    h.dispose();
  }
});

test('P1-2 长窗口降采样预警口径回归：7d 降采样不得放大低频偶发事件或历史孤立毛刺导致误报', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-metrics-7d-alert-'));
  const file = join(dir, METRICS_HISTORY_FILE);
  const sevenDaysMs = 7 * 24 * 3_600_000;
  const endTs = START + sevenDaysMs;
  const history = openMetricsHistory({ file, now: () => endTs, log() {} });
  try {
    // 构造 7 天区间内约 1,400 个原始样本：历史阶段每 30 分钟出现 1 次孤立 1 分钟 RSS/loop 毛刺与 1 次偶发 429/WS 重连
    // （若按 7d 降采样 42 分钟桶计算，近 5/10 桶覆盖 3.5h/7h 且 max 会把每个桶放大成持续高水位，必误报！）
    const stepHist = 7 * 60_000;
    let idx = 0;
    for (let ts = START; ts < endTs - 15 * 60_000; ts += stepHist) {
      idx += 1;
      const isolatedSpike = idx % 4 === 0;
      history.record({
        ts,
        cpuPct: 18,
        memUsedPct: 40,
        memAvailBytes: 4 * 1024 * MiB,
        diskUsedPct: 42,
        execRssBytes: isolatedSpike ? 460 * MiB : 175 * MiB,
        execHeapBytes: 70 * MiB,
        execLoopP99Ms: isolatedSpike ? 135 : 11,
        marketRssBytes: 140 * MiB,
        marketHeapBytes: 50 * MiB,
        marketLoopP99Ms: 9,
        dexRssBytes: 210 * MiB,
        dexHeapBytes: 80 * MiB,
        dexLoopP99Ms: 12,
        rest429Delta: isolatedSpike ? 1 : 0,
        rest403Delta: 0,
        restErrorDelta: 0,
        wsReconnectDelta: isolatedSpike ? 1 : 0,
        wsReconnectTotal: idx,
        wsLiveVenues: 10,
        wsTotalVenues: 10,
        sqliteTotalBytes: 30 * MiB,
        sqliteTop: [{ name: 'logs.sqlite', bytes: 30 * MiB }],
      });
    }
    // 近 15 分钟完全健康（每分钟 1 条原始样本，仅 3 分钟前偶发 1 次 429 与 8 分钟前偶发 1 次 WS 重连，均远低于 5 次告警线）
    for (let m = 14; m >= 0; m--) {
      const ts = endTs - m * 60_000;
      history.record({
        ts,
        cpuPct: 16,
        memUsedPct: 39,
        memAvailBytes: 4 * 1024 * MiB,
        diskUsedPct: 42,
        execRssBytes: 175 * MiB,
        execHeapBytes: 68 * MiB,
        execLoopP99Ms: 11,
        marketRssBytes: 140 * MiB,
        marketHeapBytes: 50 * MiB,
        marketLoopP99Ms: 9,
        dexRssBytes: 210 * MiB,
        dexHeapBytes: 80 * MiB,
        dexLoopP99Ms: 12,
        rest429Delta: m === 3 ? 1 : 0,
        rest403Delta: 0,
        restErrorDelta: 0,
        wsReconnectDelta: m === 8 ? 1 : 0,
        wsReconnectTotal: idx + 2,
        wsLiveVenues: 10,
        wsTotalVenues: 10,
        sqliteTotalBytes: 30 * MiB,
        sqliteTop: [{ name: 'logs.sqlite', bytes: 30 * MiB }],
      });
    }

    const view1h = history.query({ range: '1h' });
    const view7d = history.query({ range: '7d' });
    assert.ok(view7d.bucketMs > 60_000 && view7d.points.length <= METRICS_MAX_POINTS, '7d 视图应处于降采样状态');
    // 确认降采样后的尾部桶确实含历史峰值（若误对降采样桶跑告警必会误报）
    assert.ok(view7d.points.slice(-5).some(p => p.execRssBytes === 460 * MiB), '降采样图表仍须保留毛刺峰值');
    assert.deepEqual(view1h.alerts, [], '1h 健康窗口不应误报');
    assert.deepEqual(view7d.alerts, [], '7d 降采样窗口与 1h 近期口径一致，不得误报');

    // 验证真正的近 5 分钟持续异常在 1h 与 7d 下触发完全一致的预警
    const degradedEnd = endTs + 5 * 60_000;
    const history2 = openMetricsHistory({ file, now: () => degradedEnd, log() {} });
    try {
      for (let m = 1; m <= 5; m++) {
        history2.record({
          ts: endTs + m * 60_000,
          cpuPct: 40,
          memUsedPct: 94,
          memAvailBytes: 480 * MiB,
          diskUsedPct: 42,
          execRssBytes: 460 * MiB,
          execHeapBytes: 180 * MiB,
          execLoopP99Ms: 14,
          marketRssBytes: 140 * MiB,
          marketHeapBytes: 50 * MiB,
          marketLoopP99Ms: 9,
          dexRssBytes: 210 * MiB,
          dexHeapBytes: 80 * MiB,
          dexLoopP99Ms: 12,
          rest429Delta: 4,
          rest403Delta: 0,
          restErrorDelta: 0,
          wsReconnectDelta: 0,
          wsReconnectTotal: idx + 2,
          wsLiveVenues: 10,
          wsTotalVenues: 10,
          sqliteTotalBytes: 30 * MiB,
          sqliteTop: [{ name: 'logs.sqlite', bytes: 30 * MiB }],
        });
      }
      const d1h = history2.query({ range: '1h' });
      const d7d = history2.query({ range: '7d' });
      assert.deepEqual(
        d1h.alerts.map(a => [a.id, a.severity]),
        d7d.alerts.map(a => [a.id, a.severity]),
        '真实近期持续异常在 1h 与 7d 预警结论须完全一致',
      );
      assert.ok(d7d.alerts.some(a => a.id === 'rss-executor' && a.severity === 'critical'));
      assert.ok(d7d.alerts.some(a => a.id === 'rate-limit-spike' && a.severity === 'critical'));
    } finally {
      history2.close();
    }
  } finally {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('升级带实例号的日志服务时独立重置旧游标', async t => {
  const serviceLog = createServiceLog({ file: ':memory:', now: () => START });
  t.after(() => serviceLog.close());
  let seq = 90;
  const aggregator = createLogAggregator({ serviceLog, remotes: {
    market: async ({ since }) => ({ supported: true, ...(seq < 90 ? { instance: 'new' } : {}),
      items: seq > since ? [{ seq, at: START, source: 'market', text: '行情 ' + seq, level: 'info', traceId: null }] : [] }),
  } });
  for (seq of [90, 1, 2, 2]) await aggregator.syncRemote({ force: true });
  assert.deepEqual(serviceLog.query().items.map(row => row.text), ['行情 2', '行情 1', '行情 90']);
});

test('旧协议日志身份不受其他来源连续数轮满环和读取失败影响', async t => {
  let now = START;
  const serviceLog = createServiceLog({ file: ':memory:', now: () => now });
  t.after(() => serviceLog.close());
  let round = 0;
  const aggregator = createLogAggregator({ serviceLog, remotes: {
    dex: async () => {
      if (round === 2) throw new Error('中断');
      return { supported: true, items: [{ seq: 1, at: START, source: 'dex', text: '低频来源', level: 'info', traceId: null }] };
    },
    market: async () => ({ supported: true, instance: 'run', items: Array.from({ length: 500 }, (_, i) => ({
      seq: round * 500 + i + 1, at: now, source: 'market' as const, text: '行情 ' + i, level: 'info' as const, traceId: null,
    })) }),
  } });
  for (; round < 5; round++) {
    await aggregator.syncRemote({ force: true });
    serviceLog.flush();
    now += 60_000;
  }
  assert.equal(serviceLog.query({ source: 'dex' }).items.length, 1);
});

test('远端突发超出问题日志配额只保留最新可写行且计数与写入一致', async t => {
  const serviceLog = createServiceLog({ file: ':memory:', now: () => START });
  t.after(() => serviceLog.close());
  serviceLog.append('本地问题', { level: 'problem' });
  const aggregator = createLogAggregator({ serviceLog, remotes: {
    market: async () => ({ supported: true, instance: 'run', items: Array.from({ length: 250 }, (_, i) => ({
      seq: i + 1, at: START, source: 'market' as const, text: '问题 ' + (i + 1), level: 'problem' as const, traceId: null,
    })) }),
  } });
  await aggregator.syncRemote({ force: true });
  assert.equal(serviceLog.query().items[0]?.text, '问题 250');
  assert.equal(aggregator.sources().find(row => row.source === 'market')?.ingested, 239);
  assert.equal(serviceLog.query({ source: 'market', limit: 500, maxLimit: 500 }).items.at(-1)?.text, '问题 12');
});

test('日志按进程实例和序号识别，同毫秒长前缀、重启同文与旧进程重读分别处理', async t => {
  const serviceLog = createServiceLog({ file: ':memory:', now: () => START });
  t.after(() => serviceLog.close());
  let instance = 'market-a';
  const entries: ProcessLogEntry[] = [1, 2].map(seq => ({
    seq, at: START, source: 'market', level: 'info', text: '同步'.repeat(80) + seq, traceId: 'trace-' + seq,
  }));
  const aggregator = createLogAggregator({ serviceLog, remotes: {
    market: async () => ({ supported: true, instance, items: [...entries].reverse() }),
    dex: async () => ({ supported: true, items: entries.map(row => ({ ...row, source: 'dex' as const })) }),
  } });
  await aggregator.syncRemote({ force: true });
  await aggregator.syncRemote({ force: true });
  instance = 'market-b';
  await aggregator.syncRemote({ force: true });
  const ids = (source: 'market' | 'dex') => serviceLog.query({ source }).items.map(row => row.traceId);
  assert.deepEqual(ids('market'), ['trace-2', 'trace-1', 'trace-2', 'trace-1']);
  assert.deepEqual(ids('dex'), ['trace-2', 'trace-1']);
});

test('日志来源降为无实例号的旧协议时，序号重置不跳过首批且重读不重复', async t => {
  const serviceLog = createServiceLog({ file: ':memory:', now: () => START });
  t.after(() => serviceLog.close());
  let round = 0;
  const aggregator = createLogAggregator({ serviceLog, remotes: {
    market: async ({ since }) => ({ supported: true, ...(round === 0 ? { instance: 'before' } : {}),
      items: [{ seq: round === 0 ? 90 : 1, at: START + round, source: 'market' as const,
        text: '行情 ' + round, level: 'info' as const, traceId: null }].filter(row => row.seq > since) }),
  } });
  for (round of [0, 1, 1, 2]) await aggregator.syncRemote({ force: true });
  assert.deepEqual(serviceLog.query({}).items.map(row => row.text), ['行情 2', '行情 1', '行情 0']);
});

test('行情日志一次新增超过 200 行仍在环内，时钟回退后补读不丢头部', async t => {
  let at = START;
  const serviceLog = createServiceLog({ file: ':memory:', now: () => at });
  t.after(() => serviceLog.close());
  const ring = createProcessLogRing({ source: 'market', now: () => at });
  const aggregator = createLogAggregator({ serviceLog, now: () => at, remotes: {
    market: async opts => ({ supported: true, instance: 'run', items: ring.list(opts) }),
  } });
  for (let i = 1; i <= 250; i++) ring.append('事件 ' + i);
  await aggregator.syncRemote();
  assert.equal(serviceLog.query({ q: '事件 1', limit: 200 }).items.at(-1)?.text, '事件 1');
  at -= 60_000;
  ring.append('校时后');
  await aggregator.syncRemote();
  assert.equal(serviceLog.query({}).items[0]?.text, '校时后');
});

test('控制面同毫秒消息按序号区分和排序，保留不同链路，重叠批次不重复', () => {
  const rows = toControlLogLines([9, 10, 11].map(seq => ({
    seq, at: START, level: 'info', source: 'control', traceId: seq === 9 ? 'req-a' : 'req-b', text: '已收到',
  })));
  assert.deepEqual(mergeLogRows([], [...rows, ...rows]).map(row => row.id), ['control-11', 'control-10', 'control-9']);
  assert.deepEqual(buildTraceTimeline(mergeLogRows([], rows)).map(step => step.row.id), ['control-9', 'control-10', 'control-11']);
  const csv = mergeCsvExportText('id,timestamp,at_ms,source,level,trace_id,text\n', [...rows, ...rows]);
  assert.deepEqual(csv.trim().split('\n').slice(1).map(line => line.split(',')[0]), ['control-11', 'control-10', 'control-9']);
  const json = JSON.parse(mergeJsonExportText('{"items":[]}', [...rows, ...rows]));
  assert.deepEqual(json.items, mergeLogRows([], rows));
  const base = [4, 3, 2].map(id => ({ id: String(id), at: START - 1, level: 'info', source: 'market', text: '行情' }));
  const trimmed = JSON.parse(mergeJsonExportText(JSON.stringify({ items: base, next: '2' }), rows.slice(0, 1), 3));
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.next, '3');
  assert.deepEqual(base.filter(row => Number(row.id) < Number(trimmed.next)).map(row => row.id), ['2']);
  const criteria = { filter: 'all', source: 'all', q: 'REQ-A', traceId: '已收到', fromMs: null, toMs: null } as const;
  assert.deepEqual(rows.filter(row => matchesLogCriteria(row, criteria)), [rows[0]]);
});

test('P2-1 远端实例重启补拉回归：instance 变更且新 seq 超过旧游标时立刻 since=0 补拉不跳过启动日志', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-logs-restart-'));
  const serviceLog = createServiceLog({ file: join(dir, 'logs.sqlite'), now: () => START });
  try {
    let instance = 'market-inst-A';
    let entries: ProcessLogEntry[] = [
      { seq: 1, at: START + 100, level: 'info', source: 'market', traceId: null, text: 'A-line-1' },
      { seq: 2, at: START + 200, level: 'info', source: 'market', traceId: null, text: 'A-line-2' },
      { seq: 3, at: START + 300, level: 'info', source: 'market', traceId: null, text: 'A-line-3' },
    ];
    const requestedSince: number[] = [];
    const aggregator = createLogAggregator({
      serviceLog,
      syncCooldownMs: 0,
      remotes: {
        market: async ({ since }) => {
          requestedSince.push(since);
          return {
            supported: true,
            instance,
            items: entries.filter(item => item.seq > since),
          };
        },
      },
    });

    await aggregator.syncRemote({ force: true });
    assert.deepEqual(requestedSince, [0]);

    // 模拟 market 重启为 inst-B，且在下次同步前已产生 5 条日志（seq 1..5，超过旧游标 lastSeq=3）
    instance = 'market-inst-B';
    entries = [1, 2, 3, 4, 5].map(seq => ({
      seq,
      at: START + 10_000 + seq * 100,
      level: 'info' as const,
      source: 'market' as const,
      traceId: 'req-boot-check',
      text: `B-startup-${seq}`,
    }));

    await aggregator.syncRemote({ force: true });
    // 应先按旧游标 3 探测到 instance 变化，再立即在同一轮按 since=0 补拉，绝不跳过 1..3
    assert.deepEqual(requestedSince, [0, 3, 0]);
    const rows = serviceLog.query({ source: 'market', traceId: 'req-boot-check' }).items;
    assert.deepEqual(
      rows.map(r => r.text).sort(),
      ['B-startup-1', 'B-startup-2', 'B-startup-3', 'B-startup-4', 'B-startup-5'],
    );
  } finally {
    serviceLog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2 JSON 导出 2 MiB 字节上限与前端控制面日志合并（表格/Trace/CSV公式中和/JSON裁剪）', async () => {
  assert.equal(LOG_EXPORT_MAX_BYTES, 2 * 1024 * 1024);
  const bigRows = Array.from({ length: 40 }, (_, i) => ({
    id: String(i + 1),
    at: START + i * 1000,
    level: 'info' as const,
    source: 'executor' as const,
    traceId: null,
    text: `payload-${i}-` + 'x'.repeat(300),
  }));
  const capped = formatLogsJson(bigRows, {
    exportedAt: START,
    filter: 'all',
    query: { q: null, source: null, from: null, to: null, traceId: null },
    next: null,
  }, { maxRows: 100, maxBytes: 4_096 });
  assert.ok(Buffer.byteLength(capped.json, 'utf8') <= 4_096);
  assert.equal(capped.truncated, true);
  assert.ok(capped.count > 0 && capped.count < bigRows.length);
  const parsedCapped = JSON.parse(capped.json) as { count: number; truncated: boolean; items: unknown[] };
  assert.equal(parsedCapped.count, capped.count);
  assert.equal(parsedCapped.truncated, true);
  assert.equal(parsedCapped.items.length, capped.count);

  // HTTP 端验证 /api/logs?format=json 在超大日志下严格不超过 2 MiB 且标记 truncated
  const h = createHarness();
  bindAccounts(h.ex);
  const serviceLog = createServiceLog({ file: join(h.dir, 'logs.sqlite'), now: () => START });
  const bigLine = 'A'.repeat(1_800);
  for (let i = 0; i < 1_500; i++) {
    serviceLog.append(`${i}-${bigLine}`);
  }
  const obs = createObservabilityWiring({
    dataDir: h.dir,
    readHost: async () => makeHostStatus(START),
    health: { view: () => ({ market: null, control: null, incidents: [] }) },
    serviceLog,
    now: () => START,
    log() {},
  });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'json-cap-token',
    views: { logsQuery: obs.logsQuery },
    log() {},
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const login = await fetch(`${base}/login?token=json-cap-token`, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const res = await fetch(`${base}/api/logs?format=json&limit=2000`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.ok(Buffer.byteLength(bodyText, 'utf8') <= LOG_EXPORT_MAX_BYTES, 'JSON 导出严格不超过 2 MiB');
    const json = JSON.parse(bodyText) as { count: number; truncated: boolean; items: unknown[] };
    assert.equal(json.truncated, true);
    assert.ok(json.count > 0 && json.count < 1_500);
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    obs.close();
    serviceLog.close();
    h.dispose();
  }

  // 验证前端控制面日志合并模型（来源状态、筛选、Trace 排序、CSV 公式中和、JSON 合并）
  const ctrlLines = toControlLogLines([
    { seq: 1, at: START - 500, level: 'problem', source: 'control', traceId: 'req-c1', text: '=CMD|calc 转发失败' },
    { seq: 2, at: START + 100, level: 'info', source: 'control', traceId: null, text: '页面切换完成' },
  ]);
  const matched = ctrlLines.filter(row => matchesLogCriteria(row, {
    filter: 'problems', source: 'control', q: '转发', traceId: 'req-c1', fromMs: null, toMs: null,
  }));
  assert.equal(matched.length, 1);
  const merged = mergeLogRows(
    [{ id: '10', at: START, level: 'info', source: 'executor', traceId: 'req-c1', text: '执行器处理' }],
    matched,
  );
  assert.deepEqual(merged.map(r => r.source), ['executor', 'control']);
  const timeline = buildTraceTimeline(merged);
  assert.deepEqual(timeline.map(s => [s.source, formatOffsetMs(s.offsetMs)]), [
    ['control', '+0 ms'],
    ['executor', '+500 ms'],
  ]);
  const sources = mergeLogSources(
    [
      { source: 'executor', state: 'local', lastSyncAt: START, lastError: null, ingested: 0 },
      { source: 'control', state: 'unconfigured', lastSyncAt: null, lastError: null, ingested: 0 },
    ],
    { status: 'ok', items: ctrlLines, lastSyncAt: START + 1_000 },
  );
  assert.equal(sources.find(s => s.source === 'control')?.state, 'ok');

  const serverCsv = formatLogsCsv([{ id: '10', at: START, level: 'info', source: 'executor', traceId: 'req-c1', text: '执行器处理' }]).csv;
  const mergedCsv = mergeCsvExportText(serverCsv, matched);
  assert.ok(mergedCsv.includes(`"'=CMD|calc 转发失败"`), '合并控制面 CSV 导出须中和公式注入');
  const mergedJson = JSON.parse(mergeJsonExportText(
    JSON.stringify({ exportedAt: START, count: 1, truncated: false, items: [{ id: '10', at: START, level: 'info', source: 'executor', traceId: 'req-c1', text: '执行器处理' }] }),
    matched,
  )) as { count: number; items: { source: string }[] };
  assert.equal(mergedJson.count, 2);
  assert.deepEqual(mergedJson.items.map(i => i.source), ['executor', 'control']);
});

test('进程计数按单调时间差分，兼容重启、过期、缺失、GC 不可用与复位', () => {
  const real = createRuntimeCounters();
  try {
    const sample = real.read()!;
    assert.ok(sample.cpuUs >= 0 && sample.gcCount !== null && sample.gcCount >= 0);
    assert.equal(countersFrom({ ...sample, gcCount: -1 }), null);
    assert.equal(countersFrom({ ...sample, cpuUs: Infinity }), null);
  } finally { real.close(); }
  const delta = createRuntimeDeltas(60000);
  const at = (i: number) => START + i * 60000;
  const frame = (i: number) => ({ at: at(i), mono: i * 60000, cpuUs: i * 150000000, instance: 'a',
    gcCount: i * 7, majorCount: i * 2, gcMs: i * 600 });
  const read = (i: number, data: unknown) => delta('executor', data, at(i));
  assert.equal(read(0, frame(0)), null);
  assert.deepEqual(read(1, frame(1)), { cpuPct: 250, spanMs: 60000, gcCount: 7, majorCount: 2, gcMs: 600, gcPct: 1 });
  assert.equal(read(2, { ...frame(2), instance: 'b' }), null);
  assert.equal(read(3, frame(2)), null);
  assert.equal(read(4, frame(5)), null);
  assert.equal(read(5, frame(5)), null);
  assert.equal(read(6, { ...frame(6), cpuUs: 0 }), null);
  assert.equal(read(8, frame(8)), null);
  assert.equal(read(9, { ...frame(9), gcCount: 0, majorCount: 0, gcMs: 0 })?.gcCount, null);
  assert.equal(read(10, { ...frame(10), gcCount: null, majorCount: null, gcMs: null })?.gcPct, null);
  assert.equal(read(11, null), null);
});

test('四进程 CPU 保峰，GC 次数和耗时累加，缺测与同点覆盖、写失败回滚、裁剪兼容', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-runtime-'));
  const file = join(dataDir, METRICS_HISTORY_FILE);
  let i = 0;
  const now = () => START + 60000 * i;
  const history = openMetricsHistory({ file, now, log() {} });
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); history.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const sampler = createMetricsSampler(history, {
    dataDir, now, readHost: async () => makeHostStatus(now()), restTracker: createRestTelemetryTracker(),
    readCounters: () => {
      const v = { instance: 'private-counter', at: now(), mono: i * 60000, cpuUs: (i + (i >= 100 ? 2 : 0)) * 60000000,
        gcCount: i * 3, majorCount: i, gcMs: 300 * i };
      return { executor: v, market: v, dex: i < 2 ? undefined : v, control: { ...v, gcCount: 0, majorCount: 0, gcMs: 0 } };
    },
  });
  const initial = await sampler.sampleOnce();
  assert.equal(history.query({ range: '1h' }).points[0]!.runtime, undefined);
  i++;
  const first = await sampler.sampleOnce();
  const live = history.query({ range: '1h' });
  assert.equal(live.points[1]!.runtime?.control?.gcMs, 0);
  assert.equal(live.points[1]!.runtime?.dex, undefined);
  assert.ok(!JSON.stringify(live).includes('private-counter'));
  for (i = 2; i <= 360; i++) await sampler.sampleOnce();
  const day = history.query({ range: '24h' });
  assert.ok(day.points.length <= 240);
  assert.equal(day.summary.sampleCount, 361);
  assert.equal(Math.max(...day.points.map(pt => pt.runtime?.executor?.cpuPct ?? 0)), 300);
  assert.equal(day.points.reduce((sum, pt) => sum + (pt.runtime?.executor?.gcCount ?? 0), 0), 1080);
  assert.equal(day.points.reduce((sum, pt) => sum + (pt.runtime?.dex?.gcMs ?? 0), 0), 358 * 300);
  assert.equal(day.points.at(-1)!.runtime?.market?.gcPct, 0.5);
  assert.equal(day.points.at(-1)!.runtime?.control?.gcPct, 0);
  db.exec("CREATE TRIGGER fail_runtime BEFORE INSERT ON metrics_runtime BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.equal(history.record({ ...first, cpuPct: 98 }), false);
  assert.equal(db.prepare('SELECT cpu_pct FROM metrics_samples WHERE ts=?').get(first.ts!)!.cpu_pct, 22.4);
  const count = () => db.prepare('SELECT count(*) n FROM metrics_runtime WHERE ts=?').get(first.ts!)!.n;
  assert.equal(count(), 3);
  db.exec('DROP TRIGGER fail_runtime');
  assert.ok(history.record({ ...initial, ts: first.ts }));
  assert.equal(count(), 0);
  history.prune(now() + METRICS_RETENTION_MS + 1);
  assert.equal(db.prepare('SELECT count(*) n FROM metrics_runtime').get()!.n, 0);
});

test('CPU 与 GC 趋势跳过空桶，保留不等距相邻桶与最右端样本', () => {
  const minute = 60000, day = 1440 * minute;
  const line = (times: number[], width = 6) => {
    const points = times.map(m => ({ ...healthyPoints()[0]!, ts: START + m * minute,
      runtime: { executor: { cpuPct: 225, gcMs: 200, gcPct: 1, gcCount: 2, majorCount: 1, spanMs: minute } } }));
    return buildChartGeometry(points, [...runtimeSeries('gcPct'), ...runtimeSeries('cpuPct')], START, START + day, 1, width * minute)
      .seriesPaths.filter(s => s.path).map(s => s.isolated.length);
  };
  assert.deepEqual(line([5, 17]), [2, 2]);
  assert.deepEqual(line([1, 11]), [0, 0]);
  assert.deepEqual(line([1432, 1440]), [0, 0]);
  assert.deepEqual(line([1, 3], 1), [2, 2]);
  assert.deepEqual(line([1, 2.1], 1), [0, 0]);
});

test('控制面旧版、繁忙和错轮次探测不复用计数，保留 HTTP 可达判据', async () => {
  const sample = JSON.stringify({ instance: 'control', at: START, mono: 10, cpuUs: 12, gcMs: 2, gcCount: 3, majorCount: 1 });
  let mode = 'current', last = '';
  const health = createHealthWatch({ controlPort: 1, notify() {},
    probeControl: async (_port, id) => {
      if (mode === 'current') health.observeControl(sample, id);
      if (mode === 'late') health.observeControl(sample, last);
      if (mode === 'malformed') health.observeControl('{', id);
      if (mode === 'offline') throw new Error('offline');
      last = id;
    },
  });
  for (mode of ['current', 'legacy', 'current', 'late', 'current', 'busy', 'current', 'malformed', 'current', 'offline']) {
    await health.tick();
    health.observeControl(sample, null);
    health.observeControl(sample, last);
    assert.equal(health.view().control?.ok, mode !== 'offline');
    assert.equal(health.counters().control?.instance ?? null, mode === 'current' ? 'control' : null);
  }
});

test('时序指标按 range 缓存 markImmutableView 快照，并在 >15s、record()、prune() 或写库失败时立即失效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-metrics-cache-'));
  const file = join(dir, METRICS_HISTORY_FILE);
  let now = START + 30 * 60_000;
  const history = openMetricsHistory({ file, now: () => now, log() {} });
  const admin = new DatabaseSync(file);
  try {
    assert.equal(METRICS_VIEW_CACHE_TTL_MS, 15_000);
    for (let i = 0; i < 6; i++) {
      history.record({
        ts: now - (5 - i) * 60_000,
        cpuPct: 20,
        memUsedPct: 94,
        memAvailBytes: 450 * MiB,
        diskUsedPct: 40,
        execRssBytes: 470 * MiB,
        execHeapBytes: 120 * MiB,
        execLoopP99Ms: 12,
        marketRssBytes: 140 * MiB,
        marketHeapBytes: 50 * MiB,
        marketLoopP99Ms: 9,
        dexRssBytes: 210 * MiB,
        dexHeapBytes: 80 * MiB,
        dexLoopP99Ms: 11,
        rest429Delta: 0,
        rest403Delta: 0,
        restErrorDelta: 0,
        wsReconnectDelta: 0,
        wsReconnectTotal: 0,
        wsLiveVenues: 10,
        wsTotalVenues: 10,
        sqliteTotalBytes: 20 * MiB,
        sqliteTop: [{ name: 'logs.sqlite', bytes: 20 * MiB }],
      });
    }

    const v7d0 = history.query({ range: '7d' });
    const v1h0 = history.query({ range: '1h' });
    assert.equal(isImmutableView(v7d0), true);
    assert.equal(isImmutableView(v1h0), true);
    assert.notStrictEqual(v7d0, v1h0);
    assert.ok(v7d0.alerts.some(a => a.id === 'rss-executor'), '初始处于近窗口内存告警期');

    // <= 15s 内复用同一不可变快照引用（按 range 独立缓存）
    now += 15_000;
    assert.strictEqual(history.query({ range: '7d' }), v7d0);
    assert.strictEqual(history.query({ range: '1h' }), v1h0);

    // > 15s 告警窗口锚点推进，缓存必须失效重建
    now += 1;
    const v7dAfterTtl = history.query({ range: '7d' });
    assert.notStrictEqual(v7dAfterTtl, v7d0);
    assert.equal(isImmutableView(v7dAfterTtl), true);
    assert.equal(v7dAfterTtl.now, now);

    // 当时钟大幅推进使历史告警样本滑出近期锚点窗口（>15s）后，告警自动解除
    now += 15 * 60_000;
    const v7dCleared = history.query({ range: '7d' });
    assert.notStrictEqual(v7dCleared, v7dAfterTtl);
    assert.deepEqual(v7dCleared.alerts, []);

    // record() 成功写入在 0ms 内立即失效全部 range 缓存
    const okRec = history.record({
      ts: now,
      cpuPct: 33,
      memUsedPct: 45,
      memAvailBytes: 4000 * MiB,
      diskUsedPct: 40,
      execRssBytes: 180 * MiB,
      execHeapBytes: 70 * MiB,
      execLoopP99Ms: 10,
      marketRssBytes: null,
      marketHeapBytes: null,
      marketLoopP99Ms: null,
      dexRssBytes: null,
      dexHeapBytes: null,
      dexLoopP99Ms: null,
      rest429Delta: 5,
      rest403Delta: 0,
      restErrorDelta: 0,
      wsReconnectDelta: 0,
      wsReconnectTotal: 0,
      wsLiveVenues: 10,
      wsTotalVenues: 10,
      sqliteTotalBytes: 21 * MiB,
      sqliteTop: [{ name: 'logs.sqlite', bytes: 21 * MiB }],
    });
    assert.equal(okRec, true);
    const v7dAfterRec = history.query({ range: '7d' });
    assert.notStrictEqual(v7dAfterRec, v7dCleared);
    assert.equal(v7dAfterRec.summary.sampleCount, 7);

    // record() 写库失败亦须在 0ms 内立即失效缓存以反映 writes.failing
    admin.exec("CREATE TRIGGER fail_cache_rec BEFORE INSERT ON metrics_samples BEGIN SELECT RAISE(ABORT, 'disk_full'); END");
    assert.equal(history.record({ ...v7dAfterRec.points[0]!, ts: now + 60_000, rest429Delta: 0, rest403Delta: 0, restErrorDelta: 0, wsReconnectDelta: 0, wsReconnectTotal: 0, sqliteTop: [] }), false);
    const v7dFailing = history.query({ range: '7d' });
    assert.notStrictEqual(v7dFailing, v7dAfterRec);
    assert.equal(v7dFailing.writes.failing, true);
    admin.exec('DROP TRIGGER fail_cache_rec');

    // prune() 在 0ms 内立即失效全部 range 缓存
    const cachedBeforePrune = history.query({ range: '7d' });
    assert.strictEqual(history.query({ range: '7d' }), cachedBeforePrune);
    history.prune(now + METRICS_RETENTION_MS + 120_000);
    const afterPrune = history.query({ range: '7d' });
    assert.notStrictEqual(afterPrune, cachedBeforePrune);
    assert.equal(afterPrune.summary.sampleCount, 0);
  } finally {
    admin.close();
    history.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
