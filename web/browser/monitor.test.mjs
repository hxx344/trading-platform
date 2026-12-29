import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { shellMarkets } from '../../src/shell-view.ts';
import { freeze, hash, json, lateReply, launchBrowser, nextRequest, openPage, serve, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());
const control = (revision, enabled = true) => ({ enabled, revision, error: null });
const labels = { anthropic: 'Anthropic', oil: '原油', goldoil: '金油比', hynix: '海力士', perpetual: '合约价差' };
const shellPath = '**/api/shell', statePath = '**/api/monitor/state';
const full = controls => ({ markets: Object.keys(controls), controls, anthropic: { shares: { outstanding: 100, diluted: 110 } } });
function quote(mark) {
  const leg = (coin, markPx) => ({ coin, markPx, fundingRate: null, fundingIntervalHours: null, nextFundingAt: null });
  return { source: 'Binance', currency: 'USDT', fetchedAt: '2026-11-13T08:14:59Z', staleAfterMs: 60_000,
    status: 'live', brent: leg('BZUSDT', mark), wti: leg('CLUSDT', 80) };
}

async function monitor(t, initial = { oil: control(1) }, news = false) {
  const site = await serve(t);
  const page = await openPage(t, browser, site);
  await freeze(page);
  const model = { scopes: initial, controls: initial, news, mark: 91.11 };
  const calls = [];
  page.on('request', req => calls.push(new URL(req.url()).pathname));
  await page.route(shellPath, route => json(route, { transport: 'simulated', generation: 1, retired: false, modules: { news: model.news }, monitor: model.scopes }));
  await page.route(statePath, route => json(route, full(model.controls)));
  await page.route('**/api/monitor/oil/quote', route => json(route, quote(model.mark)));
  await page.route('**/api/monitor/oil/alerts', route => json(route, { market: 'oil', revision: 1, config: { enabled: false, rules: [] },
    robotConfigured: false, checkedAt: null, lastValidAt: null, values: null, error: null, notice: null, history: [] }));
  await page.goto(site.origin + '/#/monitor');
  async function tick(path, ms) {
    const reply = page.waitForResponse(res => new URL(res.url()).pathname === path);
    await page.clock.fastForward(ms);
    await reply;
    await page.clock.runFor(40);
  }
  const checking = page.getByText('正在核对行情开关…', { exact: true });
  const mark = page.locator('.metric').filter({ hasText: 'BZUSDT' }).locator('.metric-value');
  return { page, model, calls, tick, checking, mark };
}

describe('monitor', { concurrency: 2 }, () => {
  for (const width of [1280, 390]) test(`原油和海力士的图表口径分开保存 ${width}`, async t => {
    const { page } = await monitor(t, { oil: control(1), hynix: control(1) });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    const charts = page.getByRole('region', { name: '历史价差图表' });
    const modes = charts.getByRole('group', { name: '图表指标' }).getByRole('button');
    const oil = page.getByRole('tab', { name: '原油', exact: true });
    const hynix = page.getByRole('tab', { name: '海力士', exact: true });
    await oil.click();
    await modes.last().click();
    await charts.getByRole('button', { name: '1 月', exact: true }).click();
    await hynix.click();
    assert.equal(await modes.first().getAttribute('aria-pressed'), 'true');
    await modes.nth(1).click();
    await oil.click();
    assert.equal(await modes.last().getAttribute('aria-pressed'), 'true');
    await page.reload();
    await oil.click();
    assert.equal(await modes.last().getAttribute('aria-pressed'), 'true');
    await hynix.click();
    assert.equal(await modes.nth(1).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tp.filters.monitor.oil.v1')).requestedRange), 30);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tp.filters.monitor.hynix.v1')).requestedRange), null);
  });

test('#67 完整行情或导航先换代都卸载旧报价；旧写确认和旧报价迟到', async t => {
  const { page, model, tick, checking, mark } = await monitor(t);
  await visibleText(mark, /91\.11/);
  await tick('/api/shell', 55_000);
  const pending = await nextRequest(page, '**/api/monitor/oil/control');
  await page.getByRole('switch').click();
  const oldWrite = await pending.taken;
  const pendingQuote = await nextRequest(page, '**/api/monitor/oil/quote');
  await page.getByRole('button', { name: '刷新行情', exact: true }).click();
  const oldQuote = await pendingQuote.taken;
  model.controls = { oil: control(3) };
  await tick('/api/monitor/state', 5_100);
  await checking.waitFor();
  assert.equal(await mark.count(), 0);
  model.scopes = model.controls;
  model.mark = 93.33;
  await tick('/api/shell', 2000);
  await visibleText(mark, /93\.33/);
  await lateReply(oldQuote, quote(91.11));
  const nextShell = await nextRequest(page, shellPath), nextFull = await nextRequest(page, statePath);
  await json(oldWrite, control(2, false));
  const [shell, state] = await Promise.all([nextShell.taken, nextFull.taken]);
  assert.ok(await page.getByRole('switch', { checked: true }).isVisible());
  await visibleText(mark, /93\.33/);
  await shell.fallback();
  await state.fallback();

  model.scopes = { oil: control(4) };
  await tick('/api/shell', 2000);
  await checking.waitFor();
  assert.equal(await mark.count(), 0);
  model.controls = model.scopes; model.mark = 94.44;
  await tick('/api/monitor/state', 60_000);
  await visibleText(mark, /94\.44/);
});

