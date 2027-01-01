import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { hidden, lateReply, launchBrowser, mobile, nextRequest, openPage, viewport } from './fixture.mjs';
import { pumpFeed, gate, hl } from '../../test/crossex-hyperliquid-fixture.ts';
import { cxDepth, cxPick, cxTask, cxView, layout, quote, tradingSite } from './crossex-fixture.mjs';

async function expectVenues(page, long, short) {
  const legs = page.locator('.cxw-title .cxw-venues > span');
  await legs.nth(0).filter({ hasText: long }).getByText('多', { exact: true }).waitFor();
  await legs.nth(1).filter({ hasText: short }).getByText('空', { exact: true }).waitFor();
}

async function pepeSite(t) {
  // 清理按注册顺序执行。替身与浏览器必须存活到最后一次状态轮询读完并交回响应。
  let page;
  t.after(async () => {
    if (!page || page.isClosed()) return;
    await page.unrouteAll({ behavior: 'wait' });
    await page.close();
  });
  const { site, service, flags, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'pepe-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  page = await openPage(t, browser, site);
  const items = ['BINANCE', 'OKX'].map(venue => {
    const base = venue === 'BINANCE' ? '1000PEPE' : 'PEPE';
    return { venue, symbol: venue + '_FUTURE_' + base + '_USDT', base, quote: 'USDT', supportCross: true };
  });
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  const nextFunding = Date.now() + 600_000;
  flags.readPair = pair => {
    const mk = ({ venue, symbol }, bid, ask, step, tick) => {
      const q = quote(venue, Date.now());
      return { ...q, symbol, bid, ask, mark: ask, nextFunding, bids: [[bid, '50000000']], asks: [[ask, '50000000']],
        ...(venue === 'OKX' && { fundingAt: q.markAt - 55_000, funding: '0.0000346' }),
        rule: { ...q.rule, step, min: step, tick, maxLimit: '50000000', maxMarket: '50000000', supportCross: true } };
    };
    const book = leg => leg.venue === 'BINANCE' ? mk(leg, '0.0099999', '0.01', '1', '0.0000001')
      : mk(leg, '0.0000101', '0.0000101001', '1000000', '0.0000000001');
    return { gate: book(pair.legA), short: book(pair.legB) };
  };
  return { site, page, items, orders, nextFunding };
}

async function pepeMakerPage(t, reply) {
  const { site, page, items, orders } = await pepeSite(t);
  const [a, b] = items.map(x => x.symbol);
  const pair = { id: 'custom', ratioMode: 'qty', ratio: '1000',
    legA: { venue: 'BINANCE', symbol: a, side: 'LONG' }, legB: { venue: 'OKX', symbol: b, side: 'SHORT' } };
  const plan = { pair, action: 'open', short: 'OKX', mode: 'maker', makerLeg: 'B', qty: '100000', slice: '10000',
    intervalSec: 1, spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '20', shortLeverage: '12',
    feeBps: '7.5', dividend: '0' };
  const createdAt = Date.now() - 10000, validUntil = createdAt + 86400000;
  const message = '盘口变化，已核清撤单，等待重挂';
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    body.job = { id: 'pepe-task', plan, status: 'running', createdAt, validUntil, updatedAt: body.now - 500,
      done: '40000', batches: 4, message, lastOrders: [],
      autoResume: { until: validUntil, generic: true, continuousRepriceUntil: validUntil },
      pending: { venue: 'OKX', symbol: b, side: 'SELL', tif: 'POC', orderType: 'LIMIT', reduceOnly: false,
        qty: '10000000', price: '0.0000101001', text: 'pepe-making' } };
    body.pendingId = 'pepe-1';
    body.pendingFill = '0';
    body.ownedPair = pair;
    body.ownedBySymbol = { [a]: '40000', [b]: '-40000000' };
    body.account.positionsBySymbol = { ...body.ownedBySymbol };
    body.account.openOrders = [{ ...body.job.pending, id: body.pendingId, at: body.job.updatedAt,
      filled: '0', average: null, terminal: false, status: 'OPEN' }];
    // 直达合约尚未创建任务，替身须像 portfolio-risk.view 一样同步投影当前账本。
    body.historyLoaded = true;
    body.portfolio.pairs = [{
      key: pairKey(pair), pair, revision: body.revision, saved: false, job: body.job, pending: true,
      ownedA: body.ownedBySymbol[a], ownedB: body.ownedBySymbol[b], residual: false, pendingLeverage: false,
      adl: false, rebalance: false, reservedUsd: '0', exposureUsd: '804', pnlUsd: null,
      spreadBps: '100', at: body.market.gate.at, notice: body.notice,
    }];
    await reply(route, body);
  });
  return { page, orders, message, open: () => page.goto(site.origin + '/#/crossex/' + a + '/' + b) };
}

