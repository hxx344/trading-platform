import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxDepth, cxPick, cxRecord, cxTask, cxView, layout, tradingSite } from './crossex-fixture.mjs';

async function chooseShort(page, venue) {
  await cxPick(page);
  await page.getByRole('button', { name: 'Gate KORU 多 + ' + (venue === 'Binance' ? 'BN' : venue) + ' KORU 空 (1:1)' }).click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText(venue + ' · 空').waitFor();
}

const taskButton = (page, name) => page.locator('.cx-progress').getByRole('button', { name, exact: true });

test('#281 CrossEx 通用 Maker 挂单准入价差、IOC 试算与暂停任务，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'generic-maker-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const ticket = page.locator('.cx-ticket'), dialog = page.getByRole('dialog');
  const click = name => page.getByRole('button', { name, exact: true }).click();
  await page.goto(site.origin + '/#/crossex');
  await click('普通 Maker 挂单 + 市价 对冲');
  assert.equal(await ticket.getByLabel('最低价差').count(), 1);
  await ticket.getByRole('group', { name: '挂单腿' }).getByRole('button', { name: 'BN KORU 空' }).click();
  await ticket.getByLabel('挂单准入价差').fill('5');
  const continuous = /确认撤单且零成交后，在 24 小时授权内持续追价/;
  await ticket.getByText(continuous).waitFor();
  await ticket.getByText(/实际成交价差可能低于门槛/).waitFor();
  await ticket.getByText(/挂单时预估价差/).waitFor();
  assert.doesNotMatch(await ticket.innerText(), /最低价差|限价最差价差/);
  await layout(page, '1280-generic-maker-admission');
  await click('预览实盘开仓');
  const preview = ticket.locator('.cx-preview');
  await preview.getByText(/挂单准入价差 5 bp/).waitFor();
  assert.match(await preview.innerText(), /IOC 试算限价/);
  assert.match(await preview.innerText(), /持续追价[\s\S]*优先补差/);
  assert.match(await preview.innerText(), /无需 RPI 权限，拒单不换模式。单笔挂单最长 45 秒/);
  assert.doesNotMatch(await preview.innerText(), /最多追价 8 次|零头最多累计/);
  await page.setViewportSize(mobile);
  await cxView(page, '委托');
  await layout(page, '390-generic-maker-preview');
  await click('确认实盘计划');
  assert.match(await dialog.innerText(), continuous);
  assert.match(await dialog.innerText(), /挂单准入价差 5 bp[\s\S]*实际成交价差可能低于门槛/);
  assert.match(await dialog.innerText(), /按原号核清本批实际成交.*至少 3 次.*至少 3 秒.*只减本批.*证据不全转人工/);
  await click('确认发送实盘委托');
  await cxTask(page);
  await page.locator('.cx-progress').getByText(/挂单准入价差 5 bp/).waitFor();
  await page.locator('.cx-progress').getByText(/优先补差/).waitFor();
  const active = (await service.state('BINANCE')).job;
  assert.equal(active.autoResume.continuousRepriceUntil, active.validUntil);
  await click('暂停');
  await click('确认暂停');
  await taskButton(page, '继续执行').click();
  assert.match(await dialog.innerText(), /持续追价[\s\S]*优先补差/);
  await click('确认继续实盘');
  await page.locator('.cx-progress').getByRole('button', { name: '暂停', exact: true }).waitFor();
  const resumed = (await service.state('BINANCE')).job;
  assert.equal(resumed.autoResume.continuousRepriceUntil, resumed.validUntil);
  await click('暂停');
  await click('确认暂停');
  await taskButton(page, '继续执行').click();
  await click('取消');
  await taskButton(page, '修改参数').click();
  const editor = page.getByRole('form', { name: '修改暂停任务' });
  await editor.getByLabel('挂单准入价差').fill('8');
  await editor.getByText(/实际成交价差可能低于门槛/).waitFor();
  await chooseShort(page, 'OKX');
  await chooseShort(page, 'Binance');
  await cxTask(page);
  await editor.waitFor();
  assert.equal(await editor.getByLabel('挂单准入价差').inputValue(), '8');
  await click('保存参数');
  assert.match(await dialog.innerText(), /挂单准入价差 8 bp/);
  assert.equal(orders.length, 0);
});

