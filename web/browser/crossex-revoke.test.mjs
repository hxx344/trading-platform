import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { adlSite, cxView, layout, tradingSite } from './crossex-fixture.mjs';
import { freeze, mobile, viewport } from './fixture.mjs';

async function protection(t, size) {
  const { page, service, orders, button, panel } = await adlSite(t);
  const writes = [];
  await page.setViewportSize(size);
  await freeze(page);
  await page.reload();
  await cxView(page, '风险');
  const toggle = page.locator('.cx-rebalance-actions input[type=checkbox]');
  page.on('request', request => {
    if (request.url().includes('/write/crossex/')) writes.push(request.postDataJSON());
  });
  await service.pollAdl();
  await button('刷新').click();
  await button('开启 ADL 自动只减').click();
  await button('确认开启实盘保护').click();
  await button('停用 ADL 自动只减').waitFor();
  await toggle.click();
  await button('确认开启自动调仓').click();
  await page.locator('.cx-rebalance-actions input:checked').waitFor();
  const armed = await service.state('BINANCE');
  assert.equal(armed.adl.enabled, true);
  assert.equal(armed.rebalance.config.enabled, true);
  assert.deepEqual(writes.map(w => w.config.adl ?? w.config.enabled), [true, true]);
  assert.equal(orders.length, 2);
  writes.length = 0;
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
  // 只控制账户年龄。持仓、绑定、授权和实际写路由均来自同一套替身执行器。
  let age = 5999;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    if (age === null) {
      state.account = null;
      state.accountError = '账户现场已过期，请刷新';
    } else state.account.at = state.now - age;
    state.adl.restartNote = '本轮读数 ' + age;
    await route.fulfill({ json: state });
  });
  const refresh = async next => {
    age = next;
    await button('刷新').click();
    await panel.getByText('本轮读数 ' + age).waitFor();
  };
  return { page, service, orders, button, toggle, refresh, writes, armed };
}

test('CX-FRESH-REVOKE 停用确认期间账户到期重绘仍能撤销 ADL 和自动调仓，过期不能重新开启', { timeout: 30000 }, async t => {
  const { page, service, button, toggle, writes, armed, refresh, orders } = await protection(t, viewport);
  await refresh(5999);
  await button('停用 ADL 自动只减').click();
  await button('确认停用').waitFor();
  await page.clock.runFor(1);
  await page.locator('.cxw-connection[data-ready=false]').waitFor();
  await button('确认停用').click();
  await button('开启 ADL 自动只减').or(page.getByText('持仓或任务已变化，请重新确认', { exact: true })).first().waitFor();
  assert.deepEqual(writes.map(w => w.config.adl), [false]);
  await button('开启 ADL 自动只减').waitFor();
  await refresh(6000);
  assert.equal(await button('开启 ADL 自动只减').isDisabled(), true);
  assert.equal(await toggle.isEnabled(), true);
  await layout(page, 'revoke-expired-1280');
  await toggle.click();
  await page.locator('.cx-rebalance-actions input:not(:checked)').waitFor();
  assert.equal(await toggle.isDisabled(), true);
  assert.equal(await button('一键立即对齐').isDisabled(), true);
  assert.deepEqual(writes.map(w => w.config.adl ?? w.config.enabled), [false, false]);
  assert.ok(writes.every(w => w.bindingVersion === armed.bindingVersion && w.portfolioKey === pairKey(armed.activePair) &&
    w.authorizationEpoch === armed.portfolio.authorizationEpoch && !w.activePair && w.requestId));
  const result = await service.state('BINANCE');
  assert.equal(result.adl.enabled, false);
  assert.equal(result.rebalance.config.enabled, false);
  assert.equal(result.job.status, 'completed');
  assert.equal(orders.length, 2);
});