test('CrossEx PEPE 加仓预览区分主腿和首批挂单，风险常显，展开与返回不发单，1280 / 390', async t => {
  let account;
  const { page, orders, open } = await pepeMakerPage(t, async (route, body) => {
    const { job, portfolio } = body;
    Object.assign(job, { status: 'stopped', pending: null, message: '已停止' });
    delete job.autoResume;
    delete body.pendingId;
    delete body.pendingFill;
    Object.assign(job.plan, { qty: '2000000', slice: '50000', intervalSec: 2, spreadBps: '1', hedgeOrderType: 'market' });
    portfolio.pairs[0].pending = false;
    account = body.account;
    account.openOrders = [];
    await route.fulfill({ json: body });
  });
  await page.route('**/api/crossex/preview', async route => {
    const { plan } = route.request().postDataJSON();
    await route.fulfill({ json: { plan, account, expiresAt: Date.now() + 30_000, previewId: 'add-pepe',
      pricing: { errors: [], next: '50000', nextB: '50000000', shortLimit: '0.0000101001',
        shortEstimate: '0.01', orderIM: '750.47', requiredMargin: '755.56' } } });
  });
  const writes = [];
  page.on('request', req => { if (req.url().includes('/write/crossex/')) writes.push(req.url()); });
  await open();
  const ticket = page.locator('.cx-ticket');
  const preview = ticket.locator('.cx-preview');
  await ticket.getByText('沿用上次开仓参数加仓').click();
  await ticket.getByText('预览实盘加仓').click();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxView(page, '委托');
    await preview.getByText(/实盘加仓预览 · 剩余/).waitFor();
    const text = await preview.innerText();
    assert.match(text, /主腿 BN 1000PEPE 多 \+ OKX PEPE 空 · 1:1000 数量/);
    assert.match(text, /主腿持仓 40,000 \+ 2,000,000 = 2,040,000 1000PEPE/);
    assert.match(text, /每批最多 50,000 1000PEPE，间隔 2 秒/);
    assert.match(text, /挂单准入价差 1 bp，挂单前对冲滑点上限 10 bp/);
    assert.match(text, /OKX PEPE 空 50,000,000 PEPE（普通 Maker 挂单价 0\.0000101001 USDT）/);
    assert.match(text, /BN 1000PEPE 多 市价立即对冲.*0\.01 USDT，无保护限价/);
    assert.equal(text.match(/无保护限价/g)?.length, 1);
    assert.match(text, /750\.47 USD[\s\S]*755\.56 USD/);
    assert.match(text, /单批最多 50,000 1000PEPE 未对冲.*残腿.*可能低于门槛/);
    assert.match(text, /24 小时授权内持续追价[\s\S]*优先补差/);
    assert.doesNotMatch(text, /至少 3 次/);
    await preview.getByText('返回修改').scrollIntoViewIfNeeded();
    await layout(page, size.width + '-pepe-add');
    if (size === mobile && process.env.TP_CROSSEX_SCREENSHOTS) await preview.screenshot({ path: 'output/playwright/crossex-preview-' + size.width + '.png', caret: 'initial' });
    await preview.locator('summary').click();
    await preview.getByText(/至少 3 次.*至少 3 秒.*只减本批.*证据不全转人工/).waitFor();
    await layout(page, size.width + '-pepe-add-rules');
    await preview.locator('summary').click();
  }
  await preview.getByText('返回修改').click();
  assert.equal(await preview.count(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx PEPE 旧均价争议按已确认版本核实归属并停止，1280 / 390', async t => {
  let binding, review = 'pepe';
  const { page, orders, open } = await pepeMakerPage(t, async (route, body) => {
    binding = body.bindingVersion;
    body.reviewBatch = review;
    body.revision = 42;
    body.account.openOrders = [];
    body.pendingId = null;
    Object.assign(body.job.plan, { qty: '2000000', slice: '50000', hedgeOrderType: 'market' });
    Object.assign(body.job, { status: 'review', done: '500000', startOwned: '8167000', batches: 10,
      pending: null, autoResume: undefined, message: '对冲原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓' });
    const { legA, legB } = body.job.plan.pair;
    body.ownedBySymbol = { [legA.symbol]: '8667000', [legB.symbol]: '-8667000000' };
    body.account.positionsBySymbol = body.ownedBySymbol;
    Object.assign(body.portfolio.pairs[0], { pending: false, revision: 42, ownedA: '8667000', ownedB: '-8667000000' });
    await route.fulfill({ json: body });
  });
  const writes = [];
  await page.route('**/api/trade-requests/v1/write/crossex/control', async route => {
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { message: '已确认替身操作' } });
  });
  await open();
  const task = page.locator('.cx-progress'), dialog = page.getByRole('dialog');
  const stop = task.getByRole('button', { name: '核实归属并停止', exact: true });
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxTask(page);
    await task.getByText(/对冲均价可能被截短/).waitFor();
    assert.equal(await task.getByRole('progressbar').getAttribute('aria-valuetext'), '25%');
    assert.ok(await task.evaluate(el => el.scrollWidth <= el.clientWidth));
    await layout(page, size.width + '-pepe-stop');
    await stop.click();
    assert.match(await dialog.innerText(), /逐笔成交.*3 秒.*永久停止.*保留现有仓位.*不会下单、撤单或平仓/);
    await layout(page, size.width + '-pepe-stop-confirm');
    if (size === viewport) await dialog.getByRole('button', { name: '取消' }).click();
  }
  assert.equal(writes.length, 0);
  await dialog.getByRole('button', { name: '确认核实归属并停止' }).click();
  await page.getByText('已确认替身操作', { exact: true }).first().waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, 'stop');
  assert.equal(writes[0].jobId, 'pepe-task');
  assert.equal(writes[0].revision, 42);
  assert.equal(writes[0].bindingVersion, binding);
  review = 'unsettled';
  await page.reload();
  await cxTask(page);
  await task.getByText(/未核清前无法停止并保留归属/).waitFor();
  assert.equal(await stop.count(), 0);
  assert.equal(orders.length, 0);
});

test('CrossEx PEPE 分批挂单按当前回号显示，保留规则、原号及账实差异，1280 / 390', async t => {
  let mode = 'normal';
  const { page, orders, message, open } = await pepeMakerPage(t, async (route, body) => {
    if (mode === 'missing-row') body.portfolio.pairs = [];
    if (mode === 'mismatch') body.account.positionsBySymbol[body.job.pending.symbol] = '-41000000';
    if (mode === 'stale') body.account.at -= 7000;
    await route.fulfill({ json: body });
  });
  await open();
  await cxTask(page);
  const task = page.locator('.cx-progress');
  const toggle = name => task.getByRole('button', { name, exact: true }).click();
  await task.getByText('挂单在途').waitFor();
  assert.equal(await task.getByRole('progressbar').getAttribute('aria-valuetext'), '40%');
  assert.equal(await task.getByText('本模块 = 实仓').count(), 2);
  assert.equal(await task.getByText(/1:1000/).count(), 1);
  assert.match(await task.innerText(), /实际敞口待核，请勿重复下单/);
  assert.doesNotMatch(await task.innerText(), /等待重挂|pepe-making|连续至少 3 次/);
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await task.getByText('卖出 10,000,000 PEPE').waitFor();
    await task.getByText('@ 0.0000101001 USDT').waitFor();
    await task.getByText('+40,000 1000PEPE').waitFor();
    await task.getByText('-40,000,000 PEPE').waitFor();
    assert.ok(await task.evaluate(el => el.scrollWidth <= el.clientWidth));
    await layout(page, size.width + '-pepe-active');
    await cxDepth(page);
    await page.locator('.cx-depth').waitFor();
    assert.ok(await page.locator('.cx-depth').evaluate(el => el.scrollWidth <= el.parentElement.clientWidth));
    await cxTask(page);
  }
  await toggle('执行参数');
  await task.getByText(/优先补差.*至少 3 次.*至少 3 秒.*证据不全转人工/).waitFor();
  await toggle('任务记录');
  await task.getByText(message).waitFor();
  await toggle('委托详情');
  await task.getByText(/原号 pepe-making，订单号 pepe-1/).waitFor();
  await toggle('委托详情');
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  mode = 'missing-row';
  await refresh();
  await task.locator('.callout.warning').getByText(/原号 pepe-making，订单号 pepe-1/).waitFor();
  assert.equal(await task.getByText('挂单在途').count(), 0);
  mode = 'normal';
  await refresh();
  await task.getByText('挂单在途').waitFor();
  mode = 'mismatch';
  await refresh();
  await task.getByText('与本模块不一致').waitFor();
  await task.getByText('-41,000,000 PEPE').waitFor();
  await task.locator('.callout').getByText(/原号 pepe-making，订单号 pepe-1/).waitFor();
  assert.equal(await task.getByText('本模块 = 实仓').count(), 0);
  mode = 'stale';
  await refresh();
  await task.getByText('上次实仓').first().waitFor();
  assert.equal(await task.getByText('本模块 = 实仓').count(), 0);
  assert.deepEqual(orders, []);
});

test('CX-FRESHNESS 账户读数延迟 6650 毫秒返回时仍需关注，下次读取在途不续期，1280 / 390', { timeout: 30000 }, async t => {
  let phase = 'ready';
  const next = Promise.withResolvers();
  const { page, orders, open } = await pepeMakerPage(t, async (route, body) => {
    body.account.at = body.now;
    if (phase === 'hold') return next.resolve({ route, body });
    if (phase === 'slow') {
      phase = 'hold';
      body.job.batches = 5;
      await new Promise(resolve => setTimeout(resolve, 6650));
    }
    await route.fulfill({ json: body });
  });
  await open();
  await cxTask(page);
  const task = page.locator('.cx-progress');
  const board = page.locator('.cx-workbench');
  const refresh = () => board.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await task.getByText('挂单在途').waitFor();
  phase = 'slow';
  await refresh();
  await task.getByText('对冲成交 5 笔').waitFor({ timeout: 12000 });
  const held = await next.promise;
  assert.equal(await task.getByText('挂单在途').count(), 0);
  assert.match(await board.locator('.cxw-tabs').innerText(), /需关注\s*1/);
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await cxTask(page);
    await board.locator('.cxw-connection').getByText('待刷新').waitFor();
    await task.locator('.callout.warning').getByText(/原号 pepe-making，订单号 pepe-1/).waitFor();
    assert.ok(await task.getByRole('button', { name: '暂停', exact: true }).isEnabled());
    assert.ok(await task.getByRole('button', { name: '停止任务' }).isEnabled());
    assert.ok(await board.locator('.cxw-halt').isEnabled());
    await layout(page, size.width + '-pepe-slow');
  }
  phase = 'ready';
  await hidden(page, true);
  await hidden(page, false);
  await task.getByText('挂单在途').waitFor();
  held.body.bindingVersion = 'old-binding';
  held.body.pendingConflict = true;
  await lateReply(held.route, held.body);
  assert.ok(await task.getByText('挂单在途').isVisible());
  assert.deepEqual(orders, []);
});

