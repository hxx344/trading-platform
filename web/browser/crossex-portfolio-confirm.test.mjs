import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { freeze, hidden, lateReply, mobile, nextRequest, viewport } from './fixture.mjs';
import { desk, cxTask, cxView, cxDefaultPair, cxRecord, layout } from './crossex-fixture.mjs';

const [binance] = PAIR_PRESETS;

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
