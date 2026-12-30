import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxView, layout, tradingSite } from './crossex-fixture.mjs';

async function pausedResidual(t) {
  const { site, service, positions, flags, orders } = await tradingSite(t);
  const send = (op, data) => service.command(op, { requestId: 'balance-id-' + op, confirm: true, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  flags.skipHedge = true;
  flags.rawHistory = true;
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '100', slice: '100', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId });
  await service.tick();
  const state = await service.state('BINANCE');
  assert.equal(state.historyLoaded, true);
  assert.equal(state.historyError, null);
  assert.ok(state.orders.some(o => o.text === orders.at(-1).text && o.status === 'CANCELLED' && o.filled === '0'));
  assert.deepEqual(state.trades.map(t => [t.orderId, t.qty]), [[orders[0].id, '100']]);
  assert.equal(state.job.status, 'running');
  await send('control', { action: 'pause', jobId: state.job.id });
  assert.deepEqual(positions, { GATE: '100', BINANCE: '0', OKX: '0' });
  return { site, service, positions, flags, orders, send };
}

test('CX-POS-BALANCE-MANUAL 旧批换仓撤权后按新手动原号核仓，确认前后再换仓仍拒绝', async t => {
  for (const phase of ['同仓', '确认前换仓', '成交后换仓', '核仓中断', '核仓中断后换仓']) await t.test(phase, async t => {
    const { service, flags, orders, positions, send } = await pausedResidual(t);
    const prior = orders.length;
    flags.reopenKoru('GATE');
    const changed = await service.state('BINANCE');
    assert.ok(!changed.job.autoResume);
    flags.skipHedge = false;
    const view = await service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, 'fixture');
    assert.equal(view.account.positionVersion, changed.account.positionVersion);
    const confirm = () => send('balance', { previewId: view.previewId });
    if (phase === '确认前换仓') {
      flags.reopenKoru('GATE');
      await assert.rejects(confirm(), /持仓身份|重新预览/);
      assert.equal(orders.length, prior);
      assert.equal(positions.BINANCE, '0');
      return;
    }
    const interrupted = phase.startsWith('核仓中断');
    if (phase === '成交后换仓' || interrupted) {
      // 替身落下本次成交后、查原号前，注入核仓断线或未参与下单的 Gate 腿再次换仓。
      const append = orders.push.bind(orders);
      orders.push = order => {
        const length = append(order);
        if (interrupted) flags.accountOffline = true;
        else flags.reopenKoru('GATE');
        return length;
      };
    }
    const receipt = await confirm();
    if (interrupted) {
      assert.match(receipt.message, /成交后持仓暂未能核实/);
      assert.equal(service.readonlyState().job.status, 'review');
      flags.accountOffline = false;
      const reconcile = () => send('control', { requestId: 'manual-check', action: 'reconcile', jobId: changed.job.id });
      if (phase === '核仓中断后换仓') {
        flags.reopenKoru('GATE');
        await assert.rejects(reconcile(), /持仓身份已变化/);
      } else await reconcile();
    }
    await service.tick();
    const after = await service.state('BINANCE');
    assert.equal(orders.length, prior + 1);
    assert.equal(orders.at(-1).filled, '100');
    assert.equal(after.job.lastOrders[0].text, orders.at(-1).text);
    assert.deepEqual(positions, { GATE: '100', BINANCE: '-100', OKX: '0' });
    assert.deepEqual(after.owned, positions);
    assert.ok(!after.job.autoResume);
    if (phase === '同仓' || phase === '核仓中断') {
      if (!interrupted) assert.match(receipt.message, /双腿已一键平衡并核实持仓/);
      assert.equal(after.job.status, 'completed');
    } else {
      if (!interrupted) assert.match(receipt.message, /持仓身份已变化/);
      assert.equal(after.job.status, 'review');
    }
  });
});

