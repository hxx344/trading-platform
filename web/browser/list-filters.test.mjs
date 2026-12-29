import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { optionsIvHttp } from '../../src/options/iv-http.ts';
import { createOptionsIvService } from '../../src/service/options-iv.ts';
import { createVarScreenerModule, varScreenerHttp } from '../../src/service/var-screener.ts';
import { fakeVarScreener } from '../../test/var-screener-fake.ts';
import { hash, json, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews, loadingSite } from './loading-fixture.mjs';
import { browser, openRanking } from './monitor-loading-fixture.mjs';

async function checkLayout(page, name) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name);
  if (process.env.TP_FILTER_SHOTS) await page.screenshot({
    path: join(process.env.TP_FILTER_SHOTS, name + '-' + page.viewportSize().width + '.png'), caret: 'initial',
  });
}

for (const size of [viewport, mobile]) {
  test(`合约价差切页、刷新、链接临时覆盖与清空筛选 ${size.width}`, async t => {
    const { page } = await openRanking(t);
    await page.setViewportSize(size);
    const home = page.url();
    const search = page.getByLabel('搜索币种', { exact: true });
    const quotes = page.getByRole('button', { name: '全部报价', exact: true });
    const spread = page.locator('[name="scanner-spread-min"]');
    const spreadMax = page.locator('[name="scanner-spread-max"]');
    const volume = page.locator('[name="scanner-longVolume-min"]');
    await page.locator('#perpetual-filter-toggle').click();
    await spread.fill('0.35');
    await spreadMax.fill('1.5');
    await volume.fill('2.5M');
    await search.fill('eth');
    await quotes.click();
    const restored = async () => {
      await spread.waitFor();
      assert.equal(await quotes.getAttribute('aria-pressed'), 'true');
      assert.equal(await search.inputValue(), 'ETH');
      assert.equal(await spread.inputValue(), '0.35');
      assert.equal(await spreadMax.inputValue(), '1.5');
      assert.equal(await volume.inputValue(), '2.5M');
    };
    await hash(page, '/status');
    await search.waitFor({ state: 'detached' });
    await hash(page, '/perpetual');
    await restored();
    await page.reload();
    await restored();
    await checkLayout(page, 'spread');

    // 旧书签 ?monitor=perpetual&symbol=BTC#/monitor 无痕重定向到 #/perpetual 并保留 symbol 覆盖。
    await page.goto(new URL('/?monitor=perpetual&symbol=BTC#/monitor', home).href);
    assert.equal(new URL(page.url()).hash, '#/perpetual');
    assert.equal(new URL(page.url()).searchParams.has('monitor'), false);
    assert.equal(await search.inputValue(), 'BTC');
    assert.equal(await quotes.getAttribute('aria-pressed'), 'false');
    assert.equal(await spread.inputValue(), '0');
    await hash(page, '/status');
    await search.waitFor({ state: 'detached' });
    await hash(page, '/perpetual');
    await restored();
    assert.equal(new URL(page.url()).searchParams.has('symbol'), false);

    // 工作区按钮走 pushState，切换后不应把临时标的或方向带回发现机会；且不写 monitor=perpetual 避免切回 #/monitor 弹回。
    const legacyLinked = new URL('/?monitor=perpetual&symbol=BTC&longExchange=bybit&shortExchange=binance#/monitor', home);
    const linked = new URL('/?symbol=BTC&longExchange=bybit&shortExchange=binance#/perpetual', home);
    await page.goto(legacyLinked.href);
    assert.equal(page.url(), linked.href);
    assert.equal(await search.inputValue(), 'BTC');
    const nav = page.getByRole('navigation', { name: '合约价差工作区' });
    const funding = nav.getByRole('button', { name: '资金费率排行', exact: true });
    await funding.click();
    for (const key of ['monitor', 'symbol', 'longExchange', 'shortExchange']) assert.equal(new URL(page.url()).searchParams.has(key), false, key);
    assert.equal(new URL(page.url()).searchParams.get('perpView'), 'funding-ranking');
    // 从 pushState 切入的工作区跳往 #/monitor 时清空 perpView，后退仍恢复资金费率排行。
    await hash(page, '/monitor');
    await page.waitForFunction(() => location.hash === '#/monitor' && !new URL(location.href).searchParams.has('perpView'));
    assert.equal(new URL(page.url()).searchParams.has('perpView'), false);
    await page.goBack();
    await page.waitForFunction(() => location.hash === '#/perpetual' && new URL(location.href).searchParams.get('perpView') === 'funding-ranking');
    await page.goBack();
    assert.equal(await search.inputValue(), 'BTC');
    assert.equal(page.url(), linked.href);
    await nav.getByRole('button', { name: '创建价差图表', exact: true }).click();
    const choosePair = page.getByRole('button', { name: '选择套利组合', exact: true });
    await choosePair.waitFor();
    assert.equal(new URL(page.url()).searchParams.has('symbol'), false);
    assert.equal(new URL(page.url()).searchParams.has('monitor'), false);
    // 从合约价差工作区切到 #/monitor 不应被旧重定向弹回 #/perpetual。
    await hash(page, '/monitor');
    await page.waitForFunction(() => location.hash === '#/monitor');
    assert.equal(new URL(page.url()).hash, '#/monitor');
    await page.goBack();
    await choosePair.waitFor();
    await page.goBack();
    assert.equal(await search.inputValue(), 'BTC');
    await page.goForward();
    await choosePair.waitFor();
    assert.equal(await page.getByText(/图表链接中的合约或时间范围无效/).count(), 0);
    await page.goBack();
    assert.equal(await search.inputValue(), 'BTC');
    await funding.click();
    await nav.getByRole('button', { name: '发现机会', exact: true }).click();
    await restored();
    await hash(page, '/status');
    await search.waitFor({ state: 'detached' });
    await hash(page, '/perpetual');
    await restored();

    await page.goto(linked.href);
    await spread.fill('0.2');
    assert.equal(await search.inputValue(), 'BTC');
    assert.equal(await quotes.getAttribute('aria-pressed'), 'false');
    assert.equal(await spread.inputValue(), '0.2');
    assert.equal(await spreadMax.inputValue(), '');
    await page.reload();
    assert.equal(await search.inputValue(), 'ETH');
    assert.equal(await quotes.getAttribute('aria-pressed'), 'true');
    assert.equal(await spread.inputValue(), '0.2');
    assert.equal(await spreadMax.inputValue(), '1.5');
    await page.goto(linked.href);
    await spreadMax.fill('1.2');
    assert.equal(await spread.inputValue(), '0');
    assert.equal(await spreadMax.inputValue(), '1.2');
    await page.reload();
    assert.equal(await spread.inputValue(), '0.2');
    assert.equal(await spreadMax.inputValue(), '1.2');
    await page.goto(linked.href);
    await search.fill('SOL');
    assert.equal(await spread.inputValue(), '0');
    assert.equal(await quotes.getAttribute('aria-pressed'), 'false');
    await page.reload();
    assert.equal(await search.inputValue(), 'SOL');
    assert.equal(await spread.inputValue(), '0.2');
    assert.equal(await spreadMax.inputValue(), '1.2');
    assert.equal(await quotes.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '价格套利', exact: true }).click();
    await page.locator('[data-curated-preset-toggle="all"]').click();
    await page.locator('#perpetual-filter-toggle').click();
    await page.reload();
    assert.equal(await search.inputValue(), '');
    assert.equal(await page.locator('#perpetual-filter-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('[data-curated-preset-toggle="all"]').getAttribute('aria-pressed'), 'true');
    await page.locator('#perpetual-filter-toggle').click();
    assert.equal(await volume.inputValue(), '');
    assert.equal(await spread.inputValue(), '');
    assert.equal(await spreadMax.inputValue(), '');
  });

  test(`快讯和异动行情的频道与搜索互不覆盖 ${size.width}`, async t => {
    const site = await loadingSite(t, 'nonempty');
    const page = await openPage(t, browser, site, size);
    await page.route('**/api/monitor/state', route => json(route, { markets: [] }));
    await page.goto(site.origin + '/#/news');
    const news = page.getByLabel('筛选快讯');
    const moves = page.getByLabel('筛选异动');
    const channel = page.getByRole('button', { name: '合成行情' });
    await news.fill('BTC');
    await hash(page, '/monitor');
    await channel.click();
    await moves.fill('ETH');
    await page.reload();
    assert.equal(await moves.inputValue(), 'ETH');
    assert.equal(await channel.getAttribute('aria-pressed'), 'true');
    await checkLayout(page, 'moves');
    await hash(page, '/news');
    assert.equal(await news.inputValue(), 'BTC');
    await checkLayout(page, 'news');
    await news.clear();
    await page.reload();
    assert.equal(await news.inputValue(), '');
  });
}

test('Var 标的筛选恢复表头排序方向和更多筛选，重置后不残留标记价排序', async t => {
  const site = await serve(t, h => {
    const screener = createVarScreenerModule(fakeVarScreener(), h.dir);
    const done = Promise.withResolvers();
    let stopped = false;
    const running = screener.run({ stopped: () => stopped, pause: () => done.promise });
    t.after(async () => { stopped = true; done.resolve(); await running; });
    return { views: homeViews('empty'), moduleHttp: registerModuleHttp([varScreenerHttp(() => screener.views)]) };
  });
  for (const size of [viewport, mobile]) {
    const page = await openPage(t, browser, site, size);
    await page.goto(site.origin + '/#/var-screener');
    const price = page.getByRole('columnheader', { name: /标记价/ });
    await page.getByRole('button', { name: /更多筛选/ }).click();
    await price.getByRole('button').click();
    await price.getByRole('button').click();
    await page.locator('#vs-query').fill('ALT1');
    await page.reload();
    assert.equal(await page.locator('#vs-query').inputValue(), 'ALT1');
    await page.locator('#vs-advanced').waitFor();
    assert.equal(await price.getAttribute('aria-sort'), 'ascending');
    const sort = page.locator('#vs-sort');
    const selected = sort.locator('option:checked');
    assert.equal(await selected.textContent(), '标记价（低→高）');
    await page.locator('#vs-query').clear();
    const prices = page.locator('.var-screener-price span:last-child');
    await prices.nth(1).waitFor();
    const values = (await prices.allTextContents()).map(text => Number(text.replace(/[$,]/g, '')));
    assert.ok(values.every(Number.isFinite));
    assert.deepEqual(values, [...values].sort((a, b) => a - b));
    await checkLayout(page, 'var');
    await sort.selectOption('score');
    assert.equal(await price.getAttribute('aria-sort'), 'none');
    const score = page.getByRole('columnheader', { name: /双低分/ });
    assert.equal(await score.getAttribute('aria-sort'), 'descending');
    await score.getByRole('button').click();
    await page.reload();
    assert.equal(await selected.textContent(), '双低综合分（低→高）');
    assert.equal(await score.getAttribute('aria-sort'), 'ascending');
    await sort.selectOption('score');
    assert.equal(await score.getAttribute('aria-sort'), 'descending');
    const expand = page.getByRole('button', { name: /^展开 .* 他所资金费明细与曲线$/ }).first();
    const chart = page.getByRole('group', { name: '历史曲线窗口' });
    const tableWindow = page.getByRole('group', { name: '历史资金费窗口' });
    const activeWindow = () => chart.locator('[aria-pressed="true"]').textContent();
    await page.evaluate(() => localStorage.setItem('tp.filters.perpetual.varHistory.v1', JSON.stringify({ window: '3d' })));
    await expand.click();
    assert.equal(await activeWindow(), '24h');
    await chart.getByText('7d', { exact: true }).click();
    await page.reload();
    await expand.click();
    assert.equal(await activeWindow(), '7d');
    await tableWindow.getByText('3d', { exact: true }).click();
    assert.equal(await activeWindow(), '3d');
    await tableWindow.getByText('24h', { exact: true }).click();
    assert.equal(await activeWindow(), '24h');
    await chart.getByText('7d', { exact: true }).click();
    await price.getByRole('button').click();
    await page.locator('.var-screener-reset').click();
    await page.reload();
    assert.equal(await price.getAttribute('aria-sort'), 'none');
    await expand.click();
    assert.equal(await activeWindow(), '24h');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tp.filters.perpetual.varHistory.v1')).window), '3d');
  }
});

test('IV 监控恢复币种、窗口和候选过滤，首次读取直接使用上次窗口', async t => {
  const site = await serve(t, h => {
    const iv = createOptionsIvService({ dir: h.dir, options: { fetchImpl: async () => Response.json({ result: [] }) } });
    t.after(() => iv.close());
    return {
      views: homeViews('empty'), moduleHttp: registerModuleHttp([optionsIvHttp(iv.views)]),
      shell: () => ({ modules: { optionsIv: true }, monitor: {} }),
    };
  });
  for (const size of [viewport, mobile]) {
    const page = await openPage(t, browser, site, size);
    await page.goto(site.origin + '/#/options/iv');
    const eth = page.getByRole('tab', { name: /ETH/ });
    const range = page.getByRole('button', { name: '30天', exact: true });
    const side = page.getByLabel('按期权方向筛选');
    const bucket = page.getByLabel('按 Delta 档位筛选');
    const sort = page.getByLabel('候选合约排序');
    const quoted = page.locator('.iv-filter-bar input[type="checkbox"]');
    await eth.click();
    await range.click();
    await side.selectOption('put');
    await bucket.selectOption('tail');
    await sort.selectOption('oi');
    await quoted.uncheck();
    const [first] = await Promise.all([page.waitForRequest('**/api/options/iv?*'), page.reload()]);
    assert.equal(new URL(first.url()).search, '?currency=ETH&window=30d');
    assert.equal(await eth.getAttribute('aria-selected'), 'true');
    assert.equal(await range.getAttribute('aria-pressed'), 'true');
    assert.equal(await side.inputValue(), 'put');
    assert.equal(await bucket.inputValue(), 'tail');
    assert.equal(await sort.inputValue(), 'oi');
    assert.equal(await quoted.isChecked(), false);
    await checkLayout(page, 'iv');
  }
});

test('筛选存储被禁用或内容损坏时可继续在当前页使用', async t => {
  const site = await loadingSite(t, 'nonempty');
  const page = await openPage(t, browser, site);
  await page.addInitScript(() => {
    localStorage.setItem('tp.filters.news.v1', '{');
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'tp.filters.news.v1') throw new DOMException('Full', 'QuotaExceededError');
      write.call(this, key, value);
    };
  });
  await page.goto(site.origin + '/#/news');
  const search = page.getByLabel('筛选快讯');
  assert.equal(await search.inputValue(), '');
  await search.fill('ETH');
  await page.getByText('没有符合筛选的快讯').waitFor();
  await search.clear();
  await page.getByText('固定快讯样本').waitFor();
});
