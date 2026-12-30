import { cxTask, cxDepth, cxView, cxCompare, cxPick, cxDismiss, cxDefaultPair, cxRecord } from './crossex-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../../src/crossex/client.ts';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { priceStepMs } from '../../src/crossex/price-window.ts';
import { freeze, hash, hidden, lateReply, launchBrowser, mobile, nextRequest, openPage, viewport } from './fixture.mjs';
import { layout, tradingSite } from './crossex-fixture.mjs';

const [binance, okx, ewy] = PAIR_PRESETS;
const portfolioWrite = '/api/trade-requests/v1/write/crossex/portfolio';

test('CrossEx 满额时仍可切换、核查其他组杠杆、急停和按版本交接外部平仓', { timeout: 30000 }, async t => {
  const { page, panel, button, confirm, open, orders } = await desk(t);
  let leverage = true, handoffVersion = 20, conflict = '';
  const conflictAfter = Date.now() - 1000;
  const writes = [];
  await page.route('**/api/crossex/state?*', async route => {
    const pair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    const s = await (await route.fetch()).json();
    s.activePair = pair;
    const row = (p, n) => ({
      saved: n === 1, revision: n === 1 ? 10 : 20, pair: p, key: pairKey(p),
      ownedA: leverage ? '0' : '2', ownedB: leverage ? '0' : '-2', pendingLeverage: leverage && n === 1,
      reservedUsd: '0', exposureUsd: '0', pnlUsd: null, adl: false, rebalance: false, pending: false,
      residual: false, spreadBps: null, at: null, notice: null,
      job: leverage ? null : {
        id: 'held-' + n, status: 'stopped', message: '已停止', pending: null, done: '2', batches: 1,
        nextAt: null, createdAt: s.now - 60000, updatedAt: s.now - 20000, validUntil: s.now + 60000, lastOrders: [],
        plan: { pair: p, short: 'OKX', action: 'open', qty: '2', slice: '2', intervalSec: 60,
          capital: '100000', gateLeverage: '25', shortLeverage: '20', spreadBps: '80', slippageBps: '10', feeBps: '7.5', dividend: '0' },
      },
    });
    s.portfolio = { ...s.portfolio, version: 8, handoffVersion, full: true, pairs: [row(okx, 1), row({ ...okx, ratio: '2' }, 2)] };
    const selected = s.portfolio.pairs.find(r => r.key === pairKey(pair));
    if (!leverage) {
      s.account = null;
      s.accountError = '共享仓位与组合归属不符';
      if (selected) {
        s.job = selected.job;
        s.owned = { GATE: '2', BINANCE: '0', OKX: '-2' };
        s.ownedPair = pair;
        s.revision = selected.revision;
        if (conflict) {
          s.conflictUid = '31415';
          s.conflictHandoffAfter = conflictAfter;
          selected.pending = true;
          if (conflict === 'rebalance') {
            s.rebalance.pending = { clientOrderId: 'cx-reb-test', conflict: true, qty: '2', symbol: pair.legB.symbol, side: 'SELL' };
          } else {
            s.pendingConflict = true;
            s.job.status = 'review';
            s.job.pending = { text: 'cx-f-test', venue: 'GATE', qty: '2', price: '10', side: 'BUY', tif: 'FOK' };
          }
        }
      }
    }
    await route.fulfill({ json: s });
  });
  await page.route('**/api/trade-requests/v1/write/crossex/*', async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    await route.fulfill({ json: { message: '已确认替身操作 ' + body.action } });
  });
  await open();
  await cxDefaultPair(page);
  await page.getByText(/在线组合已满 32 组/).waitFor();
  assert.equal(await button('预览实盘开仓').count(), 0);
  await cxCompare(page);
  await panel.getByText(/杠杆未决/).waitFor();
  await panel.getByRole('button', { name: '全部急停', exact: true }).click();
  await confirm('确认全部急停');
  await page.getByText('已确认替身操作 halt').waitFor();
  await cxCompare(page);
  await panel.getByRole('button', { name: '切换', exact: true }).first().click();
  await cxView(page, '委托');
  await button('预览实盘开仓').waitFor();
  await cxCompare(page);
  assert.ok(await button('移除组合').isDisabled());
  assert.equal(await button('整户已在外部全平').count(), 0);
  await panel.getByRole('button', { name: '切换', exact: true }).click();
  await cxCompare(page);
  await button('移除组合').click();
  await confirm('取消');
  await panel.getByRole('button', { name: '切换', exact: true }).click();
  await cxCompare(page);
  await panel.locator('tr[data-selected=true]').getByText(/杠杆未决/).waitFor();
  leverage = false;
  await page.locator('.cxw-drawer').getByRole('button', { name: '刷新' }).click();
  await page.getByText(/共享仓位与组合归属不符/).first().waitFor();
  await cxCompare(page);
  await button('整户已在外部全平').click();
  handoffVersion++;
  await page.waitForResponse(async r => r.url().includes('/api/crossex/state?') &&
    (await r.json()).portfolio.handoffVersion === handoffVersion);
  await confirm('确认整户全平并交接');
  await page.getByText(/组合或账户已变化/).waitFor();
  assert.equal(writes.length, 1);
  await cxTask(page);
  await button('本组已在外部平仓').click();
  await page.getByRole('dialog').getByText(/共享合约请保留其他组的持仓/).waitFor();
  await confirm('确认仅交接本组');
  await page.getByText('已确认替身操作 handoff', { exact: true }).waitFor();
  await cxCompare(page);
  await button('整户已在外部全平').click();
  await confirm('确认整户全平并交接');
  await page.getByText('已确认替身操作 handoff-flat', { exact: true }).waitFor();
  assert.deepEqual(writes.map(w => w.action), ['halt', 'handoff', 'handoff-flat']);
  assert.equal(writes[1].revision, 10);
  assert.equal(writes[1].portfolioKey, pairKey(okx));
  assert.deepEqual(writes.map(w => w.version), [8, 21, 21]);
  for (const target of ['held-1', 'rebalance']) {
    conflict = target;
    await page.locator('.cxw-top').getByRole('button', { name: '刷新', exact: true }).click();
    if (target === 'rebalance') await cxView(page, '风险');
    else await cxTask(page);
    await button((target === 'rebalance' ? '调仓' : '') + '冲突已在外部全平交接').click();
    await page.getByRole('dialog').getByText(/账户分仓读数不可用/).waitFor();
    await confirm('确认已全平并交接');
    await page.getByText('已确认替身操作 handoff-conflict', { exact: true }).waitFor();
    const write = writes.at(-1);
    assert.equal(write.jobId, target);
    assert.equal(write.version, 21);
    assert.equal(write.uid, '31415');
    assert.equal(write.revision, 10);
    assert.equal(write.pendingText, target === 'rebalance' ? 'cx-reb-test' : 'cx-f-test');
    assert.equal(write.portfolioKey, pairKey(okx));
  }
  for (const w of writes.slice(0, 3)) assert.ok(w.bindingVersion);
  for (const w of writes) assert.ok(w.sessionScope && w.requestId);
  assert.deepEqual(orders, []);
});

async function desk(t, leverage) {
  // 清理钩子按注册顺序运行。先等待在途的轮询路由读完响应，再关闭替身服务和浏览器。
  let page;
  t.after(async () => {
    if (!page || page.isClosed()) return;
    await page.unrouteAll({ behavior: 'wait' });
    await page.close();
  });
  const { site, service, orders, changes, flags, books } = await tradingSite(t, leverage);
  await service.command('setup', {
    confirm: true, requestId: 'portfolio-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  page = await openPage(t, browser, site, viewport);
  const panel = page.getByRole('region', { name: '组合对比' });
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = name => page.locator('dialog.tp-dialog[open]').getByRole('button', { name, exact: true }).click();
  return { site, service, orders, changes, flags, books, page, panel, button, confirm, open: () => page.goto(site.origin + '/#/crossex'),
    openWorkbench: () => page.goto(site.origin + '/#/crossex') };
}

test('CrossEx 对冲结果未知时确认全平交接，新证据须重新确认，二次校验取消或密码错误不交接、不封存，1280 / 390', { timeout: 30000 }, async t => {
  const { page, button, confirm, open, orders } = await desk(t);
  const text = 'cx-i-11111111-1111-4111-8111-111111111111-1234567890abcdef';
  const after = Date.now() - 10000, writes = [], attempts = [];
  let verified = false;
  let changed = false;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.account = null;
    s.accountError = '共享仓位与组合归属不符';
    s.conflictUid = '31415';
    s.unknownIocHandoffAfter = changed ? null : after;
    s.pendingId = changed ? '123' : null;
    s.activePair = s.ownedPair = binance;
    s.owned = { GATE: '0', BINANCE: '-2', OKX: '0' };
    s.job = { id: 'unknown', status: 'review', done: '0', batches: 0, lastOrders: [], nextAt: null,
      validUntil: s.now + 60000, createdAt: after - 130000, updatedAt: after, message: '请核对原号',
      pending: { text, venue: 'GATE', symbol: binance.legA.symbol, qty: '2', price: '10', side: 'BUY', tif: 'IOC', reduceOnly: false },
      plan: { action: 'open', short: 'BINANCE', mode: 'maker', makerLeg: 'B', pair: binance,
        qty: '2', slice: '2', intervalSec: 60, capital: '100000', gateLeverage: '25', shortLeverage: '20',
        spreadBps: '80', slippageBps: '10', feeBps: '7.5', dividend: '0' } };
    s.portfolio = { ...s.portfolio, version: 10, handoffVersion: 23, pairs: [
      { pair: binance, key: pairKey(binance), job: s.job, pending: true, revision: s.revision, ownedA: '0', ownedB: '-2',
        saved: true, pendingLeverage: false, reservedUsd: '0', exposureUsd: '0', pnlUsd: null,
        adl: false, rebalance: false, residual: true, spreadBps: null, at: null, notice: null },
    ] };
    await route.fulfill({ json: s });
  });
  await page.route('**/api/security/step-up', async route => {
    const request = route.request().postDataJSON();
    verified = request.scope === 'standard' && !request.tradingMode && request.password === 'fixture';
    await route.fulfill(verified
      ? { json: { token: 'fixture-standard', method: 'password', ttlMs: 300000, expiresAt: Date.now() + 300000 } }
      : { status: 401, json: { code: 'step_up_failed', message: '密码无效' } });
  });
  await page.route('**/api/trade-requests/v1/write/crossex/*', async route => {
    const request = route.request();
    attempts.push(request.postData());
    if (!verified || request.headers()['x-pa-stepup-token'] !== 'fixture-standard') {
      return route.fulfill({ status: 403, json: { code: 'step_up_required', scope: 'standard', methods: ['password'] } });
    }
    writes.push(request.postDataJSON());
    await route.fulfill({ json: { message: '已确认结果未知交接' } });
  });
  await open();
  await cxDefaultPair(page);
  await cxTask(page);
  const apply = button('对冲结果未知，已全平交接');
  await apply.click();
  await page.getByRole('dialog').getByText(/成交结果仍未知，不记为零成交/).waitFor();
  await layout(page, 'unknown-ioc-1280');
  changed = true;
  await page.waitForResponse(async r => r.url().includes('/api/crossex/state?') && (await r.json()).pendingId === '123');
  await apply.waitFor({ state: 'hidden' });
  await confirm('确认全平并永久停止');
  await page.getByText('账户、任务或冲突状态已变化，请重新核对').waitFor();
  assert.equal(attempts.length, 0);
  assert.equal(writes.length, 0);
  changed = false;
  await page.setViewportSize(mobile);
  await cxTask(page);
  await apply.click();
  await layout(page, 'unknown-ioc-390');
  await confirm('确认全平并永久停止');
  const stepUp = page.locator('[data-stepup-modal]');
  await stepUp.waitFor();
  assert.doesNotMatch(await stepUp.innerText(), /交易模式/);
  assert.equal(attempts.length, 1);
  assert.equal(writes.length, 0);
  await stepUp.locator('[data-stepup-modal-input]').fill('incorrect');
  await stepUp.locator('[data-stepup-modal-submit]').click();
  await stepUp.locator('[data-stepup-modal-error]').waitFor();
  assert.equal(verified, false);
  assert.equal(attempts.length, 1);
  assert.equal(writes.length, 0);
  await stepUp.locator('[data-stepup-modal-cancel]').click();
  await stepUp.waitFor({ state: 'hidden' });
  await apply.click();
  assert.equal(attempts.length, 1);
  assert.equal(writes.length, 0);
  await confirm('确认全平并永久停止');
  await stepUp.waitFor();
  assert.equal(attempts.length, 2);
  assert.equal(writes.length, 0);
  await stepUp.locator('[data-stepup-modal-input]').fill('fixture');
  await stepUp.locator('[data-stepup-modal-submit]').click();
  await page.getByText('已确认结果未知交接', { exact: true }).waitFor();
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2], attempts[1]);
  assert.ok(attempts.every(raw => JSON.parse(raw).action === 'handoff-conflict'));
  assert.equal(writes.length, 1);
  assert.partialDeepStrictEqual(writes[0], { action: 'handoff-conflict', unknownIoc: true, jobId: 'unknown',
    uid: '31415', pendingText: text, portfolioKey: pairKey(binance), version: 23 });
  assert.ok(writes[0].bindingVersion && writes[0].requestId && writes[0].sessionScope);
  assert.deepEqual(orders, []);
});