test('CX-POS-BALANCE 旧式一键平衡预览与确认期间同量换仓或丢失身份均不发单', { timeout: 35000 }, async t => {
  const { site, service, positions, flags, orders } = await pausedResidual(t);
  const reopened = { GATE_FUTURE_KORU_USDT: ['102', String(orders[0].at)] };
  const missing = { GATE_FUTURE_KORU_USDT: ['', ''] };
  const prior = orders.length;
  const originalVersion = (await service.state('BINANCE')).account.positionVersion;
  flags.positionIdentities = reopened;
  const reopenedVersion = (await service.state('BINANCE')).account.positionVersion;
  delete flags.positionIdentities;
  assert.match(originalVersion, /^[a-f0-9]{64}$/);
  assert.match(reopenedVersion, /^[a-f0-9]{64}$/);
  assert.notEqual(originalVersion, reopenedVersion);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site);
  const writes = [];
  page.on('request', req => {
    if (req.url().endsWith('/write/crossex/balance')) writes.push(req.postDataJSON());
  });
  await page.goto(site.origin + '/#/crossex');
  await cxView(page, '风险');
  const button = name => page.getByRole('button', { name, exact: true });
  const preview = button('预览一键平衡');
  const confirm = button('确认一键平衡');
  const sendOrder = button('确认发送一键平衡委托');
  const accountRead = version => page.waitForResponse(async r => {
    if (!r.url().includes('/api/crossex/state?') || !r.ok()) return false;
    const { account } = await r.json();
    return account?.positions.GATE === '100' && account.positionVersion === version;
  });
  const refresh = async version => {
    const read = accountRead(version);
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await read;
  };
  // 模拟预览读到了另一个同量仓位。不能把迟到的预览交给用户确认。
  await page.route('**/api/crossex/balance-preview', async route => {
    const response = await route.fetch();
    const body = await response.json();
    assert.equal(response.ok(), true);
    assert.equal(body.account.positionVersion, originalVersion);
    body.account.positionVersion = reopenedVersion;
    await route.fulfill({ json: body });
  }, { times: 1 });
  await preview.click();
  const denied = page.getByText(/一键平衡预览.*重新预览/).first();
  await denied.or(confirm).first().waitFor();
  assert.equal(await confirm.count(), 0, '不同仓位的预览不得进入确认');
  await denied.waitFor();

  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    const hedge = size === mobile;
    if (hedge) await button('补齐缺失腿（新开仓）').click();
    await preview.click();
    await confirm.waitFor();
    flags.positionIdentities = hedge ? missing : reopened;
    await refresh(hedge ? undefined : reopenedVersion);
    await confirm.waitFor({ state: 'hidden' });
    delete flags.positionIdentities;
    await refresh(originalVersion);
    assert.equal(await confirm.count(), 0, '恢复原读数也不能重新使用旧预览');
    await preview.click();
    await confirm.click();
    await sendOrder.waitFor();
    await page.getByRole('dialog').getByText(hedge ? /Binance 卖出 100 股（开仓）/ : /Gate 卖出 100 股（只减）/).waitFor();
    await layout(page, size.width + '-balance-identity');
    flags.positionIdentities = hedge ? reopened : missing;
    await accountRead(hedge ? reopenedVersion : undefined);
    await confirm.waitFor({ state: 'hidden' });
    await sendOrder.click();
    await page.getByText(/一键平衡预览已失效/).waitFor();
    assert.equal(writes.length, 0);
    assert.equal(orders.length, prior);
    assert.deepEqual(positions, { GATE: '100', BINANCE: '0', OKX: '0' });
    assert.equal((await service.state('BINANCE')).owned.GATE, '100');
    delete flags.positionIdentities;
    await refresh(originalVersion);
  }
  flags.skipHedge = false;
  await preview.click();
  await confirm.click();
  await sendOrder.click();
  await page.getByText(/双腿已一键平衡并核实持仓/).first().waitFor();
  assert.equal(writes.length, 1);
  assert.equal(orders.length, prior + 1);
  assert.equal(orders.at(-1).reduceOnly, false);
  assert.deepEqual(positions, { GATE: '100', BINANCE: '-100', OKX: '0' });
  assert.deepEqual((await service.state('BINANCE')).owned, positions);
});
