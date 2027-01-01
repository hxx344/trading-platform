import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { hidden, mobile } from './fixture.mjs';
import { desk, cxTask, cxView, cxCompare, cxDefaultPair, layout } from './crossex-fixture.mjs';

const [binance, okx] = PAIR_PRESETS;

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
