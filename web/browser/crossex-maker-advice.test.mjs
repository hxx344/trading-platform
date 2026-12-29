import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { layout, quote, tradingSite } from './crossex-fixture.mjs';

test('CrossEx FIGHT 挂单建议跟随普通盘与首批，切档、建议反转均不替用户改委托', { timeout: 30000 }, async t => {
  const { site, service, flags, books, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'advice-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const a = 'BYBIT_FUTURE_FIGHT_USDT', b = 'GATE_FUTURE_FIGHT_USDT';
  const snapshot = (venue, symbol, bid, ask, size) => {
    const q = quote(venue, Date.now());
    return { ...q, symbol, bid, ask, bids: [[bid, size]], asks: [[ask, size]], mark: '0.1',
      rule: { ...q.rule, step: '1', min: '1', tick: '0.00001', supportRpi: venue === 'GATE' } };
  };
  flags.readPair = async () => ({
    gate: snapshot('BYBIT', a, '0.09998', '0.10002', '10000'),
    short: snapshot('GATE', b, '0.09999', '0.10001', '15000'),
  });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let slipInState = false;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    if (slipInState) s.market.short.bids = [['0.09999', '500'], ['0.09992', '5000']];
    s.accountFees = { bindingVersion: s.bindingVersion, at: s.now - 1000, entries: [
      { symbol: b, role: 'maker', source: 'special', bps: '7.5' },
      { symbol: a, role: 'taker', source: 'default', bps: '7.5' },
      { symbol: b, role: 'rpi', source: 'special', bps: '8' },
    ] };
    s.feeSamples = { bindingVersion: s.bindingVersion, entries: [
      { symbol: b, role: 'maker', coin: 'USDT', bps: '7.75', at: s.now - 30000 },
    ] };
    await route.fulfill({ json: s });
  });
  const writes = [];
  let subscriptions = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/crossex/books') subscriptions++;
    if (path.startsWith('/api/crossex/') && request.method() === 'POST') writes.push(path);
  });
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, error: null, items: [a, b].map(symbol => ({ venue: symbol.split('_')[0], symbol, base: 'FIGHT', quote: 'USDT' })),
  } }));
  const stream = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.ok());
  await page.goto(site.origin + '/#/crossex/' + a + '/' + b);
  await stream;
  const ticket = page.locator('.cx-ticket');
  const advice = ticket.getByRole('group', { name: '挂单腿建议' });
  const maker = ticket.getByRole('button', { name: '普通 Maker 挂单 + IOC 对冲' });
  const selection = ticket.getByRole('group', { name: '挂单腿', exact: true });
  const bybit = selection.getByRole('button', { name: 'Bybit FIGHT 多' });
  const gate = selection.getByRole('button', { name: 'Gate FIGHT 空' });
  const reference = ticket.locator('.cx-account-rates');
  await reference.locator('summary').click();
  await reference.getByText(/RPI 合约特例 8 bp/).waitFor();
  await reference.getByText(/Maker 合约特例 7.5 bp.*实收偏差 \+0.25 bp/).waitFor();
  await reference.locator('summary').click();
  await ticket.getByRole('button', { name: '双 FOK' }).click();
  assert.equal(await advice.count(), 0);
  await maker.click();
  await advice.getByText('建议挂 Bybit FIGHT 多').waitFor();
  await advice.getByText('15,000 FIGHT').waitFor();
  await gate.click();
  await ticket.getByLabel('主腿参考金额').fill('1000');
  await ticket.getByLabel('每批上限').fill('500');
  await advice.getByText('3 倍').waitFor();
  const costs = ticket.getByRole('region', { name: '首批成本比较' });
  await advice.getByText('同量最省 · Maker Bybit FIGHT 多').waitFor();
  await costs.getByText(/Maker 合约特例 7.5 bp.*实收偏差 \+0.25 bp/).first().waitFor();
  await costs.getByText(/Taker 场所默认 7.5 bp/).first().waitFor();
  await costs.locator('summary').click();
  await costs.getByLabel('RPI (bp)').fill('-20');
  await costs.getByText('模拟最省 · RPI Gate FIGHT 空').waitFor();
  await advice.getByText('同量最省 · Maker Bybit FIGHT 多').waitFor();
  await costs.getByLabel('RPI (bp)').fill('');
  await costs.locator('summary').click();
  assert.equal(await gate.getAttribute('aria-pressed'), 'true');
  await layout(page, '1280-maker-advice');
  if (process.env.TP_CROSSEX_SCREENSHOTS) await advice.screenshot({ path: 'output/playwright/crossex-maker-hint.png', caret: 'initial' });
  const push = (size, withdrawn = false, at = Date.now()) => {
    books.push('BINANCE', {
      gate: { at, bids: [['0.09998', '10000']], asks: [['0.10002', '10000']] },
      hedge: withdrawn ? { at, bids: [], asks: [] }
        : { at, bids: [['0.09999', '500'], ['0.09992', size]], asks: [['0.10001', '15000']] },
      rpi: { at, bids: [['0.09999', '90000']], asks: [['0.10001', '90000']] },
    }, { legASymbol: a, legBSymbol: b });
  };
  await bybit.click();
  await page.getByRole('group', { name: '显示档位' }).getByText('1 档').click();
  push('5000');
  await advice.getByText('7.30 bp').waitFor();
  // 准入价差为 0 时挂单价也会收紧。降低门槛后，逐档对冲损耗才使综合建议反转。
  await advice.getByText('同量最省 · Maker Bybit FIGHT 多').waitFor();
  await ticket.getByLabel('挂单准入价差').fill('-80');
  await advice.getByText('同量最省 · Maker Gate FIGHT 空').waitFor();
  await ticket.getByLabel('对冲滑点上限').fill('5');
  await costs.getByText(/滑点超出 5 bp/).first().waitFor();
  await advice.getByText('同量最省 · Maker Gate FIGHT 空').waitFor();
  // 状态盘口也超限，当前方式被拒。模拟输入未完成时仍须保留表格，以便继续或清空。
  slipInState = true;
  const blocked = ticket.locator('button[type="submit"][title*="滑点超出 5 bp"]');
  await blocked.waitFor();
  await costs.locator('summary').click();
  const taker = costs.getByLabel('Taker (bp)');
  await taker.pressSequentially('-');
  assert.equal(await taker.count(), 1);
  await costs.getByText('请核对费率假设').first().waitFor();
  await taker.pressSequentially('1.5');
  await costs.getByText(/Taker 模拟 -1.5 bp/).first().waitFor();
  await taker.clear();
  await costs.getByText('同量最省 · Maker Gate FIGHT 空').waitFor();
  assert.equal(await blocked.isDisabled(), true);
  await costs.locator('summary').click();
  slipInState = false;
  await ticket.getByLabel('对冲滑点上限').fill('10');
  assert.equal(await bybit.getAttribute('aria-pressed'), 'true');
  await page.setViewportSize(mobile);
  push('500');
  await advice.getByText('深度不足').waitFor();
  await costs.getByText(/各模式均无法试算.*盘口深度不足/).waitFor();
  assert.equal(await costs.getByText(/盘口深度不足/).count(), 1);
  assert.equal(await costs.getByRole('table').count(), 0);
  await costs.locator('summary').click();
  await costs.getByLabel('Maker (bp)').waitFor();
  await costs.locator('summary').click();
  await layout(page, '390-maker-advice');
  // 保证撤盘晚于在途状态快照，随后用更新的普通盘恢复，不依赖下一次轮询。
  const withdrawnAt = Date.now() + 800;
  push('0', true, withdrawnAt);
  await ticket.getByText(/等待两腿有效盘口/).waitFor();
  assert.equal(await advice.count(), 0);
  await ticket.getByRole('button', { name: /RPI 挂单/ }).click();
  push('5000', false, withdrawnAt + 1);
  assert.equal(await advice.count(), 0);
  assert.equal(await bybit.isDisabled(), true);
  await maker.click();
  await bybit.click();
  await advice.getByText('同量最省 · Maker Gate FIGHT 空').waitFor();
  assert.deepEqual(writes, []);
  assert.equal(subscriptions, 1);
  const preview = page.waitForRequest(r => r.url().includes('/api/crossex/preview'));
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  const { plan } = (await preview).postDataJSON();
  // A 沿用原协议默认值，只有选择 B 才发送 makerLeg。
  assert.deepEqual([plan.mode, plan.makerLeg, plan.qty, plan.slice, plan.feeBps, plan.spreadBps], ['maker', undefined, '10000', '5000', '7.5', '-80']);
  await ticket.locator('.cx-preview').waitFor();
  assert.equal(await advice.count(), 0);
  assert.deepEqual(orders, []);
});

