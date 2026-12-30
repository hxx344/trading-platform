import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { quote, mockBooks, layout } from './crossex-fixture.mjs';

test('CrossEx 连接换版、原号封存、未决杠杆及查无委托的独立确认', async t => {
  const browser = await launchBrowser();
  let now = Date.now(), service, sent = 0, changed = 0, partial = false, gatePosition = '0';
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now, pause: async ms => { now += ms; },
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return { at: now, uid: '123', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, positions: { GATE: gatePosition, BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: [], openBlocked: null };
        },
        async history() { return { orders: [], trades: [] }; },
        async setLeverage() { changed++; throw new Error('lost reply'); },
        async place(intent) {
          sent++;
          if (!partial) throw new Error('lost reply');
          if (intent.venue === 'GATE') gatePosition = intent.qty;
          return String(sent);
        },
        async lookup(intent, id) {
          if (!partial) return null;
          return { ...intent, id, filled: intent.venue === 'GATE' ? intent.qty : '120',
            average: intent.price, terminal: intent.venue === 'GATE', status: 'OPEN', at: now };
        },
        async proveMissing() {},
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const key = 'tp:pending-trade:v1:/:crossex';
  const current = () => page.evaluate(key => sessionStorage.getItem(key), key);
  await page.goto(site.origin + '/#/crossex/detail');
  await click('连接账户');
  await page.evaluate(() => sessionStorage.setItem('tp:pending-trade:v1:/:apyx', 'keep'));
  const fill = async () => {
    await page.getByLabel('Gate API Key').fill('fixture-key');
    await page.getByLabel('Gate API Secret').fill('fixture-secret');
  };
  await fill();
  let original;
  await page.route('**/api/trade-requests/v1/write/crossex/setup', route => {
    original = route.request().postDataJSON();
    return route.abort();
  }, { times: 1 });
  await click('验证并连接');
  await confirm('确认连接');
  const seal = '封存未到达的原号';
  await click(seal);
  await confirm('取消');
  assert.match(original.sessionScope, /^[a-f0-9]{64}$/);
  await page.route('**/api/crossex/seal', route => {
    assert.equal(route.request().postDataJSON().sessionScope, original.sessionScope);
    return route.fulfill({ json: { state: 'unknown' } });
  }, { times: 1 });
  await click(seal);
  await confirm('确认核查并封存');
  await page.getByText(/无法确认封存结果/).waitFor();
  assert.equal(JSON.parse(await current())[0].requestId, original.requestId);
  await click(seal);
  await confirm('确认核查并封存');
  await page.getByText(/已封存原号/).waitFor();
  assert.equal(await current(), null);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tp:pending-trade:v1:/:apyx')), 'keep');
  const late = await page.request.post(site.origin + '/api/trade-requests/v1/write/crossex/setup', {
    headers: { 'x-pa-executor': '1' }, data: original,
  });
  assert.equal(late.status(), 409);
  // A real server acceptance, but both the reply and all original receipt reads are lost.
  const statusPath = '**/api/trade-requests/v1/status?*';
  const setupPath = '**/api/trade-requests/v1/write/crossex/setup';
  let writes = 0;
  await page.route(statusPath, route => route.abort());
  await page.route(setupPath, async route => {
    if (++writes > 1) return route.continue();
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  });
  await fill();
  await click('验证并连接');
  await confirm('确认连接');
  await page.getByText('Gate CrossEx · UID 123').waitFor();
  const pending = JSON.parse(await current());
  assert.equal(pending.length, 1);
  assert.equal(pending[0].sessionScope, original.sessionScope);
  await click('移除连接');
  await confirm('确认移除');
  await page.getByText(/仍在核对原请求/).waitFor();
  assert.equal(writes, 1);
  await page.unroute(statusPath);
  let oldReads = 0;
  page.on('request', r => { if (r.url().includes(pending[0].requestId)) oldReads++; });
  await site.login(page.context());
  await page.reload();
  await click('账户与杠杆');
  await page.getByText('Gate CrossEx · UID 123').waitFor();
  assert.equal(await page.getByText(pending[0].requestId, { exact: false }).count(), 0);
  await page.getByText(/更换密钥 ·/).click();
  await fill();
  await click('验证并更换');
  const rotated = page.waitForResponse(r => r.url().endsWith('/write/crossex/setup') && r.ok());
  await confirm('确认更换');
  const update = (await rotated).request().postDataJSON();
  assert.match(update.sessionScope, /^[a-f0-9]{64}$/);
  assert.notEqual(update.sessionScope, original.sessionScope);
  assert.notEqual(update.requestId, pending[0].requestId);
  await page.locator('.cx-setup details:not([open])').waitFor();
  assert.equal(writes, 2);
  assert.equal(oldReads, 0);
  assert.deepEqual(JSON.parse(await current()), pending);

  // A concurrent same-UID credential rotation must also discard stale drafts and invalidate an open confirmation.
  const rotate = async requestId => service.command('setup', {
    confirm: true, requestId, bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'new', secret: requestId },
  }, 'second-session');
  await page.getByText(/更换密钥 ·/).click();
  await page.getByLabel('Gate API Key').fill('bad key');
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并更换');
  await page.locator('.cx-setup [role="alert"]').getByText(/可见 ASCII/).waitFor();
  assert.equal(writes, 2);
  await rotate('rotate-1');
  await refresh();
  await page.locator('.cx-setup details:not([open])').waitFor();
  assert.equal(await page.getByLabel('Gate API Secret').inputValue(), '');
  assert.equal(await page.locator('.cx-setup [role="alert"]').count(), 0);
  await click('移除连接');
  await rotate('rotate-2');
  await page.waitForResponse(res => res.url().includes('/api/crossex/state?') && res.ok());
  await confirm('确认移除');
  await page.getByText(/账户状态已变化/).waitFor();
  assert.equal((await service.state('BINANCE')).configured, true);

  await page.getByLabel('目标倍数').fill('21');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await button('核实未决杠杆').waitFor();
  for (const name of ['移除连接', '修改杠杆', '预览实盘开仓', '核实未决杠杆']) assert.ok(await button(name).isDisabled());
  await page.getByText(/更换密钥 ·/).click();
  assert.ok(await button('验证并更换').isEnabled());
  now += 120001;
  await refresh();
  await click('核实未决杠杆');
  await confirm('确认按现场杠杆结清');
  await button('核实未决杠杆').waitFor({ state: 'hidden' });
  assert.equal(changed, 1);
  assert.equal(await page.getByLabel('每腿参考金额').inputValue(), '');
  await page.getByLabel('每腿参考金额').fill('500000');
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('确认发送实盘委托');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.locator('.cx-progress').getByText('自动恢复中', { exact: true }).waitFor();
  assert.equal(await button('归档查无委托').count(), 0);
  await click('暂停');
  await confirm('确认暂停');
  await button('归档查无委托').waitFor();
  assert.ok(await button('归档查无委托').isDisabled());
  now += 120001;
  await refresh();
  await click('归档查无委托');
  await confirm('确认从未创建并归档');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  assert.equal(sent, 1);
  await layout(page, '390-archive');
  partial = true;
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('确认发送实盘委托');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.getByText(/已知成交下限 120 股.*净敞口待核/).waitFor();
  await page.getByText(/订单号 3/).waitFor();
  assert.equal(await page.getByText(/头残腿/).count(), 0);
  assert.equal(await button('已在外部全平').count(), 0);
  assert.equal(await button('归档查无委托').count(), 0);
  let conflict = false;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    await route.fulfill({ json: { ...state, pendingPositive: true, pendingFill: conflict ? '120' : '0', pendingConflict: conflict } });
  });
  await refresh();
  await page.getByText(/有成交迹象，数量待核/).waitFor();
  assert.equal(await page.getByText(/已知成交下限|本任务剩余/).count(), 0);
  conflict = true;
  await refresh();
  await page.getByText(/回报冲突，无法确认成交数量，不能结清/).waitFor();
  assert.equal(await page.getByText(/已知成交下限|本任务剩余/).count(), 0);
});

