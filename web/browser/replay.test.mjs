// 离线行情回放与多策略模拟页（#/replay）真实无头 Chrome 验收：
// - 覆盖 1280×800 与 390×844 双视口，断言 0 CSP 报错、0 内联 style=、0 横向溢出
// - 运行内置基准回放、展示 KPI / SVG 权益曲线 / 拒单统计 / 成交明细 / 历史记录对比
// - 验证 CSV 与 JSON 导出下载（使用 download.saveAs 兼容远端 Playwright）
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { openReplaySim } from '../../src/replay/wiring.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

async function createReplaySite(t) {
  const replayDir = mkdtempSync(join(tmpdir(), 'tp-browser-replay-'));
  const replay = openReplaySim({ dir: replayDir });
  t.after(() => {
    replay.close();
    rmSync(replayDir, { recursive: true, force: true });
  });
  const site = await serve(t, () => ({
    moduleHttp: registerModuleHttp([replay.module.http]),
  }));
  return { site, replay };
}

describe('replay simulation page', { concurrency: 2 }, () => {
  for (const size of [viewport, mobile]) test(`#254 ${size.width} 残仓结算显示已成交腿，不显示未成交的价格`, async t => {
    const { site } = await createReplaySite(t);
    const page = await openPage(t, browser, site, size);
    await page.route('**/api/replay/run', async route => {
      const response = await route.fetch();
      const report = await response.json();
      const trade = report.trades[0];
      trade.partialFill = { phase: 'open', filledLeg: 'legA', filledAt: trade.openTs };
      trade.exitReason = 'end-of-stream';
      Object.assign(trade.legB, { qty: '0', openPrice: '', closePrice: '' });
      await route.fulfill({ response, json: report });
    });
    await page.goto(`${site.origin}/#/replay`);
    await page.locator('[data-replay-run]').click();
    const row = page.locator('[data-replay-trades] tbody tr').first();
    await row.getByText('单腿开仓 · A 已成交').waitFor();
    assert.match(await row.innerText(), /未成交/);
    assert.doesNotMatch(await row.innerText(), /0 → 0/);
  });

  test('桌面 1280×800：运行内置回放、展示权益曲线与明细、参数对比及 CSV/JSON 导出', async t => {
    const { site } = await createReplaySite(t);
    const page = await openPage(t, browser, site, viewport);

    await page.goto(`${site.origin}/#/replay`);
    await page.locator('[data-replay-page]').waitFor();
    await page.locator('[data-replay-form]').waitFor();

    // 1. Run default builtin oil BZ-CL dual-leg replay
    const runRes1 = page.waitForResponse(res => res.url().includes('/api/replay/run') && res.request().method() === 'POST');
    await page.locator('[data-replay-run]').click();
    assert.equal((await runRes1).status(), 200);
    await page.locator('[data-replay-report]').waitFor();
    await page.locator('[data-replay-chart] .svg-plot-surface').waitFor();

    const firstStats = await page.evaluate(() => ({
      kpiCount: document.querySelectorAll('[data-replay-kpis] .replay-kpi').length,
      tradeRows: document.querySelectorAll('[data-replay-trades] tbody tr').length,
      historyRows: document.querySelectorAll('[data-replay-history] tbody tr').length,
      rejectionChips: document.querySelectorAll('[data-replay-rejections] .replay-rejection-chip').length,
      inlineStyles: document.querySelectorAll('[data-replay-page] [style]').length,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    }));
    assert.equal(firstStats.kpiCount, 8, '应展示 8 项 KPI 摘要卡片');
    assert.ok(firstStats.tradeRows >= 3, `应展示多笔模拟成交，实测 ${firstStats.tradeRows}`);
    assert.equal(firstStats.historyRows, 1, '历史记录应新增 1 条');
    assert.ok(firstStats.rejectionChips >= 1, '应展示风控拒单原因统计');
    assert.equal(firstStats.inlineStyles, 0, '页面严禁包含内联 style=');
    assert.equal(firstStats.overflowX, 0, '1280 桌面视口严禁横向溢出');

    // 2. Run a second variant with higher taker fee on the same dataset and compare against run #1
    await page.locator('#replay-taker-fee').fill('15');
    const runRes2 = page.waitForResponse(res => res.url().includes('/api/replay/run') && res.request().method() === 'POST');
    await page.locator('[data-replay-run]').click();
    assert.equal((await runRes2).status(), 200);
    await page.waitForFunction(() => document.querySelectorAll('[data-replay-history] tbody tr').length === 2);

    // Click "对比" on the second row (run #1) to open the comparison panel + baseline overlay curve
    await page.locator('[data-replay-history] tbody tr').nth(1).getByRole('button', { name: '对比' }).click();
    await page.locator('[data-replay-compare]').waitFor();
    assert.equal(await page.locator('[data-replay-compare] tbody tr').count(), 8);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-replay-page] [style]').length), 0);

    // Optional visual verification screenshot at 1280×800 framed on report KPIs + comparison + SVG equity chart
    if (process.env.TP_REPLAY_SHOT) {
      await page.locator('[data-replay-report]').evaluate(el => el.scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: process.env.TP_REPLAY_SHOT });
    }

    // 3. Export CSV & JSON using download.saveAs (remote Playwright compatible)
    const dlDir = mkdtempSync(join(tmpdir(), 'tp-replay-dl-'));
    t.after(() => rmSync(dlDir, { recursive: true, force: true }));

    const csvReq = page.waitForResponse(res => res.url().includes('/export?format=csv'));
    const csvDlPromise = page.waitForEvent('download');
    await page.locator('[data-replay-export="csv"]').click();
    const [csvRes, csvDownload] = await Promise.all([csvReq, csvDlPromise]);
    assert.equal(csvRes.status(), 200);
    assert.match(csvRes.headers()['content-type'] ?? '', /^text\/csv/i);
    const csvPath = join(dlDir, 'replay.csv');
    await csvDownload.saveAs(csvPath);
    const csvContent = readFileSync(csvPath, 'utf8');
    assert.ok(csvContent.startsWith('run_id,dataset_id,'));
    assert.ok(csvContent.trim().split('\n').length >= 4);

    const jsonReq = page.waitForResponse(res => res.url().includes('/export?format=json'));
    const jsonDlPromise = page.waitForEvent('download');
    await page.locator('[data-replay-export="json"]').click();
    const [jsonRes, jsonDownload] = await Promise.all([jsonReq, jsonDlPromise]);
    assert.equal(jsonRes.status(), 200);
    const jsonPath = join(dlDir, 'replay.json');
    await jsonDownload.saveAs(jsonPath);
    const exportedJson = JSON.parse(readFileSync(jsonPath, 'utf8'));
    assert.equal(exportedJson.strategy, 'dual-leg');
    assert.ok(exportedJson.stats.tradeCount >= 3);

    // 4. Switch to BTC cross-exchange native-spread scenario and run
    await page.locator('[data-replay-dataset]').selectOption('builtin:btc-cross-exchange');
    assert.equal(await page.locator('[data-replay-strategy]').inputValue(), 'native-spread');
    const runRes3 = page.waitForResponse(res => res.url().includes('/api/replay/run') && res.request().method() === 'POST');
    await page.locator('[data-replay-run]').click();
    assert.equal((await runRes3).status(), 200);
    await page.waitForFunction(() => document.querySelectorAll('[data-replay-history] tbody tr').length === 3);
  });

  test('移动端 390×844：运行回放且无横向溢出、无内联样式', async t => {
    const { site } = await createReplaySite(t);
    const page = await openPage(t, browser, site, mobile);

    await page.goto(`${site.origin}/#/replay`);
    await page.locator('[data-replay-form]').waitFor();

    const runRes = page.waitForResponse(res => res.url().includes('/api/replay/run') && res.request().method() === 'POST');
    await page.locator('[data-replay-run]').click();
    assert.equal((await runRes).status(), 200);
    await page.locator('[data-replay-report]').waitFor();
    await page.locator('[data-replay-chart] .svg-plot-surface').waitFor();

    const check = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[data-replay-page] [style]').length,
      tradeTableWrapped: Boolean(document.querySelector('[data-replay-trades] .table-wrap')),
    }));
    assert.equal(check.overflowX, 0, '390 移动端不得横向溢出');
    assert.equal(check.inlineStyles, 0, '390 移动端不得出现内联 style=');
    assert.equal(check.tradeTableWrapped, true, '成交明细表须在 .table-wrap 内横向滚动');
  });
});
