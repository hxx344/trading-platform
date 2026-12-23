import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { monitorScopes } from '../../src/shell-view.ts';
import { parseMonitorConfig } from '../../src/service/monitor-config.ts';
import { closeMonitor, monitorViews, openMonitor, settleMonitor, stopMonitor } from '../../src/service/monitor.ts';
import { createNewsFeed } from '../../src/news/feed.ts';
import { newsHttp } from '../../src/service/news.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { fakeAnthropicVenues } from '../../test/monitor-fake.ts';
import { fakePerpetualVenues } from '../../test/perpetual-fake.ts';
import { withMarketMetadata } from '../../src/vendor/perpetual-stream.mjs';
import { createPerpetualScannerDataService } from '../../src/vendor/perpetual-scanner-data-service.mjs';
import { chainArbFixture, testGateLedger } from '../../test/chain-arb-fake.ts';
import { fakeNews } from '../../test/news-fake.ts';
import { hash, launchBrowser, mobile, openPage, serve } from './fixture.mjs';
import { buildInfo, homeCockpitHttp, homeViews, instrument, network } from './loading-fixture.mjs';

const labels = { anthropic: 'Anthropic', oil: '原油', goldoil: '金油比', hynix: '海力士', perpetual: '合约价差', moves: '异动行情' };
let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

function perpetualVenues(listedAt, shortlist = false, hyperliquid = false) {
  const funding = { ETH: 0.0025, BNB: 0.003, XRP: 0.0018, DOGE: 0.0001 };
  const selected = row => shortlist ? Object.hasOwn(funding, row.base) : row.base === 'ETH';
  const fake = fakePerpetualVenues();
  return { ...fake,
    exchanges: fake.exchanges.filter(venue => ['binance', hyperliquid ? 'hyperliquid' : 'bybit'].includes(venue.id)),
    discover: async (...args) => (await fake.discover(...args)).filter(selected)
      .map(market => market.exchange === 'hyperliquid' ? { ...market, quoteCurrency: 'USDT', settlementCurrency: 'USDC' }
        : listedAt ? { ...market, listedAt } : market),
    parse(exchange, ...args) {
      const mid = exchange === 'binance' ? 3400 : 3434;
      return fake.parse(exchange, ...args).filter(selected).map(quote => ({
        ...quote, bid: mid - 0.01, ask: mid + 0.01, mark: mid, last: mid, fundingRate: shortlist && exchange === 'bybit' ? funding[quote.base] : 0.0001,
        ...(exchange === 'hyperliquid' ? { quoteCurrency: 'USDT', fundingRate: -0.001 } : {}),
        ...(shortlist ? { nextFundingAt: Date.now() + 3_600_000 } : {}),
      }));
    },
  };
}

async function waitForMarketContent(page, market, dataset) {
  const panel = page.locator('[data-monitor="' + market + '"]');
  const empty = dataset === 'empty';
  if (market === 'moves') {
    const result = empty ? panel.getByText('暂无异动', { exact: true }) : panel.locator('[data-news-item="15989"]');
    await result.waitFor({ timeout: 12_000 });
  } else if (market === 'perpetual') {
    const result = empty ? panel.getByText('采集服务启动后，这里会显示实时合约价差。', { exact: true })
      : panel.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'ETH' }).first();
    await result.waitFor();
  } else if (empty) {
    // The server's not_ready reply is distinct from the initial loading placeholder.
    await panel.locator('.data-status .status-left').filter({ hasText: '等待后台首次报价' }).waitFor();
  } else {
    await panel.locator('.data-status .status-left').filter({ hasText: /\d\d:\d\d:\d\d UTC/ }).waitFor();
    await panel.locator('.metrics .metric-value').filter({ hasText: /\d/ }).first().waitFor();
  }
}