test('#67 修改另一市场保留告警草稿；一处写确认不能确认另一市场', async t => {
  const { page, model, tick, checking } = await monitor(t, { oil: control(1), hynix: control(1, false) });
  const alerts = page.locator('[data-alert-monitor="oil"]');
  const expand = alerts.getByRole('button', { name: /飞书告警梯度/ });
  await expand.click();
  await alerts.getByRole('button', { name: '添加梯度' }).click();
  const field = alerts.getByLabel('档位名称');
  await field.fill('尚未保存 123');
  model.scopes = { ...model.scopes, hynix: control(2) };
  await tick('/api/shell', 2000);
  assert.equal(await expand.getAttribute('aria-expanded'), 'true');
  assert.equal(await field.inputValue(), '尚未保存 123');

  const held = await nextRequest(page, '**/api/monitor/oil/control');
  await page.getByRole('switch').click();
  const response = await held.taken;
  await page.getByRole('tab', { name: '海力士' }).click();
  await checking.waitFor();
  const nextShell = await nextRequest(page, shellPath), nextFull = await nextRequest(page, statePath);
  await json(response, control(2, false));
  const [shell, state] = await Promise.all([nextShell.taken, nextFull.taken]);
  assert.ok(await checking.isVisible());
  assert.equal(await page.getByRole('switch').count(), 0);
  model.scopes = model.controls = { oil: control(2, false), hynix: control(2) };
  await shell.fallback();
  await state.fallback();
  await page.getByRole('switch', { name: '海力士运行监控', checked: true }).waitFor();
});

test('#67 市场整体替换、失败重试、空市场与异动选择、401 后重新读取及离页停读', async t => {
  const { page, model, tick, checking, calls, mark } = await monitor(t);
  await visibleText(mark, /91\.11/);
  model.scopes = { hynix: control(1, false) };
  await page.route(statePath, route => json(route, { message: '替身状态暂不可用' }, 503), { times: 1 });
  await tick('/api/shell', 2000);
  await page.getByText('行情开关状态待核对').waitFor();
  assert.equal(await mark.count(), 0);
  model.controls = model.scopes;
  await page.getByRole('button', { name: '重新读取' }).click();
  await page.getByText(/海力士监控已关闭/).waitFor();
  model.scopes = model.controls = {};
  await tick('/api/shell', 2000);
  await page.getByText('本服务没有启用行情监控').waitFor();
  model.news = true;
  await tick('/api/shell', 2000);
  await page.locator('[data-monitor="moves"]').waitFor();
  model.scopes = model.controls = { oil: control(3) };
  await tick('/api/shell', 2000);
  await page.getByRole('tab', { name: '异动行情' }).click();
  model.scopes = { hynix: control(2) };
  await tick('/api/shell', 2000);
  assert.ok(await page.locator('[data-monitor="moves"]').isVisible());
  assert.ok(!await checking.isVisible());

  model.news = false; model.scopes = model.controls = { oil: control(4) }; model.mark = 92.22;
  await tick('/api/shell', 2000);
  await visibleText(mark, /92\.22/);
  await page.route(shellPath, route => json(route, { message: '替身登录过期' }, 401), { times: 1 });
  await tick('/api/shell', 2000);
  await page.getByText(/会话已失效，请刷新页面重新登录/).waitFor();
  assert.equal(await mark.count(), 0);
  model.mark = 95.55;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await visibleText(mark, /95\.55/);
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const count = calls.filter(path => path.startsWith('/api/monitor/')).length;
  await tick('/api/shell', 65_000);
  assert.equal(calls.filter(path => path.startsWith('/api/monitor/')).length, count);
});

test('#67 注册表每个市场的开关只有在完整状态与导航代次一致时才可用；合约价差在独立 #/perpetual 核对', async t => {
  const controls = Object.fromEntries(shellMarkets.map(market => [market, control(1, false)]));
  const { page, model, tick, checking } = await monitor(t, controls);
  const monitorOnly = shellMarkets.filter(market => market !== 'perpetual');
  assert.equal(await page.getByRole('tab', { name: '合约价差', exact: true }).count(), 0);
  for (const market of monitorOnly) {
    await page.getByRole('tab', { name: labels[market], exact: true }).click();
    await page.getByRole('switch', { checked: false }).waitFor();
    model.controls = { ...model.scopes, [market]: control(2, false) };
    await tick('/api/monitor/state', 60_000);
    await checking.waitFor();
    assert.equal(await page.getByRole('switch').count(), 0, market);
    model.scopes = model.controls;
    await tick('/api/shell', 2_000);
    await page.getByRole('switch', { checked: false }).waitFor();
  }
  await hash(page, '/perpetual');
  await page.getByRole('switch', { name: '合约价差运行监控', checked: false }).waitFor();
  model.controls = { ...model.scopes, perpetual: control(2, false) };
  await tick('/api/monitor/state', 60_000);
  await checking.waitFor();
  assert.equal(await page.getByRole('switch').count(), 0, 'perpetual');
  model.scopes = model.controls;
  await tick('/api/shell', 2_000);
  await page.getByRole('switch', { name: '合约价差运行监控', checked: false }).waitFor();
});

test('旧 localStorage 存 perpetual 回退首市场；仅启永续时隐藏行情监控并给出空态引导', async t => {
  const { page, model, tick, checking } = await monitor(t, { oil: control(1), perpetual: control(1, false) });
  await page.evaluate(() => localStorage.setItem('monitor:market:v1', 'perpetual'));
  await page.reload();
  await page.locator('[data-monitor="oil"]').waitFor();
  assert.equal(await page.getByRole('tab', { name: '合约价差', exact: true }).count(), 0);

  model.scopes = model.controls = { perpetual: control(2, false) };
  await tick('/api/shell', 2_000);
  await page.getByText('本服务未启用其他行情监控').waitFor();
  assert.equal(await checking.count(), 0);
  await page.getByRole('link', { name: '打开合约价差' }).click();
  await page.waitForURL('**/#/perpetual');
  await page.getByRole('switch', { name: '合约价差运行监控', checked: false }).waitFor();
});
});
