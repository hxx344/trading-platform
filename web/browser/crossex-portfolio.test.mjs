import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { hash, launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { desk, cxDepth, cxView, cxDismiss, cxRecord, layout, tradingSite } from './crossex-fixture.mjs';

const [binance, okx] = PAIR_PRESETS;

test('CrossEx 首次连接与单组任务均用工作台，单组执行时不能另选组合或换空腿', { timeout: 35000 }, async t => {
  const { site, service, orders } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const board = page.locator('.cx-workbench');
  const button = name => board.getByRole('button', { name, exact: true });
  const writes = [];
  page.on('request', req => { if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url()); });
  await page.goto(site.origin + '/#/crossex/detail');
  await button('连接账户').click();
  await board.getByText('连接专用 Gate CrossEx 账户').waitFor();
  assert.equal(await button('组合管理').count(), 0);
  assert.equal(await button('急停').count(), 0);
  await cxDismiss(page);
  await button('切换组合').click();
  await board.getByRole('region', { name: '预设组合' }).waitFor();
  assert.ok(await button('自选双腿合约').isEnabled());
  await cxDismiss(page);
  await service.command('setup', {
    confirm: true, requestId: 'single-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const { previewId } = await service.preview({ action: 'open', short: 'BINANCE', pair: binance, qty: '20', slice: '10',
    intervalSec: 17, spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25',
    shortLeverage: '20', feeBps: '3.5', dividend: '0' }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'single-start', previewId, portfolioKey: pairKey(binance) }, 'fixture');
  await page.route('**/api/crossex/state?*', async route => {
    const data = await (await route.fetch()).json();
    delete data.portfolio;
    await route.fulfill({ json: data });
  });
  await page.reload();
  for (const size of [mobile, viewport]) {
    await page.setViewportSize(size);
    await cxView(page, '任务');
    await button('暂停任务').waitFor();
    assert.equal(await button('全部急停').count(), 0);
    if (size === mobile) await button('切换组合').click();
    assert.ok(await button('新建组合').isDisabled());
    assert.ok(await button('自选双腿合约').isDisabled());
    if (size === mobile) await cxDismiss(page);
    await cxView(page, '委托');
    assert.ok(await board.locator('.cx-ticket').getByRole('button', { name: 'OKX', exact: true }).isDisabled());
    await layout(page, 'single-job-' + size.width);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 旧书签、模块首页和双腿直达共用工作台，已有 OKX 任务不会覆盖带入的 Binance 组合', { timeout: 35000 }, async t => {
  const { page, service, openWorkbench, orders } = await desk(t);
  const plan = { action: 'open', short: 'OKX', pair: okx, qty: '20', slice: '10', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '3.5', dividend: '0' };
  const { previewId } = await service.preview(plan, 'fixture');
  await service.command('start', { confirm: true, requestId: 'other-task', previewId, portfolioKey: pairKey(okx) }, 'fixture');
  const writes = [];
  page.on('request', req => { if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url()); });
  const items = [binance.legA, binance.legB].map(({ venue, symbol }) => ({ venue, symbol, base: 'KORU', quote: 'USDT' }));
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  const board = page.locator('.cx-workbench');
  const title = board.locator('.cxw-title');
  await openWorkbench();
  const home = page.url().split('#')[0] + '#/crossex';
  const direct = home + '/' + items.map(item => item.symbol).join('/');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await page.goto(home);
    await title.getByText('OKX', { exact: true }).waitFor();
    await page.goto(direct);
    await title.getByText('Binance', { exact: true }).waitFor();
    await board.locator('.cx-ticket').getByRole('button', { name: 'Binance', pressed: true }).waitFor();
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
    assert.equal(await board.locator('.cxw-active').count(), 0);
    await layout(page, 'import-' + size.width);
    await page.goto(home + '/detail');
    await title.getByText('OKX', { exact: true }).waitFor();
    await cxView(page, '任务');
    await board.getByRole('button', { name: '暂停任务', exact: true }).waitFor();
    assert.equal(await page.locator('.cx-route, .cx-detail-panels').count(), 0);
    assert.equal(await page.getByRole('button', { name: '详细面板' }).count(), 0);
    await layout(page, 'legacy-bookmark-' + size.width);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

async function tabDesk(t, held) {
  const { site, page, button, orders } = await desk(t);
  const writes = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/')) writes.push(path);
  });
  const items = [binance.legA, binance.legB].map(({ venue, symbol }) => ({ venue, symbol, base: 'KORU', quote: 'USDT' }));
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const pair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    s.activePair = pair;
    s.portfolio.pairs = [binance, okx].map(p => ({
      key: pairKey(p), pair: p, saved: true, revision: 1,
      ownedA: held && p === okx ? '2' : '0', ownedB: held && p === okx ? '-2' : '0',
      reservedUsd: '0', exposureUsd: null, pnlUsd: null, job: null, adl: false, rebalance: false,
      pending: false, residual: false, spreadBps: null, at: null, notice: null,
    }));
    if (held && pairKey(pair) === pairKey(okx)) {
      s.ownedPair = pair;
      s.owned = { GATE: '2', BINANCE: '0', OKX: '-2' };
      if (s.account) s.account.positions = s.owned;
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const tab = page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true });
  const current = async name => {
    const legs = board.locator('.cxw-title .cxw-venues > span');
    await legs.nth(0).filter({ hasText: 'Gate' }).getByText('多', { exact: true }).waitFor();
    await legs.nth(1).filter({ hasText: name }).getByText('空', { exact: true }).waitFor();
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
    await board.locator('.cxw-items article[data-selected=true]').getByText(name, { exact: true }).waitFor();
    await cxView(page, '委托');
    await board.locator('.cx-ticket').getByRole('button', { name, exact: true, pressed: true }).waitFor();
    assert.equal(await tab.count(), 1);
  };
  const leave = async () => {
    await hash(page, '#/logs');
    await board.waitFor({ state: 'detached' });
    await page.locator('.open-pages').getByRole('link', { name: '日志', exact: true, current: 'page' }).waitFor();
  };
  const choose = name => board.locator('.cxw-items').getByRole('button', { name: new RegExp('^查看 .*' + name) }).click();
  return { page, site, button, current, choose, leave, tab, writes, orders };
}