test('#68 六个行情页签分别测首次和再次进入；异动 200/204 都续期', async t => {
  const info = buildInfo(browser);
  const results = await Promise.all(['empty', 'nonempty'].map(async dataset => {
    const views = [], switches = [];
    const site = await serve(t, async h => {
      const venues = fakeAnthropicVenues();
      const mon = openMonitor(parseMonitorConfig({ anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} }), h.dir,
        { env: {}, fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket, variationalFetch: venues.variationalFetch,
          perpetualOptions: perpetualVenues(), chainArbFetch: chainArbFixture(), gateLedger: testGateLedger(), log() {} });
      t.after(async () => { stopMonitor(mon); await settleMonitor(mon); closeMonitor(mon); });
      const fake = fakeNews();
      const news = createNewsFeed({ ...fake, fetchImpl: dataset === 'empty' ? async () => Response.json({ items: [] }) : fake.fetchImpl, log() {} });
      t.after(() => news.close());
      if (dataset === 'nonempty') {
        mon.perpetual.start();
        await Promise.all(['anthropic', 'oil', 'goldoil', 'hynix'].map(market => mon[market].refreshQuote()));
      }
      const read = monitorViews(mon);
      const timed = (name, fn) => (...args) => {
        const start = performance.now(), view = fn(...args);
        views.push({ name, at: Date.now(), ms: performance.now() - start });
        return view;
      };
      return { views: { ...homeViews(dataset), monitor: { ...read, state: timed('state', read.state), quote: timed('quote', read.quote), candles: timed('candles', read.candles) } },
        moduleHttp: registerModuleHttp([homeCockpitHttp(dataset), newsHttp(() => ({ flash: news.flash, moves: timed('moves', news.moves) }))]) };
    });
    const page = await openPage(t, browser, site);
    await instrument(page);
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable'); await session.send('Network.emulateNetworkConditions', network);
    const requests = [];
    page.on('request', req => requests.push(new URL(req.url()).pathname));
    await page.goto(site.origin);
    await page.waitForFunction(() => performance.getEntriesByName('home-content').length);
    const monitorStart = requests.length;
    for (const pass of ['first', 'again']) {
      for (const [key, name] of Object.entries(labels)) {
        const before = await page.evaluate(() => ({ at: performance.now(), commits: window.reactCommits }));
        const from = requests.length;
        if (pass === 'first' && key === 'anthropic') await hash(page, '/monitor');
        else await page.getByRole('tab', { name, exact: true }).click();
        await waitForMarketContent(page, key, dataset);
        const metrics = await page.evaluate(before => ({ ms: performance.now() - before.at, commits: window.reactCommits - before.commits }), before);
        switches.push({ pass, key, ...metrics, requests: requests.slice(from) });
        if (pass === 'first' && key === 'anthropic') assert.ok(requests.slice(from).includes('/api/monitor/anthropic/quote'), '首次默认页签计入其报价请求');
        if (pass === 'again') assert.ok(!requests.slice(from).some(path => path.startsWith('/assets/')), key + ' repeated asset load');
      }
    }
    // Repeated viewers call the real feed even if the public-view response is unchanged.
    const from = views.filter(x => x.name === 'moves').length;
    const unchanged = await page.waitForResponse(res => new URL(res.url()).pathname === '/api/news/moves' && res.status() === 204, { timeout: 16_000 });
    await unchanged.finished();
    assert.ok(views.filter(x => x.name === 'moves').length > from);
    assert.ok(!requests.slice(monitorStart).some(path => path.startsWith('/api/state')));
    await page.close();
    return { ...info, dataset, switches, views };
  }));
  for (const row of results) t.diagnostic(JSON.stringify(row));
});

