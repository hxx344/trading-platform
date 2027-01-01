import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { hidden, lateReply, mobile, viewport } from './fixture.mjs';
import { desk, cxTask, cxDepth, cxView, cxCompare, cxDismiss, layout } from './crossex-fixture.mjs';

const [binance, okx, ewy] = PAIR_PRESETS;

test('CrossEx 共享 Gate 的两组计划独立启动和暂停，全部停发与急停经原路由生效', { timeout: 30000 }, async t => {
  const { page, panel, button, confirm, open, service, orders } = await desk(t);
  const rows = panel.locator('tbody tr');
  const row = pair => panel.locator('tbody tr[data-pair="' + pairKey(pair) + '"]');
  const progress = page.locator('.cx-progress');
  const start = async qty => {
    await button('按股数').click();
    await page.getByLabel('每腿总股数').fill(qty);
    await page.getByLabel('每批上限').fill('2');
    await button('预览实盘开仓').click();
    await button('确认实盘计划').click();
    await confirm('确认发送实盘委托');
    await cxTask(page);
    await progress.getByText('执行中', { exact: true }).waitFor();
  };
  await open();
  await start('6');
  await cxView(page, '委托');
  await button('OKX').click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await start('10');
  await cxCompare(page);
  assert.equal(await rows.count(), 2);
  await row(binance).getByText(/配对 0 \/ 6 股/).waitFor();
  await row(okx).getByText(/配对 0 \/ 10 股/).waitFor();
  await row(binance).getByRole('button', { name: '切换', exact: true }).click();
  await cxTask(page);
  await progress.getByText(/已配对 0 \/ 6 股/).waitFor();
  await cxCompare(page);
  await button('暂停本组').click();
  await confirm('确认暂停');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await row(binance).getByText('开仓 · 已暂停').waitFor();
  await row(okx).getByText('开仓 · 执行中').waitFor();
  await panel.getByRole('button', { name: '暂停全部开仓', exact: true }).click();
  await confirm('确认暂停全部开仓');
  await page.locator('.cxw-drawer').waitFor({state:'hidden'});
  await cxCompare(page);
  await row(okx).getByText('开仓 · 已暂停').waitFor();
  await panel.getByRole('button', { name: '全部急停', exact: true }).click();
  await confirm('确认全部急停');
  await cxTask(page);
  await progress.getByText('已停止', { exact: true }).waitFor();
  await cxCompare(page);
  await panel.getByText(/暂无当前组合/).waitFor();
  assert.equal(await rows.count(), 0);
  await cxDismiss(page);
  await button('历史组合').click();
  const past = page.getByRole('region', { name: '历史组合' });
  await past.getByRole('button', { name: /OKX/ }).click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await cxTask(page);
  await progress.getByText('已停止', { exact: true }).waitFor();
  const jobs = (await service.state('BINANCE')).portfolio.pairs.map(row => row.job);
  assert.equal(new Set(jobs.map(job => job.id)).size, 2);
  assert.ok(jobs.every(job => job.status === 'stopped' && !job.autoResume));
  assert.deepEqual(orders, []);
});

