import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoEntryTerms, buildSeedEvents } from '../../src/exdiv-arb/calendar.ts';
import { defaultExDivSettings } from '../../src/exdiv-arb/store.ts';
import { computeEventPricing } from '../../src/exdiv-arb/pricing.ts';
import { matchRoutes } from '../../src/exdiv-arb/cross-pricing.ts';
import { json, launchBrowser, openPage, serve, viewport, mobile } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

function state(now) {
  const settings = { ...defaultExDivSettings(now), mode: 'live' };
  const event = { ...buildSeedEvents(now).find(e => e.leg1.symbol === 'SQQQUSDT'), cutoffUtcMs: now + 3600000 };
  const leg = (spec, mid) => ({ venue: spec.venue, symbol: spec.symbol, mid, bid: mid - 0.01, ask: mid + 0.01,
    fundingRate: 0.0005, fundingIntervalHours: null, receivedAt: now });
  const quote = { leg1: leg(event.leg1, 40), leg2: leg(event.leg2, 54), stale: false, error: null };
  const rows = matchRoutes(event, ['BINANCE', 'OKX'].flatMap(venue => ['SQQQ', 'TQQQ'].map(base =>
    ({ venue, base, symbol: venue + '_FUTURE_' + base + '_USDT' })))).map((r, i) => ({
    ...r, reason: i > 1 ? '净收益未达标' : null,
    price: { a: { shares: '10', entry: 40, fundingBp: -0.5, count: 1, at: now, hours: 4, next: now + 60000 },
      b: { shares: '7.4', entry: 54, fundingBp: -0.3, count: 1, at: now, hours: 1, next: now + 60000 },
      target: 0.741, ratio: 0.74, grossUsd: 5.7, feeUsd: 1.2, frictionUsd: 0.5, reserveUsd: 0.2,
      fundingUsd: 0.1, netUsd: 3.7, netBp: 92.5, lossUsd: 3, rewardRisk: 1.23,
      expiresAt: now + 5000, lead: now - 60000, deadline: now + 120000, exitAt: now + 7200000 },
  }));
  return { settings, now, crossSession: 'a'.repeat(64), accounts: { dedicatedBinance: {}, hyperliquidXyz: {} }, positions: [], busySymbols: [], attentionCount: 0,
    recentJobs: [], events: [{ event, quote, entryTerms: autoEntryTerms(event), activeModes: [], autoRule: null,
      openPositionCount: 0, openNotionalLeg1Usd: 0, pricing: computeEventPricing(event, quote,
        { ...settings, notionalLeg1Usd: 500, nowMs: now, exitHoldMinutes: 15 }) }],
    cross: { rows, uid: '1001', binding: 'demo', liveBlock: null, nav: { day: '2026-12-22', SQQQ: 40, TQQQ: 54 } } };
}

test('除息 CrossEx 比价、确认与交易入口仅使用专户，桌面与手机无页面横溢', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ views: homeViews('nonempty', Date.now()) }));
  for (const size of [viewport, mobile]) {
    const page = await openPage(t, browser, site, size);
    await page.route('**/api/shell', route => json(route, { generation: 1, retired: false, transport: 'simulated',
      modules: { exdivArb: true, crossExKoru: true }, monitor: {} }));
    await page.route('**/api/exdiv-arb/state', route => json(route, state(Date.now())));
    const writes = [];
    await page.route('**/api/exdiv-arb/preview/cross', route => {
      const body = route.request().postDataJSON();
      writes.push(body);
      return json(route, { previewId: 'cx-preview', uid: '1001', pair: state(Date.now()).cross.rows[1].pair,
        a: '10', b: '7.4', limitA: '39.99', limitB: '53.99', balance: body.balance });
    });
    await page.route('**/api/**/crossex/start', route => {
      writes.push(route.request().postDataJSON());
      return json(route, { message: '测试专户任务已受理' });
    });
    await page.goto(site.origin + '/#/exdiv-arb');
    const panel = page.locator('.exdiv-cross');
    await panel.getByText('2 / 4 达标').waitFor();
    const row = page.locator('tr').filter({ hasText: '资金费周期未知' });
    await row.waitFor();
    assert.match(await row.innerText(), /40\.0000.*5\.0 bp\/期，周期未知/);
    assert.equal(await row.locator('td').nth(3).innerText(), '—');
    const net = await row.locator('td').nth(4).innerText();
    assert.match(net, /^—/);
    assert.match(net, /资金费周期缺失或过期/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    if (process.env.TP_EXDIV_SHOTS) await page.screenshot({ path: process.env.TP_EXDIV_SHOTS + '/' + size.width + '.png' });
    await panel.getByRole('radio').nth(1).check();
    await panel.getByRole('checkbox').check();
    await panel.getByText('预览 CrossEx 实盘').click();
    await page.getByRole('button', { name: '确认发送' }).click();
    await page.getByText('测试专户任务已受理').waitFor();
    assert.equal(writes[0].balance, true);
    assert.equal(writes[0].route, state(Date.now()).cross.rows[1].key);
    assert.equal(writes[1].previewId, 'cx-preview');
    assert(writes[1].requestId && writes[1].sessionScope === 'a'.repeat(64));
    await panel.getByText('配置自动规则').click();
    await page.getByText('模拟盘预览与提交').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.locator('.exdiv-tabs').getByText('账户与风控设置').click();
    await page.getByText('最低净盈亏比', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.goto(site.origin + '/#/exdiv-arb');
    const time = page.getByRole('button', { name: '按时间临近' });
    const path = page.getByRole('group', { name: '按路径筛选' }).getByRole('button').nth(2);
    await path.click();
    await time.click();
    await page.reload();
    assert.equal(await time.getAttribute('aria-pressed'), 'true');
    assert.match(await path.getAttribute('class'), /active/);
    assert.equal(writes.length, 2);
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: process.env.TP_FILTER_SHOTS + '/calendar-' + size.width + '.png' });
  }
});