async function openRanking(t, { settlementGap = false, listedAt, crossEx = false, shortlist = false, hyperliquid = false } = {}) {
  const site = await serve(t, async h => {
    const mon = openMonitor(parseMonitorConfig({ perpetual: {} }), h.dir,
      { env: {}, perpetualOptions: perpetualVenues(listedAt, shortlist, hyperliquid), log() {} });
    t.after(async () => { stopMonitor(mon); await settleMonitor(mon); closeMonitor(mon); });
    mon.perpetual.start();
    // The first snapshot can precede both simulated WebSocket ticks. Wait for actual quotes.
    const deadline = Date.now() + 4_000;
    const target = shortlist ? 8 : 2;
    while (mon.perpetual.status().quotes < target && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(mon.perpetual.status().quotes, target);
    const monitor = monitorViews(mon);
    return {
      views: { ...homeViews('nonempty'), monitor },
      ...(crossEx && { shell: () => ({ modules: { crossExKoru: true }, monitor: monitorScopes(monitor.state()) }) }),
    };
  });
  const page = await openPage(t, browser, site);
  if (shortlist) await page.route('**/api/monitor/perpetual/funding-history', async route => {
    const report = await (await route.fetch()).json();
    const hour = 3_600_000, to = report.generatedAt;
    for (const leg of Object.values(report.legs)) {
      const rate = leg.exchange === 'binance' ? 0.0001 : leg.symbol.startsWith('BNB') ? 0.002 : 0.0005;
      const records = Array.from({ length: 5 }, (_, i) => ({ time: to - (4 - i) * 8 * hour, rate }));
      Object.assign(leg, { status: 'ready', fetchedAt: to, coverage: { from: to - 32 * hour, to }, records,
        backfillComplete: true, freshUntil: to + hour, error: '' });
    }
    await route.fulfill({ json: report });
  });
  if (settlementGap) await page.route('**/api/monitor/perpetual/funding-history', async route => {
    const report = await (await route.fetch()).json();
    const hour = 3_600_000, to = report.generatedAt;
    for (const leg of Object.values(report.legs)) {
      // Full query coverage and plenty of records on every day, except one hourly settlement.
      const records = Array.from({ length: 769 }, (_, i) => ({ time: to - (768 - i) * hour, rate: 0.0001 }))
        .filter(row => leg.exchange !== 'binance' || row.time !== to - 5 * hour);
      Object.assign(leg, { status: 'ready', fetchedAt: to, coverage: { from: to - 768 * hour, to }, records,
        backfillComplete: true, freshUntil: to + hour, error: '' });
    }
    await route.fulfill({ json: report });
  });
  let seriesReads = 0;
  await page.route('**/api/monitor/perpetual/quality', async route => {
    const selected = route.request().postDataJSON().pairs.filter(pair => pair.includeSeries);
    if (!selected.length) return route.continue();
    seriesReads++;
    const response = await route.fetch();
    const report = await response.json();
    const at = Math.floor(report.generatedAt / 60_000) * 60_000;
    const { base, longKey, shortKey } = selected[0];
    const pair = report.pairs[JSON.stringify([base, longKey, shortKey])];
    pair.priceSeries = [[at - 240_000, 0.21], [at - 180_000, 0.22], [at - 60_000, 0.25]];
    pair.spread.lastAt = at - 60_000;
    await route.fulfill({ json: report });
  });
  await page.goto(site.origin + '/#/monitor');
  await waitForMarketContent(page, 'perpetual', 'nonempty');
  const preview = page.getByRole('complementary', { name: '组合快速查看' });
  const table = page.locator('.scanner-table-wrap');
  const row = table.locator('tr[data-preview="true"]');
  return { page, preview, table, row, seriesReads: () => seriesReads };
}

test('合约排行和稳定度图共同排除缺一笔结算的窗口，完整日仍可核对', async t => {
  const { page, row } = await openRanking(t, { settlementGap: true });
  const cell = row.locator('[data-history-hours="24"]');
  await cell.getByText('历史不足', { exact: true }).waitFor();
  assert.equal(await cell.locator('strong').innerText(), '—');
  assert.match(await cell.getAttribute('title'), /结算缺口/);
  await row.getByRole('button', { name: /创建价差图表/ }).click();
  const window = page.getByRole('button', { name: '查看 3 天资金费稳定度' });
  await window.getByText('有效 2 / 3 天', { exact: true }).waitFor();
  assert.match(await window.innerText(), /历史不足/);
  assert.match(await window.locator('.perp-chart-window-total').innerText(), /累计\s*—/);
  await page.locator('.perp-chart-data-status').filter({ hasText: /结算缺口/ }).waitFor();
});

test('合约同名重上时隐藏旧结算累计和 K 线，只复用未换代腿的 IndexedDB 日块', async t => {
  const day = 86_400_000, first = Date.now() - 90 * day, second = first + 45 * day;
  const { page, row } = await openRanking(t, { listedAt: first });
  await row.getByRole('button', { name: /创建价差图表/ }).click();
  const threeDays = page.getByRole('button', { name: '查看 3 天资金费稳定度' });
  await threeDays.click();
  const total = threeDays.locator('.perp-chart-window-total b');
  const prices = page.getByRole('img', { name: '双腿小时成交价格图' }).locator('path');
  const carry = page.getByRole('img', { name: '累计净资金费阶梯图' }).locator('path');
  await Promise.all([prices.first(), prices.last(), total.filter({ hasText: /%/ })].map(item => item.waitFor({ timeout: 10_000 })));

  // Reload clears React and memory. Hold the price read so both visible lines must come from IndexedDB.
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor(url) { if (url.endsWith('/perpetual/stream')) window.quoteStream = this; }
      close() {}
    };
  });
  const pricePath = '**/api/monitor/perpetual/price-history';
  await page.route(pricePath, () => {});
  const [quote, restored] = await Promise.all([
    page.waitForResponse('**/api/monitor/perpetual/quote'), page.waitForRequest(pricePath), page.reload(),
  ]);
  const { quotes, ...snapshot } = await quote.json();
  const { pair, knownBlocks } = restored.postDataJSON();
  const identity = key => quotes.find(q => q.exchange + ':' + q.symbol === key).historyIdentity;
  const longId = identity(pair.longKey), shortId = identity(pair.shortKey);
  assert.equal(pair.longListedAt, first);
  assert.ok(knownBlocks[longId] && knownBlocks[shortId]);
  await total.filter({ hasText: /%/ }).waitFor();
  assert.match(await carry.getAttribute('d'), /H/);
  for (const line of [prices.first(), prices.last()]) assert.match(await line.getAttribute('d'), /L/);

  // Both listing dates predate all displayed rows. Only the catalog generation changes.
  const fundingPath = '**/api/monitor/perpetual/funding-history';
  await page.route(fundingPath, () => {});
  const [price, funding] = await Promise.all([
    page.waitForRequest(pricePath), page.waitForRequest(fundingPath),
    page.evaluate(frame => {
      window.quoteStream.onmessage({ data: JSON.stringify(frame) });
      window.dispatchEvent(new Event('focus'));
    }, { ...snapshot, type: 'patch', generatedAt: Date.now(), baseSequence: snapshot.sequence, sequence: snapshot.sequence + 1,
      patches: [[pair.longKey, { listedAt: second }]], removed: [] }),
  ]);
  const next = { ...pair, longListedAt: second };
  assert.deepEqual(price.postDataJSON().pair, next);
  assert.deepEqual(funding.postDataJSON().pairs, [next]);
  assert.deepEqual(price.postDataJSON().knownBlocks, { [shortId]: knownBlocks[shortId] });
  await total.filter({ hasText: /^—$/ }).waitFor();
  assert.equal(await carry.getAttribute('d'), '');
  assert.equal((await prices.first().getAttribute('d')).trim(), '');
  assert.match(await prices.last().getAttribute('d'), /L/);
});

