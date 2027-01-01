import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createHynixMarket } from '../../src/hynix/market.ts';
import { DEFAULT_BALANCE_SETTINGS } from '../../src/hynix/balance.ts';
import { hynixViews, openHynixBalance } from '../../src/service/oil.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../../src/simulation.ts';
import { createOilMarket } from '../../src/oil/market.ts';
import { oilViews } from '../../src/service/oil.ts';
import { bindAccounts, chaseIntent, previewAndConfirm } from '../../test/harness.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { freeze, hash, json, lateReply, launchBrowser, mobile, nextRequest, openPage, serve, viewport, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

async function desk(t, size) {
  let market, clock, exchange, views;
  const site = await serve(t, async h => {
    bindAccounts(h.ex);
    clock = h.clock;
    exchange = h.binance;
    exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
    exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
    market = createHynixMarket({ connectors: [exchange, h.bybit], accounts: SIM_BINDINGS, now: () => clock.now });
    await market.refreshQuotes();
    await market.refreshPositions();
    const balance = openHynixBalance(h.dir);
    t.after(() => balance.close());
    views = hynixViews({ hynix: market }, h.ex, balance);
    return { views: { hynix: views } };
  });
  const page = await openPage(t, browser, site, size);
  await freeze(page, new Date(clock.now).toISOString());
  await page.goto(site.origin + '/#/hynix');
  await page.locator('#hynixBalance').waitFor();
  return { page, views, market, exchange };
}

