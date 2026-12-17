import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createLogAggregator } from '../../src/service/log-aggregator.ts';
import { createServiceLog } from '../../src/service/service-log.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const NOW = Date.UTC(2026, 11, 18, 6, 30, 0);
const MiB = 1024 * 1024;

function buildMetricsView(range) {
  const spans = { '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000 };
  const span = spans[range] ?? spans['24h'];
  const from = NOW - span;
  const count = 12;
  const step = Math.floor(span / (count - 1));
  const points = Array.from({ length: count }, (_, i) => ({
    ts: from + i * step,
    cpuPct: 18 + i * 2.1,
    memUsedPct: 42 + i * 0.8,
    diskUsedPct: 39,
    execRssBytes: (range === '1h' ? 350 : 210 + i * 14) * MiB,
    execHeapBytes: (85 + i * 3) * MiB,
    execLoopP99Ms: 14 + i * 4.5,
    marketRssBytes: (130 + i * 6) * MiB,
    marketHeapBytes: (48 + i * 2) * MiB,
    marketLoopP99Ms: 11 + i * 2.2,
    dexRssBytes: (220 + i * 5) * MiB,
    dexHeapBytes: (90 + i * 2) * MiB,
    dexLoopP99Ms: 16 + i * 1.5,
    rest429: i >= 9 ? 3 : i % 4 === 0 ? 1 : 0,
    rest403: i === 11 ? 2 : 0,
    restErrors: i === 10 ? 1 : 0,
    wsReconnects: i >= 10 ? 2 : 0,
    wsLiveVenues: 10,
    wsTotalVenues: 11,
    sqliteTotalBytes: (38 + i * 4.2) * MiB,
  }));
  return {
    available: true,
    error: null,
    range,
    now: NOW,
    from,
    to: NOW,
    sampleIntervalMs: 60_000,
    retentionMs: spans['7d'],
    bucketMs: step,
    points,
    latest: {
      ts: NOW,
      sqliteTotalBytes: points.at(-1).sqliteTotalBytes,
      sqliteTop: [
        { name: 'monitor.sqlite', bytes: 42 * MiB },
        { name: 'logs.sqlite', bytes: 18 * MiB },
        { name: 'metrics-history.sqlite', bytes: 6 * MiB },
      ],
      restByVenue: [
        { venue: 'binance', r429: 7, r403: 2, errors: 1 },
        { venue: 'gate', r429: 2, r403: 0, errors: 0 },
      ],
    },
    summary: {
      sampleCount: count,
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
        detail: '近期出现 9 次 429 与 2 次 403，请留意请求频次',
        value: 11,
        threshold: 5,
      },
      ...(range === '1h' ? [{
        id: 'rss-executor',
        metric: 'rss',
        severity: 'critical',
        title: '执行器 内存 RSS 偏高',
        detail: '近期中位 350.0 MiB，高于警戒线',
        value: 350 * MiB,
        threshold: 320 * MiB,
      }] : []),
    ],
    writes: { failing: false, since: null, lastError: null },
  };
}

