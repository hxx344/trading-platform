import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindAccounts, SESSION, settle } from '../../test/harness.ts';
import { OrderOwnerConflict } from '../../src/connector.ts';
import { createExecutor } from '../../src/executor.ts';
import { createNativeRules } from '../../src/native-spread/rules.ts';
import { SimulatedVenue } from '../../src/sim-venue.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../../src/simulation.ts';
import { json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

test('Bitget 与 Binance 自选挂单方，配对差额在桌面及手机可选择减空或补多，确认前不发送', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const symbol = 'BTCUSDT';
  let h, bg;
  const site = await serve(t, async harness => {
    h = harness;
    h.ex.close();
    const now = () => h.clock.now;
    bg = new SimulatedVenue('bitget', now);
    bg.listInstrument(h.binance.instruments.get(symbol), { bid: '98000', ask: '98001' });
    bg.openAccount('BG1114', { [symbol]: 'one-way' });
    h.ex = createExecutor({ store: h.store, now, nativeRules: createNativeRules, connectors: [h.binance, bg] });
    assert.ok(h.ex.acquire());
    h.ex.registerAccount(SIM_BINDINGS[0]);
    h.ex.registerAccount({ venue: 'bitget', environment: 'simulated', accountId: 'BG1114', accountMode: 'one-way', credentialVersion: 1 });
    await h.ex.refreshNativePortfolio();
    return { executor: h.ex };
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  const button = name => page.getByRole('button', { name, exact: true });
  const check = async (size, name, element) => {
    await element.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    if (process.env.TP_NATIVE_SCREENSHOTS) await page.screenshot({ path: join(process.env.TP_NATIVE_SCREENSHOTS, size.width + '-' + name + '.png') });
  };
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/bitget/binance');
  const venue = page.locator('#native-ticket').getByLabel('首腿挂单交易所');
  await page.getByLabel('每腿数量（BTC）').fill('0.01');
  for (const [size, side, name] of [[viewport, 'long', 'Bitget'], [mobile, 'short', 'Binance']]) {
    await page.setViewportSize(size);
    await venue.selectOption(side);
    await check(size, 'maker', venue);
    await button('预览双腿委托').click();
    const review = page.getByRole('region', { name: '原生交易预览' });
    await review.getByText(new RegExp('首腿被动挂单 · ' + name)).waitFor();
    assert.match(await review.innerText(), /按实际成交量以市价对冲/);
    assert.equal(h.ex.nativeState().jobs.length, 0);
    await button('返回修改').click();
  }
  bg.setPosition('BG1114', symbol, 'long', '0.007', '98000');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.01', '99001');
  await h.ex.refreshNativePortfolio();
  await page.reload();
  const balance = page.getByText('手动调平', { exact: true });
  await balance.click();
  for (const [size, action, name, order] of [[viewport, 'Binance 减空', '减仓', /Binance .*买入平空 0.003 BTC（只减仓）/],
    [mobile, 'Bitget 补多', '补齐', /Bitget .*买入开多 0.003 BTC/]]) {
    await page.setViewportSize(size);
    const choose = button(action + ' 0.003 BTC');
    await check(size, 'balance', choose);
    await choose.click();
    const panel = page.getByRole('region', { name: '单腿' + name });
    assert.equal(await panel.getByLabel('单腿数量').inputValue(), '0.003');
    await button('预览单腿' + name).click();
    await panel.getByText(order).waitFor();
    await check(size, 'balance-review', panel);
    assert.equal(h.ex.nativeState().jobs.length, 0);
    if (name === '减仓') await button('关闭单腿操作').click();
    else {
      await button('确认单腿补齐').click();
      assert.match(await page.getByRole('dialog').innerText(), order);
      assert.equal(h.ex.nativeState().jobs.length, 0);
      await button('确定发送').click();
      await panel.getByText(/已受理/).waitFor();
      const job = h.ex.nativeState().jobs[0], place = bg.place.bind(bg);
      bg.place = async (...args) => ({ ...await place(...args), status: 'acknowledged', filledQuantity: '0', averagePrice: null, terminal: false });
      bg.inject({ operation: 'query', mode: 'read-fail' });
      await h.ex.tickJobs();
      const card = page.locator('[data-oil-job="' + job.id + '"]');
      await card.getByText(/已记录 0，最终成交待核/).waitFor();
      assert.doesNotMatch(await card.innerText(), /已核实 0/);
      assert.equal((await settle(h, job.id)).status, 'completed');
    }
  }
  assert.equal(bg.position('BG1114', symbol, 'long'), '0.01');
  assert.equal(h.binance.calls.place, 0);
  assert.equal(bg.calls.place, 1);
});

test('原生旧任务交接后又出现异主，手机核对当前提示并再次确认，不发送新订单', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h, id;
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.03');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short', '0.01');
    const row = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0];
    const plan = await h.ex.nativePreview({ single: { baselineId: row.single.baselineId, source: 'binance', target: 'bybit',
      method: 'add', quantity: '0.01', slippageBps: 20 } }, SESSION);
    id = h.ex.confirm({ requestId: randomUUID(), previewId: plan.id, confirmLive: true }, SESSION).job.id;
    h.bybit.inject({ operation: 'place', mode: 'lost-response' });
    await h.ex.tickJobs();
    h.bybit.inject({ operation: 'query', mode: 'read-fail', times: 2 });
    h.advance(200_000);
    await h.ex.tickJobs();
    h.ex.acknowledge(id, randomUUID(), SESSION);
    h.bybit.query = async () => { throw new OrderOwnerConflict('read-failed', '异主'); };
    await h.ex.tickJobs();
    return { executor: h.ex };
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, mobile);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: ['BTCUSDT'] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.goto(site.origin + '/#/native-spread');
  const handoff = page.getByRole('button', { name: '已逐笔核实，确认交接' });
  await handoff.click({ timeout: 10000 });
  const modal = page.getByRole('dialog');
  assert.match(await modal.innerText(), /核查原单成交/);
  assert.equal(h.ex.jobView(id).nativeManualOnly, true);
  await modal.getByRole('button', { name: '确认', exact: true }).click();
  await handoff.waitFor({ state: 'hidden', timeout: 10000 });
  assert.equal(h.ex.jobView(id).nativeManualOnly, undefined);
  assert.equal(h.bybit.arrived.place, 1);
});