test('CrossEx 旧版普通 Maker 执行参数保留 8 次，手动继续确认后才切换持续追价', async t => {
  const { site, service, orders } = await tradingSite(t);
  const send = (op, payload) => service.command(op, { confirm: true, requestId: 'old-maker-' + op, ...payload }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', mode: 'maker', makerLeg: 'B', qty: '20', slice: '10', intervalSec: 1,
    spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId, mode: 'maker', makerLeg: 'B' });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const progress = page.locator('.cx-progress');
  await cxTask(page);
  await click('执行参数');
  await progress.getByText(/核实零成交后最多追价 8 次/).waitFor();
  assert.doesNotMatch(await progress.innerText(), /持续追价/);
  await click('暂停');
  await click('确认暂停');
  await taskButton(page, '继续执行').click();
  assert.match(await page.getByRole('dialog').innerText(), /在 24 小时授权内持续追价/);
  await click('确认继续实盘');
  await progress.getByRole('button', { name: '暂停', exact: true }).waitFor();
  await progress.getByText(/在 24 小时授权内持续追价/).waitFor();
  assert.doesNotMatch(await progress.innerText(), /最多追价 8 次/);
  assert.equal(orders.length, 0);
});

test('CrossEx POWER 只减平仓继续前说明持续追价，确认后保留已平进度，1280 / 390', async t => {
  const { site, service, flags, orders } = await tradingSite(t);
  const pair = { id: 'custom', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_POWER_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_POWER_USDT', side: 'SHORT' } };
  const portfolioKey = pairKey(pair);
  flags.positionsBySymbol = { [pair.legA.symbol]: '0', [pair.legB.symbol]: '0' };
  flags.wideSpread = false;
  const send = (op, data) => service.command(op, { confirm: true, requestId: 'power-' + op + orders.length, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  for (const action of ['open', 'close']) {
    const mode = action === 'open' ? 'fok' : 'maker';
    const { previewId } = await service.preview({ action, mode, pair, short: 'BINANCE', qty: '20000',
      slice: action === 'open' ? '20000' : '7820', intervalSec: 60, spreadBps: '-50', slippageBps: '30',
      capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0' }, 'fixture');
    await send('start', { previewId, mode, portfolioKey });
    await service.tick();
  }
  const state = () => service.state('BINANCE', 'fixture', { pair });
  const old = (await state()).job;
  assert.equal(old.done, '7820', old.message);
  assert.equal(old.autoResume.continuousRepriceUntil, undefined);
  await send('control', { action: 'pause', portfolioKey, jobId: old.id });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const progress = page.locator('.cx-progress'), dialog = page.getByRole('dialog');
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false,
    items: [pair.legA, pair.legB].map(({ venue, symbol }) => ({ venue, symbol, base: 'POWER', quote: 'USDT', supportCross: true })) } }));
  await page.goto(site.origin + '/#/crossex/' + pair.legA.symbol + '/' + pair.legB.symbol);
  await cxTask(page);
  await taskButton(page, '继续执行').click();
  assert.match(await dialog.innerText(), /主腿剩余 12180 POWER[\s\S]*只减平仓[\s\S]*持续追价[\s\S]*平仓补差只减仓/);
  assert.doesNotMatch(await dialog.innerText(), /最多追价 8 次|重新开多/);
  await layout(page, '1280-power-reprice');
  await page.setViewportSize(mobile);
  await layout(page, '390-power-reprice');
  await click('确认继续实盘');
  await progress.getByRole('button', { name: '暂停', exact: true }).waitFor();
  await click('执行参数');
  await progress.getByText(/在 24 小时授权内持续追价/).waitFor();
  const resumed = (await state()).job;
  assert.equal(resumed.id, old.id);
  assert.equal(resumed.done, '7820');
  assert.equal(resumed.autoResume.continuousRepriceUntil, resumed.validUntil);
  await taskButton(page, '停止任务').click();
  await click('确认停止任务');
  await progress.getByRole('button', { name: '填入平仓计划' }).click();
  await click('单次');
  await click('预览实盘平仓');
  await page.locator('.cx-preview').getByText(/持续追价/).waitFor();
  await click('确认实盘计划');
  assert.match(await dialog.innerText(), /只减平仓[\s\S]*持续追价[\s\S]*主腿 12180 POWER/);
  assert.doesNotMatch(await dialog.innerText(), /最多追价 8 次|自动继续|平仓补差/);
  await click('确认发送实盘委托');
  await cxTask(page);
  await progress.getByRole('button', { name: '暂停', exact: true }).waitFor();
  const single = (await state()).job;
  assert.equal(single.singleCloseRepriceUntil, single.validUntil);
  assert.equal(single.autoResume, undefined);
  assert.equal(orders.length, 4);

  // Simulate the later review snapshot without placing another order.
  const revision = (await state()).revision + 1;
  const writes = [];
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, revision, job: { ...body.job, status: 'review',
      nextAt: null, singleCloseRepriceUntil: undefined, message: '平仓原号的迟到推送与核零记录冲突' } } });
  });
  await page.route('**/api/trade-requests/v1/write/crossex/control', async route => {
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { message: '已确认替身操作' } });
  });
  await page.reload();
  await cxTask(page);
  await progress.getByText(/迟到推送与核零记录冲突/).waitFor();
  await click('已在外部全平');
  await click('确认已全平并交接');
  await page.getByText('已确认替身操作', { exact: true }).first().waitFor();
  assert.equal(writes[0].action, 'handoff');
  assert.equal(writes[0].revision, revision);
  await click('核实归属并停止');
  assert.match(await dialog.innerText(), /迟到推送与核零记录冲突[\s\S]*按原号核对成交和两腿实仓/);
  const reply = page.waitForResponse('**/api/trade-requests/v1/write/crossex/control');
  await click('确认核实归属并停止');
  const confirmed = (await reply).request().postDataJSON();
  assert.equal(confirmed.jobId, single.id);
  assert.equal(confirmed.action, 'stop');
  assert.equal(confirmed.revision, revision);
  await page.unrouteAll({ behavior: 'wait' });
  await page.close();
});

