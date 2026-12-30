import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAIR_PRESETS, pairKey } from '../../src/crossex/pair.ts';
import { automationRules, prepareRebalanceConfig } from '../../src/crossex/service-rebalance.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxDefaultPair, cxDismiss, cxPick, cxView, layout, tradingSite } from './crossex-fixture.mjs';

async function desk(t, size) {
  const { site, service, changes, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'draft-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const writes = [];
  page.on('request', r => {
    if (r.url().includes('/write/crossex/')) writes.push(r.postDataJSON());
  });
  // 旧号已经由真实命令账受理。仅丢掉应答并暂时阻断回执读取。
  async function loseReceipt(operation, submit) {
    const status = '**/api/trade-requests/v1/status?*';
    await page.route(status, r => r.abort());
    await page.route('**/write/crossex/' + operation, async r => {
      assert.equal((await r.fetch()).status(), 200);
      await r.abort();
    }, { times: 1 });
    await submit();
    await page.getByText(/仍在核对原请求/).waitFor();
    await page.unroute(status);
    assert.equal(writes.length, 1);
    return page.getByText('已按原号 ' + writes[0].requestId + ' 核实受理，请查看当前业务状态。');
  }
  return { page, service, button, writes, loseReceipt, changes, orders };
}

test('CX-RECOVERED 调仓规则找回旧号保留新草稿，保存期间的后续编辑也不覆盖', { timeout: 30000 }, async t => {
  const { page, service, button, writes, loseReceipt, orders } = await desk(t, viewport);
  await cxView(page, '风险');
  await button('展开详情').click();
  const summary = page.locator('summary', { hasText: '调仓规则设置' });
  await summary.click();
  const drift = page.getByLabel('最小偏离 (%)');
  const save = button('保存规则');
  await drift.fill('4.25');
  const receipt = await loseReceipt('rebalance-config', () => save.click());
  await drift.fill('6.75');
  await save.click();
  await receipt.waitFor();
  await page.locator('.cx-rebalance button:not([disabled])', { hasText: '保存规则' }).waitFor({ state: 'attached' });
  assert.equal(writes.length, 1);
  assert.equal((await service.state('BINANCE')).rebalance.config.minDriftPct, 4.25);
  assert.match(await summary.innerText(), /有未保存修改/);
  await layout(page, '1280-rules-recovered');
  await button('收起详情').click();
  await button('展开详情').click();
  await drift.waitFor();
  assert.equal(await drift.inputValue(), '6.75');
  await page.setViewportSize(mobile);
  await layout(page, '390-rules-recovered');
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/write/crossex/rebalance-config', async route => {
    received.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await save.click();
  await received.promise;
  try { await drift.fill('8.25'); } finally { release.resolve(); }
  await page.locator('.cx-rebalance button:not([disabled])', { hasText: '保存规则' }).waitFor();
  assert.equal((await service.state('BINANCE')).rebalance.config.minDriftPct, 6.75);
  assert.equal(await drift.inputValue(), '8.25');
  assert.match(await summary.innerText(), /有未保存修改/);
  await save.click();
  await page.getByText(/有未保存修改/).waitFor({ state: 'hidden' });
  assert.equal((await service.state('BINANCE')).rebalance.config.minDriftPct, 8.25);
  assert.equal(writes.length, 3);
  assert.equal(new Set(writes.map(w => w.requestId)).size, 3);
  assert.deepEqual(orders, []);
});

test('CX-DRAFT-STALE 编辑期间另一端更新调仓规则，填回旧值仍保留草稿和更新提示', { timeout: 30000 }, async t => {
  const { page, service, button, writes, orders } = await desk(t, viewport);
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const updateElsewhere = async minDriftPct => {
    const s = await service.state('BINANCE');
    await service.command('rebalance-config', {
      confirm: true, requestId: 'external-' + s.revision, revision: s.revision, bindingVersion: s.bindingVersion,
      config: { ...s.rebalance.config, minDriftPct },
    }, 'other');
    await refresh();
  };
  await cxView(page, '风险');
  await button('展开详情').click();
  const summary = page.locator('summary', { hasText: '调仓规则设置' });
  const drift = page.getByLabel('最小偏离 (%)');
  const updated = page.getByText(/服务端调仓规则已更新/);
  await summary.click();
  assert.equal(await drift.inputValue(), '2');
  await drift.fill('3');
  await updateElsewhere(4.25);
  await updated.waitFor();
  assert.equal(await drift.inputValue(), '3');
  await drift.fill('2');
  const warning = await updated.isVisible(), dirty = /有未保存修改/.test(await summary.innerText());
  await summary.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await layout(page, '1280-rules-external');
  await button('收起详情').click();
  const cached = await page.getByText(/有未保存草稿/).isVisible();
  await button('展开详情').click();
  assert.deepEqual({ warning, dirty, cached, value: await drift.inputValue() },
    { warning: true, dirty: true, cached: true, value: '2' });
  await updated.waitFor();
  await page.getByLabel('收盘自动调仓').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/偏离 ≥ 4\.25%/).waitFor();
  await dialog.getByText(/未保存的规则草稿/).waitFor();
  await button('取消').click();
  await page.setViewportSize(mobile);
  const statePath = '**/api/crossex/state?*';
  await page.route(statePath, async route => {
    const s = await (await route.fetch()).json();
    s.account.at = s.now - 7000;
    await route.fulfill({ json: s });
  });
  await refresh();
  const stale = page.getByText(/账户现场已过期，请刷新/).first();
  await stale.waitFor();
  assert.ok(await button('保存规则').isDisabled());
  assert.equal(await drift.inputValue(), '2');
  assert.equal(await updated.count(), 1);
  await layout(page, '390-rules-external');
  await page.unroute(statePath);
  await refresh();
  await stale.waitFor({ state: 'hidden' });
  await button('载入最新').click();
  assert.equal(await drift.inputValue(), '4.25');
  assert.doesNotMatch(await summary.innerText(), /有未保存修改/);
  assert.equal(await updated.count(), 0);
  // 未发生并发更新，手动撤回普通编辑后应继续跟随服务端。
  await summary.click();
  await drift.fill('5');
  await drift.fill('4.25');
  assert.doesNotMatch(await summary.innerText(), /有未保存修改/);
  await updateElsewhere(6);
  await drift.and(page.locator('[value="6"]')).waitFor({ state: 'attached' });
  assert.equal(await updated.count(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CX-DRAFT-RETURN 调仓规则丢回执后填回原值，刷新和旧号恢复保留草稿直到本次保存', { timeout: 30000 }, async t => {
  const { page, service, button, writes, loseReceipt, orders } = await desk(t, viewport);
  await cxView(page, '风险');
  await button('展开详情').click();
  const summary = page.locator('summary', { hasText: '调仓规则设置' });
  await summary.click();
  const drift = page.getByLabel('最小偏离 (%)');
  const save = button('保存规则');
  assert.equal(await drift.inputValue(), '2');
  await drift.fill('4.25');
  const receipt = await loseReceipt('rebalance-config', () => save.click());
  await page.getByText(/服务端调仓规则已更新/).waitFor();
  await drift.fill('2');
  const read = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  assert.equal((await (await read).json()).rebalance.config.minDriftPct, 4.25);
  await button('收起详情').click();
  await button('展开详情').click();
  assert.equal(await drift.inputValue(), '2');
  assert.match(await summary.innerText(), /有未保存修改/);
  await page.getByLabel('收盘自动调仓').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/偏离 ≥ 4\.25%/).waitFor();
  await dialog.getByText(/未保存的规则草稿/).waitFor();
  await button('取消').click();
  assert.equal(writes.length, 1);
  await drift.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await layout(page, '1280-rules-return');
  await page.setViewportSize(mobile);
  await save.click();
  await receipt.waitFor();
  await page.locator('.cx-rebalance button:not([disabled])', { hasText: '保存规则' }).waitFor();
  assert.equal(writes.length, 1);
  assert.equal((await service.state('BINANCE')).rebalance.config.minDriftPct, 4.25);
  assert.equal(await drift.inputValue(), '2');
  assert.match(await summary.innerText(), /有未保存修改/);
  await drift.scrollIntoViewIfNeeded();
  await layout(page, '390-rules-return');
  await save.click();
  await page.getByText(/有未保存修改/).waitFor({ state: 'hidden' });
  assert.equal((await service.state('BINANCE')).rebalance.config.minDriftPct, 2);
  assert.deepEqual(writes.map(w => w.config.minDriftPct), [4.25, 2]);
  assert.notEqual(writes[0].requestId, writes[1].requestId);
  assert.deepEqual(orders, []);
});

test('CX-DRAFT-RETURN 保存途中填回原值也保留，主动载入后继续跟随服务端', { timeout: 30000 }, async t => {
  const { page, service, button, writes, orders } = await desk(t, mobile);
  await cxView(page, '风险');
  await button('展开详情').click();
  const summary = page.locator('summary', { hasText: '调仓规则设置' });
  await summary.click();
  const drift = page.getByLabel('最小偏离 (%)');
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/write/crossex/rebalance-config', async route => {
    received.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await drift.fill('4.25');
  await button('保存规则').click();
  await received.promise;
  try { await drift.fill('2'); } finally { release.resolve(); }
  await page.locator('.cx-rebalance button:not([disabled])', { hasText: '保存规则' }).waitFor({ state: 'attached' });
  const s = await service.state('BINANCE');
  assert.equal(s.rebalance.config.minDriftPct, 4.25);
  assert.equal(await drift.inputValue(), '2');
  assert.match(await summary.innerText(), /有未保存修改/);
  await button('载入最新').click();
  assert.equal(await drift.inputValue(), '4.25');
  assert.doesNotMatch(await summary.innerText(), /有未保存修改/);
  await service.command('rebalance-config', {
    confirm: true, requestId: 'restore-original', revision: s.revision, bindingVersion: s.bindingVersion,
    config: { ...s.rebalance.config, minDriftPct: 2 },
  }, 'fixture');
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await drift.and(page.locator('[value="2"]')).waitFor({ state: 'attached' });
  assert.equal(await drift.inputValue(), '2');
  assert.doesNotMatch(await summary.innerText(), /有未保存修改/);
  assert.equal(writes.length, 1);
  assert.deepEqual(orders, []);
});

test('CX-DRAFT-RETURN 原值草稿只在同一组合恢复，切换绑定或登录会话均清除', { timeout: 30000 }, async t => {
  const { page, button, writes, loseReceipt, orders } = await desk(t, viewport);
  const drift = page.getByLabel('最小偏离 (%)');
  const summary = page.locator('summary', { hasText: '调仓规则设置' });
  const open = async () => {
    await button('展开详情').click();
    await summary.click();
  };
  await cxView(page, '风险');
  await open();
  await drift.fill('4.25');
  await loseReceipt('rebalance-config', () => button('保存规则').click());
  await page.getByText(/服务端调仓规则已更新/).waitFor();
  await drift.fill('2');
  await cxPick(page);
  await page.getByRole('button', { name: /^Gate KORU 多 \+ OKX KORU 空/ }).click();
  await cxView(page, '风险');
  await open();
  assert.doesNotMatch(await summary.innerText(), /有未保存修改/);
  await cxDefaultPair(page);
  await cxView(page, '风险');
  await drift.waitFor();
  assert.equal(await drift.inputValue(), '2');
  assert.match(await summary.innerText(), /有未保存修改/);
  let sessionChanged = false;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.bindingVersion += '-replaced';
    if (sessionChanged) s.sessionScope = 'b'.repeat(64);
    await route.fulfill({ json: s });
  });
  for (const rotate of [false, true]) {
    sessionChanged = rotate;
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await drift.waitFor({ state: 'detached' });
    await cxView(page, '风险');
    await open();
    assert.equal(await drift.inputValue(), '4.25');
    assert.doesNotMatch(await summary.innerText(), /有未保存修改/);
    if (!rotate) await drift.fill('6');
  }
  assert.equal(writes.length, 1);
  assert.deepEqual(orders, []);
});

