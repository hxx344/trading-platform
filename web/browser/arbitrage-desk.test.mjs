import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { summarizeNativePortfolio } from '../../src/dual-leg/native-portfolio.ts';
import { priceStepMs } from '../../src/crossex/price-window.ts';
import { pairKey } from '../../src/crossex/pair.ts';
import { hash, hidden, json, lateReply, launchBrowser, mobile, nextRequest, openPage, viewport } from './fixture.mjs';
import { quote, tradingSite } from './crossex-fixture.mjs';

const venues = ['binance', 'bybit'];
const symbol = 'BTCUSDT';
const contracts = ['BINANCE_FUTURE_BTC_USDT', 'BYBIT_FUTURE_BTC_USDT'];
const entry = '#/native-spread/BTCUSDT/binance/bybit';
const destination = '#/crossex/' + contracts.join('/');
const button = (root, name) => root.getByRole('button', { name, exact: true });
const toolbar = page => page.locator('.arb-toolbar');
const dialog = page => page.locator('.arb-dialog');
const channel = (page, name) => button(toolbar(page), name).click();

function portfolio() {
  const now = Date.now();
  const slot = data => ({ data, receivedAt: now, failedAt: null, error: null });
  return summarizeNativePortfolio(venues.map((venue, i) => ({
    venue, accountId: '***1234', accountMode: 'standard',
    balance: slot({ currency: 'USDT', equity: '8000', available: '7400', initialMargin: '600', maintMargin: '80', usdt: null }),
    positions: slot([{
      symbol, side: i ? 'short' : 'long', quantity: '0.01', contractSize: '1', contracts: '0.01',
      entryPrice: i ? '59980' : '59950', markPrice: i ? '60061' : '59999', leverage: '5',
      liquidationPrice: i ? '66000' : '57000', notional: '600', unrealizedPnl: '0', quoteCurrency: 'USDT', marginMode: 'cross',
    }]),
  })), [], venues, now);
}

function details(longVenue, shortVenue, stale = false) {
  const now = Date.now(), at = now - (stale ? 35_000 : 0);
  const leg = (venue, side) => {
    const bid = venue === 'binance' ? 59999 : 60060, ask = bid + 1;
    const levels = (px, direction) => ['0.01', '0.02', '0.03', '0.04', '0.05'].map((quantity, index) =>
      ({ price: String(px + index * direction * 2), quantity }));
    return {
      side, venue, venueName: venue === 'binance' ? 'Binance' : 'Bybit', venueSymbol: symbol,
      settleAsset: 'USDT', bound: true, assetClass: 'crypto', quoteTime: at, quoteStale: stale, depthKind: 'clob',
      bid: String(bid), ask: String(ask), mid: String(bid + 0.5), markPrice: String(ask),
      bidAskDiff: '1', bidAskPct: 0.0017, bidAskBps: 0.17,
      takerFee: { basis: 'public', percent: 0.05, checkedAt: now },
      funding: { intervalHours: 8, rate: 0.0001, rate8h: 0.0001, annualized: 10.95, nextAt: now + 600000 },
      spec: { catalogVersion: 'btc', contractSize: '1', quantityStep: '0.001', minQuantity: '0.001', minNotional: '5',
        settleAsset: 'USDT', maxQuantity: '5', maxMarketQuantity: '3', tickSize: '0.1' },
      warnings: [], impacts: [], topBids: levels(bid, -1), topAsks: levels(ask, 1),
      bidDepth5Usd: null, askDepth5Usd: null, bidDepth10Usd: null, askDepth10Usd: null,
    };
  };
  return { symbol, base: 'BTC', longVenue, shortVenue, fetchedAt: now,
    long: leg(longVenue, 'long'), short: leg(shortVenue, 'short'),
    pair: { openSpreadPct: longVenue === 'binance' ? '0.1' : '-0.1032', openSpreadBps: longVenue === 'binance' ? 10 : -10.32,
      closeSpreadPct: longVenue === 'binance' ? '0.1033' : '-0.0999', closeSpreadBps: longVenue === 'binance' ? 10.33 : -9.99,
      midSpreadPct: '0.1017', funding: { netAnnualized: 0, net8h: 0 }, combinedBidAskBps: 0.34 } };
}