test('CrossEx 普通 Maker 无 RPI 权限，模式切换、Binance 分时开平、暂停继续与历史，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, orders, positions } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'maker-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const preview = page.locator('.cx-preview'), progress = page.locator('.cx-progress');
  const dialog = page.getByRole('dialog'), maker = '普通 Maker 挂单 + 市价 对冲';
  await page.goto(site.origin + '/#/crossex');
  await click('按股数');
  await page.getByLabel('每腿总股数').fill('5');
  await page.getByLabel('每批上限').fill('3');
  await page.getByLabel('批次间隔').fill('1');
  await click('预览实盘开仓');
  await preview.getByText(/双腿限价 FOK/).waitFor();
  await click(maker);
  assert.equal(await preview.count(), 0);
  await page.getByText(/在 Gate KORU 多 挂普通限价单（POC），无需 RPI 权限/).waitFor();
  await page.locator('.cx-ticket').getByText(/Binance 市价对冲（末档参考/).waitFor();
  await click('预览实盘开仓');
  await preview.getByText(/普通 Maker 挂单价.*Binance 市价立即对冲（当前吃单末档 .*无保护限价）/).waitFor();
  assert.match(await preview.innerText(), /无需 RPI 权限，拒单不换模式。挂单最长 45 秒，零头最多累计 2 秒/);
  // Switching Binance <-> OKX clears active preview and updates mode label (+ 市价 <-> + IOC)
  await chooseShort(page, 'OKX');
  assert.equal(await preview.count(), 0);
  assert.equal(await button('普通 Maker 挂单 + IOC 对冲').getAttribute('aria-pressed'), 'true');
  await chooseShort(page, 'Binance');
  assert.equal(await button(maker).getAttribute('aria-pressed'), 'true');
  // slice > maxMarket (40000) shows error and blocks preview
  await page.getByLabel('每腿总股数').fill('50000');
  await page.getByLabel('每批上限').fill('50000');
  await page.locator('.cx-ticket').getByText('单笔超过市价单上限，请调低每批股数').waitFor();
  assert.equal(await page.getByRole('region', { name: '首批成本比较' }).count(), 0);
  assert.ok(await button('预览实盘开仓').isDisabled());
  await page.getByLabel('每腿总股数').fill('5');
  await page.getByLabel('每批上限').fill('3');
  await click('RPI 挂单 + 市价 对冲');
  assert.equal(await preview.count(), 0);
  assert.ok(await button('预览实盘开仓').isDisabled());
  await click(maker);
  for (const closing of [false, true]) {
    if (closing) {
      await cxView(page, '委托');
      await click('双 FOK');
      await cxTask(page);
      await click('填入平仓计划');
      // 填入平仓计划沿用刚保存的分批设置。重设为相同的两批，独立检查平仓编辑。
      assert.equal(await page.getByLabel('每批上限').inputValue(), '2');
      await page.getByLabel('每批上限').fill('3');
      await page.getByLabel('批次间隔').fill('1');
      await page.getByLabel('挂单前对冲滑点上限').fill('10');
    }
    assert.equal(await button(maker).getAttribute('aria-pressed'), 'true');
    await click(closing ? '预览实盘平仓' : '预览实盘开仓');
    await preview.getByText(/普通 Maker 挂单价.*Binance 市价立即对冲（当前吃单末档 .*无保护限价）/).waitFor();
    assert.match(await preview.innerText(), /每批最多 3 股，间隔 1 秒/);
    assert.match(await preview.innerText(), /Binance 市价立即对冲.*无保护限价/);
    assert.match(await preview.innerText(), /单批最多 3 股 未对冲.*可能留下残腿/);
    if (!closing) {
      await layout(page, '1280-maker');
      await page.setViewportSize(mobile);
      await cxView(page, '委托');
      await layout(page, '390-maker');
    }
    await click('确认实盘计划');
    assert.match(await dialog.innerText(), /Gate 普通 Maker 挂单，Binance 按实际成交增量立即用市价单对冲（无保护限价）/);
    if (closing) {
      assert.match(await dialog.innerText(), /分批平仓.*卖出 Gate，买入 Binance[\s\S]*规则明确拒单且零成交.*Gate 按差额重新开多.*保证金/);
      assert.match(await preview.innerText(), /不计入已平股数/);
      await layout(page, '390-close-restore');
      await page.setViewportSize(viewport);
      await layout(page, '1280-close-restore');
    }
    await click('确认发送实盘委托');
    await cxTask(page);
    await progress.getByText('执行中', { exact: true }).waitFor();
    if (closing) assert.equal(service.readonlyState().job.autoResume.restoreClose.base, '5');
    assert.match(await progress.locator('h2').innerText(), /Gate \/ Binance · 普通 Maker \+ 市价/);
    assert.match(await progress.innerText(), /挂单前滑点 10 bp/);
    await service.tick();
    await refresh();
    await progress.getByText(/已配对 3 \/ 5 股/).waitFor();
    const margin = progress.getByRole('group', { name: '预计占用保证金' });
    if (closing) assert.equal(await margin.count(), 0);
    else await margin.getByText('4.58 USDT').waitFor();
    {
      await click('暂停');
      assert.match(await dialog.innerText(), /撤销 Gate 普通 Maker 余单.*触发市价对冲/);
      await click('确认暂停');
      const before = orders.length;
      await taskButton(page, '修改参数').click();
      const editor = page.getByRole('form', { name: '修改暂停任务' });
      assert.equal(await editor.getByLabel('每腿总量').inputValue(), '5');
      await editor.getByLabel('每批上限').fill('2');
      await editor.getByLabel('最低价差').fill('1.5');
      await editor.getByLabel('批次间隔').fill('8');
      await editor.getByLabel('挂单前对冲滑点上限').fill('8');
      assert.equal(await button('继续执行').count(), 0);
      await page.setViewportSize(closing ? mobile : viewport);
      await layout(page, closing ? '390-edit-close' : '1280-edit-open');
      if (process.env.TP_CROSSEX_SCREENSHOTS) await editor.screenshot({ path: 'output/playwright/edit-' + (closing ? 'close' : 'open') + '.png', caret: 'initial' });
      await click('保存参数');
      assert.match(await dialog.innerText(), /已完成 3，剩余 2 → 2[\s\S]*每批最多 2 股，间隔 8 秒[\s\S]*最低价差 1.5 bp/);
      await click('确认保存');
      await progress.getByText(/任务参数已保存/).first().waitFor();
      assert.equal(orders.length, before);
      assert.equal(service.readonlyState().job.status, 'paused');
      await page.setViewportSize(mobile);
      await taskButton(page, '继续执行').click();
      assert.match(await dialog.innerText(), /每腿剩余 2 股.*[\s\S]*Gate 普通 Maker 挂单，Binance/);
      assert.match(await dialog.innerText(), /最低价差 1.5 bp/);
      if (closing) assert.match(await dialog.innerText(), /Gate 按差额重新开多/);
      await click('确认继续实盘');
      await progress.getByText('执行中', { exact: true }).waitFor();
      if (closing) assert.equal(service.readonlyState().job.autoResume.restoreClose.done, '3');
    }
    const due = service.readonlyState().job.nextAt;
    if (due > Date.now()) await new Promise(resolve => setTimeout(resolve, due - Date.now() + 5));
    await service.tick();
    await refresh();
    await progress.getByText('已完成', { exact: true }).waitFor();
    assert.deepEqual(orders.slice(-4).map(o => [o.venue, o.side, o.orderType ?? 'LIMIT', o.tif, o.price === '', o.qty, o.reduceOnly]), ['3', '2'].flatMap(qty => [
      ['GATE', closing ? 'SELL' : 'BUY', 'LIMIT', 'POC', false, qty, closing],
      ['BINANCE', closing ? 'BUY' : 'SELL', 'MARKET', 'IOC', true, qty, closing],
    ]));
  }
  assert.deepEqual(positions, { GATE: '0', BINANCE: '0', OKX: '0' });
  await cxRecord(page, '历史委托');
  await page.locator('.cx-history tbody tr').first().waitFor();
  const orderText = await page.locator('.cx-history').innerText();
  assert.match(orderText, /委托价 \/ 均价/);
  assert.match(orderText, /卖 · 市价/);
  assert.match(orderText, /市价 \/ 10\.01/);
  assert.doesNotMatch(orderText, /保护价 0/);
  await cxRecord(page, '成交记录');
  const pairs = page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + 市价' });
  await pairs.nth(3).waitFor();
  assert.equal(await pairs.count(), 4);
  await layout(page, '390-maker-history');

  // Verify Binance in-flight MARKET hedge progress renders 市价单（无保护限价） and never 保护价 0,
  // legacy LIMIT/IOC pair keeps + IOC label, and pure delayed FOK repair renders + FOK 补对冲
  const legacyBatch = '99999999-1111-2222-3333-444444444444';
  const fokOnlyBatch = '88888888-1111-2222-3333-444444444444';
  const legacyOrders = [
    { id: '901', venue: 'GATE', side: 'BUY', tif: 'POC', text: 'koru-m-' + legacyBatch, qty: '2', filled: '2', price: '10', average: '10', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 5000 },
    { id: '902', venue: 'BINANCE', side: 'SELL', tif: 'IOC', text: 'koru-i-' + legacyBatch + '-0000000000000001', qty: '2', filled: '2', price: '10.02', average: '10.02', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 4900 },
    { id: '903', venue: 'GATE', side: 'BUY', tif: 'POC', text: 'koru-m-' + fokOnlyBatch, qty: '2', filled: '2', price: '10', average: '10', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 4000 },
    { id: '904', venue: 'BINANCE', side: 'SELL', tif: 'FOK', text: 'koru-h-' + fokOnlyBatch + '-0000000000000001', qty: '2', filled: '2', price: '10.02', average: '10.02', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 3900 },
  ];
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: {
      ...body, pendingId: '5', pendingFill: '1.5', iocId: '6', iocFill: '0', iocPositive: true,
      orders: [...body.orders, ...legacyOrders],
      job: { ...body.job, status: 'review', message: '市价对冲待核', done: '0', batches: 0,
        pending: orders[0], makerFilled: '1.5', ioc: { ...orders[1], qty: '1.5', price: '', orderType: 'MARKET', tif: 'IOC' } },
    } });
  });
  await refresh();
  await page.locator('.cx-pairs').getByText('普通 Maker + FOK 补对冲').waitFor();
  assert.equal(await page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + 市价' }).count(), 4);
  assert.equal(await page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + IOC' }).count(), 1);
  assert.equal(await page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + FOK 补对冲' }).count(), 1);
  await cxTask(page);
  await progress.getByText(/Binance 市价 卖 1\.5 股，市价单（无保护限价）/).waitFor();
  assert.doesNotMatch(await progress.innerText(), /保护价/);
  await layout(page, '390-maker-pending');
  await page.setViewportSize(viewport);
  await layout(page, '1280-maker-pending');
});

test('CrossEx 普通 Maker 部成后手工授权补对冲，待补目标与 Gate 已成量分开，历史标注实际 FOK', async t => {
  const { site, service, flags, orders, positions } = await tradingSite(t);
  const send = (op, data) => service.command(op, { confirm: true, requestId: 'maker-partial-' + op, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  flags.iocFill = '4';
  const preview = await service.preview({ mode: 'maker', action: 'open', short: 'BINANCE', qty: '10', slice: '10',
    intervalSec: 60, spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20',
    feeBps: '7.5', dividend: '0' }, 'fixture');
  await send('start', { previewId: preview.previewId, mode: 'maker' });
  await service.tick();
  assert.deepEqual(positions, { GATE: '10', BINANCE: '-4', OKX: '0' });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const progress = page.locator('.cx-progress');
  await page.goto(site.origin + '/#/crossex');
  await cxTask(page);
  await click('继续等价差补对冲');
  await click('确认继续等价差补对冲');
  await progress.getByText('待补对冲', { exact: true }).waitFor();
  await progress.locator('.cx-leg').nth(1).getByText('FOK 补对冲').waitFor();
  assert.match(await progress.innerText(), /本轮目标 6 股.*本轮已补 0 股，当前待补 6 股/);
  assert.doesNotMatch(await progress.innerText(), /Gate 已成 6 股/);
  await service.tick();
  assert.deepEqual(orders.map(o => [o.orderType ?? 'LIMIT', o.tif, o.filled]), [
    ['LIMIT', 'POC', '10'], ['MARKET', 'IOC', '4'], ['LIMIT', 'FOK', '6'],
  ]);
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await progress.getByText('已完成', { exact: true }).waitFor();
  await cxRecord(page, '成交记录');
  await page.locator('.cx-pairs').getByText('普通 Maker + 市价 · 含 FOK 补对冲').waitFor();
  await layout(page, '390-maker-repair');
});

test('CrossEx 明确选择 RPI，预览防串、暂停恢复、OKX 等股开平与双未决提示，1280 / 390', async t => {
  const { site, service, orders, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'rpi-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const progress = page.locator('.cx-progress');
  const preview = page.locator('.cx-preview');
  const dialog = page.getByRole('dialog');
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const start = async () => {
    await click('确认实盘计划');
    assert.match(await dialog.innerText(), /Gate RPI 挂单，OKX.*限价 IOC 对冲/);
    await click('确认发送实盘委托');
    await cxTask(page);
    await progress.getByText('执行中', { exact: true }).waitFor();
    assert.match(await progress.locator('h2').innerText(), /Gate \/ OKX · RPI \+ IOC/);
  };
  await page.goto(site.origin + '/#/crossex');
  assert.equal(await button('双 FOK').getAttribute('aria-pressed'), 'true');
  await click('按股数');
  await page.getByLabel('每腿总股数').fill('5');
  await click('单次');
  await click('预览实盘开仓');
  await preview.getByText(/双腿限价 FOK/).waitFor();
  await click('RPI 挂单 + 市价 对冲');
  assert.equal(await preview.count(), 0);
  assert.ok(await button('预览实盘开仓').isDisabled());
  flags.supportRpi = true;
  await chooseShort(page, 'OKX');
  assert.equal(await button('RPI 挂单 + IOC 对冲').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByLabel('每腿参考金额').inputValue(), '');
  await click('按股数');
  await page.getByLabel('每腿总股数').fill('5');
  await click('单次');
  await page.locator('.cx-ticket').getByText(/OKX KORU 空 IOC 保护价/).waitFor();
  await page.route('**/api/crossex/preview', async route => {
    const body = await (await route.fetch()).json();
    assert.equal(body.plan.mode, 'rpi');
    delete body.plan.mode;
    await route.fulfill({ json: body });
  }, { times: 1 });
  await click('预览实盘开仓');
  await page.getByText(/执行模式不一致/).waitFor();
  assert.equal(await preview.count(), 0);
  await click('预览实盘开仓');
  await preview.getByText(/Gate RPI 挂单价.*OKX IOC 保护价/).waitFor();
  assert.match(await preview.innerText(), /需 RPI 做市权限，拒单不换模式。挂单最长 45 秒，零头最多累计 2 秒/);
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.evaluate(() => window.scrollTo(0, 0));
  await layout(page, '1280-rpi');
  await page.setViewportSize(mobile);
  await cxView(page, '委托');
  await layout(page, '390-rpi');
  await start();
  await click('暂停');
  assert.match(await dialog.innerText(), /撤销 Gate RPI 余单/);
  await click('确认暂停');
  await taskButton(page, '继续执行').click();
  assert.match(await dialog.innerText(), /Gate RPI 挂单，OKX/);
  await click('确认继续实盘');
  await progress.getByText('执行中', { exact: true }).waitFor();
  await service.tick();
  await refresh();
  await progress.getByText(/已配对 5 \/ 5 股/).waitFor();
  assert.deepEqual(orders.map(o => [o.venue, o.side, o.tif, o.reduceOnly]), [
    ['GATE', 'BUY', 'RPI', false], ['OKX', 'SELL', 'IOC', false],
  ]);
  await click('填入平仓计划');
  await click('预览实盘平仓');
  await preview.getByText(/只减平仓.*卖出 Gate，买入 OKX/).waitFor();
  await start();
  await service.tick();
  await refresh();
  await progress.getByText('已完成', { exact: true }).waitFor();
  assert.deepEqual(orders.slice(2).map(o => [o.venue, o.side, o.tif, o.reduceOnly]), [
    ['GATE', 'SELL', 'RPI', true], ['OKX', 'BUY', 'IOC', true],
  ]);
  await cxRecord(page, '成交记录');
  const pairs = page.locator('.cx-pairs tbody tr');
  await pairs.first().waitFor();
  assert.equal(await pairs.filter({ hasText: 'RPI + IOC' }).count(), 2);
  await cxRecord(page, '双腿持仓');
  await cxTask(page);

  // Replay a disconnected, partially filled pair. Never offer FOK absence proof or external handoff.
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: {
      ...body, pendingId: '3', pendingFill: '1.5', iocId: '4', iocConflict: true,
      owned: { GATE: '3.5', OKX: '-5', BINANCE: '0' },
      job: { ...body.job, status: 'review', message: '撤单待核', done: '0', batches: 0,
        pending: orders[2], makerFilled: '1.5', ioc: { ...orders[3], qty: '1.5' } },
    } });
  });
  await refresh();
  await progress.getByText(/挂单已知成交下限 1.5 股，本单已入账 1.5 股/).waitFor();
  assert.equal(await page.getByText(/已受理，将在每批发送前重新核对/).count(), 0);
  assert.match(await progress.innerText(), /已入账净敞口 -1.5 股，实际敞口待核/);
  assert.match(await progress.innerText(), /对冲回报冲突/);
  for (const label of ['归档查无委托', '已在外部全平', '继续执行']) assert.equal(await button(label).count(), 0);
  await layout(page, '390-rpi-pending');
  await page.setViewportSize(viewport);
  await layout(page, '1280-rpi-pending');
  await click('核对订单与持仓');
  assert.match(await dialog.innerText(), /尝试撤销余单/);
  await click('取消');
});