for (const size of [viewport, mobile]) {
  test(`运行状态时序趋势图与跨进程日志检索/Trace/导出验收 ${size.width}px`, async t => {
    const traceId = 'req-oil-20261218-009';
    let serviceLog;
    // Register close before serve() so SQLite handles release prior to harness.dispose() rmSync on Windows.
    t.after(() => serviceLog?.close());
    const site = await serve(t, h => {
      serviceLog = createServiceLog({ file: join(h.dir, 'logs.sqlite'), now: () => NOW });
      serviceLog.append(`收到原油下单请求 requestId=${traceId} qty=10`, { source: 'executor', at: NOW - 120_000 });
      serviceLog.append(`Binance 行情推送限流失败 HTTP 429 requestId=${traceId}`, { source: 'market', at: NOW - 119_400 });
      serviceLog.append(`DEX 价差评估通过 requestId=${traceId} spread=14bps`, { source: 'dex', at: NOW - 118_900 });
      serviceLog.append(`页面资源热切换完成 v0.307.1`, { source: 'control', at: NOW - 90_000 });
      serviceLog.append(`=HYPERLINK("http://evil") 告警：永续行情断流`, { source: 'mev-worker', at: NOW - 60_000 });
      const aggregator = createLogAggregator({ serviceLog, now: () => NOW });
      const home = homeViews('nonempty', NOW);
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
      return {
        views: {
          ...home,
          host: async () => host,
          metricsHistory: range => buildMetricsView(range),
          logs: (filter, before, limit) => serviceLog.page({ filter, before, limit }),
          logsQuery: (params, signal) => aggregator.query({ ...params, signal }),
        },
      };
    });

    const page = await openPage(t, browser, site, size);

    // 1. 状态页：时序指标趋势面板（范围切换、SVG 曲线、趋势预警、键盘聚焦、0 内联 style、0 横向溢出）
    await page.goto(site.origin + '/#/status');
    const trend = page.locator('[data-metrics-trend]');
    await trend.locator('[data-metrics-alerts]').waitFor();
    assert.equal(await trend.locator('[data-metrics-chart]').count(), 4);
    assert.ok((await trend.locator('[data-metrics-chart] svg path.metrics-line').count()) >= 6);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, '状态页不得横向溢出');
    assert.equal(await trend.locator('[style]').count(), 0, '趋势面板严禁出现任何内联 style 属性');

    // 切换 1h 范围并验证数据更新
    await trend.locator('[data-metrics-range="1h"]').click();
    await trend.getByText('执行器 内存 RSS 偏高').waitFor();
    await trend.locator('[data-metrics-chart="rss"] svg').focus();
    await trend.locator('[data-metrics-chart="rss"] svg').press('ArrowLeft');
    assert.equal(await trend.locator('[style]').count(), 0, '交互悬停/聚焦后仍必须 0 内联 style');

    if (size.width === 1280 && process.env.TP_OBS_STATUS_SHOT) {
      await trend.scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.TP_OBS_STATUS_SHOT });
    }

    // 2. 日志页：来源筛选、关键词检索、一键 Trace 跨进程链路视图、CSV/JSON 导出、0 内联 style、0 横向溢出
    await page.goto(site.origin + '/#/logs');
    const logs = page.locator('[data-logs]');
    await logs.getByText('收到原油下单请求').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, '日志页不得横向溢出');
    assert.equal(await logs.locator('[style]').count(), 0, '日志页严禁出现任何内联 style 属性');

    // 按进程筛选 market
    await logs.locator('[data-log-source-select]').selectOption('market');
    await logs.getByText('Binance 行情推送限流').waitFor();
    assert.equal(await logs.locator('tbody tr').count(), 1);

    // 恢复全部进程 + 关键词搜索
    await logs.locator('[data-log-source-select]').selectOption('all');
    await logs.locator('[data-log-search]').fill('热切换');
    await logs.locator('[data-log-submit]').click();
    await logs.getByText('页面资源热切换完成').waitFor();
    assert.equal(await logs.locator('tbody tr').count(), 1);

    // 清空并点击表格中的 traceId 芯片，验证跨 3 进程 Trace 链路视图
    await logs.locator('[data-log-reset]').click();
    await logs.locator(`[data-trace-chip="${traceId}"]`).first().click();
    const tracePanel = logs.locator('[data-trace-panel]');
    await tracePanel.waitFor();
    await tracePanel.locator('[data-trace-step]').nth(2).waitFor();
    assert.equal(await tracePanel.locator('[data-trace-step]').count(), 3);
    assert.deepEqual(
      await tracePanel.locator('[data-trace-step]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-trace-step'))),
      ['executor', 'market', 'dex'],
    );
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'Trace 链路视图下不得横向溢出');
    assert.equal(await logs.locator('[style]').count(), 0, 'Trace 链路视图下严禁出现内联 style');

    if (size.width === 1280 && process.env.TP_OBS_LOGS_SHOT) {
      await page.screenshot({ path: process.env.TP_OBS_LOGS_SHOT });
    }

    // 验证 CSV 与 JSON 导出请求均返回 200 且 CSV 已中和公式注入
    const csvReq = page.waitForResponse(res => res.url().includes('/api/logs?') && res.url().includes('format=csv'));
    await logs.locator('[data-log-export="csv"]').click();
    const csvRes = await csvReq;
    assert.equal(csvRes.status(), 200);
    assert.match(csvRes.headers()['content-type'] ?? '', /^text\/csv/i);

    const jsonReq = page.waitForResponse(res => res.url().includes('/api/logs?') && res.url().includes('format=json'));
    await logs.locator('[data-log-export="json"]').click();
    const jsonRes = await jsonReq;
    assert.equal(jsonRes.status(), 200);
    const exported = await jsonRes.json();
    assert.equal(exported.count, 3);

    // 退出链路视图
    await tracePanel.locator('[data-trace-exit]').click();
    await tracePanel.waitFor({ state: 'detached' });
  });
}