function history() {
  const now = Date.now(), hour = 3600000, end = Math.floor(now / hour) * hour;
  const legs = {};
  for (const exchange of venues) {
    const key = exchange + ':' + symbol;
    const points = Array.from({ length: 720 }, (_, i) => ({
      time: end - (719 - i) * hour,
      close: 60000 + 82 * Math.sin(i / 7) + 34 * Math.cos(i / 3) + (exchange === 'bybit' ? 60 + 15 * Math.sin(i / 4) : 0),
    }));
    legs[key] = { key, exchange, symbol, currency: 'USDT', status: 'ready', error: '', fetchedAt: now, from: end - 720 * hour,
      to: end, points, backfillComplete: true, identity: JSON.stringify([exchange, symbol, 'BTC', 'USDT', null, 1, null, null]) };
  }
  return { schemaVersion: 1, generatedAt: now, intervalMs: hour, legs };
}

async function fixture(t) {
  let page;
  t.after(async () => {
    if (!page?.isClosed()) await page?.unrouteAll({ behavior: 'wait' });
    await page?.close();
  });
  const { site, service, flags, orders } = await tradingSite(t);
  await service.command('setup', { confirm: true, requestId: 'desk-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } }, 'fixture');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  page = await openPage(t, browser, site);
  const control = { missing: false, catalogAge: 0, stale: false, native: true, cross: true, monitor: true, writes: [], orders, reads: [] };
  flags.priceHistory = (pair, minutes) => {
    const at = Date.now(), intervalMs = priceStepMs(minutes), to = Math.floor(at / intervalMs) * intervalMs, from = to - minutes * 60000;
    const leg = ({ venue, symbol }) => ({ symbol, points: Array.from({ length: (to - from) / intervalMs }, (_, i) => ({
      time: from + (i + 1) * intervalMs,
      close: 60000 + Math.sin(i / 5) * 55 + Math.cos(i / 2) * 12 + (venue === 'BYBIT' ? 90 + 20 * Math.sin(i / 3) : 0),
    })) });
    return { at, minutes, intervalMs, from, to, a: leg(pair.legA), b: leg(pair.legB) };
  };
  flags.readPair = pair => {
    const book = ({ venue, symbol }) => {
      const bid = venue === 'BINANCE' ? 59999 : 60090, ask = bid + 1, q = quote(venue, Date.now());
      const levels = (px, direction) => ['0.01', '0.02', '0.03', '0.04', '0.05'].map((qty, i) => [String(px + i * direction * 4), qty]);
      return { ...q, symbol, bid: String(bid), ask: String(ask), mark: String(ask), bids: levels(bid, -1), asks: levels(ask, 1),
        rule: { ...q.rule, min: '0.001', step: '0.001', tick: '0.1', supportCross: true } };
    };
    return { gate: book(pair.legA), short: book(pair.legB) };
  };
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && !['/api/monitor/perpetual/price-history', '/api/monitor/perpetual/scanner-data'].includes(path)) control.writes.push(path);
    if (path.startsWith('/api/native-spread/') || path.startsWith('/api/crossex/')) control.reads.push(path);
  });
  await page.route('**/api/host', route => json(route, { generatedAt: Date.now(), cpu: { usagePercent: 12, cores: 8, loadAverage: [] },
    memory: { usedPercent: 32, swap: null }, disks: [{ label: '数据', usedPercent: 28 }], uptimeSeconds: 9000,
    process: { rssBytes: 80000000, heapUsedBytes: 56000000, uptimeSeconds: 5400, loopDelayMs: null }, connections: [] }));
  await page.route('**/api/shell', route => json(route, { generation: 1, transport: 'simulated',
    modules: { nativeSpread: control.native, crossExKoru: control.cross },
    monitor: control.monitor ? { perpetual: { enabled: true, revision: 1 } } : null }));
  await page.route('**/api/native-spread/state', route => json(route, {
    transport: 'simulated', venues, rules: [], jobs: [], portfolio: portfolio(), error: null,
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => {
    const p = new URL(route.request().url()).searchParams;
    return json(route, details(p.get('longVenue'), p.get('shortVenue'), control.stale));
  });
  await page.route('**/api/monitor/perpetual/price-history', route => json(route, history()));
  await page.route('**/api/crossex/catalog?*', route => json(route, { stale: false, updatedAt: Date.now() - control.catalogAge,
    items: contracts.slice(0, control.missing ? 1 : 2).map((contract, i) => ({ symbol: contract,
      venue: venues[i].toUpperCase(), base: 'BTC', quote: 'USDT', min: '0.001', step: '0.001', tick: '0.1', supportCross: true })) }));
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    const selected = body.activePair;
    if (body.account) {
      body.account.leverageBySymbol = Object.fromEntries(contracts.map(s => [s, '10']));
      body.account.positionsBySymbol = Object.fromEntries(contracts.map(s => [s, '0']));
      body.account.assetPrices = { USDT: '1' };
    }
    if (selected && body.portfolio && contracts.includes(selected.legA.symbol)) {
      body.portfolio.pairs = [{ key: pairKey(selected), pair: selected, revision: 1, saved: true, job: null,
        ownedA: '0', ownedB: '0', pending: false, residual: false, pendingLeverage: false, adl: false, rebalance: false,
        reservedUsd: '0', exposureUsd: '0', pnlUsd: null, spreadBps: '15', at: body.now, notice: null }];
    }
    if (control.binding) body.bindingVersion = control.binding;
    if (control.projected && body.portfolio) {
      const pair = control.projected;
      body.portfolio.pairs = [{ key: pairKey(pair), pair, revision: 1, saved: true, job: null,
        ownedA: '-0.01', ownedB: String(Number(pair.ratio) * 0.01), pending: false, residual: false, pendingLeverage: false,
        adl: false, rebalance: false, reservedUsd: '0', exposureUsd: '1200', pnlUsd: null, spreadBps: '15', at: body.now, notice: null }];
    }
    control.account = body.account;
    await json(route, body);
  });
  return { page, site, control };
}

