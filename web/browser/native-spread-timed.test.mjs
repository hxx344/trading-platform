import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { summarizeNativePortfolio } from '../../src/dual-leg/native-portfolio.ts';
import { hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

const venues = ['binance', 'bybit'];
const symbol = 'BTCUSDT';
const books = [{ bid: '59999', ask: '60000' }, { bid: '60060', ask: '60061' }];

function portfolio(quantity, rules) {
  const now = Date.now();
  const slot = data => ({ data, receivedAt: now, failedAt: null, error: null });
  const accounts = venues.map((venue, i) => ({
    venue, accountId: '***1234', accountMode: 'standard',
    balance: slot({ currency: 'USDT', equity: '8000', available: '7400', usdt: null }),
    positions: slot(quantity === '0' ? [] : [{
      symbol, side: i ? 'short' : 'long', quantity, contractSize: '1', contracts: quantity,
      entryPrice: '60000', markPrice: '60000', notional: String(Number(quantity) * 60000),
      unrealizedPnl: '0', quoteCurrency: 'USDT', marginMode: 'cross',
    }]),
  }));
  return summarizeNativePortfolio(accounts, rules, venues, now);
}

function details() {
  const leg = i => ({
    ...books[i], side: i ? 'short' : 'long', venue: venues[i], venueName: i ? 'Bybit' : 'Binance',
    venueSymbol: symbol, settleAsset: 'USDT', bound: true, quoteTime: Date.now(), quoteSource: '模拟盘口',
    mid: i ? '60060.5' : '59999.5', markPrice: '60000', bidAskDiff: '1', bidAskPct: 0.0017, bidAskBps: 0.17,
    funding: { intervalHours: 8, rate: null, rate8h: null, annualized: null, nextAt: null },
    spec: { contractSize: '1', quantityStep: '0.001' }, warnings: [], impacts: [],
    topBids: [{ price: books[i].bid, quantity: '1' }], topAsks: [{ price: books[i].ask, quantity: '1' }],
    bidDepth5Usd: null, askDepth5Usd: null, bidDepth10Usd: null, askDepth10Usd: null,
  });
  return { base: 'BTC', fetchedAt: Date.now(), long: leg(0), short: leg(1),
    pair: { openSpreadPct: '0.1', openSpreadBps: 10, closeSpreadPct: '0.1033', closeSpreadBps: 10.33,
      midSpreadPct: '0.1017', funding: { netAnnualized: null, net8h: null }, combinedBidAskBps: 0.34 } };
}

async function layout(page, label, target = page.locator('.ns-ticket')) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label);
  assert.equal(await page.locator('.ns-ticket [style]').count(), 0);
  if (process.env.TP_NATIVE_SCREENSHOTS) {
    await target.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    // Playwright's default caret hiding leaves empty style attributes on the inputs.
    await page.screenshot({ path: join(process.env.TP_NATIVE_SCREENSHOTS, label + '.png'), caret: 'initial' });
  }
}

