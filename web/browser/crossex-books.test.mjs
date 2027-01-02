import { cxDepth, cxTask, cxView, desk } from './crossex-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeze, hidden, launchBrowser, mobile, nextRequest, openPage } from './fixture.mjs';
import { quote, layout, tradingSite } from './crossex-fixture.mjs';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';

test('CrossEx 双侧订单簿区分拟挂与本组实挂，逐档估算并共用订阅，1280 / 390 / 横屏', { timeout: 35000 }, async t => {
  let page;
  t.after(async () => { await page?.unrouteAll({ behavior: 'wait' }); });
  const { site, service, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'ladder-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  page = await openPage(t, browser, site, { width: 1280, height: 800 });
  const pair = legacyKoruPair('BINANCE');
  let live = false, conflict = false, withdrawn = false, streams = 0;
  const writes = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/crossex/books') streams++;
    if (request.method() === 'POST') writes.push(request.url());
  });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    const levels = (px, quantities, step) => quantities.map((size, i) => [((px + step * i) / 100).toFixed(2), String(size)]);
    for (const [q, p, sizes] of [[s.market.gate, 10000, [86, 45, 68, 32, 52]], [s.market.short, 10012, [8, 12, 20, 44, 63]]]) {
      const bids = levels(p, sizes, -1), asks = levels(p + 1, [38, 24, 62, 48, 76], 1);
      Object.assign(q, { bids, asks, at: now, markAt: now, ruleAt: now, mark: bids[0][0], bid: bids[0][0], ask: asks[0][0] });
      q.rule.tick = '0.01';
    }
    if (withdrawn) s.market.gate.withdrawnAt = now;
    s.account.at = now;
    if (live) {
      const pending = { text: 'koru-m-123', venue: 'GATE', tif: 'POC', side: 'BUY', price: '100', qty: '30', reduceOnly: false };
      const plan = { short: 'BINANCE', action: 'open', qty: '150', slice: '30', mode: 'maker', intervalSec: 5,
        capital: '50000', gateLeverage: '25', shortLeverage: '20', spreadBps: '8', slippageBps: '5', feeBps: '7.5', dividend: '0' };
      s.job = { id: 'ladder', status: 'running', message: 'Gate 普通 Maker 挂单，按已成交股数对冲',
        plan, pending, done: '60', batches: 2, updatedAt: now, createdAt: now - 16000, validUntil: now + 60000,
        lastOrders: [], nextAt: null };
      s.ownedPair = s.activePair = pair;
      s.pendingId = '314159';
      s.pendingConflict = conflict;
      s.pendingPositive = false;
      s.pendingFill = '0';
      s.owned = s.account.positions = { GATE: '60', BINANCE: '-60', OKX: '0' };
      s.ownedBySymbol = s.account.positionsBySymbol = { [pair.legA.symbol]: '60', [pair.legB.symbol]: '-60' };
      s.account.openOrders = [{ ...pending, id: s.pendingId, status: 'OPEN', at: now, filled: '0', terminal: false, average: null }];
      s.portfolio.pairs = [{ pair, key: pairKey(pair), saved: true, ownedA: '60', ownedB: '-60', revision: s.revision,
        pending: true, job: s.job, residual: false, reservedUsd: '0', exposureUsd: '12007.20', pnlUsd: '4.8',
        adl: false, rebalance: false, at: now, spreadBps: '11' }];
    }
    await route.fulfill({ json: s });
  });
  await page.route('**/api/crossex/price-history?*', async route => {
    const data = await (await route.fetch()).json();
    for (const leg of [data.a, data.b]) leg.points.forEach(point => { point.close *= 10; });
    await route.fulfill({ json: data });
  });
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.goto(site.origin + '/#/crossex');
  const ticket = page.locator('.cx-ticket');
  await ticket.getByRole('button', { name: /普通 Maker 挂单/ }).click();
  await ticket.getByRole('button', { name: '按股数' }).click();
  await ticket.getByLabel('每腿总股数').fill('150');
  await ticket.getByLabel('每批上限').fill('30');
  const picker = page.getByRole('combobox', { name: '双腿订单簿档位' });
  const chart = page.locator('.cxw-chart');
  const inspect = async label => {
    await layout(page, label);
    if (process.env.TP_CROSSEX_LADDER_DIR) {
      await page.screenshot({ path: process.env.TP_CROSSEX_LADDER_DIR + '/' + label + '.png', caret: 'initial' });
    }
  };
  const takes = chart.locator('[data-order=take] td:last-child');
  await chart.locator('[data-order=draft]').waitFor({ timeout: 4000 });
  assert.deepEqual(await takes.allTextContents(), ['8', '12', '10']);
  await inspect('ladder-draft');
  await picker.selectOption('1');
  assert.deepEqual(await takes.allTextContents(), ['8']);
  assert.match(await chart.locator('.cxl-sweep').innerText(), /100.*100.1[\s\S]*含档外/);
  await cxDepth(page);
  const depth = page.locator('.cxw-depth');
  assert.equal(await depth.locator('.cx-bids').count(), 1);
  await depth.getByText('3 档', { exact: true }).click();
  assert.equal(await picker.inputValue(), '3');
  assert.equal(await ticket.getByLabel('每批上限').inputValue(), '30');
  assert.equal(streams, 1);
  live = true;
  await refresh();
  await chart.locator('[data-order=live]').waitFor({ timeout: 4000 });
  await chart.locator('.cxh-legend').waitFor();
  assert.equal(await chart.locator('[data-order=draft]').count(), 0);
  assert.deepEqual(await takes.allTextContents(), ['8', '12', '10']);
  const boxes = async () => Promise.all(['[data-leg=A]', '.cxh-plot', '[data-leg=B]'].map(selector =>
    chart.locator(selector).boundingBox()));
  const [left, plot, right] = await boxes();
  assert.ok(left.x < plot.x && plot.x < right.x && left.y === right.y && left.y === plot.y);
  const details = page.locator('.cxw-task-details');
  if (await details.evaluate(el => el.open)) await details.locator('summary').click();
  await page.locator('.cxw-controls').waitFor();
  await inspect('ladder-live-1280');
  await page.setViewportSize({ width: 1680, height: 1080 });
  await picker.selectOption('5');
  await inspect('ladder-live-1680');
  await picker.selectOption('3');
  await page.setViewportSize(mobile);
  await cxView(page, '总览');
  await inspect('ladder-live-390');
  const [ma, mp, mb] = await boxes();
  assert.ok(ma.y > mp.y && ma.y === mb.y && ma.x < mb.x);
  await cxView(page, '任务');
  await page.locator('.cxl-summary .cxl-sweep').waitFor();
  await inspect('ladder-task-390');
  await cxView(page, '总览');
  await chart.getByRole('button', { name: '放大图表' }).click();
  await page.setViewportSize({ width: 844, height: 390 });
  await chart.locator('dialog[open] [data-order=live]').waitFor();
  await inspect('ladder-landscape');
  await page.keyboard.press('Escape');
  withdrawn = true;
  await refresh();
  await chart.getByText(/挂单余量 · 位置待刷新/).waitFor({ timeout: 4000 });
  assert.equal(await chart.locator('[data-order],.cxl-sweep').count(), 0);
  conflict = true;
  await refresh();
  await chart.getByText('挂单待核').waitFor({ timeout: 4000 });
  assert.equal(await chart.locator('[data-order]').count(), 0);
  assert.equal(streams, 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx AAVE 跨币四小时按同期现货折算，汇率中断保留两腿原币图', async t => {
  const { site, flags, orders } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const a = 'OKX_FUTURE_AAVE_USDT', b = 'BINANCE_FUTURE_AAVE_USDC';
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: [a, b].map(symbol => ({
      venue: symbol.split('_')[0], symbol, base: 'AAVE', quote: symbol.split('_')[3], tag: '', maxLimit: null, maxMarket: null,
    })),
  } }));
  let outage = false;
  flags.priceHistory = (_, minutes) => {
    const at = Date.now(), intervalMs = 60_000, to = Math.floor(at / intervalMs) * intervalMs, from = to - minutes * intervalMs;
    const series = (symbol, price) => ({ symbol, points: Array.from({ length: minutes }, (_, i) => ({
      time: from + (i + 1) * intervalMs, close: price(minutes - i - 1),
    })) });
    const fx = series('BINANCE_SPOT_USDC_USDT', i => 1.002 + 0.0001 * Math.sin(i / 4));
    fx.points.splice(-2, 1);
    return { at, minutes, from, to, intervalMs,
      a: series(a, i => 92 + Math.sin(i / 13) * 0.6), b: series(b, i => 92 + Math.sin(i / 13) * 0.54),
      fx: outage ? { symbol: fx.symbol, points: [], error: '现货读取超时' } : fx };
  };
  await page.goto(site.origin + '/#/crossex/' + a + '/' + b);
  const chart = page.getByRole('region', { name: '价格与价差' });
  const button = name => chart.getByRole('button', { name, exact: true });
  const difference = chart.locator('.cxh-difference');
  const inspect = async label => {
    await chart.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await layout(page, label);
    if (process.env.TP_CROSSEX_SCREENSHOTS) await chart.screenshot({ path: 'output/playwright/' + label + '.png', caret: 'initial' });
  };
  await button('4小时').click();
  await chart.getByText('有效 239/240').waitFor();
  await difference.getByText('+20.00 bp', { exact: true }).waitFor();
  assert.match(await chart.locator('.cxh-legend').innerText(), /空腿原价 92 USDC.*USDC\/USDT 1\.002/);
  assert.equal(await page.locator('.cx-spreads').count(), 0);
  await inspect('aave-fx-1280');
  await page.setViewportSize(mobile);
  await cxView(page, '总览');
  await button('放大图表').click();
  const spread = chart.locator('.cxh-spread svg');
  await spread.press('ArrowLeft');
  await chart.getByText('缺汇率 239/240').waitFor();
  await chart.getByText('— bp', { exact: true }).waitFor();
  await spread.press('End');
  await difference.getByText('+20.00 bp', { exact: true }).waitFor();
  await button('关闭放大图表').click();
  await inspect('aave-fx-390');
  outage = true;
  await button('15分').click();
  await chart.getByText('缺同期汇率，价差留空').waitFor();
  for (const unit of ['USDT', 'USDC']) await chart.locator('svg[aria-label="AAVE/' + unit + ' 成交收盘价"]').waitFor();
  assert.equal(await chart.locator('[data-series="spread"]').count(), 0);
  await inspect('aave-fx-offline-390');
  outage = false;
  await button('重试').click();
  await chart.getByText('有效 14/15').waitFor();
  assert.equal(orders.length, 0);
});

