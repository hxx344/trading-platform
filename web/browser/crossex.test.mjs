import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

function quote(venue, at) {
  const gate = venue === 'GATE', bid = gate ? '9.99' : '10.01', ask = gate ? '10' : '10.02';
  return {
    venue, at, bid, ask, mark: '10', markAt: at, funding: gate ? '0.0001' : '0.0002', nextFunding: at + 600000,
    bids: [[bid, '100000']], asks: [[ask, '100000']], ruleAt: at, capacity: null, capacityAt: at,
    error: null, capacityError: null, rule: {
      min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
      defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: gate ? '25' : '20' }],
    },
  };
}

async function layout(page, label) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label);
  assert.equal(await page.locator('.cx-desk [style]').count(), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) {
    await page.screenshot({ path: 'output/playwright/crossex-' + label + '.png', fullPage: true });
  }
}

test('CrossEx 真实页面与路由，替身账户分批开平、回执恢复、残腿核对和陈旧保护，1280 / 390', async t => {
  const browser = await launchBrowser();
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const leverage = { GATE: '25', BINANCE: '20', OKX: '12' };
  const orders = [];
  let service, stale = false, skipHedge = false, accountOffline = false;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: { read: async short => ({ gate: quote('GATE', Date.now()), short: quote(short, Date.now() - (stale ? 8000 : 0)) }) },
      clientFactory: (_credentials, _fetch, guard) => ({
        async account() {
          if (accountOffline) throw new Error('offline');
          return { at: Date.now(), uid: '31415', available: '100000', equity: '100000',
            leverage: { ...leverage }, positions: { ...positions }, risks: {}, openOrders: [], openBlocked: null };
        },
        async history() {
          return { orders, trades: orders.filter(o => o.filled !== '0').map(o => ({ ...o, qty: o.filled })) };
        },
        async setLeverage(venue, next) { guard(); leverage[venue] = next; },
        async place(intent) {
          guard();
          const id = String(orders.length + 1);
          const filled = skipHedge && intent.venue !== 'GATE' ? '0' : intent.qty;
          positions[intent.venue] = String(Number(positions[intent.venue]) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
          orders.push({ ...intent, id, filled, average: filled === '0' ? null : intent.price, at: Date.now(),
            status: filled === '0' ? 'CANCELLED' : 'FILLED', terminal: true });
          return id;
        },
        async lookup(intent) { return orders.find(o => o.text === intent.text); },
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = label => page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const start = async action => {
    await click('预览实盘' + action);
    await click('确认实盘计划');
    await confirm('确认发送实盘委托');
    await page.locator('.cx-progress').getByText('执行中').waitFor();
  };
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());
  await layout(page, '1280');
  await page.setViewportSize(mobile);
  await click('OKX');
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await layout(page, '390');
  await click('Binance');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await click('连接账户');
  await page.getByLabel('Gate API Key').fill('fixture-key');
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并连接');
  await confirm('确认连接');
  await page.getByText('Gate CrossEx · UID 31415').waitFor();
  await page.getByLabel('目标倍数').fill('50');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await page.getByText(/请检查当前风险档位和首档杠杆上限/).waitFor();
  await page.getByLabel('目标倍数').fill('21');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await page.getByText(/Gate · 21×/).waitFor();
  await click('账户与杠杆');
  await click('按股数');
  await page.getByLabel('每腿总股数', { exact: false }).fill('2000');
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('取消');
  assert.equal(orders.length, 0);
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  assert.equal(await button('确认实盘计划').count(), 0);
  // Hold the accepted start until a newer pause succeeds, then drop the old response.
  let starts = 0;
  const held = Promise.withResolvers();
  await page.route('**/api/trade-requests/v1/write/crossex/start', async route => {
    starts++;
    if (starts > 1) return route.continue();
    const reply = await route.fetch();
    assert.equal(reply.status(), 200);
    await held.promise;
    await route.abort();
  });
  try {
    await start('开仓');
    assert.equal(starts, 1);
    assert.ok(await button('停止任务').isEnabled());
    await service.tick();
    await click('暂停');
    await confirm('确认暂停');
    await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  } finally { held.resolve(); }
  await page.getByText(/已配对 1000 \/ 2000 股/).waitFor();
  // Remaining margin is based on the live job, independent of the editable 2,000-share draft.
  await page.getByText(/本任务剩余 1000 股，含缓冲所需保证金 1,016\.68 USDT/).waitFor();
  assert.equal(await page.getByText(/草稿开仓估算|实际持仓与本次建仓进度不一致/).count(), 0);
  accountOffline = true;
  await refresh();
  await page.getByText(/未核实前不能继续执行/).waitFor();
  assert.equal(await page.getByText(/本任务剩余/).count(), 0);
  assert.ok(await button('继续执行').isDisabled());
  assert.ok(await button('停止任务').isEnabled());
  assert.equal(await page.getByText(/已按原号/).count(), 0);
  accountOffline = false;
  await refresh();
  await click('继续执行');
  await page.getByRole('dialog').getByText(/账户 31415 · 每腿剩余 1000 股/).waitFor();
  // Same UID, status and remaining size, but a later pause superseded this confirmation.
  const statePath = '**/api/crossex/state?*';
  await page.route(statePath, async route => {
    const state = await (await route.fetch()).json();
    await route.fulfill({ json: { ...state, revision: state.revision + 1, notice: '测试版本切换' } });
  });
  await page.getByText('测试版本切换').waitFor();
  await confirm('确认继续实盘');
  await page.getByText(/账户、任务或剩余股数已变化/).waitFor();
  await page.unroute(statePath);
  await refresh();
  await page.getByText('测试版本切换').waitFor({ state: 'hidden' });
  await click('继续执行');
  await confirm('确认继续实盘');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.getByText(/已配对 2000 \/ 2000 股/).waitFor();
  assert.deepEqual(positions, { GATE: '2000', BINANCE: '-2000', OKX: '0' });
  await click('填入平仓计划');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  await service.tick();
  await refresh();
  await page.getByText(/已配对 1000 \/ 2000 股/).waitFor();
  await click('停止任务');
  await confirm('确认停止任务');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  assert.ok(orders.slice(4).every(o => o.reduceOnly));
  assert.equal(positions.GATE, '1000');
  await click('填入平仓计划');
  stale = true;
  await refresh();
  await page.getByText(/盘口缺失或过期/).first().waitFor();
  assert.ok(await button('预览实盘平仓').isDisabled());
  stale = false;
  await refresh();
  await click('单次');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  skipHedge = true;
  await service.tick();
  await refresh();
  await page.getByText(/空头残腿 1000 股/).waitFor();
  assert.equal(positions.BINANCE, '-1000');
  assert.ok(await button('预览实盘平仓').isDisabled());
  await click('已在外部全平');
  await confirm('取消');
  await click('近期成交');
  await layout(page, '390-review');
  assert.equal(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes('fixture-secret')), false);
});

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
          return { at: now, uid: '123', available: '100000', equity: '100000',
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
      moduleHttp: registerModuleHttp([crossExModule(service).http]),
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
  await page.goto(site.origin + '/#/crossex');
  await click('连接账户');
  await page.evaluate(() => sessionStorage.setItem('tp:pending-trade:v1:/:cex-wick', 'keep'));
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
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tp:pending-trade:v1:/:cex-wick')), 'keep');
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
  await fill();
  await rotate('rotate-1');
  await refresh();
  await page.locator('.cx-setup details:not([open])').waitFor();
  assert.equal(await page.getByLabel('Gate API Secret').inputValue(), '');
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
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('确认发送实盘委托');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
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
