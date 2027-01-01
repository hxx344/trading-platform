import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { hidden, lateReply, launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { gate } from '../../test/crossex-hyperliquid-fixture.ts';
import { expectVenues, cxDepth, cxPick, cxTask, cxView, layout, quote, tradingSite } from './crossex-fixture.mjs';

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