test('CX-RESUME-VIEW 手动恢复后普通 Maker 与 RPI 的本单活单显示在途，缺失活单仍警示，1280 / 390', async t => {
  let rpi = false, missing = false;
  const message = '已恢复，将重新检查两腿';
  const { page, orders, open } = await pepeMakerPage(t, async (route, body) => {
    const { job, account } = body;
    job.message = message;
    job.plan.mode = rpi ? 'rpi' : 'maker';
    if (rpi) {
      body.market.short.rule.supportRpi = true;
      delete job.autoResume.continuousRepriceUntil;
    }
    body.pendingId = '2249543521423616';
    const batch = '11111111-1111-4111-8111-111111111111';
    const text = (rpi ? 'cx-r-' : 'cx-m-') + batch;
    job.genericRepair = { batch, binding: body.bindingVersion, until: job.validUntil, pair: pairKey(job.plan.pair),
      beforeA: '40000', beforeB: '-40000000', beforeDone: job.done, maxA: job.plan.slice, maxB: job.pending.qty,
      hedged: '0', reduced: '0', reductions: 0, priorReductions: 0 };
    Object.assign(job.pending, { text, tif: rpi ? 'RPI' : 'POC' });
    if (missing) account.openOrders = [];
    else Object.assign(account.openOrders[0], job.pending, { id: body.pendingId });
    await route.fulfill({ json: body });
  });
  await open();
  const task = page.locator('.cx-progress');
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    rpi = size === mobile;
    missing = false;
    if (rpi) await refresh();
    await cxTask(page);
    await task.getByText('挂单在途').waitFor();
    assert.equal(await page.locator('.cxw-attention').count(), 0);
    assert.doesNotMatch(await task.innerText(), /已恢复，将重新检查两腿/);
    await task.getByRole('button', { name: '委托详情' }).click();
    await task.locator('.cx-job-detail').getByText(rpi ? /原号 cx-r-.*2249543521423616/ : /原号 cx-m-.*2249543521423616/).waitFor();
    await task.getByRole('button', { name: '委托详情' }).click();
    await task.getByRole('button', { name: '任务记录' }).click();
    await task.locator('.cx-job-detail').getByText(message).waitFor();
    await task.getByRole('button', { name: '任务记录' }).click();
    await layout(page, size.width + '-pepe-resume');
    missing = true;
    await refresh();
    await task.locator('.callout.warning').getByText(rpi ? /原号 cx-r-/ : /原号 cx-m-/).waitFor();
    assert.equal(await task.getByText('挂单在途').count(), 0);
  }
  assert.deepEqual(orders, []);
});

test('CrossEx PEPE 显式市价与快速成交建议，1280 / 390 只改草稿', async t => {
  const { site, page, items, orders } = await pepeSite(t);
  await page.goto(site.origin + '/#/crossex/' + items.map(x => x.symbol).join('/'));
  await expectVenues(page, 'Binance', 'OKX');
  await page.getByRole('button', { name: '普通 Maker 挂单 + IOC 对冲', exact: true }).click();
  const fill = page.getByRole('button', { name: '填入快速成交参考值' });
  assert.equal(await fill.count(), 0);
  await page.getByLabel('主腿参考金额').fill('20');
  const hedge = page.getByRole('group', { name: '对冲方式' });
  assert.equal(await hedge.getByRole('button', { name: '限价 IOC' }).getAttribute('aria-pressed'), 'true');
  await hedge.getByRole('button', { name: '市价（无保护限价）' }).click();
  await page.getByLabel('挂单前对冲滑点上限').waitFor();
  const threshold = page.getByLabel('挂单准入价差');
  await threshold.fill('200');
  const group = page.getByRole('group', { name: '快速成交参考' });
  await group.getByText('100.1 bp', { exact: true }).waitFor({ timeout: 6000 });
  assert.match(await group.innerText(), /建议挂单准入价差/);
  assert.equal(await group.getByLabel('最低价差').count(), 0, '保持最低价差标签归原输入框独占');
  assert.equal(await threshold.inputValue(), '200');
  await fill.click();
  assert.equal(await threshold.inputValue(), '100.1');
  await layout(page, '1280-pepe-quick');
  await page.setViewportSize(mobile);
  await cxView(page, '委托');
  await page.getByRole('group', { name: '挂单腿', exact: true }).getByRole('button', { name: /OKX PEPE/ }).click();
  await group.getByText('100.1 bp', { exact: true }).waitFor({ timeout: 6000 });
  await layout(page, '390-pepe-quick');
  assert.equal(orders.length, 0);
});

test('CrossEx 导入 PEPE 后按每币单价显示价差，保留交易所原始盘口和空金额', async t => {
  const { site, page, items, orders, nextFunding } = await pepeSite(t);
  await page.goto(site.origin + '/#/crossex/' + items.map(x => x.symbol).join('/'));
  await expectVenues(page, 'Binance', 'OKX');
  await cxDepth(page);
  await page.getByText(/价差按每 PEPE 计算/).waitFor();
  const okx = page.locator('.cx-quote').filter({ hasText: 'OKX PEPE' });
  await okx.getByText('0.00346%', { exact: true }).waitFor();
  const localTime = await page.evaluate(at => new Date(at).toLocaleString(), nextFunding);
  await okx.getByText('下次 ' + localTime, { exact: true }).waitFor();
  const amount = page.getByLabel('主腿参考金额');
  assert.equal(await amount.inputValue(), '');
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '100 bp');
  await layout(page, '1280-pepe');
  await amount.fill('20');
  await page.getByText('本批开仓价差').waitFor();
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '100 bp');
  await page.setViewportSize(mobile);
  await layout(page, '390-pepe');
  assert.equal(await okx.getByText('0.00346%', { exact: true }).isVisible(), true);
  await cxView(page, '风险');
  await page.locator('.cx-rules summary').click();
  await page.locator('.cx-rules').getByText('5 / 0.0000000001', { exact: true }).waitFor();
  await page.setViewportSize(viewport);
  await page.goto(site.origin + '/#/crossex/' + items.map(x => x.symbol).reverse().join('/'));
  await expectVenues(page, 'OKX', 'Binance');
  assert.equal(await amount.inputValue(), '');
  await cxView(page, '风险');
  await page.getByText('展开详情', { exact: true }).click();
  await page.locator('.cx-rebalance-grid').getByText('1:0.001 数量', { exact: true }).waitFor();
  await cxPick(page);
  const ratio = page.getByLabel('腿B / 腿A 倍数');
  assert.equal(await ratio.inputValue(), '0.001');
  await page.getByRole('button', { name: '互换两条腿' }).click();
  assert.equal(await ratio.inputValue(), '1000');
  assert.equal(await ratio.isEditable(), false);
  await page.getByRole('button', { name: '互换两条腿' }).click();
  assert.equal(await ratio.inputValue(), '0.001');
  assert.deepEqual(orders, []);
});

