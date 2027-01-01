import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../../src/crossex/client.ts';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { hidden, mobile } from './fixture.mjs';
import { desk, cxTask, cxDepth, cxView, cxCompare, cxDismiss, cxDefaultPair, layout } from './crossex-fixture.mjs';

const [binance, okx] = PAIR_PRESETS;
const portfolioWrite = '/api/trade-requests/v1/write/crossex/portfolio';

test('CrossEx 工作台实走编号收藏、限额确认、刷新与空闲移除', { timeout: 30000 }, async t => {
  const { page, panel, button, confirm, open, service, orders } = await desk(t);
  const writes = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname === portfolioWrite) writes.push(req.postDataJSON());
  });
  await open();
  await cxCompare(page);
  await button('收藏当前组合').click();
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await panel.locator('tbody tr[data-selected=true]').waitFor();
  assert.equal(pairKey(writes[0].pair), pairKey(binance));
  await button('组合限额').click();
  const save = button('保存限额');
  const singleCap = panel.getByLabel(/单组名义限额/);
  await singleCap.fill('0.');
  await singleCap.pressSequentially('01');
  assert.equal(await singleCap.inputValue(), '0.01');
  await panel.getByLabel(/同时发单组数/).fill('4');
  await panel.getByLabel(/全户名义限额/).fill('125000');
  await panel.getByLabel(/单组名义限额/).fill('20000.125');
  assert.ok(await save.isDisabled());
  await panel.getByLabel(/单组名义限额/).fill('20000.25');
  await save.click();
  await page.getByRole('dialog').getByText(/单组名义限额.*20000\.25 USD/).waitFor();
  await confirm('取消');
  assert.equal(writes.length, 1);
  await save.click();
  await confirm('确认保存限额');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await panel.getByText('20,000.25', { exact: true }).waitFor();
  await page.reload();
  await cxCompare(page);
  await panel.getByText('4 组', { exact: true }).waitFor();
  assert.deepEqual((await service.state('BINANCE')).portfolio.limits,
    { concurrency: 4, maxTotalUsd: '125000', maxPairUsd: '20000.25' });
  await button('移除组合').click();
  await confirm('确认移除组合');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await panel.getByText('暂无组合', { exact: true }).waitFor();
  assert.equal(await panel.locator('.cx-portfolio-table tbody tr').count(), 0);
  assert.ok(await button('收藏当前组合').isEnabled());
  assert.deepEqual(writes.map(body => body.action), ['save', 'limits', 'remove']);
  assert.equal(new Set(writes.map(body => body.requestId)).size, 3);
  for (const body of writes) {
    assert.ok(body.confirm && body.requestId && body.bindingVersion && Number.isSafeInteger(body.version));
    assert.match(body.sessionScope, /^[a-f0-9]{64}$/);
  }
  assert.deepEqual(orders, []);
});

async function exitDesk(t) {
  const fixture = await desk(t);
  const { service, orders, flags } = fixture;
  const pair = { id: 'custom', ratioMode: 'qty', ratio: '1',
    legA: { symbol: 'GATE_FUTURE_ETH_USDT', venue: 'GATE', side: 'LONG' },
    legB: { symbol: 'BINANCE_FUTURE_ETH_USDT', venue: 'BINANCE', side: 'SHORT' } };
  const symbols = [pair.legA.symbol, pair.legB.symbol];
  flags.positionsBySymbol = Object.fromEntries(symbols.map(s => [s, '0']));
  const created = Date.now() - 1000;
  const { previewId } = await service.preview({ action: 'open', short: 'BINANCE', pair, qty: '20', slice: '20',
    intervalSec: 10, spreadBps: '-20', slippageBps: '10', capital: '100000', gateLeverage: '25',
    shortLeverage: '20', feeBps: '3.5', dividend: '0' }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'exit-open', previewId, portfolioKey: pairKey(pair) }, 'fixture');
  await service.tick();
  assert.equal(orders.length, 2);
  const api = createClient({ key: 'test-key', secret: 'test-secret' }, async url => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    return Response.json(path === 'positions/leverage' ? { [symbols[0]]: '25', [symbols[1]]: '20' } :
      path === 'positions' ? symbols.map((symbol, i) => ({ symbol, user_id: '31415', position_side: 'NONE', margin_mode: 'CROSS',
        position_qty: flags.positionsBySymbol[symbol], position_id: String(i + 31), create_time: String(created),
        update_time: String(Date.now()), leverage: i ? '20' : '25', max_leverage: '25' })) :
      path === 'accounts' ? { user_id: '31415', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
        initial_margin: '0', maintenance_margin: '0', maintenance_margin_rate: '0', initial_margin_rate: '0',
        available_margin: '10000', margin_balance: '10000' } : []);
  }, undefined, '31415', undefined, () => symbols);
  flags.readAccount = () => api.account();
  return { ...fixture, pair };
}