test('CrossEx 首屏按需读取已收盘成交，缺口断线，切腿、断源和复访均与实时盘口分离', { timeout: 30000 }, async t => {
  const { site, orders } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const chart = page.getByRole('region', { name: '价格与价差' });
  const range = name => chart.getByRole('button', { name, exact: true });
  const history = [];
  let unavailable = false;
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/price-history')) history.push(new URL(request.url()));
  });
  await page.route('**/api/crossex/price-history?*', async route => {
    if (unavailable) return route.fulfill({ status: 503, json: { message: '交易所暂不可用' } });
    const data = await (await route.fetch()).json();
    data.a.points.forEach(p => { p.close = 10; });
    data.b.points.forEach((p, i) => { p.close = i === data.b.points.length - 1 ? 10.1 : 10.01 + Math.sin(i / 5) * 0.04; });
    data.b.points.splice(7, 1);
    return route.fulfill({ json: data });
  });
  await page.goto(site.origin + '/#/crossex');
  const legend = chart.locator('.cxh-legend');
  const path = series => chart.locator('[data-series="' + series + '"] path').first().getAttribute('d');
  const difference = chart.locator('.cxh-difference');
  await difference.getByText('有效 59/60').waitFor();
  assert.match(await difference.innerText(), /\+100\.00 bp/);
  assert.match(await legend.innerText(), /Binance 空/);
  assert.equal((await path('spread')).split('M').length, 3);
  assert.equal((await path('short')).split('M').length, 3);
  assert.equal((await path('long')).split('M').length, 2);
  await layout(page, 'close-1280');
  await page.reload();
  await difference.getByText('有效 59/60').waitFor();
  assert.equal((await path('spread')).split('M').length, 3);
  await page.setViewportSize(mobile);
  for (const [label, n, minutes, step] of [['15分', 15, 15, 1], ['4小时', 240, 240, 1], ['1天', 288, 1440, 5],
    ['7天', 672, 10080, 15], ['30天', 720, 43200, 60]]) {
    await range(label).click();
    await difference.getByText('有效 ' + (n - 1) + '/' + n).waitFor();
    assert.equal(history.at(-1).searchParams.get('minutes'), String(minutes));
    await chart.getByText('成交收盘 · ' + step + ' 分钟', { exact: true }).waitFor();
  }
  await layout(page, 'close-390');
  unavailable = true;
  await range('1小时').click();
  await chart.getByText('未能核实成交行情').waitFor();
  assert.equal(await legend.count(), 0);
  await page.locator('.cxw-tape').waitFor();
  unavailable = false;
  await range('重试').click();
  await difference.getByText('有效 59/60').waitFor();
  await cxDepth(page);
  await page.locator('.cx-depth').waitFor();
  await page.getByRole('button', { name: 'OKX', exact: true }).click();
  await cxView(page, '总览');
  await legend.getByText(/OKX 空/).waitFor();
  assert.equal(JSON.parse(history.at(-1).searchParams.get('pair')).legB.venue, 'OKX');
  assert.ok(history.every(url => url.pathname === '/api/crossex/price-history'));
  assert.equal(orders.length, 0);
});