test('CX-FRESH-REVOKE 服务端撤下超时账户后手机可关闭已授权保护，保留原仓且不保存新规则', { timeout: 30000 }, async t => {
  const { page, service, button, writes, armed, refresh, orders } = await protection(t, mobile);
  await refresh(null);
  await page.locator('.cxw-connection[data-ready=false]').waitFor();
  assert.equal(await button('关闭自动调仓').count(), 1);
  assert.equal(await button('停用 ADL 自动只减').isEnabled(), true);
  await layout(page, 'revoke-expired-390');
  await button('停用 ADL 自动只减').click();
  await button('确认停用').click();
  await button('开启 ADL 自动只减').waitFor();
  await button('关闭自动调仓').click();
  await button('关闭自动调仓').waitFor({ state: 'hidden' });
  assert.equal(await button('开启 ADL 自动只减').isDisabled(), true);
  assert.equal(await button('确认开启自动调仓').count(), 0);
  assert.deepEqual(writes.map(w => w.config.adl ?? w.config.enabled), [false, false]);
  assert.equal(writes[1].activePair, undefined);
  const result = await service.state('BINANCE');
  assert.deepEqual(result.owned, armed.owned);
  assert.equal(result.adl.enabled, false);
  assert.deepEqual(result.rebalance.config, { ...armed.rebalance.config, enabled: false });
  assert.equal(orders.length, 2);
});

test('CX-FRESH-REVOKE 过期只能按原号查询回执，不能通过结清待核调仓解除停发', { timeout: 30000 }, async t => {
  const { page, button, orders, service, writes, armed } = await protection(t, viewport);
  // 页面读到在途原单。执行器此时已无待核，仍不能让上一帧的按钮发出结算命令。
  const path = '**/api/crossex/state?*';
  await page.unroute(path);
  let age = 5999;
  await page.route(path, async route => {
    const state = await (await route.fetch()).json();
    state.account.at = state.now - age;
    state.rebalance.pending = {
      symbol: state.activePair.legA.symbol, side: 'BUY', qty: '1', filled: '0', orderId: null,
      clientOrderId: 'cx-reb-0011223344556677', reduceOnly: false, conflict: false, sentAt: state.now - 8000, action: 'add',
    };
    await route.fulfill({ json: state });
  });
  const response = page.waitForResponse(r => r.url().includes('/api/crossex/state?'));
  await button('刷新').click();
  const { sessionScope } = await (await response).json();
  const settle = button('核对调仓委托');
  await settle.waitFor();
  assert.equal(await settle.isEnabled(), true);
  await settle.evaluate(el => el.addEventListener('click', () => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 1;
  }, { capture: true, once: true }));
  await settle.click();
  await page.locator('.cx-desk > .callout').filter({ hasText: /账户现场已过期|当前无待核调仓委托/ }).first().waitFor();
  assert.deepEqual(writes, []);
  const requestId = crypto.randomUUID();
  await page.evaluate(item => {
    sessionStorage.setItem('tp:pending-trade:v1:' + location.pathname + ':crossex', JSON.stringify([item]));
  }, { requestId, operation: 'rebalance', sessionScope });
  age = 6000;
  await page.clock.resume();
  await page.reload();
  await cxView(page, '风险');
  await settle.waitFor();
  assert.equal(await settle.isDisabled(), true);
  assert.equal(await button('封存未到达的原号').count(), 0);
  await page.getByText('受理结果未知，已保留原编号。', { exact: true }).waitFor();
  const query = page.waitForRequest(r => r.url().includes('/api/trade-requests/v1/status?'));
  await button('查询原回执').click();
  const lookup = await query;
  assert.equal(lookup.method(), 'GET');
  assert.deepEqual(Object.fromEntries(new URL(lookup.url()).searchParams), { domain: 'crossex', operation: 'rebalance', requestId });
  assert.deepEqual(writes, []);
  assert.equal((await service.state('BINANCE')).revision, armed.revision);
  assert.equal(orders.length, 2);
});