test('P1-UI1 CrossEx 旧书签从持仓与任务选组即时换腿，返回页签不复用上次跳转目标', async t => {
  const { page, site, button, current, choose, leave, tab, writes, orders } = await tabDesk(t, true);
  await page.goto(site.origin + '/#/crossex/detail');
  await current('Binance');
  await button('持仓与任务').click();
  const dialog = page.getByRole('dialog', { name: '持仓、任务与记录' });
  await dialog.getByRole('button', { name: /查看CrossEx组合 .*OKX/ }).click();
  await dialog.waitFor({ state: 'detached' });
  await current('OKX');
  await leave();
  await tab.click();
  await current('OKX');
  await choose('Binance');
  await current('Binance');
  await leave();
  await tab.click();
  await current('Binance');
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('P2-B1 CrossEx 带参后选组按页签恢复所选腿和开仓金额，显式带入按链接重新选腿', async t => {
  const { page, site, current, choose, leave, tab, writes, orders } = await tabDesk(t, false);
  const direct = '#/crossex/' + binance.legA.symbol + '/' + binance.legB.symbol;
  await page.goto(site.origin + '/' + direct);
  await current('Binance');
  const amount = page.getByLabel('每腿参考金额');
  await amount.fill('1230');
  await choose('OKX');
  await current('OKX');
  assert.equal(await amount.inputValue(), '');
  await amount.fill('2470');
  await leave();
  await tab.click();
  await current('OKX');
  assert.equal(await amount.inputValue(), '2470');
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await leave();
  await hash(page, direct);
  await current('Binance');
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 三栏工作台通过原确认流程暂停、续跑与停止，空仓后切到历史不重新发单', { timeout: 35000 }, async t => {
  const { page, service, openWorkbench, confirm, orders } = await desk(t);
  const plan = { action: 'open', short: 'OKX', pair: okx, qty: '20', slice: '10', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '3.5', dividend: '0' };
  const { previewId } = await service.preview(plan, 'fixture');
  const portfolioKey = pairKey(okx);
  await service.command('start', { confirm: true, requestId: 'board-setup', previewId, portfolioKey }, 'fixture');
  const id = (await service.state('OKX', 'fixture', { pair: okx })).job.id;
  const writes = [];
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.postDataJSON()); });
  await openWorkbench();
  const board = page.locator('.cx-workbench');
  const button = name => board.getByRole('button', { name, exact: true });
  await board.locator('.cxw-title').getByText('OKX').waitFor();
  await button('暂停任务').click();
  await confirm('确认暂停');
  await button('继续执行').click();
  await confirm('取消');
  assert.equal(writes.length, 1);
  await button('修改参数').click();
  await page.locator('.cx-progress').getByRole('button', { name: '取消修改' }).click();
  await board.locator('.cxw-task-details > summary').click();
  await button('继续执行').click();
  await confirm('确认继续实盘');
  await button('暂停任务').waitFor();
  await button('停止任务').click();
  await confirm('确认停止任务');
  await board.locator('.cxw-list').getByText('暂无当前组合').waitFor();
  assert.equal(await board.locator('.cxw-active').count(), 0);
  await button('历史组合').click();
  await board.getByRole('button', { name: /OKX/ }).click();
  await board.locator('.cxw-income').waitFor();
  assert.deepEqual(writes.map(w => w.action), ['pause', 'resume', 'stop']);
  assert.ok(writes.every(w => w.jobId === id && w.portfolioKey === portfolioKey && w.requestId));
  assert.deepEqual(orders, []);
});