async function capture(page, label) {
  await page.evaluate(() => window.scrollTo(0, 0));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.equal(await page.locator('.arb-desk [style]').count(), 0);
  if (await dialog(page).count()) assert.equal(await dialog(page).evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
  if (process.env.TP_ARBITRAGE_SCREENSHOTS) {
    await page.screenshot({ path: 'output/playwright/arb-' + label + '-' + page.viewportSize().width + '.png', caret: 'initial' });
  }
}

async function compare(page) {
  await channel(page, '双通道对比');
  const d = dialog(page);
  await d.getByLabel('试算数量').fill('0.02');
  const row = label => d.getByRole('row').filter({ hasText: label });
  try {
    await row('可执行价差').getByText('+9.67 bp').waitFor();
    await row('可执行价差').getByText('+14.33 bp').waitFor();
  } catch (error) { throw new Error(await d.innerText(), { cause: error }); }
  for (const [label, a, b] of [
    ['多/空均价', '60,001 / 60,059', '60,002 / 60,088'],
    ['开仓手续费', '1.2006 USDT', '1.80135 USD'],
    ['预估初始保证金', '480.24 USDT', '241.983365 USD'],
    ['资金利用率', '2.499×', '4.959×'],
    ['可开量估算', '0.15 BTC', '0.15 BTC'],
  ]) {
    const values = await row(label).locator('td').allInnerTexts();
    assert.deepEqual(values.map(value => value.split('\n')[0]), [a, b], label);
  }
}

test('统一入口、同量逐档对比、两侧选中、方向与三种屏宽，切换零交易写入', async t => {
  const { page, site, control } = await fixture(t);
  await page.goto(site.origin + '/' + entry);
  await page.getByLabel('每腿数量').fill('0.02');
  const tab = page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true });
  const nav = page.locator('.nav-item', { hasText: '跨所套利' });
  assert.equal(await nav.count(), 1);
  assert.equal(await nav.getAttribute('aria-current'), 'page');
  for (const size of [viewport, mobile, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(size);
    await page.locator('.ns-desk .cx-workbench[data-compact="' + (size.width < 960) + '"]').waitFor();
    await page.locator('.ns-spread-chart svg').first().waitFor();
    const chart = page.locator('.ns-spread-chart');
    if (size === viewport) await button(chart, '7 天').click();
    await chart.getByText('有效 168/168 小时').waitFor();
    await capture(page, 'native');
    await compare(page);
    await capture(page, 'compare');
    if (size.width < 1000 || size === viewport) await button(dialog(page), '返回原生跨所').click();
  }
  await dialog(page).getByLabel('试算数量').fill('1');
  await dialog(page).getByText(/两腿深度不足/).first().waitFor();
  assert.equal(await dialog(page).getByText('+9.67 bp').count(), 0);
  await button(dialog(page), '选择CrossEx').click();
  await page.waitForURL(site.origin + '/' + destination);
  await page.locator('.cxw-title').getByText('BTC', { exact: false }).first().waitFor();
  assert.equal(await tab.count(), 1);
  assert.equal(await tab.getAttribute('href'), destination);
  assert.equal(await nav.getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('.ns-desk').count(), 0);
  assert.equal(await page.getByLabel('主腿参考金额').inputValue(), '');
  await page.getByLabel('主腿参考金额').fill('1300');
  for (const size of [viewport, mobile, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(size);
    await page.locator('.cx-desk .cx-workbench[data-compact="' + (size.width < 960) + '"]').waitFor();
    if (size === mobile) await button(page.locator('.cxw-bottom'), '总览').click();
    await capture(page, 'cross');
  }
  await compare(page);
  await button(dialog(page), '选择原生跨所').click();
  await page.waitForURL(site.origin + '/' + entry);
  assert.equal(await page.getByLabel('每腿数量').inputValue(), '0.02');
  await channel(page, '持仓与任务');
  await dialog(page).getByRole('region', { name: '原生跨所持仓' }).getByText(/BTC/).first().waitFor();
  await button(dialog(page), 'CrossEx').click();
  assert.equal(await dialog(page).getByRole('region', { name: '原生跨所持仓' }).count(), 0);
  await button(dialog(page), '任务').click();
  await dialog(page).getByRole('region', { name: 'CrossEx任务' }).waitFor();
  await button(dialog(page), '历史记录').click();
  await button(dialog(page), '关闭窗口').click();
  await button(page, '互换多空交易所方向').click();
  await channel(page, 'CrossEx');
  await page.waitForURL(site.origin + '/#/crossex/' + contracts.toReversed().join('/'));
  const legs = page.locator('.cxw-title .cxw-venues > span');
  await legs.nth(0).filter({ hasText: 'Bybit' }).getByText('多', { exact: true }).waitFor();
  await legs.nth(1).filter({ hasText: 'Binance' }).getByText('空', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('主腿参考金额').inputValue(), '');
  assert.deepEqual(control.writes, []);
  assert.deepEqual(control.orders, []);
});

test('双通道缺腿、过期、隐藏与延迟目录拒绝带错，模块独立启停', async t => {
  const { page, site, control } = await fixture(t);
  await page.goto(site.origin + '/' + entry);
  await page.getByLabel('每腿数量').fill('0.02');
  control.missing = true;
  await channel(page, 'CrossEx');
  await dialog(page).getByText(/在售目录未收录.*Bybit/).waitFor();
  assert.equal(new URL(page.url()).hash, entry);
  await page.keyboard.press('Escape');
  control.missing = false;
  control.catalogAge = 720000;
  for (const action of ['双通道对比', 'CrossEx']) {
    await channel(page, action);
    await dialog(page).getByText(/在售目录时间无效或已过期/).waitFor();
    assert.equal(new URL(page.url()).hash, entry);
    await page.keyboard.press('Escape');
  }
  control.catalogAge = 0;
  control.stale = true;
  await channel(page, 'CrossEx');
  await dialog(page).getByText(/缺失或已过期/).waitFor();
  await page.keyboard.press('Escape');
  control.stale = false;
  const pending = await nextRequest(page, '**/api/crossex/catalog?*');
  await channel(page, 'CrossEx');
  const delayed = await pending.taken;
  await page.keyboard.press('Escape');
  await button(page, '互换多空交易所方向').click();
  await lateReply(delayed, { stale: false, updatedAt: Date.now(), items: [] });
  assert.equal(await page.getByLabel('做多交易所').inputValue(), 'bybit');
  assert.equal(await dialog(page).count(), 0);
  await channel(page, '双通道对比');
  await dialog(page).locator('tbody strong').nth(1).waitFor();
  await hidden(page, true);
  await dialog(page).locator('tbody strong').first().waitFor({ state: 'detached' });
  await hidden(page, false);
  await dialog(page).locator('tbody strong').nth(1).waitFor();
  control.cross = false;
  await dialog(page).getByText(/两通道均启用后/).waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await button(toolbar(page), '双通道对比').isDisabled());
  control.native = false;
  control.cross = true;
  await page.waitForFunction(() => !document.querySelector('.arb-toolbar>button')?.disabled);
  await page.locator('.ns-desk').waitFor();
  control.monitor = false;
  await page.getByText('原生跨所已关闭', { exact: true }).last().waitFor();
  await page.locator('.ns-desk').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.nav-item[href="#/crossex"]').count(), 1);
  await hash(page, destination);
  await page.locator('.cx-desk').waitFor();
  control.cross = false;
  await page.getByText('CrossEx已关闭', { exact: true }).waitFor();
  assert.equal(await page.locator('.cx-desk').count(), 0);
  assert.equal(await page.locator('.nav-item', { hasText: '跨所套利' }).count(), 0);
  assert.deepEqual(control.writes, []);
});

