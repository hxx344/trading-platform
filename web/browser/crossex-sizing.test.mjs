import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxDepth, cxPick, cxView, quote, layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 按金额分批折算、总量/单批提示分离、预览锁定与金额股数切换，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, books, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'amount-slice-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await cxView(page, '委托');

  const ticket = page.locator('.cx-ticket');
  const sliceLabel = ticket.locator('label', { hasText: '每批上限' });
  const sliceInput = ticket.getByLabel('每批上限');
  // 1. 传统 KORU 金额分时模式：单位为 USDT、默认 5000，拆分总量与每批提示，过小金额拦截
  assert.equal(await sliceInput.inputValue(), '5000');
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USDT');
  await ticket.getByText(/当前总计每腿 50000 股 KORU。实际金额随成交价变化。/).waitFor();
  await ticket.getByText(/当前每批上限折算每腿 500 股 KORU。/).waitFor();
  const risk = page.locator('.cx-risk');
  await cxView(page, '风险');
  await risk.getByText('草稿总量 · 两腿相加 · USDT', { exact: true }).waitFor();
  assert.match(await risk.locator('.cx-line b').innerText(), / USDT$/);
  await cxView(page, '委托');
  await sliceInput.fill('0.5');
  await ticket.getByText(/每批上限金额过小/).waitFor();
  assert.equal(await ticket.getByRole('button', { name: '预览实盘开仓' }).isDisabled(), true);

  // 传统 KORU 切 BN Maker（!isLegacyExecution）：金额口径切换为主腿 USD 并展示挂单腿股数
  await sliceInput.fill('5000');
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ 市价 对冲/ }).click();
  await ticket.getByRole('group', { name: '挂单腿' }).getByRole('button', { name: 'BN KORU 空' }).click();
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USD');
  await ticket.getByText(/当前总计主腿 50000 股 KORU（挂单腿总计 50000 股 KORU，按 1:1 等股）。实际金额随成交价变化。/).waitFor();
  await ticket.getByRole('group', { name: '预计占用保证金' }).getByText('45,750 USD').waitFor();
  await cxView(page, '风险');
  await risk.getByText('草稿总量 · 两腿相加 · USD', { exact: true }).waitFor();
  assert.match(await risk.locator('.cx-line b').innerText(), / USD$/);
  await cxView(page, '委托');
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  const previewMargin = ticket.locator('.cx-preview-margin');
  await previewMargin.waitFor();
  assert.deepEqual(await previewMargin.locator('dt').allTextContents(), ['可用保证金', '挂单初始保证金', '所需保证金（含缓冲）']);
  for (const amount of await previewMargin.locator('dd').allTextContents()) assert.match(amount, /^[0-9,.]+ USD$/);
  await ticket.getByRole('button', { name: '返回修改' }).click();
  await ticket.getByText(/当前每批上限折算主腿 500 股 KORU，单批挂单腿 500 股 KORU。/).waitFor();

  // 2. 切到 BN KORU 空 + Gate EWY 多 (1:3) + Maker + IOC（挂单腿 Gate EWY 多）
  const ewyBooksSub = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await cxPick(page);
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await ewyBooksSub;
  const now = Date.now();
  books.push('BINANCE', {
    gate: { at: now, bids: [['6.5', '1000']], asks: [['6.51', '1000']] },
    hedge: { at: now, bids: [['129.9', '200']], asks: [['130', '200']] },
    rpi: { at: now, bids: [['129.95', '200']], asks: [['129.98', '200']] },
    withdrawn: { gate: 0, rpi: 0, hedge: 0 },
  }, { legASymbol: 'BINANCE_FUTURE_KORU_USDT', legBSymbol: 'GATE_FUTURE_EWY_USDT' });
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ IOC 对冲/ }).click();
  await ticket.getByRole('group', { name: '挂单腿' }).getByRole('button', { name: 'Gate EWY 多' }).click();

  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USD');
  await ticket.getByLabel('主腿参考金额').fill('2000');
  await sliceInput.fill('100');
  await ticket.getByText(/当前总计主腿 307\.6 股 KORU（挂单腿总计约 46\.1 股 EWY，按 1:3 名义）。实际金额随成交价变化。/).waitFor();
  const margin = ticket.getByRole('group', { name: '预计占用保证金' });
  assert.deepEqual(await margin.locator('b').allTextContents(), ['345.68 USD', '101.47', '244.21']);
  await ticket.getByText(/当前每批上限折算主腿 15\.3 股 KORU，单批挂单腿 2\.2 股 EWY。/).waitFor();

  // 15.3 × 6.5 × 3 对应 298.35 USD，2.2 × 130 仅 286 USD，偏离超过 2%。
  await ticket.getByText(/本批后名义偏离超过 2%/).waitFor();
  const costs = ticket.getByRole('region', { name: '首批成本比较' });
  assert.equal(await costs.count(), 0);
  const previewAction = ticket.getByRole('button', { name: '预览实盘开仓' });
  assert.equal(await previewAction.isDisabled(), true);
  // 上限改为 104 USD 后 16 股与 2.4 股恰好对齐，继续核对请求与预览锁定。
  await sliceInput.fill('104');
  await costs.waitFor();
  await ticket.getByText(/当前每批上限折算主腿 16 股 KORU，单批挂单腿 2\.4 股 EWY。/).waitFor();
  const previewReqPromise = page.waitForRequest(r => r.url().includes('/api/crossex/preview') && r.method() === 'POST');
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  const previewReq = await previewReqPromise;
  const previewBody = JSON.parse(previewReq.postData() ?? '{}');
  assert.equal(previewBody.plan?.qty, '307.6');
  assert.equal(previewBody.plan?.slice, '16');
  assert.equal(previewBody.plan?.makerLeg, 'B');
  await ticket.getByText(/预览锁定总计主腿 307\.6 股 KORU（挂单腿按 1:3 名义逐批配算）。实际金额随成交价变化。/).waitFor();
  await ticket.getByText(/预览锁定每批上限主腿 16 股 KORU，首批挂单腿 2\.4 股 EWY。/).waitFor();

  const reverse = ticket.locator('.cx-preview');
  assert.match(await reverse.innerText(), /主腿每批最多 16 股 KORU，间隔/);
  assert.match(await reverse.innerText(), /首批 Gate EWY 多 2\.4 股（普通 Maker 挂单价/);
  assert.match(await reverse.innerText(), /按主腿计，单批最多 16 股 KORU 未对冲/);

  // 预览打开期间后台标记价剧烈变动（2 秒例行轮询带回新标记价），页面锁定总量/单批提示保持不变（零漂移）
  flags.readPair = async pair => {
    const at = Date.now();
    const mk = (leg, px) => ({
      ...quote(leg.venue, at),
      symbol: leg.symbol,
      bid: px, ask: px, mark: px,
      bids: [[px, '100000']], asks: [[px, '100000']],
      rule: {
        min: '0.1', step: '0.1', minNotional: '5', tick: '0.01', maxLimit: '100000', maxMarket: '40000',
        defaultLeverage: '5', supportRpi: leg.venue === 'GATE', supportCross: true,
        tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: leg.venue === 'GATE' ? '25' : '20' }],
      },
    });
    return {
      gate: mk(pair.legA, '25'),
      short: mk(pair.legB, '60'),
    };
  };
  const mutatedStateResp = await page.waitForResponse(async r => {
    if (!r.url().includes('/api/crossex/state?') || !r.ok()) return false;
    const body = await r.json().catch(() => null);
    return body?.market?.gate?.mark === '25' && body?.market?.short?.mark === '60';
  });
  assert.ok(mutatedStateResp.ok());
  await cxDepth(page);
  await page.locator('.cx-quotes').getByText('25').first().waitFor();
  // 锁定 307.6 股，以新标记价估计整笔持仓保证金，不按原金额重新折股。
  await margin.getByText('1,330.37 USD').waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 1);
  await ticket.getByText(/预览锁定总计主腿 307\.6 股 KORU（挂单腿按 1:3 名义逐批配算）。实际金额随成交价变化。/).waitFor();
  await ticket.getByText(/预览锁定每批上限主腿 16 股 KORU，首批挂单腿 2\.4 股 EWY。/).waitFor();
  flags.readPair = undefined;
  await page.waitForResponse(async r => {
    if (!r.url().includes('/api/crossex/state?') || !r.ok()) return false;
    const body = await r.json().catch(() => null);
    return body?.market?.gate?.mark === '6.5' && body?.market?.short?.mark === '130';
  });
  await layout(page, '1280-amount-slice-preview');

  // 3. 返回修改并验证金额 ↔ 股数切换同步（含超总量封顶不截断每批上限）
  await ticket.getByRole('button', { name: '返回修改' }).click();
  assert.equal(await sliceInput.inputValue(), '104');
  await sliceInput.fill('100');
  await ticket.getByRole('button', { name: '按股数' }).click();
  assert.equal(await ticket.getByLabel('主腿总股数').inputValue(), '307.6');
  assert.equal(await sliceInput.inputValue(), '15.3');
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), '股');
  await ticket.getByRole('button', { name: '按金额折算' }).click();
  assert.equal(await ticket.getByLabel('主腿参考金额').inputValue(), '2000');
  assert.equal(await sliceInput.inputValue(), '100');
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USD');
  await ticket.getByLabel('主腿参考金额').fill('100');
  await sliceInput.fill('5000');
  await ticket.getByText(/已按总量封顶，等效单次/).waitFor();
  await ticket.getByRole('button', { name: '按股数' }).click();
  assert.equal(await ticket.getByLabel('主腿总股数').inputValue(), '15.3');
  assert.equal(await sliceInput.inputValue(), '769.2');
  await ticket.getByRole('button', { name: '按金额折算' }).click();

  // 4. 持仓面板「填入平仓计划」同步金额模式折算的每批上限，不被小额开仓封顶污染
  const legacySub = page.waitForResponse(r => r.url().includes('/api/crossex/books?short=BINANCE') && !r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await cxPick(page);
  await page.getByRole('button', { name: 'Gate KORU 多 + BN KORU 空 (1:1)' }).click();
  await legacySub;
  await ticket.getByRole('button', { name: '双 FOK' }).click();
  await ticket.getByLabel('每腿参考金额').fill('100');
  await sliceInput.fill('500');
  await ticket.getByText(/当前每批上限折算每腿 10 股 KORU（已按总量封顶，等效单次）。/).waitFor();
  let otherTerminal = false;
  const stateGlob = '**/api/crossex/state?*';
  await page.route(stateGlob, async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    json.job = null;
    if (otherTerminal) json.revision++;
    json.owned = { GATE: '200', BINANCE: '-200', OKX: '0' };
    json.ownedPair = json.activePair;
    json.account.positions = json.owned;
    json.account.positionsBySymbol = json.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '200', BINANCE_FUTURE_KORU_USDT: '-200' };
    json.portfolio.pairs = [{ key: pairKey(json.activePair), pair: json.activePair, revision: json.revision, saved: false,
      ownedA: '200', ownedB: '-200', residual: false, pending: false, job: null, adl: false, rebalance: false,
      reservedUsd: '0', exposureUsd: null, pnlUsd: null, spreadBps: null, at: null, notice: null }];
    await route.fulfill({ response: resp, json });
  });
  try {
    const posStateResp = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await posStateResp;
    await cxView(page, '风险');
    const fillCloseBtn = page.locator('.cx-positions-panel').getByRole('button', { name: '填入平仓计划' });
    await fillCloseBtn.waitFor();
    await fillCloseBtn.click();
    assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '200');
    assert.equal(await sliceInput.inputValue(), '50');
    assert.equal(await sliceLabel.locator('.cx-control span').innerText(), '股');
    const quick = ticket.getByRole('group', { name: '平仓比例' });
    const writes = [];
    page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/crossex/')) writes.push(r.url()); });
    for (const [pct, qty] of [[25, '50'], [50, '100'], [100, '200'], [25, '50']]) {
      await quick.getByRole('button', { name: pct + '%', exact: true }).click();
      assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), qty);
      assert.equal(await sliceInput.inputValue(), '50');
    }
    await ticket.getByRole('button', { name: /全部可平 200 股/ }).click();
    assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '200');
    await layout(page, '1280-close-percent');
    await page.setViewportSize(mobile);
    await quick.getByRole('button', { name: '50%', exact: true }).click();
    assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '100');
    assert.deepEqual(writes, []);
    await layout(page, '390-close-percent');
    otherTerminal = true;
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await page.getByText(/请重新选择平仓比例或手填数量/).first().waitFor();
    assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '');
    assert.deepEqual(writes, []);
  } finally {
    await page.unroute(stateGlob);
  }

  await page.setViewportSize(mobile);
  await layout(page, '390-amount-slice');
});