test('CrossEx 手机委托预览和取消不发单，切页保留草稿，切组合撤下旧预览', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button, orders, confirm } = await desk(t);
  const writes = [];
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await page.setViewportSize(mobile);
  await openWorkbench();
  const board = page.locator('.cx-workbench');
  await board.locator('.cxh-legend').waitFor();
  await button('委托').click();
  const ticket = board.locator('.cx-ticket');
  const limit = ticket.getByLabel('每批上限');
  await limit.fill('1518');
  await button('风险').click();
  await button('委托').click();
  assert.equal(await limit.inputValue(), '1518');
  await button('预览实盘开仓').click();
  await button('确认实盘计划').click();
  await confirm('取消');
  await ticket.locator('.cx-preview').waitFor();
  await ticket.getByRole('button', { name: 'OKX', exact: true }).click();
  await board.locator('.cxw-title').getByText('OKX').waitFor();
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  await button('总览').click();
  await board.locator('.cxh-legend').getByText(/OKX 空/).waitFor();
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 切换工作台区域保留撤盘证据，较旧的单腿回退不能恢复同步价差', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button, books, orders } = await desk(t);
  await page.setViewportSize(mobile);
  let streams = 0;
  page.on('request', r => { if (r.url().includes('/api/crossex/books?')) streams++; });
  const firstStream = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.ok());
  let market;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    market ??= state.market;
    state.market = market;
    await route.fulfill({ json: state });
  });
  await Promise.all([firstStream, openWorkbench()]);
  const tape = page.locator('.cxw-tape');
  const spread = page.locator('.cxw-spread strong').first();
  const tick = (at, price) => ({ at, bids: [[price, '10']], asks: [[String(Number(price) + 0.01), '10']] });
  const push = (gate, hedge) => books.push('BINANCE', { gate, hedge, rpi: null });
  await tape.getByText('同步', { exact: true }).waitFor();
  const at = Date.now() + 100;
  push(tick(at, '11'), tick(at, '11.1'));
  await tape.getByText('11.01', { exact: true }).waitFor();
  push(null, tick(at + 10, '11.1'));
  await tape.getByText('待刷新').waitFor();
  assert.equal(await spread.innerText(), '—');
  push(tick(at + 20, '11'), tick(at + 20, '11.1'));
  await tape.getByText('同步', { exact: true }).waitFor();
  push({ at: at + 30, bids: [], asks: [] }, tick(at + 30, '11.1'));
  await tape.getByText('待刷新').waitFor();
  await cxDepth(page);
  await page.locator('.cx-depth').getByText('深度无效', { exact: false }).first().waitFor();
  await cxView(page, '总览');
  await tape.getByText('待刷新').waitFor();
  assert.equal(await spread.innerText(), '—');
  assert.equal(streams, 1);
  push(tick(at + 40, '11'), tick(at + 40, '11.1'));
  await tape.getByText('同步', { exact: true }).waitFor();
  assert.match(await spread.innerText(), /bp/);
  assert.equal(orders.length, 0);
});

test('CrossEx 挂单仅展示当前组合的账户投影，过期时同步隐藏角标、挂单和空态', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button } = await desk(t);
  let old = false, empty = false;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    state.account.at = state.now - (old ? 7000 : 200);
    state.account.openOrders = empty ? [] : [{ at: state.now, id: 'known-gate', text: 'test-open',
      venue: 'GATE', side: 'BUY', qty: '5', price: '12', filled: '0', status: 'OPEN' }];
    await route.fulfill({ json: state });
  });
  await openWorkbench();
  const records = page.locator('.cxw-records');
  const tab = records.getByRole('button', { name: /当前挂单/ });
  await tab.click();
  await records.getByText(/本组视图.*已排除其他组合已核实挂单/).waitFor();
  await records.getByText(/known-gate/).waitFor();
  assert.doesNotMatch(await records.innerText(), /全账户/);
  assert.match(await tab.innerText(), /1/);
  old = true;
  await button('刷新').click();
  await records.getByText('挂单快照待刷新').waitFor();
  assert.doesNotMatch(await records.innerText(), /known-gate|暂无委托记录/);
  assert.doesNotMatch(await tab.innerText(), /1/);
  empty = true;
  await page.setViewportSize(mobile);
  await cxView(page, '风险');
  await button('刷新').click();
  await cxRecord(page, '当前挂单');
  const history = page.locator('.cx-history');
  await history.getByText('挂单快照待刷新').waitFor();
  assert.doesNotMatch(await history.innerText(), /known-gate|暂无委托记录/);
  await cxRecord(page, '历史委托');
  await history.getByText(/本组视图当前挂单 — · 账户近期委托/).waitFor();
  old = false;
  await button('刷新').click();
  await history.getByText(/本组视图当前挂单 0 · 账户近期委托/).waitFor();
  await cxRecord(page, '当前挂单');
  await history.getByText('暂无委托记录').waitFor();
});

