import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindAccounts, settle } from '../../test/harness.ts';
import { SIM_ACCOUNTS } from '../../src/simulation.ts';
import { summarizeNativePortfolio } from '../../src/dual-leg/native-portfolio.ts';
import { freeze, hash, hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

const venues = ['binance', 'bybit'];
const symbol = 'BTCUSDT';
const books = [{ bid: '59999', ask: '60000' }, { bid: '60060', ask: '60061' }];

function portfolio(quantity, rules) {
  const now = Date.now();
  const slot = data => ({ data, receivedAt: now, failedAt: null, error: null });
  const accounts = venues.map((venue, i) => ({
    venue, accountId: '***1234', accountMode: 'standard',
    balance: slot({ currency: 'USDT', equity: '8000', available: '7400', initialMargin: '6000', maintMargin: '800', usdt: null }),
    positions: slot(quantity === '0' ? [] : [{
      symbol, side: i ? 'short' : 'long', quantity, contractSize: '1', contracts: quantity,
      entryPrice: '60000', markPrice: '60000', liquidationPrice: i ? '66000' : '57000', notional: String(Number(quantity) * 60000),
      unrealizedPnl: '0', quoteCurrency: 'USDT', marginMode: 'cross',
    }]),
  }));
  return summarizeNativePortfolio(accounts, rules, venues, now);
}

function details() {
  const leg = i => ({
    ...books[i], side: i ? 'short' : 'long', venue: venues[i], venueName: i ? 'Bybit' : 'Binance',
    venueSymbol: symbol, settleAsset: 'USDT', bound: true, quoteTime: Date.now(), quoteSource: '模拟盘口', depthKind: 'clob', quoteStale: false,
    mid: i ? '60060.5' : '59999.5', markPrice: '60000', bidAskDiff: '1', bidAskPct: 0.0017, bidAskBps: 0.17,
    funding: { intervalHours: 8, rate: null, rate8h: null, annualized: null, nextAt: null },
    spec: { contractSize: '1', quantityStep: '0.001', minQuantity: '0.001' }, warnings: [], impacts: [],
    topBids: [{ price: books[i].bid, quantity: '1' }], topAsks: [{ price: books[i].ask, quantity: '1' }],
    bidDepth5Usd: null, askDepth5Usd: null, bidDepth10Usd: null, askDepth10Usd: null,
  });
  return { symbol, longVenue: venues[0], shortVenue: venues[1], base: 'BTC', fetchedAt: Date.now(), long: leg(0), short: leg(1),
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

function emptyNativeBatch() {
  return {
    id: randomUUID(), market: 'native', preset: 'cross-exchange', action: 'open', status: 'failed', endCode: 'lead_unfilled',
    nativeLead: { tif: 'fok', automatic: true }, ruleWaiting: true, reason: '首腿未成交（canceled），未发送对冲腿',
    createdAt: Date.now(), deadlineAt: Date.now() + 60_000, locked: false, events: [{ type: 'operation-prepared', leg: 0, at: Date.now() + 10,
      executionPrices: [{ worst: '60042', sweep: { vwap: '60041.5', source: 'ws' } }, { worst: '60100', sweep: { vwap: '60102', source: 'rest' } }] }], stopRequested: false,
    legs: venues.map((venue, i) => ({ venue, symbol, side: i ? 'short' : 'long', orderType: 'market',
      plannedQuantity: '0.03', filledQuantity: '0', plannedBarrels: '0.03', filledBarrels: '0', accountId: '***1234',
      priceBound: '60060', operation: i ? null : { kind: 'order', state: 'canceled', limitPrice: '60045', filledQuantity: '0' } })),
  };
}

test('P1-UI3 原生本组任务与历史区分零成交等待、本批未成交、已人工确认和原单待核', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  const waiting = emptyNativeBatch();
  const missed = { ...emptyNativeBatch(), ruleWaiting: false };
  const handled = {
    ...emptyNativeBatch(), status: 'attention', ruleWaiting: false, endCode: null, reason: '已核实交易所委托',
    acknowledgedAt: Date.now(), strategyPending: false,
  };
  const pending = {
    ...handled, id: randomUUID(), locked: true, acknowledgedAt: null, nativeOrderPending: true, reason: '原单结果不明',
  };
  const jobs = [waiting, missed, handled, pending];
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], portfolio: portfolio('0', []), jobs, transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  await page.getByRole('navigation', { name: '所选组合' }).getByRole('button', { name: '任务' }).click();
  await page.locator('#oilHistory summary').click();
  const card = job => page.locator((job === pending ? '#oilActiveJobs' : '#oilHistory') + ' [data-oil-job="' + job.id + '"]');
  assert.equal(await card(handled).locator('[data-oil-ack]').count(), 0);
  assert.equal(await card(pending).locator('[data-oil-ack]').isDisabled(), true);
  const statuses = await Promise.all(jobs.map(async job => {
    const row = page.locator('#native-task .cxw-line').filter({ hasText: job.id.slice(0, 8) });
    return [await row.locator('b').innerText(), await card(job).locator('h3 .execution-badge').first().innerText()];
  }));
  assert.deepEqual(statuses, ['等待下一次机会', '本批未成交', '已人工确认', '原单待核'].map(label => [label, label]));
});

test('原生分时开仓应答丢失按原号核对，停止后带入分时平仓，首批未达标可启动且进度按方向显示', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  const writes = [], previews = [], rules = [], lookups = [];
  let plan, quantity = '0';
  const empty = emptyNativeBatch();
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules, portfolio: portfolio(quantity, rules), jobs: [empty], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => {
    const data = details();
    for (const leg of [data.long, data.short]) {
      leg.topBids = Array.from({ length: 10 }, (_, n) => ({ price: String(Number(leg.bid) - n), quantity: '1' }));
    }
    return json(route, data);
  });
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
  const depth = page.getByRole('group', { name: '双腿盘口深度' });
  await depth.getByText('展开前 10 档').first().click();
  await page.reload();
  await depth.getByText('只看前 5 档').waitFor();
  assert.deepEqual(await depth.getByRole('button').allTextContents(), ['只看前 5 档', '展开前 10 档']);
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
  assert.match(await review.innerText(), /实盘开仓时.*自动降低该合约杠杆.*保证金占用可能增加/);
  assert.equal(previews[0].quantity, '0');
  assert.deepEqual(previews[0].automation, { timed: {
    totalQuantity: '0.09', maxQuantity: '0.04', intervalSec: 12, spreadPercent: '0.6', maxLegUsdt: '6000',
  } });
  await layout(page, '1280-preview', review);
  await page.setViewportSize(mobile);
  await layout(page, '390-open-preview', review);
  await page.setViewportSize(viewport);
  await button('确认启动分时开仓').click();
  await dialog.getByText(/开完即结束/).waitFor();
  assert.match(await dialog.innerText(), /降低该合约杠杆/);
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
  // 核对成功后还需等新一轮账户快照 ready，此时才能再次预览。
  await ticket.locator('button[type="submit"]:enabled').waitFor();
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
  assert.doesNotMatch(await review.innerText(), /降低该合约杠杆/);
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
  await closing.getByRole('button', { name: '复制为新规则' }).click();
  await ticket.getByLabel('每腿总量').waitFor();
  assert.equal(await ticket.getByLabel('每腿总量').inputValue(), '0.03');
  assert.equal(await ticket.getByLabel('平仓价差 ≤').inputValue(), '-0.01');
  await ticket.getByText('常用参数模板').click();
  await ticket.getByRole('button', { name: '保存模板' }).click();
  await ticket.getByLabel('每批上限').fill('0.02');
  await ticket.getByLabel('最短间隔').fill('120');
  await ticket.getByLabel('每腿总量').fill('0.025');
  await ticket.getByRole('button', { name: '套用模板' }).click();
  assert.equal(await ticket.getByLabel('每批上限').inputValue(), '0.01');
  assert.equal(await ticket.getByLabel('最短间隔').inputValue(), '60');
  assert.equal(await ticket.getByLabel('每腿总量').inputValue(), '0.025');
  assert.equal(writes.length, 3);
  assert.equal(previews.length, 2);
  await layout(page, '390-template');
});

