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
  flags.positionVersion = 'original';
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '100', slice: '100', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId });
  await service.tick();
  await send('control', { action: 'pause', jobId: (await service.state('BINANCE')).job.id });
  assert.deepEqual(positions, { GATE: '100', BINANCE: '0', OKX: '0' });
  const prior = orders.length;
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
  const accountRead = () => page.waitForResponse(async r => r.url().includes('/api/crossex/state?') && r.ok() &&
    (await r.json()).account?.positionVersion === flags.positionVersion);
  const refresh = async () => {
    const read = accountRead();
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await read;
  };
  // 模拟预览读到了另一个同量仓位。不能把迟到的预览交给用户确认。
  await page.route('**/api/crossex/balance-preview', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.account.positionVersion = 'reopened';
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
    flags.positionVersion = hedge ? undefined : 'reopened';
    await refresh();
    await confirm.waitFor({ state: 'hidden' });
    flags.positionVersion = 'original';
    await refresh();
    assert.equal(await confirm.count(), 0, '恢复原读数也不能重新使用旧预览');
    await preview.click();
    await confirm.click();
    await sendOrder.waitFor();
    await layout(page, size.width + '-balance-identity');
    flags.positionVersion = hedge ? 'reopened' : undefined;
    await accountRead();
    await confirm.waitFor({ state: 'hidden' });
    await sendOrder.click();
    await page.getByText(/一键平衡预览已失效/).waitFor();
    assert.equal(writes.length, 0);
    assert.equal(orders.length, prior);
    assert.equal((await service.state('BINANCE')).owned.GATE, '100');
    flags.positionVersion = 'original';
    await refresh();
  }
  flags.skipHedge = false;
  await preview.click();
  await confirm.click();
  await sendOrder.click();
  await page.getByText(/双腿已一键平衡并核实持仓/).first().waitFor();
  assert.equal(writes.length, 1);
  assert.equal(orders.length, prior + 1);
  assert.deepEqual(positions, { GATE: '100', BINANCE: '-100', OKX: '0' });
  assert.deepEqual((await service.state('BINANCE')).owned, positions);
});