test('原生分时开仓应答丢失按原号核对，停止后带入分时平仓，首批未达标可启动且进度按方向显示', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  const writes = [], previews = [], rules = [], lookups = [];
  let plan, quantity = '0';
  const empty = {
    id: randomUUID(), market: 'native', preset: 'cross-exchange', action: 'open', status: 'failed', endCode: 'lead_unfilled',
    nativeLead: { tif: 'fok', automatic: true }, ruleWaiting: true, reason: '首腿未成交（canceled），未发送对冲腿',
    createdAt: Date.now(), deadlineAt: Date.now() + 60_000, locked: false, events: [{ type: 'operation-prepared', leg: 0, at: Date.now() + 10,
      executionPrices: [{ worst: '60042', sweep: { vwap: '60041.5', source: 'ws' } }, { worst: '60100', sweep: { vwap: '60102', source: 'rest' } }] }], stopRequested: false,
    legs: venues.map((venue, i) => ({ venue, symbol, side: i ? 'short' : 'long', orderType: 'market',
      plannedQuantity: '0.03', filledQuantity: '0', plannedBarrels: '0.03', filledBarrels: '0', accountId: '***1234',
      priceBound: '60060', operation: i ? null : { kind: 'order', state: 'canceled', limitPrice: '60045', filledQuantity: '0' } })),
  };
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules, portfolio: portfolio(quantity, rules), jobs: [empty], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.route('**/api/native-spread/preview', route => {
    const input = route.request().postDataJSON();
    previews.push(input);
    const close = input.action === 'close';
    const native = { ...input, quantity: close ? '0.01' : '0.03' };
    plan = { id: randomUUID(), expiresAt: Date.now() + 30_000, intent: { native }, notional: close ? '601' : '1802',
      legs: venues.map((venue, i) => ({ ...(i === 0 ? { nativeLead: { tif: 'fok' } } : {}), venue, symbol, accountId: '***1234', side: i ? 'short' : 'long',
        orderSide: Boolean(i) === close ? 'buy' : 'sell', reduceOnly: close, quantity: native.quantity,
        instrument: { contractSize: '1' }, priceBound: books[i].ask, quote: { ...books[i], receivedAt: Date.now() } })),
    };
    return json(route, plan);
  });
  await page.route('**/api/trade-requests/v1/write/**', route => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    writes.push([path, body]);
    if (path.endsWith('/native-spread/stop')) {
      Object.assign(rules[0], { phase: 'ended', note: '计划已停止' });
      return json(route, rules[0]);
    }
    if (!path.endsWith('/native-spread/start')) return json(route, {}, 400);
    const ticket = plan.intent.native;
    const close = ticket.action === 'close';
    quantity = close ? '0.02' : '0.03';
    rules.unshift({
      id: plan.id, ticket, phase: close ? 'holding' : 'waiting', completed: 1, held: quantity, positionVerified: true,
      nextAt: close ? Date.now() + 60_000 : undefined, note: close ? '等待批次间隔' : '价差未达标，继续等待',
      observation: { action: ticket.action, percent: '0.1', at: Date.now() },
    });
    // The opening plan is already recorded when the connection drops.
    if (!close) return route.abort('connectionreset');
    return json(route, { rule: rules[0] });
  });
  await page.route('**/api/trade-requests/v1/status?*', route => {
    const request = route.request();
    const key = Object.fromEntries(new URL(request.url()).searchParams);
    lookups.push({ method: request.method(), ...key });
    const status = { version: 1, ...key };
    if (lookups.length === 1) return json(route, { ...status, state: 'unknown' });
    return json(route, { ...status, state: 'accepted',
      receipt: { acceptedAt: Date.now(), reference: { kind: 'native-rule', id: rules[0].id } },
      result: { state: 'available', value: rules[0] } });
  });

  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  const button = name => page.getByRole('button', { name, exact: true });
  const review = page.getByRole('region', { name: '原生交易预览' });
  const dialog = page.getByRole('dialog');
  const single = button('单次');
  await single.waitFor();
  await page.locator('#oilHistory summary').click();
  const batch = page.locator('[data-oil-job="' + empty.id + '"]');
  await batch.getByText('等待下一次机会').waitFor();
  assert.match(await batch.innerText(), /FOK 限价.*60045/);
  assert.doesNotMatch(await batch.innerText(), /执行失败|canceled/);
  assert.match(await batch.innerText(), /60041.5.*最差档 60042.*WS/);
  assert.match(await batch.innerText(), /60102.*最差档 60100.*REST/);
  await layout(page, '1280-empty', batch);
  assert.equal(await single.getAttribute('aria-pressed'), 'true');
  await button('分时').click();
  await page.getByLabel('每腿总量').fill('0.09');
  await page.getByLabel('每批上限').fill('0.04');
  await page.getByLabel('最短间隔').fill('12');
  await page.getByLabel('开仓价差 ≥').fill('0.6');
  await page.getByLabel('每腿开仓额度').fill('6000');
  await layout(page, '1280-open');
  await button('预览分时开仓').click();
  await review.getByText(/首批预估 0.03 BTC/).waitFor();
  assert.match(await review.innerText(), /预览时价差未达标/);
  assert.match(await review.innerText(), /FOK.*整笔取消/);
  assert.equal(previews[0].quantity, '0');
  assert.deepEqual(previews[0].automation, { timed: {
    totalQuantity: '0.09', maxQuantity: '0.04', intervalSec: 12, spreadPercent: '0.6', maxLegUsdt: '6000',
  } });
  await layout(page, '1280-preview', review);
  await button('确认启动分时开仓').click();
  await dialog.getByText(/开完即结束/).waitFor();
  assert.equal(writes.length, 0);
  await button('确定发送').click();
  const ticket = page.locator('.ns-ticket');
  await ticket.getByText(/当前登录无法确认原请求，已保留原编号/).waitFor();
  const requestId = writes[0][1].requestId;
  const lookup = { method: 'GET', domain: 'execution', operation: 'native-start', requestId };
  assert.deepEqual(lookups, [lookup]);
  await ticket.getByText('请求编号 ' + requestId).waitFor();
  assert.equal(await ticket.locator('button[type="submit"]').count(), 0, '未核实前不允许再次预览');
  await button('核对上次确认').click();
  await ticket.getByText('已核实受理 ' + plan.id).waitFor();
  assert.deepEqual(lookups, [lookup, lookup]);
  assert.equal(writes.length, 1, '核对原号不会重新启动计划');
  assert.equal(previews.length, 1);
  assert.equal(await button('预览双腿委托').isEnabled(), true);
  const opening = page.locator('.execution-job').filter({ hasText: '分时开仓' });
  await opening.getByText(/价差未达标，继续等待/).waitFor();
  assert.match(await opening.innerText(), /已开 0.03 \/ 0.09 BTC · 剩余 0.06 BTC · 已成交 1 批/);
  assert.equal(await single.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByLabel('每腿数量').inputValue(), '');
  assert.equal(writes[0][1].previewId, plan.id);
  await layout(page, '1280-progress', opening);
  await opening.getByRole('button', { name: '停止计划' }).click();
  await dialog.getByText(/已受理的批次继续结清/).waitFor();
  await dialog.getByRole('button', { name: '停止计划' }).click();
  await opening.getByText(/计划已停止/).waitFor();
  assert.equal(writes[1][1].id, plan.id);

  await page.setViewportSize(mobile);
  await button('手动平仓').click();
  await button('分时').click();
  await page.getByLabel('平仓价差 ≤').fill('1');
  await button('带入平仓').click();
  await page.getByLabel('每腿数量').waitFor();
  assert.equal(await single.getAttribute('aria-pressed'), 'true');
  await button('分时').click();
  assert.equal(await page.getByLabel('每腿总量').inputValue(), '0.03');
  assert.equal(await page.getByLabel('平仓价差 ≤').inputValue(), '');
  assert.equal(await page.getByLabel('每腿开仓额度').count(), 0);
  await page.getByLabel('每批上限').fill('0.01');
  await page.getByLabel('最短间隔').fill('60');
  await page.getByLabel('平仓价差 ≤').fill('-0.01');
  await layout(page, '390-close');
  await button('预览分时平仓').click();
  await review.getByText(/首批预估 0.01 BTC/).waitFor();
  assert.equal(previews[1].action, 'close');
  assert.deepEqual(previews[1].automation, { timed: {
    totalQuantity: '0.03', maxQuantity: '0.01', intervalSec: 60, spreadPercent: '-0.01',
  } });
  await layout(page, '390-preview', review);
  await button('确认启动分时平仓').click();
  await dialog.getByText(/两腿只减仓/).waitFor();
  await button('确定发送').click();
  const closing = page.locator('.execution-job').filter({ hasText: '分时平仓' });
  await closing.getByText(/下批最早/).waitFor();
  const text = await closing.innerText();
  assert.match(text, /已平 0.01 \/ 0.03 BTC · 剩余 0.02 BTC · 已成交 1 批/);
  assert.match(text, /上次平仓毛价差 0.1%/);
  assert.doesNotMatch(text, /开仓上限|完整开平|undefined/);
  assert.equal(writes[2][1].previewId, plan.id);
  assert.deepEqual(writes.map(([path]) => path.split('/').at(-1)), ['start', 'stop', 'start']);
  for (const [, body] of writes) assert.match(body.requestId, /^exec-v1-/);
  await layout(page, '390-progress', closing);
  const prices = batch.locator('td[data-label="价格保护界限"] > span');
  assert.equal(await prices.count(), 2);
  assert.ok(await prices.evaluateAll(items => items.every(item => {
    const range = document.createRange();
    range.selectNodeContents(item.firstChild);
    return range.getClientRects().length === 1;
  })), '手机端保护价不能拆行');
  await layout(page, '390-empty', batch);
});