test('合约排行首行预览不暂停，选中组合才读取分钟走势，收起后仍可点行查看 K 线', async t => {
  const { page, preview, table, row, seriesReads } = await openRanking(t);
  assert.match(await preview.innerText(), /本页首行/);
  assert.match(await preview.innerText(), /双腿往返手续费/);
  assert.equal(seriesReads(), 0);
  const bounds = await table.boundingBox();
  assert.ok((await preview.boundingBox()).x >= bounds.x + bounds.width);
  await row.getByRole('button', { name: /暂停列表并查看/ }).click();
  await preview.getByText('列表已暂停').waitFor();
  const trend = preview.getByRole('img', { name: /分钟采样毛价差/ });
  await trend.waitFor();
  assert.ok(seriesReads() > 0);
  assert.equal(await table.locator('.perp-detail-row').count(), 0, '快速查看不挤走后续排行');
  assert.equal((await trend.locator('path').getAttribute('d')).match(/M/g).length, 2, '缺失分钟断线');
  await page.setViewportSize(mobile);
  assert.ok((await preview.boundingBox()).y < (await table.boundingBox()).y);
  assert.ok((await trend.boundingBox()).y < (await page.locator('.scanner-toolbar').boundingBox()).y);
  assert.ok(await preview.locator('.scanner-preview-legs > div').evaluateAll(legs => legs.length === 2 && legs.every(leg => {
    const [venue, label, price] = [...leg.children].map(child => child.getBoundingClientRect());
    return venue.right <= label.left && label.right <= price.left;
  })), '手机端多空腿的场所、买卖方向和报价对齐');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await preview.getByRole('button', { name: '恢复列表' }).click();
  await preview.getByText('本页首行').waitFor();
  await row.locator('[data-column="spread"] strong').click();
  await page.waitForURL(url => url.searchParams.get('perpView') === 'chart' && url.searchParams.get('chartBase') === 'ETH');
});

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
async function scannerPage(t, count, size, invalid, venues = ['binance', 'bybit']) {
  const exchanges = venues.map(id => ({ id, name: id, kind: 'cex', status: 'live',
    marketCount: count, quoteCount: count, lastMessageAt: Date.now(), error: null }));
  const catalog = new Map(), listedAt = Date.now() - 100 * 86_400_000;
  let sequence = 0, amount = 100;
  for (let i = 0; i < count; i++) for (const { id: exchange } of exchanges) {
    const base = 'T' + String(i).padStart(3, '0'), symbol = base + 'USDT';
    catalog.set(exchange + ':' + symbol, { exchange, base, symbol, quoteCurrency: 'USDT', listedAt,
      assetClass: 'crypto', identityVerified: true, identitySource: 'fixture', contractSize: 1 });
  }
  const snapshot = () => {
    const now = Date.now();
    const quotes = [...catalog.values()].map(market => {
      const bybit = market.exchange === 'bybit', mid = bybit ? 101 : 100;
      return withMarketMetadata({ ...market, bid: mid - .01, ask: mid + .01, mark: mid, last: mid, bidAskAt: now,
        bidAt: now, askAt: now, markAt: now, receivedAt: now, sourceTime: now, transport: 'ws',
        fundingRate: bybit ? .003 : .0001, fundingAt: now, nextFundingAt: now + 3600000, fundingIntervalHours: 8,
        ...(bybit ? { takerFeeRate: .00055, takerFeeSource: 'bybit-standard', takerFeeAt: now } : {}) }, market, now);
    });
    return { schemaVersion: 1, monitorId: 'perpetual', streamId: 'fixture', sequence: ++sequence, status: 'live',
      generatedAt: now, staleAfterMs: 60_000, exchanges, quotes };
  };
  const legs = ({ pairs }, history = false) => {
    const { quotes, generatedAt } = snapshot(), result = {};
    for (const p of pairs) for (const key of [p.longKey, p.shortKey]) {
      const { exchange, symbol, metricsIdentity } = quotes.find(q => q.exchange + ':' + q.symbol === key);
      const field = { value: amount, currency: 'USDT', source: 'fixture', observedAt: generatedAt, error: '' };
      result[key] = { key, exchange, symbol, identity: metricsIdentity, fetchedAt: generatedAt, error: '',
        ...(history ? { status: 'unsupported', coverage: null, records: [], listedAt } : { status: 'ready', volume24h: field, openInterest: field }) };
    }
    return { schemaVersion: 1, generatedAt, legs: result };
  };
  const scanner = createPerpetualScannerDataService({ getSnapshot: snapshot, getMarket: (exchange, symbol) =>
    exchange === 'binance' && symbol === invalid ? undefined : catalog.get(exchange + ':' + symbol), marketMetrics: { read: legs } });
  const collector = { snapshot, scannerData: input => scanner.read(input), marketMetrics: input => legs(input),
    fundingHistory: input => legs(input, true),
    quality: () => ({ schemaVersion: 1, generatedAt: Date.now(), pairs: {}, assets: {}, assetErrors: {}, positioning: {}, positioningErrors: {} }),
    fx: () => ({ baseCurrency: 'USDT', generatedAt: Date.now(), staleAfterMs: 180_000,
      rates: { USD: { bid: 1, ask: 1, at: Date.now(), source: 'fixture' } } }) };
  const monitor = { state: () => ({ markets: ['perpetual'], anthropic: null }), perpetual: () => collector };
  const site = await serve(t, () => ({ views: { ...homeViews('nonempty'), monitor } }));
  const page = await openPage(t, browser, site, size), reads = [];
  page.on('response', response => {
    if (!/perpetual\/(scanner-data|metrics)$/.test(response.url())) return;
    const req = response.request();
    reads.push({ name: response.url().split('/').pop(), status: response.status(), bytes: req.postDataBuffer().length, pairs: req.postDataJSON().pairs });
  });
  await page.addInitScript(() => {
    window.EventSource = class { close() {} };
    localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2, sortBy: 'funding' }));
    localStorage.setItem('market-monitor:perpetual-scanner-sort:v1', JSON.stringify({ column: 'roc', direction: 'desc' }));
    localStorage.setItem('market-monitor:perpetual-scanner-ranges:v1', JSON.stringify({ longVolume: { min: '1' }, shortVolume: { min: '1' } }));
  });
  await page.goto(site.origin + '/#/monitor');
  return { page, reads, replace() {
    amount = 1000;
    for (const [key, market] of catalog) catalog.set(key, { ...market, contractSize: 10 });
  } };
}

