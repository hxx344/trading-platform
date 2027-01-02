import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HEDGE_DISPUTE } from '../../src/crossex/evidence.ts';
import { pairKey } from '../../src/crossex/pair.ts';
import { mobile, viewport } from './fixture.mjs';
import { cxTask, cxView, desk, expectVenues, layout } from './crossex-fixture.mjs';

for (const pending of [false, true]) test(pending
  ? 'CrossEx MAGMA 只减对冲未入账须按原号确认补记，变更或取消不提交，1280 / 390'
  : 'CrossEx MAGMA 旧平仓争议从任务区按原请求核对拒绝并确认保仓停止，1280 / 390', async t => {
  const { page, orders, site, confirm } = await desk(t);
  const pair = {
    id: 'custom', ratioMode: 'qty', ratio: '1',
    legA: { symbol: 'BYBIT_FUTURE_MAGMA_USDT', venue: 'BYBIT', side: 'LONG' },
    legB: { symbol: 'BINANCE_FUTURE_MAGMA_USDT', venue: 'BINANCE', side: 'SHORT' },
  };
  const items = [pair.legA, pair.legB].map(({ symbol, venue }) =>
    ({ symbol, venue, base: 'MAGMA', quote: 'USDT', supportCross: true }));
  const key = pairKey(pair), jobId = 'magma-close', batch = '00000000-0000-0000-0000-000000000007';
  const stopped = '两腿原单、逐笔成交与实仓已复核，任务已停止，保留归属持仓和原争议记录。本组 ADL 自动只减和自动调仓已关闭，请自行管理剩余仓位';
  const notice = '本组账本两腿配比一致，实仓归属待核。原单成交有争议，请核对逐笔成交。';
  const at = Date.now() - 20_000;
  const fill = { qty: '5', filled: '5', reduceOnly: true, at, terminal: true, status: 'FILLED' };
  const maker = { ...fill, symbol: pair.legA.symbol, venue: 'BYBIT', side: 'SELL', tif: 'POC', id: '71',
    price: '3.8484', average: '3.8484', executedAmount: '19.242', text: 'cx-m-' + batch };
  const hedge = { ...fill, symbol: pair.legB.symbol, venue: 'BINANCE', side: 'BUY', tif: 'IOC', id: '72',
    orderType: 'MARKET', price: '', average: '3.85494', executedAmount: '19.27474', text: 'cx-i-' + batch + '-0123456789abcdef' };
  const plan = { pair, action: 'close', short: 'BINANCE', mode: 'maker', makerLeg: 'A', hedgeOrderType: 'market',
    qty: '172', slice: '5', intervalSec: 1, spreadBps: '0', slippageBps: '10', capital: '100000',
    gateLeverage: '20', shortLeverage: '20', feeBps: '7.5', dividend: '0' };
  let bindingVersion, sessionScope, blocked = true, done = false, pendingId = hedge.id;
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  // 按旧账本加载后的页面投影模拟，无实盘逐笔。停止成功只换任务状态，归属和成交记录原样保留。
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    ({ bindingVersion, sessionScope } = s);
    s.ownedPair = pair;
    s.revision = done ? 73 : 72;
    s.ownedBySymbol = { [maker.symbol]: '137', [hedge.symbol]: '-137' };
    s.account.positionsBySymbol = { ...s.ownedBySymbol };
    s.notice = done ? '上次核对时实仓与账本一致' : notice;
    s.job = { id: jobId, plan, done: '35', batches: 7, startOwned: '172', pending: null, lastOrders: [hedge, maker],
      status: done ? 'stopped' : 'review', createdAt: at - 60_000, updatedAt: at, validUntil: at + 3600_000,
      message: done ? stopped : '重启后未能结清，请核对委托和残腿' };
    if (!done) {
      s.reviewBatch = blocked ? 'unsettled' : 'precision';
      if (blocked) s.reviewBlock = 'conflict';
      s.job.genericRepair = { batch, pair: key, first: maker, beforeA: '142', beforeB: '-142', beforeDone: '30',
        maxA: '5', maxB: '5', target: '5', hedged: '5', reduced: '0', reductions: 0, priorReductions: 0 };
      if (pending) {
        s.ownedBySymbol[hedge.symbol] = '-142';
        s.pendingConflict = s.pendingPositive = true;
        s.pendingId = pendingId;
        s.pendingFill = '5';
        s.job.pending = { ...hedge };
        s.job.lastOrders = [maker];
        s.job.genericRepair.hedged = '0';
        if (!blocked) s.reviewBatch = 'pending-close';
      }
    }
    s.portfolio.pairs = [{ key, pair, job: s.job, revision: s.revision, saved: true, ownedA: '137', ownedB: '-137',
      pending: !done, residual: false, adl: false, rebalance: false, reservedUsd: '0', exposureUsd: '1055',
      pnlUsd: null, spreadBps: null, at: s.now, notice: s.notice }];
    await route.fulfill({ json: s });
  });
  const writes = [], reads = [];
  await page.route('**/api/trade-requests/v1/write/crossex/control', async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    if (body.action === 'reconcile') {
      return route.fulfill({ status: 409, json: { code: 'precondition_failed', message: HEDGE_DISPUTE } });
    }
    done = body.action === 'stop';
    await route.fulfill({ json: { message: stopped, jobId } });
  });
  await page.route('**/api/trade-requests/v1/status?*', async route => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    reads.push(query);
    await route.fulfill({ json: { ...query, version: 1, state: 'rejected', code: 'precondition_failed' } });
  });
  await page.goto(site.origin + '/#/crossex/' + maker.symbol + '/' + hedge.symbol);
  await expectVenues(page, 'Bybit', 'Binance');
  const task = page.locator('.cx-progress'), dialog = page.getByRole('dialog');
  const stop = task.getByRole('button', { name: pending ? '核实补记并停止' : '核实归属并停止', exact: true });
  await cxTask(page);
  await task.getByText(/已有明确反证.*导出两腿原单/).waitFor();
  assert.equal(await stop.count(), 0);
  blocked = false;
  await page.reload();
  await cxTask(page);
  if (pending) {
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await cxView(page, '任务');
      await cxTask(page);
      await task.getByText(/首腿已入账，只减对冲仍待核/).waitFor();
      await task.getByText(/已见成交 5 MAGMA/).waitFor();
      await layout(page, size.width + '-pending-magma');
      await stop.click();
      assert.match(await dialog.innerText(), /仅补记已成交的只减对冲 Binance 买入 5 MAGMA[\s\S]*cx-i-.*订单号 72[\s\S]*不会下单、撤单或平仓/);
      await layout(page, size.width + '-pending-confirm');
      if (size === viewport) {
        await confirm('取消');
        await stop.click();
        await dialog.getByText(/原号 cx-i-.*订单号 72/).waitFor();
        pendingId = '73';
        await confirm('确认核实补记并停止');
        await page.getByText(/已变化|已更新|已改变|重新确认/).first().waitFor();
        assert.equal(writes.length, 0);
        pendingId = hedge.id;
        await page.reload();
      }
    }
    await confirm('确认核实补记并停止');
    await task.getByText(stopped, { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { requestId: writes[0].requestId, sessionScope, portfolioKey: key, confirm: true,
      action: 'stop', revision: 72, bindingVersion, jobId, pendingText: hedge.text, pendingId: hedge.id });
    assert.deepEqual(orders, []);
    return;
  }
  await task.getByText(/旧记录可能缺少冲突来源/).waitFor();
  await task.getByRole('button', { name: '核对订单与持仓', exact: true }).click();
  await confirm('确认核对订单与持仓');
  await page.getByText(/已被拒绝，未派发.*对冲原号迟到回报与结算记录冲突.*核实归属并停止/).first().waitFor();
  assert.deepEqual(writes.map(b => b.action), ['reconcile']);
  assert.ok(reads.some(r => r.requestId === writes[0].requestId && r.domain === 'crossex' && r.operation === 'control'));
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxView(page, '任务');
    const details = page.locator('.cxw-task-details');
    if (await details.getAttribute('open') != null) await details.locator(':scope > summary').click();
    await page.getByRole('button', { name: /原单争议，可核实归属并停止/ }).click();
    await task.getByText(/旧记录可能缺少冲突来源/).waitFor();
    assert.equal(await task.getByRole('progressbar').getAttribute('aria-valuetext'), '20.34%');
    await task.getByText('实际敞口待核', { exact: true }).waitFor();
    assert.ok(await page.getByText(notice, { exact: true }).count() > 0);
    assert.equal(await page.getByText(/实仓与账本一致（存在残腿）/).count(), 0);
    assert.ok(await task.evaluate(el => el.scrollWidth <= el.clientWidth));
    await layout(page, size.width + '-magma-review');
    await stop.click();
    assert.match(await dialog.innerText(), /旧记录可能缺少冲突来源[\s\S]*3 秒.*永久停止.*保留现有仓位和争议记录.*不会下单、撤单或平仓[\s\S]*不再续批.*ADL 自动只减和自动调仓将关闭/);
    await layout(page, size.width + '-magma-confirm');
    if (size === viewport) await confirm('取消');
  }
  assert.equal(writes.length, 1);
  await confirm('确认核实归属并停止');
  await task.getByText(stopped, { exact: true }).waitFor();
  assert.equal(writes.length, 2);
  const { requestId } = writes[1];
  assert.ok(requestId && requestId !== writes[0].requestId);
  assert.deepEqual(writes[1], { requestId, sessionScope, portfolioKey: key, confirm: true, action: 'stop',
    revision: 72, bindingVersion, jobId });
  await cxTask(page);
  await task.getByText('已停止', { exact: true }).waitFor();
  assert.equal(await stop.count(), 0);
  assert.deepEqual(orders, []);
});