test('CrossEx 本组合约保留省略代码的旧 KORU 委托与成交，排除其他腿及显式异标的', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button } = await desk(t);
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    if (state.historyLoaded) {
      const rows = ['GATE', 'BINANCE', 'OKX', 'GATE'].map((venue, i) => ({
        at: state.now, id: 'legacy-row-' + i, text: 't' + i, venue, side: 'BUY', qty: '5', price: '12',
        filled: '5', status: 'FILLED', fee: '0', ...(i === 3 ? { symbol: 'GATE_FUTURE_ETH_USDT' } : {}),
      }));
      state.orders = rows;
      state.trades = rows.map(o => ({ ...o, orderId: o.id, id: 'fill-' + o.id }));
    }
    await route.fulfill({ json: state });
  });
  await openWorkbench();
  const records = page.locator('.cxw-records');
  for (const label of ['历史委托', '成交记录']) {
    await records.getByRole('button', { name: label }).click();
    await button('本组合约').click();
    const rows = records.locator(label === '历史委托' ? 'table.data' : 'table.cx-trades');
    await rows.getByText(/legacy-row-0/).first().waitFor();
    assert.match(await rows.innerText(), /legacy-row-1/);
    assert.doesNotMatch(await rows.innerText(), /legacy-row-[23]/);
    await records.getByText('本组视图当前挂单 0 · 账户近期委托 4 · 成交 4').waitFor();
  }
});
test('CrossEx 抽屉内杠杆请求被拒后露出拒绝原因，手机风险页收到新任务仍展示风险', { timeout: 35000 }, async t => {
  const { page, service, changes, flags, openWorkbench, button, confirm } = await desk(t);
  await page.setViewportSize(mobile);
  await openWorkbench();
  await page.locator('.cxw-title').getByText('Binance').waitFor();
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  flags.beforeChange = () => { entered.resolve(); return release.promise; };
  await service.state('OKX', 'fixture', { pair: okx });
  const other = service.command('leverage', { confirm: true, requestId: 'desk-change-okx', portfolioKey: pairKey(okx),
    uid: '31415', venue: 'OKX', expectedLeverage: '12', leverage: '10' }, 'fixture');
  try {
    await Promise.race([entered.promise, other]);
    await button('设置').click();
    await page.getByLabel('调整实盘杠杆').selectOption('BINANCE');
    await page.getByLabel('目标倍数').fill('15');
    assert.ok(await button('修改杠杆').isEnabled(), await page.locator('dialog.cxw-drawer').innerText());
    await button('修改杠杆').click();
    await confirm('确认修改杠杆');
    await page.getByText(/已被拒绝，未派发.*OKX KORU.*正在提交账户操作/).waitFor();
    assert.equal(await page.locator('dialog.cxw-drawer[open]').count(), 0);
  } finally { flags.beforeChange = undefined; release.resolve(); await other; }
  assert.deepEqual(changes, [['OKX', '10']]);
  await button('风险').click();
  const plan = { action: 'open', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '3.5', dividend: '0' };
  const { previewId } = await service.preview(plan, 'fixture');
  await service.command('start', { confirm: true, requestId: 'risk-start', previewId }, 'fixture');
  await button('任务').locator('.cxw-dot').waitFor();
  assert.equal(await button('风险').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('.cxw-risk').isVisible());
  assert.ok(await page.locator('.cxw-task').isHidden());
});
test('CrossEx 手机组合抽屉内暂停全部开仓时版本变化，露出拒绝反馈且不写入', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button, confirm, orders } = await desk(t);
  const writes = [];
  let changed = false;
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    if (changed) {
      state.portfolio.version++;
      state.account.available = '43210.12';
    }
    await route.fulfill({ json: state });
  });
  await page.setViewportSize(mobile);
  await openWorkbench();
  await button('切换组合').click();
  await button('暂停全部开仓').click();
  await page.getByRole('dialog').getByText(/平仓计划和自动调仓设置不变/).waitFor();
  changed = true;
  // 等待确认框背后的同一份快照已渲染，再检查版本保护与抽屉反馈。
  await page.locator('.cxw-risk .cxw-line b').filter({ hasText: /43,?210\.12/ }).first().waitFor({ state: 'attached' });
  await confirm('确认暂停全部开仓');
  await page.getByText(/停发目标已变化/).waitFor();
  await page.locator('dialog.cxw-drawer[open]').waitFor({ state: 'detached' });
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 单组账户换绑或重登后撤下旧金额和数量，保留当前双腿且不发单', async t => {
  const { page, openWorkbench, button, orders } = await desk(t);
  let binding = 'old', session;
  const writes = [];
  page.on('request', req => { if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    delete s.portfolio;
    s.bindingVersion += binding;
    if (session) s.sessionScope = session;
    await route.fulfill({ json: s });
  });
  await openWorkbench();
  const ticket = page.locator('.cx-ticket');
  const amount = ticket.locator('input[placeholder="输入金额"]').first();
  await amount.fill('7341');
  binding = 'new';
  await button('刷新').click();
  await ticket.locator('input[placeholder="输入金额"]:placeholder-shown').first().waitFor();
  assert.equal(await amount.inputValue(), '');
  await button('按股数').click();
  await ticket.getByLabel('每腿总股数').fill('42');
  session = 'a'.repeat(64);
  await button('刷新').click();
  await amount.waitFor();
  assert.equal(await amount.inputValue(), '');
  await button('按股数').click();
  assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '');
  assert.equal(await ticket.getByRole('button', { name: 'Binance', pressed: true }).count(), 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 单组在途持仓不标为空仓或新组合，桌面和手机均能进入风险核对实仓', async t => {
  const { page, service, openWorkbench, button, orders, flags } = await desk(t);
  flags.positionIdentities = {};
  const { previewId } = await service.preview({ action: 'open', short: 'BINANCE', pair: binance, qty: '20', slice: '10',
    intervalSec: 17, spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25',
    shortLeverage: '20', feeBps: '3.5', dividend: '0' }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'single-held', previewId, portfolioKey: pairKey(binance) }, 'fixture');
  await service.tick();
  assert.equal(orders.length, 2);
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    delete s.portfolio;
    await route.fulfill({ json: s });
  });
  await openWorkbench();
  const board = page.locator('.cx-workbench');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxView(page, '总览');
    const rows = board.locator('.cxw-positions');
    await rows.waitFor();
    assert.doesNotMatch(await board.innerText(), /新组合|暂无本组持仓记录|已空仓/);
    await rows.getByText(/单组 · 执行中.*风险/).waitFor();
    await button('收益明细').click();
    await board.locator('.cxw-income').getByText(/单组持仓和资金费请在/).waitFor();
    assert.doesNotMatch(await board.innerText(), /空仓仅按配比/);
    await button('返回价格与价差').click();
    await button('持仓详情').click();
    await board.locator('.cx-positions-panel').getByText('10 / 10', { exact: true }).first().waitFor();
    const riskFunding = board.locator('.cx-positions-panel .cx-funding-strip');
    await riskFunding.waitFor();
    assert.doesNotMatch(await riskFunding.innerText(), /收益明细/);
    await layout(page, 'single-held-' + size.width);
  }
  assert.equal(orders.length, 2);
});

test('CrossEx 旧书签或上次查看成交后重进工作台仍先显示持仓，不提前拉取账户历史', async t => {
  const { page, openWorkbench, button } = await desk(t);
  const reads = [];
  page.on('request', req => {
    const { pathname, searchParams } = new URL(req.url());
    if (pathname === '/api/crossex/history' || (pathname === '/api/crossex/state' && searchParams.get('history') !== '0')) {
      reads.push(pathname);
    }
  });
  await openWorkbench();
  for (const tab of ['all', 'trades']) {
    await page.evaluate(value => localStorage.setItem('tp.filters.crossex.history.v1', JSON.stringify({ tab: value })), tab);
    await page.reload();
    await page.locator('.cxw-records').waitFor();
    assert.equal(await button('双腿持仓').getAttribute('aria-pressed'), 'true');
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/crossex/state?')), button('刷新').click()]);
    assert.deepEqual(reads, []);
  }
  const loaded = page.waitForRequest(req => new URL(req.url()).pathname === '/api/crossex/state' && !req.url().includes('history=0'));
  await button('成交记录').click();
  await loaded;
  assert.deepEqual(reads, ['/api/crossex/state']);
});