test('CrossEx 慢请求不能永久推快双腿盘口时钟，实时推送与下一轮 REST 独立恢复', { timeout: 30000 }, async t => {
  const { page, site, flags, books, orders } = await desk(t);
  const legASymbol = 'BYBIT_FUTURE_MAGMA_USDT', legBSymbol = 'BINANCE_FUTURE_MAGMA_USDT';
  const items = ['BYBIT', 'BINANCE'].map(venue => ({
    venue, symbol: venue + '_FUTURE_MAGMA_USDT', base: 'MAGMA', quote: 'USDT', supportCross: true,
  }));
  flags.wideSpread = false;
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  const tape = page.locator('.cxw-tape'), connection = page.locator('.cxw-connection');
  const path = '**/api/crossex/state?*';
  const stream = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.ok());
  await freeze(page, '2040-01-01T00:00:00Z');
  await page.goto(site.origin + '/#/crossex/' + legASymbol + '/' + legBSymbol);
  await stream;
  await tape.getByText('同步', { exact: true }).waitFor();
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
  const slow = await nextRequest(page, path);
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const route = await slow.taken;
  const body = await (await route.fetch()).json();
  // 服务端在慢读取结束后才生成时间戳。下一轮读先挂起，单独核对推送。
  await page.clock.fastForward(6500);
  const next = await nextRequest(page, path);
  const at = body.now + 6500;
  body.now = body.account.at = at;
  body.market.gate.at = body.market.short.at = at;
  await route.fulfill({ json: body });
  await connection.getByText('待刷新').waitFor();
  await page.clock.runFor(1);
  const fast = await next.taken;
  await tape.getByText('待刷新').waitFor();
  const book = (bid, ask) => ({ at, bids: [[bid, '100']], asks: [[ask, '100']] });
  const push = (gate, hedge) => books.push('BINANCE', { now: at, gate, hedge, rpi: null }, { legASymbol, legBSymbol });
  push(book('3.50', '3.51'), book('3.52', '3.53'));
  await tape.getByText('3.51', { exact: true }).waitFor();
  await tape.getByText('3.52', { exact: true }).waitFor();
  await tape.getByText('同步', { exact: true }).waitFor();
  assert.equal(await connection.innerText(), '待刷新', '行情恢复不能续期账户');
  push(null, null);
  await tape.getByText('待刷新').waitFor();
  // 同一份服务端读数经下一轮快速请求核实后，REST 也能接替推送。
  await fast.fulfill({ json: body });
  await connection.getByText('已连接').waitFor();
  await tape.getByText('6.51', { exact: true }).waitFor();
  await tape.getByText('同步', { exact: true }).waitFor();
  await layout(page, '1280-books-clock');
  await page.setViewportSize(mobile);
  await cxDepth(page);
  assert.equal(await page.locator('.cx-depth thead').getByText('REST 回退').count(), 2);
  await layout(page, '390-books-clock');
  assert.equal(orders.length, 0);
});

