// 策略级绩效归因与执行质量页面（#/analytics）双视口（1280×800 / 390×844）浏览器验收。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { openAnalytics } from '../../src/service/analytics/wiring.ts';
import { openStore } from '../../src/store.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-18T10:00:00+08:00');

function buildAnalyticsFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-analytics-web-'));
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const oilJob = {
    id: 'web-oil-1',
    status: 'completed',
    createdAt: NOW_MS - 2 * DAY_MS,
    legs: [
      { index: 0, venue: 'binance', symbol: 'CLUSDT', orderSide: 'buy', quantity: '10', quote: { bid: '69.95', ask: '70.00' } },
      { index: 1, venue: 'bybit', symbol: 'BZUSDT', orderSide: 'sell', quantity: '10', quote: { bid: '74.00', ask: '74.05' } },
    ],
  };
  store.db.prepare('INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, 1, 1, ?, ?, ?)')
    .run('web-oil-1', 'completed', oilJob.createdAt, oilJob.createdAt, JSON.stringify(oilJob));
  store.db.prepare('INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)')
    .run('web-op-0', 'web-oil-1', 0, 'binance', 'coid-web-0', 'filled', JSON.stringify({
      id: 'web-op-0', jobId: 'web-oil-1', leg: 0, state: 'filled',
      request: { quantity: '10' }, filledQuantity: '10', averagePrice: '70.01',
    }));
  store.db.prepare('INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)')
    .run('web-op-1', 'web-oil-1', 1, 'bybit', 'coid-web-1', 'filled', JSON.stringify({
      id: 'web-op-1', jobId: 'web-oil-1', leg: 1, state: 'filled',
      request: { quantity: '10' }, filledQuantity: '10', averagePrice: '74.00',
    }));

  const equityValues = [
    120_000, 121_400, 123_200, 121_800, 119_100, 120_600, 122_900, 124_500,
    125_200, 124_100, 126_800, 128_400, 127_900, 130_200, 131_600,
  ];
  const trend = equityValues.map((adjusted, idx) => {
    const time = NOW_MS - (equityValues.length - 1 - idx) * DAY_MS;
    const date = new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
    return { id: idx + 1, date, time, total: adjusted, withdrawn: 0, held: adjusted, adjusted };
  });

  const analytics = openAnalytics({
    now: () => NOW_MS,
    storeDb: store.db,
    asset: {
      history: async () => ({
        imported: true,
        dataKind: 'personal',
        today: '2026-12-18',
        trend,
      }),
    },
    oilEnabled: true,
    oilPnl: {
      read: ({ range }) => ({
        currency: 'USDT',
        range,
        status: 'ready',
        totals: range === '7d'
          ? { realized: '640.00', funding: '95.50', fee: '-72.00' }
          : { realized: '2480.00', funding: '310.20', fee: '-245.50' },
      }),
    },
    hynixEnabled: true,
    cexWick: {
      views: {
        state: () => ({
          status: 'running',
          mode: 'live',
          positions: [{ status: 'hedged', residualQty: '0', binanceQty: '10' }],
        }),
        history: () => ({
          items: [
            { id: 'cw-1', mode: 'live', status: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - 2 * DAY_MS + 12_000, binanceQty: '10', residualQty: '0', realizedPnlUsd: '520.00', feesUsd: '48.00', netPnlUsd: '472.00' },
            { id: 'cw-2', mode: 'live', status: 'closed', openedAt: NOW_MS - 5 * DAY_MS, closedAt: NOW_MS - 5 * DAY_MS + 9_000, binanceQty: '8', residualQty: '0', realizedPnlUsd: '310.00', feesUsd: '32.00', netPnlUsd: '278.00' },
            { id: 'cw-s1', mode: 'shadow', status: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - 2 * DAY_MS + 8_000, binanceQty: '10', residualQty: '0', realizedPnlUsd: '680.00', feesUsd: '50.00', netPnlUsd: '630.00' },
          ],
          hasMore: false,
          nextBefore: null,
        }),
        telemetry: () => ({
          hedgeCount: 18,
          p50RoundTripMs: 92,
          avgSlipBps: 1.4,
          recentSamples: [
            { at: NOW_MS - DAY_MS, roundTripMs: 74, actualSlipBps: 0.9 },
            { at: NOW_MS - 2 * DAY_MS, roundTripMs: 92, actualSlipBps: 1.4 },
            { at: NOW_MS - 3 * DAY_MS, roundTripMs: 168, actualSlipBps: 2.2 },
          ],
        }),
      },
    },
    apyx: {
      views: {
        exec: {
          stateView: () => ({
            status: 'running',
            activePositions: [],
            recentHedges: [
              { status: 'filled', sentAt: NOW_MS - 2 * DAY_MS, ackAt: NOW_MS - 2 * DAY_MS + 115 },
              { status: 'filled', sentAt: NOW_MS - DAY_MS, ackAt: NOW_MS - DAY_MS + 185 },
            ],
          }),
          historyView: () => ({
            items: [
              { id: 'apx-1', mode: 'live', status: 'closed', openedAt: NOW_MS - 6 * DAY_MS, closedAt: NOW_MS - 3 * DAY_MS, hedgeFeeUsd: 18.5, realizedPnlUsd: 420.0 },
              { id: 'apx-obs', mode: 'observe', status: 'closed', openedAt: NOW_MS - 6 * DAY_MS, closedAt: NOW_MS - 3 * DAY_MS, hedgeFeeUsd: 16.0, realizedPnlUsd: 455.0 },
            ],
            next: null,
          }),
        },
        flashLoop: {
          stateView: () => ({
            status: 'running',
            activePositions: [],
            recentTxs: [
              { status: 'confirmed', createdAt: NOW_MS - 2 * DAY_MS },
              { status: 'confirmed', createdAt: NOW_MS - DAY_MS },
            ],
          }),
          historyView: () => ({
            items: [
              { id: 'fl-1', mode: 'live', status: 'closed', createdAt: NOW_MS - 4 * DAY_MS, closedAt: NOW_MS - DAY_MS, hedgeFeeUsdc: 12.0, realizedPnlUsdc: 295.0 },
            ],
            next: null,
          }),
        },
      },
    },
    options: {
      running: () => true,
      views: {
        state: () => ({
          tasks: [
            { id: 't1', status: 'completed', acceptedAt: NOW_MS - 3 * DAY_MS },
            { id: 't2', status: 'completed', acceptedAt: NOW_MS - DAY_MS },
          ],
        }),
        performance: () => ({
          groups: [
            { id: 'opt-1', status: 'closed', openedAt: NOW_MS - 10 * DAY_MS, closedAt: NOW_MS - 4 * DAY_MS, openFee: 14, closeFee: 12, deliveryFee: 0, closureKind: 'early', netPnl: 880 },
          ],
        }),
      },
    },
    fundingbook: {
      views: {
        state: () => ({
          running: true,
          rounds: Array.from({ length: 24 }, (_, idx) => ({ id: idx + 1, at: NOW_MS - idx * 3_600_000 })),
          book: { startedAt: NOW_MS - 20 * DAY_MS, initialCapital: 25_000, realized: 45, funding: 380, fees: 28 },
        }),
      },
    },
    mev: {
      views: {
        state: () => ({
          mode: 'live',
          setup: { stage: 'ready', remote: false, error: null },
          tokens: [{ symbol: 'WETH', priceUsd: 3_200 }],
          builders: [{ avgLatencyMs: 64 }],
          transactions: [
            // profitUsd=120.8 已扣 bribeEth=0.006*3200=19.2 -> gross=140, fees=(0.004+0.006)*3200=32, net=120.8-12.8=108
            { createdAt: NOW_MS - 2 * DAY_MS, settledAt: NOW_MS - 2 * DAY_MS, status: 'success', profitUsd: 120.8, feeEth: 0.004, bribeEth: 0.006 },
          ],
          opportunities: [
            { at: NOW_MS - 2 * DAY_MS, netUsd: 165, outcome: 'observed' },
          ],
        }),
      },
    },
  });
  return {
    analytics,
    close() {
      analytics.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function openAnalyticsSite(t, size) {
  const fixture = buildAnalyticsFixture();
  const site = await serve(t, () => ({
    views: homeViews('nonempty', NOW_MS),
    moduleHttp: registerModuleHttp([fixture.analytics.module.http]),
  }));
  t.after(() => fixture.close());
  const page = await openPage(t, browser, site, size);
  const cspViolations = [];
  page.on('console', msg => {
    if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  await page.goto(`${site.origin}/#/analytics`);
  await page.locator('[data-analytics-page]').waitFor();
  return { page, site, cspViolations };
}

describe('analytics page', { concurrency: 2 }, () => {
  test('桌面 1280×800：展示 KPI、净值与回撤双 SVG 曲线、策略归因/执行表、切换窗口及 CSV/JSON 导出下载（0 溢出 / 0 内联 style）', async t => {
    const { page, cspViolations } = await openAnalyticsSite(t, viewport);

    // 验证 KPI、SVG 曲线与表格渲染
    assert.match(await page.locator('[data-kpi-cum-return]').innerText(), /\+\$11,600\.00/);
    assert.match(await page.locator('[data-kpi-max-dd]').innerText(), /-3\.33%/);
    assert.equal(await page.locator('[data-chart="equity"] svg').count(), 1);
    assert.equal(await page.locator('[data-chart="drawdown"] svg').count(), 1);
    assert.equal(await page.locator('[data-attr-row="oil"]').count(), 1);
    assert.equal(await page.locator('[data-attr-row="cex-wick"]').count(), 1);
    assert.equal(await page.locator('[data-attr-row="fundingbook"]').count(), 1);
    assert.equal(await page.locator('[data-exec-row="cex-wick"]').count(), 1);

    // 悬停 SVG 曲线验证联动读数且仍保持 0 内联 style=
    const equitySvg = page.locator('[data-chart="equity"] svg');
    const box = await equitySvg.boundingBox();
    assert.ok(box && box.width > 100 && box.height > 100);
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);

    const desktopCheck = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[style]').length,
    }));
    assert.equal(desktopCheck.overflowX, 0, '1280 视口下整页不应横向溢出');
    assert.equal(desktopCheck.inlineStyles, 0, '整页（含图表悬停态）不应存在内联 style=');
    assert.deepEqual(cspViolations, [], '不应触发任何 CSP 错误');

    // 如环境变量指定截图路径，在默认 30d 完整态截 1280 视口图供目视检查
    if (process.env.TP_ANALYTICS_SHOT) {
      await page.screenshot({ path: process.env.TP_ANALYTICS_SHOT });
    }

    // 切换时间窗口至 7d，验证重新请求并刷新指标
    const req7d = page.waitForResponse(r => r.url().includes('/api/analytics/overview?range=7d') && r.status() === 200);
    await page.locator('[data-analytics-range="7d"]').click();
    await req7d;
    assert.equal(await page.locator('[data-analytics-range="7d"]').getAttribute('aria-pressed'), 'true');

    // 验证 CSV 与 JSON 导出下载（严禁调用 download.path()，统一使用 download.saveAs 兼容远端 Playwright）
    const dlDir = mkdtempSync(join(tmpdir(), 'tp-analytics-dl-'));
    t.after(() => rmSync(dlDir, { recursive: true, force: true }));

    const [csvDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-link="attribution-csv"]').click(),
    ]);
    assert.equal(csvDownload.suggestedFilename(), 'analytics-attribution-7d.csv');
    const csvTarget = join(dlDir, 'attribution-7d.csv');
    await csvDownload.saveAs(csvTarget);
    const csvBody = readFileSync(csvTarget, 'utf8');
    assert.ok(csvBody.startsWith('module,label,enabled,'));
    assert.ok(csvBody.includes('cex-wick'));

    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-link="daily-json"]').click(),
    ]);
    assert.equal(jsonDownload.suggestedFilename(), 'analytics-daily-7d.json');
    const jsonTarget = join(dlDir, 'daily-7d.json');
    await jsonDownload.saveAs(jsonTarget);
    const parsedJson = JSON.parse(readFileSync(jsonTarget, 'utf8'));
    assert.equal(parsedJson.kind, 'daily');
    assert.equal(parsedJson.range, '7d');
    assert.ok(Array.isArray(parsedJson.rows) && parsedJson.rows.length >= 7);
  });

  test('移动端 390×844：零横向溢出、宽表容器内滚动且零内联 style', async t => {
    const { page, cspViolations } = await openAnalyticsSite(t, mobile);
    const mobileCheck = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[style]').length,
      attrWrapScrollable: document.querySelector('[data-analytics-attribution] .table-wrap').scrollWidth > 360,
    }));
    assert.equal(mobileCheck.overflowX, 0, '390 视口下整页不应横向溢出');
    assert.equal(mobileCheck.inlineStyles, 0, '390 视口下不应存在内联 style=');
    assert.equal(mobileCheck.attrWrapScrollable, true, '归因宽表应在独立 .table-wrap 容器内横向滚动');
    assert.deepEqual(cspViolations, []);
  });
});