test('原生跨所切换站内标签保留草稿，关闭标签或显式带入组合重新填写', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
  });
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], portfolio: portfolio('0', []), jobs: [], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol, 'ETHUSDT'] }));
  await page.route('**/api/native-spread/details*', route => {
    const params = new URL(route.request().url()).searchParams;
    const data = details();
    data.symbol = params.get('symbol');
    data.base = params.get('symbol').replace(/USDT$/, '');
    for (const side of ['long', 'short']) {
      const venue = params.get(side + 'Venue');
      data[side + 'Venue'] = venue;
      Object.assign(data[side], { venue, venueName: venue === 'bybit' ? 'Bybit' : 'Binance', venueSymbol: params.get('symbol') });
    }
    return json(route, data);
  });
  const tabs = page.locator('.open-pages');
  const nativeTab = tabs.getByRole('link', { name: '跨所套利', exact: true });
  const logs = tabs.locator('a[href="#/logs"]');
  const quantity = page.getByLabel('每腿数量');
  const long = page.getByLabel('做多交易所');
  const short = page.getByLabel('做空交易所');
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(site.origin + '/#/logs');
  await logs.waitFor();
  await hash(page, '#/native-spread');
  await button('ETH').click();
  await button('互换多空交易所方向').click();
  await quantity.fill('0.0370');
  await page.getByLabel('价格保护').fill('17');
  await logs.click();
  await quantity.waitFor({ state: 'detached' });
  await nativeTab.click();
  assert.equal(await quantity.inputValue(), '0.0370');
  assert.equal(await page.getByRole('combobox', { name: '1:1 原生永续合约' }).inputValue(), 'ETHUSDT');
  assert.equal(await long.inputValue(), 'bybit');
  assert.equal(await short.inputValue(), 'binance');
  assert.equal(await page.getByLabel('价格保护').inputValue(), '17');
  const cards = page.locator('.ns-leg-card');
  await cards.first().getByText('ETHUSDT').waitFor();
  assert.match(await cards.first().innerText(), /Bybit/);
  assert.match(await cards.last().innerText(), /Binance/);
  await layout(page, '1280-tab-return');

  await button('自动开平仓').click();
  await page.getByLabel('同时使用资金费条件').check();
  await page.getByLabel('开仓年化费差').fill('25.5');
  await page.getByLabel('开仓价差 ≥').fill('-0.');
  await logs.click();
  await page.locator('.ns-ticket').waitFor({ state: 'detached' });
  await button('关闭标签 日志').click();
  assert.equal(await page.getByLabel('开仓年化费差').inputValue(), '25.5');
  assert.equal(await page.getByLabel('开仓价差 ≥').inputValue(), '-0.');

  const pair = '#/native-spread/BTCUSDT/binance/bybit';
  await hash(page, pair);
  await page.getByLabel('每腿数量（BTC）').waitFor();
  assert.equal(await quantity.inputValue(), '');
  await button('互换多空交易所方向').click();
  await button('分时').click();
  await page.getByLabel('每腿总量').fill('0.09');
  await page.getByLabel('每批上限').fill('0.03');
  await hash(page, '#/logs');
  await logs.waitFor();
  await nativeTab.click();
  assert.equal(await page.getByLabel('每腿总量').inputValue(), '0.09');
  assert.equal(await page.getByLabel('每批上限').inputValue(), '0.03');
  assert.equal(await long.inputValue(), 'bybit');
  await logs.click();
  await page.locator('.ns-ticket').waitFor({ state: 'detached' });
  await hash(page, pair);
  assert.equal(await quantity.inputValue(), '', '同一带腿地址重新导入也以新组合为准');
  assert.equal(await long.inputValue(), 'binance');
  await quantity.fill('0.013');
  await button('关闭标签 跨所套利').click();
  await nativeTab.waitFor({ state: 'detached' });
  await page.locator('.ns-ticket').waitFor({ state: 'detached' });
  await hash(page, '#/native-spread');
  assert.equal(await quantity.inputValue(), '');

  await quantity.fill('0.041');
  await logs.click();
  await page.locator('.ns-ticket').waitFor({ state: 'detached' });
  await nativeTab.click({ button: 'middle' });
  await nativeTab.waitFor({ state: 'detached' });
  await hash(page, '#/native-spread');
  assert.equal(await quantity.inputValue(), '', '中键关闭非当前标签也丢弃草稿');

  await page.setViewportSize(mobile);
  await button('自动开平仓').click();
  await button('金额梯度').click();
  await page.getByLabel('第 1 档累计 U').fill('1234');
  await hash(page, '#/logs');
  await page.locator('.ns-ticket').waitFor({ state: 'detached' });
  await hash(page, '#/native-spread');
  assert.equal(await page.getByLabel('第 1 档累计 U').inputValue(), '1234');
  await layout(page, '390-tab-return');
  await page.reload();
  assert.equal(await quantity.inputValue(), '');
  assert.deepEqual(posts, [], '切回仅恢复输入，不自动发起预览或交易');
});