describe('hynix', { concurrency: 2 }, () => {
test('#57 阈值保存作废早发的状态读取，保留继续输入的草稿；保存失败和卸载', async t => {
  const { page, views } = await desk(t, mobile);
  const read = '**/api/hynix/state', write = '**/api/hynix/balance/settings';
  const input = page.locator('#hynixRebalancePercent'), save = page.locator('#hynixBalanceSave');
  await page.locator('#hynixBalanceSettings summary').click();
  await input.fill('3');
  const old = views.state();
  const oldRead = await nextRequest(page, read);
  await page.getByRole('button', { name: '刷新执行状态' }).click();
  const stale = await oldRead.taken;
  const held = await nextRequest(page, write);
  await save.click();
  const request = await held.taken;
  assert.equal(request.request().postDataJSON().rebalancePercent, '3');
  assert.equal(await save.isDisabled(), true);
  assert.ok(await input.isEditable(), '保存期间可继续填写下一份草稿');
  await input.fill('4');
  const saved = views.saveBalanceSettings(request.request().postDataJSON());
  await json(request, saved);
  await visibleText(page.locator('#hynixBalanceSettings summary'), /调平线 3%/);
  await lateReply(stale, old);
  assert.equal(await input.inputValue(), '4');
  await visibleText(page.locator('#hynixBalanceSettings'), /有未保存的修改/);

  await page.route(write, route => json(route, { message: '替身设置存储不可用' }, 503), { times: 1 });
  await save.click();
  await visibleText(page.locator('#hynixBalanceSettingsMsg'), /替身设置存储不可用/);
  assert.equal(await input.inputValue(), '4');
  await page.route(write, route => json(route, {}), { times: 1 });
  await save.click();
  await visibleText(page.locator('#hynixBalanceSettingsMsg'), /保存结果未确认/);
  assert.equal(await input.inputValue(), '4');
  await visibleText(page.locator('#hynixBalanceSettings summary'), /调平线 3%/);

  // No further edits: the confirmed response wins over a delayed pre-save read.
  const before = await nextRequest(page, read);
  await page.getByRole('button', { name: '刷新执行状态' }).click();
  const late = await before.taken;
  await save.click();
  await visibleText(page.locator('#hynixBalanceSettings summary'), /调平线 4%/);
  await lateReply(late, old);
  assert.equal(await input.inputValue(), '4');

  await input.fill('3.5');
  const leaving = await nextRequest(page, write);
  await save.click();
  const pending = await leaving.taken;
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  await hash(page, '/hynix');
  await page.locator('#hynixBalance').waitFor();
  let reads = 0;
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/hynix/state') reads++; });
  const finished = page.waitForEvent('requestfinished', req => req === pending.request());
  await json(pending, saved);
  await finished;
  await page.clock.runFor(100);
  assert.equal(reads, 0, '旧面板不会刷新重新挂载的页面');
});

test('#57 已发布的失衡告警开关、阈值草稿和调平预览互相独立', {
  skip: Object.hasOwn(DEFAULT_BALANCE_SETTINGS, 'alertEnabled') ? false : '此版本早于 v0.195.0 的告警开关',
}, async t => {
  const { page, views } = await desk(t);
  const writes = [], path = '**/api/hynix/balance/settings';
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/api/hynix/balance/settings')) writes.push(req.postDataJSON()); });
  const toggle = page.locator('#hynixBalanceAlertToggle'), form = page.locator('#hynixBalanceSettings');
  await form.locator('summary').click();
  const input = page.locator('#hynixRebalancePercent');
  await input.fill('3');
  const held = await nextRequest(page, path);
  await page.locator('#hynixBalanceSave').click();
  const threshold = await held.taken;
  await input.fill('4');
  await page.locator('[data-hynix-rebalance="binance:reduce"]').click();
  const preview = page.locator('#hynixRebalanceConfirm');
  await preview.waitFor();
  await toggle.click();
  await page.getByRole('dialog', { name: '关闭两腿失衡告警' }).getByRole('button', { name: '关闭告警' }).click();
  await visibleText(toggle, /开启失衡告警/);
  assert.equal(await input.inputValue(), '4');
  assert.ok(await preview.isVisible());
  await json(threshold, views.saveBalanceSettings(threshold.request().postDataJSON()));
  await visibleText(form.locator('summary'), /调平线 3%/);
  assert.equal(views.state().balance.settings.alertEnabled, false);
  assert.equal(await input.inputValue(), '4');
  await visibleText(page.locator('#hynixBalanceSettingsMsg'), /当前修改尚未保存/);
  await visibleText(toggle, /开启失衡告警/);
  assert.ok(await preview.isVisible());
  await toggle.click();
  await visibleText(toggle, /关闭失衡告警/);
  assert.equal(await input.inputValue(), '4');
  assert.ok(await preview.isVisible());
  assert.deepEqual(writes, [{ rebalancePercent: '3', hardPercent: '5', minGapUsdt: '50' }, { alertEnabled: false }, { alertEnabled: true }]);
});

test('#57 调平预览与持仓变化、二次确认、重复点击及离页交错', async t => {
  const { page, market, exchange } = await desk(t);
  const action = page.locator('[data-hynix-rebalance="binance:reduce"]');
  const confirm = page.locator('#hynixRebalanceConfirm');
  const submitPath = tradeRequestWritePath('/api/confirm');
  const sent = [];
  await page.route('**' + submitPath, route => { sent.push(route.request().postDataJSON()); return json(route, { accepted: true, job: { id: 'fixture-job-1', status: 'accepted' } }); });
  const setPosition = async qty => {
    exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', qty);
    await market.refreshPositions();
    await page.getByRole('button', { name: '刷新执行状态' }).click();
    await visibleText(page.locator('[data-hynix-balance="binance"]'), new RegExp('ADR ' + qty));
  };
  const late = await nextRequest(page, '**/api/preview');
  await action.click();
  const request = await late.taken;
  const old = await request.fetch();
  assert.equal(old.status(), 200);
  await setPosition('11');
  await request.fulfill({ response: old });
  await visibleText(page.locator('#hynixBalanceMsg'), /重新预览/);
  assert.equal(await confirm.count(), 0);

  await action.click();
  await confirm.click();
  const dialog = page.getByRole('dialog', { name: '确认名义平衡下单' });
  await dialog.waitFor();
  // The ordinary status poll runs even while the native modal is open.
  exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '12');
  await market.refreshPositions();
  await page.clock.fastForward(5_000);
  await visibleText(page.locator('[data-hynix-balance="binance"]'), /ADR 12/);
  await dialog.getByRole('button', { name: '确定发送' }).click();
  assert.deepEqual(sent, []);
  await action.click();
  await confirm.click();
  await dialog.getByRole('button', { name: '确定发送' }).dblclick();
  await visibleText(page.locator('#hynixBalanceMsg'), /已受理/);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].requestId);

  await action.click();
  await confirm.click();
  await hash(page, '/settings');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(sent.length, 1);
});