test('配对杠杆展示最高档范围，一次确认按两腿不同上限提交，取消不写入，1280 / 390', { timeout: 35000 }, async t => {
  const { page, button, confirm, open, changes, flags, orders } = await desk(t, { GATE: '3', BINANCE: '4', OKX: '12' });
  flags.adlSymbols = true;
  const writes = [];
  page.on('request', r => {
    if (r.method() === 'POST' && r.url().endsWith('/write/crossex/leverage')) writes.push(r.postDataJSON());
  });
  await open();
  const card = page.getByRole('region', { name: '配对杠杆与持仓上限' });
  await card.getByText('Gate KORU/USDT 多').waitFor();
  assert.equal(await card.getByText('1,000,000', { exact: true }).count(), 2);
  assert.equal(await card.getByText('100,000', { exact: true }).count(), 2);
  await layout(page, 'pair-max-1280');
  await button('两腿调至上限').click();
  const dialog = page.locator('dialog.tp-dialog[open]');
  await dialog.getByText(/3× → 25×[\s\S]*4× → 20×/).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(writes.length, 0);
  await button('两腿调至上限').click();
  await dialog.getByText(/3× → 25×/).waitFor();
  flags.positionVersion = 'new-position';
  await page.waitForResponse(async r => r.url().includes('/api/crossex/state') &&
    (await r.json()).account?.positionVersion === flags.positionVersion);
  await confirm('确认调整两腿杠杆');
  await page.getByText('账户、配对、持仓或上限已变化，请重新确认').waitFor();
  assert.equal(writes.length, 0);
  await button('设置').click();
  await page.setViewportSize(mobile);
  await page.locator('.cx-setup .cx-pair-leverage').waitFor();
  await layout(page, 'pair-max-390');
  await button('两腿调至上限').click();
  await dialog.getByText(/最大总持仓约 100000 KORU/).waitFor();
  await layout(page, 'pair-max-confirm-390');
  await confirm('确认调整两腿杠杆');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await button('设置').click();
  await button('两腿均已达上限').waitFor();
  assert.ok(await button('两腿均已达上限').isDisabled());
  assert.equal(writes.length, 1);
  assert.equal(writes[0].portfolioKey, pairKey(binance));
  assert.deepEqual(writes[0].maxPair.map(l => l.leverage), ['25', '20']);
  assert.deepEqual(changes, [['GATE','25'], ['BINANCE','20']]);
  assert.deepEqual(orders, []);
});

test('CrossEx 调杠杆逐腿提示冲突组合和原因，另一腿可确认并单独修改，1280 / 390', { timeout: 30000 }, async t => {
  const { page, button, confirm, open, service, orders, changes, flags } = await desk(t);
  const { previewId } = await service.preview({
    action: 'open', short: 'OKX', pair: okx, qty: '2000', slice: '2000', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '7.5', dividend: '0',
  }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'other-start', previewId, portfolioKey: pairKey(okx) }, 'fixture');
  await open();
  await cxDefaultPair(page);
  await button('设置').click();
  const select = page.getByLabel('调整实盘杠杆');
  const target = page.getByLabel('目标倍数');
  const issue = page.locator('.cx-setup').getByText(/Gate KORU\/USDT 暂不能调杠杆.*Gate KORU\/USDT 多.*OKX KORU\/USDT 空.*开仓任务执行中/);
  await target.fill('15');
  await issue.waitFor();
  assert.ok(await button('两腿调至上限').isDisabled());
  assert.ok(await button('修改杠杆').isDisabled());
  await layout(page, 'leverage-conflict-1280');
  await page.setViewportSize(mobile);
  await issue.scrollIntoViewIfNeeded();
  await layout(page, 'leverage-conflict-390');
  await select.selectOption('BINANCE');
  await issue.waitFor({ state: 'hidden' });
  await target.fill('15');
  await button('修改杠杆').click();
  await page.getByRole('dialog').getByText(/BINANCE_FUTURE_KORU_USDT/).waitFor();
  await confirm('确认修改杠杆');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await button('设置').click();
  await page.locator('.cx-setup').getByText(/Binance · 15×/).waitFor();
  assert.deepEqual(changes, [['BINANCE', '15']]);
  assert.equal((await service.state('OKX', 'fixture', { pair: okx })).job.status, 'running');
  assert.deepEqual(orders, []);
  flags.accountOffline = true;
  await page.locator('.cxw-drawer').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await button('设置').click();
  await select.waitFor({ state: 'hidden' });
  await issue.waitFor();
  assert.equal(await button('修改杠杆').count(), 0);
});

test('CrossEx 跨组并发写入会显示已确认的拒绝原因且可重新提交', { timeout: 30000 }, async t => {
  const { page, button, confirm, open, service, changes, flags } = await desk(t);
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  flags.beforeChange = () => { entered.resolve(); return release.promise; };
  await service.state('OKX', 'fixture', { pair: okx });
  const other = service.command('leverage', { confirm: true, requestId: 'change-okx', portfolioKey: pairKey(okx),
    uid: '31415', venue: 'OKX', expectedLeverage: '12', leverage: '10' }, 'fixture');
  const writes = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname.endsWith('/write/crossex/leverage')) writes.push(req.postDataJSON().requestId);
  });
  const submit = async () => {
    await page.getByLabel('目标倍数').fill('15');
    await button('修改杠杆').click();
    await confirm('确认修改杠杆');
  };
  try {
    await Promise.race([entered.promise, other]);
    await open();
    await cxDefaultPair(page);
    await button('设置').click();
    await page.getByLabel('调整实盘杠杆').selectOption('BINANCE');
    await submit();
    await page.getByText(/已被拒绝，未派发.*OKX KORU.*正在提交账户操作/).waitFor();
    assert.equal(writes.length, 1);
  } finally { flags.beforeChange = undefined; release.resolve(); await other; }
  await button('设置').click();
  await page.getByLabel('调整实盘杠杆').selectOption('BINANCE');
  await submit();
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await button('设置').click();
  await page.locator('.cx-setup').getByText(/Binance · 15×/).waitFor();
  assert.deepEqual(changes, [['OKX', '10'], ['BINANCE', '15']]);
  assert.equal(writes.length, 2);
  assert.notEqual(writes[0], writes[1]);
});

test('CrossEx 自动调仓和 ADL 共用授权代次，确认期间变化中止，兼容旧投影', { timeout: 30000 }, async t => {
  const { page, button, confirm, open } = await desk(t);
  let epoch = 0;
  const writes = [];
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    state.portfolio.authorizationEpoch = epoch;
    state.ownedPair = binance;
    state.adl = { ...state.adl, enabled: true, symbols: [] };
    await route.fulfill({ json: state });
  });
  await page.route('**/write/crossex/rebalance-config', async route => {
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { message: '已确认测试规则 ' + writes.length } });
  });
  await open();
  await cxView(page, '风险');
  await button('展开详情').click();
  const toggle = page.locator('.cx-rebalance-actions input[type="checkbox"]');
  await toggle.click();
  await confirm('确认开启自动调仓');
  await page.getByText('已确认测试规则 1').waitFor();
  assert.equal(writes[0].authorizationEpoch, 0);
  await button('停用 ADL 自动只减').click();
  epoch = 3;
  await page.waitForResponse(async r => r.url().includes('/api/crossex/state?') &&
    (await r.json()).portfolio.authorizationEpoch === epoch);
  await confirm('确认停用');
  await page.getByText(/自动保护授权已变化/).waitFor();
  assert.equal(writes.length, 1);
  await button('停用 ADL 自动只减').click();
  await confirm('确认停用');
  await page.getByText('已确认测试规则 2').waitFor();
  assert.equal(writes[1].config.adl, false);
  assert.equal(writes[1].authorizationEpoch, 3);
  epoch = undefined;
  await page.reload();
  await cxView(page, '风险');
  await button('停用 ADL 自动只减').click();
  await confirm('确认停用');
  await page.getByText('已确认测试规则 3').waitFor();
  assert.equal('authorizationEpoch' in writes[2], false);
});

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

test('CrossEx 共享 Gate 的两组计划独立启动和暂停，全部停发与急停经原路由生效', { timeout: 30000 }, async t => {
  const { page, panel, button, confirm, open, service, orders } = await desk(t);
  const rows = panel.locator('tbody tr');
  const row = pair => panel.locator('tbody tr[data-pair="' + pairKey(pair) + '"]');
  const progress = page.locator('.cx-progress');
  const start = async qty => {
    await button('按股数').click();
    await page.getByLabel('每腿总股数').fill(qty);
    await page.getByLabel('每批上限').fill('2');
    await button('预览实盘开仓').click();
    await button('确认实盘计划').click();
    await confirm('确认发送实盘委托');
    await cxTask(page);
    await progress.getByText('执行中', { exact: true }).waitFor();
  };
  await open();
  await start('6');
  await cxView(page, '委托');
  await button('OKX').click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await start('10');
  await cxCompare(page);
  assert.equal(await rows.count(), 2);
  await row(binance).getByText(/配对 0 \/ 6 股/).waitFor();
  await row(okx).getByText(/配对 0 \/ 10 股/).waitFor();
  await row(binance).getByRole('button', { name: '切换', exact: true }).click();
  await cxTask(page);
  await progress.getByText(/已配对 0 \/ 6 股/).waitFor();
  await cxCompare(page);
  await button('暂停本组').click();
  await confirm('确认暂停');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await row(binance).getByText('开仓 · 已暂停').waitFor();
  await row(okx).getByText('开仓 · 执行中').waitFor();
  await panel.getByRole('button', { name: '暂停全部开仓', exact: true }).click();
  await confirm('确认暂停全部开仓');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await row(okx).getByText('开仓 · 已暂停').waitFor();
  await panel.getByRole('button', { name: '全部急停', exact: true }).click();
  await confirm('确认全部急停');
  await cxTask(page);
  await progress.getByText('已停止', { exact: true }).waitFor();
  await cxCompare(page);
  await panel.getByText(/暂无当前组合/).waitFor();
  assert.equal(await rows.count(), 0);
  await cxDismiss(page);
  await button('历史组合').click();
  const past = page.getByRole('region', { name: '历史组合' });
  await past.getByRole('button', { name: /OKX/ }).click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await cxTask(page);
  await progress.getByText('已停止', { exact: true }).waitFor();
  const jobs = (await service.state('BINANCE')).portfolio.pairs.map(row => row.job);
  assert.equal(new Set(jobs.map(job => job.id)).size, 2);
  assert.ok(jobs.every(job => job.status === 'stopped' && !job.autoResume));
  assert.deepEqual(orders, []);
});