test('CrossEx 历史失败与在途态、展开保预览、确认窗过期与切腿 500/403/401 清空快照', async t => {
  const browser = await launchBrowser();
  let now = Date.now(), service, historyFail = false;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now, pause: async ms => { now += ms; },
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return { at: now, uid: '7788', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: [], openBlocked: null };
        },
        async history() {
          if (historyFail) throw new Error('CrossEx 历史接口超时');
          return { orders: [], trades: [] };
        },
        async setLeverage() {},
        async place() { throw new Error('unexpected place'); },
        async lookup() { return null; },
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  await service.command('setup', {
    confirm: true, requestId: 'init-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'init-session');
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  let startPosts = 0;
  page.on('request', r => { if (r.url().includes('/crossex/start')) startPosts++; });
  await page.goto(site.origin + '/#/crossex/detail');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await click('账户与杠杆');
  await page.getByText('Gate CrossEx · UID 7788').waitFor();

  // Expanding history must keep an active 30s preview intact and display in-flight loading instead of empty copy.
  await click('按股数');
  await page.getByLabel('每腿总股数', { exact: false }).fill('100');
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  await click('预览实盘开仓');
  await page.locator('.cx-preview').getByText(/实盘预览 · 剩余/).waitFor();
  assert.ok(await button('确认实盘计划').isEnabled());
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 展开后加载最近 100 条委托与成交').waitFor();
  const expandGate = Promise.withResolvers();
  await page.route(
    url => url.pathname === '/api/crossex/state' && url.searchParams.get('short') === 'BINANCE' && !url.searchParams.has('history'),
    async route => {
      const reply = await route.fetch();
      await expandGate.promise;
      await route.fulfill({ response: reply });
    },
    { times: 1 },
  );
  try {
    await page.locator('.cx-history > summary').click();
    await page.locator('.cx-header').getByText('读取记录…').waitFor();
    assert.equal(await page.locator('.cx-header').getByText('切换中…').count(), 0);
    assert.equal(await page.locator('.cx-preview').count(), 1);
    await page.locator('.cx-ticket').getByText('正在读取账户记录').waitFor();
    assert.ok(await button('确认实盘计划').isDisabled());
    await page.locator('.cx-history > summary').getByText('当前挂单 — · 正在加载近期记录…').waitFor();
    await click('近期委托');
    await page.locator('.cx-history').getByText('正在加载最近 100 条委托与成交…').waitFor();
    assert.equal(await page.locator('.cx-history').getByText('暂无委托记录').count(), 0);
    await click('近期成交');
    await page.locator('.cx-history').getByText('正在加载最近 100 条委托与成交…').waitFor();
    assert.equal(await page.locator('.cx-history').getByText('暂无成交记录').count(), 0);
  } finally { expandGate.resolve(); }
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 0 · 成交 0').waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 1);
  assert.ok(await button('确认实盘计划').isEnabled());

  // Preview expiring while the confirmation dialog is open must be blocked by the latest clock before any start POST.
  await click('确认实盘计划');
  await page.getByRole('dialog').getByText(/确认实盘开仓/).waitFor();
  now += 31_000;
  await page.locator('.cx-preview').getByText('已失效，请重新预览').waitFor();
  await confirm('确认发送实盘委托');
  await page.getByText(/预览已失效或行情条件变化，请重新核对/).waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 0);
  assert.equal(startPosts, 0);

  // History failure must never show zero counts in summary or empty-list placeholders in order/trade tabs.
  historyFail = true;
  await refresh();
  await page.locator('.cx-history .callout.error').getByText(/历史接口超时/).waitFor();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 — · 成交 — · 历史读取失败').waitFor();
  assert.doesNotMatch(await page.locator('.cx-history > summary').innerText(), /委托 0|成交 0/);
  await page.locator('.cx-history').getByText('历史记录读取失败，请刷新重试').waitFor();
  assert.equal(await page.locator('.cx-history').getByText('暂无成交记录').count(), 0);
  await click('近期委托');
  await page.locator('.cx-history').getByText('历史记录读取失败，请刷新重试').waitFor();
  assert.equal(await page.locator('.cx-history').getByText('暂无委托记录').count(), 0);
  const errorStatePath = '**/api/crossex/state?*';
  const injectHistoryError = async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, historyError: '历史接口超时', historyLoaded: false, orders: [], trades: [] } });
  };
  await page.route(errorStatePath, injectHistoryError);
  const collapsedReply = page.waitForResponse(res => res.url().includes('/api/crossex/state?short=BINANCE&history=0') && res.ok());
  await page.locator('.cx-history > summary').click();
  await collapsedReply;
  await page.locator('.cx-history:not([open])').waitFor();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 — · 成交 — · 历史读取失败').waitFor();
  assert.doesNotMatch(await page.locator('.cx-history > summary').innerText(), /委托 0|成交 0/);
  await page.unroute(errorStatePath, injectHistoryError);
  historyFail = false;
  await refresh();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 展开后加载最近 100 条委托与成交').waitFor();

  // Short-venue switch hitting 500, 403, or 401 must immediately clear retained UID & balance.
  const okxMatcher = url => url.pathname === '/api/crossex/state' && url.searchParams.get('short') === 'OKX';
  const binanceMatcher = url => url.pathname === '/api/crossex/state' && url.searchParams.get('short') === 'BINANCE';
  const okx500 = route => route.fulfill({ status: 500, json: { message: '空腿服务异常' } });
  await page.route(okxMatcher, okx500);
  await click('OKX');
  await page.getByText('无法读取 CrossEx').waitFor();
  await page.getByText('空腿服务异常').waitFor();
  assert.equal(await page.getByText('UID 7788').count(), 0);
  assert.equal(await page.getByText('100,000').count(), 0);
  assert.equal(await page.locator('.cx-desk').count(), 0);
  const retryGate = Promise.withResolvers();
  await page.route(okxMatcher, async route => {
    const reply = await route.fetch();
    await retryGate.promise;
    await route.fulfill({ response: reply });
  }, { times: 1 });
  await page.unroute(okxMatcher, okx500);
  try {
    if (await button('重新连接').isVisible()) await click('重新连接');
    await page.getByText('正在读取 CrossEx 规则与 KORU 盘口…').waitFor();
    assert.equal(await page.getByText('UID 7788').count(), 0);
    assert.equal(await page.getByText('100,000').count(), 0);
  } finally { retryGate.resolve(); }
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await page.getByText('Gate CrossEx · UID 7788').waitFor();

  const binance403 = route => route.fulfill({ status: 403, json: { message: '拒绝访问 CrossEx' } });
  await page.route(binanceMatcher, binance403);
  await click('Binance');
  await page.getByText('无法读取 CrossEx').waitFor();
  await page.getByText('拒绝访问 CrossEx').waitFor();
  assert.equal(await page.getByText('UID 7788').count(), 0);
  assert.equal(await page.getByText('100,000').count(), 0);
  assert.equal(await page.locator('.cx-desk').count(), 0);
  await page.unroute(binanceMatcher, binance403);
  if (await button('重新连接').isVisible()) await click('重新连接');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await page.getByText('Gate CrossEx · UID 7788').waitFor();

  const okx401 = route => route.fulfill({ status: 401, json: { message: '会话已过期' } });
  await page.route(okxMatcher, okx401);
  await click('OKX');
  await page.locator('.cx-desk').waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('UID 7788').count(), 0);
  assert.equal(await page.getByText('100,000').count(), 0);
  await page.unroute(okxMatcher, okx401);
});