test('CrossEx 当前组合只显示在途进度，空仓终态转历史，筛选、切组和待核不丢失，1280 / 390', { timeout: 30000 }, async t => {
  const { page, panel, button, open, orders } = await desk(t);
  const leg = (venue, base, side) => ({ venue, symbol: venue + '_FUTURE_' + base + '_USDT', side });
  const pair = (a, b, base) => ({ legA: leg(a, base, 'LONG'), legB: leg(b, base, 'SHORT'), ratioMode: 'qty', ratio: '1' });
  const power = pair('GATE', 'BINANCE', 'POWER');
  const pepe = { ...pair('BINANCE', 'OKX', 'PEPE'), legA: leg('BINANCE', '1000PEPE', 'LONG'), ratio: '1000' };
  const magma = pair('BYBIT', 'BINANCE', 'MAGMA');
  let finished = false;
  const writes = [];
  page.on('request', req => { if (req.url().includes('/write/crossex/')) writes.push(req.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    function row(p, status, patch = {}) {
      const plan = { pair: p, short: 'BINANCE', action: status === 'completed' ? 'close' : 'open', qty: '900', slice: '10', intervalSec: 60,
        capital: '100000', gateLeverage: '25', shortLeverage: '20', spreadBps: '80', slippageBps: '10', feeBps: '7.5', dividend: '0' };
      const job = { id: 'test-' + p.legA.symbol, status, message: '替身任务', pending: null, done: status === 'completed' ? '900' : '10',
        batches: 1, nextAt: null, createdAt: now - 20000, updatedAt: now, validUntil: now + 60000, lastOrders: [], plan };
      return { pair: p, key: pairKey(p), saved: false, revision: 5, job, ownedA: '0', ownedB: '0', reservedUsd: '0',
        exposureUsd: '0', pnlUsd: '0', pending: false, residual: false, adl: false, rebalance: false,
        at: now, spreadBps: '12.6', notice: null, ...patch };
    }
    const pairs = [
      row(power, 'completed'),
      row(pepe, 'stopped', { ownedA: '2000000', ownedB: '-2000000000', exposureUsd: '14947.42', pnlUsd: '-0.59',
        realizedByCoin: { USDT: '-2' }, feesByCoin: { USDT: '0.57' }, spreadBps: '0.54', holding: { at: s.account.at, fundingUsd: '0.0772' } }),
      row(magma, 'paused', { ownedA: '172', ownedB: '-172', exposureUsd: '1160.05', pnlUsd: '-0.74', spreadBps: '17.33' }),
      row(ewy, 'completed', { residual: true, ownedB: '0.001', notice: '剩余单腿待核' }),
      row(binance, finished ? 'completed' : 'running', { saved: true }),
      row(okx, 'stopped', { saved: true }),
    ];
    s.activePair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    s.portfolio = { ...s.portfolio, pairs };
    s.job = pairs.find(r => r.key === pairKey(s.activePair))?.job ?? null;
    await route.fulfill({ json: s });
  });
  await open();
  await cxCompare(page);
  const list = panel.locator('.cx-portfolio-list');
  const rows = list.locator('tbody tr');
  const filters = list.getByRole('group', { name: '筛选组合' });
  const filter = name => filters.getByRole('button', { name, exact: true });
  await filter('当前 4').waitFor();
  assert.equal(await rows.count(), 4);
  assert.equal(await rows.getByRole('progressbar').count(), 2);
  assert.doesNotMatch(await list.innerText(), /POWER|已完成|已停止|100%/);
  const held = rows.filter({ hasText: '1000PEPE' });
  await held.getByText('持仓中').waitFor();
  await held.getByRole('button', { name: '加仓' }).waitFor();
  await held.getByRole('button', { name: /平仓/ }).waitFor();
  await held.getByText(/2,000,000 \/ -2,000,000,000/).waitFor();
  await rows.getByText('开仓 · 已暂停').waitFor();
  await rows.getByText('剩余单腿待核').waitFor();
  for (const size of [{ width: 2394, height: 1080 }, viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, 'current-' + size.width);
    assert.ok(await list.evaluate(el => [...el.querySelectorAll('table, th, td')].every(cell => cell.scrollWidth <= cell.clientWidth + 1)));
    assert.ok(await held.locator('.cx-portfolio-action').evaluate(cell =>
      new Set([...cell.querySelectorAll('button')].map(button => button.offsetTop)).size === 1));
    if (process.env.TP_CROSSEX_SCREENSHOTS) await list.screenshot({ path: 'output/playwright/crossex-current-list-' + size.width + '.png', caret: 'initial' });
  }
  await filter('有仓 3').click();
  const search = list.getByRole('searchbox');
  await search.fill('pepe');
  assert.equal(await rows.count(), 1);
  await search.fill('bybit');
  await rows.getByText('开仓 · 已暂停').waitFor();
  await search.fill('power');
  await button('清除筛选').click();
  await filter('需关注 1').click();
  await rows.getByText('剩余单腿待核').waitFor();
  assert.equal(await rows.count(), 1);
  await filter('运行中 1').click();
  await rows.getByText('开仓 · 执行中').waitFor();
  finished = true;
  await page.locator('.cxw-drawer').getByRole('button', { name: '刷新' }).click();
  await filter('运行中 0').waitFor();
  assert.equal(await rows.count(), 0);
  await filter('当前 3').click();
  assert.equal(await rows.getByRole('progressbar').count(), 1);
  await cxDismiss(page);
  await cxView(page, '总览');
  await button('收益明细').click();
  assert.equal(await page.locator('.cx-progress').isVisible(), false);
  await cxCompare(page);
  assert.ok(await button('移除组合').isEnabled());
  await rows.filter({ hasText: '剩余单腿待核' }).getByRole('button', { name: '切换', exact: true }).click();
  await cxTask(page);
  await page.locator('.cx-progress h2 strong').filter({ hasText: 'EWY' }).waitFor();
  assert.ok(await page.locator('.cx-progress').isVisible());
  await button('切换组合').click();
  await button('历史组合').click();
  const history = page.getByRole('region', { name: '历史组合' });
  await history.getByRole('button', { name: /POWER/ }).waitFor();
  await layout(page, 'past-390');
  await history.getByRole('button', { name: /OKX/ }).click();
  await page.locator('.cxw-title').getByText(/OKX/).waitFor();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  await cxCompare(page);
  assert.equal(await rows.count(), 3);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 多组合状态与草稿隔离、迟到回包、逐组控制、全部停发与急停，1280 / 390', { timeout: 40000 }, async t => {
  const { page, panel, button, confirm, open, orders } = await desk(t);
  const row = pair => panel.locator('tbody tr[data-pair="' + pairKey(pair) + '"]');
  const select = async pair => { await cxCompare(page); await row(pair).getByRole('button', { name: '切换', exact: true }).click(); };
  const writes = [];
  let version = 4;
  const delayed = Promise.withResolvers();
  let delayOkx = true;
  await page.route('**/api/crossex/state?*', async route => {
    const pair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    const state = await (await route.fetch()).json();
    const now = state.now;
    const job = {
      id: 'portfolio-bn', status: 'running', message: '正在等待第一组价差', pending: null,
      done: '2', batches: 1, nextAt: now + 20000, createdAt: now - 10000, updatedAt: now,
      validUntil: now + 3600000, lastOrders: [],
      plan: { pair: binance, short: 'BINANCE', action: 'open', qty: '8', slice: '2', intervalSec: 60,
        capital: '100000', gateLeverage: '25', shortLeverage: '20', spreadBps: '80', slippageBps: '10', feeBps: '7.5', dividend: '0' },
    };
    const idle = {
      saved: true, revision: state.revision, job: null, ownedA: '0', ownedB: '0', reservedUsd: '0', exposureUsd: '0', pnlUsd: '0',
      adl: false, rebalance: false, pending: false, residual: false, spreadBps: '25', at: now, notice: null,
    };
    const pairs = [
      { ...idle, pair: binance, key: pairKey(binance), job, ownedA: '2', ownedB: '-2', reservedUsd: '15', exposureUsd: '40', pnlUsd: '1.25' },
      { ...idle, pair: okx, key: pairKey(okx), at: now - 7000, spreadBps: '9999' },
      { ...idle, pair: ewy, key: pairKey(ewy), pending: true, residual: true, ownedA: '-1', exposureUsd: null,
        pnlUsd: null, at: null, spreadBps: null, notice: '需核对此组对冲委托' },
    ];
    state.portfolio = { version, limits: { concurrency: version, maxTotalUsd: '20000', maxPairUsd: '0' },
      reservedUsd: '15', exposureUsd: null, pairs };
    state.activePair = pair;
    state.historyLoaded = true;
    if (pairKey(pair) === pairKey(binance)) {
      state.job = job;
      state.ownedPair = pair;
      state.owned = state.account.positions = { GATE: '2', BINANCE: '-2', OKX: '0' };
      state.ownedBySymbol = state.account.positionsBySymbol = { [binance.legA.symbol]: '2', [binance.legB.symbol]: '-2' };
    }
    if (delayOkx && pairKey(pair) === pairKey(okx)) {
      delayOkx = false;
      delayed.resolve({ route, state });
      return;
    }
    await route.fulfill({ json: state });
  });
  await page.route('**/api/trade-requests/v1/write/crossex/*', async route => {
    const body = route.request().postDataJSON();
    writes.push({ op: new URL(route.request().url()).pathname.split('/').at(-1), ...body });
    await route.fulfill({ json: { message: '已确认替身操作 ' + (body.action ?? 'start') } });
  });
  await open();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('正在等待第一组价差').waitFor();
  await cxCompare(page);
  await row(binance).getByText(/25%/).waitFor();
  await row(okx).getByText('待刷新').waitFor();
  await row(ewy).getByText(/未决 · 残腿/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /9,999|9999/);
  assert.ok(await button('移除组合').isDisabled());
  assert.ok(await row(okx).getByRole('button', { name: '切换', exact: true }).isEnabled());
  await layout(page, 'portfolio-1280');
  await page.setViewportSize(mobile);
  await layout(page, 'portfolio-390');
  assert.ok(await panel.locator('table').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await row(binance).locator('.cx-portfolio-name button').evaluate(el => el.clientWidth >= 200 && el.clientHeight <= 90));
  assert.ok(await row(binance).evaluate(el => el.clientHeight < 340));
  await cxDismiss(page);
  await cxView(page, '委托');
  const amount = page.getByLabel('每腿参考金额');
  await amount.fill('1100');
  await select(okx);
  const slow = await delayed.promise;
  assert.equal(await page.locator('.cx-progress').count(), 0);
  await cxView(page, '委托');
  assert.ok(await button('预览实盘开仓').isDisabled());
  await select(binance);
  await cxTask(page);
  await page.locator('.cx-progress').getByText('正在等待第一组价差').waitFor();
  await lateReply(slow.route, slow.state);
  await cxView(page, '委托');
  assert.equal(await amount.inputValue(), '1100');
  await select(okx);
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.equal(await amount.inputValue(), '');
  await amount.fill('2200');
  await button('单次').click();
  const preview = page.waitForRequest('**/api/crossex/preview');
  await button('预览实盘开仓').click();
  assert.equal(pairKey((await preview).postDataJSON().plan.pair), pairKey(okx));
  await page.locator('.cx-ticket .cx-preview').waitFor();
  await select(binance);
  await cxTask(page);
  await page.locator('.cx-progress').getByText('正在等待第一组价差').waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await cxView(page, '委托');
  assert.equal(await amount.inputValue(), '1100');
  await cxCompare(page);
  await button('暂停本组').click();
  await confirm('确认暂停');
  await page.getByText('已确认替身操作 pause', { exact: true }).waitFor();
  assert.equal(writes[0].portfolioKey, pairKey(binance));
  assert.equal(writes[0].jobId, 'portfolio-bn');
  await select(okx);
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.equal(await amount.inputValue(), '2200');
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await button('预览实盘开仓').click();
  await button('确认实盘计划').click();
  await confirm('确认发送实盘委托');
  await page.getByText('已确认替身操作 start').waitFor();
  assert.equal(writes[1].portfolioKey, pairKey(okx));
  await cxCompare(page);
  await button('暂停全部开仓').click();
  await page.getByRole('dialog').getByText(/平仓计划和自动调仓设置不变/).waitFor();
  version++;
  await panel.getByText('5 组', { exact: true }).waitFor();
  await confirm('确认暂停全部开仓');
  await page.getByText(/停发目标已变化/).waitFor();
  assert.equal(writes.length, 2);
  await cxCompare(page);
  await button('暂停全部开仓').click();
  await confirm('确认暂停全部开仓');
  await page.getByText('已确认替身操作 pause-opens').waitFor();
  await cxCompare(page);
  await button('全部急停').click();
  await page.getByRole('dialog').getByText(/关闭自动调仓和 ADL 自动只减/).waitFor();
  await confirm('确认全部急停');
  await page.getByText('已确认替身操作 halt').waitFor();
  assert.deepEqual(writes.map(w => w.op), ['control', 'start', 'portfolio', 'portfolio']);
  assert.deepEqual(writes.slice(2).map(w => [w.action, w.version]), [['pause-opens', 5], ['halt', 5]]);
  assert.equal(new Set(writes.map(w => w.requestId)).size, writes.length);
  assert.deepEqual(orders, []);
});

test('CrossEx 三栏工作台双腿价格联动，终态只留持仓和风险，历史可查，1280 / 390', { timeout: 60000 }, async t => {
  const { page, books, openWorkbench, orders, confirm } = await desk(t);
  const leg = (venue, base, side) => ({ venue, symbol: venue + '_FUTURE_' + base + '_USDT', side });
  const pair = (a, b, base) => ({ legA: leg(a, base, 'LONG'), legB: leg(b, base, 'SHORT'), ratioMode: 'qty', ratio: '1' });
  const magma = pair('BYBIT', 'BINANCE', 'MAGMA');
  const pepe = { ...pair('BINANCE', 'OKX', 'PEPE'), legA: leg('BINANCE', '1000PEPE', 'LONG'), ratio: '1000' };
  const sol = pair('GATE', 'BYBIT', 'SOL'), eth = pair('OKX', 'BINANCE', 'ETH');
  const power = pair('GATE', 'BINANCE', 'POWER');
  const writes = [];
  let complete = false, truncated = false;
  page.on('request', r => { if (r.url().includes('/write/crossex/')) writes.push(r.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    const row = (p, status, spreadBps, ownedA = '0', ownedB = '0') => ({
      pair: p, key: pairKey(p), saved: false, revision: 5, ownedA, ownedB, reservedUsd: '0', spreadBps, at: now,
      entryBasis: p === magma && !truncated ? { avgPriceA: '3.36', avgPriceB: '3.3684', spreadBps: '25' } : undefined,
      ...(p === magma && truncated && { entryBasis: null, entryBasisUnavailableReason: 'history-truncated',
        entryCostReference: { avgPriceA: '3.15', avgPriceB: '3.15441', spreadBps: '14', costAt: s.account.at - 1000 } }),
      exposureUsd: '1160.05', pnlUsd: '-0.74', holding: { at: s.account.at, fundingUsd: '3.0966' },
      residual: p === eth, adl: false, rebalance: false, pending: false, notice: null,
      job: { id: 'demo-' + p.legA.symbol, status, message: '', pending: null, startOwned: '162',
        done: status === 'completed' ? '900' : '10', batches: 1, nextAt: null, createdAt: now - 20000,
        updatedAt: now, validUntil: now + 60000, lastOrders: [],
        plan: { pair: p, short: 'BINANCE', action: 'open', qty: '900', slice: '10', mode: 'maker', intervalSec: 30,
          capital: '50000', gateLeverage: '5', shortLeverage: '5', spreadBps: '15', slippageBps: '10', feeBps: '7.5', dividend: '0' } },
    });
    const pairs = [
      row(power, 'completed', '12.6'), row(magma, complete ? 'completed' : 'paused', '17.33', '172', '-172'),
      row(pepe, 'stopped', '0.54', '2000000', '-2000000000'), row(sol, 'running', '4.86'),
      row(eth, 'completed', '2.16', '1'), row(okx, 'stopped', '1'),
    ];
    s.activePair = JSON.parse(new URL(route.request().url()).searchParams.get('pair'));
    s.portfolio = { ...s.portfolio, pairs, reservedUsd: '320' };
    const chosen = pairs.find(r => r.key === pairKey(s.activePair));
    s.job = chosen?.job ?? null;
    s.account.equity = '50000';
    s.account.available = '36820.20';
    if (chosen) {
      const { legA: a, legB: b } = chosen.pair;
      s.ownedPair = chosen.pair;
      s.revision = chosen.revision;
      s.ownedBySymbol = s.account.positionsBySymbol = { [a.symbol]: chosen.ownedA, [b.symbol]: chosen.ownedB };
      s.account.positionDetailsBySymbol = {
        [a.symbol]: { qty: chosen.ownedA, notional: truncated ? '618.9764' : '580.10', unrealizedPnl: truncated ? '77.1764' : '1.24' },
        [b.symbol]: { qty: chosen.ownedB, notional: truncated ? '618.16972' : '579.95', unrealizedPnl: truncated ? '-75.6112' : '-1.98' },
      };
      for (const [quote, leg, price] of [[s.market.gate, a, '3.37000'], [s.market.short, b, '3.37584']]) {
        const mark = truncated ? (leg === a ? '3.5987' : '3.59401') : price;
        Object.assign(quote, { venue: leg.venue, symbol: leg.symbol, bid: price, ask: price, error: null,
          bids: [[price, '10000']], asks: [[price, '10000']], mark, at: now, markAt: now });
      }
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const button = name => board.getByRole('button', { name, exact: true });
  const chart = board.locator('.cxw-chart');
  const legend = chart.locator('.cxh-legend');
  const items = board.locator('.cxw-summary');
  const getShot = async label => {
    await layout(page, label);
    if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/cx-' + label + '.png', caret: 'initial' });
  };
  const reads = [];
  page.on('request', r => { if (r.url().includes('/price-history')) reads.push(new URL(r.url())); });
  const ready = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('MAGMA') && r.ok());
  await Promise.all([openWorkbench(), ready]);
  await legend.getByText(/Bybit 多/).waitFor();
  await board.locator('.cxw-spread').getByText('+17.33 bp').waitFor();
  await board.locator('.cxw-entry').getByText('+25 bp').waitFor();
  const positions = board.locator('.cxw-positions');
  const spreads = positions.locator('.cxw-position-spreads');
  const averages = positions.locator('tbody td:nth-child(4)');
  assert.deepEqual(await averages.allTextContents(), ['3.36', '3.3684']);
  assert.deepEqual(await spreads.locator('dt').allTextContents(), ['开仓价差', '当前价差']);
  assert.deepEqual(await spreads.locator('dd').allTextContents(), ['+25 bp', '+17.33 bp']);
  assert.equal(await items.count(), 4);
  assert.doesNotMatch(await board.innerText(), /POWER|已完成|已停止|100%/);
  await board.locator('.cxw-title').getByText('两腿已配平').waitFor();
  await board.getByText('+3.0966 USD').waitFor();
  await board.getByText('10 / 900 MAGMA', { exact: true }).waitFor();
  for (const series of ['long', 'short', 'spread']) {
    const path = await chart.locator('g[data-series="' + series + '"] path').first().getAttribute('d');
    assert.match(path, /L/);
  }
  assert.ok(reads.every(url => url.pathname === '/api/crossex/price-history'));
  assert.equal(reads.at(-1).searchParams.get('minutes'), '60');
  const history = await legend.innerText();
  const send = (shift, skew = 0) => {
    const at = Date.now() + shift;
    const book = (price, time) => ({ at: time, bids: [[price, '10000']], asks: [[price, '10000']] });
    books.push('BINANCE', { now: at, rpi: null, gate: book('3.38', at), hedge: book('3.39', at - skew) },
      { legASymbol: magma.legA.symbol, legBSymbol: magma.legB.symbol });
  };
  send(100, 2500);
  await board.locator('.cxw-spread').first().getByText('—').waitFor();
  send(300);
  await board.locator('.cxw-spread').getByText('+29.59 bp').waitFor();
  assert.equal(await legend.innerText(), history);
  const search = board.getByRole('searchbox');
  await search.fill('eth');
  assert.equal(await items.count(), 1);
  assert.match(await board.locator('.cxw-title').innerText(), /MAGMA/);
  await search.fill('');
  await getShot('task-1280');
  await button('委托').click();
  const input = board.locator('.cx-ticket input[placeholder="输入金额"]').first();
  await input.fill('100');
  await button('风险').click();
  await getShot('risk-1280');
  await button('委托').click();
  assert.equal(await input.inputValue(), '100');
  await input.fill('');
  await button('收益明细').click();
  await board.locator('.cx-earnings').waitFor();
  await getShot('income-1280');
  await button('返回价格与价差').click();
  await legend.waitFor();
  for (const key of ['当前挂单', '历史委托', '成交记录', '资金费账单', '双腿持仓']) {
    await board.getByRole('navigation', { name: '持仓与账单' }).getByText(key).click();
    if (key === '成交记录') {
      await button('本组合约').click();
      await board.getByText(/包含共享合约的其他组合/).waitFor();
      await button('账户记录').click();
    }
    assert.ok(await board.locator('.cxw-title').isVisible());
    assert.ok(await chart.isVisible());
  }
  await button('15分').click();
  await legend.waitFor();
  assert.equal(reads.at(-1).searchParams.get('minutes'), '15');
  await button('1小时').click();
  await legend.waitFor();
  truncated = true;
  await button('刷新').click();
  await spreads.getByText('成本参考').waitFor();
  await board.locator('.cxw-entry').getByText('开仓参考').waitFor();
  await button('收益明细').click();
  await board.locator('.cx-entry-basis').getByText('开仓价差参考').waitFor();
  await board.locator('.cx-entry-basis').getByText('+14 bp').waitFor();
  await button('返回价格与价差').click();
  for (const size of [{ width: 1680, height: 1080 }, viewport, mobile]) {
    await page.setViewportSize(size);
    await page.locator('.cx-workbench[data-compact="' + (size === mobile) + '"]').waitFor();
    if (size === mobile) await button('总览').click();
    await legend.waitFor();
    await spreads.getByText('-13.03 bp').waitFor();
    assert.deepEqual(await spreads.locator('dd').allTextContents(), ['+14 bp', '-13.03 bp']);
    assert.deepEqual(await averages.allTextContents(), ['3.15', '3.15441']);
    assert.deepEqual(await positions.locator('tbody td:nth-child(5)').allTextContents(), ['3.5987', '3.59401']);
    assert.match(await positions.innerText(), /成交记录不全，均价按本组持仓成本计算/);
    await getShot('workbench-' + size.width);
    await positions.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    if (size === mobile) {
      const bounds = await positions.boundingBox();
      assert.ok(bounds.y + bounds.height <= (await board.locator('.cxw-bottom').boundingBox()).y);
    }
    if (process.env.TP_CROSSEX_SCREENSHOTS) {
      await positions.screenshot({ path: 'output/playwright/positions-' + size.width + '.png', caret: 'initial' });
    }
    await cxCompare(page);
    await board.locator('.cx-portfolio-table').waitFor();
    await getShot('compare-' + size.width);
    await cxDismiss(page);
    await legend.waitFor();
  }
  truncated = false;
  await spreads.getByText('成交加权').waitFor();
  assert.deepEqual(await averages.allTextContents(), ['3.36', '3.3684']);
  await button('放大图表').click();
  await page.setViewportSize({ width: 844, height: 390 });
  await button('放大时间轴').click();
  await getShot('landscape');
  await button('关闭放大图表').click();
  await page.setViewportSize(mobile);
  await button('切换组合').click();
  await search.fill('bybit');
  await getShot('drawer-390');
  await button('关闭面板').click();
  await button('委托').click();
  await getShot('trade-390');
  assert.ok((await board.locator('.cx-ticket').boundingBox()).y < 420);
  assert.equal(await chart.count(), 0);
  await button('风险').click();
  await getShot('risk-390');
  await button('任务').click();
  await getShot('task-390');
  await page.setViewportSize(viewport);
  await page.locator('.cx-workbench[data-compact=false]').waitFor();
  assert.equal(await search.inputValue(), 'bybit');
  await search.fill('');
  await button('全部急停').click();
  await confirm('取消');
  await button('停止任务').click();
  await confirm('取消');
  complete = true;
  await button('刷新').click();
  await board.locator('.cxw-list').getByText('持仓中').first().waitFor();
  await board.locator('.cxw-active').waitFor({ state: 'detached' });
  assert.equal(await board.getByRole('progressbar').count(), 0);
  assert.doesNotMatch(await board.innerText(), /已完成|已停止|100%/);
  await items.filter({ hasText: 'ETH' }).click();
  await board.locator('.cxw-attention').filter({ hasText: /残腿/ }).waitFor();
  await button('历史组合').click();
  await board.getByRole('button', { name: /POWER/ }).waitFor();
  await button('当前组合').click();
  await button('新建组合').click();
  await board.locator('.cx-custom-panel').waitFor();
  await button('取消').click();
  await button('设置').click();
  await board.locator('.cx-setup').waitFor();
  await board.getByRole('dialog').getByRole('button', { name: '组合管理' }).click();
  await board.locator('.cx-portfolio').getByRole('button', { name: '组合限额' }).click();
  await getShot('settings-1280');
  await button('关闭面板').click();
  await search.fill('ETH');
  assert.equal(await page.locator('.cx-route,.cx-detail-panels').count(), 0);
  assert.equal(await button('详细面板').count(), 0);
  await cxCompare(page);
  await cxDismiss(page);
  await board.waitFor();
  assert.equal(await search.inputValue(), 'ETH');
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});