async function adlDesk(t) {
  const { page, button, writes, orders } = await desk(t, viewport);
  const pair = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  const symbols = [pair.legA.symbol, pair.legB.symbol];
  const book = { revision: 10 };
  const scope = {};
  const ledger = { activePair: pair, adl: { arm: { index: false } },
    owned: { GATE: '0', BINANCE: '-10', OKX: '0' }, ownedBySymbol: { [symbols[0]]: '-10', [symbols[1]]: '1.5' } };
  const hazard = '计价方式已变化，请重新开启 ADL 自动只减';
  const warning = page.locator('.callout.warning', { hasText: hazard });
  const choose = async () => {
    await cxPick(page);
    await button('BN KORU 空 + Gate EWY 多 (1:3)').click();
    await cxView(page, '风险');
  };
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    if (pairKey(s.activePair) === pairKey(pair)) {
      Object.assign(s, { revision: book.revision, ownedPair: pair, notice: null, owned: ledger.owned, ownedBySymbol: ledger.ownedBySymbol }, scope);
      Object.assign(s.account, { positionVersion: 'held', positions: ledger.owned, positionsBySymbol: ledger.ownedBySymbol });
      s.adl = { ...s.adl, symbols, checkedAt: s.now, enabled: !!ledger.adl.arm, canArm: !ledger.adl.arm };
      s.portfolio.pairs = [{ key: pairKey(pair), pair, revision: s.revision, saved: true, ownedA: '-10', ownedB: '1.5',
        pendingLeverage: false, reservedUsd: '0', exposureUsd: '0', pnlUsd: null, adl: s.adl.enabled, rebalance: false,
        pending: false, residual: false, spreadBps: null, at: null, notice: null, job: null }];
      if (ledger.rebalance) s.rebalance.config = ledger.rebalance.config;
    }
    await route.fulfill({ json: s });
  });
  await page.route('**/write/crossex/rebalance-config', async route => {
    const body = route.request().postDataJSON();
    assert.equal(body.portfolioKey, pairKey(pair));
    assert.equal(body.revision, book.revision);
    let receipt;
    if (body.config.adl) {
      ledger.adl.arm = { index: ledger.rebalance.config.indexTarget };
      receipt = { message: '已开启当前持仓的 ADL 自动只减' };
    } else {
      // 走生产规则写入逻辑，空闲保护解除时没有 incident 和 notice 可供页面兜底。
      const { nextConfig } = automationRules('rebalance-config', body, ledger, undefined, () => undefined);
      receipt = prepareRebalanceConfig({ book, hooks: { id: 'primary' }, currentActivePair: () => pair },
        ledger, body, nextConfig, false).apply((value, mutate) => { mutate(ledger); return value; });
    }
    book.revision++;
    await route.fulfill({ json: receipt });
  });
  const changeIndex = async () => {
    await button('停用 ADL 自动只减').waitFor();
    await page.locator('summary', { hasText: '调仓规则设置' }).click();
    await page.getByLabel('按指数价折算目标股数').click();
    await button('保存规则').click();
    await button('开启 ADL 自动只减').waitFor();
    assert.equal(ledger.adl.arm, undefined);
    assert.equal(ledger.adl.incident, undefined);
    assert.equal(await warning.count(), 1);
    assert.equal(await warning.getByRole('button').count(), 0);
  };
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await choose();
  await changeIndex();
  return { page, button, orders, writes, ledger, warning, scope, book, choose, changeIndex, refresh };
}

