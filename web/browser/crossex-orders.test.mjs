import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxCompare, cxDepth, cxDismiss, cxPick, cxRecord, cxTask, cxView, layout, tradingSite } from './crossex-fixture.mjs';

async function selectShort(page, venue) {
  await cxPick(page);
  await page.getByRole('button', { name: 'Gate KORU 多 + ' + (venue === 'Binance' ? 'BN' : venue) + ' KORU 空 (1:1)' }).click();
}

async function checkShort(page, venue) {
  await cxDepth(page);
  await page.locator('.cx-quote').getByText(venue + ' · 空').waitFor();
}

test('CrossEx 真实页面与路由，替身账户分批开平、回执恢复、残腿核对和陈旧保护，1280 / 390', async t => {
  const browser = await launchBrowser();
  const { site, service, positions, orders, changes, flags } = await tradingSite(t);
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const progress = page.locator('.cx-progress');
  const button = name => (['停止任务', '继续执行'].includes(name) ? progress : page).getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = label => page.locator('dialog.tp-dialog').getByRole('button', { name: label, exact: true }).click();
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  // 切离在途任务时可能取消含历史的读取，随即改发 history=0。断言期间两种请求都需等待。
  async function checkOkxSwitch(check) {
    const gate = Promise.withResolvers();
    const readState = service.state.bind(service);
    const heldState = t.mock.method(service, 'state', async (short, ...args) => {
      const state = await readState(short, ...args);
      if (short === 'OKX') await gate.promise;
      return state;
    });
    try {
      await Promise.all([page.waitForRequest('**/api/crossex/state?short=OKX*'), selectShort(page, 'OKX')]);
      await page.locator('.cxw-top').getByText('切换中…').waitFor();
      await check();
    } finally {
      heldState.mock.restore();
      gate.resolve();
    }
  }
  const start = async action => {
    await click('预览实盘' + action);
    await click('确认实盘计划');
    await confirm('确认发送实盘委托');
    await cxTask(page);
    await page.locator('.cx-progress').getByText('执行中').waitFor();
  };
  const stateUrls = [];
  let setupPosts = 0;
  page.on('request', r => {
    if (r.url().includes('/api/crossex/state?')) stateUrls.push(r.url());
    if (r.url().includes('/write/crossex/setup')) setupPosts++;
  });
  await page.goto(site.origin + '/#/crossex');
  await checkShort(page, 'Binance');
  assert.ok(stateUrls.some(u => u.includes('short=BINANCE') && u.includes('history=0')));
  assert.ok(await button('预览实盘开仓').isDisabled());
  await layout(page, '1280');
  await page.setViewportSize(mobile);
  await page.locator('.cx-workbench[data-compact="true"]').waitFor();
  await selectShort(page, 'OKX');
  await checkShort(page, 'OKX');
  await layout(page, '390');
  await selectShort(page, 'Binance');
  await checkShort(page, 'Binance');
  await click('连接账户');
  await page.getByLabel('Gate API Key').fill('   ');
  await page.getByLabel('Gate API Secret').fill('   ');
  await click('验证并连接');
  await page.locator('.cx-setup [role="alert"]').getByText(/请填写 Gate API Key 和 Secret/).waitFor();
  assert.equal(setupPosts, 0);
  assert.equal(await page.locator('dialog.tp-dialog[open]').count(), 0);
  assert.equal(await page.getByLabel('Gate API Key').inputValue(), '   ');
  await page.getByLabel('Gate API Key').fill('bad key');
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并连接');
  await page.locator('.cx-setup [role="alert"]').getByText(/可见 ASCII/).waitFor();
  assert.equal(setupPosts, 0);
  assert.equal(await page.getByLabel('Gate API Key').inputValue(), 'bad key');
  await page.getByLabel('Gate API Key').fill('fixture-key');
  await page.locator('.cx-setup [role="alert"]').waitFor({ state: 'hidden' });
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并连接');
  await confirm('确认连接');
  await click('设置');
  await page.getByText('Gate CrossEx · UID 31415').waitFor();
  assert.equal(flags.historyReads, 0);
  // 切换组合须关闭设置，核对期间重新打开时禁止写入，同一账户的轮询不覆盖输入。
  await page.getByLabel('目标倍数').fill('18');
  await page.getByText(/更换密钥 ·/).click();
  for (const name of ['移除连接', '修改杠杆', '验证并更换']) assert.ok(await button(name).isEnabled());
  await cxDismiss(page);
  await checkOkxSwitch(async () => {
    assert.ok(await button('预览实盘开仓').isDisabled());
    await page.locator('.cx-ticket').getByText('正在切换空腿盘口').waitFor();
    await click('设置');
    await page.locator('.cx-setup h2').filter({ hasText: 'UID 待核实' }).waitFor();
    const contracts = page.getByLabel('调整实盘杠杆');
    assert.ok(await contracts.isDisabled());
    assert.deepEqual(await contracts.locator('option').allTextContents(), ['核对组合中…']);
    assert.equal(await page.getByLabel('目标倍数').inputValue(), '');
    await page.getByLabel('目标倍数').fill('18');
    await page.getByText(/更换密钥 ·/).click();
    for (const name of ['移除连接', '修改杠杆', '验证并更换']) assert.ok(await button(name).isDisabled());
  });
  await page.locator('.cx-setup').getByText(/OKX · 12×/).waitFor();
  await page.locator('.cx-setup details[open]').waitFor();
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
  await cxDismiss(page);
  await checkShort(page, 'OKX');
  await selectShort(page, 'Binance');
  await checkShort(page, 'Binance');
  await click('设置');
  await page.getByLabel('目标倍数').fill('18');
  const accountRefresh = page.waitForResponse(r => r.url().includes('/api/crossex/state?short=BINANCE') && r.ok());
  await page.locator('.cxw-drawer').getByRole('button', { name: '刷新' }).click();
  await accountRefresh;
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
  await click('修改杠杆');
  await confirm('取消');
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
  await page.getByLabel('目标倍数').fill('50');
  await page.getByText(/目标杠杆超过当前风险档位上限/).waitFor();
  assert.ok(await button('修改杠杆').isDisabled());
  // The unselected, empty short uses its own server-side tier and the verified refusal hint.
  await page.getByLabel('调整实盘杠杆').selectOption('OKX');
  await page.getByLabel('目标倍数').fill('50');
  await click('修改杠杆');
  const refused = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/write/crossex/leverage'));
  await confirm('确认修改杠杆');
  assert.equal((await refused).ok(), false);
  await page.getByText(/已被拒绝.*目标杠杆超过当前风险档位上限/).waitFor();
  await click('设置');
  await page.locator('.cx-setup').getByText(/OKX · 12×/).waitFor();
  // 拒绝未写入交易所，原合约草稿保留供修正；换合约不能沿用被拒绝的倍数。
  assert.deepEqual(changes, []);
  assert.equal(await page.getByLabel('调整实盘杠杆').inputValue(), 'OKX');
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '50');
  await page.getByLabel('调整实盘杠杆').selectOption('GATE');
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '');
  await page.getByLabel('目标倍数').fill('21');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await click('设置');
  await page.getByText(/Gate · 21×/).waitFor();
  assert.deepEqual(changes, [['GATE', '21']]);
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '');
  await cxDismiss(page);
  await cxView(page, '委托');
  await click('按股数');
  await page.getByLabel('每腿总股数', { exact: false }).fill('2000');
  await page.getByLabel('每批上限').fill('1000');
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
  await page.getByText(/已配对 1,000 \/ 2,000 股/).waitFor();
  // Remaining margin is based on the live job, independent of the editable 2,000-share draft.
  await page.getByText(/本任务剩余 1,000 股，含缓冲所需保证金 1,016\.68 USDT/).waitFor();
  const jobMargin = page.locator('.cx-progress').getByRole('group', { name: '预计占用保证金' });
  await jobMargin.getByText('1,982.38 USDT').waitFor();
  assert.equal(await page.getByText(/草稿开仓估算|实际持仓与本次开仓进度不一致/).count(), 0);
  for (const name of ['继续执行', '已在外部全平']) assert.ok(await button(name).isEnabled());
  await checkOkxSwitch(async () => {
    await cxView(page, '任务');
    await page.locator('.cxw-task').getByText('核对本组任务…').waitFor();
    assert.equal(await progress.count(), 0);
    assert.equal(await page.locator('.cxw-controls').count(), 0);
  });
  await checkShort(page, 'OKX');
  await cxCompare(page);
  assert.equal(await progress.count(), 0);
  await page.locator('.cx-portfolio tbody tr').filter({ hasText: 'Binance' }).getByText('开仓 · 已暂停').waitFor();
  await cxDismiss(page);
  await selectShort(page, 'Binance');
  await checkShort(page, 'Binance');
  await cxTask(page);
  flags.accountOffline = true;
  await refresh();
  await page.getByText(/未核实前不能继续执行/).waitFor();
  assert.equal(await page.getByText(/本任务剩余/).count(), 0);
  await jobMargin.locator('.cx-task-stat b').filter({ hasText: '—' }).waitFor();
  assert.ok(await button('继续执行').isDisabled());
  assert.ok(await button('停止任务').isEnabled());
  assert.equal(await page.getByText(/已按原号/).count(), 0);
  flags.accountOffline = false;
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
  await page.getByText(/已配对 2,000 \/ 2,000 股/).waitFor();
  assert.deepEqual(positions, { GATE: '2000', BINANCE: '-2000', OKX: '0' });
  assert.equal(await page.locator('.cx-history').count(), 0);
  await page.locator('.cxw-top').getByText('已连接').waitFor();
  assert.ok(stateUrls.at(-1).includes('history=0'));
  const historyResponse = page.waitForResponse(res =>
    res.url().includes('/api/crossex/state?short=BINANCE') && !res.url().includes('history=0') && res.ok());
  const beforeExpand = flags.historyReads;
  await cxRecord(page, '历史委托');
  const expanded = await (await historyResponse).json();
  assert.equal(expanded.historyLoaded, true);
  assert.ok(expanded.orders.length >= 4);
  assert.ok(flags.historyReads > beforeExpand);
  await page.locator('.cx-history tbody tr').first().waitFor();
  assert.ok(await page.locator('.cx-history tbody tr').count() >= 4);
  await cxRecord(page, '成交记录');
  await page.locator('.cx-history tbody tr').first().waitFor();
  assert.ok(await page.locator('.cx-history tbody tr').count() >= 4);
  await cxRecord(page, '双腿持仓');
  await page.locator('.cx-history').waitFor({ state: 'detached' });
  await cxTask(page);
  await click('填入平仓计划');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  await service.tick();
  await refresh();
  await page.getByText(/已配对 1,000 \/ 2,000 股/).waitFor();
  await click('停止任务');
  await confirm('确认停止任务');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  assert.ok(orders.slice(4).every(o => o.reduceOnly));
  assert.equal(positions.GATE, '1000');
  await click('填入平仓计划');
  flags.stale = true;
  await refresh();
  await page.getByText(/盘口缺失或过期/).first().waitFor();
  assert.ok(await button('预览实盘平仓').isDisabled());
  flags.stale = false;
  await refresh();
  await click('单次');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  flags.skipHedge = true;
  await service.tick();
  await refresh();
  await page.locator('.cx-progress').getByText('待补对冲', { exact: true }).waitFor();
  await progress.getByText(/正在自动等待价差补对冲/).waitFor();
  assert.equal(positions.BINANCE, '-1000');
  await click('停止任务');
  await confirm('确认停止任务');
  await progress.getByText(/空头残腿 1000 股/).waitFor();
  await cxView(page, '委托');
  assert.ok(await button('预览实盘平仓').isDisabled());
  await cxTask(page);
  for (const name of ['核对订单与持仓', '已在外部全平']) assert.ok(await button(name).isEnabled());
  await checkOkxSwitch(async () => {
    await cxView(page, '任务');
    await page.locator('.cxw-task').getByText('核对本组任务…').waitFor();
    assert.equal(await progress.count(), 0);
    assert.equal(await page.locator('.cxw-controls').count(), 0);
  });
  await checkShort(page, 'OKX');
  await selectShort(page, 'Binance');
  await checkShort(page, 'Binance');
  await cxTask(page);
  await click('已在外部全平');
  await confirm('取消');
  await cxRecord(page, '成交记录');
  await page.locator('.cx-history tbody tr').first().waitFor();
  await layout(page, '390-review');
  assert.equal(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes('fixture-secret')), false);
});

