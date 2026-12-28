import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createControl } from '../../src/control/main.ts';
import { createProcessLogRing } from '../../src/core/log-ring.ts';
import { createLogAggregator } from '../../src/service/log-aggregator.ts';
import { createServiceLog } from '../../src/service/service-log.ts';
import { createExecutorServer } from '../../test/executor-http-fixture.ts';
import { createHarness } from '../../test/harness.ts';
import { hidden, json, launchBrowser, mobile, nextRequest, openPage, openStatusWithPausedClock, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = Date.UTC(2026, 11, 18, 6, 30, 0);
const MiB = 1024 * 1024;

function splitSocket(dir) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\tp-browser-obs-${randomUUID()}`
    : join(dir, 'execution.sock');
}

function buildMetricsView(range) {
  const spans = { '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000 };
  const span = spans[range] ?? spans['24h'];
  const from = NOW - span;
  const bucketMs = Math.max(60_000, span / 240);
  const count = Math.min(240, span / bucketMs + 1);
  const points = Array.from({ length: count }, (_, index) => {
    const i = index * 11 / (count - 1);
    return {
      ts: from + Math.round(span * index / (count - 1)),
      cpuPct: 18 + i * 2.1,
      runtime: Object.fromEntries(['executor', 'market', 'dex', 'control'].map((name, j) => [name, {
        cpuPct: j ? 2 * j + i : 190 + i, spanMs: 60000, gcCount: j + 12, majorCount: j || 7, gcMs: 600 * (j + i), gcPct: j + i,
      }])),
      memUsedPct: 42 + i * 0.8,
      diskUsedPct: 39,
      execRssBytes: (range === '1h' ? 581.2 : 210 + i * 14) * MiB,
      execHeapBytes: (85 + i * 3) * MiB,
      execLoopP99Ms: 14 + i * 4.5,
      marketRssBytes: (130 + i * 6) * MiB,
      marketHeapBytes: (48 + i * 2) * MiB,
      marketLoopP99Ms: 11 + i * 2.2,
      dexRssBytes: range === '7d' ? null : (220 + i * 5) * MiB,
      dexHeapBytes: range === '7d' ? null : (90 + i * 2) * MiB,
      dexLoopP99Ms: 16 + i * 1.5,
      rest429: index >= count - 3 ? 3 : index % 4 === 0 ? 1 : 0,
      rest403: i === 11 ? 2 : 0,
      restErrors: index === count - 2 ? 1 : 0,
      wsReconnects: index >= count - 2 ? 2 : 0,
      wsLiveVenues: 10,
      wsTotalVenues: 11,
      sqliteTotalBytes: (38 + i * 4.2) * MiB,
    };
  });
  const files = [
    { name: 'monitor.sqlite', startBytes: 30 * MiB, endBytes: 42 * MiB, growthBytes: 12 * MiB },
    { name: 'logs.sqlite', startBytes: 2 * MiB, endBytes: 32 * MiB, growthBytes: 30 * MiB },
    { name: 'metrics-history.sqlite', startBytes: 6 * MiB, endBytes: 5 * MiB, growthBytes: -MiB },
    { name: 'perpetual-cache.sqlite', startBytes: 0, endBytes: 5.2 * MiB, growthBytes: 5.2 * MiB },
  ];
  return {
    available: true,
    error: null,
    range,
    now: NOW,
    from,
    to: NOW,
    sampleIntervalMs: 60_000,
    retentionMs: spans['7d'],
    bucketMs,
    points,
    latest: {
      ts: NOW,
      memAvailBytes: range === '7d' ? null : 4 * 1024 * MiB,
      memUsedPct: 50,
      sqliteTotalBytes: points.at(-1).sqliteTotalBytes,
      sqliteTop: files.map(f => ({ name: f.name, bytes: f.endBytes })),
      sqliteByFile: range === '6h' ? undefined : {
        from, to: NOW,
        coverage: range === '7d' ? 'partial' : 'complete',
        rows: range === '7d' ? files.map(f => ({ ...f, startBytes: null, growthBytes: null })) : files,
      },
      restByVenue: [
        { venue: 'binance', r429: 7, r403: 2, errors: 1 },
        { venue: 'gate', r429: 2, r403: 0, errors: 0 },
      ],
    },
    summary: {
      sampleCount: span / 60_000 + 1,
      maxExecRssBytes: Math.max(...points.map(p => p.execRssBytes)),
      maxMarketRssBytes: Math.max(...points.map(p => p.marketRssBytes)),
      maxDexRssBytes: Math.max(...points.map(p => p.dexRssBytes)),
      maxExecLoopP99Ms: Math.max(...points.map(p => p.execLoopP99Ms)),
      maxMarketLoopP99Ms: Math.max(...points.map(p => p.marketLoopP99Ms)),
      maxDexLoopP99Ms: Math.max(...points.map(p => p.dexLoopP99Ms)),
      totalRest429: points.reduce((s, p) => s + p.rest429, 0),
      totalRest403: points.reduce((s, p) => s + p.rest403, 0),
      totalRestErrors: points.reduce((s, p) => s + p.restErrors, 0),
      totalWsReconnects: points.reduce((s, p) => s + p.wsReconnects, 0),
      sqliteGrowthBytes: points.at(-1).sqliteTotalBytes - points[0].sqliteTotalBytes,
    },
    alerts: [
      {
        id: 'rate-limit-spike',
        metric: 'rate_limit',
        severity: 'warn',
        title: '交易所 REST 429/403 限流抬头',
        detail: '近 5 分钟出现 9 次 429 与 2 次 403，请留意请求频次',
        value: 11,
        threshold: 5,
      },
      ...(range === '1h' ? [{
        id: 'rss-executor',
        metric: 'rss',
        severity: 'warn',
        title: '执行器 RSS 偏高',
        detail: '近 5 分钟有 5 次达到 450 MiB，中位 581.2 MiB，5 次余量充足，按警告提示',
        value: 581.2 * MiB,
        threshold: 450 * MiB,
      }] : []),
    ],
    writes: { failing: false, since: null, lastError: null },
  };
}

/** Real split control + private-socket executor site so /api/logs/control runs end-to-end as in production. */
async function serveSplitControl(t, traceId) {
  const harness = createHarness();
  const serviceLog = createServiceLog({ file: join(harness.dir, 'logs.sqlite'), now: () => NOW });
  serviceLog.append(`收到原油下单请求 requestId=${traceId} qty=10`, { source: 'executor', at: NOW - 120_000 });
  serviceLog.append(`Binance 行情推送限流失败 HTTP 429 requestId=${traceId}`, { source: 'market', at: NOW - 119_400 });
  serviceLog.append(`DEX 价差评估通过 requestId=${traceId} spread=14bps`, { source: 'dex', at: NOW - 118_900 });
  serviceLog.append(`=HYPERLINK("http://evil") 告警：永续行情断流`, { source: 'mev-worker', at: NOW - 60_000 });
  const aggregator = createLogAggregator({ serviceLog, now: () => NOW });

  // Control logs live strictly in the split control process's ring buffer, never hand-stuffed into serviceLog.
  const controlRing = createProcessLogRing({ source: 'control', now: () => NOW });
  controlRing.append(`控制面转发原油下单 requestId=${traceId} path=/api/oil/order`, { at: NOW - 120_500 });
  controlRing.append(`页面资源热切换完成 v0.307.1`, { at: NOW - 90_000 });

  const home = homeViews('nonempty', NOW);
  let jobs = 0;
  const host = {
    generatedAt: NOW,
    cpu: { usagePercent: 24.5, cores: 8, loadAverage: [0.6, 0.5, 0.4] },
    memory: { totalBytes: 16 * 1024 * MiB, availableBytes: 9.2 * 1024 * MiB, usedBytes: 6.8 * 1024 * MiB, usedPercent: 42.5, swap: null },
    disks: [{ id: 'data', label: '数据目录', totalBytes: 100 * 1024 * MiB, availableBytes: 61 * 1024 * MiB, usedBytes: 39 * 1024 * MiB, usedPercent: 39 }],
    uptimeSeconds: 172_800,
    process: { rssBytes: 245 * MiB, heapUsedBytes: 88 * MiB, uptimeSeconds: 43_200, loopDelayMs: { mean: 3.4, p99: 18.2, max: 42 } },
    connections: [
      { id: 'market', label: '行情服务', state: 'ok', detail: '正常；内存 190 MB（堆 64 MB），事件循环延迟 p99 35 ms' },
      { id: 'dex', label: 'DEX 价差服务', state: 'ok', detail: '正常；内存 270 MB（堆 102 MB），事件循环延迟 p99 32 ms' },
      { id: 'perpetual', label: '永续行情', state: 'ok', detail: '10/10 个交易所正常' },
    ],
  };

  const token = randomUUID();
  const socketPath = splitSocket(harness.dir);
  const distRoot = process.env.TP_WEB_TEST_DIST ? resolve(process.env.TP_WEB_TEST_DIST, '../..') : REPO_ROOT;
  const control = createControl({ current: distRoot, socketPath, logRing: controlRing, log() {} });
  await once(control.server.listen(0, '127.0.0.1'), 'listening');
  const controlPort = control.server.address().port;
  const execServer = createExecutorServer({
    executor: harness.ex,
    accessToken: token,
    browserPort: controlPort,
    executionBuild: 'development',
    views: {
      ...home,
      status: () => {
        const status = home.status();
        return { ...status, health: { ...status.health, loops: status.health.loops.map(loop => ({ ...loop, name: '两腿任务循环' })) } };
      },
      inFlightJobs: () => jobs,
      host: async () => host,
      metricsHistory: range => buildMetricsView(range),
      logs: (filter, before, limit) => serviceLog.page({ filter, before, limit }),
      logsQuery: (params, signal) => aggregator.query({ ...params, signal }),
    },
    log() {},
  });
  await once(execServer.listen(socketPath), 'listening');

  t.after(async () => {
    control.close();
    execServer.closeAllConnections();
    await Promise.all([control.server, execServer].map(s => new Promise(r => s.close(() => r()))));
    serviceLog.close();
    harness.dispose();
  });

  const origin = `http://127.0.0.1:${controlPort}`;
  async function login(context) {
    const response = await context.request.get(`${origin}/login?token=${token}`, { maxRedirects: 0 });
    assert.ok([302, 303].includes(response.status()), 'split control fixture session');
    await response.dispose();
  }
  return { origin, login, setJobs(n) { jobs = n; } };
}