test('CrossEx 当前组合只显示在途进度，空仓终态转历史，筛选、切组和待核不丢失，1280 / 390', { timeout: 30000 }, async t => {
  const { page, panel, button, open, orders } = await desk(t);
  const leg = (venue, base, side) => ({ venue, symbol: venue + '_FUTURE_' + base + '_USDT', side });
  const pair = (a, b, base) => ({ legA: leg(a, base, 'LONG'), legB: leg(b, base, 'SHORT'), ratioMode: 'qty', ratio: '1' });
  const power = pair('GATE', 'BINANCE', 'POWER');
  const pepe = { ...pair('BINANCE', 'OKX', 'PEPE'), legA: leg('BINANCE', '1000PEPE', 'LONG'), ratio: '1000' };
  const magma = pair('BYBIT', 'BINANCE', 'MAGMA');
  let finished = false;
  const writes = [];
  page.on('request', req => { if (req.url().includes('/write/crossex/')) writes.push(req.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    function row(p, status, patch = {}) {
      const plan = { pair: p, short: 'BINANCE', action: status === 'completed' ? 'close' : 'open', qty: '900', slice: '10', intervalSec: 60,
        capital: '100000', gateLeverage: '25', shortLeverage: '20', spreadBps: '80', slippageBps: '10', feeBps: '7.5', dividend: '0' };
      const job = { id: 'test-' + p.legA.symbol, status, message: '替身任务', pending: null, done: status === 'completed' ? '900' : '10',
        batches: 1, nextAt: null, createdAt: now - 20000, updatedAt: now, validUntil: now + 60000, lastOrders: [], plan };
      return { pair: p, key: pairKey(p), saved: false, revision: 5, job, ownedA: '0', ownedB: '0', reservedUsd: '0',
        exposureUsd: '0', pnlUsd: '0', pending: false, residual: false, adl: false, rebalance: false,
        at: now, spreadBps: '12.6', notice: null, ...patch };
    }
    const pairs = [
      row(power, 'completed'),
      row(pepe, 'stopped', { ownedA: '2000000', ownedB: '-2000000000', exposureUsd: '14947.42', pnlUsd: '-0.59',
        realizedByCoin: { USDT: '-2' }, feesByCoin: { USDT: '0.57' }, spreadBps: '0.54', holding: { at: s.account.at, fundingUsd: '0.0772' } }),
      row(magma, 'paused', { ownedA: '172', ownedB: '-172', exposureUsd: '1160.05', pnlUsd: '-0.74', spreadBps: '17.33' }),
      row(ewy, 'completed', { residual: true, ownedB: '0.001', notice: '剩余单腿待核' }),
      row(binance, finished ? 'completed' : 'running', { saved: true }),
      row(okx, 'stopped', { saved: true }),
    ];
    s.activePair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    s.portfolio = { ...s.portfolio, pairs };
    s.job = pairs.find(r => r.key === pairKey(s.activePair))?.job ?? null;
    await route.fulfill({ json: s });
  });
  await open();
  await cxCompare(page);
  const list = panel.locator('.cx-portfolio-list');
  const rows = list.locator('tbody tr');
  const filters = list.getByRole('group', { name: '筛选组合' });
  const filter = name => filters.getByRole('button', { name, exact: true });
  await filter('当前 4').waitFor();
  assert.equal(await rows.count(), 4);
  assert.equal(await rows.getByRole('progressbar').count(), 2);
  assert.doesNotMatch(await list.innerText(), /POWER|已完成|已停止|100%/);
  const held = rows.filter({ hasText: '1000PEPE' });
  await held.getByText('持仓中').waitFor();
  await held.getByRole('button', { name: '加仓' }).waitFor();
  await held.getByRole('button', { name: /平仓/ }).waitFor();
  await held.getByText(/2,000,000 \/ -2,000,000,000/).waitFor();
  await rows.getByText('开仓 · 已暂停').waitFor();
  await rows.getByText('剩余单腿待核').waitFor();
  for (const size of [{ width: 2394, height: 1080 }, viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, 'current-' + size.width);
    assert.ok(await list.evaluate(el => [...el.querySelectorAll('table, th, td')].every(cell => cell.scrollWidth <= cell.clientWidth + 1)));
    assert.ok(await held.locator('.cx-portfolio-action').evaluate(cell =>
      new Set([...cell.querySelectorAll('button')].map(button => button.offsetTop)).size === 1));
    if (process.env.TP_CROSSEX_SCREENSHOTS) await list.screenshot({ path: 'output/playwright/crossex-current-list-' + size.width + '.png', caret: 'initial' });
  }
  await filter('有仓 3').click();
  const search = list.getByRole('searchbox');
  await search.fill('pepe');
  assert.equal(await rows.count(), 1);
  await search.fill('bybit');
  await rows.getByText('开仓 · 已暂停').waitFor();
  await search.fill('power');
  await button('清除筛选').click();
  await filter('需关注 1').click();
  await rows.getByText('剩余单腿待核').waitFor();
  assert.equal(await rows.count(), 1);
  await filter('运行中 1').click();
  await rows.getByText('开仓 · 执行中').waitFor();
  finished = true;
  await page.locator('.cxw-drawer').getByRole('button', { name: '刷新' }).click();
  await filter('运行中 0').waitFor();
  assert.equal(await rows.count(), 0);
  await filter('当前 3').click();
  assert.equal(await rows.getByRole('progressbar').count(), 1);
  await cxDismiss(page);
  await cxView(page, '总览');
  await button('收益明细').click();
  assert.equal(await page.locator('.cx-progress').isVisible(), false);
  await cxCompare(page);
  assert.ok(await button('移除组合').isEnabled());
  await rows.filter({ hasText: '剩余单腿待核' }).getByRole('button', { name: '切换', exact: true }).click();
  await cxTask(page);
  await page.locator('.cx-progress h2 strong').filter({ hasText: 'EWY' }).waitFor();
  assert.ok(await page.locator('.cx-progress').isVisible());
  await button('切换组合').click();
  await button('历史组合').click();
  const history = page.getByRole('region', { name: '历史组合' });
  await history.getByRole('button', { name: /POWER/ }).waitFor();
  await layout(page, 'past-390');
  await history.getByRole('button', { name: /OKX/ }).click();
  await page.locator('.cxw-title').getByText(/OKX/).waitFor();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  await cxCompare(page);
  assert.equal(await rows.count(), 3);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 多组合状态与草稿隔离、迟到回包、逐组控制、全部停发与急停，1280 / 390', { timeout: 40000 }, async t => {
  const { page, panel, button, confirm, open, orders } = await desk(t);
  const row = pair => panel.locator('tbody tr[data-pair="' + pairKey(pair) + '"]');
  const select = async pair => { await cxCompare(page); await row(pair).getByRole('button', { name: '切换', exact: true }).click(); };
  const writes = [];
  let version = 4;
  const delayed = Promise.withResolvers();
  let delayOkx = true;
  await page.route('**/api/crossex/state?*', async route => {
    const pair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    const state = await (await route.fetch()).json();
    const now = state.now;
    const job = {
      id: 'portfolio-bn', status: 'running', message: '正在等待第一组价差', pending: null,
      done: '2', batches: 1, nextAt: now + 20000, createdAt: now - 10000, updatedAt: now,
      validUntil: now + 3600000, lastOrders: [],
      plan: { pair: binance, short: 'BINANCE', action: 'open', qty: '8', slice: '2', intervalSec: 60,
        capital: '100000', gateLeverage: '25', shortLeverage: '20', spreadBps: '80', slippageBps: '10', feeBps: '7.5', dividend: '0' },
    };
    const idle = {
      saved: true, revision: state.revision, job: null, ownedA: '0', ownedB: '0', reservedUsd: '0', exposureUsd: '0', pnlUsd: '0',
      adl: false, rebalance: false, pending: false, residual: false, spreadBps: '25', at: now, notice: null,
    };
    const pairs = [
      { ...idle, pair: binance, key: pairKey(binance), job, ownedA: '2', ownedB: '-2', reservedUsd: '15', exposureUsd: '40', pnlUsd: '1.25' },
      { ...idle, pair: okx, key: pairKey(okx), at: now - 7000, spreadBps: '9999' },
      { ...idle, pair: ewy, key: pairKey(ewy), pending: true, residual: true, ownedA: '-1', exposureUsd: null,
        pnlUsd: null, at: null, spreadBps: null, notice: '需核对此组对冲委托' },
    ];
    state.portfolio = { version, limits: { concurrency: version, maxTotalUsd: '20000', maxPairUsd: '0' },
      reservedUsd: '15', exposureUsd: null, pairs };
    state.activePair = pair;
    state.historyLoaded = true;
    if (pairKey(pair) === pairKey(binance)) {
      state.job = job;
      state.ownedPair = pair;
      state.owned = state.account.positions = { GATE: '2', BINANCE: '-2', OKX: '0' };
      state.ownedBySymbol = state.account.positionsBySymbol = { [binance.legA.symbol]: '2', [binance.legB.symbol]: '-2' };
    }
    if (delayOkx && pairKey(pair) === pairKey(okx)) {
      delayOkx = false;
      delayed.resolve({ route, state });
      return;
    }
    await route.fulfill({ json: state });
  });
  await page.route('**/api/trade-requests/v1/write/crossex/*', async route => {
    const body = route.request().postDataJSON();
    writes.push({ op: new URL(route.request().url()).pathname.split('/').at(-1), ...body });
    await route.fulfill({ json: { message: '已确认替身操作 ' + (body.action ?? 'start') } });
  });
  await open();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('正在等待第一组价差').waitFor();
  await cxCompare(page);
  await row(binance).getByText(/25%/).waitFor();
  await row(okx).getByText('待刷新').waitFor();
  await row(ewy).getByText(/未决 · 残腿/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /9,999|9999/);
  assert.ok(await button('移除组合').isDisabled());
  assert.ok(await row(okx).getByRole('button', { name: '切换', exact: true }).isEnabled());
  await layout(page, 'portfolio-1280');
  await page.setViewportSize(mobile);
  await layout(page, 'portfolio-390');
  assert.ok(await panel.locator('table').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await row(binance).locator('.cx-portfolio-name button').evaluate(el => el.clientWidth >= 200 && el.clientHeight <= 90));
  assert.ok(await row(binance).evaluate(el => el.clientHeight < 340));
  await cxDismiss(page);
  await cxView(page, '委托');
  const amount = page.getByLabel('每腿参考金额');
  await amount.fill('1100');
  await select(okx);
  const slow = await delayed.promise;
  assert.equal(await page.locator('.cx-progress').count(), 0);
  await cxView(page, '委托');
  assert.ok(await button('预览实盘开仓').isDisabled());
  await select(binance);
  await cxTask(page);
  await page.locator('.cx-progress').getByText('正在等待第一组价差').waitFor();
  await lateReply(slow.route, slow.state);
  await cxView(page, '委托');
  assert.equal(await amount.inputValue(), '1100');
  await select(okx);
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.equal(await amount.inputValue(), '');
  await amount.fill('2200');
  await button('单次').click();
  const preview = page.waitForRequest('**/api/crossex/preview');
  await button('预览实盘开仓').click();
  assert.equal(pairKey((await preview).postDataJSON().plan.pair), pairKey(okx));
  await page.locator('.cx-ticket .cx-preview').waitFor();
  await select(binance);
  await cxTask(page);
  await page.locator('.cx-progress').getByText('正在等待第一组价差').waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await cxView(page, '委托');
  assert.equal(await amount.inputValue(), '1100');
  await cxCompare(page);
  await button('暂停本组').click();
  await confirm('确认暂停');
  await page.getByText('已确认替身操作 pause', { exact: true }).waitFor();
  assert.equal(writes[0].portfolioKey, pairKey(binance));
  assert.equal(writes[0].jobId, 'portfolio-bn');
  await select(okx);
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.equal(await amount.inputValue(), '2200');
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await button('预览实盘开仓').click();
  await button('确认实盘计划').click();
  await confirm('确认发送实盘委托');
  await page.getByText('已确认替身操作 start').waitFor();
  assert.equal(writes[1].portfolioKey, pairKey(okx));
  await cxCompare(page);
  await button('暂停全部开仓').click();
  await page.getByRole('dialog').getByText(/平仓计划和自动调仓设置不变/).waitFor();
  version++;
  await panel.getByText('5 组', { exact: true }).waitFor();
  await confirm('确认暂停全部开仓');
  await page.getByText(/停发目标已变化/).waitFor();
  assert.equal(writes.length, 2);
  await cxCompare(page);
  await button('暂停全部开仓').click();
  await confirm('确认暂停全部开仓');
  await page.getByText('已确认替身操作 pause-opens').waitFor();
  await cxCompare(page);
  await button('全部急停').click();
  await page.getByRole('dialog').getByText(/关闭自动调仓和 ADL 自动只减/).waitFor();
  await confirm('确认全部急停');
  await page.getByText('已确认替身操作 halt').waitFor();
  assert.deepEqual(writes.map(w => w.op), ['control', 'start', 'portfolio', 'portfolio']);
  assert.deepEqual(writes.slice(2).map(w => [w.action, w.version]), [['pause-opens', 5], ['halt', 5]]);
  assert.equal(new Set(writes.map(w => w.requestId)).size, writes.length);
  assert.deepEqual(orders, []);
});

test('CrossEx 三栏工作台双腿价格联动，终态只留持仓和风险，历史可查，1280 / 390', { timeout: 60000 }, async t => {
  const { page, books, openWorkbench, orders, confirm } = await desk(t);
  const leg = (venue, base, side) => ({ venue, symbol: venue + '_FUTURE_' + base + '_USDT', side });
  const pair = (a, b, base) => ({ legA: leg(a, base, 'LONG'), legB: leg(b, base, 'SHORT'), ratioMode: 'qty', ratio: '1' });
  const magma = pair('BYBIT', 'BINANCE', 'MAGMA');
  const pepe = { ...pair('BINANCE', 'OKX', 'PEPE'), legA: leg('BINANCE', '1000PEPE', 'LONG'), ratio: '1000' };
  const sol = pair('GATE', 'BYBIT', 'SOL'), eth = pair('OKX', 'BINANCE', 'ETH');
  const power = pair('GATE', 'BINANCE', 'POWER');
  const writes = [];
  let complete = false, truncated = false;
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    const row = (p, status, spreadBps, ownedA = '0', ownedB = '0') => ({
      pair: p, key: pairKey(p), saved: false, revision: 5, ownedA, ownedB, reservedUsd: '0', spreadBps, at: now,
      entryBasis: p === magma && !truncated ? { avgPriceA: '3.36', avgPriceB: '3.3684', spreadBps: '25' } : undefined,
      ...(p === magma && truncated && { entryBasis: null, entryBasisUnavailableReason: 'history-truncated',
        entryCostReference: { avgPriceA: '3.15', avgPriceB: '3.15441', spreadBps: '14', costAt: s.account.at - 1000 } }),
      exposureUsd: '1160.05', pnlUsd: '-0.74', holding: { at: s.account.at, fundingUsd: '3.0966' },
      residual: p === eth, adl: false, rebalance: false, pending: false, notice: null,
      job: { id: 'demo-' + p.legA.symbol, status, message: '', pending: null, startOwned: '162',
        done: status === 'completed' ? '900' : '10', batches: 1, nextAt: null, createdAt: now - 20000,
        updatedAt: now, validUntil: now + 60000, lastOrders: [],
        plan: { pair: p, short: 'BINANCE', action: 'open', qty: '900', slice: '10', mode: 'maker', intervalSec: 30,
          capital: '50000', gateLeverage: '5', shortLeverage: '5', spreadBps: '15', slippageBps: '10', feeBps: '7.5', dividend: '0' } },
    });
    const pairs = [
      row(power, 'completed', '12.6'), row(magma, complete ? 'completed' : 'paused', '17.33', '172', '-172'),
      row(pepe, 'stopped', '0.54', '2000000', '-2000000000'), row(sol, 'running', '4.86'),
      row(eth, 'completed', '2.16', '1'), row(okx, 'stopped', '1'),
    ];
    s.activePair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    s.portfolio = { ...s.portfolio, pairs, reservedUsd: '320' };
    const chosen = pairs.find(r => r.key === pairKey(s.activePair));
    s.job = chosen?.job ?? null;
    s.account.equity = '50000';
    s.account.available = '36820.20';
    if (chosen) {
      const { legA: a, legB: b } = chosen.pair;
      s.ownedPair = chosen.pair;
      s.revision = chosen.revision;
      s.ownedBySymbol = s.account.positionsBySymbol = { [a.symbol]: chosen.ownedA, [b.symbol]: chosen.ownedB };
      s.account.positionDetailsBySymbol = {
        [a.symbol]: { qty: chosen.ownedA, notional: truncated ? '618.9764' : '580.10', unrealizedPnl: truncated ? '77.1764' : '1.24' },
        [b.symbol]: { qty: chosen.ownedB, notional: truncated ? '618.16972' : '579.95', unrealizedPnl: truncated ? '-75.6112' : '-1.98' },
      };
      for (const [quote, leg, price] of [[s.market.gate, a, '3.37000'], [s.market.short, b, '3.37584']]) {
        const mark = truncated ? (leg === a ? '3.5987' : '3.59401') : price;
        Object.assign(quote, { venue: leg.venue, symbol: leg.symbol, bid: price, ask: price, error: null,
          bids: [[price, '10000']], asks: [[price, '10000']], mark, at: now, markAt: now });
      }
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const button = name => board.getByRole('button', { name, exact: true });
  const chart = board.locator('.cxw-chart');
  const legend = chart.locator('.cxh-legend');
  const items = board.locator('.cxw-summary');
  const getShot = async label => {
    await layout(page, label);
    if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/cx-' + label + '.png', caret: 'initial' });
  };
  const reads = [];
  page.on('request', r => { if (r.url().includes('/price-history')) reads.push(new URL(r.url())); });
  const ready = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('MAGMA') && r.ok());
  await Promise.all([openWorkbench(), ready]);
  await legend.getByText(/Bybit 多/).waitFor();
  await board.locator('.cxw-spread').getByText('+17.33 bp').waitFor();
  await board.locator('.cxw-entry').getByText('+25 bp').waitFor();
  const positions = board.locator('.cxw-positions');
  const spreads = positions.locator('.cxw-position-spreads');
  const averages = positions.locator('tbody td:nth-child(4)');
  assert.deepEqual(await averages.allTextContents(), ['3.36', '3.3684']);
  assert.deepEqual(await spreads.locator('dt').allTextContents(), ['开仓价差', '当前价差']);
  assert.deepEqual(await spreads.locator('dd').allTextContents(), ['+25 bp', '+17.33 bp']);
  assert.equal(await items.count(), 4);
  assert.doesNotMatch(await board.innerText(), /POWER|已完成|已停止|100%/);
  await board.locator('.cxw-title').getByText('两腿已配平').waitFor();
  await board.getByText('+3.0966 USD').waitFor();
  await board.getByText('10 / 900 MAGMA', { exact: true }).waitFor();
  for (const series of ['long', 'short', 'spread']) {
    const path = await chart.locator('g[data-series="' + series + '"] path').first().getAttribute('d');
    assert.match(path, /L/);
  }
  assert.ok(reads.every(url => url.pathname === '/api/crossex/price-history'));
  assert.equal(reads.at(-1).searchParams.get('minutes'), '60');
  const history = await legend.innerText();
  const send = (shift, skew = 0) => {
    const at = Date.now() + shift;
    const book = (price, time) => ({ at: time, bids: [[price, '10000']], asks: [[price, '10000']] });
    books.push('BINANCE', { now: at, rpi: null, gate: book('3.38', at), hedge: book('3.39', at - skew) },
      { legASymbol: magma.legA.symbol, legBSymbol: magma.legB.symbol });
  };
  send(100, 2500);
  await board.locator('.cxw-spread').first().getByText('—').waitFor();
  send(300);
  await board.locator('.cxw-spread').getByText('+29.59 bp').waitFor();
  assert.equal(await legend.innerText(), history);
  const search = board.getByRole('searchbox');
  await search.fill('eth');
  assert.equal(await items.count(), 1);
  assert.match(await board.locator('.cxw-title').innerText(), /MAGMA/);
  await search.fill('');
  await getShot('task-1280');
  await button('委托').click();
  const input = board.locator('.cx-ticket input[placeholder="输入金额"]').first();
  await input.fill('100');
  await button('风险').click();
  await getShot('risk-1280');
  await button('委托').click();
  assert.equal(await input.inputValue(), '100');
  await input.fill('');
  await button('收益明细').click();
  await board.locator('.cx-earnings').waitFor();
  await getShot('income-1280');
  await button('返回价格与价差').click();
  await legend.waitFor();
  for (const key of ['当前挂单', '历史委托', '成交记录', '资金费账单', '双腿持仓']) {
    await board.getByRole('navigation', { name: '持仓与账单' }).getByText(key).click();
    if (key === '成交记录') {
      await button('本组合约').click();
      await board.getByText(/包含共享合约的其他组合/).waitFor();
      await button('账户记录').click();
    }
    assert.ok(await board.locator('.cxw-title').isVisible());
    assert.ok(await chart.isVisible());
  }
  await button('15分').click();
  await legend.waitFor();
  assert.equal(reads.at(-1).searchParams.get('minutes'), '15');
  await button('1小时').click();
  await legend.waitFor();
  truncated = true;
  await button('刷新').click();
  await spreads.getByText('成本参考').waitFor();
  await board.locator('.cxw-entry').getByText('开仓参考').waitFor();
  await button('收益明细').click();
  await board.locator('.cx-entry-basis').getByText('开仓价差参考').waitFor();
  await board.locator('.cx-entry-basis').getByText('+14 bp').waitFor();
  await button('返回价格与价差').click();
  for (const size of [{ width: 1680, height: 1080 }, viewport, mobile]) {
    await page.setViewportSize(size);
    await page.locator('.cx-workbench[data-compact="' + (size === mobile) + '"]').waitFor();
    if (size === mobile) await button('总览').click();
    await legend.waitFor();
    await spreads.getByText('-13.03 bp').waitFor();
    assert.deepEqual(await spreads.locator('dd').allTextContents(), ['+14 bp', '-13.03 bp']);
    assert.deepEqual(await averages.allTextContents(), ['3.15', '3.15441']);
    assert.deepEqual(await positions.locator('tbody td:nth-child(5)').allTextContents(), ['3.5987', '3.59401']);
    assert.match(await positions.innerText(), /成交记录不全，均价按本组持仓成本计算/);
    await getShot('workbench-' + size.width);
    await positions.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    if (size === mobile) {
      const bounds = await positions.boundingBox();
      assert.ok(bounds.y + bounds.height <= (await board.locator('.cxw-bottom').boundingBox()).y);
    }
    if (process.env.TP_CROSSEX_SCREENSHOTS) {
      await positions.screenshot({ path: 'output/playwright/positions-' + size.width + '.png', caret: 'initial' });
    }
    await cxCompare(page);
    await board.locator('.cx-portfolio-table').waitFor();
    await getShot('compare-' + size.width);
    await cxDismiss(page);
    await legend.waitFor();
  }
  truncated = false;
  await spreads.getByText('成交加权').waitFor();
  assert.deepEqual(await averages.allTextContents(), ['3.36', '3.3684']);
  await button('放大图表').click();
  await page.setViewportSize({ width: 844, height: 390 });
  await button('放大时间轴').click();
  await getShot('landscape');
  await button('关闭放大图表').click();
  await page.setViewportSize(mobile);
  await button('切换组合').click();
  await search.fill('bybit');
  await getShot('drawer-390');
  await button('关闭面板').click();
  await button('委托').click();
  await getShot('trade-390');
  assert.ok((await board.locator('.cx-ticket').boundingBox()).y < 420);
  assert.equal(await chart.count(), 0);
  await button('风险').click();
  await getShot('risk-390');
  await button('任务').click();
  await getShot('task-390');
  await page.setViewportSize(viewport);
  await page.locator('.cx-workbench[data-compact=false]').waitFor();
  assert.equal(await search.inputValue(), 'bybit');
  await search.fill('');
  await button('全部急停').click();
  await confirm('取消');
  await button('停止任务').click();
  await confirm('取消');
  complete = true;
  await button('刷新').click();
  await board.locator('.cxw-list').getByText('持仓中').first().waitFor();
  await board.locator('.cxw-active').waitFor({ state: 'detached' });
  assert.equal(await board.getByRole('progressbar').count(), 0);
  assert.doesNotMatch(await board.innerText(), /已完成|已停止|100%/);
  await items.filter({ hasText: 'ETH' }).click();
  await board.locator('.cxw-attention').filter({ hasText: /残腿/ }).waitFor();
  await button('历史组合').click();
  await board.getByRole('button', { name: /POWER/ }).waitFor();
  await button('当前组合').click();
  await button('新建组合').click();
  await board.locator('.cx-custom-panel').waitFor();
  await button('取消').click();
  await button('设置').click();
  await board.locator('.cx-setup').waitFor();
  await board.getByRole('dialog').getByRole('button', { name: '组合管理' }).click();
  await board.locator('.cx-portfolio').getByRole('button', { name: '组合限额' }).click();
  await getShot('settings-1280');
  await button('关闭面板').click();
  await search.fill('ETH');
  assert.equal(await page.locator('.cx-route,.cx-detail-panels').count(), 0);
  assert.equal(await button('详细面板').count(), 0);
  await cxCompare(page);
  await cxDismiss(page);
  await board.waitFor();
  assert.equal(await search.inputValue(), 'ETH');
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 首次连接与单组任务均用工作台，单组执行时不能另选组合或换空腿', { timeout: 35000 }, async t => {
  const { site, service, orders } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const board = page.locator('.cx-workbench');
  const button = name => board.getByRole('button', { name, exact: true });
  const writes = [];
  page.on('request', req => { if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url()); });
  await page.goto(site.origin + '/#/crossex/detail');
  await button('连接账户').click();
  await board.getByText('连接专用 Gate CrossEx 账户').waitFor();
  assert.equal(await button('组合管理').count(), 0);
  assert.equal(await button('急停').count(), 0);
  await cxDismiss(page);
  await button('切换组合').click();
  await board.getByRole('region', { name: '预设组合' }).waitFor();
  assert.ok(await button('自选双腿合约').isEnabled());
  await cxDismiss(page);
  await service.command('setup', {
    confirm: true, requestId: 'single-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const { previewId } = await service.preview({ action: 'open', short: 'BINANCE', pair: binance, qty: '20', slice: '10',
    intervalSec: 17, spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25',
    shortLeverage: '20', feeBps: '3.5', dividend: '0' }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'single-start', previewId, portfolioKey: pairKey(binance) }, 'fixture');
  await page.route('**/api/crossex/state?*', async route => {
    const data = await (await route.fetch()).json();
    delete data.portfolio;
    await route.fulfill({ json: data });
  });
  await page.reload();
  for (const size of [mobile, viewport]) {
    await page.setViewportSize(size);
    await cxView(page, '任务');
    await button('暂停任务').waitFor();
    assert.equal(await button('全部急停').count(), 0);
    if (size === mobile) await button('切换组合').click();
    assert.ok(await button('新建组合').isDisabled());
    assert.ok(await button('自选双腿合约').isDisabled());
    if (size === mobile) await cxDismiss(page);
    await cxView(page, '委托');
    assert.ok(await board.locator('.cx-ticket').getByRole('button', { name: 'OKX', exact: true }).isDisabled());
    await layout(page, 'single-job-' + size.width);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 旧书签、模块首页和双腿直达共用工作台，已有 OKX 任务不会覆盖带入的 Binance 组合', { timeout: 35000 }, async t => {
  const { page, service, openWorkbench, orders } = await desk(t);
  const plan = { action: 'open', short: 'OKX', pair: okx, qty: '20', slice: '10', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '3.5', dividend: '0' };
  const { previewId } = await service.preview(plan, 'fixture');
  await service.command('start', { confirm: true, requestId: 'other-task', previewId, portfolioKey: pairKey(okx) }, 'fixture');
  const writes = [];
  page.on('request', req => { if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url()); });
  const items = [binance.legA, binance.legB].map(({ venue, symbol }) => ({ venue, symbol, base: 'KORU', quote: 'USDT' }));
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  const board = page.locator('.cx-workbench');
  const title = board.locator('.cxw-title');
  await openWorkbench();
  const home = page.url().split('#')[0] + '#/crossex';
  const direct = home + '/' + items.map(item => item.symbol).join('/');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await page.goto(home);
    await title.getByText('OKX', { exact: true }).waitFor();
    await page.goto(direct);
    await title.getByText('Binance', { exact: true }).waitFor();
    await board.locator('.cx-ticket').getByRole('button', { name: 'Binance', pressed: true }).waitFor();
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
    assert.equal(await board.locator('.cxw-active').count(), 0);
    await layout(page, 'import-' + size.width);
    await page.goto(home + '/detail');
    await title.getByText('OKX', { exact: true }).waitFor();
    await cxView(page, '任务');
    await board.getByRole('button', { name: '暂停任务', exact: true }).waitFor();
    assert.equal(await page.locator('.cx-route, .cx-detail-panels').count(), 0);
    assert.equal(await page.getByRole('button', { name: '详细面板' }).count(), 0);
    await layout(page, 'legacy-bookmark-' + size.width);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

async function tabDesk(t, held) {
  const { site, page, button, orders } = await desk(t);
  const writes = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/')) writes.push(path);
  });
  const items = [binance.legA, binance.legB].map(({ venue, symbol }) => ({ venue, symbol, base: 'KORU', quote: 'USDT' }));
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const pair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    s.activePair = pair;
    s.portfolio.pairs = [binance, okx].map(p => ({
      key: pairKey(p), pair: p, saved: true, revision: 1,
      ownedA: held && p === okx ? '2' : '0', ownedB: held && p === okx ? '-2' : '0',
      reservedUsd: '0', exposureUsd: null, pnlUsd: null, job: null, adl: false, rebalance: false,
      pending: false, residual: false, spreadBps: null, at: null, notice: null,
    }));
    if (held && pairKey(pair) === pairKey(okx)) {
      s.ownedPair = pair;
      s.owned = { GATE: '2', BINANCE: '0', OKX: '-2' };
      if (s.account) s.account.positions = s.owned;
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const tab = page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true });
  const current = async name => {
    const legs = board.locator('.cxw-title .cxw-venues > span');
    await legs.nth(0).filter({ hasText: 'Gate' }).getByText('多', { exact: true }).waitFor();
    await legs.nth(1).filter({ hasText: name }).getByText('空', { exact: true }).waitFor();
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
    await board.locator('.cxw-items article[data-selected=true]').getByText(name, { exact: true }).waitFor();
    await cxView(page, '委托');
    await board.locator('.cx-ticket').getByRole('button', { name, exact: true, pressed: true }).waitFor();
    assert.equal(await tab.count(), 1);
  };
  const leave = async () => {
    await hash(page, '#/logs');
    await board.waitFor({ state: 'detached' });
    await page.locator('.open-pages').getByRole('link', { name: '日志', exact: true, current: 'page' }).waitFor();
  };
  const choose = name => board.locator('.cxw-items').getByRole('button', { name: new RegExp('^查看 .*' + name) }).click();
  return { page, site, button, current, choose, leave, tab, writes, orders };
}