test('#57 迟到的阈值保存回执只确认阈值，开关显示较新的结果', async t => {
  const { page, views } = await desk(t);
  const toggle = page.locator('#hynixBalanceAlertToggle'), form = page.locator('#hynixBalanceSettings');
  await toggle.click();
  await page.getByRole('dialog', { name: '关闭两腿失衡告警' }).getByRole('button', { name: '关闭告警' }).click();
  await visibleText(toggle, /开启失衡告警/);
  await form.locator('summary').click();
  await page.locator('#hynixRebalancePercent').fill('3');
  const held = await nextRequest(page, '**/api/hynix/balance/settings');
  await page.locator('#hynixBalanceSave').click();
  const pending = await held.taken;
  const previouslySaved = views.saveBalanceSettings(pending.request().postDataJSON());
  assert.equal(previouslySaved.alertEnabled, false);
  await toggle.click();
  await visibleText(toggle, /关闭失衡告警/);
  await json(pending, previouslySaved);
  await visibleText(page.locator('#hynixBalanceSettingsMsg'), /^阈值已保存，页面状态按新阈值判断$/);
  await visibleText(form.locator('summary'), /失衡告警已开启.*调平线 3%/);
});

test('#57 原编号待核对时，替换确认中的新预览仍随持仓变化失效', async t => {
  const { page, exchange, market } = await desk(t, mobile);
  const key = 'trading-platform:trade-requests:v1';
  const original = { slot: 'hynix-balance-confirm', domain: 'execution', operation: 'confirm', label: '海力士名义平衡确认',
    target: 'earlier-preview', requestId: 'exec-v1-12345678-1234-4234-8234-123456789012' };
  await page.evaluate(({ key, original }) => sessionStorage.setItem(key, JSON.stringify([original])), { key, original });
  const sent = [];
  await page.route('**' + tradeRequestWritePath('/api/confirm'), route => {
    sent.push(route.request().postDataJSON());
    return json(route, { accepted: true, job: { id: 'fixture-job-2', status: 'accepted' } });
  });
  const preview = page.locator('[data-hynix-rebalance="binance:reduce"]');
  const confirm = page.locator('#hynixRebalanceConfirm');
  await preview.click();
  await confirm.click();
  const replace = page.getByRole('button', { name: '已核对，发送新预览' });
  await replace.waitFor();
  exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '12');
  await market.refreshPositions();
  await page.clock.fastForward(5_000);
  await visibleText(page.locator('[data-hynix-balance="binance"]'), /ADR 12/);
  await replace.click();
  await confirm.waitFor({ state: 'detached' });
  assert.deepEqual(sent, []);
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), key), [original]);
  await preview.click();
  await confirm.click();
  await replace.click();
  await visibleText(page.locator('#hynixBalanceMsg'), /已受理/);
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0].requestId, original.requestId);
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), key), [{ ...original, retained: true }]);
});