test('原生跨所等账户返回再恢复，晚到的外壳状态不重置输入，账户变化和失权后清空', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const shellState = { generation: 1, transport: 'simulated', modules: { nativeSpread: true }, monitor: null };
  const site = await serve(t, () => ({ shell: () => shellState }));
  const page = await openPage(t, browser, site, viewport);
  const shell = await nextRequest(page, '**/api/shell');
  let accountId = '***1234';
  await page.route('**/api/native-spread/state', route => {
    const current = portfolio('0', []);
    current.accounts[0].accountId = accountId;
    return json(route, { venues, rules: [], portfolio: current, jobs: [], transport: 'simulated', error: null });
  });
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.goto(site.origin + '/#/native-spread');
  const quantity = page.getByLabel('每腿数量');
  await quantity.fill('0.012');
  await json(await shell.taken, shellState);
  const leave = async () => {
    await hash(page, '#/logs');
    await page.locator('.ns-ticket').waitFor({ state: 'detached' });
  };
  const back = () => page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true }).click();
  await leave();
  const delayed = await nextRequest(page, '**/api/native-spread/state');
  await back();
  const pending = await delayed.taken;
  assert.equal(await quantity.count(), 0);
  await pending.fallback();
  assert.equal(await quantity.inputValue(), '0.012');
  await leave();
  accountId = '***5678';
  await back();
  assert.equal(await quantity.inputValue(), '');
  await quantity.fill('0.015');
  await leave();
  const denied = await nextRequest(page, '**/api/native-spread/state');
  await back();
  await json(await denied.taken, { message: '无权读取执行账户' }, 403);
  await page.getByText('无权读取执行账户').waitFor();
  await leave();
  await back();
  assert.equal(await quantity.inputValue(), '');
  await quantity.fill('0.016');
  const nextShell = await nextRequest(page, '**/api/shell');
  shellState.generation++;
  await json(await nextShell.taken, shellState);
  await page.waitForFunction(() => document.querySelector('.ns-ticket input[inputmode="decimal"]')?.value === '');
  await leave();
  await back();
  assert.equal(await quantity.inputValue(), '', '执行服务变化后旧参数不能写回');
});

test('原生跨所慢登录可填草稿，禁用停发和规则操作，只核对当前登录原号', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const shellState = { generation: 1, transport: 'simulated', modules: { nativeSpread: true }, monitor: null };
  const site = await serve(t, () => ({ shell: () => shellState }));
  const page = await openPage(t, browser, site, viewport);
  const login = async () => {
    const response = await page.context().request.get(site.origin + '/api/shell');
    const scope = response.headers()['x-pa-trade-session'];
    await response.dispose();
    assert.match(scope, /^[a-f0-9]{64}$/);
    return scope;
  };
  const previous = await login();
  await site.login(page.context());
  const current = await login();
  assert.notEqual(current, previous);
  const key = 'trading-platform:native-spread:confirm:v1:/:login:';
  const old = { kind: 'manual', previewId: randomUUID(), requestId: 'exec-v1-' + randomUUID() };
  const saved = { kind: 'auto', previewId: randomUUID(), requestId: 'exec-v1-' + randomUUID() };
  const entries = { [key + previous]: JSON.stringify(old), [key + current]: JSON.stringify(saved) };
  await page.addInitScript(entries => {
    for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value);
  }, entries);
  const stored = () => page.evaluate(keys => keys.map(key => sessionStorage.getItem(key)), Object.keys(entries));
  const shell = await nextRequest(page, '**/api/shell');
  const ticket = { symbol, longVenue: venues[0], shortVenue: venues[1], action: 'open', quantity: '0.01', slippageBps: 10 };
  const rule = { revision: 1, phase: 'waiting', note: '等待价差', held: '0', completed: 0, positionVerified: true, stopping: false };
  const timed = { totalQuantity: '0.09', maxQuantity: '0.04', intervalSec: 12, spreadPercent: '0.6', maxLegUsdt: '6000' };
  const ladder = { levels: [{ openPercent: '1', closePercent: '0.1', targetUsdt: '600' }],
    minOrderUsdt: '60', maxOrderUsdt: '600', sizing: { price: '60000', step: '0.001' } };
  const rules = [
    { ...rule, id: saved.previewId, ticket: { ...ticket, automation: { timed } } },
    { ...rule, id: randomUUID(), ticket: { ...ticket, symbol: 'ETHUSDT', automation: { ladder, rounds: 1, maxLegUsdt: '600' } } },
  ];
  const reads = [], writes = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && /\/api\/(native-spread|trade-requests|jobs)\//.test(request.url())) writes.push(request.url());
  });
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules, portfolio: portfolio('0', rules), jobs: [], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.route('**/api/trade-requests/v1/status?*', route => {
    const request = route.request();
    const query = Object.fromEntries(new URL(request.url()).searchParams);
    reads.push({ ...query, login: request.headers()['x-pa-trade-session'] });
    return json(route, { version: 1, ...query, state: 'accepted',
      receipt: { acceptedAt: Date.now(), reference: { kind: 'native-rule', id: saved.previewId } },
      result: { state: 'available', value: rules[0] } });
  });
  await page.goto(site.origin + '/#/native-spread');
  const quantity = page.getByLabel('每腿数量（BTC）');
  await quantity.fill('0.012');
  assert.equal(await quantity.inputValue(), '0.012');
  const controls = ['停止计划', '停止规则', '只平不开', /暂停全部开仓/].map(name =>
    page.locator('#native-rules').getByRole('button', { name, exact: true }));
  assert.equal(await page.getByRole('button', { name: '预览双腿委托' }).isDisabled(), true);
  for (const control of controls) assert.equal(await control.isDisabled(), true);
  assert.equal(await page.locator('.ns-pending-review').count(), 0);
  assert.deepEqual(await stored(), Object.values(entries));
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  await json(await shell.taken, shellState);
  await page.locator('.ns-ticket').getByText('已核实受理 ' + saved.previewId).waitFor();
  for (const control of controls) assert.equal(await control.isEnabled(), true);
  assert.deepEqual(reads, [{ domain: 'execution', operation: 'native-start', requestId: saved.requestId, login: current }]);
  assert.deepEqual(await stored(), [JSON.stringify(old), null]);
  assert.deepEqual(writes, []);
});