test('CX-ADL-NOTICE 计价变更的重新授权警示随原组合保留，重新开启保护后清除', { timeout: 30000 }, async t => {
  const { page, button, orders, writes, ledger, warning, choose, book, refresh, scope } = await adlDesk(t);
  await layout(page, '1280-adl-rearm');
  await page.locator('summary', { hasText: '调仓规则设置' }).click();
  await page.getByLabel('最小偏离 (%)').fill('3');
  await button('保存规则').click();
  await page.getByText(/有未保存修改/).waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('已关闭自动调仓', { exact: true }).count(), 0);
  assert.equal(await warning.count(), 1);
  // 缺失归属字段不能证明原仓已退出。
  scope.ownedPair = undefined;
  await refresh();
  await button('开启 ADL 自动只减').waitFor({ state: 'hidden' });
  assert.equal(await warning.count(), 1);
  delete scope.ownedPair;
  await cxDefaultPair(page);
  await warning.waitFor({ state: 'hidden' });
  await choose();
  await warning.waitFor();
  await page.setViewportSize(mobile);
  await layout(page, '390-adl-rearm');
  await button('开启 ADL 自动只减').click();
  await button('取消').click();
  assert.equal(await warning.count(), 1);
  await button('开启 ADL 自动只减').click();
  await button('确认开启实盘保护').click();
  await button('停用 ADL 自动只减').waitFor();
  await warning.waitFor({ state: 'hidden' });
  assert.equal(ledger.adl.arm.index, true);
  delete ledger.adl.arm;
  book.revision++;
  await refresh();
  await button('开启 ADL 自动只减').waitFor();
  assert.equal(await warning.count(), 0);
  assert.equal(writes.length, 3);
  assert.deepEqual(orders, []);
});