test('P1-UI1 CrossEx 旧书签从持仓与任务选组即时换腿，返回页签不复用上次跳转目标', async t => {
  const { page, site, button, current, choose, leave, tab, writes, orders } = await tabDesk(t, true);
  await page.goto(site.origin + '/#/crossex/detail');
  await current('Binance');
  await button('持仓与任务').click();
  const dialog = page.getByRole('dialog', { name: '持仓、任务与记录' });
  await dialog.getByRole('button', { name: /查看CrossEx组合 .*OKX/ }).click();
  await dialog.waitFor({ state: 'detached' });
  await current('OKX');
  await leave();
  await tab.click();
  await current('OKX');
  await choose('Binance');
  await current('Binance');
  await leave();
  await tab.click();
  await current('Binance');
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('P2-B1 CrossEx 带参后选组按页签恢复所选腿和开仓金额，显式带入按链接重新选腿', async t => {
  const { page, site, current, choose, leave, tab, writes, orders } = await tabDesk(t, false);
  const direct = '#/crossex/' + binance.legA.symbol + '/' + binance.legB.symbol;
  await page.goto(site.origin + '/' + direct);
  await current('Binance');
  const amount = page.getByLabel('每腿参考金额');
  await amount.fill('1230');
  await choose('OKX');
  await current('OKX');
  assert.equal(await amount.inputValue(), '');
  await amount.fill('2470');
  await leave();
  await tab.click();
  await current('OKX');
  assert.equal(await amount.inputValue(), '2470');
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await leave();
  await hash(page, direct);
  await current('Binance');
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 三栏工作台通过原确认流程暂停、续跑与停止，空仓后切到历史不重新发单', { timeout: 35000 }, async t => {
  const { page, service, openWorkbench, confirm, orders } = await desk(t);
  const plan = { action: 'open', short: 'OKX', pair: okx, qty: '20', slice: '10', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '12', feeBps: '3.5', dividend: '0' };
  const { previewId } = await service.preview(plan, 'fixture');
  const portfolioKey = pairKey(okx);
  await service.command('start', { confirm: true, requestId: 'board-setup', previewId, portfolioKey }, 'fixture');
  const id = (await service.state('OKX', 'fixture', { pair: okx })).job.id;
  const writes = [];
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.postDataJSON()); });
  await openWorkbench();
  const board = page.locator('.cx-workbench');
  const button = name => board.getByRole('button', { name, exact: true });
  await board.locator('.cxw-title').getByText('OKX').waitFor();
  await button('暂停任务').click();
  await confirm('确认暂停');
  await button('继续执行').click();
  await confirm('取消');
  assert.equal(writes.length, 1);
  await button('修改参数').click();
  await page.locator('.cx-progress').getByRole('button', { name: '取消修改' }).click();
  await board.locator('.cxw-task-details > summary').click();
  await button('继续执行').click();
  await confirm('确认继续实盘');
  await button('暂停任务').waitFor();
  await button('停止任务').click();
  await confirm('确认停止任务');
  await board.locator('.cxw-list').getByText('暂无当前组合').waitFor();
  assert.equal(await board.locator('.cxw-active').count(), 0);
  await button('历史组合').click();
  await board.getByRole('button', { name: /OKX/ }).click();
  await board.locator('.cxw-income').waitFor();
  assert.deepEqual(writes.map(w => w.action), ['pause', 'resume', 'stop']);
  assert.ok(writes.every(w => w.jobId === id && w.portfolioKey === portfolioKey && w.requestId));
  assert.deepEqual(orders, []);
});