test('CrossEx 双盘口独立推送、同批深度、断源回退与切腿，实时行情不放行过期预览', { timeout: 30000 }, async t => {
  const { site, service, flags, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'books-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const subscribed = short => page.waitForResponse(r => r.url().includes('/api/crossex/books?short=' + short) && r.ok());
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = page.locator('.cx-quotes');
  const spread = (side, rpi = false) => panel.locator('[data-spread="' + side + '"]').locator(rpi ? 'small b' : 'strong');
  const cell = (label, column) => panel.locator('.cx-depth tbody tr').filter({ hasText: label }).locator('td').nth(column);
  const book = (bid, ask) => ({ at: Date.now(), bids: [[bid, '200']], asks: [[ask, '200']] });
  const snapshot = () => ({
    gate: { ...book('9.98', '10'), asks: [['10', '75.9'], ['10.02', '75.9']] },
    rpi: book('9.995', '10'), hedge: book('10.03', '10.04'),
  });
  await Promise.all([subscribed('BINANCE'), page.goto(site.origin + '/#/crossex')]);
  await cxDepth(page);
  await page.getByLabel('每批上限').fill('1518');
  const hold = Promise.withResolvers();
  // 只阻塞替身的 REST 读取。浏览器可以自行取消过期轮询，不会在解锁时二次处理已取消的 route。
  const readState = service.state.bind(service);
  const pausedState = t.mock.method(service, 'state', async (short, ...args) => {
    if (short === 'BINANCE') await hold.promise;
    return readState(short, ...args);
  });
  try {
    books.push('BINANCE', snapshot());
    await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
    assert.match(await panel.innerText(), /WS/);
    assert.match(await cell('卖一', 0).innerText(), /75\.9/);
    assert.match(await cell('卖一', 1).innerText(), /200/);
    assert.match(await cell('买入均价', 0).innerText(), /10\.01/);
    assert.match(await spread('open').innerText(), /19\.98/);
    assert.match(await spread('open', true).innerText(), /30/);
    assert.match(await spread('close', true).innerText(), /-44\.82/);
    assert.ok(await button('预览实盘开仓').isEnabled());
    const depth = panel.getByRole('group', { name: '显示档位' });
    assert.equal(await panel.locator('tr.cx-bids').count(), 3);
    assert.match(await cell('卖二', 0).innerText(), /10\.02/);
    await depth.getByText('1 档').click();
    assert.equal(await panel.locator('tr.cx-asks').count(), 1);
    assert.match(await cell('买入均价', 0).innerText(), /10\.01/);
    await depth.getByText('5 档').click();
    assert.equal(await panel.locator('tr.cx-bids').count(), 5);
    assert.equal(await cell('买五', 0).innerText(), '—');
    await depth.getByText('3 档').click();
    await layout(page, '1280-books');
    await page.setViewportSize(mobile);
    await layout(page, '390-books');
    books.push('BINANCE', { gate: book('10.01', '10.04'), rpi: book('10.015', '10.02'), hedge: book('10.05', '10.06') });
    await cell('买一', 2).filter({ hasText: '10.05' }).waitFor();
    assert.match(await cell('买入均价', 0).innerText(), /10\.04/);
    assert.match(await spread('open', true).innerText(), /29\.94/);
    books.push('BINANCE', { gate: null, rpi: null, hedge: null });
    await cell('买一', 1).filter({ hasText: '—' }).waitFor();
    assert.match(await panel.innerText(), /REST/);
    assert.match(await cell('买一', 0).innerText(), /9\.99/);
    assert.match(await spread('open', true).innerText(), /—/);
  } finally {
    pausedState.mock.restore();
    hold.resolve();
  }

  flags.stale = true;
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-ticket').getByText(/盘口缺失或过期/).first().waitFor();
  await cxView(page, '总览');
  await page.locator('.cxh-legend').waitFor();
  await cxDepth(page);
  assert.equal(await spread('open').innerText(), '—', '实时盘口过期时不以历史收盘填补');
  books.push('BINANCE', snapshot());
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());
  flags.stale = false;
  await Promise.all([subscribed('OKX'), books.closed('BINANCE'), button('OKX').click()]);
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.equal(await page.getByLabel('每腿参考金额').inputValue(), '');
  await page.getByLabel('每腿参考金额').fill('500000');
  await page.getByLabel('每批上限').fill('1518');
  assert.match(await cell('买一', 1).innerText(), /—/);
  assert.doesNotMatch(await cell('买一', 2).innerText(), /10\.03/);
  books.push('OKX', { ...snapshot(), hedge: book('10.09', '10.10') });
  await cell('买一', 2).filter({ hasText: '10.09' }).waitFor();
  assert.match(await spread('open', true).innerText(), /90/);
  const withdrawn = Date.now() + 500;
  books.push('OKX', { ...snapshot(), gate: { ...book('9.97', '10'), at: withdrawn + 1 }, withdrawn: { gate: withdrawn, rpi: 0, hedge: 0 } });
  await cell('买一', 0).filter({ hasText: '9.97' }).waitFor();
  books.push('OKX', { gate: null, rpi: null, hedge: null });
  await panel.getByText('深度无效').waitFor();
  assert.equal(await cell('买一', 0).innerText(), '—');
  books.push('OKX', { ...snapshot(), gate: { at: withdrawn + 2, bids: [], asks: [] } });
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  assert.equal(await cell('买一', 0).innerText(), '—');
  const reconnect = subscribed('OKX');
  books.stop();
  await panel.getByText(/推送重连中/).waitFor();
  assert.match(await cell('买一', 1).innerText(), /—/);
  await reconnect;
  books.push('OKX', snapshot());
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  await Promise.all([books.closed('OKX'), hidden(page, true)]);
  assert.match(await cell('买一', 1).innerText(), /9\.995/);
  await Promise.all([subscribed('OKX'), hidden(page, false)]);
  assert.match(await cell('买一', 1).innerText(), /9\.995/);
  books.push('OKX', { ...snapshot(), rpi: book('9.996', '10') });
  await cell('买一', 1).filter({ hasText: '9.996' }).waitFor();

  // 预览读到更低卖价，余批最低量增加，已预览的首批与后续状态试算相差 0.1 股。
  flags.previewAsk = '9.999';
  await button('按股数').click();
  await page.getByLabel('每腿总股数').fill('1.3');
  await page.getByLabel('每批上限').fill('0.8');
  await panel.getByText('试算本批 0.8 股').waitFor();
  await button('预览实盘开仓').click();
  await panel.getByText('预览首批 0.7 股').waitFor();
  const impact = page.getByRole('region', { name: '下单前后对照' });
  await impact.getByText('预览快照 · 首批成交后').waitFor();
  assert.deepEqual(await impact.locator('tbody tr td:last-child').allTextContents(), ['+0.7', '-0.7']);
  const confirm = button('确认实盘计划');
  const preview = await page.locator('.cx-preview').elementHandle();
  await Promise.all([books.closed('OKX'), hidden(page, true)]);
  const stateRead = await nextRequest(page, '**/api/crossex/state?short=OKX*');
  await Promise.all([subscribed('OKX'), hidden(page, false)]);
  const waiting = await stateRead.taken;
  assert.equal(await preview.evaluate(node => node.isConnected), true);
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await page.getByText(/连接中断或数据过期/).count(), 0);
  assert.equal(await page.getByLabel('每腿总股数').inputValue(), '1.3');
  await waiting.continue();
  await page.locator('.cx-preview .danger:enabled').waitFor();
  assert.equal(await preview.evaluate(node => node.isConnected), true);
  await button('返回修改').click();
  await panel.getByText('试算本批 0.8 股').waitFor();

  // SSE 比被延迟的 HTTP 快照先观察到过期，断开不能把时钟拨回。
  books.push('OKX', { now: Date.now() + 6500, gate: null, hedge: null, rpi: null });
  await panel.getByText(/本批试算快照已过期/).waitFor();
  books.stop();
  await panel.getByText(/推送重连中/).waitFor();
  assert.equal(await cell('买一', 0).innerText(), '—');
  assert.equal(await spread('open').innerText(), '—');
  assert.match(await panel.innerText(), /本批试算快照已过期/);
  await Promise.all([books.closed('OKX'), page.goto(site.origin + '/#/status')]);
});