test('原生确认等待二次校验时切换通道，迟到的校验结果不能重发，返回只按原号核对', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  const writes = [], reads = [];
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], portfolio: portfolio('0', []), jobs: [], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.route('**/api/native-spread/preview', route => {
    const native = route.request().postDataJSON();
    return json(route, { id: randomUUID(), expiresAt: Date.now() + 60_000, intent: { native }, notional: '600',
      legs: venues.map((venue, i) => ({ venue, symbol, side: i ? 'short' : 'long', accountId: '***1234',
        orderSide: i ? 'sell' : 'buy', reduceOnly: false, quantity: native.quantity,
        instrument: { contractSize: '1' }, priceBound: i ? '59999' : '60060', quote: { ...books[i], receivedAt: Date.now() } })) });
  });
  await page.route('**/api/trade-requests/v1/write/**', route => {
    writes.push(route.request().postDataJSON());
    return json(route, { code: 'step_up_required', scope: 'trade', methods: ['password'] }, 403);
  });
  await page.route('**/api/trade-requests/v1/status?*', route => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    reads.push(query.requestId);
    return json(route, { version: 1, ...query, state: 'unknown' });
  });
  const verify = await nextRequest(page, '**/api/security/step-up');
  await page.goto(site.origin + '/#/native-spread');
  await page.getByLabel('每腿数量（BTC）').fill('0.01');
  await page.getByRole('button', { name: '预览双腿委托' }).click();
  await page.getByRole('button', { name: '确认双腿委托' }).click();
  await page.getByRole('button', { name: '确定发送' }).click();
  const modal = page.locator('[data-stepup-modal]');
  await modal.locator('[data-trading-mode]').uncheck();
  await modal.locator('[data-stepup-modal-input]').fill('fixture');
  await modal.locator('[data-stepup-modal-submit]').click();
  const reply = await verify.taken;
  await hash(page, '#/crossex');
  await page.locator('.ns-desk').waitFor({ state: 'detached' });
  await json(reply, { token: 'fixture-trade', method: 'password', ttlMs: 300000, expiresAt: Date.now() + 300000 });
  await modal.waitFor({ state: 'hidden' });
  await hash(page, '#/native-spread');
  await page.locator('#native-ticket').getByText(/当前登录无法确认原请求/).waitFor();
  assert.equal(await page.locator('#native-preview').count(), 0);
  assert.equal(writes.length, 1);
  assert.deepEqual(reads, [writes[0].requestId]);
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
  assert.equal(await page.locator('#native-details').evaluate(el =>
    el.getBoundingClientRect().right <= document.querySelector('#native-ticket').getBoundingClientRect().left), true,
  '没有持仓或规则时，桌面仍然并排显示行情与委托');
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
  await page.getByRole('button', { name: '持仓与规则 · 切换组合 · ETHUSDT' }).waitFor();
  assert.match(await page.locator('#native-details h2').textContent(), /ETHUSDT.*双边标的详情/);
  assert.equal(await legs.count(), 0);
  await page.getByText(/读取标的详情失败/).waitFor();
  assert.equal(await legs.count(), 0);
});