test('CrossEx 带仓只调 Binance 5× 到 20×，旧确认不派发，低保证金禁止下调，1280 / 390', async t => {
  const leverage = { GATE: '5', BINANCE: '5', OKX: '5' };
  const { site, service, positions, orders, changes, flags } = await tradingSite(t, leverage);
  const send = (op, data) => service.command(op, { requestId: 'seed-' + op, confirm: true, ...data }, 'fixture');
  const snapshot = () => service.state('BINANCE');
  await send('setup', { credentials: { key: 'fixture-key', secret: 'fixture-secret' }, bindingVersion: (await snapshot()).bindingVersion });
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '151.8', slice: '151.8', intervalSec: 15, slippageBps: '5',
    spreadBps: '-50', capital: '100000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId });
  await service.tick();
  flags.available = '502.69';
  flags.initialMargin = '609.477';
  flags.positionVersion = 'a'.repeat(64);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const editBinance = async () => {
    await button('设置').click();
    await page.getByLabel('调整实盘杠杆').selectOption('BINANCE');
  };
  await editBinance();
  const target = page.getByLabel('目标倍数');
  const change = button('修改杠杆');
  await target.fill('1');
  await page.getByText(/可用保证金不足以降低杠杆/).waitFor();
  assert.ok(await change.isDisabled());
  assert.ok(await button('移除连接').isDisabled());
  await target.fill('20');
  await layout(page, '1280-leverage');
  await change.click();
  const dialog = page.locator('dialog.tp-dialog');
  await dialog.getByText(/实仓 -151\.8 股.*5× 调至 20×/).waitFor();
  // Reconcile the same job at the same size. The dialog must still expire on a new revision.
  const { job } = await snapshot();
  await send('control', { jobId: job.id, action: 'reconcile' });
  const revision = (await snapshot()).revision;
  flags.initialMargin = '609.49';
  await page.locator('.cx-setup').getByText('609.49 USDT').waitFor();
  await button('确认修改杠杆').click();
  await page.getByText(/账户、任务、持仓或杠杆已变化/).waitFor();
  assert.deepEqual(changes, []);
  await page.setViewportSize(mobile);
  await editBinance();
  await target.fill('20');
  await layout(page, '390-leverage');
  await change.click();
  await dialog.getByText(/502\.69 USDT/).waitFor();
  const sent = page.waitForRequest(request => request.url().endsWith('/write/crossex/leverage'));
  flags.afterChange = () => {
    flags.initialMargin = '381.777';
    flags.available = '730.39';
  };
  await button('确认修改杠杆').click();
  const body = (await sent).postDataJSON();
  assert.equal(body.revision, revision);
  assert.equal(body.expectedPosition, '-151.8');
  assert.equal(body.positionVersion, flags.positionVersion);
  await editBinance();
  await page.locator('.cx-setup').getByText(/Binance · 20×/).waitFor();
  await page.locator('.cx-setup').getByText('381.78 USDT').waitFor();
  assert.deepEqual(changes, [['BINANCE', '20']]);
  assert.deepEqual(leverage, { GATE: '5', BINANCE: '20', OKX: '5' });
  assert.deepEqual(positions, { GATE: '151.8', BINANCE: '-151.8', OKX: '0' });
  assert.deepEqual((await snapshot()).owned, positions);
  assert.equal(orders.length, 2);
  // The exchange applied the change but the response was lost. A later read supersedes the pending receipt.
  flags.afterChange = () => { throw new Error('lost reply'); };
  await target.fill('5');
  await change.click();
  await button('确认修改杠杆').click();
  await button('核实未决杠杆').waitFor();
  await service.tick();
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const receipt = page.locator('.cx-receipt');
  await receipt.locator('summary').click();
  await receipt.getByText(/BINANCE 杠杆已核实为 5 倍/).waitFor();
  assert.equal(await page.locator('.callout').getByText(/杠杆已核实为/).count(), 0);
  assert.equal(await page.getByText(/结果待核对|杠杆待核实/).count(), 0);
  assert.deepEqual(changes, [['BINANCE', '20'], ['BINANCE', '5']]);
});
