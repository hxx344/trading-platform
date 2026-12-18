// 工作台底部行情滚动条（桌面 1280×800、移动 390×844、短屏、动画与暂停、收起恢复、导航回退、陈旧/异常/401/404）浏览器验收。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { freeze, hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

function tickerSnapshot(now, overrides = {}) {
  return {
    schemaVersion: 1,
    latestUpdatedAt: now - 1_000,
    activeSources: ['perpetual', 'oil', 'goldoil', 'optionsIv'],
    liveCount: 4,
    staleCount: 0,
    items: [
      { id: 'perp:BTC', symbol: 'BTC', category: 'perp', venue: 'Binance', source: 'perpetual', value: 95_120.5, valueUnit: 'usd', secondary: { label: '年化', value: 10.95, unit: 'pct_annual', signed: true }, direction: 'up', updatedAt: now - 1_000, staleAfterMs: 30_000, stale: false, targetPage: 'monitor', href: '#/monitor' },
      { id: 'perp:ETH', symbol: 'ETH', category: 'perp', venue: 'Bybit', source: 'perpetual', value: 3_320.4, valueUnit: 'usd', secondary: { label: '年化', value: -4.2, unit: 'pct_annual', signed: true }, direction: 'down', updatedAt: now - 1_000, staleAfterMs: 30_000, stale: false, targetPage: 'monitor', href: '#/monitor' },
      { id: 'oil:brent', symbol: '原油 BZ', category: 'commodity', venue: 'Binance', source: 'oil', value: 74.35, valueUnit: 'usdt_bbl', secondary: { label: 'BZ-CL', value: 3.82, unit: 'usdt_bbl', signed: true }, direction: 'up', updatedAt: now - 1_000, staleAfterMs: 60_000, stale: false, targetPage: 'oil', href: '#/oil' },
      { id: 'iv:BTC', symbol: 'BTC DVOL', category: 'iv', venue: 'Deribit', source: 'optionsIv', value: 56.4, valueUnit: 'vol_pts', secondary: { label: '24h', value: 1.8, unit: 'pts', signed: true }, direction: 'up', updatedAt: now - 1_000, staleAfterMs: 180_000, stale: false, targetPage: 'options', href: '#/options/iv' },
    ],
    ...overrides,
  };
}

