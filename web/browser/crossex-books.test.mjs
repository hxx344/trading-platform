import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hidden, launchBrowser, mobile, nextRequest, openPage } from './fixture.mjs';
import { quote, layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 双腿价差走势跟随 KORU 空腿，一档采样、过期断线、按需小时历史和手机布局', { timeout: 30000 }, async t => {
  const { site, books, orders } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const chart = page.getByRole('region', { name: '双腿价差走势' });
  const range = name => chart.getByRole('button', { name, exact: true });
  const subscribed = short => page.waitForResponse(r => r.url().includes('/api/crossex/books?short=' + short) && r.ok());
  const history = [];
  let unavailable = false;
  let simulatedNow = Date.now();
  await page.route('**/api/monitor/perpetual/price-history', route => {
    const request = route.request().postDataJSON();
    history.push(request);
    if (unavailable) return route.fulfill({ status: 404, json: { message: '本服务没有配置合约价差行情监控' } });
    const hour = 3600000, now = simulatedNow, to = Math.floor(now / hour) * hour;
    const { base, longKey, shortKey } = request.pair;
    const leg = key => {
      const [exchange, symbol] = key.split(':');
      const identity = JSON.stringify([exchange, symbol, base, 'USDT', null, 1, '每股', 'USDT']);
      const points = Array.from({ length: 72 }, (_, i) => ({
        time: to - (71 - i) * hour, close: key === longKey ? 10 : 10.01 + Math.sin(i / 5) * 0.04,
      })).filter((_, i) => key === longKey || i !== 20);
      return { key, identity, exchange, symbol, currency: 'USDT', status: 'ready', fetchedAt: now,
        from: to - 72 * hour, to, points, error: '', backfillComplete: false };
    };
    return route.fulfill({ json: { schemaVersion: 1, generatedAt: now, intervalMs: hour,
      legs: { [longKey]: leg(longKey), [shortKey]: leg(shortKey) } } });
  });
  await Promise.all([subscribed('BINANCE'), page.goto(site.origin + '/#/crossex/detail')]);
  await chart.getByText('KORU · 多 Gate / 空 Binance', { exact: true }).waitFor();
  const key = chart.locator('.cx-trend-key');
  await key.getByText('+10 bp', { exact: true }).waitFor();
  await page.getByLabel('每批上限').fill('1518');
  const start = Date.now() + 1200;
  const send = async (short, i, bp, skew = 0) => {
    const at = start + i * 1000;
    simulatedNow = at;
    const book = (bid, ask, time = at) => ({ at: time, bids: [[String(bid), '1']], asks: [[String(ask), '1']] });
    books.push(short, { now: at, gate: book(9.99, 10), hedge: book(10 + bp / 1000, 10.01 + bp / 1000, at - skew),
      rpi: book(9.999, 10) });
    if (skew > 2000) await chart.getByText(/采样暂停/).waitFor();
    else await key.getByText((bp > 0 ? '+' : '') + bp + ' bp', { exact: true }).waitFor();
  };
  for (const [i, value] of [14, 12, 16, 8, -4, -12, -8, -3, 6, 9, 15, 19, 12, 7, 10, 16].entries()) await send('BINANCE', i, value);
  assert.equal(history.length, 0);
  const capture = async label => {
    await layout(page, label);
    if (process.env.TP_CROSSEX_SCREENSHOTS) await chart.screenshot({ path: 'output/playwright/' + label + '.png', caret: 'initial' });
  };
  await capture('spread-live-1280');
  await range('USDT').click();
  await key.getByText('+0.016 USDT', { exact: true }).waitFor();
  await range('bp').click();
  await send('BINANCE', 16, 70, 2001);
  assert.equal(await key.locator('b').first().innerText(), '—');
  await send('BINANCE', 17, 40);
  const path = series => chart.locator('[data-series="' + series + '"] path').first().getAttribute('d');
  assert.ok((await path('open')).split('M').length >= 3);
  const plot = chart.locator('svg[role="graphics-document"]');
  await plot.focus();
  await plot.press('End');
  await chart.locator('.svg-plot-tooltip').getByText(/买 10 .*卖 10.04/).waitFor();
  await plot.press('Escape');
  await plot.evaluate(node => node.blur());
  await page.setViewportSize(mobile);
  await capture('spread-live-390');
  await range('3 天').click();
  await chart.getByText('有效 71 / 72 小时').waitFor();
  assert.deepEqual(history[0], { days: 3, pair: { base: 'EQUITY:KORU', longKey: 'gate:KORU_USDT', shortKey: 'binance:KORUUSDT' } });
  assert.equal((await path('difference')).split('M').length, 3);
  await capture('spread-hourly-390');
  await range('USDT').click();
  await chart.getByText(/收盘价差 .*USDT/).first().waitFor();
  assert.equal(history.length, 1);
  await range('bp').click();
  unavailable = true;
  await range('7 天').click();
  await chart.getByText(/没有配置合约价差/).waitFor();
  assert.equal(await plot.count(), 0);
  unavailable = false;
  await range('重试').click();
  await chart.getByText('有效 71 / 168 小时').waitFor();
  await range('实时').click();
  assert.ok((await path('open')).split('M').length >= 3);
  let withSpec = true;
  await page.route('**/api/crossex/state?short=OKX*', async route => {
    const body = await (await route.fetch()).json();
    const quote = body.market.short;
    quote.symbol = 'OKX_FUTURE_KORU_USDT';
    quote.mark = withSpec ? '10.2' : '10.1';
    quote.markAt = simulatedNow;
    if (withSpec) quote.bookSpec = { native: 'KORU-USDT-SWAP', at: simulatedNow, value: '1' };
    await route.fulfill({ json: body });
  });
  await Promise.all([subscribed('OKX'), page.getByRole('button', { name: 'OKX', exact: true }).click()]);
  await chart.getByText('KORU · 多 Gate / 空 OKX', { exact: true }).waitFor();
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await send('OKX', 22, 20);
  // 切组后可先看到 OKX 的 REST 首帧。模拟 WS 已在 22 秒后，应断线，不能带入 Binance 曲线。
  const freshPath = await path('open');
  assert.ok([1, 2].includes(freshPath.split('M').length - 1));
  for (const segment of freshPath.split('M').slice(1)) {
    assert.equal(new Set(segment.split('L')).size, 1, '每个孤立报价只能绘一个点');
  }
  await range('30 天').click();
  await chart.getByText('有效 71 / 720 小时').waitFor();
  assert.equal(history.at(-1).pair.shortKey, 'okx:KORU-USDT-SWAP');
  await range('USDT').click();
  const count = history.length;
  for (const present of [false, true]) {
    withSpec = present;
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await page.locator('.cx-quote').getByText(present ? /标记价 10\.2 / : /标记价 10\.1 /).waitFor();
    assert.equal(await range('30 天').getAttribute('aria-pressed'), 'true');
    assert.equal(await range('USDT').getAttribute('aria-pressed'), 'true');
    assert.equal(history.length, count);
  }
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
  await Promise.all([subscribed('BINANCE'), page.goto(site.origin + '/#/crossex/detail')]);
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
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-ticket').getByText(/盘口缺失或过期/).first().waitFor();
  await panel.locator('.cx-trend').getByText(/采样暂停/).waitFor();
  assert.equal(await panel.locator('.cx-trend-key b').first().innerText(), '—');
  books.push('BINANCE', snapshot());
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());
  flags.stale = false;
  await Promise.all([subscribed('OKX'), books.closed('BINANCE'), button('OKX').click()]);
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
  await page.goto(site.origin + '/#/crossex/detail');
  await Promise.all([subscribed(), page.getByRole('button', { name: 'OKX', exact: true }).click()]);
  await page.getByLabel('每批上限').fill('100');
  await panel.getByText('本批开仓价差').waitFor();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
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
    body.job.pending = { venue: 'GATE', side: 'BUY', tif: 'POC', qty: '200', price: '9.99', text: 'pending-maker' };
    body.job.message = 'Gate 普通 Maker 批内自动追价挂单，按已成交股数对冲';
    if (mode === 'confirmed') body.job.pushChecks = [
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
    await route.fulfill({ json: body });
  });
  await page.goto(site.origin + '/#/crossex/detail');
  const progress = page.locator('.cx-progress'), ticket = page.locator('.cx-ticket');
  const jobMargin = progress.getByRole('group', { name: '预计占用保证金' });
  const draftMargin = ticket.getByRole('group', { name: '预计占用保证金' });
  await progress.getByText(/Gate 普通 Maker 买 200 股/).waitFor();
  await progress.locator('.callout.warning').getByText(/订单号 待核实/).waitFor();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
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
  await page.getByRole('button', { name: '盘口与委托' }).click();
  assert.equal(await page.locator('.cx-books-area').evaluate(el => el === document.activeElement), true);
  await page.getByRole('button', { name: '任务监控' }).click();
  assert.equal(await progress.evaluate(el => el === document.activeElement), true);
  await jobMargin.getByText('915 USDT').waitFor();
  assert.deepEqual(await jobMargin.locator('b').allTextContents(), ['915 USDT', '407.5', '507.5']);
  assert.equal(await progress.getByText(/本任务剩余/).count(), 0);
  await ticket.getByLabel('每腿参考金额').fill('5000');
  await draftMargin.getByText('457.5 USDT').waitFor();
  assert.deepEqual(await draftMargin.locator('b').allTextContents(), ['457.5 USDT', '203.75', '253.75']);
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
  await ticket.getByRole('button', { name: '只减平仓' }).click();
  assert.equal(await draftMargin.count(), 0);
  assert.equal(await jobMargin.getByText('915 USDT').count(), 1);
  flags.funding = { GATE: { markAt: Date.now() - 13000 } };
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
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
