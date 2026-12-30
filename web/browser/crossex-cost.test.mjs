import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAccountFees } from '../../src/crossex/fees.ts';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 登录状态注入账户费率，工作台与组合收益复用盘口，薄盘和撤销立即移除整仓估值', { timeout: 45000 }, async t => {
  const { site, service, flags, books, orders } = await tradingSite(t);
  const pair = legacyKoruPair('BINANCE'), key = pairKey(pair);
  const a = pair.legA.symbol, b = pair.legB.symbol;
  let loads = 0;
  flags.loadFees = async () => {
    loads++;
    return parseAccountFees([
      { exchange_type: 'GATE', future_taker_fee: '0.001', special_fee_list: [
        { symbol: a, maker_fee_rate: '-0.0001', taker_fee_rate: '0' },
      ] },
      { exchange_type: 'BINANCE', future_taker_fee: '0.0002', future_maker_fee: '0.0001' },
    ]);
  };
  await service.command('setup', {
    confirm: true, requestId: 'cost-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const writes = [];
  let subscriptions = 0;
  page.on('request', r => {
    if (r.method() === 'POST' && r.url().includes('crossex')) writes.push(r.url());
    if (new URL(r.url()).pathname === '/api/crossex/books') subscriptions++;
  });
  // 保留 HTTP 实际返回的账户费率，仅替换本轮已核实的持仓与收益。
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.activePair = s.ownedPair = pair;
    s.account.positionVersion = 'verified-holding';
    s.owned = s.account.positions = { GATE: '10', BINANCE: '-10', OKX: '0' };
    s.ownedBySymbol = s.account.positionsBySymbol = { [a]: '10', [b]: '-10' };
    s.account.positionDetails = {
      GATE: { qty: '10', fundingFee: '-0.2', markPrice: '10', initialMargin: '4' },
      BINANCE: { qty: '-10', fundingFee: '0.3', markPrice: '10', initialMargin: '5' },
    };
    s.portfolio.pairs = [{ pair, key, revision: 2, saved: true, ownedA: '10', ownedB: '-10',
      pending: false, job: null, residual: false, adl: false, rebalance: false, notice: null,
      pnlUsd: '5', realizedByCoin: { USDT: '20' }, feesByCoin: { USDT: '1' },
      holding: { at: s.account.at, fundingUsd: '0.1', cycle: { from: s.now - 70000, grossUsd: '5.3', feesUsd: '-0.02' } },
      spreadBps: null, at: null, reservedUsd: '0', exposureUsd: '200' }];
    await route.fulfill({ json: s });
  });
  const stream = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.ok());
  await page.goto(site.origin + '/#/crossex');
  await stream;
  const region = page.locator('.cx-workbench').getByRole('group', { name: '整仓平仓估算' });
  await region.getByText('+5.1 USD', { exact: true }).waitFor();
  await region.getByText(/保本平仓价差/).waitFor();
  await region.locator('summary').click();
  for (const label of ['+5.42 USD', '-0.3 USD', '0.02 USD']) {
    await region.getByText(label, { exact: true }).waitFor();
  }
  assert.equal(await region.locator('.cx-exit-maker').getByText('+5.21 USD', { exact: true }).count(), 2);
  await region.getByText(/Taker 合约特例 0 bp/).waitFor();
  await region.getByText(/Taker 场所默认 2 bp/).waitFor();
  await region.getByText(/Maker 合约特例 -1 bp/).waitFor();
  await layout(page, '1280-exit-cost');
  if (process.env.TP_CROSSEX_SCREENSHOTS) await region.screenshot({ path: 'output/playwright/crossex-exit-detail.png', caret: 'initial' });
  await page.setViewportSize(mobile);
  await page.locator('.cx-workbench[data-compact=true]').waitFor();
  await region.getByText('+5.1 USD', { exact: true }).waitFor();
  assert.ok(await region.locator('details').evaluate(el => el.open), '调整窗口保留展开的整仓明细');
  await region.getByText('+5.42 USD', { exact: true }).waitFor();
  await layout(page, '390-exit-cost');
  if (process.env.TP_CROSSEX_SCREENSHOTS) await region.screenshot({ path: 'output/playwright/crossex-exit-mobile.png', caret: 'initial' });
  const push = (size, at) => books.push('BINANCE', {
    gate: { at, bids: [['9.99', '10']], asks: [['10', '10']] }, rpi: null,
    hedge: size ? { at, bids: [['10.01', '25']], asks: size === '4' ? [['10.02', '2'], ['10.04', '2']] : [['10.02', size]] }
      : { at, bids: [], asks: [] },
  });
  push('4', Date.now());
  await region.getByText(/已覆盖量/).waitFor();
  await region.getByText(/4 \/ 10/).waitFor();
  await region.getByText(/预计成交均价 10.03 USDT.*预计费用 0.008024 USD/).waitFor();
  await region.getByText(/预计成交均价 9.99 USDT.*预计费用 0 USD/).waitFor();
  await region.getByText(/覆盖量相互独立/).waitFor();
  for (const size of [mobile, viewport]) {
    await page.setViewportSize(size);
    await page.locator('.cx-workbench[data-compact=' + (size === mobile) + ']').waitFor();
    await region.getByText('待核', { exact: true }).waitFor();
    assert.doesNotMatch(await region.innerText(), /本轮净额|保本平仓价差|Maker 情景|\+5\.1 USD/);
    await layout(page, size.width + '-partial-exit');
    if (process.env.TP_CROSSEX_SCREENSHOTS) await region.screenshot({
      path: 'output/playwright/crossex-partial-' + size.width + '.png', caret: 'initial',
    });
  }
  const withdrawn = Date.now() + 800;
  push(null, withdrawn);
  await region.getByText(/等待同步/).waitFor();
  assert.doesNotMatch(await region.innerText(), /USD|保本平仓价差/);
  push('10', withdrawn + 1);
  await region.getByText('+5.1 USD', { exact: true }).waitFor();
  await page.locator('.cxw-balance').getByRole('button').click();
  const earnings = page.getByRole('region', { name: '当前组合收益' }).getByRole('group', { name: '整仓平仓估算' });
  await earnings.getByText('+5.1 USD', { exact: true }).waitFor();
  assert.equal(loads, 1);
  assert.equal(subscriptions, 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});
