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
  LOG_EXPORT_MAX_ROWS,
  createProcessLogRing,
  extractTraceId,
  formatLogsCsv,
  sanitizeCsvCell,
} from '../src/core/log-ring.ts';
import { dexLogs } from '../src/dex/ipc.ts';
import { createDexServer } from '../src/dex/server.ts';
import type { HostStatus } from '../src/host-status.ts';
import { marketLogs } from '../src/market/ipc.ts';
import { createMarketServer } from '../src/market/server.ts';
import { READ_SCOPES, createReadTokens, readTokenAllows } from '../src/read-token.ts';
import { createLogAggregator } from '../src/service/log-aggregator.ts';
import {
  METRICS_HISTORY_FILE,
  METRICS_MAX_POINTS,
  METRICS_RETENTION_MS,
  computeMetricsAlerts,
  createMetricsSampler,
  createRestTelemetryTracker,
  metricsOpenError,
  openMetricsHistory,
  scanSqliteFootprint,
  type MetricsPoint,
} from '../src/service/metrics-history.ts';
import { createObservabilityWiring } from '../src/service/obs-wiring.ts';
import { createServiceLog } from '../src/service/service-log.ts';
import { buildChartGeometry, metricsHistoryPath } from '../web/src/metrics-trend-model.ts';
import { buildLogsUrl, buildTraceTimeline, formatOffsetMs } from '../web/src/logs-query-model.ts';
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
        execHeapBytes: 70 * MiB,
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
    assert.ok(downsampled.points.some(pt => pt.execLoopP99Ms === 88), '降采样须保留事件循环 p99 峰值');

    const footprint = await scanSqliteFootprint(dir);
    assert.ok(footprint.totalBytes >= 195_000);
    assert.ok(footprint.top.every(item => !item.name.includes('/') && !item.name.includes('\\')));
  } finally {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('时序指标：趋势预警识别高水位 RSS、SQLite 急增、事件循环 p99 偏高、429/403 突增与 WS 重连风暴', () => {
  const healthy: MetricsPoint[] = Array.from({ length: 6 }, (_, i) => ({
    ts: START + i * 60_000,
    cpuPct: 12,
    memUsedPct: 35,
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
  assert.deepEqual(computeMetricsAlerts(healthy), []);

  const degraded: MetricsPoint[] = healthy.map((pt, i) => ({
    ...pt,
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

    // /api/logs/control
    assert.equal((await sesGet('/api/logs/control')).status, 200);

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