for (const size of [undefined, mobile]) test('满批筛选、尾批、清除与合约换代 ' + (size?.width ?? 1280), async t => {
  const { page, reads, replace } = await scannerPage(t, 31, size);
  const status = page.getByLabel('全量筛选状态');
  await status.getByText('匹配 62', { exact: true }).waitFor();
  assert.deepEqual(reads.map(r => [r.name, r.pairs.length, r.status]), [['scanner-data', 30, 200], ['scanner-data', 1, 200]]);
  assert.ok(reads.every(r => r.bytes <= 16384 && r.pairs.every(p => !('identity' in p) && p.longListedAt)));
  await page.locator('#perpetual-filter-toggle').click();
  await page.locator('[name="scanner-spread-min"]').fill('0');
  await status.getByText('未达条件 31', { exact: true }).waitFor();
  const firstRead = page.waitForResponse('**/perpetual/metrics');
  await page.locator('.scanner-range-actions button').first().click();
  await status.waitFor({ state: 'detached' });
  await firstRead;
  const metric = page.locator('[data-metric="openInterest"] button').first();
  await page.locator('[data-metric="openInterest"] button[aria-label*="100 USDT"]').first().waitFor({ state: 'attached' });
  assert.match(await metric.getAttribute('aria-label'), /100 USDT/);
  replace();
  const reread = page.waitForResponse('**/perpetual/metrics');
  await page.locator('.perp-heading-actions .perp-refresh').last().click();
  await reread;
  await page.locator('[data-metric="openInterest"] button[aria-label*="1,000 USDT"]').first().waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('一对目录失效只排除该对，尾批成功仍提示，取消范围后撤下提示', async t => {
  const { page, reads } = await scannerPage(t, 31, undefined, 'T000USDT');
  await page.getByLabel('全量筛选状态').getByText('匹配 60', { exact: true }).waitFor();
  const warning = page.getByText(/1 对读取失败.*校验失败/);
  await warning.waitFor();
  assert.equal(reads.at(-1).status, 200);
  assert.ok(reads.some(r => r.status === 400 && r.pairs.length === 1));
  await page.locator('#perpetual-filter-toggle').click();
  await page.locator('.scanner-range-actions button').first().click();
  await warning.waitFor({ state: 'detached' });
});

test('三所金额筛选中共同对手失效后，仍补读另外两所的两个方向', async t => {
  const { page, reads } = await scannerPage(t, 1, undefined, 'T000USDT', ['binance', 'bybit', 'okx']);
  const status = page.getByLabel('全量筛选状态');
  await status.getByText('匹配 2', { exact: true }).waitFor();
  assert.match(await status.innerText(), /缺失或过期 4/);
  assert.deepEqual(reads.map(r => r.status), [400, 400, 400, 200]);
  assert.equal(reads.at(-1).pairs[0].longKey, 'bybit:T000USDT');
  assert.equal(reads.at(-1).pairs[0].shortKey, 'okx:T000USDT');
});

test('合约价差切回沿用当前采集代次的筛选和汇率，换代会重新采集', async t => {
  const { page } = await openRanking(t, { shortlist: true });
  await page.addInitScript(() => {
    window.EventSource = class { close() {} };
    localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2, sortBy: 'funding' }));
    localStorage.setItem('market-monitor:perpetual-scanner-ranges:v1', JSON.stringify({ longVolume: { min: '1' }, shortVolume: { min: '1' } }));
  });
  let generation = 'one', queries = 0, snapshots = 0, fx = 0;
  const identities = new Map();
  await page.route('**/api/monitor/perpetual/quote', async route => {
    snapshots++;
    const snapshot = await (await route.fetch()).json();
    for (const quote of snapshot.quotes) identities.set(quote.exchange + ':' + quote.symbol, quote.metricsIdentity);
    await route.fulfill({ json: { ...snapshot, streamId: generation } });
  });
  await page.route('**/api/monitor/perpetual/fx', async route => {
    fx++;
    await route.fulfill({ json: { baseCurrency: 'USDT', generatedAt: Date.now(), staleAfterMs: 180_000,
      rates: { USD: { bid: 1, ask: 1, at: Date.now(), source: 'mock' } } } });
  });
  await page.route('**/api/monitor/perpetual/scanner-data', async route => {
    queries++;
    const { pairs } = route.request().postDataJSON(), now = Date.now(), metrics = {};
    for (const pair of pairs) for (const key of [pair.longKey, pair.shortKey]) {
      const [exchange, symbol] = key.split(':');
      const metric = { currency: 'USDT', value: 100, observedAt: now, error: '', source: 'fixture' };
      metrics[key] = { key, exchange, symbol, identity: identities.get(key) ?? key, status: 'ready', fetchedAt: now, volume24h: metric, openInterest: metric, error: '' };
    }
    await route.fulfill({ json: { schemaVersion: 1, generatedAt: now, history: {}, metrics } });
  });
  const lead = page.locator('.perp-pick').first();
  await page.reload(); await lead.waitFor({ timeout: 8000 });
  assert.deepEqual([snapshots, queries, fx], [1, 1, 1]);
  for (const reset of [false, true]) {
    await hash(page, '/'); await page.locator('.perpetual-panel').waitFor({ state: 'detached' });
    if (reset) generation = 'two';
    await hash(page, '/monitor'); await lead.waitFor({ timeout: 8000 });
    assert.deepEqual([snapshots, queries, fx], reset ? [3, 2, 2] : [2, 1, 1]);
    assert.match(await lead.innerText(), /BNB/);
  }
});

