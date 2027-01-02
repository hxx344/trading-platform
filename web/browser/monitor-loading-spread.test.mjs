import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hash, lateReply, mobile, nextRequest } from './fixture.mjs';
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
  const entryFilter = page.getByRole('combobox', { name: '交易入口', exact: true });
  assert.equal(await entryFilter.inputValue(), 'all');
  await entryFilter.selectOption('native');
  await entry.waitFor({ state: 'detached' });
  await entryFilter.selectOption('either');
  await entry.waitFor();
  await entryFilter.selectOption('crossex');
  assert.equal(await entry.isEnabled(), true);
  await page.getByRole('button', { name: '全部报价', exact: true }).click();
  assert.equal(await entryFilter.count(), 0);
  await page.getByRole('button', { name: '价格套利', exact: true }).click();
  assert.equal(await entryFilter.inputValue(), 'crossex');
  await entry.waitFor();
  assert.equal(await page.getByRole('navigation', { name: '合约价差工作区' }).getByRole('link', { name: 'CrossEx' }).getAttribute('href'), '#/crossex');
  assert.deepEqual(paths, []);
  const source = page.url();
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/entries-1280.png' });
  await entry.click();
  await row.getByText('合约目录不可用或已过期').waitFor();
  assert.equal(page.url(), source);
  assert.equal(await page.locator('.cx-ticket').count(), 0);
  await row.locator('.perp-expand-cell button').click();
  await page.setViewportSize(mobile);
  const detail = table.locator('.perp-detail-actions').getByRole('button', { name: /重查CrossEx/ });
  await detail.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/entries-390.png' });
  const retry = page.waitForResponse('**/api/crossex/catalog?*&refresh=1');
  await detail.click();
  await retry;
  await table.locator('.perp-detail-actions').getByText('合约目录不可用或已过期').waitFor();
  assert.equal(page.url(), source);
  assert.deepEqual(paths, Array(2).fill(['GET', '/api/crossex/catalog']));
});