test('P1-B2 带参 CrossEx 对比目录 503 只影响对比，工作台与普通输入不卸载且不发单', async t => {
  const { page, site, control } = await fixture(t);
  await page.goto(site.origin + '/' + destination);
  const amount = page.getByLabel('主腿参考金额');
  await amount.fill('1420');
  const original = await amount.elementHandle();
  const requests = [];
  await page.route('**/api/crossex/catalog?*', route => {
    requests.push(new URL(route.request().url()).searchParams.get('refresh'));
    return json(route, { message: '对比合约目录暂时不可用' }, 503);
  });
  await channel(page, '双通道对比');
  await dialog(page).getByText('对比合约目录暂时不可用').waitFor();
  assert.equal(await dialog(page).getByRole('button', { name: /不带入组合/ }).count(), 0);
  await button(dialog(page), '关闭窗口').click();
  assert.ok(await original.evaluate(el => el.isConnected));
  assert.equal(await amount.inputValue(), '1420');
  assert.equal(new URL(page.url()).hash, destination);
  assert.deepEqual(requests, [null]);
  assert.deepEqual(control.writes, []);
});

test('P2-B3 带参 CrossEx 页签返回遇目录 403 或 423 清除草稿，临时 503 重试保留普通输入', async t => {
  const { page, site, control } = await fixture(t);
  await page.goto(site.origin + '/' + destination);
  const amount = page.getByLabel('主腿参考金额');
  for (const status of [503, 403, 423]) {
    await amount.fill('1420');
    await hash(page, '#/logs');
    await amount.waitFor({ state: 'detached' });
    await page.route('**/api/crossex/catalog?*', route =>
      json(route, { message: '合约目录暂时不可用' }, status), { times: 1 });
    await page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true }).click();
    await button(page, status === 503 ? '立即重试' : '重试').click();
    await page.locator('.cxw-title').getByText(/BTC/).first().waitFor();
    assert.equal(await amount.inputValue(), status === 503 ? '1420' : '');
  }
  assert.deepEqual(control.writes, []);
});

