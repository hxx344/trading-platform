import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, VENUE_SPECS } from '../../src/fundingbook/model.ts';
import { hash, json, launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { homeOverview, loadingSite } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const at = Date.UTC(2026, 11, 27, 1);
test('总览兼容只标策略异常的旧响应，主日志查询失败时明示控制面部分结果', async t => {
  const site = await loadingSite(t, 'nonempty');
  const page = await openPage(t, browser, site, viewport);
  const data = homeOverview('nonempty', at);
  data.strategies[0].state = 'error';
  data.risk.symbolExposures = [];
  data.risk.totalGrossNotionalUsd = 0;
  await page.route('**/api/risk/overview', r => json(r, data));
  await page.goto(site.origin + '/#/overview');
  const card = page.locator('.ov-kpi').filter({ hasText: '净 Delta' });
  await card.waitFor();
  assert.match(await card.innerText(), /待估价/);
  assert.equal(await card.locator('.ov-pill.warn').count(), 1);
  await page.route('**/api/logs?*', r => json(r, { message: '聚合源断开' }, 503));
  await page.route('**/api/logs/control?*', r => json(r, { available: true, items: [
    { seq: 1, at, level: 'info', source: 'control', traceId: null, text: '控制面在线' },
  ] }));
  await hash(page, '#/logs');
  await page.getByText('控制面在线', { exact: true }).waitFor();
  await page.getByText(/主日志读取失败，仅显示控制面记录/).waitFor({ timeout: 5000 });
});

test('日志相对窗口遇时钟回拨重新请求较早记录', async t => {
  const site = await loadingSite(t, 'nonempty');
  const page = await openPage(t, browser, site, viewport);
  const hour = 3_600_000;
  const starts = [];
  await page.clock.setFixedTime(at);
  await page.route('**/api/logs/control?*', r => json(r, { available: false }));
  await page.route('**/api/logs?*', r => {
    const start = Number(new URL(r.request().url()).searchParams.get('from'));
    starts.push(start);
    return json(r, { items: [{ id: '2', at, level: 'info', source: 'market', text: '当前' },
      { id: '1', at: at - 1.25 * hour, level: 'info', source: 'market', text: '回拨后进入窗口' }].filter(row => row.at >= start),
      next: null, sources: [] });
  });
  await page.goto(site.origin + '/#/logs');
  await page.getByText('回拨后进入窗口').waitFor();
  await page.getByRole('button', { name: '1 小时', exact: true }).click();
  await page.getByText('回拨后进入窗口').waitFor({ state: 'hidden' });
  await page.getByRole('cell', { name: '当前', exact: true }).waitFor();
  await page.clock.setFixedTime(at - hour / 2);
  await page.locator('[data-log-refresh]').click();
  await page.getByText('回拨后进入窗口').waitFor({ timeout: 5000 });
  assert.ok(starts.includes(at - hour));
  assert.equal(starts.at(-1), at - 1.5 * hour);
});

function fundingView() {
  const accounts = ['binance', 'bybit'].map((venue, index) => ({
    id: venue, venue, equityBefore: 5000, equity: 5000, gross: 3000, sigma: 100, mm: 30, distance: 49.7,
    positions: ['BTC', 'ETH', 'SOL'].map((base, i) => ({
      base, notional: (index ? -1 : 1) * 1000, adjustedApr: [-0.1, 0.02, 0][i],
    })),
  }));
  return {
    running: true, settings: { ...DEFAULT_SETTINGS, enabled: true }, recovery: {}, collect: { errors: [], total: 6, done: 6 },
    venues: VENUE_SPECS, lastRoundAt: at, nextRoundAt: null, checkedAt: at, legs: [], rounds: [], risk: null, book: null,
    round: { id: 1, at, accounts, bases: ['BTC', 'ETH', 'SOL'].map(base => ({
      base, notional: 1000, income: 0, cost: 1, marginal: 0, impacts: [],
    })), steps: [], capital: 10000, gross: 6000, expectedApr: 0, optimisticApr: 0, required: 1060, horizonDays: 7 },
  };
}

for (const size of [viewport, mobile]) {
  test(`资金费组合收付、风险来源缺失与日志筛选 ${size.width}`, async t => {
    const site = await loadingSite(t, 'nonempty');
    const page = await openPage(t, browser, site, size);
    const clean = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    const data = homeOverview('nonempty', at);
    data.overallLevel = data.risk.level = 'warn';
    data.risk.dataQuality = { partial: true, missingSources: ['资产非美元持仓折算价'], note: '缺少美元折算价' };
    data.risk.symbolExposures = [];
    data.risk.totalGrossNotionalUsd = 0;
    data.alerts.available = data.killSwitch.available = false;
    data.risk.venueMargins[0].stale = true;
    await page.route('**/api/risk/overview', r => json(r, data));
    await page.route('**/api/shell', r => json(r, { generation: 1, retired: false, transport: 'simulated', modules: { fundingbook: true }, monitor: {} }));
    await page.route('**/api/host', r => json(r, {
      generatedAt: at, cpu: { usagePercent: 13, cores: 8, loadAverage: [0.5, 1, 1] },
      memory: { totalBytes: 16e9, availableBytes: 10e9, usedBytes: 6e9, usedPercent: 37.5, swap: null },
      disks: [], uptimeSeconds: 5000, connections: [],
      process: { rssBytes: 5e8, heapUsedBytes: 1e8, uptimeSeconds: 5000, loopDelayMs: null },
    }));
    await page.route('**/api/fundingbook/state', r => json(r, fundingView()));
    await page.route('**/api/fundingbook/holdings', r => json(r, { schemaVersion: 1, checkedAt: at, real: { accounts: [], available: true, staleAfterMs: 30000 }, plan: {}, paper: {}, rows: [], unmatched: [] }));
    await page.goto(site.origin + '/#/fundingbook');
    const panel = page.getByRole('region', { name: '账户', exact: true });
    const positions = panel.locator('tbody .wrap');
    await positions.nth(1).waitFor();
    await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await clean();
    if (process.env.TP_QUALITY_SHOTS) await page.screenshot({ path: join(process.env.TP_QUALITY_SHOTS, size.width + '-funding.png') });
    assert.ok((await panel.locator('tbody td').first().boundingBox()).width >= 80);
    // -notional × annual rate. $1000 long receives $100/year at -10%, pays $20 at +2%. Shorts reverse both.
    assert.match(await positions.nth(0).innerText(), /多 BTC.*收 10\.00%.*多 ETH.*付 2\.00%.*多 SOL.*持平/s);
    assert.match(await positions.nth(1).innerText(), /空 BTC.*付 10\.00%.*空 ETH.*收 2\.00%.*空 SOL.*持平/s);
    const comparison = page.getByRole('region', { name: '真实持仓对照' });
    await comparison.getByText(/快照超过 30 秒均显示「未知」.*不能直接下单/).waitFor();
    const sources = comparison.getByText('账户配对与数据来源');
    await sources.click();
    await comparison.getByText(/各有一个真实账户和规划账户.*推定配对/).waitFor();
    await clean();
    await sources.click();
    await hash(page, '#/overview');
    const kpi = page.locator('[data-overview-kpis]');
    await kpi.getByText('待估价').waitFor();
    assert.match(await kpi.innerText(), /净 Delta 待核/);
    assert.match(await kpi.innerText(), /告警待核/);
    assert.doesNotMatch(await kpi.innerText(), /最高保证金|P0 0|未确认共 0/);
    assert.doesNotMatch(await page.locator('[data-overview-kill-history]').innerText(), /尚未触发/);
    await clean();

    const queries = [];
    await page.route('**/api/logs?*', r => {
      queries.push(new URL(r.request().url()).searchParams);
      return json(r, { items: [{ at, level: 'problem', id: '1', text: 'BTCUSDT 行情延迟', source: 'market' }], next: null, sources: [] });
    });
    await page.route('**/api/logs/control?*', r => json(r, { available: false }));
    await hash(page, '#/logs');
    const message = page.locator('td.log-text');
    await message.waitFor();
    if (size.width === mobile.width) assert.ok((await message.boundingBox()).width > 300);
    const search = page.locator('[data-log-search]');
    await search.fill('BTC');
    assert.ok(await page.locator('[data-log-export="csv"]').isDisabled());
    const filtered = page.waitForResponse(r => r.url().includes('/api/logs?') && r.url().includes('q=BTC'));
    await page.locator('[data-log-refresh]').click();
    await filtered;
    await message.waitFor();
    assert.equal(queries.at(-1).get('q'), 'BTC');
    assert.equal(queries.filter(q => !q.has('q')).length, 1);
    await page.getByRole('button', { name: '自定义', exact: true }).click();
    const bounded = page.waitForResponse(r => r.url().includes('/api/logs?') && r.url().includes('from='));
    await page.locator('[data-log-from]').fill('2026-12-26T12:00');
    await bounded;
    await message.waitFor();
    const count = queries.length;
    await page.locator('[data-log-to]').fill('2026-12-25T12:00');
    await page.getByText(/起始时间不能晚于/).waitFor();
    const refreshed = page.waitForResponse(r => r.url().includes('/api/logs?') && r.status() === 200);
    await page.locator('[data-log-refresh]').click();
    await refreshed;
    assert.ok(queries.length > count);
    assert.ok(queries.slice(count).every(q => q.has('from') && !q.has('to')));
    assert.ok(await page.locator('[data-log-export="json"]').isDisabled());
    await clean();
  });
}