test('Lighter AVNT 缺腿在原列表说明，详情重查恢复后按原方向带入，1280 / 390', async t => {
  const { page, row, table } = await openRanking(t, { crossEx: true, lighterAvnt: true });
  const source = page.url();
  const queries = [], writes = [];
  const lighter = { venue: 'LIGHTER', base: 'AVNT', quote: 'USDC', symbol: 'LIGHTER_FUTURE_AVNT_USDC' };
  const bybit = { venue: 'BYBIT', base: 'AVNT', quote: 'USDC', symbol: 'BYBIT_FUTURE_AVNT_USDC' };
  const symbols = [lighter.symbol, bybit.symbol];
  page.on('request', request => {
    if (request.url().includes('/api/crossex/') && request.method() !== 'GET') writes.push(request.url());
  });
  await page.route('**/api/crossex/catalog?*', route => {
    const params = new URL(route.request().url()).searchParams;
    queries.push([params.get('symbols'), params.get('refresh')]);
    return route.fulfill({ json: { stale: false, items: queries.length === 1 ? [bybit] : [bybit, lighter] } });
  });
  const entry = row.getByRole('button', { name: /导入CrossEx：AVNT/ });
  await entry.click();
  const message = 'CrossEx 在售目录未收录 Lighter AVNT/USDC';
  await row.getByText(message).waitFor();
  assert.equal(page.url(), source);
  assert.equal(await page.locator('.cx-ticket').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/avnt-1280.png' });
  await row.locator('.perp-expand-cell button').click();
  await page.setViewportSize(mobile);
  const detail = table.locator('.perp-detail-actions');
  await detail.getByText(message).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/avnt-390.png' });
  assert.deepEqual(queries, [[symbols.join(','), '1']]);
  const read = page.waitForRequest('**/api/crossex/state?*');
  await detail.getByRole('button', { name: /重查CrossEx/ }).click();
  const pair = JSON.parse(new URL((await read).url()).searchParams.get('pair'));
  assert.equal(new URL(page.url()).hash, '#/crossex/' + symbols.join('/'));
  assert.deepEqual([pair.legA.symbol, pair.legB.symbol, pair.legA.side, pair.legB.side], [...symbols, 'LONG', 'SHORT']);
  assert.deepEqual(queries, ['1', '1', null].map(force => [symbols.join(','), force]));
  assert.deepEqual(writes, []);
});

const ethCatalog = { stale: false, items: ['BINANCE', 'BYBIT'].map(venue =>
  ({ venue, symbol: venue + '_FUTURE_ETH_USDT', base: 'ETH', quote: 'USDT' })) };

test('合约核验中取消、切换报价口径或改选组合，迟到的成功目录不再跳转', async t => {
  const { page, table } = await openRanking(t, { crossEx: true, shortlist: true });
  const row = table.locator('tbody tr').filter({ hasText: 'ETH' }).first();
  const source = page.url();
  const entry = row.getByRole('button', { name: /导入CrossEx/ });
  for (const action of ['cancel', 'changeMode', 'switchPair']) {
    const pending = await nextRequest(page, '**/api/crossex/catalog?*');
    await entry.click();
    const route = await pending.taken;
    const aborted = page.waitForEvent('requestfailed', request => request === route.request());
    if (action === 'changeMode') await page.getByLabel('排行报价口径').selectOption('mark');
    else if (action === 'switchPair') {
      await page.route('**/api/crossex/catalog?*', next => next.fulfill({ json: { stale: false, items: [] } }));
      await table.getByRole('button', { name: /导入CrossEx：BNB/ }).click();
      await table.getByText(/在售目录未收录 Binance BNB/).waitFor();
    } else await row.getByRole('button', { name: /取消核对CrossEx/ }).click();
    await entry.waitFor();
    await lateReply(route, ethCatalog);
    await aborted;
    assert.equal(page.url(), source);
  }
});

test('改看另一组合详情撤销旧核验，已展开详情不阻止主动导入其他行', async t => {
  const { page, table } = await openRanking(t, { crossEx: true, shortlist: true });
  const source = page.url();
  const detail = table.locator('.perp-detail-actions');
  const eth = table.getByRole('button', { name: /导入CrossEx：ETH/ });
  const states = [];
  page.on('request', req => { if (req.url().includes('/api/crossex/state')) states.push(req.url()); });
  await table.getByRole('button', { name: /展开 ETH，做多/ }).click();
  const pending = await nextRequest(page, '**/api/crossex/catalog?*');
  await detail.getByRole('button', { name: /导入CrossEx：ETH/ }).click();
  const route = await pending.taken;
  await table.getByRole('button', { name: /展开 BNB，做多/ }).click();
  await detail.getByRole('button', { name: /导入CrossEx：BNB/ }).waitFor();
  await lateReply(route, ethCatalog);
  await eth.waitFor();
  assert.equal(page.url(), source);
  await page.route('**/api/crossex/catalog?*', next => next.fulfill({ json: { stale: false, items: [] } }));
  await eth.click();
  await table.getByText(/在售目录未收录 Binance ETH/).waitFor();
  assert.equal(page.url(), source);
  assert.deepEqual(states, []);
});

test('等待目录时离开价差列表或冻结报价过期，成功回复也不打开工作台', async t => {
  const { page, row, table } = await openRanking(t, { crossEx: true });
  const source = page.url(), states = [];
  page.on('request', req => { if (req.url().includes('/api/crossex/state')) states.push(req.url()); });
  const leaving = await nextRequest(page, '**/api/crossex/catalog?*');
  await row.getByRole('button', { name: /导入CrossEx/ }).click();
  const old = await leaving.taken;
  const aborted = page.waitForEvent('requestfailed', request => request === old.request());
  await page.getByRole('navigation', { name: '合约价差工作区' }).getByRole('button', { name: '资金费率排行' }).click();
  await lateReply(old, ethCatalog);
  await aborted;
  assert.equal(new URL(page.url()).searchParams.get('perpView'), 'funding-ranking');
  await page.goBack();
  await row.locator('.perp-expand-cell button').click();
  const paused = await nextRequest(page, '**/api/crossex/catalog?*');
  const detail = table.locator('.perp-detail-actions .scanner-crossex');
  await detail.getByRole('button', { name: /导入CrossEx/ }).click();
  const stale = await paused.taken;
  // 只推进报价源时钟，保留真实请求超时。
  await page.evaluate(() => {
    const clock = performance.now.bind(performance);
    performance.now = () => clock() + 120_000;
  });
  await lateReply(stale, ethCatalog);
  await detail.getByText(/报价无效或已过期/).waitFor();
  assert.equal(page.url(), source);
  assert.deepEqual(states, []);
});

test('Hyperliquid 双向导入 CrossEx 交易，价格榜与资金费详情沿用各自方向', async t => {
  const { page, row, table } = await openRanking(t, { crossEx: true, hyperliquid: true });
  const requests = [];
  await page.route('**/api/crossex/**', route => {
    const url = new URL(route.request().url());
    requests.push([route.request().method(), url.pathname, url.searchParams.get('symbols')]);
    // 点击时目录可用，落地时已缺腿，仍须独立拒绝。
    return route.fulfill({ json: { stale: false, items: requests.length % 2 ? [
      { venue: 'HYPERLIQUID', symbol: hl, base: 'ETH', quote: 'USDC', tag: '' },
      { venue: 'BINANCE', symbol: bn, base: 'ETH', quote: 'USDT' },
    ] : [] } });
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
    const entry = container.getByRole('button', { name: /^导入CrossEx：/ });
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
  assert.deepEqual(requests, [bn + ',' + hl, hl + ',' + bn].flatMap(symbols =>
    Array(2).fill(['GET', '/api/crossex/catalog', symbols])));
});

test('CrossEx 五所预设保留主盘，手动全选后开关和旧筛选不覆盖手选', async t => {
  const { page, row } = await openRanking(t, { crossEx: true, hyperliquid: true });
  await page.evaluate(() => {
    localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2, sortBy: 'gross',
      exchanges: ['binance', 'bybit', 'okx', 'gate', 'hyperliquid'], crossCurrency: true, search: 'ETH' }));
    localStorage.setItem('market-monitor:perpetual-truth:v1', JSON.stringify({ version: 3,
      activePreset: 'crossex-spread-20k', includeHyperliquidInCrossEx: true }));
  });
  await page.reload();
  const summary = page.locator('.scanner-preset-menu summary');
  await summary.filter({ hasText: /CrossEx 2万U 价差/ }).waitFor();
  const menu = page.locator('.scanner-exchange-menu');
  await menu.locator('summary').click();
  const hl = menu.getByRole('checkbox', { name: /Hyperliquid/ });
  assert.equal(await hl.isChecked(), true);
  assert.equal(await page.getByLabel('搜索币种', { exact: true }).inputValue(), 'ETH');
  const filters = await page.evaluate(() => JSON.parse(localStorage.getItem('market-monitor:perpetual:v1')));
  assert.deepEqual(filters.exchanges, ['binance', 'bybit', 'okx', 'gate', 'hyperliquid']);
  assert.equal(filters.crossCurrency, true);
  await menu.getByRole('button', { name: '全选', exact: true }).click();
  await row.getByRole('button', { name: /展开 ETH，做多 Binance .*做空 Hyperliquid/ }).waitFor();
  assert.doesNotMatch(await summary.innerText(), /CrossEx/);
  await page.reload();
  await row.getByRole('button', { name: /展开 ETH，做多 Binance .*做空 Hyperliquid/ }).waitFor();
  assert.doesNotMatch(await summary.innerText(), /CrossEx/);
  await summary.click();
  await page.locator('.scanner-preset-toggle input[type="checkbox"]').uncheck();
  await summary.click();
  await row.getByRole('button', { name: /展开 ETH，做多 Binance .*做空 Hyperliquid/ }).waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('market-monitor:perpetual:v1')).exchanges), null);
  // 旧版手动更改场所后仍可能带着预设名，刷新时保留手选范围并撤下错误标签。
  await page.evaluate(() => {
    localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2,
      exchanges: ['binance', 'bybit', 'okx', 'gate', 'hyperliquid'], crossCurrency: true }));
    localStorage.setItem('market-monitor:perpetual-truth:v1', JSON.stringify({ version: 3,
      activePreset: 'crossex-funding-20k', includeHyperliquidInCrossEx: false }));
  });
  await page.reload();
  await summary.waitFor();
  const manual = await page.evaluate(() => JSON.parse(localStorage.getItem('market-monitor:perpetual:v1')));
  assert.deepEqual(manual.exchanges, ['binance', 'bybit', 'okx', 'gate', 'hyperliquid']);
  assert.equal(manual.crossCurrency, true);
  await row.getByRole('button', { name: /展开 ETH，做多 Binance .*做空 Hyperliquid/ }).waitFor();
  assert.doesNotMatch(await summary.innerText(), /CrossEx/);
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