test('CrossEx 手机委托预览和取消不发单，切页保留草稿，切组合撤下旧预览', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button, orders, confirm } = await desk(t);
  const writes = [];
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await page.setViewportSize(mobile);
  await openWorkbench();
  const board = page.locator('.cx-workbench');
  await board.locator('.cxh-legend').waitFor();
  await button('委托').click();
  const ticket = board.locator('.cx-ticket');
  const limit = ticket.getByLabel('每批上限');
  await limit.fill('1518');
  await button('风险').click();
  await button('委托').click();
  assert.equal(await limit.inputValue(), '1518');
  await button('预览实盘开仓').click();
  await button('确认实盘计划').click();
  await confirm('取消');
  await ticket.locator('.cx-preview').waitFor();
  await ticket.getByRole('button', { name: 'OKX', exact: true }).click();
  await board.locator('.cxw-title').getByText('OKX').waitFor();
  assert.equal(await ticket.locator('.cx-preview').count(), 0);
  await button('总览').click();
  await board.locator('.cxh-legend').getByText(/OKX 空/).waitFor();
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 切换工作台区域保留撤盘证据，较旧的单腿回退不能恢复同步价差', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button, books, orders } = await desk(t);
  await page.setViewportSize(mobile);
  let streams = 0;
  page.on('request', r => { if (r.url().includes('/api/crossex/books?')) streams++; });
  const firstStream = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.ok());
  let market;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    market ??= state.market;
    state.market = market;
    await route.fulfill({ json: state });
  });
  await Promise.all([firstStream, openWorkbench()]);
  const tape = page.locator('.cxw-tape');
  const spread = page.locator('.cxw-spread strong').first();
  const tick = (at, price) => ({ at, bids: [[price, '10']], asks: [[String(Number(price) + 0.01), '10']] });
  const push = (gate, hedge) => books.push('BINANCE', { gate, hedge, rpi: null });
  await tape.getByText('同步', { exact: true }).waitFor();
  const at = Date.now() + 100;
  push(tick(at, '11'), tick(at, '11.1'));
  await tape.getByText('11.01', { exact: true }).waitFor();
  push(null, tick(at + 10, '11.1'));
  await tape.getByText('待刷新').waitFor();
  assert.equal(await spread.innerText(), '—');
  push(tick(at + 20, '11'), tick(at + 20, '11.1'));
  await tape.getByText('同步', { exact: true }).waitFor();
  push({ at: at + 30, bids: [], asks: [] }, tick(at + 30, '11.1'));
  await tape.getByText('待刷新').waitFor();
  await cxDepth(page);
  await page.locator('.cx-depth').getByText('深度无效', { exact: false }).first().waitFor();
  await cxView(page, '总览');
  await tape.getByText('待刷新').waitFor();
  assert.equal(await spread.innerText(), '—');
  assert.equal(streams, 1);
  push(tick(at + 40, '11'), tick(at + 40, '11.1'));
  await tape.getByText('同步', { exact: true }).waitFor();
  assert.match(await spread.innerText(), /bp/);
  assert.equal(orders.length, 0);
});

test('CrossEx 挂单仅展示当前组合的账户投影，过期时同步隐藏角标、挂单和空态', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button } = await desk(t);
  let old = false, empty = false;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    state.account.at = state.now - (old ? 7000 : 200);
    state.account.openOrders = empty ? [] : [{ at: state.now, id: 'known-gate', text: 'test-open',
      venue: 'GATE', side: 'BUY', qty: '5', price: '12', filled: '0', status: 'OPEN' }];
    await route.fulfill({ json: state });
  });
  await openWorkbench();
  const records = page.locator('.cxw-records');
  const tab = records.getByRole('button', { name: /当前挂单/ });
  await tab.click();
  await records.getByText(/本组视图.*已排除其他组合已核实挂单/).waitFor();
  await records.getByText(/known-gate/).waitFor();
  assert.doesNotMatch(await records.innerText(), /全账户/);
  assert.match(await tab.innerText(), /1/);
  old = true;
  await button('刷新').click();
  await records.getByText('挂单快照待刷新').waitFor();
  assert.doesNotMatch(await records.innerText(), /known-gate|暂无委托记录/);
  assert.doesNotMatch(await tab.innerText(), /1/);
  empty = true;
  await page.setViewportSize(mobile);
  await cxView(page, '风险');
  await button('刷新').click();
  await cxRecord(page, '当前挂单');
  const history = page.locator('.cx-history');
  await history.getByText('挂单快照待刷新').waitFor();
  assert.doesNotMatch(await history.innerText(), /known-gate|暂无委托记录/);
  await cxRecord(page, '历史委托');
  await history.getByText(/本组视图当前挂单 — · 账户近期委托/).waitFor();
  old = false;
  await button('刷新').click();
  await history.getByText(/本组视图当前挂单 0 · 账户近期委托/).waitFor();
  await cxRecord(page, '当前挂单');
  await history.getByText('暂无委托记录').waitFor();
});