test('CX-ADL-NOTICE 更换账户绑定或登录会话均不沿用原组合的重新授权警示', { timeout: 30000 }, async t => {
  const { page, button, orders, writes, ledger, warning, scope, book, changeIndex, refresh } = await adlDesk(t);
  scope.bindingVersion = 'replacement';
  await refresh();
  await warning.waitFor({ state: 'hidden' });
  await cxView(page, '风险');
  await button('开启 ADL 自动只减').waitFor();
  ledger.adl.arm = { index: true };
  book.revision++;
  await refresh();
  await changeIndex();
  scope.sessionScope = 'c'.repeat(64);
  await refresh();
  await warning.waitFor({ state: 'hidden' });
  await cxView(page, '风险');
  await button('开启 ADL 自动只减').waitFor();
  assert.equal(writes.length, 2);
  assert.deepEqual(orders, []);
});

test('CX-RECOVERED 杠杆核实旧号后重开设置仍保留新合约与倍数，本次提交才清空', { timeout: 30000 }, async t => {
  const { page, button, writes, loseReceipt, changes, orders } = await desk(t, mobile);
  const settings = button('设置');
  const select = page.getByLabel('调整实盘杠杆');
  const target = page.getByLabel('目标倍数');
  async function submit() {
    await button('修改杠杆').click();
    await button('确认修改杠杆').click();
  }
  await settings.click();
  await target.fill('15');
  const receipt = await loseReceipt('leverage', submit);
  await settings.click();
  await select.selectOption('BINANCE');
  await target.fill('12');
  await submit();
  await receipt.waitFor();
  assert.equal(writes.length, 1);
  assert.deepEqual(changes, [['GATE', '15']]);
  await settings.click();
  assert.equal(await select.inputValue(), 'BINANCE');
  assert.equal(await target.inputValue(), '12');
  await target.scrollIntoViewIfNeeded();
  await layout(page, '390-leverage-recovered');
  await submit();
  await page.locator('.cxw-drawer').waitFor({ state: 'hidden' });
  await settings.click();
  await page.locator('.cx-setup').getByText(/Binance · 12×/).waitFor();
  assert.equal(await target.inputValue(), '');
  assert.equal(writes.length, 2);
  assert.notEqual(writes[0].requestId, writes[1].requestId);
  assert.deepEqual(changes, [['GATE', '15'], ['BINANCE', '12']]);
  assert.deepEqual(orders, []);
});