test('原生未配平单腿只回填，桌面补齐和手机只减均先预览再确认，保留人工标记', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const symbol = 'BTCUSDT';
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.05', '80000');
    await h.ex.refreshNativePortfolio();
    return {};
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  await page.goto(site.origin + '/#/native-spread');
  for (const [size, name, gap, desc, n] of [[viewport, '补齐', '0.05', /Bybit .*卖出开空 0.02 BTC/, 0], [mobile, '减仓', '0.03', /Binance .*卖出平多 0.02 BTC（只减仓）/, 1]]) {
    await page.setViewportSize(size);
    await button('带入' + name).click();
    const panel = page.getByRole('region', { name: '单腿' + name });
    const qty = panel.getByLabel('单腿数量');
    assert.equal(await qty.inputValue(), gap);
    assert.equal(h.ex.nativeState().jobs.length, n);
    await qty.fill('0.06');
    await button('预览单腿' + name).click();
    await panel.getByText('数量超过未配平缺口').waitFor();
    await qty.fill('0.02');
    await button('预览单腿' + name).click();
    await panel.getByText(/IOC 保护限价/).waitFor();
    assert.match(await panel.innerText(), desc);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.equal(await panel.locator('[style]').count(), 0);
    if (process.env.TP_NATIVE_SCREENSHOTS) {
      await panel.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.screenshot({ path: join(process.env.TP_NATIVE_SCREENSHOTS, size.width + '-single.png'), caret: 'initial' });
    }
    await button('确认单腿' + name).click();
    assert.match(await dialog.innerText(), desc);
    assert.equal(h.ex.nativeState().jobs.length, n);
    await button('确定发送').click();
    await panel.getByText(/已受理/).waitFor();
    const job = h.ex.nativeState().jobs[0];
    assert.equal(job.legs.length, 1);
    assert.equal((await settle(h, job.id)).status, 'completed');
    h.advance(500);
    await h.ex.refreshNativePortfolio();
    await page.reload();
  }
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'short'), '0.02');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), '0.03');
  await button('标记为手动').click();
  await button('取消标记').waitFor();
  assert.equal(await button('带入补齐').isDisabled(), true);
  assert.equal(await button('带入减仓').isDisabled(), true);
});

test('原生跨币单腿补齐在确认前提示不换汇，手机任务卡以 USDC 标明成交价和保护价', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const symbol = 'BTCUSDT';
  const site = await serve(t, async harness => {
    h = harness;
    h.ex.close();
    const now = () => h.clock.now, hl = new SimulatedVenue('hyperliquid', now);
    hl.listInstrument({ ...h.binance.instruments.get(symbol), settleAsset: 'USDC' }, { bid: '99000', ask: '99001' });
    hl.openAccount('HL3333', { [symbol]: 'one-way' });
    h.ex = createExecutor({ store: h.store, now, nativeRules: createNativeRules, connectors: [h.binance, hl] });
    assert.ok(h.ex.acquire());
    h.ex.registerAccount(SIM_BINDINGS[0]);
    h.ex.registerAccount({ venue: 'hyperliquid', environment: 'simulated', accountId: 'HL3333', accountMode: 'one-way', credentialVersion: 1 });
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.02', '80000');
    await h.ex.refreshNativePortfolio();
    return { executor: h.ex };
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, mobile);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(site.origin + '/#/native-spread');
  await button('带入补齐').click();
  const panel = page.getByRole('region', { name: '单腿补齐' });
  await panel.getByText(/跨币补齐.*不换汇/).waitFor();
  await button('预览单腿补齐').click();
  await panel.getByText(/保护限价 98802 USDC/).waitFor();
  await button('确认单腿补齐').click();
  assert.match(await page.getByRole('dialog').innerText(), /原仓以 USDT 结算，补齐仓以 USDC 结算.*不换汇/);
  await button('确定发送').click();
  await panel.getByText(/已受理/).waitFor();
  const job = h.ex.nativeState().jobs[0];
  assert.equal((await settle(h, job.id)).status, 'completed');
  await page.reload();
  await page.locator('#oilHistory > summary').click();
  const card = page.locator('[data-oil-job="' + job.id + '"]');
  assert.equal(await card.locator('[data-label="成交均价"]').innerText(), '99000 USDC');
  assert.equal(await card.locator('[data-label="价格保护界限"]').innerText(), '98802 USDC');
  assert.doesNotMatch(await card.innerText(), /ADR|海力士/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});
