import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hidden, json, launchBrowser, mobile, nextRequest, openPage, viewport } from './fixture.mjs';
import { homeOverview, loadingSite } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

test('没有成功快照时保留错误和重试入口，自动复核成功后原地恢复', async t => {
  const site = await loadingSite(t, 'nonempty');
  const page = await openPage(t, browser, site);
  const path = '**/api/risk/overview';
  await page.route(path, route => json(route, { message: '临时不可用' }, 503), { times: 1 });
  await page.goto(site.origin + '/#/overview');
  const retry = await page.getByRole('button', { name: '重试读取' }).elementHandle();
  await hidden(page, true);
  const resume = await nextRequest(page, path);
  await hidden(page, false);
  const pending = await resume.taken;
  assert.ok(await retry.evaluate(node => node.isConnected));
  assert.equal(await page.locator('main .skeleton-stack').count(), 0);
  await pending.continue();
  await page.locator('[data-overview-cockpit]').waitFor();
});

for (const size of [viewport, mobile]) {
  test(`浏览器标签切回等待响应时保留总览内容、筛选和位置，${size.width}px`, async t => {
    const site = await loadingSite(t, 'nonempty');
    const page = await openPage(t, browser, site, size === viewport ? { width: viewport.width, height: 560 } : size);
    const at = homeOverview('nonempty').generatedAt;
    await page.clock.setFixedTime(new Date(at));
    await page.goto(site.origin + '/#/overview');
    const filter = page.locator('[data-overview-abnormal-filter]');
    await filter.click();
    const node = await filter.elementHandle();
    await page.locator('[data-overview-cockpit]').getByText('$250,000.00', { exact: true }).waitFor();
    const before = await page.evaluate(() => { window.scrollTo(0, 180); return scrollY; });
    assert.ok(before > 0);
    // Headless Chromium may keep both tabs visible. Use the fixture in that case.
    const other = await page.context().newPage();
    await other.bringToFront();
    const simulate = await page.evaluate(() => !document.hidden);
    if (simulate) await hidden(page, true);
    const nextDay = at + 86_400_000;
    await page.clock.setFixedTime(new Date(nextDay));
    const shell = await nextRequest(page, '**/api/shell');
    // Keep interception active when the single-use shell handler completes.
    const overview = Promise.withResolvers();
    await page.route('**/api/risk/overview', route => overview.resolve(route));
    await page.bringToFront();
    if (simulate) await hidden(page, false);
    const [shellRead, read] = await Promise.all([shell.taken, overview.promise]);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.ok(await node.evaluate(element => element.isConnected));
    assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => scrollY), before);
    assert.equal(await page.locator('.skeleton-stack').count(), 0);
    assert.doesNotMatch(await page.locator('main').innerText(), /正在刷新，下方仍是|正在同步最新快照/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const shellSuccess = page.waitForResponse(response => response.request() === shellRead.request());
    await shellRead.continue();
    await shellSuccess;
    const previousStamp = await page.evaluate(time => new Date(time).toLocaleString(), at);
    assert.equal(await page.locator('.ov-subtitle').textContent(), '上次快照 · ' + previousStamp);
    assert.match(await page.locator('main').innerText(), /上次水位/);
    assert.doesNotMatch(await page.locator('main').innerText(), /快照正常/);
    const fresh = homeOverview('nonempty', nextDay);
    fresh.asset.totalUsd = 271_234;
    await json(read, fresh);
    await page.getByText('$271,234.00', { exact: true }).waitFor();
    await page.getByText(/快照正常/).waitFor();
    assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    assert.ok(await node.evaluate(element => element.isConnected));
  });

  test(`持仓切回不显示加载条，保留筛选，拒权撤下数据，${size.width}px`, async t => {
    const site = await loadingSite(t, 'nonempty');
    const page = await openPage(t, browser, site, size);
    const snapshot = { schemaVersion: 1, generatedAt: new Date().toISOString(), exchanges: ['Binance', 'Gate'].map(name => ({
      id: name.toLowerCase(), name, accounts: [{ id: 'a', name: name + ' 测试账户', configured: true, scopes: [] }],
    })) };
    const path = '**/api/asset/positions';
    await page.route(path, route => json(route, snapshot));
    await page.goto(site.origin + '/#/positions');
    const filter = page.locator('.positions-filters select').first();
    await filter.selectOption('gate');
    const row = await page.locator('.positions-account').filter({ hasText: 'Gate 测试账户' }).elementHandle();
    await hidden(page, true);
    const resume = await nextRequest(page, path);
    await hidden(page, false);
    const pending = await resume.taken;
    assert.equal(await filter.inputValue(), 'gate');
    assert.ok(await row.evaluate(element => element.isConnected));
    assert.equal(await page.locator('.positions-page .spin, .skeleton-stack').count(), 0);
    assert.doesNotMatch(await page.locator('main').innerText(), /正在后台更新/);
    await json(pending, { message: '账户读取权限已撤销' }, 403);
    await page.getByText('读取持仓失败').waitFor();
    assert.equal(await page.getByText('Gate 测试账户').count(), 0);
  });
}