test('CrossEx 只列本组实仓，PEPE 双腿按原合约展示，归零和快照中断保留待核记录，1280 / 390', async t => {
  const { site, service, flags, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'pepe-positions', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const bn = 'BINANCE_FUTURE_1000PEPE_USDT', ok = 'OKX_FUTURE_PEPE_USDT';
  const owned = { [bn]: '30000', [ok]: '-30000000' };
  flags.positionsBySymbol = { ...owned, GATE_FUTURE_BTC_USDT: '0' };
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items: [
    { symbol: bn, venue: 'BINANCE', base: '1000PEPE', quote: 'USDT', supportCross: true },
    { symbol: ok, venue: 'OKX', base: 'PEPE', quote: 'USDT', supportCross: true },
  ] } }));
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    body.ownedBySymbol = owned;
    if (body.account) {
      body.account.positionDetailsBySymbol = {
        [bn]: { qty: owned[bn], entryPrice: '0.003752966667', markPrice: '0.00375533', notional: '112.66', unrealizedPnl: '0.0709' },
        [ok]: { qty: owned[ok], entryPrice: '0.000003753', markPrice: '0.0000037518', notional: '112.55', unrealizedPnl: '0.036' },
      };
      body.market.gate.funding = '-0.00026421';
      body.market.short.funding = '-0.000154075';
    }
    await route.fulfill({ json: body });
  });
  await page.goto(site.origin + '/#/crossex/' + bn + '/' + ok);
  await cxView(page, '风险');
  const panel = page.locator('.cx-positions-panel');
  const rows = panel.locator('.cx-pos-table tbody tr');
  await panel.getByText('实仓 / 本模块（标的数量）').waitFor();
  await rows.nth(0).getByText('30000 / 30000 1000PEPE').waitFor();
  await rows.nth(0).getByText('0.003752966667').waitFor();
  await rows.nth(0).getByText('-0.026421%').waitFor();
  await rows.nth(1).getByText('-30000000 / -30000000 PEPE').waitFor();
  await rows.nth(1).getByText('-0.0154075%').waitFor();
  assert.deepEqual(await rows.locator('td:first-child small').allTextContents(), [bn, ok]);
  assert.equal(await panel.getByRole('meter').count(), 2);
  assert.equal(await panel.locator('.cx-funding-strip').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /KORU|三腿|切至 .* 查看/);
  await layout(page, '1280-pepe-positions');
  await page.setViewportSize(mobile);
  await layout(page, '390-pepe-positions');
  const refresh = () => page.getByRole('button', { name: '刷新', exact: true }).click();
  flags.positionsBySymbol = { [bn]: '0', [ok]: '0' };
  await refresh();
  await panel.getByText(/实仓中未见以下持仓/).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await panel.locator('.cx-scroll-hint, .table-empty').count(), 0);
  assert.match(await panel.innerText(), /BINANCE_FUTURE_1000PEPE_USDT 本模块 30000 1000PEPE/);
  flags.accountOffline = true;
  await refresh();
  await panel.getByText('等待账户快照').waitFor();
  await panel.getByText(/实仓待核/).waitFor();
  assert.match(await panel.innerText(), /OKX_FUTURE_PEPE_USDT 本模块 -30000000 PEPE/);
  assert.doesNotMatch(await panel.innerText(), /空仓|当前没有持仓|KORU/);
  assert.deepEqual(orders, []);
});

test('CrossEx 从价差打开只选合约，切换方向抛弃旧金额，目录失败后可重试', async t => {
  const { site, service, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'entry-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const writes = [], pairs = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.includes('/crossex/') && request.method() !== 'GET') writes.push(url.pathname);
    if (url.pathname === '/api/crossex/state') pairs.push(url.searchParams.get('pair'));
  });
  const refreshes = [];
  await page.route('**/api/crossex/catalog?*', route => {
    const refresh = new URL(route.request().url()).searchParams.get('refresh');
    refreshes.push(refresh);
    return route.fulfill({ json: {
      stale: false, error: null, items: (refreshes.length >= 3 ? ['BINANCE', 'BYBIT'] : ['BINANCE']).map(venue =>
        ({ venue, symbol: venue + '_FUTURE_ETH_USDT', base: 'ETH', quote: 'USDT' })),
    } });
  });
  await page.goto(site.origin + '/#/crossex/BINANCE_FUTURE_ETH_USDT/BYBIT_FUTURE_ETH_USDT');
  const missing = page.getByText('CrossEx 在售目录未收录 Bybit ETH/USDT');
  await missing.waitFor();
  assert.deepEqual(pairs, []);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await missing.waitFor();
  assert.deepEqual(pairs, []);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expectVenues(page, 'Binance', 'Bybit');
  assert.equal(await page.getByRole('navigation', { name: 'CrossEx 区域定位', includeHidden: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '详细面板', includeHidden: true }).count(), 0);
  assert.deepEqual(refreshes, [null, '1', '1']);
  assert.deepEqual(JSON.parse(pairs[0]).legA, { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'LONG' });
  assert.deepEqual(JSON.parse(pairs[0]).legB, { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' });
  const amount = page.getByLabel('主腿参考金额');
  assert.equal(await amount.inputValue(), '');
  assert.equal(await page.getByRole('button', { name: '预览实盘开仓' }).isDisabled(), true);
  await cxDepth(page);
  await page.getByText('一档参考开仓价差').waitFor();
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '0 bp');
  assert.equal(await page.locator('.cx-rules').getAttribute('open'), null);
  assert.equal(await page.locator('.cx-preset-row').count(), 0);
  assert.equal(await page.locator('.cx-dividend').count(), 0);
  await layout(page, '1280-entry');
  await amount.fill('1000');
  await page.getByText('本批开仓价差').waitFor();
  await page.setViewportSize(mobile);
  await layout(page, '390-entry');
  assert.doesNotMatch(await page.locator('.cx-ticket').innerText(), /股 ETH/);
  await page.locator('.cxw-depth > summary').click();
  await cxView(page, '总览');
  assert.equal(await page.locator('.cx-ticket').isVisible(), false);
  await cxView(page, '委托');
  const tradeTab = page.getByRole('navigation', { name: '工作台快捷入口' }).getByRole('button', { name: '委托', pressed: true });
  assert.ok(await tradeTab.evaluate(el => el === document.activeElement));
  assert.equal(await amount.inputValue(), '1000');
  assert.ok(await page.locator('.cx-ticket').evaluate(el => el.getBoundingClientRect().top < innerHeight / 2));
  flags.positionsBySymbol = { BINANCE_FUTURE_ETH_USDT: '2' };
  await page.goto(site.origin + '/#/crossex/BYBIT_FUTURE_ETH_USDT/BINANCE_FUTURE_ETH_USDT');
  await expectVenues(page, 'Bybit', 'Binance');
  await cxView(page, '风险');
  await page.locator('.cx-pos-table').getByText(/2 \/ 0 ETH/).waitFor();
  const positions = page.locator('.cx-positions-panel');
  await positions.getByText('与本模块不一致').waitFor();
  assert.equal(await positions.locator('.cx-pos-table tbody tr').count(), 1);
  assert.doesNotMatch(await positions.innerText(), /KORU|三腿/);
  // 调仓标题包含两腿名称，实仓表只能列出有持仓的 Binance。
  assert.deepEqual(await positions.locator('.cx-pos-table tbody td:first-child small').allTextContents(), ['BINANCE_FUTURE_ETH_USDT']);
  assert.doesNotMatch(await positions.locator('.cx-pos-table').innerText(), /Bybit ETH/);
  assert.equal(await positions.locator('.cx-funding-strip').count(), 0);
  await cxView(page, '委托');
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(writes, []);
});