test('CrossEx 条件退出残腿只能预览只减，不显示补开，1280 / 390', { timeout: 35000 }, async t => {
  const { page, button, open, service, orders, flags, pair } = await exitDesk(t);
  const portfolioKey = pairKey(pair);
  const { previewId, exitUntil } = await service.preview({ mode: 'fok', action: 'close', short: 'BINANCE', pair,
    qty: '20', slice: '5', intervalSec: 10, spreadBps: '-100', slippageBps: '10', capital: '100000',
    gateLeverage: '25', shortLeverage: '20', feeBps: '3.5', dividend: '0',
    exit: { days: 1, closeSpreadBps: '-100' } }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'exit-residual', mode: 'fok', previewId, exitUntil, portfolioKey }, 'fixture');
  flags.rejectHedge = true;
  await service.tick();
  flags.rejectHedge = false;
  assert.equal(orders.length, 3);
  assert.equal(orders[2].reduceOnly, true);
  await open();
  await page.goto(new URL('#/crossex/' + pair.legA.symbol + '/' + pair.legB.symbol, page.url()).href);
  await cxView(page, '风险');
  const box = page.locator('.cx-balance');
  await box.getByText(/条件退出残腿仅允许只减/).waitFor({timeout: 6000});
  assert.equal(await box.getByRole('button', {name: /补齐缺失腿/}).count(), 0);
  await layout(page, '1280-exit-balance');
  await page.setViewportSize(mobile);
  await button('预览一键平衡').click();
  await box.locator('.cx-preview').getByText(/只减平掉多余腿.*5 ETH/).waitFor({timeout: 5000});
  await layout(page, '390-exit-balance');
  await box.getByRole('button', {name:'返回修改'}).click();
  assert.equal(orders.length, 3);
});

test('CrossEx 条件退出只减预览、授权期限、取消和触发前停发，1280 / 390', { timeout: 40000 }, async t => {
  const { page, panel, button, confirm, open, service, orders } = await exitDesk(t);
  const writes = [];
  page.on('request', req => { if (req.url().includes('/write/crossex/')) writes.push(req.postDataJSON()); });
  await open();
  await cxCompare(page);
  await panel.getByRole('button', { name: /^平仓 · / }).click();
  const ticket = page.locator('.cx-ticket');
  await ticket.getByRole('button', { name: '全部可平 20 ETH' }).waitFor();
  await button('条件退出').click();
  const preview = button('预览实盘平仓');
  assert.ok(await preview.isDisabled());
  await ticket.getByLabel('平仓价差 ≥').fill('25');
  await ticket.getByLabel('估算净收益 ≥').fill('1');
  await ticket.getByLabel('净资金费连续为负').fill('2');
  await ticket.getByLabel('授权有效期').selectOption('3');
  await layout(page, '1280-conditional-exit');
  await page.setViewportSize(mobile);
  await layout(page, '390-conditional-exit');
  const response = page.waitForResponse(r => r.url().endsWith('/api/crossex/preview'));
  await preview.click();
  const view = await (await response).json();
  assert.deepEqual(view.plan.exit, { days: 3, closeSpreadBps: '25', netProfitUsd: '1', negativePeriods: 2 });
  await button('确认实盘计划').click();
  const dialog = page.locator('dialog.tp-dialog[open]');
  await dialog.getByText(/任一满足.*25 bp.*1 USD.*2 期/).waitFor();
  assert.match(await dialog.innerText(), /授权 3 天，截至/);
  assert.match(await dialog.innerText(), /暂停、停止或待核时，均不能开启 ADL 自动只减/);
  await confirm('取消');
  assert.deepEqual(writes, []);
  await button('确认实盘计划').click();
  await confirm('确认发送实盘委托');
  await cxView(page, '任务');
  await page.locator('.cxw-active').getByText('等待条件退出', { exact: true }).waitFor();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('等待条件退出', {exact: true}).waitFor();
  await service.tick();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].exitUntil, view.exitUntil);
  assert.equal(writes[0].restoreClose, undefined);
  assert.equal(orders.length, 2);
  await button('停止任务').click();
  await confirm('确认停止任务');
  await cxTask(page);
  await page.locator('.cx-progress').getByText('条件退出未触发', {exact: true}).waitFor();
  assert.equal(writes[1].action, 'stop');
  assert.equal(orders.length, 2);
});

