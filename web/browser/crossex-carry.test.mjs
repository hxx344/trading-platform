import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { perpetualPriceIdentity } from '../../src/vendor/perpetual-price-history.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxView, layout, tradingSite } from './crossex-fixture.mjs';

const history = { base: 'EQUITY:KORU', longKey: 'gate:KORU_USDT', shortKey: 'binance:KORUUSDT' };

function fundingReport(stale) {
  const generatedAt = Date.now(), to = generatedAt - (stale ? 86_400_000 : 10_000);
  const from = to - 32 * 86_400_000;
  function leg(key, hours, rate) {
    const [exchange, symbol] = key.split(':');
    const identity = perpetualPriceIdentity({ exchange, symbol, base: history.base, quoteCurrency: 'USDT',
      contractUnit: '每股', collateralCurrency: exchange === 'binance' ? 'USDT' : undefined });
    const interval = hours * 3_600_000, records = [];
    for (let time = Math.ceil(from / interval) * interval; time <= to; time += interval) records.push({ time, rate });
    const anchor = records.at(-1).time + interval;
    return { key, exchange, symbol, identity, status: 'ready', error: '', fetchedAt: to, coverage: { from, to },
      schedule: { interval, anchor }, records, backfillComplete: true, freshUntil: anchor + 60_000 };
  }
  return { schemaVersion: 1, generatedAt, legs: {
    [history.longKey]: leg(history.longKey, 8, 0.0001), [history.shortKey]: leg(history.shortKey, 4, 0.00015),
  } };
}

test('CrossEx 空仓展开才读市场结算，按双腿吃单成本试算，深度不足或历史过期撤下天数', async t => {
  const { site, service, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'carry-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const pair = legacyKoruPair('BINANCE'), calls = [];
  let feeMode = 'samples';
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.activePair = pair;
    s.portfolio.pairs = [{ pair, key: pairKey(pair), saved: true, revision: 1, ownedA: '0', ownedB: '0',
      job: null, pending: false, residual: false, adl: false, rebalance: false, exposureUsd: '0', reservedUsd: '0',
      pnlUsd: '0', spreadBps: null, at: null, notice: null }];
    s.account.assetPrices = { USDT: '1' };
    s.feeSamples = { bindingVersion: s.bindingVersion, entries: [pair.legA, pair.legB].map(({ symbol }) =>
      ({ symbol, role: 'taker', coin: 'USDT', bps: '2', at: s.now - 60_000 })) };
    if (feeMode === 'samples') delete s.accountFees;
    else s.accountFees = { at: s.now - 1000, bindingVersion: feeMode === 'bound' ? s.bindingVersion : 'old',
      entries: [pair.legA, pair.legB].map(({ symbol }, i) => ({
        symbol, role: 'taker', bps: i ? '1' : '0', source: i ? 'default' : 'special',
      })) };
    for (const q of [s.market.gate, s.market.short]) Object.assign(q, {
      bid: '99.99', ask: '100.01', mark: '100', bids: [['99.99', '1000']], asks: [['100.01', '1000']],
    });
    await route.fulfill({ json: s });
  });
  await page.route('**/api/monitor/perpetual/funding-history', route => {
    calls.push(route.request().postDataJSON());
    if (calls.length === 2) return route.fulfill({ status: 503, json: { message: '采集暂不可用' } });
    if (calls.length === 5) return route.fulfill({ status: 409, json: { message: '合约身份已变化' } });
    return route.fulfill({ json: fundingReport(calls.length === 4) });
  });

  await page.goto(site.origin + '/#/crossex');
  await page.getByRole('button', { name: '收益明细', exact: true }).click();
  await page.locator('.cx-earnings').getByText('已空仓', { exact: true }).waitFor();
  const panel = page.locator('.cxw-income details.cx-carry');
  await panel.waitFor();
  assert.equal(calls.length, 0);
  await panel.locator('summary').click();
  await panel.locator('.cx-carry-stats').getByText('+1.8%', { exact: true }).waitFor();
  assert.deepEqual(calls, [{ pairs: [history] }]);
  // 两腿各 1000 USD，四笔费用 0.8 加盘口损耗 0.4，日均净收 1000 × (6 × 0.015% − 3 × 0.01%)。
  const qty = panel.getByLabel('A 腿数量 · KORU');
  const days = panel.locator('output');
  await qty.fill('10');
  await days.filter({ hasText: '约 2.00 天' }).waitFor();
  // 同一盘口与历史，合约零费率和场所 1 bp 将四笔手续费从 0.8 降至 0.2 USD。
  const reloadState = page.locator('.cxw-top').getByRole('button', { name: '刷新', exact: true });
  feeMode = 'bound';
  await reloadState.click();
  await days.filter({ hasText: '约 1.00 天' }).waitFor();
  await panel.getByText(/0 bp（合约特例）/).waitFor();
  await panel.getByText(/1 bp（场所默认）/).waitFor();
  await layout(page, '1280-carry');
  feeMode = 'mismatch';
  await reloadState.click();
  await days.filter({ hasText: '约 2.00 天' }).waitFor();
  assert.equal(await panel.getByText(/合约特例|场所默认/).count(), 0);
  assert.equal(calls.length, 1);
  await qty.fill('1001');
  await panel.getByText(/双向深度不足/).waitFor();
  assert.equal(await days.count(), 0);
  await qty.fill('10');
  await days.waitFor();
  const refresh = panel.getByRole('button', { name: '刷新历史' });
  await refresh.click();
  await panel.getByText(/采集暂不可用.*历史已过期/).waitFor();
  assert.equal(await days.count(), 0);
  assert.equal(await panel.locator('.svg-plot').count(), 1);
  await refresh.click();
  await qty.fill('10');
  await days.filter({ hasText: '约 2.00 天' }).waitFor();
  await refresh.click();
  await panel.getByText(/历史已过期/).waitFor();
  assert.equal(await days.count(), 0);
  await refresh.click();
  await panel.getByText(/合约身份已变化/).waitFor();
  assert.equal(await panel.locator('.svg-plot').count(), 0);
  assert.equal(calls.length, 5);
  assert.equal(orders.length, 0);
});