test('CX-FRESH-REVOKE 二次验证后只允许同一授权代次的过期撤权按原号重放', { timeout: 30000 }, async t => {
  for (const changed of [false, true]) await t.test(changed ? '授权代次变化' : '授权代次未变', async child => {
    const { page, button, service, refresh, writes, orders } = await protection(child, viewport);
    await refresh(6000);
    await page.route('**/api/security/step-up', route => route.fulfill({
      json: { token: 'fixture-trade', method: 'password', ttlMs: 300000, expiresAt: Date.now() + 300000 },
    }));
    await page.route('**/write/crossex/rebalance-config', route =>
      route.request().headers()['x-pa-stepup-token'] === 'fixture-trade' ? route.continue() :
        route.fulfill({ status: 403, json: { code: 'step_up_required', scope: 'trade', methods: ['password'] } }));
    await button('停用 ADL 自动只减').click();
    await button('确认停用').click();
    const modal = page.locator('[data-stepup-modal]');
    await modal.locator('[data-trading-mode]').uncheck();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].config.adl, false);
    if (changed) {
      await page.route('**/api/crossex/state?*', async route => {
        const state = await (await route.fetch()).json();
        state.account.at = state.now - 6000;
        state.portfolio.authorizationEpoch++;
        state.adl.restartNote = '授权代次已切换';
        await route.fulfill({ json: state });
      });
      await page.clock.runFor(2200);
      await page.getByText('授权代次已切换', { exact: true }).waitFor();
    }
    await modal.locator('[data-stepup-modal-input]').fill('fixture');
    await modal.locator('[data-stepup-modal-submit]').click();
    if (changed) {
      await page.getByText(/未重发请求，请刷新后重新确认/).first().waitFor();
      assert.equal(writes.length, 1);
    } else {
      await button('开启 ADL 自动只减').waitFor();
      assert.deepEqual(writes, [writes[0], writes[0]]);
    }
    const result = await service.state('BINANCE');
    assert.equal(result.adl.enabled, changed);
    assert.equal(result.rebalance.config.enabled, true);
    assert.equal(orders.length, 2);
  });
});

test('CX-FRESH-REVOKE 到期后保护目标变更不沿用旧确认，不能关闭其他组合的规则', { timeout: 30000 }, async t => {
  const { page, service, button, refresh, toggle, writes, orders } = await protection(t, mobile);
  await refresh(6000);
  await button('停用 ADL 自动只减').click();
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    state.account.at = state.now - 6000;
    state.ownedPair = PAIR_PRESETS[1];
    state.rebalance.authorizedPair = pairKey(state.ownedPair);
    state.adl.restartNote = '授权目标变更';
    await route.fulfill({ json: state });
  });
  await page.clock.runFor(2200);
  await page.getByText('授权目标变更', { exact: true }).waitFor();
  await button('确认停用').click();
  await page.getByText('持仓或任务已变化，请重新确认', { exact: true }).waitFor();
  assert.equal(await toggle.isDisabled(), true);
  assert.equal(await button('停用 ADL 自动只减').isDisabled(), true);
  assert.deepEqual(writes, []);
  const state = await service.state('BINANCE');
  assert.equal(state.adl.enabled, true);
  assert.equal(state.rebalance.config.enabled, true);
  assert.equal(orders.length, 2);
});

test('CrossEx 分批开仓替身缺少持仓身份时仅保留首腿，不自动补空或恢复交易', async t => {
  const { service, orders, flags } = await tradingSite(t);
  flags.positionIdentities = undefined;
  flags.positionVersion = 'summary-only';
  const send = (op, data) => service.command(op, { requestId: 'missing-' + op, confirm: true, ...data }, 'fixture');
  await send('setup', { credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion });
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '6', slice: '2', intervalSec: 60, spreadBps: '-30', slippageBps: '10',
    capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId });
  await service.tick();
  assert.equal(orders.length, 1);
  await service.tick();
  const nextAt = service.readonlyState().job.autoResume?.nextAt;
  if (nextAt) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, nextAt - Date.now()) + 1));
    await service.tick();
  }
  const { job, owned } = await service.state('BINANCE');
  assert.deepEqual(orders.map(o => [o.venue, o.side, o.filled]), [['GATE', 'BUY', '2']]);
  assert.equal(job.status, 'review');
  assert.match(job.message, /^GATE 持仓编号或创建时间缺失或变化，请人工核对/);
  assert.equal(owned.GATE, '2');
  assert.equal(owned.BINANCE, '0');
});
