import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hash, mobile } from './fixture.mjs';
import { openRanking } from './monitor-loading-fixture.mjs';

test('合约排行从净价差切到标记价格时，排行、排序和预览使用同一口径', async t => {
  const { page, preview, table, row } = await openRanking(t);
  const price = page.getByLabel('排行报价口径'), spread = page.getByLabel('排行价差口径');
  await spread.selectOption('net');
  const heading = table.locator('thead [data-column="spread"]');
  assert.match(await heading.innerText(), /净价差/);
  await price.selectOption('mark');
  assert.match(await heading.innerText(), /标记价差/);
  assert.match(await row.locator('[data-column="spread"] strong').innerText(), /1\.000%/);
  assert.doesNotMatch(await row.locator('[data-column="spread"]').innerText(), /净/);
  assert.match(await preview.innerText(), /标记价差/);
  await price.selectOption('book');
  assert.equal(await spread.inputValue(), 'gross');
});

test('合约排行暂停查看时其他窗口更新滑点，恢复列表并重新计算净价差', async t => {
  const { page, preview, row } = await openRanking(t);
  await row.getByRole('button', { name: /暂停列表并查看/ }).click();
  await preview.getByText('列表已暂停').waitFor();
  const net = preview.locator('.scanner-preview-value strong');
  assert.equal(await net.innerText(), '+0.689%');
  await page.evaluate(() => {
    const key = 'market-monitor:perpetual-quality-budget:v1';
    const newValue = JSON.stringify({ version: 2, slippagePercent: 0.4, takerOverrides: {} });
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
  });
  await preview.getByText('0.400%', { exact: true }).waitFor();
  assert.equal(await net.innerText(), '+0.389%');
  assert.match(await preview.innerText(), /本页首行/);
});

test('合约价差独立启用 CrossEx，交易列与详情保留方向，失效目录不回落或发单', async t => {
  const { page, row, table } = await openRanking(t, { crossEx: true });
  const paths = [];
  page.on('request', request => {
    if (request.url().includes('/api/crossex/')) paths.push([request.method(), new URL(request.url()).pathname]);
  });
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: true, items: [] } }));
  const entry = row.getByRole('button', { name: /导入CrossEx/ });
  await entry.waitFor();
  assert.equal(await entry.isEnabled(), true, await row.locator('[data-column=tradeEntry]').innerText());
  assert.equal(await row.getByRole('button', { name: /导入原生套利/ }).isEnabled(), false);
  assert.equal(await page.getByRole('navigation', { name: '合约价差工作区' }).getByRole('link', { name: 'CrossEx' }).getAttribute('href'), '#/crossex');
  assert.deepEqual(paths, []);
  const target = '#/crossex/BINANCE_FUTURE_ETH_USDT/BYBIT_FUTURE_ETH_USDT';
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/entries-1280.png' });
  await entry.click();
  await page.getByText('无法带入 CrossEx 组合').waitFor();
  assert.equal(new URL(page.url()).hash, target);
  assert.equal(await page.locator('.cx-ticket').count(), 0);
  await page.goBack();
  await row.locator('.perp-expand-cell button').click();
  await page.setViewportSize(mobile);
  const detail = table.locator('.perp-detail-actions').getByRole('button', { name: /导入CrossEx/ });
  await detail.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/entries-390.png' });
  await detail.click();
  await page.getByText('无法带入 CrossEx 组合').waitFor();
  assert.equal(new URL(page.url()).hash, target);
  assert.deepEqual(paths, Array(2).fill(['GET', '/api/crossex/catalog']));
});

test('Hyperliquid 双向导入 CrossEx 行情，价格榜与资金费详情沿用各自方向', async t => {
  const { page, row, table } = await openRanking(t, { crossEx: true, hyperliquid: true });
  const requests = [];
  await page.route('**/api/crossex/**', route => {
    requests.push([route.request().method(), new URL(route.request().url()).pathname]);
    return route.fulfill({ json: { stale: false, items: [] } });
  });
  const hl = 'HYPERLIQUID_FUTURE_ETH_USDC', bn = 'BINANCE_FUTURE_ETH_USDT';
  for (const funding of [false, true]) {
    if (funding) {
      await page.getByRole('button', { name: '资金费套利', exact: true }).click();
      // The opposite leg has a negative entry spread. Select it by funding, as on the funding ranking.
      await page.locator('#perpetual-filter-toggle').click();
      await page.getByLabel('开仓价差最小值').fill('');
      await page.getByLabel('资金费差最小值').fill('0.1');
      await page.locator('.scanner-range-close').click();
      await row.getByRole('button', { name: /展开 ETH，做多 Hyperliquid .*做空 Binance/ }).click();
      await page.setViewportSize(mobile);
    }
    const container = funding ? table.locator('.perp-detail-actions') : row;
    const entry = container.getByRole('button', { name: /导入CrossEx 行情/ });
    await entry.scrollIntoViewIfNeeded();
    assert.ok(await entry.isEnabled());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/hl-entry-' + page.viewportSize().width + '.png' });
    await entry.click();
    await page.getByText('无法带入 CrossEx 组合').waitFor();
    assert.equal(new URL(page.url()).hash, '#/crossex/' + (funding ? [hl, bn] : [bn, hl]).join('/'));
    assert.equal(await page.locator('.cx-ticket').count(), 0);
    if (!funding) await page.goBack();
  }
  assert.deepEqual(requests, Array(2).fill(['GET', '/api/crossex/catalog']));
});

test('未启用 CrossEx 时合约价差保留原生入口', async t => {
  const { page, row } = await openRanking(t);
  await row.getByRole('button', { name: /导入原生套利/ }).waitFor();
  assert.equal(await page.locator('.perpetual-panel').getByText(/CrossEx/).count(), 0);
});

test('合约价差按全量费后结果选币，选择后暂停核对，恢复原排序与手机布局', async t => {
  const { page, table } = await openRanking(t, { shortlist: true });
  await page.getByRole('button', { name: '资金费套利', exact: true }).click();
  await table.locator('thead [data-column="fundingSpread"] button').click();
  const panel = page.getByRole('region', { name: '优先核对' });
  await panel.locator('.perp-pick').nth(2).waitFor();
  assert.equal(await panel.locator('.perp-pick').count(), 3);
  const lead = panel.locator('.perp-pick').first();
  await lead.getByText('已覆盖成本', { exact: true }).waitFor();
  assert.equal(await panel.getByText('未覆盖成本', { exact: true }).count(), 2);
  assert.match(await lead.innerText(), /BNB/);
  assert.match(await lead.innerText(), /0\.5600%/);
  assert.match(await table.locator('[data-preview="true"]').innerText(), /DOGE/);
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.locator('.perp-heading').evaluate(el => el.scrollIntoView({ block: 'start' }));
    const bounds = await lead.boundingBox();
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height < size.height);
  }
  await lead.focus(); await page.keyboard.press('Enter');
  await table.getByText('按金额校验盘口', { exact: true }).waitFor();
  assert.match(await table.locator('[data-preview="true"]').innerText(), /BNB/);
  assert.equal(await panel.count(), 0);
  await table.locator('.perp-inspection-bar button').click();
  await lead.waitFor();
  assert.match(await table.locator('[data-preview="true"]').innerText(), /DOGE/);
  await page.getByLabel('排行报价口径').selectOption('mark');
  assert.equal(await panel.count(), 0);
});

// Exercise the packaged app and the real HTTP body limit, including a 30-pair
// registration followed by a healthy tail. Only the public market data is synthetic.