test('CrossEx 满额直达新组合仍可从盘口按需查历史净资金费差，不开放委托或发单', async t => {
  const { site, service, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'full-carry-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const calls = [], writes = [];
  const pair = legacyKoruPair('BINANCE');
  const items = [pair.legA, pair.legB].map(({ venue, symbol }) => ({ venue, symbol, base: 'KORU', quote: 'USDT' }));
  page.on('request', req => { if (req.method() !== 'GET' && req.url().includes('/crossex/')) writes.push(req.url()); });
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.portfolio.full = true;
    await route.fulfill({ json: s });
  });
  await page.route('**/api/monitor/perpetual/funding-history', route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: fundingReport(false) });
  });
  await page.goto(site.origin + '/#/crossex/' + items.map(item => item.symbol).join('/'));
  const board = page.locator('.cx-workbench');
  const panel = board.locator('.cxw-trade .cx-carry');
  await page.getByText(/在线组合已满 32 组/).waitFor();
  for (const size of [mobile, viewport]) {
    await page.setViewportSize(size);
    await cxView(page, '盘口');
    await panel.waitFor();
    assert.equal(await board.locator('.cx-ticket').count(), 0);
    assert.equal(await board.getByRole('button', { name: '委托', exact: true }).count(), 0);
    assert.equal(calls.length, size === mobile ? 0 : 1);
    await panel.locator('summary').click();
    await panel.locator('.cx-carry-stats').getByText('+1.8%', { exact: true }).waitFor();
    await panel.getByLabel('A 腿数量 · KORU').fill('10');
    await panel.getByText('往返回本试算').waitFor();
    await layout(page, 'carry-full-' + size.width);
    await panel.locator('summary').click();
    await panel.locator('.cx-carry-body').waitFor({ state: 'detached' });
  }
  assert.deepEqual(calls, [{ pairs: [history] }, { pairs: [history] }]);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});