test('P2-B4 原生切换或对比目录拒读后清除 CrossEx 金额，503 保留且重试不发单', async t => {
  const { page, site, control } = await fixture(t);
  const amount = page.getByLabel('主腿参考金额');
  await page.goto(site.origin + '/' + destination);
  for (const [action, status] of [['CrossEx', 403], ['双通道对比', 423], ['双通道对比', 503]]) {
    await amount.fill('1420');
    await channel(page, '原生跨所');
    await page.locator('.ns-desk').waitFor();
    await page.route('**/api/crossex/catalog?*', route =>
      json(route, { message: '核对目录失败' }, status), { times: 1 });
    await channel(page, action);
    await dialog(page).getByText('核对目录失败').waitFor();
    await button(dialog(page), '关闭窗口').click();
    await channel(page, 'CrossEx');
    await amount.waitFor();
    assert.equal(await amount.inputValue(), status === 503 ? '1420' : '', action + ' ' + status);
  }
  assert.deepEqual(control.writes, []);
});

test('P2-B4 在 CrossEx 对比时目录拒读，当前草稿不会随账户刷新写回页签', async t => {
  const { page, site, control } = await fixture(t);
  await page.goto(site.origin + '/' + destination);
  const amount = page.getByLabel('主腿参考金额');
  await amount.fill('1650');
  await page.route('**/api/crossex/catalog?*', route =>
    json(route, { message: '禁止读取目录' }, 403), { times: 1 });
  await channel(page, '双通道对比');
  await dialog(page).getByText('禁止读取目录').waitFor();
  await button(dialog(page), '关闭窗口').click();
  assert.equal(await amount.inputValue(), '');
  const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?'));
  await button(page.locator('.cxw-top'), '刷新').click();
  await next;
  await channel(page, '原生跨所');
  await page.locator('.ns-desk').waitFor();
  await channel(page, 'CrossEx');
  await amount.waitFor();
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(control.writes, []);
});