test('CrossEx 导入 KORU 后双向切换空腿，Maker 保护价与滑点提示跟随当前场所', async t => {
  const { site } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: ['GATE', 'OKX', 'BINANCE'].map(venue =>
      ({ venue, symbol: venue + '_FUTURE_KORU_USDT', base: 'KORU', quote: 'USDT' })),
  } }));
  const ticket = page.locator('.cx-ticket');
  for (const venue of ['OKX', 'BINANCE']) {
    await page.goto(site.origin + '/#/crossex/GATE_FUTURE_KORU_USDT/' + venue + '_FUTURE_KORU_USDT');
    await ticket.getByRole('button', { name: /普通 Maker 挂单/ }).click();
    for (const target of venue === 'OKX' ? ['OKX', 'Binance'] : ['Binance', 'OKX']) {
      await ticket.getByRole('button', { name: target, exact: true }).click();
      const market = target === 'Binance';
      await ticket.getByText(market ? /在 BN KORU 空 市价对冲（无保护限价）/ : /在 OKX KORU 空 限价 IOC 对冲/).waitFor();
      assert.equal(await ticket.getByLabel('挂单前对冲滑点上限').count(), market ? 1 : 0);
    }
  }
});

test('Gate × Hyperliquid PUMP 主盘直链可双向预览和确认，成交后只减平仓，1280 / 390', { timeout: 55000 }, async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  for (const reverse of [false, true]) {
    const { site, service, flags, orders, books } = await tradingSite(t, { GATE: '5', BINANCE: '5', OKX: '5' });
    await service.command('setup', {
      confirm: true, requestId: 'pump-hl-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
      credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    }, 'fixture');
    const page = await openPage(t, browser, site, reverse ? mobile : viewport);
    const { feed } = pumpFeed();
    flags.positionsBySymbol = { [gate]: '0', [hl]: '0' };
    flags.assetPrices = { USDC: '0.999' };
    flags.readPair = pair => feed.readPair(pair, true);
    const symbols = reverse ? [hl, gate] : [gate, hl];
    const items = symbols.map(symbol => ({ symbol, base: 'PUMP', venue: symbol.split('_')[0],
      quote: symbol === gate ? 'USDT' : 'USDC', tag: '', supportCross: true,
      maxLimit: symbol === gate ? '230000000' : null, maxMarket: symbol === gate ? '230000000' : null }));
    await page.route('**/api/crossex/catalog*', route => route.fulfill({ json: { stale: false, items } }));
    await page.goto(site.origin + '/#/crossex/' + symbols.join('/'));
    const btn = name => page.getByRole('button', { name, exact: true });
    const ticket = page.locator('.cx-ticket');
    await ticket.getByText(/Hyperliquid 永续支持普通挂单/).waitFor({ timeout: 5000 });
    assert.equal(await page.getByLabel('主腿参考金额').inputValue(), '');
    assert.equal(await btn('双 FOK').isDisabled(), true);
    assert.equal(await btn('普通 Maker 挂单 + IOC 对冲').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByText(/当前组合仅供查看行情/).count(), 0);
    await btn('按数量').click();
    await btn('单次').click();
    await ticket.getByLabel('主腿总数量').fill('10000');
    await page.evaluate(() => window.scrollTo(0, 0));
    await layout(page, (reverse ? '390' : '1280') + '-pump-hl');
    await btn('预览实盘开仓').click();
    await ticket.locator('.cx-preview').waitFor({ timeout: 5000 });
    const fees = ticket.getByRole('region', { name: '下单前后对照' });
    await fees.getByText('首批手续费参考').waitFor({ timeout: 5000 });
    await fees.getByText(/Maker 假设 7.5 bp/).waitFor({ timeout: 5000 });
    await fees.getByText(/Taker 假设 7.5 bp/).waitFor({ timeout: 5000 });
    await btn('确认实盘计划').click();
    const confirm = await page.locator('dialog.tp-dialog[open]').innerText();
    assert.match(confirm, /HL PUMP.*USDC/);
    assert.match(confirm, /Gate PUMP.*USDT/);
    const writes = [];
    page.on('request', req => {
      if (req.method() === 'POST' && /\/write\/crossex\/(start|control|rebalance-config)$/.test(req.url())) {
        writes.push(req.postDataJSON()?.action ?? req.url().split('/').at(-1));
      }
    });
    const push = native => {
      const at = Date.now();
      books.push('BINANCE', {
        now: at, gate: null, rpi: null, withdrawn: { gate: 0, hedge: 0, rpi: 0 },
        hedge: { at, native, bids: [['0.003001', '100000']], asks: [['0.003002', '100000']] },
        specs: { hedge: { at, native, value: '1', step: '1', tick: '0.000001' } },
      }, { legASymbol: gate, legBSymbol: hl });
    };
    const conflict = async (previous = '委托') => {
      push('xyz:PUMP');
      await page.locator('dialog.tp-dialog[open]').waitFor({ state: 'hidden', timeout: 3000 });
      if (previous !== '委托') await cxView(page, '盘口');
      await page.getByText(/暂时无法确认 Hyperliquid 主盘/).waitFor({ timeout: 5000 });
      if (previous !== '委托') await cxView(page, previous);
    };
    if (!reverse) {
      await conflict();
      assert.equal(await ticket.count(), 0);
      push('PUMP');
      await btn('预览实盘开仓').waitFor({ timeout: 5000 });
      assert.equal(await ticket.locator('.cx-preview').count(), 0);
      assert.deepEqual(writes, []);
      assert.equal(orders.length, 0);
      await btn('预览实盘开仓').click();
      await btn('确认实盘计划').click();
    }
    assert.equal(orders.length, 0);
    await btn('确认发送实盘委托').click();
    await cxTask(page);
    await page.locator('.cx-progress').waitFor({ timeout: 5000 });
    if (!reverse) {
      const progress = page.locator('.cx-progress');
      const resume = progress.getByRole('button', { name: '继续执行', exact: true });
      await progress.getByRole('button', { name: '暂停', exact: true }).click({ timeout: 5000 });
      await btn('确认暂停').click();
      await resume.click({ timeout: 5000 });
      await btn('确认继续实盘').waitFor({ timeout: 3000 });
      await conflict('任务');
      assert.equal(await resume.isDisabled(), true);
      push('PUMP');
      await cxView(page, '委托');
      await ticket.waitFor({ timeout: 5000 });
      await cxTask(page);
      assert.equal(writes.includes('resume'), false);
      await resume.click({ timeout: 5000 });
      await btn('确认继续实盘').click();
      await progress.getByRole('button', { name: '暂停', exact: true }).waitFor({ timeout: 5000 });
      assert.equal(writes.filter(action => action === 'resume').length, 1);
    }
    await service.tick();
    await btn('刷新').click();
    assert.deepEqual(orders.map(o => [o.symbol, o.side, o.tif, o.qty, o.reduceOnly]), [
      [symbols[0], 'BUY', 'POC', '10000', false], [symbols[1], 'SELL', 'IOC', '10000', false],
    ], service.readonlyState().job?.message);
    await page.locator('.cx-progress').getByText('已完成', { exact: true }).waitFor({ timeout: 5000 });
    if (!reverse) {
      await cxView(page, '风险');
      if (await btn('展开详情').isVisible()) await btn('展开详情').click();
      const toggle = page.locator('.cx-rebalance-actions input[type="checkbox"]');
      await toggle.click({ timeout: 5000 });
      await btn('确认开启自动调仓').waitFor({ timeout: 3000 });
      await conflict('风险');
      push('PUMP');
      await toggle.waitFor({ timeout: 5000 });
      assert.equal(await toggle.isChecked(), false);
      assert.equal(writes.includes('rebalance-config'), false);
      // 模拟已保存的启用状态，核对错盘后不能用旧确认修改生效中的规则。
      const stateUrl = '**/api/crossex/state?*';
      const enabled = async route => {
        const data = await (await route.fetch()).json();
        data.rebalance.config.enabled = true;
        await route.fulfill({ json: data });
      };
      await page.route(stateUrl, enabled);
      await btn('刷新').click();
      await page.locator('.cx-rebalance-actions input:checked').waitFor({ timeout: 5000 });
      await page.locator('.cx-rebalance details.cx-advanced > summary').click({ timeout: 3000 });
      await page.getByLabel('最小偏离 (%)').fill('4.25');
      await btn('保存规则').click();
      await btn('确认保存规则').waitFor({ timeout: 3000 });
      await conflict('风险');
      await page.unroute(stateUrl, enabled);
      push('PUMP');
      await btn('刷新').click();
      await page.locator('.cx-rebalance-actions input:not(:checked)').waitFor({ timeout: 5000 });
      assert.equal(writes.includes('rebalance-config'), false);
    }
    await cxView(page, '委托');
    await btn('只减平仓').click();
    assert.equal(await ticket.getByLabel('主腿总数量').inputValue(), '10000');
    await btn('预览实盘平仓').click();
    await ticket.locator('.cx-preview').waitFor({ timeout: 5000 });
    await btn('确认实盘计划').click();
    assert.match(await page.locator('dialog.tp-dialog[open]').innerText(), /只减/);
    assert.equal(orders.length, 2);
    await btn('确认发送实盘委托').click();
    await cxTask(page);
    await page.locator('.cx-progress').getByText('执行中', { exact: true }).waitFor({ timeout: 5000 });
    await service.tick();
    assert.deepEqual(orders.slice(2).map(o => [o.symbol, o.side, o.tif, o.qty, o.reduceOnly]), [
      [symbols[0], 'SELL', 'POC', '10000', true], [symbols[1], 'BUY', 'IOC', '10000', true],
    ], service.readonlyState().job?.message);
    assert.deepEqual(flags.positionsBySymbol, { [gate]: '0', [hl]: '0' });
  }
});