test('原生工作台按合约与交易所速查配对、单腿和规则，定位与跨屏不改草稿或写入', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  const writes = [];
  page.on('request', req => {
    if (req.method() !== 'GET' && /\/api\/(native-spread|trade-requests)\//.test(req.url())) writes.push(req.url());
  });
  const rule = {
    id: 'sol-plan', phase: 'waiting', note: '等待价差', completed: 0, held: '0', positionVerified: true, stopping: false, jobId: null,
    ticket: { symbol: 'SOLUSDT', longVenue: 'bybit', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 10,
      automation: { openPercent: '1', closePercent: '0.1', rounds: 1, maxLegUsdt: '1000' } },
  };
  await page.route('**/api/native-spread/state', route => {
    const { accounts } = portfolio('0.05', []);
    const longs = accounts[0].positions.data;
    longs.push({ ...longs[0], symbol: 'ETHUSDT' });
    return json(route, { venues, rules: [rule], portfolio: summarizeNativePortfolio(accounts, [], venues, Date.now()),
      jobs: [], transport: 'simulated', error: null });
  });
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.goto(site.origin + '/#/native-spread');
  const index = page.getByRole('complementary', { name: '持仓与规则速查' });
  const search = index.getByRole('searchbox');
  const nav = page.getByRole('navigation', { name: '原生跨所工作区' });
  const qty = page.getByLabel('每腿数量（BTC）');
  const market = page.locator('#native-details');
  await market.locator('.ns-books-top').waitFor();
  const depth = market.getByRole('combobox', { name: '双腿订单簿档位' });
  const ladder = market.getByRole('table', { name: 'Binance BTC 多普通盘订单簿' });
  await depth.selectOption('3');
  assert.deepEqual(await ladder.locator('tbody th').allTextContents(), ['卖3', '卖2', '卖1', '买1', '买2', '买3']);
  assert.deepEqual(await ladder.locator('tr[data-side="asks"]').last().locator('td').allTextContents(), ['60000', '1']);
  assert.equal(await market.locator('.cxl-book progress').count(), 4);
  await market.getByText('多腿开仓均价').waitFor();
  const inspector = page.getByRole('navigation', { name: '所选组合' });
  await inspector.getByRole('button', { name: '风险' }).click();
  await page.getByRole('heading', { name: '持仓风险' }).waitFor();
  await inspector.getByRole('button', { name: '任务' }).click();
  await page.getByRole('button', { name: '全部任务与历史' }).waitFor();
  await inspector.getByRole('button', { name: '委托' }).click();
  const ticket = await page.locator('#native-ticket').elementHandle();
  await qty.fill('0.0370');
  assert.equal(await page.locator('.ns-workspace').evaluate(el => {
    const [list, market, form] = ['.ns-index', '#native-details', '.cxw-inspector'].map(sel => el.querySelector(sel).getBoundingClientRect());
    return list.right <= market.left && market.right <= form.left && market.top === form.top;
  }), true);
  assert.ok(await page.locator('#native-legs .ns-leg-head').first().evaluate(head => {
    head.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rect = head.getBoundingClientRect();
    return head.contains(document.elementFromPoint(rect.left + 8, rect.top + rect.height / 2));
  }), '向下滚动后组合栏不遮挡第一条腿的合约标题');
  await search.fill('ByBIT');
  assert.equal(await index.locator('.ns-index-items .cxw-summary').count(), 2);
  await index.getByRole('button', { name: '配对', exact: true }).click();
  await index.getByRole('button', { name: /BTCUSDT/ }).click();
  assert.ok(await page.locator('.native-pairs-table tr:focus').isVisible());
  await index.getByRole('button', { name: '单腿', exact: true }).click();
  await index.getByRole('button', { name: '清除筛选' }).click();
  await search.fill('eth');
  await page.setViewportSize(mobile);
  await page.evaluate(() => scrollTo(0, 0));
  assert.ok(await market.locator('.ns-kpi-grid').evaluate(el => el.getBoundingClientRect().bottom < innerHeight));
  assert.ok(await market.evaluate(el => el.scrollWidth <= el.clientWidth));
  const toggle = index.getByRole('button', { name: /持仓与规则/ });
  await toggle.click();
  assert.equal(await search.inputValue(), 'eth');
  await index.getByRole('button', { name: /ETHUSDT/ }).click();
  assert.match(await page.locator('tr:focus').innerText(), /ETHUSDT/);
  await search.fill('');
  await index.getByRole('button', { name: '规则', exact: true }).click();
  await index.getByRole('button', { name: /SOLUSDT/ }).click();
  assert.match(await page.locator('#native-rules article:focus').innerText(), /SOLUSDT/);
  await nav.getByRole('button', { name: '查看待人工处理提醒' }).click();
  assert.ok(await page.locator('#native-attention:focus').isVisible());
  await nav.getByRole('button', { name: '委托' }).click();
  assert.ok(await ticket.evaluate(node => node === document.activeElement));
  assert.equal(await qty.inputValue(), '0.0370');
  assert.equal(await page.getByLabel('做多交易所').inputValue(), 'binance');
  assert.equal(await page.getByLabel('做空交易所').inputValue(), 'bybit');
  const mobileNav = page.getByRole('navigation', { name: '工作台快捷入口' });
  await mobileNav.getByRole('button', { name: '任务' }).click();
  await page.locator('#native-task:focus').waitFor();
  await mobileNav.getByRole('button', { name: '风险' }).click();
  await page.locator('#native-risk:focus').waitFor();
  await mobileNav.getByRole('button', { name: '总览' }).click();
  await page.locator('#native-details:focus').waitFor();
  await index.getByRole('button', { name: '切换至此组合' }).click();
  await page.getByLabel('每腿数量（SOL）').waitFor();
  assert.equal(await page.getByLabel('每腿数量（SOL）').inputValue(), '');
  assert.equal(await page.getByLabel('做多交易所').inputValue(), 'bybit');
  assert.equal(await page.getByLabel('做空交易所').inputValue(), 'binance');
  await market.getByText('行情返回的合约与所选组合不符，请刷新详情。').waitFor();
  assert.equal(await market.locator('.cxl-book').count(), 0);
  assert.equal(await page.locator('.ns-desk [style]').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.deepEqual(writes, []);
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

test('原生按金额开仓仅预览绝对数量，挂单和费用假设不改委托，换向及过期撤下折算', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  let stale = false;
  const previews = [], writes = [];
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], portfolio: portfolio('0', []), jobs: [], transport: 'simulated', error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => {
    const market = details();
    for (const leg of [market.long, market.short]) {
      Object.assign(leg, { depthKind: 'clob', quoteStale: stale });
      Object.assign(leg.spec, { settleAsset: 'USDT', tickSize: '0.1', catalogVersion: 'btc', maxQuantity: '5',
        maxMarketQuantity: '3', minNotional: '5' });
      Object.assign(leg.funding, { rate8h: leg.side === 'long' ? 0 : 0.0002, source: 'rest',
        observedAt: Date.now(), nextAt: Date.now() + 3_600_000 });
    }
    return json(route, market);
  });
  await page.route('**/api/native-spread/preview', route => {
    const native = route.request().postDataJSON();
    previews.push(native);
    return json(route, { id: randomUUID(), expiresAt: Date.now() + 45_000, intent: { native }, notional: '600.61',
      legs: venues.map((venue, i) => ({ venue, symbol, side: i ? 'short' : 'long', accountId: '***1234',
        orderSide: i ? 'sell' : 'buy', reduceOnly: false, quantity: native.quantity,
        instrument: { contractSize: '1' }, priceBound: i ? '59999' : '60060', quote: { ...books[i], receivedAt: Date.now() } })) });
  });
  await page.route('**/api/trade-requests/v1/write/**', route => {
    writes.push(route.request().url());
    return json(route, {}, 400);
  });
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  const ticket = page.locator('#native-ticket');
  const button = name => ticket.getByRole('button', { name, exact: true });
  await button('按金额').click();
  await ticket.getByLabel('每腿目标金额').fill('601');
  await ticket.getByText('折算每腿 0.01 BTC').waitFor();
  await ticket.getByText(/挂单建议 · Binance 多腿挂买一/).waitFor();
  await button('预览双腿委托').click();
  const panel = ticket.getByRole('region', { name: '首批成本测算' });
  await panel.getByText(/请补齐或修正/).waitFor();
  assert.deepEqual(previews, [{ symbol, longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 }]);
  const net = panel.locator('div').filter({ has: page.getByText('预计净收益', { exact: true }) }).locator('dd');
  assert.equal(await net.innerText(), '—');
  await panel.getByText(/正费率时空收多付，负费率相反/).waitFor();
  await panel.getByLabel('多腿吃单费').fill('5');
  await panel.getByLabel('空腿吃单费').fill('5.5');
  assert.match(await net.innerText(), /^-.*USDT$/);
  await layout(page, '1280-cost', panel);
  await page.setViewportSize(mobile);
  await layout(page, '390-cost', panel);
  await button('确认双腿委托').click();
  await page.getByRole('dialog').getByText(/每腿 0.01 BTC/).waitFor();
  stale = true;
  // Keep the modal open across the scheduled details refresh and submit the original confirmation.
  await ticket.locator('.ns-plan-review [role="alert"]').filter({ hasText: '双腿盘口缺失或已过期' }).waitFor({ timeout: 12_000 });
  await page.getByRole('dialog').getByRole('button', { name: '确定发送' }).click();
  await ticket.locator('.execution-message.warning').filter({ hasText: '双腿盘口缺失或已过期，请返回修改后重新预览。' }).waitFor();
  assert.equal(writes.length, 0, '确认期间行情过期必须在交易写入前拦截');
  assert.equal(await button('确认双腿委托').isDisabled(), true);
  await button('返回修改').click();
  assert.equal(await button('预览双腿委托').isDisabled(), true);
  await button('互换多空交易所方向').click();
  assert.equal(await ticket.getByLabel('每腿数量').inputValue(), '');
  assert.equal(await ticket.getByLabel('每腿目标金额').count(), 0);
  assert.equal(writes.length, 0);
  assert.equal(previews.length, 1);
});

