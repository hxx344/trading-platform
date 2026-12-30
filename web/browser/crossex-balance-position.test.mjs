import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxView, layout, tradingSite } from './crossex-fixture.mjs';

test('CX-POS-BALANCE 旧式一键平衡预览与确认期间同量换仓或丢失身份均不发单', { timeout: 35000 }, async t => {
  const { site, service, positions, flags, orders } = await tradingSite(t);
  const send = (op, data) => service.command(op, { requestId: 'balance-id-' + op, confirm: true, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  flags.skipHedge = true;
  flags.rawHistory = true;
  const original = { GATE_FUTURE_KORU_USDT: ['101', '1700000000000'] };
  const reopened = { GATE_FUTURE_KORU_USDT: ['102', '1700000000000'] };
  const missing = { GATE_FUTURE_KORU_USDT: ['', ''] };
  flags.positionIdentities = original;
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
  const prior = orders.length;
  const originalVersion = (await service.state('BINANCE')).account.positionVersion;
  flags.positionIdentities = reopened;
  const reopenedVersion = (await service.state('BINANCE')).account.positionVersion;
  flags.positionIdentities = original;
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
    flags.positionIdentities = original;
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
    flags.positionIdentities = original;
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
