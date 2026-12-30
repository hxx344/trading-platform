import { cxView, cxTask, cxRecord, cxDismiss, cxDefaultPair } from './crossex-fixture.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ReadFailure } from '../../src/crossex/client.ts';
import { openLedger } from '../../src/crossex/ledger.ts';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { quote, mockBooks, layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 近期成交单列本机对冲批次、补齐与滑点覆盖，缺失不能显示零滑点', async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'history-hedge-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let priced = true, verified = true;
  await page.route('**/api/crossex/state?*', async route => {
    const response = await route.fetch();
    const state = await response.json();
    if (!verified) delete state.hedgeQuality;
    else if (state.historyLoaded) state.hedgeQuality = { batches: 20, firstFilled: 15, filled: 18, rollback: 1,
      unverified: 1, limited: true, priced: priced ? 12 : 0,
      meanBps: priced ? '-0.2100' : null, worstBps: priced ? '1.5500' : null };
    await route.fulfill({ response, json: state });
  });
  await page.goto(site.origin + '/#/crossex');
  const history = page.locator('.cx-history');
  await cxRecord(page, '成交记录');
  const panel = history.getByRole('region', { name: '对冲执行质量' });
  await panel.getByText('75%', { exact: true }).waitFor();
  await panel.getByText('90%', { exact: true }).waitFor();
  await panel.locator('summary').click();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    const text = await panel.innerText();
    for (const expected of ['最近 20 批', '含后续补齐 3 批', '12 批有价格基准', '-0.21 bp', '+1.55 bp', '回退 1 批']) {
      assert.ok(text.includes(expected), expected);
    }
    await layout(page, 'quality-' + size.width);
    if (process.env.TP_CROSSEX_SCREENSHOTS) await panel.screenshot({ path: `output/playwright/quality-${size.width}.png`, caret: 'initial' });
  }
  priced = false;
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await panel.getByText('缺少成交或参考价').waitFor();
  assert.equal(await panel.getByText('—', { exact: true }).count(), 2);
  verified = false;
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await history.getByText(/账户或本地账本归属待核/).waitFor();
  assert.equal(await panel.count(), 0);
});

test('CrossEx 近期成交截断时，历史成本范围和实仓残腿分别展示', async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'history-position-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let short = '-1000';
  await page.route('**/api/crossex/state?*', async route => {
    const response = await route.fetch();
    const state = await response.json();
    state.account.positions = state.owned = { GATE: '1000', BINANCE: short, OKX: '0' };
    if (state.historyLoaded) {
      // 50 fills per leg. Only the last 44 fills per leg have their orders in the window.
      state.ordersTruncated = state.tradesTruncated = true;
      state.trades = Array.from({ length: 100 }, (_, i) => ({
        id: 'fill-' + i, orderId: 'order-' + (i < 88 ? i % 2 : i),
        venue: i % 2 ? 'GATE' : 'BINANCE', side: i % 2 ? 'BUY' : 'SELL',
        qty: '20', price: '10', fee: '0.01', feeCoin: 'USDT', at: state.now - Math.floor(i / 2) * 6000,
      }));
      state.orders = state.trades.slice(0, 2).map(fill => ({
        id: fill.orderId, venue: fill.venue, side: fill.side, text: 'cx-' + fill.orderId,
        qty: '880', filled: '880', average: '10', price: '10', reduceOnly: false,
        terminal: true, status: 'FILLED', at: fill.at,
      }));
    }
    await route.fulfill({ response, json: state });
  });
  await page.goto(site.origin + '/#/crossex');
  const positions = page.locator('.cx-positions-panel');
  const history = page.locator('.cx-history');
  await cxView(page, '风险');
  await positions.getByText(/已配对 1,?000 股/).waitFor();
  await cxRecord(page, '成交记录');
  await history.getByText(/12 组成交记录未计入配对成本，其中 2 组位于截断尾部/).waitFor();
  assert.match(await history.innerText(), /1 批 · 880 股/);
  assert.match(await history.innerText(), /手续费为 0\.12 USDT/);
  assert.doesNotMatch(await history.innerText(), /未配对|残腿/);
  assert.equal(await history.getByRole('alert').count(), 0);
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxRecord(page, '成交记录');
    const notice = history.locator('.callout.info');
    await notice.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await notice.getByRole('button', { name: '查看全部成交' }).click({ trial: true });
    if (process.env.TP_CROSSEX_SCREENSHOTS) {
      await notice.screenshot({ path: `output/playwright/crossex-${size.width}-history-notice.png` });
    }
  }

  short = '-980';
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await cxView(page, '风险');
  await positions.getByText('残腿 20 股', { exact: true }).waitFor();
  await cxRecord(page, '成交记录');
  await history.getByText(/历史记录可能不完整/).first().waitFor();
  assert.match(await history.innerText(), /历史记录可能不完整/);
  assert.doesNotMatch(await history.innerText(), /未配对|残腿/);
});