test('P1-3 / P1-6 / P2-3：勾选资金费条件不误锁带入平仓且点击自动回切清空、dd.mono 保持等宽、预览 1s 倒计时与过期禁用', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const now = 1_800_000_000_000;
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  await freeze(page, new Date(now).toISOString());
  let portfolioAge = 0;
  await page.route('**/api/native-spread/state', route => {
    const current = portfolio('0.05', []);
    current.pairs[0].adlStatus = 'monitoring';
    current.accounts[0].positions.receivedAt -= portfolioAge;
    current.accounts[0].balance.receivedAt -= portfolioAge;
    return json(route, { venues, rules: [], portfolio: current, jobs: [], transport: 'live', error: null });
  });
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.route('**/api/native-spread/preview', async route => {
    const input = route.request().postDataJSON();
    const browserNow = await page.evaluate(() => Date.now());
    return json(route, {
      id: randomUUID(),
      expiresAt: browserNow + 8_000,
      intent: { native: input },
      notional: '3000',
      legs: venues.map((venue, i) => ({
        venue, symbol, accountId: '***1234', side: i ? 'short' : 'long',
        orderSide: i ? 'buy' : 'sell', reduceOnly: true, quantity: input.quantity,
        instrument: { contractSize: '1' }, priceBound: books[i].ask,
        quote: { ...books[i], receivedAt: browserNow },
      })),
    });
  });

  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  await page.locator('.ns-kv-grid dd.mono').first().waitFor();

  // P2-3：dd.mono 等宽字体未被 .ns-kv-grid dd 覆盖回无衬线
  const monoFont = await page.locator('.ns-kv-grid dd.mono').first().evaluate(el => getComputedStyle(el).fontFamily);
  assert.match(monoFont, /Cascadia Mono|Consolas|monospace/i);

  // P1-6：切到自动开平仓并勾选“同时使用资金费条件”，下方“带入平仓”不误锁，点击后自动切回手动平仓并清空 funding
  await page.getByRole('button', { name: '自动开平仓' }).click();
  const fundingCheck = page.getByLabel(/同时使用资金费条件/);
  await fundingCheck.check();
  await page.getByLabel(/开仓年化费差/).fill('25');
  assert.match(await page.locator('#native-ticket').innerText(), /每小时整点后前 4 分钟/);
  assert.match(await page.locator('#native-ticket').innerText(), /60 秒划分一个采样桶/);
  const pairTable = page.getByRole('table', { name: '跨所套利配对仓位' });
  assert.match(await pairTable.innerText(), /距强平 5.00%/);
  assert.match(await pairTable.innerText(), /距强平 10.00%/);
  const assets = page.locator('#native-assets');
  assert.match(await assets.innerText(), /初始占用 75.00%.*增加有效权益 1230.77 USDT/);
  const prefillBtn = page.getByRole('button', { name: '带入平仓' });
  assert.equal(await prefillBtn.isDisabled(), false, '勾选资金费条件未预览时不应误锁带入平仓');
  assert.equal(await prefillBtn.getAttribute('title'), null);

  await prefillBtn.click();
  assert.equal(await page.getByRole('button', { name: '手动平仓' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByLabel(/开仓年化费差/).count(), 0, '点击带入平仓后应清空资金费条件表单');
  assert.equal(await page.getByLabel('每腿数量（BTC）').inputValue(), '0.05');

  const portion = percent => page.getByRole('group', { name: '按可平配对量回填' }).getByRole('button', { name: percent, exact: true });
  const writes = [];
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname !== '/api/monitor/perpetual/scanner-data') writes.push(new URL(request.url()).pathname); });
  for (const [percent, quantity] of [['25%', '0.012'], ['50%', '0.025'], ['100%', '0.05']]) {
    await portion(percent).click();
    assert.equal(await page.getByLabel('每腿数量（BTC）').inputValue(), quantity);
  }
  assert.deepEqual(writes, []);
  await layout(page, '1280-close-portions');
  await page.setViewportSize(mobile);
  await layout(page, '390-close-portions');
  await page.setViewportSize(viewport);
  portfolioAge = 60_000;
  await page.clock.fastForward(3_100);
  await pairTable.getByText(/距强平待核/).waitFor();
  assert.ok(await portion('50%').isDisabled());
  assert.ok(await prefillBtn.isDisabled());
  assert.ok(await page.getByRole('button', { name: '预览双腿委托' }).isDisabled());
  assert.match(await assets.innerText(), /保证金占用率与权益缺口待核/);
  portfolioAge = 0;
  await page.clock.fastForward(3_100);
  await pairTable.getByText(/距强平 5.00%/).waitFor();
  await portion('50%').click();

  const checkBlocked = async () => {
    await page.locator('.ns-index-items').getByText('持仓待核').waitFor();
    await page.locator('.ns-sync').filter({ hasText: '持仓待同步' }).waitFor();
    await pairTable.getByText(/距强平待核/).first().waitFor();
    assert.ok(await portion('50%').isDisabled());
    assert.ok(await prefillBtn.isDisabled());
    assert.ok(await page.getByRole('button', { name: '预览双腿委托' }).isDisabled());
    assert.match(await assets.innerText(), /保证金占用率与权益缺口待核/);
    assert.doesNotMatch(await page.locator('.native-overview').innerText(), /已核对双边实时持仓/);
  };
  await page.context().setOffline(true);
  await checkBlocked();
  const resume = await nextRequest(page, '**/api/native-spread/state');
  await page.context().setOffline(false);
  const pending = await resume.taken;
  await page.locator('#native-details').getByText('每 5 秒更新').waitFor();
  await checkBlocked(); // 已重新联网，状态请求还在 loading，旧快照不能恢复为实时。
  portfolioAge = 35_000;
  await pending.fallback();
  await pairTable.getByText(/距强平 5.00%/).waitFor();
  const poll = await nextRequest(page, '**/api/native-spread/state');
  await page.clock.fastForward(3_100);
  const stalled = await poll.taken;
  await page.clock.fastForward(3_000); // 普通轮询仍在等待，旧仓位已经超过 40 秒。
  await checkBlocked();
  portfolioAge = 0;
  await stalled.fallback();
  await pairTable.getByText(/距强平 5.00%/).waitFor();
  await portion('50%').click();
  assert.deepEqual(writes, []);

  // P1-3：预览 1s 倒计时、<=5s 琥珀色告警与过期禁用 title
  await page.getByRole('button', { name: '预览双腿委托' }).click();
  const review = page.getByRole('region', { name: '原生交易预览' });
  const timer = review.locator('[role="timer"]');
  await timer.waitFor();
  assert.match(await timer.innerText(), /剩余 [678]s/);
  assert.equal(await timer.evaluate(el => el.classList.contains('warning')), false);
  const confirmBtn = review.getByRole('button', { name: '确认双腿委托' });
  assert.equal(await confirmBtn.isDisabled(), false);

  await page.clock.fastForward(4_000);
  assert.match(await timer.innerText(), /剩余 [1-5]s/);
  assert.equal(await timer.evaluate(el => el.classList.contains('warning')), true);

  await page.clock.fastForward(5_000);
  assert.match(await timer.innerText(), /已过期/);
  const expiredBtn = review.getByRole('button', { name: '预览已过期' });
  assert.equal(await expiredBtn.isDisabled(), true);
  assert.equal(await expiredBtn.getAttribute('title'), '预览已过期，请返回重新生成预览');
  await layout(page, '1280-p1-3-p1-6', review);
});