test('CrossEx 本组合约保留省略代码的旧 KORU 委托与成交，排除其他腿及显式异标的', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button } = await desk(t);
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    if (state.historyLoaded) {
      const rows = ['GATE', 'BINANCE', 'OKX', 'GATE'].map((venue, i) => ({
        at: state.now, id: 'legacy-row-' + i, text: 't' + i, venue, side: 'BUY', qty: '5', price: '12',
        filled: '5', status: 'FILLED', fee: '0', ...(i === 3 ? { symbol: 'GATE_FUTURE_ETH_USDT' } : {}),
      }));
      state.orders = rows;
      state.trades = rows.map(o => ({ ...o, orderId: o.id, id: 'fill-' + o.id }));
    }
    await route.fulfill({ json: state });
  });
  await openWorkbench();
  const records = page.locator('.cxw-records');
  for (const label of ['历史委托', '成交记录']) {
    await records.getByRole('button', { name: label }).click();
    await button('本组合约').click();
    const rows = records.locator(label === '历史委托' ? 'table.data' : 'table.cx-trades');
    await rows.getByText(/legacy-row-0/).first().waitFor();
    assert.match(await rows.innerText(), /legacy-row-1/);
    assert.doesNotMatch(await rows.innerText(), /legacy-row-[23]/);
    await records.getByText('本组视图当前挂单 0 · 账户近期委托 4 · 成交 4').waitFor();
  }
});
test('CrossEx 抽屉内杠杆请求被拒后露出拒绝原因，手机风险页收到新任务仍展示风险', { timeout: 35000 }, async t => {
  const { page, service, changes, flags, openWorkbench, button, confirm } = await desk(t);
  await page.setViewportSize(mobile);
  await openWorkbench();
  await page.locator('.cxw-title').getByText('Binance').waitFor();
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  flags.beforeChange = () => { entered.resolve(); return release.promise; };
  await service.state('OKX', 'fixture', { pair: okx });
  const other = service.command('leverage', { confirm: true, requestId: 'desk-change-okx', portfolioKey: pairKey(okx),
    uid: '31415', venue: 'OKX', expectedLeverage: '12', leverage: '10' }, 'fixture');
  try {
    await Promise.race([entered.promise, other]);
    await button('设置').click();
    await page.getByLabel('调整实盘杠杆').selectOption('BINANCE');
    await page.getByLabel('目标倍数').fill('15');
    assert.ok(await button('修改杠杆').isEnabled(), await page.locator('dialog.cxw-drawer').innerText());
    await button('修改杠杆').click();
    await confirm('确认修改杠杆');
    await page.getByText(/已被拒绝，未派发.*OKX KORU.*正在提交账户操作/).waitFor();
    assert.equal(await page.locator('dialog.cxw-drawer[open]').count(), 0);
  } finally { flags.beforeChange = undefined; release.resolve(); await other; }
  assert.deepEqual(changes, [['OKX', '10']]);
  await button('风险').click();
  const plan = { action: 'open', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 17,
    spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '3.5', dividend: '0' };
  const { previewId } = await service.preview(plan, 'fixture');
  await service.command('start', { confirm: true, requestId: 'risk-start', previewId }, 'fixture');
  await button('任务').locator('.cxw-dot').waitFor();
  assert.equal(await button('风险').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('.cxw-risk').isVisible());
  assert.ok(await page.locator('.cxw-task').isHidden());
});
test('CrossEx 手机组合抽屉内暂停全部开仓时版本变化，露出拒绝反馈且不写入', { timeout: 30000 }, async t => {
  const { page, openWorkbench, button, confirm, orders } = await desk(t);
  const writes = [];
  let changed = false;
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    if (changed) {
      state.portfolio.version++;
      state.account.available = '43210.12';
    }
    await route.fulfill({ json: state });
  });
  await page.setViewportSize(mobile);
  await openWorkbench();
  await button('切换组合').click();
  await button('暂停全部开仓').click();
  await page.getByRole('dialog').getByText(/平仓计划和自动调仓设置不变/).waitFor();
  changed = true;
  // 等待确认框背后的同一份快照已渲染，再检查版本保护与抽屉反馈。
  await page.locator('.cxw-risk .cxw-line b').filter({ hasText: /43,?210\.12/ }).first().waitFor({ state: 'attached' });
  await confirm('确认暂停全部开仓');
  await page.getByText(/停发目标已变化/).waitFor();
  await page.locator('dialog.cxw-drawer[open]').waitFor({ state: 'detached' });
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 单组账户换绑或重登后撤下旧金额和数量，保留当前双腿且不发单', async t => {
  const { page, openWorkbench, button, orders } = await desk(t);
  let binding = 'old', session;
  const writes = [];
  page.on('request', req => { if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    delete s.portfolio;
    s.bindingVersion += binding;
    if (session) s.sessionScope = session;
    await route.fulfill({ json: s });
  });
  await openWorkbench();
  const ticket = page.locator('.cx-ticket');
  const amount = ticket.locator('input[placeholder="输入金额"]').first();
  await amount.fill('7341');
  binding = 'new';
  await button('刷新').click();
  await ticket.locator('input[placeholder="输入金额"]:placeholder-shown').first().waitFor();
  assert.equal(await amount.inputValue(), '');
  await button('按股数').click();
  await ticket.getByLabel('每腿总股数').fill('42');
  session = 'a'.repeat(64);
  await button('刷新').click();
  await amount.waitFor();
  assert.equal(await amount.inputValue(), '');
  await button('按股数').click();
  assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '');
  assert.equal(await ticket.getByRole('button', { name: 'Binance', pressed: true }).count(), 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 单组在途持仓不标为空仓或新组合，桌面和手机均能进入风险核对实仓', async t => {
  const { page, service, openWorkbench, button, orders, flags } = await desk(t);
  flags.positionIdentities = {};
  const { previewId } = await service.preview({ action: 'open', short: 'BINANCE', pair: binance, qty: '20', slice: '10',
    intervalSec: 17, spreadBps: '-31', slippageBps: '14', capital: '100000', gateLeverage: '25',
    shortLeverage: '20', feeBps: '3.5', dividend: '0' }, 'fixture');
  await service.command('start', { confirm: true, requestId: 'single-held', previewId, portfolioKey: pairKey(binance) }, 'fixture');
  await service.tick();
  assert.equal(orders.length, 2);
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    delete s.portfolio;
    await route.fulfill({ json: s });
  });
  await openWorkbench();
  const board = page.locator('.cx-workbench');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxView(page, '总览');
    const rows = board.locator('.cxw-positions');
    await rows.waitFor();
    assert.doesNotMatch(await board.innerText(), /新组合|暂无本组持仓记录|已空仓/);
    await rows.getByText(/单组 · 执行中.*风险/).waitFor();
    await button('收益明细').click();
    await board.locator('.cxw-income').getByText(/单组持仓和资金费请在/).waitFor();
    assert.doesNotMatch(await board.innerText(), /空仓仅按配比/);
    await button('返回价格与价差').click();
    await button('持仓详情').click();
    await board.locator('.cx-positions-panel').getByText('10 / 10', { exact: true }).first().waitFor();
    const riskFunding = board.locator('.cx-positions-panel .cx-funding-strip');
    await riskFunding.waitFor();
    assert.doesNotMatch(await riskFunding.innerText(), /收益明细/);
    await layout(page, 'single-held-' + size.width);
  }
  assert.equal(orders.length, 2);
});

test('CrossEx 旧书签或上次查看成交后重进工作台仍先显示持仓，不提前拉取账户历史', async t => {
  const { page, openWorkbench, button } = await desk(t);
  const reads = [];
  page.on('request', req => {
    const { pathname, searchParams } = new URL(req.url());
    if (pathname === '/api/crossex/history' || (pathname === '/api/crossex/state' && searchParams.get('history') !== '0')) {
      reads.push(pathname);
    }
  });
  await openWorkbench();
  for (const tab of ['all', 'trades']) {
    await page.evaluate(value => localStorage.setItem('tp.filters.crossex.history.v1', JSON.stringify({ tab: value })), tab);
    await page.reload();
    await page.locator('.cxw-records').waitFor();
    assert.equal(await button('双腿持仓').getAttribute('aria-pressed'), 'true');
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/crossex/state?')), button('刷新').click()]);
    assert.deepEqual(reads, []);
  }
  const loaded = page.waitForRequest(req => new URL(req.url()).pathname === '/api/crossex/state' && !req.url().includes('history=0'));
  await button('成交记录').click();
  await loaded;
  assert.deepEqual(reads, ['/api/crossex/state']);
});

async function noticeHost(page) {
  await page.route('**/api/host', route => route.fulfill({ json: {
    generatedAt: Date.now(), cpu: { usagePercent: 12, cores: 4, loadAverage: [0.2, 0.2, 0.2] },
    memory: { totalBytes: 8e9, availableBytes: 5e9, usedBytes: 3e9, usedPercent: 37.5, swap: null },
    disks: [{ id: 'data', label: '数据盘', totalBytes: 100e9, availableBytes: 70e9, usedBytes: 30e9, usedPercent: 30 }],
    uptimeSeconds: 3600, process: { rssBytes: 1e8, heapUsedBytes: 5e7, uptimeSeconds: 3600, loopDelayMs: null },
    connections: [],
  } }));
}

async function noticeShot(page, label) {
  const name = 'notice-' + label + '-' + page.viewportSize().width;
  await layout(page, name);
  if (process.env.TP_CROSSEX_NOTICE_DIR) {
    await page.screenshot({ path: process.env.TP_CROSSEX_NOTICE_DIR + '/' + name + '.png', caret: 'initial' });
  }
}

test('CrossEx 工作台通知区分 PEPE 挂单、旧杠杆回执、部分成交和同账户其他组，1280 / 390', { timeout: 45000 }, async t => {
  const { page, open, button, orders, flags } = await desk(t);
  await noticeHost(page);
  const pepe = {
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
    ratioMode: 'qty', ratio: '1000',
  };
  const notice = '两腿杠杆已核实，BINANCE_FUTURE_1000PEPE_USDT 25×，OKX_FUTURE_PEPE_USDT 18×';
  flags.priceHistory = (pair, minutes) => {
    const at = Date.now(), intervalMs = priceStepMs(minutes);
    const to = Math.floor(at / intervalMs) * intervalMs, from = to - minutes * 60000;
    const leg = (symbol, price) => ({ symbol, points: Array.from({ length: (to - from) / intervalMs }, (_, i) => ({
      time: from + (i + 1) * intervalMs,
      close: price * (1 + Math.sin(i / 5) / 1000 + (symbol === pepe.legB.symbol ? Math.sin(i / 3) / 10000 : 0)),
    })) });
    return { at, intervalMs, minutes, from, to, a: leg(pair.legA.symbol, 0.0038512), b: leg(pair.legB.symbol, 0.000003852) };
  };
  let phase = 'routine', binding = 'fixture-one', revision = 5, nextLeg;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    const a = { venue: 'BINANCE', symbol: pepe.legA.symbol, side: 'BUY', qty: '50000', price: '0.0038512' };
    const b = { venue: 'OKX', symbol: pepe.legB.symbol, side: 'SELL', qty: '50000000', price: '0.000003852' };
    const pending = { text: nextLeg ? 'cx-m-11111111-1111-4111-8111-111111111111' : 'cx-m-fixture-pepe',
      ...(nextLeg === 'A' ? a : b), tif: 'POC', orderType: 'LIMIT', reduceOnly: false };
    const job = { id: 'pepe-1', status: 'running', message: '盘口变化，已核清撤单，等待重挂',
      plan: { pair: pepe, short: 'OKX', action: 'open', qty: '340000000', slice: '50000', mode: 'maker', makerLeg: nextLeg ?? 'B',
        intervalSec: 30, capital: '50000', gateLeverage: '25', shortLeverage: '18', spreadBps: '1', slippageBps: '10',
        feeBps: '7.5', dividend: '0' },
      done: '2102000', batches: 43, updatedAt: now, createdAt: now - 1800000, validUntil: now + 60000,
      lastOrders: [], pending, nextAt: null };
    if (nextLeg) {
      const batch = '22222222-2222-4222-8222-222222222222', other = nextLeg === 'A' ? b : a;
      const first = nextLeg === 'A' ? 'BN 1000PEPE 多' : 'OKX PEPE 空', second = nextLeg === 'A' ? 'OKX PEPE 空' : 'BN 1000PEPE 多';
      const maker = { ...pending, text: 'cx-m-' + batch, id: '191', average: pending.price, filled: pending.qty,
        terminal: true, status: 'FILLED', at: now - 32000 };
      const hedge = { ...other, text: 'cx-i-' + batch + '-0123456789abcdef', id: '192', average: other.price, filled: other.qty,
        tif: 'IOC', reduceOnly: false, terminal: true, status: 'FILLED', at: now - 31000 };
      job.nextAt = now - 100;
      if (phase === 'complete') {
        job.message = '本批已完成（' + first + ' ' + maker.filled + ' / ' + second + ' ' + hedge.filled + '），等待下一批';
        job.lastOrders = [hedge, maker];
      } else {
        const status = phase === 'cancel' ? 'CANCELLED' : 'REJECT';
        job.message = first + ' 未成交（' + status + '），等待下一批';
        job.lastOrders = [{ ...maker, status, makerZero: phase === 'cancel' ? 'cancel' : 'touch', filled: '0', average: null }];
        if (phase === 'cancel') {
          job.lastOrders[0].makerCancel = 'priceGuard';
          job.makerStats = { since: now - 600000, settled: 887, withFill: 6, zeroCancelled: 881, samePrice: 418,
            zeroReasons: { chase: 500, priceGuard: 300, asset: 81 } };
        }
      }
    }
    const row = { pair: pepe, key: pairKey(pepe), revision: ++revision, ownedA: '2102000', ownedB: '-2102000000',
      saved: true, reservedUsd: '100', exposureUsd: '16200', pnlUsd: '12', at: now, spreadBps: '2.08',
      pending: true, residual: phase === 'residual', adl: false, rebalance: false, job, notice };
    const other = { ...row, pair: binance, key: pairKey(binance), job: null, notice: '调仓委托待核',
      ownedA: '0', ownedB: '0', spreadBps: null };
    s.bindingVersion = binding;
    s.portfolio.pairs = [row, other];
    if (pairKey(s.activePair) === row.key) {
      s.revision = row.revision;
      s.notice = phase === 'mixed' ? notice + '，另一腿待核' : notice;
      s.ownedPair = pepe;
      s.job = job;
      s.pendingId = phase === 'unknown' ? null : '2249543521423616';
      s.pendingPositive = phase === 'partial';
      s.pendingFill = phase === 'partial' ? '2000' : '0';
      s.pendingConflict = phase === 'conflict';
      s.ownedBySymbol = s.account.positionsBySymbol = { [pepe.legA.symbol]: row.ownedA, [pepe.legB.symbol]: row.ownedB };
      s.account.leverageBySymbol = { [a.symbol]: '25', [b.symbol]: '18' };
      s.account.openOrders = [{ ...pending, id: s.pendingId, filled: s.pendingFill, average: s.pendingPositive ? pending.price : null,
        status: s.pendingPositive ? 'PARTIALLY_FILLED' : 'OPEN', terminal: false, at: now }];
      if (nextLeg) {
        s.trades = [{ venue: pending.venue, text: 'koru-f-previous', id: '777', orderId: s.pendingId, qty: '3',
          price: '10', side: 'BUY', at: now - 120000 }];
        s.orders = [...job.lastOrders];
      }
      for (const [quote, leg, price] of [[s.market.gate, pepe.legA, '0.0038512'], [s.market.short, pepe.legB, '0.000003852']]) {
        Object.assign(quote, { symbol: leg.symbol, venue: leg.venue, mark: price, ask: price, bid: price,
          bids: [[price, '50000000']], asks: [[price, '50000000']] });
      }
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const blue = page.locator('.cx-desk > .callout.info').filter({ hasText: notice });
  const warning = board.locator('.cxw-attention');
  const select = async name => {
    if (page.viewportSize().width === mobile.width) await button('切换组合').click();
    await board.locator('.cxw-summary').filter({ hasText: name }).click();
  };
  const refresh = async () => {
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/crossex/state?')), button('刷新').click()]);
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
  };
  await open();
  await select('1000PEPE');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await blue.waitFor();
    await board.locator('.cxw-title').getByText('1000PEPE / PEPE').waitFor();
    if (size === viewport) {
      await board.locator('.cxw-summary').getByText('挂单在途').waitFor();
      assert.match(await board.locator('.cxw-tabs').innerText(), /需关注\s*1/);
      assert.doesNotMatch(await board.locator('.cxw-title').innerText(), /已配平/);
    }
    await cxTask(page);
    await board.locator('.cx-leg-order').getByText('挂单在途').waitFor();
    assert.equal(await warning.count(), 0);
    await button('委托详情').click();
    await board.locator('.cx-job-detail').getByText(/cx-m-fixture-pepe.*2249543521423616/).waitFor();
    await button('委托详情').click();
    await cxView(page, '总览');
    await board.locator('.cxh-legend').getByText(/OKX 空/).waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await noticeShot(page, 'maker');
    await blue.getByRole('button', { name: '关闭提示' }).press('Enter');
    await blue.waitFor({ state: 'hidden' });
    await refresh();
    assert.equal(await blue.count(), 0);
    await page.locator('.cx-receipt summary').click();
    await page.locator('.cx-receipt p').getByText(notice).waitFor();
    await noticeShot(page, 'record');
    await page.locator('.cx-receipt summary').click();
    nextLeg = size === viewport ? 'A' : 'B';
    for (phase of ['complete', 'cancel', 'reject']) {
      await refresh();
      await cxTask(page);
      const progress = board.locator('.cx-progress');
      await button('任务记录').click();
      await progress.locator('.cx-job-detail').getByText(phase === 'complete' ? /本批已完成/ :
        phase === 'cancel' ? /未成交（CANCELLED）/ : /未成交（REJECT）/).waitFor();
      const stats = progress.getByRole('region', { name: '挂单成交与撤单原因' });
      if (phase === 'cancel') {
        await stats.getByText(/6 笔有成交.*0.68%/).waitFor();
        await stats.getByText(/881 笔.*相邻两笔同价的零成交撤单累计 418 对/).waitFor();
        await stats.getByText('挂价保护收紧 · 300 笔').waitFor();
        await stats.scrollIntoViewIfNeeded();
        await noticeShot(page, 'maker-stats');
      } else assert.equal(await stats.count(), 0);
      await button('任务记录').click();
      if (phase === 'reject') {
        await warning.waitFor();
        await progress.locator('.callout').getByText(/cx-m-11111111/).waitFor();
        assert.equal(await progress.locator('.callout').getByRole('button', { name: '关闭提示' }).count(), 0);
      } else {
        assert.equal(await warning.count(), 0);
        await progress.locator('.cx-leg-order').getByText('挂单在途').waitFor();
        assert.doesNotMatch(await progress.innerText(), /等待下一批/);
        await button('委托详情').click();
        await progress.locator('.cx-job-detail').getByText(/cx-m-11111111.*2249543521423616/).waitFor();
        if (phase === 'cancel') await progress.locator('.cx-job-detail').getByText('挂价保护收紧', { exact: true }).waitFor();
        await button('委托详情').click();
        await page.evaluate(() => window.scrollTo(0, 0));
        await noticeShot(page, 'next-' + phase);
      }
      await cxView(page, '总览');
    }
    nextLeg = undefined;
    phase = 'routine';
    await select('KORU');
    await warning.getByText(/调仓委托待核/).waitFor();
    assert.equal(await page.locator('.cx-receipt').count(), 0);
    await select('1000PEPE');
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await blue.count(), 0);
    binding += '-changed';
    await refresh();
    await blue.getByRole('button', { name: '关闭提示' }).click();
    await blue.waitFor({ state: 'hidden' });
    for (phase of ['partial', 'unknown', 'residual', 'conflict']) {
      await refresh();
      await warning.waitFor();
      assert.doesNotMatch(await warning.innerText(), /杠杆已核实/);
      if (phase === 'residual') assert.match(await warning.innerText(), /残腿/);
      await cxTask(page);
      const detail = board.locator('.cx-progress .callout').filter({ hasText: 'cx-m-fixture-pepe' });
      await detail.waitFor();
      assert.equal(await detail.getByRole('button', { name: '关闭提示' }).count(), 0);
      if (phase === 'partial') assert.match(await detail.innerText(), /已知成交下限 2000/);
      if (phase === 'conflict') {
        assert.match(await detail.innerText(), /回报冲突/);
        await noticeShot(page, 'conflict');
      }
      await cxView(page, '总览');
    }
    phase = 'mixed';
    await refresh();
    const risk = page.locator('.cx-desk > .callout.warning').filter({ hasText: '另一腿待核' });
    await risk.waitFor();
    assert.equal(await risk.getByRole('button').count(), 0);
    phase = 'routine';
    binding += '-new';
    await refresh();
    await blue.waitFor();
  }
  assert.deepEqual(orders, []);
});