test('CrossEx 成交历史展示双腿配对差价损失、分币种手续费、缺费降级与截断提示，1280 / 390', async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const now = Date.now();
  const openOrder = {
    id: '201', venue: 'GATE', side: 'BUY', qty: '30', price: '10.00', reduceOnly: false, text: 'cx-open-partial',
    status: 'PARTIALLY_FILLED', terminal: false, filled: '10', average: '10.00', at: now - 1_500, fee: '0.04', feeCoin: 'USDT',
  };
  const baseOrders = [
    // Batch 1 (open): Gate buy 100 @ 10.01 (notional 1001, fee from split trades: +0.30 - 0.05 = 0.25 USDT)
    // Binance sell 100 @ 10.00 (notional 1000, fee 0.50 USDT) => spreadLoss +1 USDT, total fee 0.75 USDT, totalCost +1.75 USDT
    {
      id: '101', venue: 'GATE', side: 'BUY', qty: '100', price: '10.05', reduceOnly: false, text: 'cx-open-g',
      status: 'FILLED', terminal: true, filled: '100', average: '10.01', at: now - 50_000,
    },
    {
      id: '102', venue: 'BINANCE', side: 'SELL', qty: '100', price: '9.99', reduceOnly: false, text: 'cx-open-b',
      status: 'FILLED', terminal: true, filled: '100', average: '10.00', at: now - 49_500, fee: '0.5', feeCoin: 'USDT',
    },
    // Batch 2 (close): Gate sell 50 @ 10.10 (505, fee 0.02 GT), OKX buy 50 @ 10.00 (500, fee 0.25 USDT)
    // => spreadLoss -5 USDT (gain), non-USDT fee => totalCost unavailable
    {
      id: '103', venue: 'GATE', side: 'SELL', qty: '50', price: '10.05', reduceOnly: true, text: 'cx-close-g',
      status: 'FILLED', terminal: true, filled: '50', average: '10.10', at: now - 30_000, fee: '0.02', feeCoin: 'GT',
    },
    {
      id: '104', venue: 'OKX', side: 'BUY', qty: '50', price: '10.05', reduceOnly: true, text: 'cx-close-o',
      status: 'FILLED', terminal: true, filled: '50', average: '10.00', at: now - 29_600, fee: '0.25', feeCoin: 'USDT',
    },
    // Batch 3 (open, missing fee on Binance leg): Gate buy 10 @ 10.00 (100, fee 0.05 USDT), Binance sell 10 @ 10.00 (100, no fee)
    // => spreadLoss 0, fee 0.05 USDT（部分缺费）, cost unavailable ('missing-fee')
    {
      id: '106', venue: 'GATE', side: 'BUY', qty: '10', price: '10.00', reduceOnly: false, text: 'cx-mf-g',
      status: 'FILLED', terminal: true, filled: '10', average: '10.00', at: now - 20_000, fee: '0.05', feeCoin: 'USDT',
    },
    {
      id: '107', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.00', reduceOnly: false, text: 'cx-mf-b',
      status: 'FILLED', terminal: true, filled: '10', average: '10.00', at: now - 19_800,
    },
    // Batch 4 (open, unknown feeCoin): Gate buy 5 @ 10.00 (50, fee 0.01 no coin), OKX sell 5 @ 10.00 (50, fee 0.02 USDT)
    {
      id: '108', venue: 'GATE', side: 'BUY', qty: '5', price: '10.00', reduceOnly: false, text: 'cx-unk-g',
      status: 'FILLED', terminal: true, filled: '5', average: '10.00', at: now - 10_000, fee: '0.01',
    },
    {
      id: '109', venue: 'OKX', side: 'SELL', qty: '5', price: '10.00', reduceOnly: false, text: 'cx-unk-o',
      status: 'FILLED', terminal: true, filled: '5', average: '10.00', at: now - 9_800, fee: '0.02', feeCoin: 'USDT',
    },
    // Unmatched residual leg (no matching short leg)
    {
      id: '105', venue: 'GATE', side: 'BUY', qty: '20', price: '10.00', reduceOnly: false, text: 'cx-res-g',
      status: 'FILLED', terminal: true, filled: '20', average: '10.00', at: now - 2_000, fee: '0.1', feeCoin: 'USDT',
    },
  ];
  const baseTrades = [
    { id: 't101a', orderId: '101', venue: 'GATE', side: 'BUY', qty: '60', price: '10.00', at: now - 50_100, fee: '0.3', feeCoin: 'USDT', feeRate: '0.0005', role: 'TAKER' },
    { id: 't101b', orderId: '101', venue: 'GATE', side: 'BUY', qty: '40', price: '10.025', at: now - 50_000, fee: '-0.05', feeCoin: 'USDT', feeRate: '-0.0001', role: 'MAKER' },
    { id: 't102', orderId: '102', venue: 'BINANCE', side: 'SELL', qty: '100', price: '10.00', at: now - 49_500, fee: '0.5', feeCoin: 'USDT', feeRate: '0.0005', role: 'TAKER' },
    { id: 't103', orderId: '103', venue: 'GATE', side: 'SELL', qty: '50', price: '10.10', at: now - 30_000, fee: '0.02', feeCoin: 'GT', role: 'TAKER' },
    { id: 't104', orderId: '104', venue: 'OKX', side: 'BUY', qty: '50', price: '10.00', at: now - 29_600, fee: '0.25', feeCoin: 'USDT', role: 'TAKER' },
    { id: 't106', orderId: '106', venue: 'GATE', side: 'BUY', qty: '10', price: '10.00', at: now - 20_000, fee: '0.05', feeCoin: 'USDT', role: 'TAKER' },
    { id: 't107', orderId: '107', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.00', at: now - 19_800, role: 'TAKER' },
    { id: 't108', orderId: '108', venue: 'GATE', side: 'BUY', qty: '5', price: '10.00', at: now - 10_000, fee: '0.01', role: 'TAKER' },
    { id: 't109', orderId: '109', venue: 'OKX', side: 'SELL', qty: '5', price: '10.00', at: now - 9_800, fee: '0.02', feeCoin: 'USDT', role: 'TAKER' },
    { id: 't105', orderId: '105', venue: 'GATE', side: 'BUY', qty: '20', price: '10.00', at: now - 2_000, fee: '0.1', feeCoin: 'USDT', role: 'TAKER' },
    // Partial fill of active openOrder (id 201) -> excluded from pairing as non-terminal!
    { id: 't201', orderId: '201', venue: 'GATE', side: 'BUY', qty: '10', price: '10.00', at: now - 1_500, fee: '0.04', feeCoin: 'USDT', role: 'TAKER' },
  ];
  let mode = 'setup';
  let service;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now,
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return {
            at: now, uid: '8899', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: mode === 'full' ? [openOrder] : [], openBlocked: null,
          };
        },
        async history() {
          if (mode === 'usdc') {
            const id = '11111111-1111-4111-8111-111111111111';
            const filled = { qty: '0.01', filled: '0.01', terminal: true, status: 'FILLED', reduceOnly: false, orderType: 'LIMIT' };
            return { trades: [], orders: [
              { ...filled, venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'BUY', at: now - 500, price: '99999', average: '99999', id: '801', tif: 'POC', text: 'cx-m-' + id },
              { ...filled, venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', side: 'SELL', at: now - 400, price: '100001', average: '100001', id: '802', tif: 'IOC', text: 'cx-i-' + id + '-0123456789abcdef' },
            ] };
          }
          if (mode === 'unmatched-order-only') {
            return {
              orders: [baseOrders[8]], trades: [],
              ordersTruncated: false, tradesTruncated: false,
            };
          }
          if (mode === 'mixed-quotes') {
            const usdt = baseOrders.slice(0, 2).map(o => ({ ...o, fee: '0.1', feeCoin: 'USDT' }));
            const usdc = usdt.map(o => ({
              ...o, id: o.id + '-usdc', text: o.text + '-usdc', symbol: o.venue + '_FUTURE_EWY_USDC',
            }));
            return { orders: [...usdt, ...usdc], trades: [], ordersTruncated: false, tradesTruncated: false };
          }
          if (mode === 'split-no-fee') {
            const trades = [1, 2, 3].map(n => ({
              id: 'split-' + n, orderId: 'one-order', venue: 'GATE', side: 'BUY', qty: '3', price: '10', at: now - n,
            }));
            return { orders: [], trades, ordersTruncated: true, tradesTruncated: false };
          }
          if (mode === 'empty-truncated') {
            return {
              orders: [], trades: [],
              ordersTruncated: true, tradesTruncated: true,
            };
          }
          return { orders: baseOrders, trades: baseTrades, ordersTruncated: true, tradesTruncated: true };
        },
        async setLeverage() {},
        async place() { throw new Error('unused'); },
        async lookup() { return null; },
        async proveMissing() {},
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  await service.command('setup', {
    confirm: true, requestId: 'hist-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'hist-session');
  mode = 'full';

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByText('Gate CrossEx · UID 8899').waitFor();
  await cxDismiss(page);
  await cxRecord(page, '历史委托');
  await page.locator('.cxw-counts').getByText('当前挂单 1 · 账户近期委托 9 · 成交 11').waitFor();

  // Open orders tab renders fee column on PARTIALLY_FILLED open order
  await cxRecord(page, '当前挂单');
  const openRow201 = page.locator('.cx-history tbody tr').filter({ hasText: '201 / cx-open-partial' });
  await openRow201.waitFor();
  assert.match(await openRow201.innerText(), /0\.04 USDT/);

  // Orders tab displays truncation callout + resolved fee column (order 101 resolves 0.25 USDT from its two fills)
  await page.getByRole('button', { name: '历史委托', exact: true }).click();
  const orderRow101 = page.locator('.cx-history tbody tr').filter({ hasText: '101 / cx-open-g' });
  await orderRow101.waitFor();
  assert.match(await page.locator('.cx-history').innerText(), /近期委托最多显示 100 条，历史记录可能不完整/);
  assert.match(await orderRow101.innerText(), /0\.25 USDT/);

  // The cost note includes the active order and the isolated fill without implying any position imbalance.
  await page.getByRole('button', { name: '成交记录', exact: true }).click();
  await page.locator('.cx-history-metrics').waitFor();
  const historyText = await page.locator('.cx-history').innerText();
  assert.match(historyText, /历史记录可能不完整。近期委托和成交各最多显示 100 条/);
  assert.match(historyText, /2 组成交记录未计入配对成本/);
  assert.match(historyText, /手续费为 0\.14 USDT（部分缺费）/);
  assert.doesNotMatch(historyText, /未配对|残腿/);
  assert.match(historyText, /4 批 · 165 股/);
  assert.match(historyText, /-4 USDT/);
  assert.match(historyText, /1\.07 USDT \+ 0\.02 GT \+ 0\.01 未知币种（部分缺费）/);
  assert.match(historyText, /缺少部分手续费/);

  const pairRows = page.locator('.cx-history table.cx-pairs tbody tr');
  assert.equal(await pairRows.count(), 4);
  // Row 0: unknown feeCoin batch
  const unkText = await pairRows.nth(0).innerText();
  assert.match(unkText, /0\.02 USDT \+ 0\.01 未知币种/);
  assert.match(unkText, /存在未知币种手续费/);
  // Row 1: missing fee batch
  const mfText = await pairRows.nth(1).innerText();
  assert.match(mfText, /0\.05 USDT（部分缺费）/);
  assert.match(mfText, /缺少部分手续费/);
  // Row 2: close OKX (-5 USDT spread gain, 0.25 USDT + 0.02 GT, cost unavailable)
  const closeText = await pairRows.nth(2).innerText();
  assert.match(closeText, /平仓 · Gate \/ OKX/);
  assert.match(closeText, /-5 USDT/);
  assert.match(closeText, /0\.25 USDT \+ 0\.02 GT/);
  assert.match(closeText, /含非 USDT 手续费/);
  // Row 3: open Binance (+1 USDT spread loss, 0.75 USDT fee, +1.75 USDT total cost)
  const openText = await pairRows.nth(3).innerText();
  assert.match(openText, /开仓 · Gate \/ Binance/);
  assert.match(openText, /\+1 USDT/);
  assert.match(openText, /0\.75 USDT/);
  assert.match(openText, /\+1\.75 USDT/);

  // Verify computed CSS colors actually apply to .cx-up / .cx-down inside metrics & pair table (not overridden by defaults)
  const colors = await page.evaluate(() => {
    const metricDefault = getComputedStyle(document.querySelector('.cx-history-metrics .cx-metric strong:not(.cx-up):not(.cx-down)')).color;
    const metricUp = getComputedStyle(document.querySelector('.cx-history-metrics strong.cx-up')).color;
    const tdDefault = getComputedStyle(document.querySelector('table.cx-pairs tbody td:first-child')).color;
    const tdUp = getComputedStyle(document.querySelector('table.cx-pairs tbody td.cx-up')).color;
    const tdDown = getComputedStyle(document.querySelector('table.cx-pairs tbody td.cx-down')).color;
    return { metricDefault, metricUp, tdDefault, tdUp, tdDown };
  });
  assert.notEqual(colors.metricUp, colors.metricDefault);
  assert.notEqual(colors.tdUp, colors.tdDefault);
  assert.notEqual(colors.tdDown, colors.tdDefault);
  assert.notEqual(colors.tdUp, colors.tdDown);

  const tradeRows = page.locator('.cx-history table.cx-trades tbody tr');
  assert.equal(await tradeRows.count(), 11);
  const makerRow = tradeRows.filter({ hasText: 't101b / 101' });
  assert.match(await makerRow.innerText(), /-0\.05 USDT \(-1 bp\)/);
  assert.match(await makerRow.innerText(), /Maker/);

  await layout(page, '1280-history-fees');
  await page.setViewportSize(mobile);
  await layout(page, '390-history-fees');

  mode = 'usdc';
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await pairRows.filter({ hasText: 'Bybit / OKX' }).waitFor({ timeout: 5000 });
  assert.match(await pairRows.first().innerText(), /0\.01 BTC.*-0\.02 USDC/s);
  assert.doesNotMatch(await pairRows.first().innerText(), /Gate|-0\.02 USDT/);
  assert.match(await pairRows.first().innerText(), /非 USDT 计价，不折算合计成本/);
  await layout(page, '390-history-usdc');

  // Switch to 0-trade unmatched-order-only mode: must NOT show "暂无成交记录"
  await page.setViewportSize(viewport);
  mode = 'unmatched-order-only';
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cxw-counts').getByText('当前挂单 0 · 账户近期委托 1 · 成交 0').waitFor();
  const orderOnlyText = await page.locator('.cx-history').innerText();
  assert.match(orderOnlyText, /1 组成交记录未计入配对成本/);
  assert.doesNotMatch(orderOnlyText, /未配对|历史记录可能不完整|残腿/);
  assert.match(orderOnlyText, /窗口内手续费/);
  assert.match(orderOnlyText, /0\.1 USDT/);
  assert.match(orderOnlyText, /逐笔未返回，以上按委托记录统计/);
  assert.equal(await page.locator('.cx-history table.cx-pairs').count(), 0);
  assert.doesNotMatch(orderOnlyText, /暂无成交记录/);

  // Both batches are complete. Different quote currencies preclude a combined spread and cost.
  mode = 'mixed-quotes';
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cxw-counts').getByText('当前挂单 0 · 账户近期委托 4 · 成交 0').waitFor();
  const mixedText = await page.locator('.cx-history-metrics').innerText();
  assert.match(mixedText, /2 批 · 多标的/);
  assert.match(mixedText, /计价币不同，未汇总加权价差/);
  assert.match(mixedText, /非 USDT 计价，不折算合计成本/);
  assert.doesNotMatch(mixedText, /暂无完整批次|未配对|历史记录可能不完整/);
  assert.equal(await pairRows.filter({ hasText: '+1 USDC' }).count(), 1);
  assert.equal(await pairRows.filter({ hasText: '+1 USDT' }).count(), 1);

  mode = 'split-no-fee';
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cxw-counts').getByText('当前挂单 0 · 账户近期委托 0 · 成交 3').waitFor();
  const splitText = await page.locator('.cx-history').innerText();
  assert.match(splitText, /近期委托最多显示 100 条/);
  assert.match(splitText, /1 组成交记录未计入配对成本。这些记录缺少手续费信息/);

  // Switch to empty-truncated mode (0 KORU rows after 100-row truncation): both tabs show truncation warning
  mode = 'empty-truncated';
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cxw-counts').getByText('当前挂单 0 · 账户近期委托 0 · 成交 0').waitFor();
  const emptyTradeText = await page.locator('.cx-history').innerText();
  assert.match(emptyTradeText, /历史记录可能不完整。近期委托和成交各最多显示 100 条/);
  assert.match(emptyTradeText, /暂无成交记录/);
  await page.getByRole('button', { name: '历史委托', exact: true }).click();
  await page.locator('.cx-history').getByText('暂无委托记录', { exact: true }).waitFor();
  const emptyOrderText = await page.locator('.cx-history').innerText();
  assert.match(emptyOrderText, /近期委托最多显示 100 条，历史记录可能不完整/);
  assert.match(emptyOrderText, /暂无委托记录/);
});

test('CrossEx 全部成交按需加载、多页翻页、筛选、子视图、继续加载与失败保旧，1280 / 390', { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const now = Date.now();
  let batchMode = 'initial';
  let historyCalls = 0;
  const repairedOrders = [
    { venue: 'GATE', id: 'first', side: 'BUY', price: '6.233', fee: '0.174524', at: now - 2000, tif: 'POC',
      text: 'koru-m-11111111-2222-4333-8444-555555555555' },
    { venue: 'BINANCE', id: 'catch-up', side: 'SELL', price: '6.228', fee: '0.21798', at: now,
      text: 'koru-bh-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
  ].map(o => ({ ...o, average: o.price, terminal: true, status: 'FILLED', qty: '200', filled: '200', feeCoin: 'USDT', reduceOnly: false }));
  const repairedTrades = repairedOrders.map(o => ({ venue: o.venue, side: o.side, qty: o.filled, price: o.average,
    at: o.at, id: 'fill-' + o.id, orderId: o.id, fee: o.fee, feeCoin: 'USDT' }));
  const gateTradesPage = page => {
    const start = (page - 1) * 100;
    const total = 620;
    const count = Math.min(100, Math.max(0, total - start));
    return Array.from({ length: count }, (_, i) => ({
      id: `gt-${start + i + 1}`, venue: 'GATE', side: 'BUY', qty: '1', price: '10',
      at: now - (start + i + 1) * 1000, fee: '0.01', feeCoin: 'USDT', role: 'TAKER', orderId: `go-${start + i + 1}`,
    }));
  };
  let service;
  const site = await serve(t, h => {
    const book = openLedger(h.dir, () => {});
    book.update(s => {
      s.activePair = { id: 'bybit-okx-btc', legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'LONG' },
        legB: { venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', side: 'SHORT' }, ratioMode: 'qty', ratio: '1' };
    });
    book.close();
    const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    const insert = db.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (const row of repairedOrders) insert.run(row.text, 'repaired-job', JSON.stringify(row));
    db.close();
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now,
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return {
            at: now, uid: '8899', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: [], openBlocked: null,
          };
        },
        async history() {
          if (batchMode === 'repair') return { orders: repairedOrders, trades: repairedTrades };
          return { orders: [], trades: [], ordersTruncated: true, tradesTruncated: false };
        },
        async historyPage(kind, venue, page, symbol) {
          historyCalls++;
          if (batchMode === 'refresh-err') throw new Error('CrossEx 读取超时或连接异常');
          if (batchMode === 'auth-err') {
            const { ReadFailure } = await import('../../src/crossex/client.ts');
            throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true);
          }
          if (batchMode === 'repair') {
            const rows = (kind === 'orders' ? repairedOrders : repairedTrades).filter(o => o.venue === venue && page === 1);
            if (kind === 'orders' && venue === 'GATE') {
              while (rows.length < 100) {
                const id = 'cancel-' + page + '-' + rows.length;
                rows.push({ ...repairedOrders[0], id, text: id, status: 'CANCELLED', filled: '0', average: null });
              }
            }
            return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: null, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
          }
          if (kind === 'orders' && symbol.endsWith('_BTC_USDC')) {
            const id = '11111111-1111-4111-8111-111111111111';
            const maker = venue === 'BYBIT';
            const price = maker ? '99999' : '100001';
            const order = { venue, symbol, qty: '0.01', filled: '0.01', terminal: true, status: 'FILLED', reduceOnly: false, orderType: 'LIMIT',
              side: maker ? 'BUY' : 'SELL', at: now - (maker ? 400 : 300), price, average: price, id: maker ? '801' : '802',
              tif: maker ? 'POC' : 'IOC', text: maker ? 'cx-m-' + id : 'cx-i-' + id + '-0123456789abcdef' };
            return { rows: [order], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false } };
          }
          if (kind === 'trades' && venue === 'GATE') {
            const rows = gateTradesPage(page);
            return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0, headers: { total: 620, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
          }
          if (kind === 'trades' && venue === 'BINANCE' && page === 1) {
            return {
              rows: [{ id: 'bt-1', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.05', at: now - 500, fee: '0.02', feeCoin: 'USDT', orderId: 'bo-1' }],
              rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
            };
          }
          if (kind === 'orders' && venue === 'GATE' && page === 1) {
            return {
              rows: [{ id: 'go-p', venue: 'GATE', side: 'BUY', qty: '10', price: '10', reduceOnly: false, text: 'koru-11111111-1111-1111-1111-111111111111', status: 'FILLED', terminal: true, filled: '10', average: '10', at: now - 600, fee: '0.02', feeCoin: 'USDT' }],
              rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
            };
          }
          if (kind === 'orders' && venue === 'BINANCE' && page === 1) {
            return {
              rows: [{ id: 'bo-1', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.05', reduceOnly: false, text: 'koru-22222222-2222-2222-2222-222222222222', status: 'FILLED', terminal: true, filled: '10', average: '10.05', at: now - 500, fee: '0.02', feeCoin: 'USDT' }],
              rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
            };
          }
          return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: { total: 0, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
        },
        async setLeverage() {},
        async place() { throw new Error('unused'); },
        async lookup() { return null; },
        async proveMissing() {},
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  await service.command('setup', {
    confirm: true, requestId: 'all-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'all-session');

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  // 该替身同时含 Bybit 任务，账户分页用例切回提供盘口的 KORU 组合。
  await cxDefaultPair(page);
  await page.getByRole('button', { name: '历史委托', exact: true }).click();
  await page.getByRole('button', { name: '成交记录', exact: true }).click();
  assert.equal(historyCalls, 0); // zero /api/crossex/history calls before clicking 全部成交

  await page.getByRole('button', { name: '全部成交', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 11 页').waitFor();
  assert.equal(await page.getByRole('button', { name: '成交记录', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(await page.locator('.cx-history').innerText(), /未配对|残腿/);
  assert.match(await page.locator('.cx-history').innerText(), /本批已达 5 页上限，可继续加载/);

  // 首次读取及单纯翻页都不能覆盖另一个标签页刚设置的条件。
  const allTradesKey = 'tp.filters.crossex.allTrades.v1';
  assert.equal(await page.evaluate(key => localStorage.getItem(key), allTradesKey), null);
  await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ view: 'pairs', venue: 'ALL', pageSize: 20 })), allTradesKey);

  // Pagination: next, last, prev, first
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 2 / 11 页').waitFor();
  await page.getByRole('button', { name: '末页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 11 / 11 页').waitFor();
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 10 / 11 页').waitFor();
  await page.getByRole('button', { name: '首页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 11 页').waitFor();

  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).pageSize, allTradesKey), 20);
  // Page size change
  await page.getByLabel('每页条数').selectOption('100');
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();

  // 应恢复本地的每页条数，重进时从第一页加载。
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 2 / 6 页').waitFor();
  await page.getByRole('button', { name: '成交记录', exact: true }).click();
  await page.getByRole('button', { name: '全部成交', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();
  assert.equal(await page.getByLabel('每页条数').inputValue(), '100');

  // Venue filter
  await page.getByRole('group', { name: '场所筛选' }).getByRole('button', { name: 'Binance', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 1 条 · 第 1 / 1 页').waitFor();
  assert.match(await page.locator('.cx-history').innerText(), /汇总指标覆盖已加载的全部场所/);
  await page.getByRole('group', { name: '场所筛选' }).getByRole('button', { name: '全部', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();

  // Sub-views
  await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /双腿配对明细/ }).click();
  const allPairs = page.locator('.cx-history table.cx-pairs tbody tr');
  await allPairs.filter({ hasText: 'Bybit / OKX' }).waitFor();
  assert.equal(await allPairs.count(), 2);
  const venues = page.getByRole('group', { name: '场所筛选' });
  await venues.getByRole('button', { name: 'Bybit', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 1 条 · 第 1 / 1 页').waitFor();
  assert.match(await allPairs.first().innerText(), /Bybit \/ OKX.*0\.01 BTC.*-0\.02 USDC.*非 USDT 计价/s);
  await venues.getByRole('button', { name: '全部', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 2 条 · 第 1 / 1 页').waitFor();
  // If the new view fails, the last snapshot must retain its own selected view, rows and counts.
  const excluded = page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /未计入配对成本/ });
  await page.route('**/api/crossex/history?view=unmatched*', route => route.fulfill({
    status: 503, json: { error: '历史读取失败' },
  }), { times: 1 });
  await excluded.click();
  await page.locator('.cx-history .callout.error').getByText(/保留上次已加载快照/).waitFor();
  assert.equal(await excluded.getAttribute('aria-pressed'), 'false');
  assert.equal(await allPairs.count(), 2);
  assert.doesNotMatch(await page.locator('.cx-history').innerText(), /没有未计入配对成本的记录/);
  await excluded.click();
  await page.locator('.cx-history table.cx-unmatched tbody tr').first().waitFor();
  assert.match(await page.locator('.cx-unmatched').innerText(), /未能关联完整批次/);
  assert.equal(await page.locator('.cx-history table.cx-unmatched tbody tr').count(), 100);
  await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /逐笔成交明细/ }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();

  // Load more pages 6..7 -> complete
  batchMode = 'more';
  await page.getByRole('button', { name: '继续加载更早记录', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 621 条 · 第 1 / 7 页').waitFor();
  assert.match(await page.locator('.cx-history').innerText(), /全部 10 条流已完整加载.*Bybit/);
  assert.doesNotMatch(await page.locator('.cx-history').innerText(), /未配对|残腿|历史记录尚未完整加载/);

  // 1280 & 390 layout check
  await layout(page, '1280-all-trades');
  await page.setViewportSize(mobile);
  await layout(page, '390-all-trades');

  // Refresh non-auth failure retains previous snapshot + error banner
  await page.setViewportSize(viewport);
  batchMode = 'refresh-err';
  await page.getByRole('button', { name: '刷新最新', exact: true }).click();
  await page.locator('.cx-history').getByText(/保留上次已加载快照/).waitFor();
  await page.locator('.cx-pagination').getByText('共 621 条 · 第 1 / 7 页').waitFor();

  // Refresh from the pairs tab, even when Gate's order stream stops at 500.
  await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /双腿配对明细/ }).click();
  await allPairs.filter({ hasText: 'Bybit / OKX' }).waitFor();
  batchMode = 'repair';
  await page.getByRole('button', { name: '刷新最新', exact: true }).click();
  await allPairs.filter({ hasText: '普通 Maker + FOK 补对冲' }).waitFor();
  assert.equal(await allPairs.count(), 1);
  assert.match(await allPairs.first().innerText(), /Gate \/ Binance.*200 股.*6\.233 \/ 6\.228.*0\.392504 USDT.*1\.3925 USDT/s);
  assert.match(await page.locator('.cx-history').innerText(), /Gate委托（5 页 \/ 500 条/);
  await page.getByRole('button', { name: '未计入配对成本（0）' }).waitFor();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, size.width + '-repaired-pairs');
    if (process.env.TP_CROSSEX_SCREENSHOTS) {
      await page.locator('.cx-history').screenshot({ path: 'output/playwright/repaired-pairs-' + size.width + '.png', caret: 'initial' });
    }
  }
  await page.setViewportSize(viewport);
  await page.getByRole('button', { name: '成交记录', exact: true }).click();
  await allPairs.filter({ hasText: '普通 Maker + FOK 补对冲' }).waitFor();
  await page.getByRole('button', { name: '全部成交', exact: true }).click();
  await allPairs.filter({ hasText: '普通 Maker + FOK 补对冲' }).waitFor();
  assert.equal(await page.getByLabel('每页条数').inputValue(), '100');
  assert.equal(await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /双腿配对明细/ }).getAttribute('aria-pressed'), 'true');

  // Auth error clears snapshot and shows error
  batchMode = 'auth-err';
  await page.getByRole('button', { name: '刷新最新', exact: true }).click();
  await page.locator('.cx-history').getByText(/CrossEx 鉴权失败/).waitFor();
  assert.equal(await page.locator('.cx-pagination').count(), 0);
});

test('CrossEx 开仓完成自动补齐本次成交和费用，无需打开账户记录，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, orders, flags } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'opening');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'opening-setup');
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '1000', slice: '1000', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'opening');
  await send('start', { previewId }, 'opening-start');
  let calls = 0;
  flags.historyPage = async (kind, venue, page, symbol) => {
    calls++;
    const order = orders.find(o => o.venue === venue);
    const gate = venue === 'GATE';
    const rows = Array.from({ length: 125 }, (_, i) => ({
      id: String(i + 1), venue, symbol, orderId: order.id, side: order.side, qty: '8', at: order.at - i,
      price: gate ? '10' : '10.01', fee: gate ? '-0.001' : '0.003', feeCoin: 'USDT',
    }));
    if (gate) rows.unshift(...Array.from({ length: 500 }, (_, i) => ({ ...rows[0], id: 'other' + i, orderId: 'other' })));
    const slice = rows.slice((page - 1) * 100, page * 100);
    return { rows: slice, rawCount: slice.length, foreignVenueCount: 0, nonKoruCount: 0,
      headers: { total: rows.length, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
  };
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await cxTask(page);
  await page.locator('.cx-progress h2').waitFor();
  assert.equal(calls, 0);
  const historyRequests = [];
  page.on('request', request => {
    if (request.url().includes('/api/crossex/history?')) historyRequests.push(request.url());
  });
  await service.tick();
  const costs = page.getByRole('region', { name: '本次开仓成本' });
  const button = name => page.getByRole('button', { name, exact: true });
  await cxTask(page);
  await costs.getByText('逐笔已核对 2 / 2 笔委托').waitFor();
  assert.deepEqual(historyRequests, []);
  assert.equal(await page.locator('.cx-history').count(), 0);
  assert.equal(calls, 9);
  for (const value of ['-10 USDT', '0.25 USDT', '-9.75 USDT', '10 bp']) assert.ok((await costs.innerText()).includes(value), await costs.innerText());
  if (process.env.TP_CROSSEX_SCREENSHOTS) await costs.screenshot({ path: 'output/playwright/crossex-1280-opening-card.png', caret: 'initial' });
  await layout(page, '1280-opening-costs');
  await button('查看 250 笔成交').click();
  assert.equal(await costs.locator('tbody tr').count(), 50);
  await button('本次开仓下一页').click();
  await costs.getByText('第 2 / 5 页').waitFor();
  assert.equal(calls, 9);
  assert.doesNotMatch(await costs.innerText(), /other/);
  await page.setViewportSize(mobile);
  await layout(page, '390-opening-details');
  await button('收起 250 笔成交').click();
  if (process.env.TP_CROSSEX_SCREENSHOTS) await costs.screenshot({ path: 'output/playwright/crossex-390-opening-card.png', caret: 'initial' });
  await layout(page, '390-opening-costs');
  await cxView(page, '总览');
  await button('成交记录').click();
  await button('查看本次开仓成本').click();
  assert.ok(await costs.evaluate(node => node === document.activeElement));
  assert.equal(calls, 9);
});