test('跨所同合约抵扣：纯跨所显示正常无单所敞口、混合持仓展示剔除明细并禁用调平、对家不可用标不可用（桌面与手机宽无横向溢出）', async t => {
  for (const size of [undefined, mobile]) {
    let market, clock, exchange, peers = [];
    const site = await serve(t, async h => {
      bindAccounts(h.ex);
      clock = h.clock;
      exchange = h.binance;
      exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
      peers = [{ venue: 'variational', ok: true, neverRead: false, reason: null, holdings: { SKHYUSDT: { long: '0', short: '150' }, SKHYNIXUSDT: { long: '0', short: '0' } } }];
      market = createHynixMarket({ connectors: [exchange, h.bybit], accounts: SIM_BINDINGS, now: () => clock.now });
      await market.refreshQuotes();
      await market.refreshPositions();
      const balance = openHynixBalance(h.dir);
      t.after(() => balance.close());
      return { views: { hynix: hynixViews({ hynix: market }, h.ex, balance, { readPeers: () => peers }) } };
    });
    const page = await openPage(t, browser, site, size);
    await freeze(page, new Date(clock.now).toISOString());
    await page.goto(site.origin + '/#/hynix');
    await page.locator('#hynixBalance').waitFor();

    // 1) Pure cross-venue hedge (screenshot scenario): normal status, no false alarm, shows counterparty offset.
    const bnRow = page.locator('[data-hynix-balance="binance"]');
    await visibleText(bnRow, /正常/);
    await visibleText(bnRow, /已跨所对冲，无单所敞口/);
    await visibleText(bnRow, /已剔除跨所对冲：多 150 份 ADR（对 Variational）/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, '无横向溢出');

    // 2) Mixed holdings: shows residual + offset note, both rebalance buttons disabled.
    exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '0');
    exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '160');
    exchange.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
    peers = [{ venue: 'variational', ok: true, neverRead: false, reason: null, holdings: { SKHYUSDT: { long: '150', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } }];
    await market.refreshPositions();
    await page.getByRole('button', { name: '刷新执行状态' }).click();
    await visibleText(bnRow, /ADR 10/);
    await visibleText(bnRow, /已剔除跨所对冲：空 150 份 ADR（对 Variational）/);
    assert.equal(await page.locator('[data-hynix-rebalance="binance:reduce"]').isDisabled(), true);
    assert.equal(await page.locator('[data-hynix-rebalance="binance:add"]').isDisabled(), true);

    // 3) Unreadable counterparty with prior opposing position -> unavailable.
    peers = [{ venue: 'variational', ok: false, neverRead: false, reason: '会话失效', holdings: { SKHYUSDT: { long: '150', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } }];
    await page.getByRole('button', { name: '刷新执行状态' }).click();
    await visibleText(bnRow, /不可用/);
    await visibleText(bnRow, /Variational（会话失效）/);
  }
});

test('P1-3 / P2-4：顶部账户摘要条、按数量平仓与本地追价动态 .per-leg、调平及下单预览 1s 倒计时与过期禁用（未决重核豁免）', async t => {
  const { page } = await desk(t);
  const strip = page.locator('#hynixAccountStrip');
  await strip.waitFor();
  await visibleText(strip, /执行账户[\s\S]*可用保证金 \/ 权益[\s\S]*—[\s\S]*持仓浮盈亏[\s\S]*—[\s\S]*资金费[\s\S]*—/);
  assert.equal(await page.locator('.hynix-page [style]').count(), 0, '零内联 style');

  // 默认等金额开仓+市价：无 .per-leg；切本地追价或按数量平仓：挂载 .per-leg
  const legInputs = page.locator('.execution-leg-inputs');
  assert.equal(await legInputs.evaluate(el => el.classList.contains('per-leg')), false);
  await page.locator('#hynixLeadType button[data-value="local-chase"]').click();
  assert.equal(await legInputs.evaluate(el => el.classList.contains('per-leg')), true, '本地追价挂载 .per-leg');
  await page.locator('#hynixLeadType button[data-value="market"]').click();
  assert.equal(await legInputs.evaluate(el => el.classList.contains('per-leg')), false);
  await page.locator('#hynixAction button[data-value="close"]').click();
  assert.equal(await legInputs.evaluate(el => el.classList.contains('per-leg')), true, '按数量平仓挂载 .per-leg');

  // 1) 调平预览 1s 倒计时、<=5s 琥珀色与过期禁用 #hynixRebalanceConfirm
  await page.route('**/api/preview', async route => {
    const resp = await route.fetch();
    const body = await resp.json();
    body.expiresAt = (await page.evaluate(() => Date.now())) + 8_000;
    return json(route, body);
  });
  await page.locator('[data-hynix-rebalance="binance:reduce"]').click();
  const rebConfirm = page.locator('#hynixRebalanceConfirm');
  await rebConfirm.waitFor();
  const rebTimer = page.locator('#hynixRebalancePreview [role="timer"]');
  await visibleText(rebTimer, /剩余 [678]s/);
  assert.equal(await rebTimer.evaluate(el => el.classList.contains('warning')), false);
  assert.equal(await rebConfirm.isDisabled(), false);
  await page.clock.fastForward(4_000);
  await visibleText(rebTimer, /剩余 [1-5]s/);
  assert.equal(await rebTimer.evaluate(el => el.classList.contains('warning')), true, '<=5s 琥珀色告警类');
  await page.clock.fastForward(5_000);
  await visibleText(rebTimer, /已过期/);
  assert.equal(await rebConfirm.isDisabled(), true, '过期后禁用调平确认钮');
  assert.equal(await rebConfirm.getAttribute('title'), '预览已过期，请返回重新生成预览');
  await page.locator('#hynixRebalancePreview').getByRole('button', { name: '取消' }).click();
  await rebConfirm.waitFor({ state: 'detached' });

  // 2) 双腿下单预览过期禁用 #hynixConfirmBtn，但原号未决重核态（unknown）过期仍保持可点
  await page.locator('#hynixAction button[data-value="open"]').click();
  await page.locator('#hynixNotional').fill('1000');
  await page.locator('#hynixPreviewBtn').click();
  const orderConfirm = page.locator('#hynixConfirmBtn');
  await orderConfirm.waitFor();
  await visibleText(page.locator('#hynixPreview [role="timer"]'), /剩余 [678]s/);
  await page.clock.fastForward(9_000);
  assert.equal(await orderConfirm.isDisabled(), true, '双腿预览过期后禁用 #hynixConfirmBtn');
  assert.equal(await orderConfirm.getAttribute('title'), '预览已过期，请返回重新生成预览');
  await page.locator('#hynixPreview').getByRole('button', { name: '返回修改参数' }).click();

  // 模拟确认请求网络中断进入 unknown 原号重核态，随后时间推进至过期，按钮仍不禁用
  await page.route('**' + tradeRequestWritePath('/api/confirm'), route => route.abort('connectionreset'), { times: 1 });
  await page.locator('#hynixPreviewBtn').click();
  await orderConfirm.waitFor();
  await orderConfirm.click();
  await page.getByRole('dialog', { name: '确认实盘执行' }).getByRole('button', { name: '确定发送' }).click();
  await visibleText(page.locator('#hynixPreview'), /上次确认没有收到应答/);
  await page.clock.fastForward(10_000);
  assert.equal(await orderConfirm.isDisabled(), false, '原号未决重核态即使过期也不禁用确认钮');
  assert.equal(await orderConfirm.getAttribute('title'), null);
});
});