async function startDialog({ page, open, button }, size) {
  await page.setViewportSize(size);
  if (page.url().endsWith('#/crossex')) await page.reload();
  else await open();
  await cxView(page, '委托');
  await button('按股数').click();
  await page.getByLabel('每腿总股数').fill('6');
  await page.getByLabel('每批上限').fill('2');
  await button('预览实盘开仓').click();
  await button('确认实盘计划').click();
  return page.locator('dialog.tp-dialog[open]').getByRole('button', { name: '确认发送实盘委托' });
}

// 在同一次点击内跨过截止点，不给 React 和到期定时器更新上一帧读数的机会。
async function expireOnClick(button, afterSave = false) {
  await button.evaluate((element, afterSave) => {
    const expire = () => {
      const now = performance.now.bind(performance);
      performance.now = () => now() + 6000;
    };
    if (!afterSave) element.addEventListener('click', expire, { once: true, capture: true });
    else {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        save.call(this, key, value);
        if (key.startsWith('tp:pending-trade:') && key.endsWith(':crossex') && JSON.parse(value).some(r => r.operation === 'start')) {
          Storage.prototype.setItem = save;
          expire();
        }
      };
    }
  }, afterSave);
  await button.click();
}

test('CX-FRESH-CONFIRM 开仓确认或新号保存时账户过期均不提交，刷新后可正常启动，1280 / 390', { timeout: 30000 }, async t => {
  const fixture = await desk(t);
  fixture.flags.positionIdentities = {};
  const { page, service, orders } = fixture;
  const writes = [];
  page.on('request', req => { if (req.url().includes('/write/crossex/start')) writes.push(req.postDataJSON()); });
  for (const size of [viewport, mobile]) {
    for (const afterSave of [false, true]) {
      await expireOnClick(await startDialog(fixture, size), afterSave);
      await page.locator('.cx-desk > .callout').first().waitFor();
      assert.equal(writes.length, 0);
      await page.locator('.cx-desk > .callout.error').filter({ hasText: /预览已失效|账户现场已过期/ }).waitFor();
      assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key =>
        key.startsWith('tp:pending-trade:') && key.endsWith(':crossex') && JSON.parse(sessionStorage[key]).length)), false);
      await service.tick();
      assert.ok(!(await service.state('BINANCE')).job);
      assert.deepEqual(orders, []);
    }
  }
  // 新鲜时正常提交，等服务受理后再让页面时钟跨过截止点，不能把迟到回执当作未发。
  const start = await startDialog(fixture, mobile);
  const pending = await nextRequest(page, '**/api/trade-requests/v1/write/crossex/start');
  await start.click();
  const route = await pending.taken;
  const response = await route.fetch();
  assert.equal(response.status(), 200);
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 6000;
  });
  await route.fulfill({ response });
  await page.getByText('已受理，将在每批发送前重新核对', { exact: true }).first().waitFor();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('执行中', { exact: true }).waitFor();
  assert.equal(writes.length, 1);
  assert.equal((await service.state('BINANCE')).job.status, 'running');
  assert.deepEqual(orders, []);
  await service.tick();
  assert.deepEqual(orders.map(o => [o.venue, o.side, o.filled]), [['GATE', 'BUY', '2'], ['BINANCE', 'SELL', '2']]);
  const { job, owned } = await service.state('BINANCE');
  assert.equal(job.done, '2');
  assert.equal(job.batches, 1);
  assert.equal(owned.GATE, '2');
  assert.equal(owned.BINANCE, '-2');
});

test('CX-FRESH-CONFIRM 二次验证通过时账户已过期不得重放，现场新鲜才沿用原号启动，1280 / 390', { timeout: 40000 }, async t => {
  for (const size of [viewport, mobile]) await t.test(String(size.width), child => checkStartReplay(child, size));
});

async function checkStartReplay(t, size) {
  const fixture = await desk(t);
  const { page, service, orders } = fixture;
  const attempts = [], sealed = [];
  page.on('request', req => { if (req.url().endsWith('/api/crossex/seal')) sealed.push(req.postDataJSON().requestId); });
  await page.route('**/api/security/step-up', route => route.fulfill({
    json: { token: 'fixture-trade', method: 'password', ttlMs: 300000, expiresAt: Date.now() + 300000 },
  }));
  await page.route('**/api/trade-requests/v1/write/crossex/start', route => {
    attempts.push(route.request().postData());
    if (route.request().headers()['x-pa-stepup-token'] === 'fixture-trade') return route.continue();
    return route.fulfill({ status: 403, json: { code: 'step_up_required', scope: 'trade', methods: ['password'] } });
  });
  for (const expired of [true, false]) {
    await (await startDialog(fixture, size)).click();
    const modal = page.locator('[data-stepup-modal]');
    await modal.locator('[data-trading-mode]').uncheck();
    await modal.locator('[data-stepup-modal-input]').fill('fixture');
    const submit = modal.locator('[data-stepup-modal-submit]');
    if (expired) {
      await expireOnClick(submit);
      await page.locator('.cx-desk > .callout.error').filter({ hasText: /未重发请求，请刷新后重新确认/ }).waitFor();
      assert.equal(attempts.length, 1);
      assert.deepEqual(sealed, [JSON.parse(attempts[0]).requestId]);
      assert.ok(!(await service.state('BINANCE')).job);
    } else {
      await submit.click();
      await cxTask(page);
      await page.locator('.cx-progress').getByText('执行中', { exact: true }).waitFor();
      assert.equal(attempts.length, 3);
      assert.notEqual(JSON.parse(attempts[0]).requestId, JSON.parse(attempts[1]).requestId);
      assert.equal(attempts[1], attempts[2]);
      assert.equal(sealed.length, 1);
      assert.equal((await service.state('BINANCE')).job.status, 'running');
    }
    assert.deepEqual(orders, []);
  }
}

test('CX-FRESH-CONFIRM 账户在停发确认时过期仍可暂停、停止和全部急停', { timeout: 30000 }, async t => {
  const fixture = await desk(t);
  const { page, button, service, orders } = fixture;
  const actions = [];
  const stop = async (label, confirmation, status) => {
    await button(label).click();
    const answer = page.waitForResponse(r => /\/write\/crossex\/(control|portfolio)$/.test(r.url()));
    await expireOnClick(page.locator('dialog.tp-dialog[open]').getByRole('button', { name: confirmation, exact: true }));
    const reply = await answer;
    assert.equal(reply.status(), 200);
    actions.push(reply.request().postDataJSON().action);
    assert.equal((await service.state('BINANCE')).job.status, status);
  };
  await (await startDialog(fixture, viewport)).click();
  await stop('暂停任务', '确认暂停', 'paused');
  await button('继续执行').waitFor();
  await stop('停止任务', '确认停止任务', 'stopped');
  await page.locator('.cxw-list').getByText('暂无当前组合').waitFor();
  await (await startDialog(fixture, mobile)).click();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('执行中', { exact: true }).waitFor();
  await stop('急停', '确认全部急停', 'stopped');
  assert.deepEqual(actions, ['pause', 'stop', 'halt']);
  assert.deepEqual(orders, []);
});

