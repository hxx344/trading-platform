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
    const volume = page.locator('[name="scanner-longVolume-min"]');
    await page.locator('#perpetual-filter-toggle').click();
    await spread.fill('0.35');
    await volume.fill('2.5M');
    await search.fill('eth');
    await quotes.click();
    const restored = async () => {
      await spread.waitFor();
      assert.equal(await quotes.getAttribute('aria-pressed'), 'true');
      assert.equal(await search.inputValue(), 'ETH');
      assert.equal(await spread.inputValue(), '0.35');
      assert.equal(await volume.inputValue(), '2.5M');
    };
    await hash(page, '/status');
    await search.waitFor({ state: 'detached' });
    await hash(page, '/monitor');
    await restored();
    await page.reload();
    await restored();
    await checkLayout(page, 'spread');

    await page.goto(new URL('/?monitor=perpetual&symbol=BTC#/monitor', home).href);
    assert.equal(await search.inputValue(), 'BTC');
    assert.equal(await quotes.getAttribute('aria-pressed'), 'false');
    assert.equal(await spread.inputValue(), '0');
    await hash(page, '/status');
    await search.waitFor({ state: 'detached' });
    await hash(page, '/monitor');
    await restored();
    assert.equal(new URL(page.url()).searchParams.has('symbol'), false);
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
    await checkLayout(page, 'var');
    await page.locator('.var-screener-reset').click();
    await page.reload();
    assert.equal(await price.getAttribute('aria-sort'), 'none');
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