test('CrossEx 导入 Hyperliquid 主盘，现盘分市场冲突或无规格时隐藏报价', async t => {
  const { site, flags } = await tradingSite(t);
  let native = 'xyz:BTC';
  flags.readPair = pair => {
    const at = Date.now();
    return {
      gate: { ...quote('HYPERLIQUID', at), rule: null, symbol: pair.legA.symbol, bookSpec: native ? { native, at, value: '1' } : undefined },
      short: { ...quote('BYBIT', at), symbol: pair.legB.symbol },
    };
  };
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: ['HYPERLIQUID', 'BYBIT'].map(venue =>
      ({ venue, symbol: venue + '_FUTURE_BTC_USDC', base: 'BTC', quote: 'USDC', tag: '', maxLimit: null, maxMarket: null })),
  } }));
  const writes = [];
  page.on('request', req => {
    if (req.url().includes('/crossex/') && req.method() !== 'GET') writes.push(req.url());
  });
  await page.goto(site.origin + '/#/crossex/HYPERLIQUID_FUTURE_BTC_USDC/BYBIT_FUTURE_BTC_USDC');
  await page.getByText(/当前组合仅供查看行情/).waitFor();
  const warning = page.getByText(/暂时无法确认 Hyperliquid 主盘/);
  await warning.waitFor();
  assert.equal(await page.locator('.cx-quotes, .cx-ticket, .cx-risk, .cx-dividend').count(), 0);
  for (const next of ['BTC', null]) {
    native = next;
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    if (next) {
      await cxDepth(page, true);
      await page.locator('.cx-depth').getByText('买五').waitFor();
    } else await warning.waitFor();
    assert.equal(await page.locator('.cx-ticket, .cx-risk, .cx-dividend').count(), 0);
  }
  assert.deepEqual(writes, []);
});

test('KORU/EWY 隔离其他组合的持仓、比例预填保留止盈、切换修复失败清除旧确认', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'ewy-preview-test', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let kind = 'other', revision = 0, changedBinding = false, writes = 0;
  await page.route('**/crossex/rebalance', route => {
    writes++;
    return route.fulfill({ status: 409, json: { message: '不得发送旧确认' } });
  });
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    if (body.activePair?.legB?.symbol === 'GATE_FUTURE_EWY_USDT') {
      revision = body.revision;
      if (changedBinding) body.bindingVersion = 'new-binding';
      const a = kind === 'reverse' ? '100' : '-100';
      const b = kind === 'both' ? '15' : '0';
      body.ownedPair = kind === 'other' ? { ...body.activePair, ratio: '1' } : body.activePair;
      body.account.positions = body.owned = { GATE: '0', BINANCE: a, OKX: '0' };
      body.account.positionsBySymbol = body.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: a, GATE_FUTURE_EWY_USDT: b };
      body.portfolio.pairs = [{ key: pairKey(body.ownedPair), pair: body.ownedPair, revision, saved: false,
        ownedA: a, ownedB: b, residual: kind !== 'both', pending: false, job: null, adl: false, rebalance: false,
        reservedUsd: '0', exposureUsd: null, pnlUsd: null, spreadBps: null, at: null, notice: null }];
    }
    await route.fulfill({ json: body });
  });
  await page.route('**/api/crossex/rebalance-preview', async route => {
    const { pair, repair } = route.request().postDataJSON();
    if (repair === 'reduce') return route.fulfill({ status: 409, json: { message: '缺口低于起订量' } });
    await route.fulfill({ json: { previewId: 'mock-preview', revision, expiresAt: Date.now() + 30000,
      metrics: { pair, repair, ready: true, needsRebalance: true, orderQty: '15', targetSymbol: pair.legB.symbol,
        orderSide: 'BUY', action: 'add', reduceOnly: false, limitPrice: '130', estimatedNotionalUsd: '1950', driftPct: '100' } } });
  });
  await page.goto(site.origin + '/#/crossex');
  await cxPick(page);
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await cxView(page, '风险');
  const repair = page.getByRole('button', { name: '补齐缺腿' });
  const rows = page.locator('.cx-pos-table tbody tr');
  const refresh = () => page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  for (const [state, qty] of [['other', '-100'], ['reverse', '100']]) {
    kind = state;
    await refresh();
    // 两种异常提示相同，先等实仓方向切换，避免重复核对上一份快照。
    await rows.getByText(qty + ' / ' + qty + ' KORU', { exact: true }).waitFor();
    await page.getByText(/持仓属于其他组合或方向不符/).waitFor();
    assert.equal(await repair.count(), 0);
  }
  kind = 'single';
  await refresh();
  await repair.click();
  await rows.getByText('Binance KORU').waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await page.locator('.cx-funding-strip').count(), 0);
  await page.locator('.cx-rebalance .cx-preview').getByText(/开仓/).waitFor();
  assert.ok(await page.getByRole('button', { name: '平仓 25%' }).isDisabled());
  await page.getByRole('button', { name: '只减风险' }).click();
  await page.locator('.cx-rebalance .cx-preview').waitFor({ state: 'detached' });
  kind = 'both';
  await refresh();
  await rows.getByText('Gate EWY').waitFor();
  assert.equal(await rows.count(), 2);
  await page.getByRole('button', { name: '平仓 25%' }).click();
  await page.locator('.cx-korea-conditions summary').click();
  const profit = page.getByLabel('组合净浮盈止盈 USD');
  await profit.fill('120');
  await page.getByLabel('单批首腿风险上限 USD').fill('5000');
  for (const [name, qty] of [['平仓 50%', '50'], ['全部退出', '100'], ['平仓 25%', '25']]) {
    await cxView(page, '风险');
    await page.getByRole('button', { name }).click();
    assert.equal(await page.getByLabel('主腿总股数').inputValue(), qty);
    assert.equal(await profit.inputValue(), '120');
    assert.equal(await page.getByLabel('单批首腿风险上限 USD').inputValue(), '5000');
  }
  await cxView(page, '风险');
  await layout(page, '1280-ewy-positions');
  await page.setViewportSize(mobile);
  await layout(page, '390-ewy-positions');
  const details = page.locator('.cx-korea details');
  await details.locator('summary').click();
  const original = await details.elementHandle();
  await hidden(page, true);
  const resume = await nextRequest(page, '**/api/crossex/state?*');
  await hidden(page, false);
  const pending = await resume.taken;
  assert.ok(await original.evaluate(node => node.isConnected && node.open));
  assert.ok(await repair.isDisabled());
  assert.equal(await profit.inputValue(), '120');
  await pending.fallback();
  await page.locator('.cx-korea details[open]').waitFor();
  await repair.click();
  await page.getByRole('button', { name: '确认立即调仓' }).click();
  const oldConfirm = page.locator('dialog.tp-dialog[open]').getByRole('button', { name: '确认发送调仓委托' });
  await oldConfirm.waitFor();
  await hidden(page, true);
  const originalRevision = revision;
  changedBinding = true;
  await hidden(page, false);
  await page.locator('.cx-rebalance .cx-preview').waitFor({ state: 'detached' });
  assert.equal(revision, originalRevision);
  await oldConfirm.click();
  await page.getByText(/调仓预览已失效，请重新预览/).waitFor();
  assert.equal(writes, 0);
});