test('ADL 待核仓悬停、键盘与手机点按显示具体原因，过期优先及状态切换无残留', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  await freeze(page, new Date().toISOString());
  const writes = [];
  page.on('request', req => {
    if (req.method() !== 'GET' && /\/api\/(native-spread|trade-requests)\//.test(req.url())) writes.push(req.url());
  });
  let status = 'waiting', age = 0;
  const reason = 'OKX 持仓读取失败，需等所有账户读取成功后再核仓。';
  await page.route('**/api/native-spread/state', route => {
    const current = portfolio('0.05', []);
    Object.assign(current.pairs[0], { adlStatus: status, adlWaitReason: reason });
    current.accounts[0].positions.receivedAt -= age;
    return json(route, { venues, rules: [], portfolio: current, jobs: [], transport: 'simulated', error: null });
  });
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  await page.goto(site.origin + '/#/native-spread');
  const table = page.getByRole('table', { name: '跨所套利配对仓位' });
  const tag = table.getByRole('button', { name: 'ADL 待核仓' });
  const tip = page.getByRole('tooltip');
  const checkTip = async label => {
    await tip.waitFor();
    assert.equal(await tip.innerText(), reason);
    assert.equal(await tag.getAttribute('aria-describedby'), await tip.getAttribute('id'));
    assert.ok(await tip.evaluate(node => {
      const r = node.getBoundingClientRect();
      return r.left >= 8 && r.top >= 0 && r.right <= innerWidth - 8 && r.bottom <= innerHeight && node.scrollWidth <= node.clientWidth;
    }));
    await layout(page, label, tag);
  };
  await tag.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await tag.hover();
  await checkTip('1280-adl-reason');
  await page.mouse.move(1, 1);
  await tip.waitFor({ state: 'hidden' });
  await tag.focus();
  await tip.waitFor();
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'hidden' });
  await page.keyboard.press('Tab');
  await page.setViewportSize(mobile);
  await tag.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const touch = await page.context().newCDPSession(page);
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const { x, y, width, height } = await tag.boundingBox();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await checkTip('390-adl-reason');
  age = 60_000;
  status = 'monitoring';
  await page.clock.fastForward(3_100);
  await tip.filter({ hasText: 'Binance 多腿持仓数据已过期' }).waitFor();
  status = 'pending';
  await page.clock.fastForward(3_100);
  await table.getByText('ADL 处理中').waitFor();
  assert.equal(await tip.count(), 0);
  age = 0;
  status = 'monitoring';
  await page.clock.fastForward(3_100);
  await table.getByText('ADL 双向监控中').waitFor();
  assert.equal(await table.locator('.native-adl-tip').count(), 0);
  assert.deepEqual(writes, []);
});

test('配对加仓与双向 ADL 自动平衡，双视口经原生 HTTP 执行和查验两腿', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.05', '80000');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.05', '110000');
    await h.ex.refreshNativePortfolio();
    return {};
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  const button = name => page.getByRole('button', { name, exact: true });
  const table = page.getByRole('table', { name: '跨所套利配对仓位' });
  const review = page.getByRole('region', { name: '原生交易预览' });
  await page.goto(site.origin + '/#/native-spread');
  await table.getByText('ADL 双向监控中').waitFor();
  await layout(page, '1280-pair', table);
  await button('带入加仓').click();
  const quantity = page.getByLabel('每腿新增数量');
  assert.equal(await quantity.inputValue(), '');
  await quantity.fill('0.01');
  await layout(page, '1280-increase');
  await button('预览配对加仓').click();
  await review.getByText(/原有 0.05 BTC.*新增 0.01 BTC.*每腿 0.06 BTC/).waitFor();
  assert.ok(await button('带入加仓').isDisabled());
  const preview = await review.elementHandle();
  assert.ok(await preview.evaluate(node => node === document.activeElement));
  await page.setViewportSize(mobile);
  const workbench = page.getByRole('navigation', { name: '原生跨所工作区' });
  await workbench.getByRole('button', { name: '行情' }).click();
  await workbench.getByRole('button', { name: '委托' }).click();
  assert.ok(await preview.evaluate(node => node === document.activeElement));
  await page.setViewportSize(viewport);
  await page.locator('.ns-index-items').getByRole('button', { name: /BTCUSDT/ }).click();
  assert.ok(await preview.evaluate(node => node.isConnected));
  assert.ok(await button('带入平仓').isDisabled());
  assert.equal(h.ex.nativeState().jobs.length, 0);
  await button('返回修改').click();
  await button('退出加仓').click();
  await page.setViewportSize(mobile);
  await layout(page, '390-pair', table);
  await button('带入加仓').click();
  await quantity.fill('0.01');
  await layout(page, '390-increase');
  await button('预览配对加仓').click();
  await button('确认配对加仓').click();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.innerText(), /原有 0.05 BTC.*新增 0.01 BTC.*每腿 0.06 BTC/);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  await button('确定发送').click();
  await page.getByText(/委托已受理/).first().waitFor();
  const job = h.ex.nativeState().jobs[0];
  assert.equal((await settle(h, job.id)).status, 'completed');
  h.advance(500);
  assert.equal((await h.ex.refreshNativePortfolio()).portfolio.pairs[0].matchedQuantity, '0.06');
  h.advance(1000);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.04', '80000');
  await h.ex.refreshNativePortfolio();
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'short'), '0.04');
  h.advance(1000);
  await h.ex.refreshNativePortfolio();
  await page.reload();
  const history = page.locator('#native-adl');
  await history.getByRole('heading', { name: /多腿被减.*买回空仓/ }).waitFor();
  assert.match(await history.innerText(), /多腿 0.06 → 0.04 BTC.*已减 0.02 BTC/);
  await layout(page, '390-adl', history);
  await page.setViewportSize(viewport);
  await layout(page, '1280-adl', history);
});