test('#253 Gate / OKX 规格切换后，跳帧、重连和时间更新的旧规格 REST 均不能恢复深度或整批价差', { timeout: 30000 }, async t => {
  const { site, books } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const panel = page.locator('.cx-quotes');
  const cell = column => panel.locator('.cx-depth tbody tr').filter({ hasText: '买一' }).locator('td').nth(column);
  const spread = panel.locator('[data-spread="open"] strong');
  const subscribed = () => page.waitForResponse(r => r.url().includes('/api/crossex/books?short=OKX') && r.ok());
  const specs = { gate: '1', short: '1' }, quantities = { gate: 331, short: 441 };
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    for (const leg of ['gate', 'short']) {
      const q = body.market[leg];
      if (q.venue !== 'GATE' && q.venue !== 'OKX') continue;
      q.symbol = q.venue + '_FUTURE_KORU_USDT';
      q.bookSpec = { at: q.at, value: specs[leg] };
      q.bids[0][1] = q.asks[0][1] = String(quantities[leg]);
    }
    await route.fulfill({ json: body });
  });
  await page.goto(site.origin + '/#/crossex');
  await cxDepth(page);
  await Promise.all([subscribed(), page.getByRole('button', { name: 'OKX', exact: true }).click()]);
  await cxDepth(page);
  await page.getByLabel('每批上限').fill('100');
  await panel.getByText('本批开仓价差').waitFor();
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const empty = { gate: null, hedge: null, rpi: null };
  for (const [leg, side, column, other, otherColumn] of [['gate', 'gate', 0, 'short', 2], ['short', 'hedge', 2, 'gate', 0]]) {
    await cell(column).filter({ hasText: String(quantities[leg]) }).waitFor();
    await spread.filter({ hasText: 'bp' }).waitFor();
    const at = Date.now();
    books.push('OKX', { ...empty, specs: { [side]: { value: '0.1', at } }, withdrawn: { [side]: at } });
    await panel.getByText('规格待确认').first().waitFor();
    const blocked = async () => {
      assert.equal(await cell(column).innerText(), '—');
      assert.equal(await spread.innerText(), '—');
    };
    await blocked();
    const reconnect = subscribed();
    books.stop();
    await panel.getByText(/推送重连中/).waitFor();
    await blocked();
    await reconnect;
    books.push('OKX', empty);
    // An independently refreshed REST response is newer than the withdrawal,
    // but still carries the prior multiplier. Only the unaffected leg can update.
    quantities[other]++;
    await refresh();
    await cell(otherColumn).filter({ hasText: String(quantities[other]) }).waitFor();
    await blocked();
    specs[leg] = '0.1';
    quantities[leg] /= 10;
    await refresh();
    await cell(column).filter({ hasText: String(quantities[leg]) }).waitFor();
    await spread.filter({ hasText: 'bp' }).waitFor();
  }
  await layout(page, '1280-new-specs');
  await page.setViewportSize(mobile);
  await layout(page, '390-new-specs');
});