test('CrossEx 同所 BTC 双多区分 USDT 与 USDC，缺汇率时保留对冲盘口并撤下综合建议', async t => {
  const { site, flags } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const items = ['USDT', 'USDC'].map(quote => ({
    venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_' + quote, base: 'BTC', quote, defaultLeverage: '5',
    supportCross: true, supportRpi: true, maxLimit: '100000', maxMarket: '40000',
  }));
  await page.route('**/api/crossex/catalog*', route => route.fulfill({ json: {
    updatedAt: Date.now(), stale: false, error: null, items,
  } }));
  flags.readPair = pair => {
    const at = Date.now();
    const book = (leg, ask) => {
      const q = quote('BYBIT', at);
      q.rule.supportRpi = true;
      return { ...q, symbol: leg.symbol, ask, asks: [[ask, '100000']] };
    };
    return { gate: book(pair.legA, '10.03'), short: book(pair.legB, '10.02') };
  };
  await page.goto(site.origin + '/#/crossex/detail');
  await page.getByRole('button', { name: '自定义' }).click();
  for (const [i, title] of ['主腿 A（先发/挂单腿）', '对冲腿 B（自动配平腿）'].entries()) {
    await page.getByLabel(title + ' 交易所').selectOption('BYBIT');
    await page.getByLabel(title + ' 合约').selectOption(items[i].symbol);
    await page.getByRole('group', { name: title + ' 方向' }).getByText('多').click();
  }
  await page.getByRole('button', { name: '应用组合' }).click();
  const ticket = page.locator('.cx-ticket');
  await ticket.getByRole('button', { name: '普通 Maker 挂单 + IOC 对冲' }).click();
  await ticket.getByRole('button', { name: '按数量' }).click();
  await ticket.getByLabel('主腿总数量').fill('100');
  for (const { quote } of items) {
    await ticket.getByRole('button', { name: 'Bybit BTC/' + quote + ' 多' }).click();
    await ticket.getByRole('rowheader', { name: 'Bybit BTC/' + quote + ' 买入' }).waitFor();
  }
  const advice = ticket.getByRole('group', { name: '挂单腿建议' });
  await advice.getByText(/暂不推荐/).waitFor();
  assert.equal(await advice.getByText(/最省/).count(), 0);
  assert.equal(await advice.getByRole('rowheader', { name: /Bybit BTC\/USD[TC] 买入/ }).count(), 2);
  await ticket.getByText(/缺少 USDC 折 USD 实时估值/).first().waitFor();
  await layout(page, '390-maker-same-venue');
});
