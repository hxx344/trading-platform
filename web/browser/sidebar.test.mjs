// 左侧导航栏两列布局（桌面展开两列、折叠工作区栏、移动端两列抽屉与零溢出）真实无头 Chrome 验收。
import { homeViews } from './loading-fixture.mjs';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDependencyHistory } from '../../src/service/dependency-history.ts';
import { json, launchBrowser, mobile, nextRequest, openPage, openStatusWithPausedClock, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const ALL_MODULES_SHELL = {
  generation: 1,
  retired: false,
  transport: 'simulated',
  modules: {
    oil: true,
    options: true,
    optionsIv: true,
    asset: true,
    news: true,
    varScreener: true,
    tokenRegime: true,
    varlighter: true,
    exdivArb: true,
    nativeSpread: true,
    mev: true,
    fundingbook: true,
    fundingArb: true,
    apyx: true,
    capYt: true,
  },
  monitor: {
    anthropic: { enabled: true, revision: 1 },
    oil: { enabled: true, revision: 1 },
    goldoil: { enabled: true, revision: 1 },
    hynix: { enabled: true, revision: 1 },
    perpetual: { enabled: true, revision: 1 },
  },
};

const EXPIRING_READ_TOKEN = {
  tokens: [{
    id: 'tok-1',
    name: 'test-client',
    scopes: ['public'],
    state: 'active',
    createdAt: Date.now() - 80 * 86_400_000,
    expiresAt: Date.now() + 3 * 86_400_000,
    lastUsedAt: null,
    requests24h: 12,
    warn: true,
  }],
  max: 5,
  error: null,
};

async function openSidebarPage(t, size, { withTokenNotice = false, views = {} } = {}) {
  const site = await serve(t, () => ({ views: { ...homeViews('nonempty', Date.now()), ...views } }));
  const page = await openPage(t, browser, site, size);
  await page.route('**/api/shell', route => json(route, ALL_MODULES_SHELL));
  await page.route('**/api/read-token', route => json(route, withTokenNotice ? EXPIRING_READ_TOKEN : { tokens: [], max: 5, error: null }));
  await page.route('**/api/update', route => json(route, {
    available: false,
    attention: false,
    checkedAt: '2026-12-11T08:00:00Z',
    current: { version: '0.263.0' },
    latest: { version: '0.263.0' },
    job: null,
  }));
  await page.goto(site.origin + '/#/logs');
  await page.locator('aside.sidebar nav .nav-item').nth(30).waitFor({ state: 'attached' });
  if (withTokenNotice) await page.locator('aside.sidebar [data-read-token-nav]').waitFor({ state: 'attached' });
  return page;
}

describe('sidebar two-column layout', { concurrency: 2 }, () => {
  test('桌面 1280×800：31 项全量模块分两列展示、无文字截断、右列激活条不越界，折叠切换回单列图标栏', async t => {
    const page = await openSidebarPage(t, viewport, { withTokenNotice: true });

    assert.equal(await page.locator('.workspace-rail .rail-item:visible').count(), 8);
    assert.equal((await page.locator('aside.sidebar').boundingBox()).width, 76);
    await page.getByRole('button', { name: '展开侧栏' }).click();
    await page.waitForFunction(() => document.querySelector('aside.sidebar').offsetWidth === 264);
    const desktop = await page.evaluate(() => {
      const sidebar = document.querySelector('aside.sidebar');
      const nav = sidebar.querySelector('nav');
      const workspace = document.querySelector('.app-shell > .workspace');
      const groups = [...nav.querySelectorAll('.nav-group')].map(group => {
        const label = group.querySelector('.nav-label');
        const items = [...group.querySelectorAll('.nav-item')].map(el => {
          const rect = el.getBoundingClientRect();
          const text = el.querySelector('.nav-text');
          const notice = el.querySelector('.nav-notice');
          const beforeLeft = getComputedStyle(el, '::before').left;
          return {
            text: text.textContent,
            active: el.classList.contains('active'),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            textOverflow: text.scrollWidth - text.clientWidth,
            noticeOverflow: notice ? notice.scrollWidth - notice.clientWidth : 0,
            beforeLeft,
          };
        });
        return {
          label: label.textContent,
          labelWidth: Math.round(label.getBoundingClientRect().width),
          items,
        };
      });
      const inlineStyles = [...document.querySelectorAll('aside.sidebar [style]')].length;
      return {
        sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
        workspaceLeft: Math.round(workspace.getBoundingClientRect().left),
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        navOverflowX: nav.scrollWidth - nav.clientWidth,
        navScrollHeight: nav.scrollHeight,
        navClientHeight: nav.clientHeight,
        totalItems: nav.querySelectorAll('.nav-item').length,
        inlineStyles,
        groups,
      };
    });

    assert.equal(desktop.sidebarWidth, 264, '侧栏展开宽度应为 264px');
    assert.equal(desktop.workspaceLeft, 264, '工作区应紧接 264px 侧栏');
    assert.equal(desktop.pageOverflow, 0, '1280 视口下整页不应横向溢出');
    assert.equal(desktop.navOverflowX, 0, '侧栏导航内部不应横向溢出');
    assert.equal(desktop.totalItems, 31, '应渲染全部 31 个菜单项');
    assert.equal(desktop.inlineStyles, 0, '侧栏不应包含内联 style=');
    assert.ok(desktop.navScrollHeight <= desktop.navClientHeight, `1280×800 下全量 31 项两列应无需滚动：scrollHeight=${desktop.navScrollHeight}, clientHeight=${desktop.navClientHeight}`);
    assert.deepEqual(desktop.groups.find(g => g.label === '市场与机会')?.items.map(item => item.text), ['行情监控', '合约价差', '快讯', 'Var 标的筛选', '币种阶段研判']);

    // 验证多条目工作区呈两列排布（如交易中心 7 项、系统 5 项），研究室保留「历史回放」
    assert.deepEqual(desktop.groups.find(g => g.label === '研究室')?.items.map(item => item.text), ['历史回放']);
    const trading = desktop.groups.find(g => g.label === '交易中心');
    assert.ok(trading && trading.items.length === 7);
    assert.equal(trading.items[0].top, trading.items[1].top, '交易中心前两项应在同一行');
    assert.ok(trading.items[1].left > trading.items[0].right, '右列项应在左列项右侧且不重叠');
    assert.ok(trading.labelWidth > trading.items[0].width * 1.5, '分组标题应通栏跨越两列');

    // 验证右列激活项（日志是系统组第 2 项，位于右列）的激活条在元素左缘 0px，不侵入左列
    const system = desktop.groups.find(g => g.label === '系统');
    const activeLogs = system.items.find(i => i.active);
    assert.ok(activeLogs && activeLogs.text.includes('日志'));
    assert.equal(activeLogs.beforeLeft, '0px', '展开两列态下激活指示条应在当前项左缘内侧');
    assert.ok(activeLogs.left > system.items[0].right, '日志应在系统组右列');

    // 验证全量 27 项无横向截断（含设置页只读令牌到期提示换行后不横向溢出）
    for (const group of desktop.groups) {
      for (const item of group.items) {
        assert.ok(item.textOverflow <= 1, `菜单项「${item.text}」不应被横向截断（overflow=${item.textOverflow}）`);
        assert.ok(item.noticeOverflow <= 1, `菜单项「${item.text}」提示文字不应横向溢出（overflow=${item.noticeOverflow}）`);
      }
    }

    // 切换折叠态：切回 76px 单列图标栏
    await page.getByRole('button', { name: '收起侧栏' }).click();
    await page.waitForFunction(() => Math.round(document.querySelector('aside.sidebar').getBoundingClientRect().width) === 76);
    const collapsed = await page.evaluate(() => {
      const sidebar = document.querySelector('aside.sidebar');
      const workspace = document.querySelector('.app-shell > .workspace');
      const items = [...sidebar.querySelectorAll('.rail-item')];
      const lefts = new Set(items.map(el => Math.round(el.getBoundingClientRect().left)));
      const tops = items.map(el => Math.round(el.getBoundingClientRect().top));
      const active = sidebar.querySelector('.rail-item.active');
      const dot = sidebar.querySelector('.rail-item .nav-dot');
      return {
        sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
        workspaceLeft: Math.round(workspace.getBoundingClientRect().left),
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        uniqueLeftCount: lefts.size,
        strictlyDescending: tops.every((top, i) => i === 0 || top > tops[i - 1]),
        beforeLeft: getComputedStyle(active, '::before').left,
        dotVisible: Boolean(dot && dot.getBoundingClientRect().width > 0),
      };
    });
    assert.equal(collapsed.sidebarWidth, 76, '折叠后侧栏宽度应为 76px');
    assert.equal(collapsed.workspaceLeft, 76, '折叠后工作区应紧接 76px 侧栏');
    assert.equal(collapsed.pageOverflow, 0, '折叠态不应横向溢出');
    assert.equal(collapsed.uniqueLeftCount, 1, '折叠态所有图标应在同一单列对齐');
    assert.ok(collapsed.strictlyDescending, '折叠态图标应纵向逐行排列');
    assert.equal(collapsed.beforeLeft, '0px', '折叠单列态激活条应贴合侧栏左缘');
    assert.equal(collapsed.dotVisible, true, '折叠态存在令牌到期提示时应显示右上角圆点');

    // 展开恢复两列
    await page.getByRole('button', { name: '展开侧栏' }).click();
    await page.waitForFunction(() => Math.round(document.querySelector('aside.sidebar').getBoundingClientRect().width) === 264);
    const restoredWidth = await page.evaluate(() => Math.round(document.querySelector('aside.sidebar').getBoundingClientRect().width));
    assert.equal(restoredWidth, 264, '重新展开后应恢复 264px 宽两列侧栏');
  });

  test('工作区分组、标签关闭与前进后退只挂载当前页，关闭抽屉恢复焦点', async t => {
    const page = await openSidebarPage(t, viewport);
    const trading = page.getByRole('button', { name: '交易中心' });
    await trading.click();
    assert.equal(await page.locator('.module-drawer .nav-item:visible').count(), 7);
    await page.keyboard.press('Escape');
    assert.ok(await trading.evaluate(el => document.activeElement === el));
    await page.getByRole('button', { name: '打开全部模块' }).click();
    const nav = page.locator('.module-drawer');
    assert.equal(await nav.locator('.nav-item:visible').count(), 31);
    await nav.locator('[href="#/status"]').click();
    await page.locator('[data-status-health]').waitFor();
    const tabs = page.locator('.open-pages');
    assert.equal(await tabs.locator('a').count(), 2);
    assert.equal(await tabs.locator('[aria-current]').getAttribute('href'), '#/status');
    await tabs.locator('[href="#/logs"]').click();
    await page.locator('[data-status-health]').waitFor({ state: 'detached' });
    await page.goBack();
    await page.locator('[data-status-health]').waitFor();
    assert.equal(await tabs.locator('a').count(), 2);
    await tabs.getByRole('button', { name: '关闭标签 运行状态' }).click();
    await page.waitForURL('**/#/logs');
    await tabs.locator('[aria-current][href="#/logs"]').waitFor();
    assert.equal(await tabs.locator('a').count(), 1);
    assert.equal(await tabs.locator('button').count(), 0);
  });

  test('依赖巡检分开显示当前断线与采样空档，状态面板复用全局主机数据', async t => {
    const page = await openSidebarPage(t, viewport);
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5_000));
    const history = homeViews('nonempty', now).dependencyHistory();
    const host = {
      generatedAt: now, cpu: { usagePercent: 26, cores: 8, loadAverage: [] },
      memory: { totalBytes: 16 * 2 ** 30, availableBytes: 9 * 2 ** 30, usedBytes: 7 * 2 ** 30, usedPercent: 43.75, swap: null },
      disks: [{ id: 'data', label: '数据盘', usedPercent: 57 }], uptimeSeconds: 40_000,
      process: { rssBytes: 1024, heapUsedBytes: 800, uptimeSeconds: 3600, loopDelayMs: null },
      connections: [
        { id: 'market', label: '行情服务', state: 'down', detail: '无法连接' },
        { id: 'perpetual', label: '永续行情', state: 'ok', detail: '已连接' },
        { id: 'heartbeat', label: '心跳', state: 'ok', detail: '已连接' },
      ],
    };
    let hostReads = 0;
    await page.route('**/api/host', route => { hostReads++; return json(route, host); });
    await page.route('**/api/dependencies/history?*', route => json(route, history));
    await openStatusWithPausedClock(page, page.url().split('#')[0] + '?status-test=1#/status');
    await page.locator('.incident-bands').waitFor();
    assert.equal(hostReads, 1);
    assert.equal(await page.locator('.incident-series').count(), 2);
    assert.match(await page.locator('.status-incident').innerText(), /行情服务 无法连接/);
    assert.equal(await page.locator('.incident-series').first().locator('.unknown').count(), 58);
    assert.equal(await page.locator('.incident-line .down').innerText(), '断开');
    assert.equal(await page.getByRole('progressbar', { name: 'CPU' }).getAttribute('value'), '26');
    const resources = page.locator('.status-host'), historyPanel = page.locator('[data-dep-history]');
    assert.ok((await resources.boundingBox()).x > (await historyPanel.boundingBox()).x);
    await page.setViewportSize(mobile);
    assert.ok((await resources.boundingBox()).y > (await historyPanel.boundingBox()).y);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

    const failure = await nextRequest(page, '**/api/host');
    await page.clock.fastForward(3_100);
    await json(await failure.taken, { error: '暂不可用' }, 503);
    await resources.getByText('数据未更新').waitFor();
    const retry = await nextRequest(page, '**/api/host');
    await page.clock.fastForward(3_100);
    const held = await retry.taken;
    assert.equal(await page.locator('.incident-key b').innerText(), '上次连线');
    assert.match(await page.locator('.status-incident').innerText(), /上次读取/);
    assert.match(await resources.innerText(), /数据未更新/);
    assert.match(await page.locator('.topbar-right .host-status summary').getAttribute('aria-label'), /上次/);
    assert.match(await page.locator('.topbar-right .connection-status:not(.host-status,.service-status) summary').innerText(), /检测中|无法连接/);
    await json(held, { ...host, connections: [{ id: 'market', label: '行情服务', state: 'ok', detail: '已恢复' }] });
    await page.locator('.incident-key').getByText('当前连线').waitFor();
    assert.equal(await page.locator('.status-incident').count(), 0);
    assert.equal(await resources.getByText('数据未更新').count(), 0);
  });

  test('依赖巡检重启前的色带不受明细分页影响，切换时间和场所时重新汇总', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-dependency-bands-'));
    const end = Date.parse('2026-12-25T18:15:00+08:00');
    let now = end - 86_400_000;
    const open = () => openDependencyHistory({ file: join(dir, 'history.sqlite'), now: () => now });
    let history = open();
    t.after(() => { history.close(); rmSync(dir, { recursive: true, force: true }); });
    const blip = (venue, at) => {
      const key = 'feed:' + venue;
      history.recorder.problem(key, '永续行情断流', venue, '数据过期', at, at);
      history.recorder.healthy(key, at + 10_000);
      history.recorder.closed(key, at + 10_000, 'handoff');
    };
    blip('binance', now + 60_000);
    for (let i = 0; i < 49; i++) blip('lighter', end - (17 - Math.floor(i / 3)) * 3_600_000 - (i % 3) * 30_000);
    now = end - 1_351_000;
    history.recorder.flush(now);
    history.close();
    now += 3000;
    history = open();
    blip('lighter', end - 1_045_000);
    history.recorder.flush(end - 4000);
    now = end;
    const page = await openSidebarPage(t, viewport, { views: { dependencyHistory: query => history.query(query) } });
    const connections = [['market', '行情服务'], ['dex', 'DEX 价差服务'], ['control', '页面控制面'], ['perpetual', '永续行情']]
      .map(([id, label]) => ({ id, label, state: 'ok', detail: '正常' }));
    await page.route('**/api/host', route => json(route, {
      generatedAt: now, cpu: { usagePercent: 21, cores: 8, loadAverage: [] },
      memory: { usedPercent: 40, availableBytes: 6 * 2 ** 30, totalBytes: 10 * 2 ** 30, usedBytes: 4 * 2 ** 30, swap: null },
      disks: [{ id: 'data', label: '数据盘', usedPercent: 57 }], uptimeSeconds: 40_000,
      process: { rssBytes: 240 * 2 ** 20, heapUsedBytes: 2 ** 27, uptimeSeconds: 1348, loopDelayMs: null }, connections,
    }));
    await page.goto(page.url().split('#')[0] + '?bands=1#/status');
    const panel = page.locator('[data-dep-history]'), series = panel.locator('.incident-series');
    await panel.locator('[data-dep-event]').nth(49).waitFor();
    await series.nth(3).waitFor();
    assert.equal(await panel.locator('[data-dep-event]').count(), 50);
    assert.equal(await series.first().locator('.clear').count(), 59);
    assert.equal(await series.first().locator('i:last-child.unknown').count(), 1);
    assert.equal(await series.last().locator('i:first-child.incident').count(), 1, '第 51 条事件尚未翻到');
    assert.equal(await series.last().locator('i:last-child.mixed').count(), 1);
    assert.equal(await panel.locator('.incident-line .ok').count(), 4);
    const capture = async () => {
      if (process.env.DEPENDENCY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.DEPENDENCY_SCREENSHOT_DIR, `history-${page.viewportSize().width}.png`) });
    };
    await capture();
    const before = await series.last().innerHTML();
    await panel.getByRole('button', { name: '加载更早的记录' }).click();
    await panel.locator('[data-dep-event]').nth(50).waitFor();
    assert.equal(await series.last().innerHTML(), before);
    await page.setViewportSize(mobile);
    await panel.locator('h2').scrollIntoViewIfNeeded();
    await capture();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    await panel.getByRole('combobox').selectOption('feed:lighter');
    await panel.getByRole('img', { name: /^lighter，/ }).waitFor();
    assert.equal(await series.count(), 1);
    assert.equal(await series.first().locator('i:first-child.clear').count(), 1);
    await panel.getByRole('button', { name: '1 小时', exact: true }).click();
    await panel.getByText(/每格 1 分钟/).waitFor();
    assert.equal(await series.first().locator('.unknown').count(), 1);
    assert.deepEqual(await series.first().locator('i').evaluateAll(cells => cells.flatMap((cell, i) => cell.className === 'incident' ? [i] : [])),
      [0, 42], '保留 17:15:00 窗口起点和 17:57:35 的两次断流');
    assert.equal(await series.first().locator('i:last-child.clear').count(), 1);
  });

  test('依赖巡检首页已更新但较早明细刷新失败时标明旧结果，再次刷新后清除', async t => {
    let now = Date.now() - 86_400_000;
    const history = openDependencyHistory({ file: ':memory:', now: () => now });
    t.after(() => history.close());
    const r = history.recorder;
    r.problem('market', '行情服务断开', 'market', '超时', now, now);
    for (let i = 1; i <= 50; i++) {
      const at = now + 3_600_000 + i * 60_000;
      r.problem('feed:lighter', '永续行情断流', 'lighter', '断流', at, at);
      r.healthy('feed:lighter', at + 1000);
      r.closed('feed:lighter', at + 1000, 'handoff');
    }
    now += 86_400_000;
    r.problem('market', '行情服务断开', 'market', '超时', now, now);
    r.flush(now);
    const page = await openSidebarPage(t, viewport, { views: { dependencyHistory: query => history.query(query) } });
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 5000));
    await page.route('**/api/host', route => json(route, {
      generatedAt: now, cpu: { usagePercent: 21, cores: 8, loadAverage: [] }, memory: { usedPercent: 40 }, disks: [],
      uptimeSeconds: 40_000, process: { rssBytes: 1024, uptimeSeconds: 3600 },
      connections: [{ id: 'market', label: '行情服务', state: 'ok', detail: '正常' }],
    }));
    await openStatusWithPausedClock(page, page.url().split('#')[0] + '?older=1#/status');
    const panel = page.locator('[data-dep-history]');
    await panel.getByRole('button', { name: '加载更早的记录' }).click();
    const market = panel.locator('[data-dep-event]').filter({ hasText: '行情服务断开' });
    await market.getByText('未恢复（持续中）').waitFor();
    r.healthy('market', now + 1000);
    r.closed('market', now + 1000, 'handoff');
    now += 30 * 60_000;
    r.flush(now);
    const olderUrl = '**/api/dependencies/history?*before=*';
    await page.route(olderUrl, route => json(route, { error: '暂不可用' }, 503), { times: 1 });
    const failure = page.waitForResponse(olderUrl);
    await page.clock.fastForward(10_500);
    assert.equal((await failure).status(), 503);
    const stale = panel.getByText(/较早的明细尚未更新/);
    await stale.waitFor();
    assert.match(await market.innerText(), /未恢复/);
    assert.equal(await panel.locator('.incident-series i:last-child.clear').count(), 1);
    now += 10_000;
    r.flush(now);
    await page.clock.fastForward(10_500);
    await market.getByText('已恢复', { exact: true }).waitFor();
    await stale.waitFor({ state: 'detached' });
  });

  test('移动端 390×844 与窄桌面 800×600：抽屉两列展示无溢出且 Esc 可关闭', async t => {
    const mPage = await openSidebarPage(t, mobile);
    const closedOverflow = await mPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.equal(closedOverflow, 0, '390 移动端关闭抽屉时不应横向溢出');

    await mPage.getByRole('button', { name: '打开导航' }).click();
    await mPage.waitForFunction(() => Math.abs(document.querySelector('aside.sidebar').getBoundingClientRect().left) < 0.5);
    const drawer = await mPage.evaluate(() => {
      const sidebar = document.querySelector('aside.sidebar');
      const nav = sidebar.querySelector('nav');
      const systemItems = [...nav.querySelectorAll('.nav-group')].at(-1).querySelectorAll('.nav-item');
      const r0 = systemItems[0].getBoundingClientRect();
      const r1 = systemItems[1].getBoundingClientRect();
      return {
        open: sidebar.classList.contains('open'),
        left: Math.round(sidebar.getBoundingClientRect().left) || 0,
        width: Math.round(sidebar.getBoundingClientRect().width),
        navOverflowX: nav.scrollWidth - nav.clientWidth,
        sameRow: Math.round(r0.top) === Math.round(r1.top),
        rightOfFirst: r1.left > r0.right,
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.equal(drawer.open, true);
    assert.equal(drawer.left, 0, '移动抽屉滑入完成后左缘应对齐视口 0px');
    assert.ok(drawer.width <= 264 && drawer.width <= 390 - 48, `移动抽屉宽度应留出遮罩区：${drawer.width}`);
    assert.equal(drawer.navOverflowX, 0, '移动抽屉导航不应横向溢出');
    assert.ok(drawer.sameRow && drawer.rightOfFirst, '移动抽屉内也应为两列布局');
    assert.equal(drawer.pageOverflow, 0, '390 打开抽屉时整页不应横向溢出');

    await mPage.keyboard.press('Escape');
    const reopened = await mPage.evaluate(() => ({
      open: document.querySelector('aside.sidebar').classList.contains('open'),
      focusedLabel: document.activeElement?.getAttribute('aria-label'),
    }));
    assert.equal(reopened.open, false, '按 Esc 应关闭移动抽屉');
    assert.equal(reopened.focusedLabel, '打开导航', '关闭后焦点应回到导航按钮');

    await mPage.locator('.mobile-quick').getByRole('button', { name: '交易' }).click();
    assert.equal(await mPage.locator('.sidebar.open nav .nav-item:visible').count(), 7);
    assert.equal(await mPage.locator('.sidebar-toggle:visible').count(), 0);
    await mPage.getByRole('button', { name: '全部模块', exact: true }).click();
    assert.equal(await mPage.locator('.sidebar.open nav .nav-item:visible').count(), 31);

    // 窄桌面 800×600：常驻两列侧栏且出现纵向滚动条时，整页与导航项均不横向溢出或截断
    const narrowPage = await openSidebarPage(t, { width: 800, height: 600 });
    await narrowPage.getByRole('button', { name: '展开侧栏' }).click();
    await narrowPage.waitForFunction(() => document.querySelector('aside.sidebar').offsetWidth === 264);
    const narrow = await narrowPage.evaluate(() => {
      const nav = document.querySelector('aside.sidebar nav');
      const maxTextOverflow = Math.max(...[...nav.querySelectorAll('.nav-text')].map(el => el.scrollWidth - el.clientWidth));
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        navOverflowX: nav.scrollWidth - nav.clientWidth,
        maxTextOverflow,
      };
    });
    assert.equal(narrow.pageOverflow, 0, '800×600 窄桌面下不应横向溢出');
    assert.equal(narrow.navOverflowX, 0, '800×600 有纵向滚动条时侧栏内部不应横向溢出');
    assert.ok(narrow.maxTextOverflow <= 1, `800×600 有纵向滚动条时菜单项不应截断（maxOverflow=${narrow.maxTextOverflow}）`);
  });
});
