import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

function quote(venue, at) {
  const gate = venue === 'GATE', bid = gate ? '9.99' : '10.01', ask = gate ? '10' : '10.02';
  return {
    venue, at, bid, ask, mark: '10', markAt: at, funding: gate ? '0.0001' : '0.0002', nextFunding: at + 600000,
    bids: [[bid, '100000']], asks: [[ask, '100000']], ruleAt: at, capacity: null, capacityAt: at,
    error: null, capacityError: null, rule: {
      min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
      defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: gate ? '25' : '20' }],
    },
  };
}

async function layout(page, label) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label);
  assert.equal(await page.locator('.cx-desk [style]').count(), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) {
    await page.screenshot({ path: 'output/playwright/crossex-' + label + '.png', fullPage: true });
  }
}

test('CrossEx 真实页面与路由，替身账户分批开平、回执恢复、残腿核对和陈旧保护，1280 / 390', async t => {
  const browser = await launchBrowser();
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const leverage = { GATE: '25', BINANCE: '20', OKX: '12' };
  const orders = [];
  let service, stale = false, skipHedge = false;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: { read: async short => ({ gate: quote('GATE', Date.now()), short: quote(short, Date.now() - (stale ? 8000 : 0)) }) },
      clientFactory: (_credentials, _fetch, guard) => ({
        async account() {
          return { at: Date.now(), uid: '31415', available: '100000', equity: '100000',
            leverage: { ...leverage }, positions: { ...positions }, risks: {}, openOrders: [], openBlocked: null };
        },
        async history() {
          return { orders, trades: orders.filter(o => o.filled !== '0').map(o => ({ ...o, qty: o.filled })) };
        },
        async setLeverage(venue, next) { guard(); leverage[venue] = next; },
        async place(intent) {
          guard();
          const id = String(orders.length + 1);
          const filled = skipHedge && intent.venue !== 'GATE' ? '0' : intent.qty;
          positions[intent.venue] = String(Number(positions[intent.venue]) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
          orders.push({ ...intent, id, filled, average: intent.price, at: Date.now(), status: filled === '0' ? 'CANCELED' : 'FILLED', terminal: true });
          return id;
        },
        async lookup(intent) { return orders.find(o => o.text === intent.text); },
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = label => page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const start = async action => {
    await click('预览实盘' + action);
    await click('确认实盘计划');
    await confirm('确认发送实盘委托');
    await page.locator('.cx-progress').getByText('执行中').waitFor();
  };
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());
  await layout(page, '1280');
  await page.setViewportSize(mobile);
  await click('OKX');
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await layout(page, '390');
  await click('Binance');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await click('连接账户');
  await page.getByLabel('Gate API Key').fill('fixture-key');
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并连接');
  await confirm('确认连接');
  await page.getByText('Gate CrossEx · UID 31415').waitFor();
  await page.getByLabel('目标倍数').fill('21');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await page.getByText(/Gate · 21×/).waitFor();
  await click('账户与杠杆');
  await click('按股数');
  await page.getByLabel('每腿总股数', { exact: false }).fill('2000');
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('取消');
  assert.equal(orders.length, 0);
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  assert.equal(await button('确认实盘计划').count(), 0);
  // The server accepts the original but the response is lost. Recovery must only read the receipt.
  let starts = 0;
  await page.route('**/api/trade-requests/v1/write/crossex/start', async route => {
    starts++;
    if (starts > 1) return route.continue();
    const reply = await route.fetch();
    assert.equal(reply.status(), 200);
    await route.abort();
  });
  await start('开仓');
  assert.equal(starts, 1);
  await service.tick();
  await refresh();
  await page.getByText(/已配对 1000 \/ 2000 股/).waitFor();
  await click('暂停');
  await confirm('确认暂停');
  await click('继续执行');
  await confirm('确认继续实盘');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.getByText(/已配对 2000 \/ 2000 股/).waitFor();
  assert.deepEqual(positions, { GATE: '2000', BINANCE: '-2000', OKX: '0' });
  await click('填入平仓计划');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  await service.tick();
  await refresh();
  await page.getByText(/已配对 1000 \/ 2000 股/).waitFor();
  await click('停止任务');
  await confirm('确认停止任务');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  assert.ok(orders.slice(4).every(o => o.reduceOnly));
  assert.equal(positions.GATE, '1000');
  await click('填入平仓计划');
  stale = true;
  await refresh();
  await page.getByText(/盘口缺失或过期/).first().waitFor();
  assert.ok(await button('预览实盘平仓').isDisabled());
  stale = false;
  await refresh();
  await click('单次');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  skipHedge = true;
  await service.tick();
  await refresh();
  await page.getByText(/空头残腿 1000 股/).waitFor();
  assert.equal(positions.BINANCE, '-1000');
  assert.ok(await button('预览实盘平仓').isDisabled());
  await click('已在外部全平');
  await confirm('取消');
  await click('近期成交');
  await layout(page, '390-review');
  assert.equal(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes('fixture-secret')), false);
});