test('后台循环从空闲恢复时先核实在途数，旧快照不冒充当前任务', async t => {
  const site = await serveSplitControl(t, 'req-obs-resume');
  const page = await openPage(t, browser, site, viewport);
  await page.clock.install({ time: new Date(NOW - 60_000) });
  await page.clock.pauseAt(new Date(NOW));
  await openStatusWithPausedClock(page, site.origin + '/#/status');
  const panel = page.locator('[data-status-health]');
  await panel.getByText('在途任务 0 个', { exact: true }).waitFor();
  await hidden(page, true);
  site.setJobs(3);
  const request = await nextRequest(page, '**/api/status*');
  await hidden(page, false);
  const held = await request.taken;
  await panel.getByText('在途任务数待核实').waitFor();
  await panel.getByText(/上次检查/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /在途任务 0 个|秒前/);
  await held.continue();
  await panel.getByText('在途任务 3 个', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await panel.getByText('在途任务数待核实').waitFor();
  assert.doesNotMatch(await panel.innerText(), /在途任务 3 个/);
});

test('采样跨期、离线与等待恢复响应时不显示当前健康，缺口间的单点可见', async t => {
  const site = await serveSplitControl(t, 'req-obs-recovery');
  const page = await openPage(t, browser, site, viewport);
  await page.clock.install({ time: new Date(NOW - 60_000) });
  await page.clock.pauseAt(new Date(NOW));
  const pattern = '**/api/metrics/history*';
  const fresh = { ...buildMetricsView('24h'), alerts: [] };
  fresh.points = fresh.points.map((p, i) => i === 7 ? p : { ...p, execHeapBytes: null, execRssBytes: null });
  await page.route(pattern, route => json(route, { ...fresh, now: NOW + 115_000 }));
  await openStatusWithPausedClock(page, site.origin + '/#/status');
  const trend = page.locator('[data-metrics-trend]');
  const healthy = trend.locator('[data-metrics-healthy]');
  await healthy.waitFor();
  await trend.locator('circle[data-isolated="exec-heap"]').waitFor();
  await trend.locator('circle[data-isolated="exec-rss"]').waitFor();
  await page.clock.fastForward(10_000);
  await trend.getByText('采样已延迟，显示历史结果').waitFor();
  assert.equal(await healthy.count(), 0);

  const restore = async (action, label, pendingLabel) => {
    await action(true);
    await trend.getByText(label).waitFor();
    assert.equal(await healthy.count(), 0);
    const request = await nextRequest(page, pattern);
    await action(false);
    const held = await request.taken;
    await trend.getByText(pendingLabel).waitFor();
    assert.equal(await healthy.count(), 0);
    await json(held, fresh);
    await healthy.waitFor();
    assert.equal(await trend.getByText(/显示上次结果/).count(), 0);
  };
  await restore(value => hidden(page, value), '采样已延迟，显示历史结果', '采样已延迟，显示历史结果');
  await restore(value => page.context().setOffline(value), '网络离线，显示上次结果', '正在刷新，显示上次结果');
});

for (const size of [viewport, mobile]) {
  test(`运行状态时序趋势图与跨四服务日志检索/Trace/导出验收 ${size.width}px`, async t => {
    const traceId = 'req-oil-20261218-009';
    const site = await serveSplitControl(t, traceId);
    const page = await openPage(t, browser, site, size);

    // 1. 状态页：时序指标趋势面板（范围切换、SVG 曲线、趋势预警、键盘聚焦、0 内联 style、0 横向溢出）
    await page.goto(site.origin + '/#/status');
    const trend = page.locator('[data-metrics-trend]');
    await trend.locator('[data-metrics-alerts]').waitFor();
    await page.getByText('在途任务 0 个', { exact: true }).waitFor();
    await page.getByRole('columnheader', { name: '最近循环成功' }).waitFor();
    assert.equal(await trend.locator('[data-metrics-chart]').count(), 6);
    const cpu = trend.locator('[data-metrics-chart="cpu"]'), gc = trend.locator('[data-metrics-chart="gc"]');
    assert.equal(await cpu.locator('path.metrics-line').count(), 4);
    await cpu.getByText('201.0%', { exact: true }).waitFor();
    await cpu.locator('svg').press('Home');
    await cpu.getByText('190.0%', { exact: true }).waitFor();
    await gc.getByRole('button', { name: '大回收' }).click();
    await gc.getByText('7 次', { exact: true }).waitFor();
    await gc.getByRole('button', { name: '耗时' }).click();
    await gc.locator('path[data-series="executor-gcMs"]').waitFor();
    await gc.getByRole('button', { name: '次数' }).click();
    await gc.getByText('12 次', { exact: true }).waitFor();
    await gc.getByRole('button', { name: '占比' }).click();
    await gc.getByText('11.0%', { exact: true }).waitFor();
    if (process.env.TP_METRICS_SCREENSHOTS) {
      await trend.locator('.metrics-charts-grid').screenshot({ path: process.env.TP_METRICS_SCREENSHOTS + '/metrics-' + size.width + '.png' });
    }
    assert.ok((await trend.locator('[data-metrics-chart] svg path.metrics-line').count()) >= 6);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, '状态页不得横向溢出');
    assert.equal(await trend.locator('[style]').count(), 0, '趋势面板严禁出现任何内联 style 属性');

    const memory = trend.locator('[data-metrics-chart="rss"]');
    const files = trend.locator('[data-sqlite-files]');
    const rows = files.locator('tbody tr');
    await memory.locator('path[data-series="exec-heap"]').waitFor();
    assert.equal(await memory.locator('path.metrics-line').count(), 2);
    await memory.getByText('118.0 MiB', { exact: true }).waitFor();
    await trend.getByText('可用 50.0%').waitFor();
    assert.match(await rows.first().innerText(), /logs\.sqlite[\s\S]*\+30\.0 MiB/);
    await files.getByText('-1.0 MiB', { exact: true }).waitFor();
    await files.getByRole('button', { name: /最新占用/ }).click();
    assert.match(await rows.first().innerText(), /monitor\.sqlite/);
    await memory.getByRole('button', { name: '行情' }).click();
    await memory.locator('path[data-series="market-heap"]').waitFor();
    await memory.getByText('70.0 MiB', { exact: true }).waitFor();
    await memory.getByRole('button', { name: '全部 RSS' }).click();
    assert.equal(await memory.locator('path.metrics-line').count(), 3);
    await memory.getByRole('button', { name: 'DEX' }).click();
    await memory.locator('path[data-series="dex-heap"]').waitFor();
    await trend.locator('[data-metrics-range="7d"]').click();
    await memory.getByText('所选区间暂无有效采样').waitFor();
    await files.getByText(/历史清单不完整/).waitFor();
    await trend.getByText(/本次服务器可用内存未知/).waitFor();
    assert.equal(await rows.first().locator('td').last().innerText(), '—');
    await trend.locator('[data-metrics-range="6h"]').click();
    await files.getByText(/旧版采样/).waitFor();
    await memory.getByRole('button', { name: '执行器' }).click();

    // 切换 1h 范围并验证数据更新
    await trend.locator('[data-metrics-range="1h"]').click();
    await trend.getByText('执行器 RSS 偏高').waitFor();
    await memory.locator('svg').focus();
    await memory.locator('svg').press('Home');
    await memory.getByText('85.0 MiB', { exact: true }).waitFor();
    await memory.locator('svg').press('ArrowRight');
    await memory.getByText('85.5 MiB', { exact: true }).waitFor();
    await memory.locator('svg').press('Escape');
    await memory.getByText('118.0 MiB', { exact: true }).waitFor();
    if (size.width === 390) {
      const svg = memory.locator('svg');
      const bounds = await svg.boundingBox();
      await svg.dispatchEvent('pointerdown', { pointerType: 'touch', clientX: bounds.x + 1 });
      await memory.getByText('85.0 MiB', { exact: true }).waitFor();
      await svg.dispatchEvent('pointerdown', { pointerType: 'touch', clientX: bounds.x + bounds.width - 1 });
      await memory.getByText('118.0 MiB', { exact: true }).waitFor();
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, '切换对照图及分库统计后不得横向溢出');
    assert.equal(await trend.locator('[style]').count(), 0, '交互悬停/聚焦后仍必须 0 内联 style');

    const shot = size.width === 1280 ? process.env.TP_OBS_STATUS_SHOT : process.env.TP_OBS_MOBILE_SHOT;
    if (shot) {
      // Fit the full panel between the real sticky toolbar and footer for the review image.
      await page.setViewportSize({ ...size, height: Math.ceil((await trend.boundingBox()).height) + 200 });
      await trend.evaluate(panel => panel.scrollIntoView({ block: 'center' }));
      await trend.screenshot({ path: shot });
      await page.setViewportSize(size);
    }

    await memory.getByRole('button', { name: '行情' }).click();
    await page.reload();
    await memory.locator('path[data-series="market-heap"]').waitFor();
    assert.equal(await trend.locator('[data-metrics-range="1h"]').getAttribute('aria-pressed'), 'true');
    assert.match(await rows.first().innerText(), /monitor\.sqlite/);

    // 2. 日志页：经真实拆分控制面拉取 /api/logs/control，校验来源连通、筛选、跨 4 进程 Trace 与 CSV/JSON 导出
    await page.goto(site.origin + '/#/logs');
    const logs = page.locator('[data-logs]');
    await logs.getByText('收到原油下单请求').waitFor();
    await logs.locator('[data-log-source-pill="control"][data-log-source-state="ok"]').waitFor();
    await logs.getByText('控制面转发原油下单').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, '日志页不得横向溢出');
    assert.equal(await logs.locator('[style]').count(), 0, '日志页严禁出现任何内联 style 属性');

    // 按进程筛选 control（直接验证真实拆分控制面日志在列表可见）
    await logs.locator('[data-log-source-select]').selectOption('control');
    await logs.getByText('页面资源热切换完成 v0.307.1').waitFor();
    assert.equal(await logs.locator('tbody tr').count(), 2);

    // 按进程筛选 market
    await logs.locator('[data-log-source-select]').selectOption('market');
    await logs.getByText('Binance 行情推送限流').waitFor();
    assert.equal(await logs.locator('tbody tr').count(), 1);

    // 恢复全部进程 + 关键词搜索（命中来自 /api/logs/control 的控制面日志）
    await logs.locator('[data-log-source-select]').selectOption('all');
    await logs.locator('[data-log-search]').fill('热切换');
    await logs.locator('[data-log-submit]').click();
    await logs.getByText('页面资源热切换完成').waitFor();
    assert.equal(await logs.locator('tbody tr').count(), 1);

    await logs.locator('[data-log-search]').fill('尚未提交');
    await page.reload();
    await logs.getByText('页面资源热切换完成').waitFor();
    assert.equal(await logs.locator('[data-log-search]').inputValue(), '热切换');

    // 清空并点击表格中的 traceId 芯片，验证跨 4 进程（control -> executor -> market -> dex）Trace 链路视图
    await logs.locator('[data-log-reset]').click();
    await logs.locator(`[data-trace-chip="${traceId}"]`).first().click();
    const tracePanel = logs.locator('[data-trace-panel]');
    await tracePanel.waitFor();
    await page.reload();
    await tracePanel.locator('[data-trace-step]').nth(3).waitFor();
    assert.equal(await logs.locator('[data-log-trace-input]').inputValue(), traceId);
    assert.equal(await tracePanel.locator('[data-trace-step]').count(), 4);
    assert.deepEqual(
      await tracePanel.locator('[data-trace-step]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-trace-step'))),
      ['control', 'executor', 'market', 'dex'],
    );
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'Trace 链路视图下不得横向溢出');
    assert.equal(await logs.locator('[style]').count(), 0, 'Trace 链路视图下严禁出现内联 style');

    if (size.width === 1280 && process.env.TP_OBS_LOGS_SHOT) {
      await page.screenshot({ path: process.env.TP_OBS_LOGS_SHOT });
    }

    // 验证 CSV 与 JSON 导出请求均返回 200 且下载产物包含全部 4 个进程（含控制面）；使用 saveAs 兼容远端 Playwright
    const dlDir = mkdtempSync(join(tmpdir(), 'tp-obs-dl-'));
    t.after(() => rmSync(dlDir, { recursive: true, force: true }));
    const csvReq = page.waitForResponse(res => res.url().includes('/api/logs?') && res.url().includes('format=csv'));
    const csvDownloadPromise = page.waitForEvent('download');
    await logs.locator('[data-log-export="csv"]').click();
    const [csvRes, csvDownload] = await Promise.all([csvReq, csvDownloadPromise]);
    assert.equal(csvRes.status(), 200);
    assert.match(csvRes.headers()['content-type'] ?? '', /^text\/csv/i);
    const csvPath = join(dlDir, 'service-logs.csv');
    await csvDownload.saveAs(csvPath);
    const csvText = readFileSync(csvPath, 'utf8');
    assert.equal(csvText.trimEnd().split('\n').length, 5, 'CSV 导出应含表头 + 跨 4 进程共 4 行');
    assert.ok(csvText.includes('控制面转发原油下单'), 'CSV 导出应合并控制面链路日志');

    const jsonReq = page.waitForResponse(res => res.url().includes('/api/logs?') && res.url().includes('format=json'));
    const jsonDownloadPromise = page.waitForEvent('download');
    await logs.locator('[data-log-export="json"]').click();
    const [jsonRes, jsonDownload] = await Promise.all([jsonReq, jsonDownloadPromise]);
    assert.equal(jsonRes.status(), 200);
    const jsonPath = join(dlDir, 'service-logs.json');
    await jsonDownload.saveAs(jsonPath);
    const exported = JSON.parse(readFileSync(jsonPath, 'utf8'));
    assert.equal(exported.count, 4);
    assert.deepEqual(exported.items.map(item => item.source).sort(), ['control', 'dex', 'executor', 'market']);

    // 退出链路视图
    await tracePanel.locator('[data-trace-exit]').click();
    await tracePanel.waitFor({ state: 'detached' });

    // P1-1 回归（桌面端）：/api/logs/control 瞬时 500 保留上次控制面日志并标暂不可达；随后 401 会话过期须立即清空旧控制面日志并呈现错误态
    if (size.width === 1280) {
      let mode = '500';
      await page.route('**/api/logs/control*', route => {
        if (mode === '500') {
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: '控制面临时异常' }) });
        }
        return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'session', message: '会话已失效' }) });
      });
      await logs.locator('[data-log-source-pill="control"][data-log-source-state="unavailable"]').waitFor({ timeout: 10_000 });
      await logs.getByText('控制面转发原油下单').waitFor();

      mode = '401';
      await page.route('**/api/logs?*', route =>
        route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'session', message: '会话已失效' }) }),
      );
      await logs.locator('[data-log-search]').fill('控制面');
      await logs.locator('[data-log-submit]').click();
      await logs.getByText('控制面转发原油下单').waitFor({ state: 'detached', timeout: 5_000 });
      await logs.getByText('读取日志失败').waitFor({ timeout: 5_000 });
    }
  });
}