test('P2-B5 CrossEx 开仓写回执在途时对比与转通道不读目录，原号回执可见并主动刷新，随后拒读清除金额', async t => {
  const { page, site, control } = await fixture(t);
  await page.clock.install();
  await page.goto(site.origin + '/' + destination);
  const amount = page.getByLabel('主腿参考金额');
  const compareButton = button(toolbar(page), '双通道对比');
  const transfer = button(toolbar(page), '原生跨所');
  await amount.fill('1420');
  await page.route('**/api/crossex/preview', route => {
    const { plan } = route.request().postDataJSON();
    return json(route, { plan, account: control.account, expiresAt: Date.now() + 30000, previewId: 'held-preview',
      pricing: { errors: [], next: plan.qty, nextB: plan.qty, gateLimit: '60030', shortLimit: '60060',
        orderIM: '280', requiredMargin: '285' } });
  });
  await button(page.locator('.cx-ticket'), '单次').click();
  await button(page, '预览实盘开仓').click();
  await page.locator('.cx-ticket .cx-preview').waitFor();
  assert.ok(await compareButton.isEnabled() && await transfer.isEnabled());
  const path = '/api/trade-requests/v1/write/crossex/start';
  const pending = await nextRequest(page, '**' + path);
  await button(page, '确认实盘计划').click();
  await button(page.getByRole('dialog'), '确认发送实盘委托').click();
  const write = await pending.taken;
  const { requestId, previewId } = write.request().postDataJSON();
  assert.ok(requestId);
  assert.equal(previewId, 'held-preview');
  let catalogs = 0;
  await page.route('**/api/crossex/catalog?*', route => {
    catalogs++;
    return json(route, { message: '拒绝核对目录' }, 403);
  });
  const blocked = [];
  for (const target of [compareButton, transfer]) {
    const disabled = await target.isDisabled();
    blocked.push([disabled, await target.getAttribute('title')]);
    await target.evaluate(el => el.click());
    if (!disabled) {
      await dialog(page).getByText('拒绝核对目录').waitFor();
      await button(dialog(page), '关闭窗口').click();
    }
  }
  assert.ok(await button(page, '全部急停').isEnabled());
  // Freeze normal polling. Only a receipt-triggered refresh can satisfy the state read below.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 200)));
  const refresh = page.waitForRequest('**/api/crossex/state?*', { timeout: 2500 }).then(() => true, () => false);
  const text = '已受理，将在每批发送前重新核对';
  const receipt = page.getByText(text, { exact: true }).first().waitFor({ timeout: 2500 }).then(() => true, () => false);
  await json(write, { message: text });
  assert.deepEqual({ receipt: await receipt, refresh: await refresh, catalogs }, { receipt: true, refresh: true, catalogs: 0 });
  for (const [disabled, reason] of blocked) {
    assert.ok(disabled);
    assert.match(reason, /请求处理中/);
  }
  await page.clock.resume();
  await amount.fill('1650');
  assert.ok(await compareButton.isEnabled() && await transfer.isEnabled());
  await compareButton.click();
  await dialog(page).getByText('拒绝核对目录').waitFor();
  await button(dialog(page), '关闭窗口').click();
  assert.equal(await amount.inputValue(), '');
  assert.equal(catalogs, 1);
  assert.deepEqual(control.writes, ['/api/crossex/preview', path]);
  assert.deepEqual(control.orders, []);
});