test('链上单币报价在轮询间隔内失效，桌面和手机均及时撤下旧报价', async t => {
  const site = await serve(t, () => ({
    shell: () => ({ modules: { monitor: true }, monitor: { perpetual: { enabled: true, revision: 1 } } }),
  }));
  const page = await openPage(t, browser, site);
  await page.clock.install();
  await page.route('**/api/monitor/perpetual/chain-arb?*', route => route.fulfill({ json: {
    asOf: 1_800_000_000_000, expiresAt: 1_800_000_004_000, deposit: false, withdraw: false,
    dex: { at: 1_800_000_000_000, price: 2, execution: { quotedQuantity: 500, receivedQuantity: 499, impactBps: 20, blockNumber: 1234 } },
    spot: { error: 'fixture' }, perp: { error: 'fixture' },
  } }));
  await page.goto(site.origin + '/#/chain-arb');
  await page.getByRole('button', { name: '单币测算', exact: true }).click();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole('button', { name: /^(查询|刷新)报价$/ }).click();
    const quote = page.getByText('模拟买入实收', { exact: true });
    await quote.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.clock.fastForward(4100);
    await page.getByText('本次报价已过期', { exact: true }).waitFor();
    assert.equal(await quote.count(), 0);
  }
});

test('合约价差工作区双腿顺序一致，手机跳至筛选与排行不暂停行情', async t => {
  const { page, preview, table, seriesReads } = await openRanking(t, { shortlist: true });
  const picks = page.getByRole('region', { name: '优先核对' });
  const first = picks.locator('.perp-pick').first();
  await first.waitFor();
  assert.deepEqual(await first.locator('.perp-pick-legs b').allTextContents(), ['多', '空']);
  assert.deepEqual(await preview.locator('.scanner-side').allTextContents(), ['多', '空']);
  await first.getByText('收敛净价差').waitFor();
  await first.getByText('手续费与滑点').waitFor();
  for (const width of [1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, String(width));
    assert.ok(await picks.evaluate(el => el.scrollWidth <= el.clientWidth), String(width));
  }
  for (const [label, id] of [['去筛选', 'spread-filters'], ['去排行', 'spread-results']]) {
    await picks.getByRole('button', { name: label }).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), id);
  }
  assert.equal(seriesReads(), 0);
  assert.equal(await table.locator('tr[data-preview="true"]').count(), 1);
  await page.getByRole('button', { name: '全部报价', exact: true }).click();
  await page.locator('.perp-quotes-caption').waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});