test('CrossEx 行内暂停核验目标任务，跨组平仓只填草稿，模板不覆盖总额，1280 / 390', { timeout: 45000 }, async t => {
  const { page, panel, button, confirm, open, service, orders, flags } = await desk(t);
  const plan = { action: 'open', short: 'OKX', pair: okx, qty: '20', slice: '20', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '3.5', dividend: '0' };
  async function start(requestId) {
    const { previewId } = await service.preview(plan, 'fixture');
    await service.command('start', { confirm: true, requestId, previewId, portfolioKey: pairKey(okx) }, 'fixture');
    return (await service.state('OKX', 'fixture', { pair: okx })).job;
  }
  const job = await start('row-open-1');
  const writes = [];
  page.on('request', req => { if (req.url().includes('/write/crossex/')) writes.push(req.postDataJSON()); });
  await open();
  await cxDefaultPair(page);
  await cxCompare(page);
  await panel.getByRole('button', { name: '暂停本组' }).waitFor();
  await cxDismiss(page);
  const ticket = page.locator('.cx-ticket');
  assert.equal(await button('Binance').getAttribute('aria-pressed'), 'true');
  const amount = ticket.getByLabel('每腿参考金额');
  await amount.fill('1234');
  await ticket.getByLabel('每批上限').fill('110');
  await ticket.getByText('常用参数模板').click();
  await ticket.getByRole('button', { name: '保存模板' }).click();
  await ticket.getByLabel('每批上限').fill('220');
  await amount.fill('4321');
  await ticket.getByRole('button', { name: '套用模板' }).click();
  assert.equal(await ticket.getByLabel('每批上限').inputValue(), '110');
  assert.equal(await amount.inputValue(), '4321');
  await layout(page, '1280-template');
  let replaced = false;
  await page.route('**/api/crossex/state?*', async route => {
    const response = await route.fetch(), state = await response.json();
    const row = state.portfolio.pairs.find(r => r.key === pairKey(okx));
    if (replaced && row?.job) row.job.id = 'replacement';
    await route.fulfill({ response, json: state });
  });
  await cxCompare(page);
  await panel.getByRole('button', { name: '暂停本组' }).click();
  const prompt = page.locator('dialog.tp-dialog[open]');
  await prompt.getByText(new RegExp(job.id)).first().waitFor();
  await prompt.getByRole('button', { name: '取消' }).click();
  assert.deepEqual(writes, []);
  await panel.getByRole('button', { name: '暂停本组' }).click();
  await prompt.waitFor();
  replaced = true;
  await confirm('确认暂停');
  await page.getByText(/停发目标已变化/).first().waitFor();
  assert.deepEqual(writes, []);
  replaced = false;
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await cxCompare(page);
  await panel.getByRole('button', { name: '暂停本组' }).click();
  await confirm('确认暂停');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await panel.getByText(/已暂停/).first().waitFor();
  assert.equal(writes.length, 1);
  assert.deepEqual([writes[0].action, writes[0].portfolioKey, writes[0].jobId], ['pause', pairKey(okx), job.id]);
  assert.equal(orders.length, 0);
  await cxDismiss(page);
  assert.equal(await button('Binance').getAttribute('aria-pressed'), 'true');
  await service.command('control', { action: 'stop', jobId: job.id, portfolioKey: pairKey(okx), confirm: true, requestId: 'row-stop-1' }, 'fixture');
  await start('row-open-2');
  await service.tick();
  assert.match((await service.state('OKX', 'fixture', { pair: okx })).account.positionVersion, /^[a-f0-9]{64}$/);
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.setViewportSize(mobile);
  await cxCompare(page);
  await panel.getByRole('button', { name: /^平仓 · / }).click();
  await ticket.getByRole('button', { name: '全部可平 20 股' }).waitFor();
  assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '20');
  assert.equal(await button('OKX').getAttribute('aria-pressed'), 'true');
  assert.equal(writes.length, 1);
  assert.equal(orders.length, 2);
  await layout(page, '390-row-close');
  await page.route('**/api/crossex/preview', async route => {
    const response = await route.fetch(), preview = await response.json();
    preview.account.positionVersion = 'different-position';
    await route.fulfill({ response, json: preview });
  }, { times: 1 });
  await ticket.getByLabel('最低价差').fill('-50');
  await button('预览实盘平仓').click();
  await page.getByText(/平仓预览与当前持仓或数量不一致/).first().waitFor();
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  await button('预览实盘平仓').click();
  await button('确认实盘计划').waitFor();
  flags.reopenKoru('OKX');
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.getByText(/请重新选择平仓比例或手填数量/).first().waitFor();
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '');
  assert.equal(writes.length, 1);
});