test('原生跨所工作区定位保留委托草稿，盘口缺档与切换标的不会借用旧报价', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], portfolio: portfolio('0', []), jobs: [], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol, 'ETHUSDT'] }));
  await page.route('**/api/native-spread/details*', route => {
    if (new URL(route.request().url()).searchParams.get('symbol') === 'ETHUSDT') return json(route, { error: 'offline' }, 503);
    const data = details();
    data.long.quoteStale = true;
    data.short.topAsks = [];
    data.long.topBids = Array.from({ length: 10 }, (_, i) => ({ price: String(59999 - i), quantity: '1' }));
    return json(route, data);
  });
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  const nav = page.getByRole('navigation', { name: '原生跨所工作区' });
  const qty = page.getByLabel('每腿数量（BTC）');
  await qty.fill('0.03');
  const legs = page.locator('.ns-leg-card');
  await legs.first().getByText('报价较旧').waitFor();
  assert.deepEqual(await legs.locator('.ns-direction').allTextContents(), ['做多', '做空']);
  assert.equal(await page.locator('.ns-kpi-grid').getAttribute('data-stale'), 'true');
  const book = page.getByRole('table', { name: 'Binance L2 盘口' });
  assert.equal(await book.locator('tbody tr').count(), 5);
  await page.getByRole('button', { name: '展开前 10 档' }).click();
  assert.equal(await book.locator('tbody tr').count(), 10);
  assert.match(await page.getByRole('table', { name: 'Bybit L2 盘口' }).innerText(), /—/);
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [label, id] of [['行情', 'details'], ['持仓', 'positions'], ['资产', 'assets'], ['规则', 'rules'], ['任务', 'jobs'], ['委托', 'ticket']]) {
      await nav.getByRole('button', { name: label }).click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'native-' + id);
    }
    assert.equal(await qty.inputValue(), '0.03');
    if (width <= 390) {
      await page.getByRole('button', { name: '看行情', exact: true }).click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'native-details');
      await page.getByRole('button', { name: '返回委托' }).click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'native-ticket');
      assert.equal(await qty.inputValue(), '0.03');
    }
    await layout(page, 'desk-' + width);
  }
  await page.getByRole('button', { name: '盘口深度' }).click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'native-depth');
  await page.getByRole('button', { name: 'ETH', exact: true }).click();
  await page.locator('#native-details h2').getByText('双边标的详情').waitFor();
  assert.match(await page.locator('#native-details h2').innerText(), /ETHUSDT/);
  assert.equal(await legs.count(), 0);
  await page.getByText(/读取标的详情失败/).waitFor();
  assert.equal(await legs.count(), 0);
});