test('站内返回只恢复同账户普通输入，预览和待核原号不跨通道，关页清理', async t => {
  const { page, site, control } = await fixture(t);
  await page.goto(site.origin + '/' + entry);
  const amount = page.getByLabel('主腿参考金额');
  const tabs = page.locator('.open-pages');
  const quantity = page.getByLabel('每腿数量');
  const preview = button(page, '预览双腿委托');
  await quantity.fill('0.02');
  const pending = await nextRequest(page, '**/api/native-spread/preview');
  await preview.click();
  const held = await pending.taken;
  await channel(page, 'CrossEx');
  await amount.fill('1420');
  await lateReply(held, { message: '旧通道的回包' });
  assert.equal(await page.getByText('旧通道的回包').count(), 0);
  await hash(page, '#/logs');
  await amount.waitFor({ state: 'detached' });
  await tabs.getByRole('link', { name: '跨所套利', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('input[placeholder="输入金额"]')?.value === '1420');
  assert.equal(await page.locator('.cx-preview').count(), 0);
  await page.route('**/api/crossex/preview', route => {
    const { plan } = route.request().postDataJSON();
    return json(route, { plan, account: control.account, expiresAt: Date.now() + 30000, previewId: 'cross-only',
      pricing: { errors: [], next: plan.qty, nextB: plan.qty, gateLimit: '60030', shortLimit: '60060',
        orderIM: '280', requiredMargin: '285' } });
  });
  await button(page.locator('.cx-ticket'), '单次').click();
  await button(page, '预览实盘开仓').click();
  await page.locator('.cx-ticket .cx-preview').waitFor();
  await channel(page, '原生跨所');
  assert.equal(await quantity.inputValue(), '0.02');
  assert.equal(await page.locator('#native-preview').count(), 0);
  await page.route('**/api/native-spread/preview', route => {
    const native = route.request().postDataJSON();
    return json(route, { id: randomUUID(), expiresAt: Date.now() + 45000, intent: { native }, notional: '1200',
      legs: venues.map((venue, i) => ({ venue, symbol, side: i ? 'short' : 'long', accountId: '***1234',
        orderSide: i ? 'sell' : 'buy', reduceOnly: false, quantity: native.quantity, instrument: { contractSize: '1' },
        priceBound: i ? '59999' : '60060', quote: { bid: '59999', ask: '60000', receivedAt: Date.now() } })) });
  });
  await preview.click();
  await button(page, '确认双腿委托').waitFor();
  await channel(page, 'CrossEx');
  await amount.waitFor();
  assert.equal(await amount.inputValue(), '1420', '同账户同方向返回恢复自己的开仓输入');
  assert.equal(await page.locator('.cx-ticket .cx-preview').count(), 0);
  assert.equal(await page.locator('#native-preview').count(), 0);
  const key = 'trading-platform:native-spread:confirm:v1:/';
  const record = { kind: 'manual', requestId: 'exec-v1-' + randomUUID(), previewId: randomUUID() };
  await page.evaluate(({ key, record }) => sessionStorage.setItem(key, JSON.stringify(record)), { key, record });
  const lookups = [];
  await page.route('**/api/trade-requests/v1/status?*', route => {
    const params = Object.fromEntries(new URL(route.request().url()).searchParams);
    lookups.push(params);
    return json(route, { ...params, version: 1, state: 'unknown' });
  });
  await channel(page, '原生跨所');
  await page.getByText(/当前登录无法确认原请求/).first().waitFor();
  assert.deepEqual(lookups, [{ domain: 'execution', operation: 'confirm', requestId: record.requestId }]);
  assert.equal(await page.locator('#native-preview').count(), 0);
  await channel(page, 'CrossEx');
  await amount.fill('1650');
  await button(tabs, '关闭标签 跨所套利').click();
  await amount.waitFor({ state: 'detached' });
  await hash(page, destination);
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), key), record);
  assert.deepEqual(control.writes, ['/api/native-spread/preview', '/api/crossex/preview', '/api/native-spread/preview']);
});

