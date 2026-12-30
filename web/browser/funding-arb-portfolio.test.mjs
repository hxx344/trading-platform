import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { summarizeCycle } from '../../src/asset/positions-cycle.ts';
import { summarizeNativePortfolio } from '../../src/dual-leg/native-portfolio.ts';
import { buildOpportunityRow, DEFAULT_FUNDING_ARB_QUERY } from '../../src/funding-arb/types.ts';
import { hash, hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

const now = Date.UTC(2026, 11, 17, 12);
const at = new Date(now).toISOString(), since = now - 86_400_000;
const venues = ['binance', 'bybit'];
const legs = venues.map((venue, i) => ({
  assetKey: 'crypto:BTC', symbol: 'BTC', contractSymbol: 'BTCUSDT', quoteCurrency: 'USDT', category: 'crypto', venue, venueName: venue, kind: 'cex',
  annualized: i, rate: i / 1095, fundingAt: now, intervalHours: 8, nextFundingAt: now + 3600_000, marketStatus: 'open',
  bid: 100 + i * 0.1, ask: 100.01 + i * 0.1, bidAskAt: now, spreadBps: 1, takerFeeBps: 5, scaled: false,
}));
const query = { ...DEFAULT_FUNDING_ARB_QUERY, notional: 1000, leverage: 1, bufferPct: 20, holdingHours: 72 };
const row = buildOpportunityRow(legs[0], legs[1], 2, { ...query, now,
  lookupSettled: () => ({ ann: 1, longAnn: 0, shortAnn: 1, asOf: now }) });
Object.assign(row.economics, { status: 'verified', depthStatus: 'verified', depthAt: now, feasible: true });
const state = { generatedAt: now, capturedAt: now, rows: [row], query, historyMeta: {}, kpi: {}, venues: [], watchlist: [],
  storageAvailable: true, totalPages: 1, totalFiltered: 1 };

function positions(venue) {
  if (!venues.includes(venue)) return { generatedAt: at, exchanges: [{ id: venue, accounts: [] }] };
  const long = venue === 'binance';
  const position = {
    symbol: 'BTCUSDT', instrumentId: 'BTCUSDT', side: long ? 'long' : 'short', quantity: '1', quantityUnit: 'BTC',
    contractSize: '1', priceCurrency: 'USDT', pnlCurrency: 'USDT', entryPrice: '100', sourceUpdatedAt: new Date(since).toISOString(),
    unrealizedPnl: '0', markPrice: '100', liquidationPrice: long ? '95' : '120',
    cycle: summarizeCycle({
      updatedAt: at, complete: true, current: long ? '1' : '-1', since, currency: 'USDT', notes: [],
      fundingAttributable: true, openingFraction: null,
      fills: [{ id: 'open', quantity: '1', price: '100', time: since, fee: '-0.05', feeCurrency: 'USDT', side: long ? 'buy' : 'sell', realizedPnl: '0' }],
      cash: [{ id: 'payment', kind: 'funding', time: now - 3_600_000, amount: long ? '-0.1' : '2.4', currency: 'USDT' }],
    }),
  };
  return { generatedAt: at, exchanges: [{ id: venue, name: venue, accounts: [{ id: '1', configured: true, name: '账本',
    scopes: [{ id: long ? 'um' : 'linear-usdt', status: 'live', fetchedAt: at, positions: [position] }] }] }] };
}

async function checkLayout(page, name) {
  if (process.env.TP_FUNDING_ARB_SHOTS) await page.screenshot({
    path: join(process.env.TP_FUNDING_ARB_SHOTS, `${name}-${page.viewportSize().width}.png`), fullPage: true, animations: 'disabled',
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
}

test('持仓收益、预算和原生资金费规则草稿分开读取，预览不启动规则', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { fundingArb: true, nativeSpread: true, asset: true }, monitor: {} }) }));
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(now));
  const slot = data => ({ data, receivedAt: now, failedAt: null, error: null });
  const accounts = venues.map(venue => ({
    venue, accountId: '***1234', accountMode: 'standard', positions: slot([]),
    balance: slot({ currency: 'USDT', available: '1200', equity: '1400', usdt: null }),
  }));
  const nativeVenues = [...venues, 'bitget'];
  accounts.push({ venue: 'bitget', accountId: '***5678', accountMode: 'one-way', positions: slot([]),
    balance: slot({ currency: 'USDT', available: null, equity: '300', usdt: { equity: '94', available: '80' } }) });
  const portfolio = summarizeNativePortfolio(accounts, [], nativeVenues, now);
  const writes = [];
  let reads = 0;
  await page.route('**/api/funding-arb/state*', route => json(route, state));
  await page.route('**/api/funding-arb/detail*', route => json(route, { generatedAt: now, capturedAt: now, assetKey: 'crypto:BTC', legs,
    symbol: 'BTC', category: 'crypto', hours: 720, window: '30d', history: { points: [], stepMinutes: 15 }, selectedPair: row }));
  await page.route('**/api/asset/positions*', route => {
    reads++;
    return json(route, positions(new URL(route.request().url()).searchParams.get('exchange')));
  });
  await page.route('**/api/native-spread/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') writes.push(path);
    if (path.endsWith('/state')) return json(route, { venues: nativeVenues, transport: 'simulated', portfolio, rules: [], jobs: [] });
    if (path.endsWith('/symbols')) return json(route, { symbols: ['BTCUSDT'] });
    if (!path.endsWith('/preview')) return json(route, { message: '测试未提供此数据' }, 404);
    const native = route.request().postDataJSON();
    return json(route, { intent: { native }, id: randomUUID(), expiresAt: now + 30_000, notional: '990',
      legs: venues.map((venue, i) => ({ venue, symbol: native.symbol, accountId: '***1234', side: i ? 'short' : 'long',
        orderSide: i ? 'sell' : 'buy', reduceOnly: false, quantity: native.quantity, instrument: { contractSize: '1' },
        priceBound: '100', quote: { receivedAt: now, bid: '100', ask: '100.01' } })),
    });
  });
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  await page.getByLabel('每腿数量').fill('0.123');
  await hash(page, '#/funding-arb');
  const portfolioTab = page.getByRole('button', { name: '持仓与分配', exact: true });
  await portfolioTab.waitFor();
  assert.equal(reads, 0);
  await portfolioTab.click();
  const panel = page.locator('.funding-arb-portfolio');
  await panel.getByText('本轮实收已核对', { exact: false }).waitFor();
  await panel.getByText('2.30', { exact: true }).waitFor();
  await panel.getByText(/请核对保证金/).waitFor();
  await checkLayout(page, 'holdings');
  await page.setViewportSize(mobile);
  await checkLayout(page, 'holdings');
  const nextDetail = page.waitForRequest(r => new URL(r.url()).pathname === '/api/funding-arb/detail');
  await panel.getByRole('link', { name: '行情详情' }).click();
  const params = new URL((await nextDetail).url()).searchParams;
  assert.equal(params.get('longVenue'), 'binance');
  assert.equal(params.get('shortVenue'), 'bybit');
  assert.equal(params.get('hours'), '720', '沿用机会榜默认 30d 窗口，不回退成详情默认的 72 小时');
  assert.equal(await page.getByLabel('详情做多场所').inputValue(), 'binance');
  assert.equal(await page.getByLabel('详情做空场所').inputValue(), 'bybit');
  await page.getByRole('link', { name: '返回总览' }).click();
  await portfolioTab.waitFor();
  if (!await panel.isVisible()) await portfolioTab.click();
  await panel.getByRole('button', { name: '账户分配' }).click();
  const draft = panel.getByRole('button', { name: '自动草稿', exact: true });
  await draft.waitFor();
  assert.equal(await panel.getByLabel(/Bitget .*资金预算/).inputValue(), '80');
  const budget = panel.getByLabel(/Binance .*资金预算/);
  await budget.fill('1199');
  await draft.waitFor({ state: 'hidden' });
  const input = await budget.elementHandle();
  await hidden(page, true);
  const resume = await nextRequest(page, '**/api/native-spread/state');
  await hidden(page, false);
  const pending = await resume.taken;
  assert.ok(await input.evaluate(node => node.isConnected));
  assert.equal(await budget.inputValue(), '1199');
  assert.deepEqual(writes, []);
  await pending.fallback();
  await page.waitForFunction(node => node.isConnected && node.value === '1199', input);
  await budget.fill('1200');
  await draft.waitFor();
  await checkLayout(page, 'allocation');
  await page.setViewportSize(viewport);
  await checkLayout(page, 'allocation');
  await draft.click();
  const preview = page.getByRole('button', { name: '预览自动规则' });
  await preview.waitFor();
  assert.equal(await page.getByLabel('同时使用资金费条件').isChecked(), true);
  assert.equal(await page.getByLabel(/开仓年化费差/).inputValue(), '100.00');
  assert.deepEqual(writes, []);
  await preview.click();
  const review = page.locator('section[aria-label="原生交易预览"]');
  await review.getByText(/实时净年化费差 ≥ 100%/).waitFor();
  assert.match(await review.innerText(), /实时净年化费差 ≤ 0% 且价差 ≤/);
  const tabs = page.locator('.open-pages');
  await tabs.locator('a[href="#/funding-arb"]').click();
  await review.waitFor({ state: 'detached' });
  await tabs.getByRole('link', { name: '跨所套利', exact: true }).click();
  await preview.waitFor();
  assert.equal(await page.getByLabel('开仓年化费差').inputValue(), '100.00');
  assert.equal(await review.count(), 0, '返回保留输入，不能沿用之前的预览');
  assert.deepEqual(writes, ['/api/native-spread/preview']);

  await tabs.locator('a[href="#/funding-arb"]').click();
  await portfolioTab.click();
  await panel.getByText(/原生账户 · 模拟盘/).waitFor();
  await hidden(page, true);
  const denied = await nextRequest(page, '**/api/native-spread/state');
  await hidden(page, false);
  await json(await denied.taken, { message: '原生状态权限已撤销' }, 403);
  await panel.getByText(/原生账户 · 待核实/).waitFor();
  await tabs.getByRole('link', { name: '跨所套利', exact: true }).click();
  assert.equal(await page.getByLabel('每腿数量').inputValue(), '', '持仓与分配页失权也要丢弃原生草稿');
});