test('原生跨所断网保留旧价差，等恢复请求返回再显示正常更新', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, mobile);
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], portfolio: portfolio('0', []), jobs: [], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  const recovery = Promise.withResolvers();
  let recovering = false;
  await page.route('**/api/native-spread/details*', async route => {
    const data = details();
    if (recovering) {
      await recovery.promise;
      data.pair.openSpreadPct = '0.2';
    }
    return json(route, data);
  });
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  const panel = page.locator('#native-details');
  const check = async (label, stale, spread) => {
    await panel.getByText(label).waitFor();
    assert.equal(await panel.locator('.ns-kpi-grid').getAttribute('data-stale'), String(stale));
    assert.equal(await panel.locator('.ns-kpi-card strong').first().innerText(), spread);
  };
  await check('每 5 秒更新', false, '+0.1000%');
  const quote = await panel.locator('.ns-kpi-grid').elementHandle();
  await hidden(page, true);
  const resume = await nextRequest(page, '**/api/native-spread/details*');
  await hidden(page, false);
  const pending = await resume.taken;
  await check('上次数据', true, '+0.1000%');
  assert.ok(await quote.evaluate(node => node.isConnected));
  assert.equal(await panel.getByRole('button', { name: '刷新详情' }).count(), 1);
  await pending.fallback();
  await check('每 5 秒更新', false, '+0.1000%');
  await page.context().setOffline(true);
  await check('网络离线 · 待刷新', true, '+0.1000%');
  recovering = true;
  await page.context().setOffline(false);
  try {
    await check('刷新中 · 上次数据', true, '+0.1000%');
  } finally {
    recovery.resolve();
  }
  await check('每 5 秒更新', false, '+0.2000%');
  await layout(page, 'offline-recovered', panel);
});