test('CX-LEV-UNIT 账户面板与未决确认按实际合约展示股票和 PEPE 数量，1280 / 390', { timeout: 25000 }, async t => {
  const { page, button, writes, changes } = await desk(t, viewport);
  const pepe = 'OKX_FUTURE_PEPE_USDT', lots = 'BINANCE_FUTURE_1000PEPE_USDT';
  let pending;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    state.account.positionsBySymbol = { [pepe]: '-12000', [lots]: '12' };
    state.account.leverageBySymbol = { [pepe]: '8', [lots]: '10' };
    state.account.positionVersion = 'pepe';
    state.pendingLeverage = pending;
    await route.fulfill({ json: state });
  });
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await refresh();
  await button('设置').click();
  const panel = page.locator('.cx-setup');
  await panel.getByText(/OKX PEPE · 8×/).waitFor();
  assert.match(await panel.innerText(), /OKX PEPE · 8× · 实仓 \/ 本模块（PEPE）/);
  assert.match(await panel.innerText(), /Binance 1000PEPE · 10× · 实仓 \/ 本模块（1000PEPE）/);
  assert.match(await panel.innerText(), /Gate · 25× · 实仓 \/ 本模块（股）/);
  await page.getByLabel('调整实盘杠杆').selectOption(pepe);
  await page.getByLabel('目标倍数').fill('12');
  await panel.getByText(/只调整所选合约.*PEPE/).waitFor();
  await layout(page, '1280-qty-units');
  await cxDismiss(page);
  pending = { symbol: pepe, venue: 'OKX', target: '12', requestedAt: Date.now() - 150000, requestId: 'pending-pepe' };
  await refresh();
  await page.setViewportSize(mobile);
  await button('核实未决杠杆').click();
  await page.getByRole('dialog').getByText(/实仓 -12000 PEPE，目标 12×/).waitFor();
  await layout(page, '390-qty-units');
  await button('取消').click();
  assert.deepEqual(writes, []);
  assert.deepEqual(changes, []);
});