test('资金费分批回本独立于单笔金额，挂吃方案、排序和费率覆盖同步，1280 / 390', async t => {
  const { page, table } = await openRanking(t, { shortlist: true });
  await page.getByRole('button', { name: '资金费套利', exact: true }).click();
  const heading = table.locator('thead [data-column="depth"]');
  assert.match(await heading.innerText(), /分批一挂一吃/);
  assert.doesNotMatch(await heading.innerText(), /2万U 往返/);
  await heading.locator('button').click();
  const first = table.locator('tbody tr.scanner-chart-row').first();
  await first.getByText('BNB', { exact: true }).first().waitFor();
  const cell = first.locator('[data-column="depth"] button');
  const label = cell.locator('strong');
  assert.equal(await label.innerText(), '回本 3.9h');
  assert.match(await cell.innerText(), /24h净 \+0\.73%/);
  assert.match(await cell.getAttribute('title'), /空挂多吃/);
  await page.locator('.scanner-tools > summary').click();
  await page.locator('.perp-quality-budget > summary').click();
  await page.getByLabel('Binance 账户单次 Maker 费率 / %').fill('0');
  await cell.getByText('回本 3.1h', { exact: true }).waitFor();
  assert.match(await cell.getAttribute('title'), /多挂空吃/);
  await page.locator('.scanner-tools > summary').click();
  await cell.click();
  const detail = table.locator('.perp-execution-payback');
  await detail.getByText('多挂空吃 · 回本 3.1h（列表）', { exact: true }).waitFor();
  assert.match(await detail.innerText(), /空挂多吃 · 回本 3\.9h/);
  const amount = table.getByLabel('做多腿目标金额');
  assert.equal(await amount.inputValue(), '20000');
  await amount.fill('500');
  await table.locator('.perp-execution-form button[type="submit"]').click();
  await table.getByText('立即平仓价差', { exact: true }).waitFor();
  assert.equal(await table.getByText('资金费回本 / 24h 净估算').count(), 0);
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    await detail.scrollIntoViewIfNeeded();
    assert.equal(await label.innerText(), '回本 3.1h');
    assert.match(await detail.innerText(), /多挂空吃 · 回本 3\.1h/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.TP_PAYBACK_SCREENSHOTS) {
      await detail.screenshot({ path: `output/playwright/payback-${size.width}.png` });
      await cell.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `output/playwright/payback-table-${size.width}.png` });
    }
  }
});