test('普通分时开仓选择空腿挂单，切回单次清空，在手机确认前不建规则', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    h.binance.setBook(symbol, { bid: '101000', ask: '101001' });
    await h.ex.refreshNativePortfolio();
    return {};
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  await page.route('**/api/native-spread/details*', route => json(route, details()));
  const button = name => page.getByRole('button', { name, exact: true });
  const form = page.locator('#native-ticket');
  const venue = form.getByLabel('首腿挂单交易所');
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/bybit/binance');
  await button('分时').click();
  assert.equal(await venue.locator('option[value="long"]').getAttribute('disabled'), '');
  await venue.selectOption('short');
  await button('单次').click();
  assert.equal(await venue.inputValue(), '');
  await button('分时').click();
  assert.equal(await venue.inputValue(), '');
  await venue.selectOption('short');
  await page.getByLabel('每腿总量').fill('0.01');
  await page.getByLabel('每批上限').fill('0.006');
  await page.getByLabel('最短间隔').fill('15');
  await page.getByLabel('开仓价差 ≥').fill('0.5');
  await page.getByLabel('每腿开仓额度').fill('1500');
  await layout(page, '1280-timed-maker');
  await page.setViewportSize(mobile);
  await layout(page, '390-timed-maker');
  await button('预览分时开仓').click();
  const review = page.getByRole('region', { name: '原生交易预览' });
  await review.getByText(/首批预估 0.006 BTC/).waitFor();
  assert.match(await review.innerText(), /空腿 · 首腿被动挂单 · Binance/);
  await button('确认启动分时开仓').click();
  assert.match(await page.getByRole('dialog').innerText(), /首腿 Binance Post-Only/);
  assert.equal(h.ex.nativeState().rules.length, 0);
  await button('确定发送').click();
  await page.locator('#native-rules').getByText(/首腿挂单 Binance/).waitFor();
  const [rule] = h.ex.nativeState().rules;
  assert.deepEqual([rule.ticket.action, rule.ticket.makerLeadSide, rule.ticket.increase], ['open', 'short', undefined]);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
});

test('配对分时加仓在两种宽度共用费率区间，确认按新增总量，空腿先挂再对冲', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.05');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0.05');
    h.binance.setBook(symbol, { bid: '101000', ask: '101001' });
    await h.ex.refreshNativePortfolio();
    return {};
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => {
    const data = details();
    Object.assign(data.long, { venue: 'bybit', venueName: 'Bybit' });
    Object.assign(data.short, { venue: 'binance', venueName: 'Binance' });
    data.pair.funding = { netAnnualized: 0.1095, net8h: 0.0001, direction: 'earn' };
    return json(route, data);
  });
  await page.route('**/api/native-spread/funding*', route => json(route, { fetchedAt: h.clock.now, pairs: [{
    symbol, longVenue: 'bybit', shortVenue: 'binance', net8h: 0.0001, netAnnualized: 0.1095, direction: 'earn',
    long: { rate8h: 0.0001 }, short: { rate8h: 0.0002 },
  }] }));
  const historyRequests = [];
  await page.route('**/api/monitor/perpetual/scanner-data', route => {
    historyRequests.push(route.request().postDataJSON());
    const total = (hours, netPercent) => ({ hours, asOf: h.clock.now, longCount: hours / 8, shortCount: hours / 8,
      longPercent: 0.1, shortPercent: 0.1 + netPercent, netPercent, status: 'ready', reason: '' });
    return json(route, { schemaVersion: 1, generatedAt: h.clock.now, metrics: {}, history: {
      '["BTC","binance:BTCUSDT","bybit:BTCUSDT"]': { 24: total(24, -0.04), 168: total(168, 0.14), 720: total(720, 0) },
    } });
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const table = page.getByRole('table', { name: '跨所套利配对仓位' });
  const review = page.getByRole('region', { name: '原生交易预览' });
  const form = page.locator('#native-ticket');
  await page.goto(site.origin + '/#/native-spread');
  await table.getByText('+0.0400%').waitFor();
  assert.match(await table.innerText(), /\+14.60%/);
  assert.match(await table.innerText(), /\+10.95%/);
  await layout(page, '1280-settled', table);
  await button('带入加仓').click();
  await form.getByRole('button', { name: '7 天' }).click();
  assert.match(await form.innerText(), /-0.1400%/);
  assert.match(await table.innerText(), /-7.30%/);
  assert.equal(historyRequests.length, 1);
  assert.deepEqual(historyRequests[0].pairs, [{ base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' }]);
  const venue = form.getByLabel('首腿挂单交易所');
  assert.equal(await venue.locator('option[value="long"]').getAttribute('disabled'), '');
  await venue.selectOption('short');
  await page.getByLabel('每腿新增数量').fill('0.01');
  await button('分时').click();
  assert.equal(await venue.inputValue(), 'short');
  assert.equal(await page.getByLabel('每腿新增总量').inputValue(), '0.01');
  await page.getByLabel('每批上限').fill('0.006');
  await page.getByLabel('最短间隔').fill('15');
  await page.getByLabel('开仓价差 ≥').fill('0.5');
  await page.getByLabel('每腿新增额度').fill('1500');
  await layout(page, '1280-split-increase');
  await page.setViewportSize(mobile);
  await layout(page, '390-settled', table);
  await layout(page, '390-split-increase');
  await button('预览分时加仓').click();
  await review.getByText(/首批预估 0.006 BTC/).waitFor();
  assert.match(await review.innerText(), /空腿 · 首腿被动挂单 · Binance/);
  await layout(page, '390-split-review', review);
  await button('确认启动分时加仓').click();
  const body = await page.getByRole('dialog').innerText();
  assert.match(body, /原有 0.05 BTC.*计划新增 0.01 BTC.*每腿 0.06 BTC/);
  assert.match(body, /首腿 Binance Post-Only/);
  assert.equal(h.ex.nativeState().rules.length, 0);
  await button('确定发送').click();
  await form.getByText(/分时加仓已启动/).waitFor();
  await page.locator('#native-rules').getByText(/首腿挂单 Binance/).waitFor();
  assert.equal(await venue.inputValue(), '');
  await h.ex.tickNative();
  await h.ex.tickJobs();
  const first = [...h.binance.orders.values()][0].request;
  assert.deepEqual([first.timeInForce, first.side, first.quantity, h.bybit.arrived.place], ['gtx', 'sell', '0.006', 0]);
  h.binance.fillResting(first.clientOrderId, first.quantity);
  await settle(h, h.ex.nativeState().rules[0].jobId);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0].held, '0.006');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'long'), '0.056');
});