test('CX-FRESHNESS 账户剩余时效到点即禁用预览，切历史、唤醒和迟到旧账户不能续期', { timeout: 30000 }, async t => {
  const { page, open, button, orders } = await desk(t);
  const path = '**/api/crossex/state?*';
  const changing = '任务或账户正在变化，等待最新现场';
  const board = page.locator('.cx-workbench');
  const connection = board.locator('.cxw-connection');
  const preview = button('预览实盘开仓');
  const writes = [];
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await freeze(page, '2040-01-01T00:00:00Z');
  await open();
  await connection.getByText('已连接').waitFor();
  await cxView(page, '委托');
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
  // 服务端年龄 1300 ms，首次 HTTP 等待 3200 ms，应只剩 1500 ms。让下一次读取悬挂。
  const aged = async () => {
    const first = await nextRequest(page, path);
    await button('刷新').click();
    const route = await first.taken;
    const body = await (await route.fetch()).json();
    body.account.at = body.now - 1300;
    await page.clock.fastForward(3200);
    const following = await nextRequest(page, path);
    await route.fulfill({ json: body });
    await connection.getByText('已连接').waitFor();
    await page.clock.runFor(1);
    const pending = await following.taken;
    return { pending, body };
  };
  const first = await aged();
  await page.clock.fastForward(1498);
  assert.ok(await preview.isEnabled());
  await page.clock.runFor(1);
  await connection.getByText('待刷新').waitFor();
  assert.ok(await preview.isDisabled());
  assert.ok(await board.locator('.cxw-halt').isEnabled());
  const second = await aged();
  const race = { ...second.body, account: null, accountError: changing, historyError: changing, historyLoaded: false };
  await second.pending.fulfill({ json: race });
  await connection.getByText('更新中').waitFor();
  assert.ok(await preview.isDisabled());
  await page.route(path, route => route.fulfill({ json: race }));
  await page.clock.fastForward(700);
  await cxRecord(page, '历史委托');
  await board.getByText('正在更新账户与记录…').waitFor();
  await hidden(page, true);
  await page.clock.fastForward(800);
  await hidden(page, false);
  await board.getByText('账户与记录待刷新').waitFor();
  await page.locator('.cx-desk > .callout.error').getByText(changing).waitFor();
  await page.unroute(path);
  await page.route(path, async route => {
    const current = await (await route.fetch()).json();
    current.bindingVersion = 'new-account';
    current.account.uid = '92345';
    await route.fulfill({ json: current });
  });
  await button('刷新').click();
  await connection.getByText('已连接').waitFor();
  const amount = page.getByLabel('每腿参考金额');
  assert.equal(await amount.inputValue(), '');
  await amount.fill('500000');
  await lateReply(first.pending, first.body);
  await page.clock.runFor(20);
  assert.equal(await amount.inputValue(), '500000');
  assert.ok(await preview.isEnabled());
  await page.clock.resume();
  await button('设置').click();
  await board.locator('.cx-setup h2').getByText(/UID 92345/).waitFor();
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 工作台通知遇连续账本竞争时只补读一次，超时和其他错误仍提示，1280 / 390', { timeout: 35000 }, async t => {
  const { page, open, button, orders } = await desk(t);
  await noticeHost(page);
  const changing = '任务或账户正在变化，等待最新现场';
  let error = '';
  const hits = [];
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    if (error) {
      s.account = null;
      s.accountError = s.leverageBlocked = s.historyError = error;
      s.historyLoaded = false;
      if (error === changing) hits.push(Date.now());
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const connection = board.locator('.cxw-connection');
  const refresh = () => board.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const alert = page.locator('.cx-desk > .callout.error');
  await open();
  await connection.getByText('已连接').waitFor();
  await cxRecord(page, '历史委托');
  await board.getByText(/账户近期委托 0/).waitFor();
  await button('设置').click();
  const drawer = page.locator('.cxw-drawer');
  const close = drawer.getByRole('button', { name: '关闭面板' });
  await close.focus();
  const top = await page.evaluate(() => scrollY);
  error = changing;
  await connection.getByText('更新中').waitFor();
  assert.equal(await close.evaluate(b => b === document.activeElement), true);
  assert.equal(await page.evaluate(() => scrollY), top);
  await close.click();
  await board.getByText('正在更新账户与记录…').waitFor();
  assert.equal(await alert.count(), 0);
  assert.doesNotMatch(await board.innerText(), /任务或账户正在变化|历史读取失败|历史记录读取失败/);
  await button('本组合约').click();
  await board.getByText('正在更新账户与记录…').waitFor();
  assert.equal(await button('预览实盘开仓').isDisabled(), true);
  await noticeShot(page, 'updating');
  await page.setViewportSize(mobile);
  await cxView(page, '总览');
  await noticeShot(page, 'updating');
  await alert.filter({ hasText: changing }).waitFor({ timeout: 9000 });
  assert.equal(await page.getByText(changing).count(), 1);
  assert.ok(hits.length >= 2 && hits.length <= 5, '连续竞争只提前下一轮，不能反复快速重读');
  const gaps = hits.slice(1).map((at, i) => at - hits[i]);
  assert.ok(gaps[0] < 1700 && gaps.slice(1).every(ms => ms > 1200), '连续重读间隔（ms）' + gaps.join(', '));
  await noticeShot(page, 'expired');
  error = '';
  await refresh();
  await connection.getByText('已连接').waitFor();
  await alert.waitFor({ state: 'hidden' });
  error = changing + '，其他错误';
  await refresh();
  await alert.getByText(error).waitFor();
  assert.equal(await alert.getByRole('button').count(), 0);
  await page.setViewportSize(viewport);
  await noticeShot(page, 'error');
  assert.deepEqual(orders, []);
});

test('CrossEx 核仓一致只留在任务操作记录，刷新不占顶栏，残腿仍告警，1280 / 390', { timeout: 25000 }, async t => {
  const { page, open, button } = await desk(t);
  await noticeHost(page);
  const matched = '实仓与账本一致';
  const residual = matched + '（存在残腿）';
  let notice = matched;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    await route.fulfill({ json: { ...state, notice } });
  });
  const banner = page.locator('.cx-desk > .callout').filter({ hasText: matched });
  const record = page.locator('.cxw-task .cx-receipt');
  const drawer = page.locator('.cxw-drawer[data-sheet=settings]');
  await open();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await page.locator('.cxw-connection[data-ready=true]').waitFor();
    await cxView(page, '总览');
    assert.equal(await banner.count(), 0);
    await noticeShot(page, 'reconciled');
    await cxView(page, '任务');
    assert.equal(await record.getAttribute('open'), null);
    await record.getByText('操作记录').click();
    await record.getByText(matched, { exact: true }).waitFor();
    await record.getByText('操作记录').click();
    await button('设置').click();
    await drawer.waitFor();
    // 让轮询送达残腿告警，避免与即将被收起的面板争抢刷新按钮。
    notice = residual;
    await drawer.waitFor({ state: 'hidden' });
    await page.getByRole('alert').getByText(residual, { exact: true }).waitFor();
    assert.equal(await banner.getByRole('button', { name: '关闭提示' }).count(), 0);
    assert.equal(await record.count(), 0);
    await noticeShot(page, 'residual');
    await button('设置').click();
    notice = matched;
    await drawer.getByRole('button', { name: '刷新', exact: true }).click();
    await record.waitFor();
    assert.equal(await banner.count(), 0);
    await drawer.getByRole('button', { name: '关闭面板' }).click();
  }
});

test('CrossEx 工作台通知关闭后轮询不重现，再次向替身提交同文回执可见', { timeout: 25000 }, async t => {
  const { page, open, button, confirm, flags, changes } = await desk(t, { GATE: '3', BINANCE: '4', OKX: '12' });
  await noticeHost(page);
  flags.adlSymbols = true;
  const notice = '两腿杠杆已核实，GATE_FUTURE_KORU_USDT 25×，BINANCE_FUTURE_KORU_USDT 20×';
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.notice ??= notice;
    await route.fulfill({ json: s });
  });
  const blue = page.locator('.cx-desk > .callout.info').filter({ hasText: notice });
  await open();
  await blue.getByRole('button', { name: '关闭提示' }).click();
  await blue.waitFor({ state: 'hidden' });
  await page.waitForResponse(r => r.url().includes('/api/crossex/state?'));
  assert.equal(await blue.count(), 0);
  await button('两腿调至上限').click();
  await confirm('确认调整两腿杠杆');
  await blue.waitFor();
  assert.deepEqual(changes, [['GATE', '25'], ['BINANCE', '20']]);
  await noticeShot(page, 'resubmitted');
  await blue.getByRole('button', { name: '关闭提示' }).click();
  await button('刷新').click();
  await page.locator('.cxw-connection[data-ready=true]').waitFor();
  assert.equal(await blue.count(), 0);
});

async function checkFlatHandoff(t, balance) {
  const { page, button, confirm, open, orders } = await desk(t);
  const text = 'koru-br-11111111-1111-4111-8111-111111111111';
  const attempts = [];
  let version = 10, eligible = false, verified = false;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const at = s.now - 90000;
    s.activePair = s.ownedPair = binance;
    s.flatKoruHandoff = eligible || undefined;
    s.flatKoruBalance = (eligible && balance) || undefined;
    s.job = { id: 'legacy-flat', status: 'review', done: '0', batches: 0, nextAt: null, pending: null,
      validUntil: s.now + 60000, createdAt: at - 60000, updatedAt: at, message: '重启后未能结清，请核对委托和残腿',
      lastOrders: [{ text, id: '7', venue: 'GATE', side: 'SELL', qty: '15', filled: '15', average: '10',
        price: '10', terminal: true, status: 'FILLED', tif: 'FOK', reduceOnly: true, at }],
      plan: { action: 'open', short: 'BINANCE', qty: balance ? '15' : '45', slice: '15', intervalSec: 1,
        capital: '100000', gateLeverage: '25', shortLeverage: '20', spreadBps: '80', slippageBps: '10', feeBps: '5', dividend: '0' } };
    s.portfolio = { ...s.portfolio, handoffVersion: version, pairs: [
      { pair: binance, key: pairKey(binance), job: s.job, pending: true, revision: s.revision, ownedA: '0', ownedB: '0',
        saved: true, pendingLeverage: false, reservedUsd: '15', exposureUsd: '0', pnlUsd: null,
        adl: false, rebalance: false, residual: false, spreadBps: null, at: null, notice: null },
    ] };
    await route.fulfill({ json: s });
  });
  await page.route('**/api/security/step-up', async route => {
    const body = route.request().postDataJSON();
    verified = body.scope === 'standard' && body.password === 'fixture';
    await route.fulfill({ json: { token: 'verified', method: 'password', ttlMs: 300000, expiresAt: Date.now() + 300000 } });
  });
  await page.route('**/api/trade-requests/v1/write/crossex/*', async route => {
    const request = route.request();
    attempts.push(request.postDataJSON());
    if (!verified || request.headers()['x-pa-stepup-token'] !== 'verified') {
      return route.fulfill({ status: 403, json: { code: 'step_up_required', scope: 'standard', methods: ['password'] } });
    }
    await route.fulfill({ json: { message: '已核实本组外部平仓，保留其他组归属' } });
  });
  await open();
  await cxDefaultPair(page);
  await cxTask(page);
  const apply = button('已在外部全平');
  await button('核对订单与持仓').waitFor();
  assert.equal(await apply.count(), 0);
  eligible = true;
  await apply.click();
  if (balance) {
    await page.getByRole('dialog').getByText(/原仓身份仍需人工核对.*koru-br-.*不会下单或重复入账/).waitFor();
    assert.doesNotMatch(await page.getByRole('dialog').innerText(), /缺少拒单原号记录|旧批次/);
  } else await page.getByRole('dialog').getByText(/缺少拒单原号记录.*koru-br-.*不会下单或重复入账/).waitFor();
  await layout(page, balance ? 'flat-balance-1280' : 'flat-koru-1280');
  version++;
  await page.waitForResponse(async r => r.url().includes('/api/crossex/state?') && (await r.json()).portfolio.handoffVersion === version);
  await confirm('确认全平并永久停止');
  await page.getByText('组合或账户已变化，请重新核对').waitFor();
  assert.equal(attempts.length, 0);
  await page.setViewportSize(mobile);
  await cxTask(page);
  await apply.click();
  await layout(page, balance ? 'flat-balance-390' : 'flat-koru-390');
  await confirm('取消');
  assert.equal(attempts.length, 0);
  await apply.click();
  await confirm('确认全平并永久停止');
  const stepUp = page.locator('[data-stepup-modal]');
  await stepUp.waitFor();
  assert.equal(attempts.length, 1);
  await stepUp.locator('[data-stepup-modal-input]').fill('fixture');
  await stepUp.locator('[data-stepup-modal-submit]').click();
  await page.getByText('已核实本组外部平仓，保留其他组归属', { exact: true }).waitFor();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.partialDeepStrictEqual(attempts[1], { confirm: true, action: 'handoff', jobId: 'legacy-flat',
    portfolioKey: pairKey(binance), version });
  assert.ok(attempts[1].bindingVersion && attempts[1].requestId && attempts[1].sessionScope && attempts[1].revision);
  assert.deepEqual(orders, []);
}

test('CX-FLAT-HANDOFF 已平旧批次逐组交接，普通空仓无入口，版本变化作废，二次验证后按原号提交，1280 / 390',
  t => checkFlatHandoff(t, false));

test('CX-FLAT-BALANCE 只减核平待核提示原仓身份，版本变化或取消不提交，二次验证后单独终止，1280 / 390',
  t => checkFlatHandoff(t, true));