test('CrossEx 开仓挂单在途时，任务和草稿独立显示整笔双腿预计占用保证金，1280 / 390', async t => {
  const { site, service, flags } = await tradingSite(t);
  const send = (op, data) => service.command(op, { confirm: true, requestId: 'margin-' + op, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  const preview = await service.preview({ mode: 'maker', action: 'open', short: 'BINANCE', qty: '1000', slice: '200',
    intervalSec: 1, spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20',
    feeBps: '7.5', dividend: '0' }, 'fixture');
  await send('start', { previewId: preview.previewId, mode: 'maker' });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  let mode = 'pending';
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    body.job.pending = { venue: 'GATE', side: 'BUY', tif: 'POC', reduceOnly: false, qty: '200', price: '9.99', text: 'pending-maker' };
    body.job.makerFilled = '0';
    if (mode === 'missing-reduce-only') delete body.job.pending.reduceOnly;
    body.job.message = 'Gate 普通 Maker 批内自动追价挂单，按已成交股数对冲';
    if (mode === 'confirmed' || mode === 'missing-reduce-only') body.job.pushChecks = [
      { at: Date.now(), reason: 'Gate 撤单复查时原单查询超时或连接异常', result: '复查未完成' },
      { at: Date.now(), reason: 'Gate 零成交委托推送晚到，比撤单回报早 1 毫秒', result: '第 1 次复查通过，原单、对冲、挂单和持仓已核实' },
      { at: Date.now() - 10000, reason: 'GATE 持仓编号格式无效', result: '未通过校验，已停止追加委托' },
    ];
    if (mode !== 'pending') body.pendingId = 'confirmed-id';
    if (mode === 'almost') body.job.done = '999.999999999999999999999999';
    if (mode === 'cancel') { body.job.status = 'paused'; delete body.job.autoResume; }
    if (mode === 'conflict' || mode === 'checking') {
      body.job.status = 'review';
      body.pendingConflict = true;
      body.job.makerFilled = '200';
      body.job.done = '200';
      body.job.message = mode === 'checking' ? '正在按原号核对满成挂单、同批对冲和两腿实仓' : '请人工核对';
      body.owned.GATE = '200';
      body.owned.BINANCE = '-200';
      body.autoRecovering = mode === 'checking';
      body.conflictHandoffAfter = Date.now() + 120000;
    }
    if (mode === 'blocked') body.notice = '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对';
    if (mode === 'reverse') {
      body.job.plan.makerLeg = 'B';
      body.job.pending = { ...body.job.pending, symbol: 'GATE_FUTURE_KORU_USDT', tif: 'IOC' };
      body.job.message = '核对 GATE 委托';
    }
    if (mode === 'repair') {
      body.job.pending = { venue: 'BINANCE', side: 'SELL', qty: '1.5', price: '10.01', tif: 'FOK', text: 'koru-h-test' };
      body.job.message = '核对 BINANCE 委托';
    }
    // 同一份账本的任务与组合行须同时反映已落盘的意图。
    const row = body.portfolio.pairs.find(row => row.job?.id === body.job.id);
    Object.assign(row, { job: body.job, pending: true, ownedA: body.owned.GATE, ownedB: body.owned.BINANCE });
    await route.fulfill({ json: body });
  });
  await page.goto(site.origin + '/#/crossex');
  await cxTask(page);
  const progress = page.locator('.cx-progress'), ticket = page.locator('.cx-ticket');
  const jobMargin = progress.getByRole('group', { name: '预计占用保证金' });
  const draftMargin = ticket.getByRole('group', { name: '预计占用保证金' });
  await progress.getByText(/Gate 普通 Maker 买 200 股/).waitFor();
  await progress.locator('.callout.warning').getByText(/订单号 待核实/).waitFor();
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  mode = 'missing-reduce-only';
  await refresh();
  await progress.locator('.callout.warning').getByText(/原号 pending-maker，订单号 confirmed-id/).waitFor();
  assert.equal(await progress.getByText('挂单在途').count(), 0);
  mode = 'confirmed';
  await refresh();
  await progress.getByText('挂单在途').waitFor();
  assert.equal(await progress.locator('.callout').count(), 0);
  assert.match(await progress.innerText(), /实际敞口待核/);
  assert.match(await progress.innerText(), /请勿重复下单/);
  assert.doesNotMatch(await progress.innerText(), /confirmed-id|pending-maker/);
  await progress.getByRole('button', { name: '委托详情' }).click();
  await progress.getByText(/原号 pending-maker，订单号 confirmed-id/).waitFor();
  await progress.getByRole('button', { name: '委托详情' }).click();
  await cxView(page, '委托');
  assert.ok(await ticket.isVisible());
  await cxTask(page);
  assert.ok(await progress.isVisible());
  await jobMargin.getByText('915 USDT').waitFor();
  assert.deepEqual(await jobMargin.locator('b').allTextContents(), ['915 USDT', '407.5', '507.5']);
  assert.equal(await progress.getByText(/本任务剩余/).count(), 0);
  await cxView(page, '委托');
  await ticket.getByLabel('每腿参考金额').fill('5000');
  await draftMargin.getByText('457.5 USDT').waitFor();
  assert.deepEqual(await draftMargin.locator('b').allTextContents(), ['457.5 USDT', '203.75', '253.75']);
  await cxTask(page);
  assert.equal(await jobMargin.getByText('915 USDT').count(), 1);
  await progress.getByRole('button', { name: '任务记录' }).click();
  const checks = progress.getByRole('region', { name: '委托与私有推送复查记录' });
  await checks.getByText(/原单查询超时或连接异常.*复查未完成/).waitFor();
  await checks.getByText(/比撤单回报早 1 毫秒.*复查通过/).waitFor();
  await checks.getByText(/持仓编号格式无效.*已停止追加委托/).waitFor();
  await layout(page, '1280-opening-margin');
  await page.setViewportSize(mobile);
  await checks.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const box = await checks.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height < mobile.height - 60);
  await layout(page, '390-opening-margin');
  await progress.getByRole('button', { name: '任务记录' }).click();
  mode = 'reverse';
  await refresh();
  await progress.getByText('主腿已成交').waitFor();
  await progress.getByText('915 USD').waitFor();
  await progress.locator('.callout.warning').getByText(/GATE_FUTURE_KORU_USDT IOC 买 200 股/).waitFor();
  assert.equal(await progress.getByText('已配对').count(), 0);
  assert.match(await progress.locator('.cx-leg').nth(1).innerText(), /普通 Maker/);
  assert.match(await progress.locator('.cx-leg').first().innerText(), /IOC 对冲/);
  mode = 'repair';
  await refresh();
  await progress.locator('.cx-leg').nth(1).getByText('限价 FOK').waitFor();
  assert.doesNotMatch(await progress.locator('.cx-leg').nth(1).innerText(), /市价对冲|IOC 对冲/);
  assert.match(await progress.locator('.callout.warning').innerText(), /FOK 卖 1\.5 股，限价 10\.01/);
  mode = 'almost';
  await refresh();
  await progress.getByText('99.99%', { exact: true }).waitFor();
  const bar = progress.getByRole('progressbar', { name: '双腿成交进度' });
  assert.equal(await bar.getAttribute('aria-valuetext'), '99.99%');
  assert.equal(await bar.evaluate(el => el.value < el.max), true);
  mode = 'confirmed';
  await refresh();
  await progress.getByText('0%', { exact: true }).waitFor();
  await cxView(page, '委托');
  await ticket.getByRole('button', { name: '只减平仓' }).click();
  assert.equal(await draftMargin.count(), 0);
  await cxTask(page);
  assert.equal(await jobMargin.getByText('915 USDT').count(), 1);
  flags.funding = { GATE: { markAt: Date.now() - 13000 } };
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await jobMargin.locator('.cx-task-stat b').filter({ hasText: '—' }).waitFor();
  assert.deepEqual(await jobMargin.locator('b').allTextContents(), ['—', '—', '—']);
  mode = 'cancel';
  await refresh();
  await progress.locator('.callout.warning').getByText('挂单撤销结果待核实').waitFor();
  await progress.getByText(/原号 pending-maker，订单号 confirmed-id/).waitFor();
  mode = 'checking';
  await refresh();
  await progress.getByText('自动恢复中').waitFor();
  await progress.locator('.callout.warning').getByText(/正在核对挂单和同批对冲/).waitFor();
  assert.doesNotMatch(await progress.innerText(), /核实并结清冲突委托|冲突已在外部全平交接|系统不会自动解除/);
  assert.ok(await progress.getByRole('button', { name: '暂停', exact: true }).isEnabled());
  await page.setViewportSize({ width: 1280, height: 900 });
  await layout(page, '1280-maker-conflict');
  await page.setViewportSize(mobile);
  await layout(page, '390-maker-conflict');
  mode = 'conflict';
  await refresh();
  await progress.locator('.callout.error').getByText(/挂单回报冲突/).waitFor();
  await progress.getByRole('button', { name: '核实并结清冲突委托' }).waitFor();
  assert.doesNotMatch(await progress.innerText(), /挂单已知成交下限/);
  mode = 'blocked';
  await refresh();
  await page.locator('.callout.error').getByText(/执行账本暂不可写/).waitFor();
});