test('#85 P2-5：CrossEx 空仓收起/展开持仓详情保留未保存调仓草稿并在摘要条提示', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true,
    requestId: 'rebalance-draft-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');

  await cxView(page, '风险');
  const compactPanel = page.locator('[data-positions-compact="true"]');
  await compactPanel.waitFor();
  await compactPanel.getByRole('button', { name: '展开详情' }).click();

  const fullPanel = page.locator('[data-positions-compact="false"]');
  await fullPanel.waitFor();
  await fullPanel.locator('summary', { hasText: '调仓规则设置' }).click();
  const driftInput = fullPanel.getByLabel('最小偏离 (%)');
  await driftInput.fill('4.25');
  await fullPanel.getByText('有未保存修改').waitFor();

  await fullPanel.getByRole('button', { name: '收起详情' }).click();
  await compactPanel.waitFor();
  await compactPanel.getByText('有未保存草稿').waitFor();

  await compactPanel.getByRole('button', { name: '展开详情' }).click();
  await fullPanel.waitFor();
  assert.equal(await fullPanel.getByLabel('最小偏离 (%)').inputValue(), '4.25', '空仓收起后再展开必须保留未保存调仓草稿');
  await layout(page, '1280-rebalance-draft-preserve');
});

test('#103 P2-1：CrossEx 自动调仓规则折叠态下开启弹窗期间漂移，在折叠区外可见提示并弹窗告警', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true,
    requestId: 'rebalance-drift-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');

  await cxView(page, '风险');
  const compactPanel = page.locator('[data-positions-compact="true"]');
  await compactPanel.waitFor();
  await compactPanel.getByRole('button', { name: '展开详情' }).click();

  const fullPanel = page.locator('[data-positions-compact="false"]');
  await fullPanel.waitFor();
  const advanced = fullPanel.locator('details.cx-advanced');
  assert.equal(await advanced.getAttribute('open'), null, '前置条件：调仓规则设置默认折叠');

  // 点击顶部总开关弹出确认框（不展开 <details>）
  const toggleCheckbox = fullPanel.locator('.cx-rebalance-actions input[type="checkbox"]');
  await toggleCheckbox.click();
  const dialog = page.locator('dialog.tp-dialog[open]');
  await dialog.getByText('确认开启自动调仓').first().waitFor();

  // 确认弹窗停留期间服务端规则发生变更，等待前端轮询同步到最新服务端配置形成 L091 漂移
  const curState = await service.state('BINANCE');
  const curCfg = curState.rebalance.config;
  await service.command('rebalance-config', {
    confirm: true,
    requestId: 'rebalance-drift-mutate',
    config: { ...curCfg, enabled: false, minDriftPct: 7.5 },
  }, 'fixture');
  await page.waitForResponse(r => r.url().includes('/api/crossex/state') && r.ok());
  await page.waitForResponse(r => r.url().includes('/api/crossex/state') && r.ok());

  // 确认弹窗中点击「确认开启自动调仓」-> 必须拦下提交，弹出告警框并在折叠区外可见错误提示
  await dialog.getByRole('button', { name: '确认开启自动调仓' }).click();
  await dialog.getByText('调仓状态已变更').waitFor();
  await dialog.getByText(/确认期间/).waitFor();
  await dialog.getByRole('button', { name: '知道了' }).click();

  // 关闭告警框后：<details> 仍保持折叠，而折叠区外的 role="alert" 漂移错误必须肉眼可见
  assert.equal(await advanced.getAttribute('open'), null, '关闭告警框后调仓规则折叠区保持折叠');
  const visibleAlert = fullPanel.locator('.cx-rebalance > p.err[role="alert"]');
  await visibleAlert.waitFor({ state: 'visible' });
  assert.match(await visibleAlert.innerText(), /确认期间/);
  assert.equal((await service.state('BINANCE')).rebalance.config.enabled, false, '漂移拦截后绝不可覆盖开启自动调仓');
  await layout(page, '1280-rebalance-drift-visible');
});