test('CrossEx 切到已有配对加仓，回填原参数、拒绝旧底仓并只发送确认增量，1280 / 390', { timeout: 40000 }, async t => {
  const { page, panel, button, confirm, open, service, orders, flags } = await desk(t);
  const submit = async (action, qty, spreadBps, slippageBps) => {
    const { previewId } = await service.preview({
      action, short: 'OKX', pair: okx, qty, slice: qty, intervalSec: 17,
      spreadBps, slippageBps, capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '3.5', dividend: '0',
    }, 'fixture');
    await service.command('start', { confirm: true, requestId: 'existing-' + action, previewId, portfolioKey: pairKey(okx) }, 'fixture');
    await service.tick();
    assert.equal((await service.state('OKX', 'fixture', { pair: okx })).job.status, 'completed');
  };
  await submit('open', '20', '-31', '14');
  assert.match((await service.state('OKX', 'fixture', { pair: okx })).account.positionVersion, /^[a-f0-9]{64}$/);
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    if (s.account && s.activePair?.legB.venue === 'BINANCE') s.account.positionVersion = 'other-group';
    await route.fulfill({ json: s });
  });
  const writes = [];
  page.on('request', req => {
    if (req.url().includes('/write/crossex/start')) writes.push(req.postDataJSON());
  });
  await open();
  await cxDefaultPair(page);
  const ticket = page.locator('.cx-ticket');
  const add = panel.getByRole('button', { name: '加仓', exact: true });
  const qty = ticket.getByLabel('每腿加仓股数');
  const preview = button('预览实盘加仓');
  const checkJump = async () => {
    await page.locator('.cx-progress h2').waitFor({ state: 'attached' });
    await qty.waitFor();
    const box = await qty.boundingBox();
    assert.ok(box && box.y > 0 && box.y + box.height <= page.viewportSize().height, JSON.stringify(box));
  };
  await ticket.getByLabel('每腿参考金额').fill('1234');
  await cxCompare(page);
  await add.click();
  await ticket.getByText(/每腿现有 20 股，本次新增 20 股，完成后合计 40 股/).waitFor();
  await checkJump();
  assert.equal(await button('OKX').getAttribute('aria-pressed'), 'true');
  assert.equal(await qty.inputValue(), '20');
  assert.equal(await ticket.getByLabel('每批上限').inputValue(), '20');
  assert.equal(await ticket.getByLabel('批次间隔').inputValue(), '17');
  assert.equal(await ticket.getByLabel('最低价差').inputValue(), '-31');
  assert.equal(await ticket.getByLabel('单腿滑点上限').inputValue(), '14');
  await qty.fill('5');
  await ticket.getByText(/每腿现有 20 股，本次新增 5 股，完成后合计 25 股/).waitFor();
  await layout(page, 'add-1280');
  assert.equal(orders.length, 2);
  await page.route('**/api/crossex/preview', async route => {
    const response = await (await route.fetch()).json();
    response.plan.qty = '25';
    await route.fulfill({ json: response });
  }, { times: 1 });
  await preview.click();
  await page.getByText(/加仓预览与当前持仓或本次增量不一致/).waitFor();
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  assert.equal(writes.length, 0);
  await preview.click();
  await ticket.locator('.cx-preview').getByText('每腿持仓 20 + 5 = 25 股').waitFor();
  await button('确认实盘计划').click();
  await page.getByRole('dialog').getByText(/本次加仓 5 股/).waitFor();
  await confirm('取消');
  await button('Binance').click();
  assert.equal(await ticket.getByLabel('每腿参考金额').inputValue(), '1234');
  await button('OKX').click();
  await ticket.getByText(/每腿现有 20 股/).waitFor();
  assert.equal(await qty.inputValue(), '5');
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  await preview.click();
  await button('确认实盘计划').click();
  await page.getByRole('dialog').getByText(/本次加仓 5 股/).waitFor();
  flags.reopenKoru('OKX');
  await ticket.getByText(/加仓前的持仓或任务已变化/).waitFor();
  await confirm('确认发送实盘委托');
  await page.getByText(/预览已失效或行情条件变化/).waitFor();
  assert.equal(writes.length, 0);
  assert.ok(await preview.isDisabled());
  await cxCompare(page);
  await add.click();
  await preview.click();
  await ticket.locator('.cx-preview').waitFor();
  await submit('close', '3', '-150', '24');
  await ticket.getByText(/加仓前的持仓或任务已变化/).waitFor();
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  assert.ok(await preview.isDisabled());
  assert.equal(writes.length, 0);
  await page.setViewportSize(mobile);
  await button('Binance').click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await cxCompare(page);
  await add.click();
  await ticket.getByText(/每腿现有 17 股/).waitFor();
  await checkJump();
  await cxView(page, '风险');
  await button('本组加仓').click();
  assert.equal(await qty.inputValue(), '20');
  await button('取消加仓').click();
  assert.equal(await ticket.getByLabel('每腿参考金额').inputValue(), '');
  await button('沿用上次开仓参数加仓').click();
  assert.equal(await qty.inputValue(), '20');
  await qty.fill('9');
  await cxTask(page);
  await button('填入加仓计划').click();
  assert.equal(await qty.inputValue(), '20');
  assert.equal(await ticket.getByLabel('最低价差').inputValue(), '-31');
  assert.equal(await ticket.getByLabel('单腿滑点上限').inputValue(), '14');
  await button('只减平仓').click();
  assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '17');
  await ticket.getByRole('button', { name: '加仓', exact: true }).click();
  assert.equal(await qty.inputValue(), '20');
  await qty.fill('4');
  await ticket.getByText(/每腿现有 17 股，本次新增 4 股，完成后合计 21 股/).waitFor();
  await layout(page, 'add-390');
  const request = page.waitForRequest('**/api/crossex/preview');
  await preview.click();
  const { plan } = (await request).postDataJSON();
  assert.equal(pairKey(plan.pair), pairKey(okx));
  assert.equal(plan.action, 'open');
  assert.equal(plan.qty, '4');
  assert.equal(plan.slice, '4');
  assert.equal(plan.feeBps, '3.5');
  assert.equal(plan.addition, undefined);
  await button('确认实盘计划').click();
  await page.getByRole('dialog').getByText(/当前持仓 17 股，完成后每腿合计 21 股/).waitFor();
  assert.equal(writes.length, 0);
  await confirm('确认发送实盘委托');
  await cxCompare(page);
  await panel.getByText('开仓 · 执行中').waitFor();
  assert.equal(await add.count(), 0);
  assert.equal(await qty.count(), 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].portfolioKey, pairKey(okx));
  await service.tick();
  assert.deepEqual(orders.slice(4).map(o => [o.venue, o.qty, o.reduceOnly]), [['GATE', '4', false], ['OKX', '4', false]]);
  const after = await service.state('OKX', 'fixture', { pair: okx });
  assert.equal(after.job.startOwned, '17');
  assert.deepEqual(after.owned, { GATE: '21', OKX: '-21', BINANCE: '0' });
});