// Exercise the packaged app and the real HTTP body limit, including a 30-pair
// registration followed by a healthy tail. Only the public market data is synthetic.

test('合约价差 2 万 U 往返深度核验、CrossEx 4/5 所预设与真实性防线（含桌面与手机无溢出）', async t => {
  const { page, table, row } = await openRanking(t, { crossEx: true });

  // 1. 点击深度列进入按金额校验盘口，默认 20000 USDT，校验后展示往返摩擦成本与回本信息
  await row.locator('[data-column="depth"] button').click();
  await table.getByText('按金额校验盘口', { exact: true }).waitFor();
  assert.equal(await table.locator('.perp-execution-form input[type="number"]').inputValue(), '20000');
  await table.locator('.perp-execution-form button[type="submit"]').click();
  await table.getByText('两腿公开盘口可覆盖目标开平数量').waitFor();
  await table.getByText('立即平仓价差', { exact: true }).waitFor();
  await table.getByText('往返总摩擦成本', { exact: true }).waitFor();
  await table.getByText('资金费回本 / 24h 净估算', { exact: true }).waitFor();
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await table.locator('.perp-inspection-bar button').click();

  // 2. 预设菜单应用 CrossEx · 2万U 稳定资金费，并切换含 Hyperliquid，确认筛选器真实性防线与 30 天稳健门槛同时生效
  const presetSummary = page.locator('.scanner-preset-menu summary');
  await presetSummary.click();
  await page.locator('.scanner-preset-list').getByRole('button', { name: /CrossEx · 2万U 稳定资金费/ }).click();
  assert.match(await presetSummary.innerText(), /CrossEx 2万U 稳健/);
  await page.locator('.scanner-preset-toggle input[type="checkbox"]').check();
  await presetSummary.click();

  await page.locator('#perpetual-filter-toggle').click();
  const filtersPanel = page.locator('#perpetual-filters');
  await filtersPanel.getByText('30天资金费稳健门槛', { exact: true }).waitFor();
  assert.equal(await filtersPanel.locator('input[name="stability-enabled"]').isChecked(), true);
  assert.equal(await filtersPanel.locator('input[name="stability-min-pos-30d"]').inputValue(), '80');
  assert.equal(await filtersPanel.locator('input[name="stability-min-pos-7d"]').inputValue(), '70');
  assert.equal(await filtersPanel.locator('input[name="stability-max-neg-30d"]').inputValue(), '2');
  assert.equal(await filtersPanel.locator('input[name="stability-max-dd-30d"]').inputValue(), '0.15');
  await filtersPanel.getByText('真实性与流动性防线', { exact: true }).waitFor();
  assert.equal(await filtersPanel.locator('input[name="truth-target-notional"]').inputValue(), '20000');
  assert.equal(await filtersPanel.locator('input[name="truth-max-leg-spread"]').inputValue(), '0.25');
  assert.equal(await filtersPanel.locator('input[name="truth-max-mark-dev"]').inputValue(), '0.6');
  assert.equal(await filtersPanel.locator('input[name="truth-min-top-book"]').inputValue(), '3000');
  assert.equal(await filtersPanel.locator('input[name="truth-min-persistence"]').inputValue(), '30');
  assert.equal(await filtersPanel.getByLabel('排除下架 / 只减仓').isChecked(), true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize(mobile);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1280, height: 800 });
  await filtersPanel.locator('.scanner-range-close').click();

  // 清除真实性过滤后恢复
  await presetSummary.click();
  await page.locator('.scanner-preset-menu').getByRole('button', { name: '清除真实性过滤' }).click();
  assert.match(await presetSummary.innerText(), /预设 · 2万U/);
});

test('未启用 CrossEx 时预设菜单不暴露 CrossEx 文案但保留全所 2 万 U 稳定资金费预设', async t => {
  const { page } = await openRanking(t, { crossEx: false });
  await page.locator('.scanner-preset-menu summary').click();
  await page.locator('.scanner-preset-list').getByRole('button', { name: /全所 · 2万U 稳定资金费/ }).waitFor();
  assert.equal(await page.locator('.perpetual-panel').getByText(/CrossEx/).count(), 0);
});