test('CrossEx 更新重启后目录瞬态 503 自动重试恢复，连续失败落错误页后可手动重试，1280 / 390', { timeout: 45_000 }, async t => {
  const { site, service, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'update-retry-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const writes = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.includes('/crossex/') && req.method() !== 'GET') writes.push(url.pathname);
  });

  const pepeA = 'BINANCE_FUTURE_1000PEPE_USDT', pepeB = 'OKX_FUTURE_PEPE_USDT';
  const ethA = 'BINANCE_FUTURE_ETH_USDT', ethB = 'BYBIT_FUTURE_ETH_USDT';
  const solA = 'BINANCE_FUTURE_SOL_USDT', solB = 'BYBIT_FUTURE_SOL_USDT';
  const dogeA = 'BINANCE_FUTURE_DOGE_USDT', dogeB = 'BYBIT_FUTURE_DOGE_USDT';
  const xrpA = 'BINANCE_FUTURE_XRP_USDT', xrpB = 'BYBIT_FUTURE_XRP_USDT';
  flags.readPair = pair => {
    const book = ({ venue, symbol }) => {
      const q = quote(venue, Date.now());
      return { ...q, symbol, rule: { ...q.rule, supportCross: true } };
    };
    return { gate: book(pair.legA), short: book(pair.legB) };
  };

  let pepeCalls = 0, ethCalls = 0, solCalls = 0, dogeCalls = 0, xrpCalls = 0;
  let releasePepeRetry, markPepeRetryStarted;
  const pepeRetryStarted = new Promise(resolve => { markPepeRetryStarted = resolve; });
  const pepeRetryGate = new Promise(resolve => { releasePepeRetry = resolve; });
  await page.route('**/api/crossex/catalog?*', async route => {
    const url = new URL(route.request().url());
    const syms = url.searchParams.get('symbols');
    assert.equal(url.searchParams.get('q'), null);
    if (syms === `${pepeA},${pepeB}`) {
      pepeCalls++;
      if (pepeCalls === 1) {
        return route.fulfill({ status: 503, json: { code: 'catalog_unavailable', message: 'CrossEx 合约目录暂不可用，请稍后重试' } });
      }
      if (pepeCalls === 2) markPepeRetryStarted();
      await pepeRetryGate;
      return route.fulfill({
        json: {
          stale: false, error: null,
          items: [
            { venue: 'BINANCE', symbol: pepeA, base: '1000PEPE', quote: 'USDT', supportCross: true },
            { venue: 'OKX', symbol: pepeB, base: 'PEPE', quote: 'USDT', supportCross: true },
          ],
        },
      });
    }
    if (syms === `${ethA},${ethB}`) {
      ethCalls++;
      if (ethCalls <= 4) {
        return route.fulfill({ status: 503, json: { code: 'catalog_unavailable', message: 'CrossEx 合约目录暂不可用，请稍后重试' } });
      }
      return route.fulfill({
        json: {
          stale: false, error: null,
          items: [
            { venue: 'BINANCE', symbol: ethA, base: 'ETH', quote: 'USDT', supportCross: true },
            { venue: 'BYBIT', symbol: ethB, base: 'ETH', quote: 'USDT', supportCross: true },
          ],
        },
      });
    }
    if (syms === `${solA},${solB}`) {
      solCalls++;
      return route.fulfill({ status: 400, json: { code: 'invalid_param', message: 'symbols 参数无效' } });
    }
    if (syms === `${dogeA},${dogeB}`) {
      dogeCalls++;
      if (dogeCalls === 1) {
        return route.fulfill({ status: 503, json: { code: 'catalog_unavailable', message: 'CrossEx 合约目录暂不可用，请稍后重试' } });
      }
      return route.fulfill({
        json: {
          stale: false, error: null,
          items: [
            { venue: 'BINANCE', symbol: dogeA, base: 'DOGE', quote: 'USDT', supportCross: true },
            { venue: 'BYBIT', symbol: dogeB, base: 'DOGE', quote: 'USDT', supportCross: true },
          ],
        },
      });
    }
    if (syms === `${xrpA},${xrpB}`) {
      xrpCalls++;
      if (xrpCalls === 1) {
        return route.fulfill({ json: { stale: true, error: null, items: [] } });
      }
      if (xrpCalls === 2) {
        return route.fulfill({ status: 503, json: { code: 'catalog_unavailable', message: 'CrossEx 合约目录暂不可用，请稍后重试' } });
      }
      return route.fulfill({
        json: {
          stale: false, error: null,
          items: [
            { venue: 'BINANCE', symbol: xrpA, base: 'XRP', quote: 'USDT', supportCross: true },
            { venue: 'BYBIT', symbol: xrpB, base: 'XRP', quote: 'USDT', supportCross: true },
          ],
        },
      });
    }
    return route.fulfill({ json: { stale: false, error: null, items: [] } });
  });

  // 1) 首包 503：展示自动重试加载态，在途重试期间切后台再切回不提前消耗重试次数、不跳转 2/3，最终自动恢复
  await page.goto(`${site.origin}/#/crossex/${pepeA}/${pepeB}`);
  await page.getByText('合约目录暂时不可用，正在第 1/3 次自动重试…').waitFor();
  assert.equal(await page.getByText('无法带入 CrossEx 组合').count(), 0);
  assert.equal(await page.getByText('执行器内部错误').count(), 0);
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize(viewport);
  await pepeRetryStarted;
  await hidden(page, true);
  await page.getByText('合约目录暂时不可用，正在第 1/3 次自动重试…').waitFor();
  assert.equal(await page.getByText(/2\/3/).count(), 0);
  assert.equal(await page.getByText('无法带入 CrossEx 组合').count(), 0);
  releasePepeRetry();
  await hidden(page, false);
  await expectVenues(page, 'Binance', 'OKX');
  assert.equal(pepeCalls, 3); // 首包 503 + 后台打断的重试 #1 + 回前台续跑的重试 #1

  // 2) 等待重试期间点击「立即重试」立刻恢复并取消原定时器（无多余请求）
  await page.goto(`${site.origin}/#/crossex/${dogeA}/${dogeB}`);
  await page.getByText('合约目录暂时不可用，正在第 1/3 次自动重试…').waitFor();
  await page.getByRole('button', { name: '立即重试', exact: true }).click();
  await expectVenues(page, 'Binance', 'Bybit');
  await page.waitForTimeout(1_700);
  assert.equal(dogeCalls, 2);

  // 3) 首包 HTTP 200 stale 不自动重试；手动点「重试」遇 503 清空旧目录并自动重试恢复
  await page.goto(`${site.origin}/#/crossex/${xrpA}/${xrpB}`);
  await page.getByText('无法带入 CrossEx 组合').waitFor();
  await page.getByText('合约目录不可用或已过期').waitFor();
  assert.equal(xrpCalls, 1);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByText('合约目录暂时不可用，正在第 1/3 次自动重试…').waitFor();
  await expectVenues(page, 'Binance', 'Bybit');
  assert.equal(xrpCalls, 3);

  // 4) 连续 4 次 503（初始 + 3 次自动重试）落错误页且不显示“执行器内部错误”，手动重试恢复
  await page.goto(`${site.origin}/#/crossex/${ethA}/${ethB}`);
  await page.getByText('无法带入 CrossEx 组合').waitFor({ timeout: 25_000 });
  assert.equal(ethCalls, 4);
  await page.getByText('CrossEx 合约目录暂不可用，请稍后重试').waitFor();
  assert.equal(await page.getByText('执行器内部错误').count(), 0);
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize(viewport);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expectVenues(page, 'Binance', 'Bybit');
  assert.equal(ethCalls, 5);

  // 5) 400 非瞬态错误立即落错误页且不自动重试
  await page.goto(`${site.origin}/#/crossex/${solA}/${solB}`);
  await page.getByText('无法带入 CrossEx 组合').waitFor();
  await page.getByText('symbols 参数无效').waitFor();
  assert.equal(solCalls, 1);
  assert.deepEqual(writes, []);
});