test('按汇总原组合回到 CrossEx，A 腿为空时按方向对比，非等量不猜配', async t => {
  const { page, site, control } = await fixture(t);
  control.projected = { id: 'custom', ratioMode: 'qty', ratio: '1',
    legA: { symbol: contracts[1], venue: 'BYBIT', side: 'SHORT' },
    legB: { symbol: contracts[0], venue: 'BINANCE', side: 'LONG' } };
  await page.goto(site.origin + '/' + entry);
  await page.locator('.ns-desk').waitFor();
  for (const ratio of ['1', '2']) {
    control.projected.ratio = ratio;
    await channel(page, '持仓与任务');
    await dialog(page).getByRole('button', { name: /查看CrossEx组合/ }).click();
    const legs = page.locator('.cxw-title .cxw-venues > span');
    await legs.nth(0).filter({ hasText: 'Bybit' }).getByText('空', { exact: true }).waitFor();
    await legs.nth(1).filter({ hasText: 'Binance' }).getByText('多', { exact: true }).waitFor();
    if (ratio === '1') {
      await channel(page, '双通道对比');
      await dialog(page).getByText(/Binance 多.*Bybit 空/).waitFor();
      await dialog(page).getByLabel('试算数量').fill('0.02');
      await dialog(page).getByText('+14.33 bp').waitFor();
      await button(dialog(page), '选择原生跨所').click();
      await page.waitForURL(site.origin + '/' + entry);
      assert.equal(await page.getByLabel('做多交易所').inputValue(), 'binance');
    } else {
      for (const action of ['双通道对比', '原生跨所']) {
        await channel(page, action);
        await dialog(page).getByText(/同标的、等量多空/).waitFor();
        assert.equal(await dialog(page).getByRole('table').count(), 0);
        await page.keyboard.press('Escape');
      }
    }
  }
  assert.deepEqual(control.writes, []);
});

test('外部带参直达及更换账户绑定均不沿用已打开组合的草稿', async t => {
  const { page, site, control } = await fixture(t);
  const amount = page.getByLabel('主腿参考金额');
  const direct = async () => {
    await hash(page, destination);
    await page.locator('.cxw-title').getByText(/BTC/).first().waitFor();
    assert.equal(await amount.inputValue(), '');
  };
  await page.goto(site.origin + '/' + destination);
  await amount.fill('66');
  await hash(page, '#/logs');
  await amount.waitFor({ state: 'detached' });
  await direct();
  await amount.fill('77');
  await channel(page, '原生跨所');
  await page.locator('.ns-desk').waitFor();
  control.binding = 'new-binding';
  await channel(page, 'CrossEx');
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(control.writes, []);
});