for (const size of [viewport, mobile]) test(`双腿追价观察窗拒绝时断连，查到拒绝后才能再确认 · ${size.width}`, async t => {
  let rig, id;
  const site = await serve(t, async h => {
    rig = h;
    bindAccounts(h.ex);
    h.bybit.inject({ operation: 'strategy-place', mode: 'lost-request' });
    id = (await previewAndConfirm(h, chaseIntent())).jobId;
    await h.ex.tick();
    const market = createOilMarket({ connectors: [h.binance, h.bybit], accounts: SIM_BINDINGS, now: () => h.clock.now });
    await market.refreshQuotes();
    await market.refreshPositions();
    return { views: { oil: oilViews({ market }, h.ex) } };
  });
  const page = await openPage(t, browser, site, size);
  const sent = [], reads = [];
  await page.route('**' + tradeRequestWritePath('/api/jobs/' + id + '/confirm-not-created'), async route => {
    sent.push(route.request().postDataJSON().requestId);
    if (sent.length > 1) return route.continue();
    const res = await route.fetch();
    assert.equal((await res.json()).code, 'create_window');
    await route.abort('failed');
  });
  page.on('request', req => {
    if (req.url().includes('/api/trade-requests/v1/status?')) reads.push(new URL(req.url()).searchParams.get('requestId'));
  });
  await page.goto(site.origin + '/#/oil');
  const verify = async () => {
    await page.locator('[data-oil-notcreated]').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click();
  };
  await verify();
  await page.getByText(/原请求被拒绝/).first().waitFor();
  assert.deepEqual(reads, sent);
  assert.equal(sent.length, 1);
  rig.advance(121_000);
  await verify();
  await page.getByText(/已确认未创建/).first().waitFor();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0], sent[1]);
  assert.equal(rig.ex.jobView(id).strategyPending, false);
  assert.equal(rig.bybit.strategies.size, 0);
});