describe('ticker tape', { concurrency: 2 }, () => {
  test('桌面 1280×800：零内联样式与溢出、底栏错层、滚动/悬停/手动暂停、减弱动态降级与收起持久化', async t => {
    const now = Date.now();
    let reads = 0;
    const site = await serve(t, () => ({
      views: {
        ...homeViews('nonempty', now),
        tickerTape: () => { reads++; return tickerSnapshot(Date.now()); },
      },
      shell: () => ({
        modules: { oil: true, optionsIv: true },
        monitor: { perpetual: { enabled: true, revision: 1 }, oil: { enabled: true, revision: 1 } },
      }),
    }));
    const page = await openPage(t, browser, site, viewport);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(site.origin + '/#/logs');
    const tape = page.locator('[data-ticker-tape]');
    await tape.waitFor();
    await page.locator('[data-ticker-id="perp:BTC"]').waitFor();

    const layout = await page.evaluate(() => {
      const tapeEl = document.querySelector('[data-ticker-tape]');
      const statusBar = document.querySelector('.topbar-right');
      const track = document.querySelector('.ticker-track');
      const tapeRect = tapeEl.getBoundingClientRect();
      const statusRect = statusBar.getBoundingClientRect();
      const trackStyle = getComputedStyle(track);
      return {
        inlineStyles: tapeEl.querySelectorAll('[style]').length,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        tapeTop: Math.round(tapeRect.top),
        tapeBottom: Math.round(tapeRect.bottom),
        statusBottom: Math.round(statusRect.bottom),
        viewportHeight: window.innerHeight,
        animationName: trackStyle.animationName,
        playState: trackStyle.animationPlayState,
        groups: track.querySelectorAll('.ticker-group').length,
      };
    });
    assert.equal(layout.inlineStyles, 0, '行情滚动条内不得存在内联 style=');
    assert.equal(layout.overflowX, 0, '1280×800 下整页不得横向溢出');
    assert.equal(layout.tapeBottom, layout.viewportHeight, '滚动条应贴合视口底边');
    assert.ok(layout.statusBottom <= layout.tapeTop + 1, `状态栏应在滚动条之上：statusBottom=${layout.statusBottom}, tapeTop=${layout.tapeTop}`);
    assert.equal(layout.animationName, 'tp-ticker-scroll');
    assert.equal(layout.playState, 'running');
    assert.equal(layout.groups, 2);

    // 悬停暂停滚动
    await page.locator('.ticker-viewport').hover();
    assert.equal(await page.locator('.ticker-track').evaluate(el => getComputedStyle(el).animationPlayState), 'paused');
    await page.mouse.move(10, 10);
    assert.equal(await page.locator('.ticker-track').evaluate(el => getComputedStyle(el).animationPlayState), 'running');

    // 打开底栏主机状态浮层不应被视口或滚动条裁切
    const hostSummary = page.locator('.topbar-right .host-status summary');
    await hostSummary.click();
    const detailsBox = await page.locator('.topbar-right .host-status .connection-details').boundingBox();
    assert.ok(detailsBox && detailsBox.y >= 0 && detailsBox.y + detailsBox.height <= layout.tapeTop + 1);
    await hostSummary.click();

    // 手动暂停并在刷新后保持
    const pauseBtn = page.getByRole('button', { name: '暂停行情滚动' });
    await pauseBtn.click();
    assert.equal(await tape.getAttribute('data-paused'), 'true');
    assert.equal(await page.getByRole('button', { name: '继续行情滚动' }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.ticker-track').evaluate(el => getComputedStyle(el).animationPlayState), 'paused');
    await page.reload();
    await tape.waitFor();
    assert.equal(await tape.getAttribute('data-paused'), 'true');
    await page.getByRole('button', { name: '继续行情滚动' }).click();
    assert.equal(await tape.getAttribute('data-paused'), 'false');

    // prefers-reduced-motion: reduce 降级为静态单组滚动带
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await page.evaluate(() => ({
      animationName: getComputedStyle(document.querySelector('.ticker-track')).animationName,
      cloneDisplay: getComputedStyle(document.querySelector('.ticker-group-clone')).display,
      fillerDisplay: getComputedStyle(document.querySelector('.ticker-filler')).display,
    }));
    assert.equal(reduced.animationName, 'none');
    assert.equal(reduced.cloneDisplay, 'none');
    assert.equal(reduced.fillerDisplay, 'none');

    // 收起滚动条：持久化、停止轮询，并可通过状态栏按钮恢复
    await page.getByRole('button', { name: '收起行情滚动条' }).click();
    await tape.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.app-shell.ticker-collapsed').count(), 1);
    const restoreBtn = page.getByRole('button', { name: '展开行情滚动条' });
    await restoreBtn.waitFor();
    const beforeReloadReads = reads;
    await page.reload();
    await restoreBtn.waitFor();
    assert.equal(await tape.count(), 0);
    assert.equal(reads, beforeReloadReads, '收起状态下刷新页面不得拉取 /api/ticker-tape');

    const restoredResponse = page.waitForResponse(res => new URL(res.url()).pathname === '/api/ticker-tape' && res.status() === 200);
    await restoreBtn.click();
    await restoredResponse;
    await tape.waitFor();
    assert.ok(reads > beforeReloadReads);
  });

  test('条目点击导航与降级：已启用跳专属页，未启原油执行时回退 #/monitor，全未启呈静态文本', async t => {
    const now = Date.now();
    let shellState = {
      modules: { oil: true, optionsIv: true },
      monitor: { perpetual: { enabled: true, revision: 1 }, oil: { enabled: true, revision: 1 } },
    };
    const site = await serve(t, () => ({
      views: { ...homeViews('nonempty', now), tickerTape: () => tickerSnapshot(Date.now()) },
      shell: () => shellState,
    }));
    const page = await openPage(t, browser, site, viewport);
    await page.goto(site.origin + '/#/logs');
    const oilLink = page.locator('[data-ticker-id="oil:brent"] a.ticker-link');
    await oilLink.waitFor();
    assert.equal(await oilLink.getAttribute('href'), '#/oil');
    await oilLink.click();
    await page.waitForURL('**/#/oil');

    // 关闭 oil 模块但保留 monitor -> 原油条目回退到 #/monitor，期权未启呈静态
    shellState = {
      modules: { oil: false, optionsIv: false },
      monitor: { perpetual: { enabled: true, revision: 2 }, oil: { enabled: true, revision: 2 } },
    };
    await page.goto(site.origin + '/#/logs');
    await page.waitForFunction(() => document.querySelector('[data-ticker-id="oil:brent"] a.ticker-link')?.getAttribute('href') === '#/monitor');
    assert.equal(await page.locator('[data-ticker-id="iv:BTC"] span.ticker-static').count(), 1);
    assert.equal(await page.locator('[data-ticker-id="iv:BTC"] a').count(), 0);
  });

  test('移动端 390×844 紧贴底部快捷导航上方无溢出，短屏 390×420 自动隐藏', async t => {
    const now = Date.now();
    const site = await serve(t, () => ({
      views: { ...homeViews('nonempty', now), tickerTape: () => tickerSnapshot(Date.now()) },
      shell: () => ({ modules: { oil: true }, monitor: { perpetual: { enabled: true, revision: 1 } } }),
    }));
    const page = await openPage(t, browser, site, mobile);
    await page.goto(site.origin + '/#/logs');
    const tape = page.locator('[data-ticker-tape]');
    await tape.waitFor();
    await page.locator('[data-ticker-id="perp:BTC"]').waitFor();

    const mobileMetrics = await page.evaluate(() => {
      const tapeEl = document.querySelector('[data-ticker-tape]');
      const quick = document.querySelector('.mobile-quick');
      const venue = document.querySelector('[data-ticker-id="perp:BTC"] .ticker-venue');
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        tapeBottom: Math.round(tapeEl.getBoundingClientRect().bottom),
        quickTop: Math.round(quick.getBoundingClientRect().top),
        venueDisplay: getComputedStyle(venue).display,
      };
    });
    assert.equal(mobileMetrics.overflowX, 0);
    assert.ok(mobileMetrics.tapeBottom <= mobileMetrics.quickTop + 1, `移动端滚动条应在快捷导航之上：tapeBottom=${mobileMetrics.tapeBottom}, quickTop=${mobileMetrics.quickTop}`);
    assert.equal(mobileMetrics.venueDisplay, 'none');

    // 短屏自动隐藏并清零底部占位（展开态与收起态的 html scroll-padding-bottom 均应为 8px，P2-6）
    await page.setViewportSize({ width: 390, height: 420 });
    const shortScreen = await page.evaluate(() => ({
      tapeDisplay: getComputedStyle(document.querySelector('[data-ticker-tape]')).display,
      workspacePadBottom: getComputedStyle(document.querySelector('.app-shell > .workspace')).paddingBottom,
      htmlScrollPadBottom: getComputedStyle(document.documentElement).scrollPaddingBottom,
    }));
    assert.equal(shortScreen.tapeDisplay, 'none');
    assert.equal(shortScreen.workspacePadBottom, '0px');
    assert.equal(shortScreen.htmlScrollPadBottom, '8px');

    await page.evaluate(() => { document.querySelector('.app-shell')?.classList.add('ticker-collapsed'); });
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingBottom),
      '8px',
      '短屏收起态下 html scroll-padding-bottom 不应被 760px 规则覆盖',
    );
  });

  test('故障与新鲜度：503 保留快照并可重试恢复、本地时钟判旧（L049）、隐藏页签暂停、401 会话失效与 404 自动隐藏', async t => {
    const start = Date.UTC(2026, 10, 13, 8, 15);
    let snapshot = tickerSnapshot(start);
    const site = await serve(t, () => ({
      views: { ...homeViews('nonempty', start), tickerTape: () => snapshot },
      shell: () => ({ modules: { oil: true }, monitor: { perpetual: { enabled: true, revision: 1 } } }),
    }));
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(start).toISOString());
    await page.goto(site.origin + '/#/logs');
    const tape = page.locator('[data-ticker-tape]');
    await page.locator('[data-ticker-id="perp:BTC"]').waitFor();
    assert.equal(await tape.getAttribute('data-tone'), 'live');

    // 503 保留已有条目、显示异常状态并提供重试按钮
    const failOnce = await nextRequest(page, '**/api/ticker-tape');
    await page.clock.fastForward(5_000);
    await json(await failOnce.taken, { message: '暂不可用' }, 503);
    await page.waitForFunction(() => document.querySelector('[data-ticker-tape]')?.getAttribute('data-tone') === 'error');
    assert.equal(await page.locator('[data-ticker-id="perp:BTC"]').count(), 1, '503 后应保留上次有效行情');
    const retryBtn = page.getByRole('button', { name: '刷新行情滚动条' });
    await retryBtn.waitFor();
    snapshot = tickerSnapshot(start + 5_000);
    const recovered = page.waitForResponse(res => new URL(res.url()).pathname === '/api/ticker-tape' && res.status() === 200);
    await retryBtn.click();
    await recovered;
    await page.waitForFunction(() => document.querySelector('[data-ticker-tape]')?.getAttribute('data-tone') === 'live');

    // 本地时钟推进超过 BTC 30s 有效期（服务端仍返回旧时间戳），本地判定陈旧；暂停态同步反映陈旧警告（P2-3）
    await page.clock.fastForward(36_000);
    await page.locator('[data-ticker-id="perp:BTC"].is-stale .ticker-stale-tag').waitFor();
    await page.getByRole('button', { name: '暂停行情滚动' }).click();
    assert.equal(await tape.getAttribute('data-tone'), 'warn');
    assert.match(await page.locator('.ticker-status-text').innerText(), /暂停·部分旧/);
    // 暂停态下空条目不显示指向隐藏按钮的矛盾文案
    snapshot = { schemaVersion: 1, latestUpdatedAt: null, activeSources: ['perpetual'], liveCount: 0, staleCount: 0, items: [] };
    await page.clock.fastForward(5_000);
    await page.locator('.ticker-empty').waitFor();
    assert.match(await page.locator('.ticker-empty').innerText(), /采集首轮数据/);
    assert.equal(await page.getByRole('button', { name: '继续行情滚动' }).count(), 0);
    snapshot = tickerSnapshot(start + 46_000);
    await page.clock.fastForward(5_000);
    await page.locator('[data-ticker-id="perp:BTC"]').waitFor();
    await page.getByRole('button', { name: '继续行情滚动' }).click();

    // 隐藏页签暂停动画与轮询
    await hidden(page, true);
    await page.waitForFunction(() => document.querySelector('[data-ticker-tape]')?.getAttribute('data-paused') === 'true');
    let hiddenCalls = 0;
    const countTicker = req => { if (new URL(req.url()).pathname === '/api/ticker-tape') hiddenCalls++; };
    page.on('request', countTicker);
    await page.clock.fastForward(15_000);
    page.off('request', countTicker);
    assert.equal(hiddenCalls, 0, '页面隐藏时不得继续轮询 /api/ticker-tape');
    await hidden(page, false);

    // 401 触发全局会话失效提示
    await page.route('**/api/ticker-tape', route => json(route, { message: '未登录' }, 401), { times: 1 });
    await page.clock.fastForward(5_000);
    await page.getByText(/会话已失效，请刷新页面重新登录/).waitFor();

    // 后端未装配 views.tickerTape 时，/api/shell 不声明 tickerTape，零请求零 404 报错
    const bareSite = await serve(t);
    const barePage = await openPage(t, browser, bareSite, viewport);
    let bareCalls = 0;
    barePage.on('request', req => { if (new URL(req.url()).pathname === '/api/ticker-tape') bareCalls++; });
    await barePage.goto(bareSite.origin + '/#/logs');
    await barePage.waitForResponse(res => new URL(res.url()).pathname === '/api/shell' && res.status() === 200);
    assert.equal(await barePage.locator('.app-shell.ticker-collapsed').count(), 1);
    assert.equal(await barePage.locator('[data-ticker-tape]').count(), 0);
    assert.equal(await barePage.getByRole('button', { name: '展开行情滚动条' }).count(), 0);
    assert.equal(bareCalls, 0);

    // 若 /api/shell 声明支持但接口返回 404，仅探测一次后静默隐藏且不再显示恢复按钮
    const degradedPage = await openPage(t, browser, bareSite, viewport);
    let degradedCalls = 0;
    degradedPage.on('request', req => { if (new URL(req.url()).pathname === '/api/ticker-tape') degradedCalls++; });
    await degradedPage.route('**/api/shell', route => json(route, {
      generation: 1, retired: false, transport: 'simulated',
      modules: { oil: false, options: false, asset: false, news: false, varlighter: false, mev: false, fundingbook: false },
      monitor: null,
      tickerTape: true,
    }));
    await degradedPage.goto(bareSite.origin + '/#/logs');
    await degradedPage.waitForResponse(res => new URL(res.url()).pathname === '/api/ticker-tape' && res.status() === 404);
    await degradedPage.waitForFunction(() => document.querySelector('.app-shell')?.classList.contains('ticker-collapsed') && document.querySelectorAll('[data-ticker-tape]').length === 0);
    assert.equal(await degradedPage.getByRole('button', { name: '展开行情滚动条' }).count(), 0);
    assert.equal(degradedCalls, 1);
  });
});