test('CrossEx 通用双腿可选市价对冲切换、风险提示、预览确认与切换组合后重选，1280 / 390', async t => {
  const { site, service, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'mk-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const bybitSym = 'BYBIT_FUTURE_MAGMA_USDT';
  const bnSym = 'BINANCE_FUTURE_MAGMA_USDT';
  const items = [
    { venue: 'BYBIT', symbol: bybitSym, base: 'MAGMA', quote: 'USDT', supportCross: true },
    { venue: 'BINANCE', symbol: bnSym, base: 'MAGMA', quote: 'USDT', supportCross: true },
  ];
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  flags.readPair = pair => {
    const mk = ({ venue, symbol }, bid, ask) => {
      const q = quote(venue, Date.now());
      return {
        ...q, symbol, bid, ask, mark: ask,
        bids: [[bid, '50000']], asks: [[ask, '50000']],
        rule: { ...q.rule, step: '1', min: '1', tick: '0.0001', maxLimit: '100000', maxMarket: '50000', supportCross: true },
      };
    };
    return { gate: mk(pair.legA, '0.4999', '0.5001'), short: mk(pair.legB, '0.5009', '0.5011') };
  };
  flags.positionsBySymbol = { [bybitSym]: '0', [bnSym]: '0' };

  await page.goto(`${site.origin}/#/crossex/${bybitSym}/${bnSym}`);
  await expectVenues(page, 'Bybit', 'Binance');
  await page.getByRole('button', { name: '普通 Maker 挂单 + IOC 对冲', exact: true }).click();
  const hedgeGroup = page.getByRole('group', { name: '对冲方式' });
  const iocBtn = hedgeGroup.getByRole('button', { name: '限价 IOC', exact: true });
  const marketBtn = hedgeGroup.getByRole('button', { name: '市价（无保护限价）', exact: true });
  assert.equal(await iocBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(await marketBtn.getAttribute('aria-pressed'), 'false');

  await marketBtn.click();
  assert.equal(await marketBtn.getAttribute('aria-pressed'), 'true');
  await page.getByText(/市价对冲不设保护限价/).waitFor();
  await page.getByText(/直接市价对冲（无保护限价）/).waitFor();
  assert.equal(await page.getByRole('button', { name: '只减平仓', exact: true }).count(), 1);
  await page.getByLabel('挂单前对冲滑点上限').waitFor();
  await page.getByLabel('主腿参考金额').fill('50');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, size.width + '-generic-market-hedge');
  }
  await page.setViewportSize(viewport);

  // P1-4：预览返回 hedgeOrderType 与前端不一致时，必须明确报错而不静默吞掉预览
  let interceptMismatch = true;
  await page.route('**/api/crossex/preview', async route => {
    if (!interceptMismatch) return route.continue();
    interceptMismatch = false;
    const res = await route.fetch();
    const body = await res.json();
    delete body.plan.hedgeOrderType;
    await route.fulfill({ status: res.status(), json: body });
  });
  await page.getByRole('button', { name: /预览|获取实盘预览/ }).first().click();
  await page.getByText(/对冲方式或执行模式不一致/).waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 0);

  const previewReq = page.waitForRequest(req => req.url().includes('/api/crossex/preview') && req.method() === 'POST');
  await page.getByRole('button', { name: /预览|获取实盘预览/ }).first().click();
  const previewBody = (await previewReq).postDataJSON();
  assert.equal(previewBody.plan.hedgeOrderType, 'market');
  await page.locator('.cx-preview').getByText(/市价立即对冲.*无保护限价/).waitFor();

  const startReq = page.waitForRequest(req => req.url().endsWith('/crossex/start') && req.method() === 'POST');
  await page.locator('.cx-preview').getByRole('button', { name: /确认发送|确认实盘/ }).click();
  const dialog = page.locator('dialog.tp-dialog[open]');
  await dialog.getByText(/立即发送市价单（无保护限价）/).waitFor();
  await dialog.getByRole('button', { name: '确认发送实盘委托', exact: true }).click();
  const startBody = (await startReq).postDataJSON();
  assert.equal(startBody.hedgeOrderType, 'market');
  await cxTask(page);
  await page.locator('.cx-progress').getByText('普通 Maker + 市价', { exact: true }).waitFor();
  await page.locator('.cx-progress').getByText('市价对冲', { exact: true }).waitFor();
  const activePair = {
    id: 'custom', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'BYBIT', symbol: bybitSym, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: bnSym, side: 'SHORT' },
  };
  assert.equal((await service.state('BINANCE', 'fixture', { pair: activePair })).job?.plan.hedgeOrderType, 'market');

  // P1-5：暂停通用市价对冲任务时，确认弹窗必须明示「触发市价对冲」而非「IOC 对冲」
  await page.locator('.cx-progress').getByRole('button', { name: '暂停', exact: true }).click();
  await dialog.getByText(/触发市价对冲/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /触发 IOC 对冲/);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();

  // 切换到正确配比的 PEPE 组合后重新显式选择市价。
  const pepeA = 'BINANCE_FUTURE_1000PEPE_USDT', pepeB = 'OKX_FUTURE_PEPE_USDT';
  items.push(
    { venue: 'BINANCE', symbol: pepeA, base: '1000PEPE', quote: 'USDT', supportCross: true },
    { venue: 'OKX', symbol: pepeB, base: 'PEPE', quote: 'USDT', supportCross: true },
  );
  await page.goto(`${site.origin}/#/crossex/${pepeA}/${pepeB}`);
  await expectVenues(page, 'Binance', 'OKX');
  await page.getByRole('button', { name: '普通 Maker 挂单 + IOC 对冲', exact: true }).click();
  const pepeMarket = page.getByRole('group', { name: '对冲方式' }).getByRole('button', { name: '市价（无保护限价）', exact: true });
  assert.equal(await pepeMarket.isEnabled(), true);
  await pepeMarket.click();
  assert.equal(await pepeMarket.getAttribute('aria-pressed'), 'true');
  await page.getByText(/市价对冲不设保护限价/).first().waitFor();
});
