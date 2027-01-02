import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withMarketMetadata } from '../../src/vendor/perpetual-stream.mjs';
import { createPerpetualScannerDataService } from '../../src/vendor/perpetual-scanner-data-service.mjs';
import { monitorScopes } from '../../src/shell-view.ts';
import { emptyNativePortfolioView } from '../../src/dual-leg/native-portfolio.ts';
import { fundingRankingHttp } from '../../src/service/funding-ranking.ts';
import { mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';
import { browser } from './monitor-loading-fixture.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Build deterministic 32-day 8-hour settlement records from a per-day net percent pattern (oldest -> newest). */
function buildLegRecords(now, dailyNetPercents, days = dailyNetPercents.length, baseLongRate = 0.0001) {
  const endSlot = Math.floor(now / (8 * HOUR)) * (8 * HOUR);
  const totalDays = days;
  const longRecords = [];
  const shortRecords = [];
  // Add 1 preceding day before the window so 30d rolling coverage has a preceding record.
  const leadSlots = 3;
  const startSlot = endSlot - (totalDays * 3 + leadSlots - 1) * (8 * HOUR);
  for (let i = 0; i < totalDays * 3 + leadSlots; i++) {
    const time = startSlot + i * (8 * HOUR);
    const dayIdx = Math.floor((i - leadSlots) / 3);
    const dayNetPct = dayIdx >= 0 ? dailyNetPercents[dayIdx] : 0.05;
    const perSlotDiff = (dayNetPct / 100) / 3;
    longRecords.push({ time, rate: baseLongRate });
    shortRecords.push({ time, rate: baseLongRate + perSlotDiff });
  }
  const coverage = { from: startSlot, to: endSlot };
  return { longRecords, shortRecords, coverage };
}

function stabilityPattern(kind) {
  if (kind === 'STEADY') {
    // 27/30 positive (90%), 7d 6/7 (86%), max streak 1d, max drawdown 0.03%, stdAnn ~9.47% (<=10%), 30d net ~+1.395%
    return Array.from({ length: 30 }, (_, i) => (i === 5 || i === 15 || i === 25 ? -0.03 : 0.055));
  }
  if (kind === 'CAP') {
    // 26/30 positive (87%), 7d 6/7 (86%), max streak 3d (indices 10,11,12), drawdown ~0.075%, stdAnn ~9.69% (<=10%)
    return Array.from({ length: 30 }, (_, i) => {
      if (i === 10 || i === 11 || i === 12) return -0.025;
      if (i === 28) return -0.024;
      return 0.052;
    });
  }
  if (kind === 'VOLATILE') {
    // 27/30 positive (90%), 7d 6/7 (86%), max streak 1d, drawdown 0.03%, BUT stdAnn > 15% (>10% curated cap)
    return Array.from({ length: 30 }, (_, i) => (i === 5 || i === 15 || i === 25 ? -0.03 : (i % 2 === 0 ? 0.14 : 0.02)));
  }
  if (kind === 'MICRO') {
    // Same steady funding as STEADY, but low FDV ($50M, rank 500) so curated default filters it out
    return Array.from({ length: 30 }, (_, i) => (i === 5 || i === 15 || i === 25 ? -0.03 : 0.055));
  }
  if (kind === 'CHOPPY') {
    // 18/30 positive (60%), 4d neg streak, drawdown ~0.36%, 30d net > 0
    return Array.from({ length: 30 }, (_, i) => {
      if (i >= 10 && i <= 13) return -0.09;
      if (i % 4 === 0) return -0.04;
      return 0.06;
    });
  }
  // NEWCOIN: only 12 days of history
  return Array.from({ length: 12 }, () => 0.09);
}

async function openStabilityWorkspace(t, { allPending = false, scannerPendingOnly = false, cold = 0, includeCuratedEdge = false, pepe = false } = {}) {
  let streamId = 'stability-fixture';
  const bases = pepe ? ['PEPE'] : [
    ...Array.from({ length: cold }, (_, i) => 'A' + i),
    'STEADY', 'CAP', 'NEWCOIN', 'CHOPPY',
    ...(includeCuratedEdge ? ['MICRO', 'VOLATILE'] : []),
  ];
  const venues = ['binance', pepe ? 'okx' : 'bybit'];
  const symbolOf = (exchange, base) => pepe ? (exchange === 'binance' ? '1000PEPEUSDT' : 'PEPE-USDT-SWAP') : base + 'USDT';
  const now = Math.floor(Date.now() / (8 * HOUR)) * (8 * HOUR) + 60_000;
  // The quote observation advances on every read. The published settlement
  // slot must remain fixed even if the test crosses a minute boundary.
  const nextFundingAt = Date.now() + HOUR;
  const listedOld = now - 120 * DAY;
  const listedNew = now - 15 * DAY;
  const exchanges = venues.map(id => ({
    id, name: id === 'binance' ? 'Binance' : id === 'okx' ? 'OKX' : 'Bybit', kind: 'cex', status: 'live',
    marketCount: bases.length, quoteCount: bases.length, lastMessageAt: now, error: null,
  }));
  const catalog = new Map();
  for (const base of bases) {
    for (const exchange of venues) {
      const symbol = symbolOf(exchange, base);
      catalog.set(`${exchange}:${symbol}`, {
        exchange, base, symbol, quoteCurrency: 'USDT',
        listedAt: base === 'NEWCOIN' ? listedNew : listedOld,
        assetClass: 'crypto', identityVerified: true, identitySource: 'fixture', contractSize: 1,
        ...(pepe ? { rawBase: exchange === 'binance' ? '1000PEPE' : 'PEPE', multiplier: exchange === 'binance' ? 1000 : 1 } : {}),
        ...(exchange === 'okx' ? { takerFeeRate: 0.0005, takerFeeSource: 'okx-standard' } : {}),
        ...(exchange === 'bybit' ? { takerFeeRate: 0.00055, takerFeeSource: 'bybit-standard' } : {}),
      });
    }
  }
  const snapshot = () => {
    const liveNow = Date.now();
    const quotes = [...catalog.values()].map(market => {
      const short = market.exchange !== 'binance';
      const mid = pepe ? (short ? 0.0000101 : 0.00001) : 100;
      const half = pepe ? 0.0000000001 : 0.01;
      const size = pepe ? 5_000_000_000 : 500;
      const resolvedMarket = short ? { ...market, takerFeeAt: liveNow } : market;
      return withMarketMetadata({
        ...resolvedMarket,
        bid: mid - half, ask: mid + half, bidSize: size, askSize: size,
        mark: mid, last: mid, bidAskAt: liveNow, bidAt: liveNow, askAt: liveNow, markAt: liveNow,
        receivedAt: liveNow, sourceTime: liveNow, transport: 'ws',
        // Current 8h funding spread = +0.025% (~0.075%/24h, intentionally < 0.30% round-trip cost so 30d shortlist horizon is tested).
        fundingRate: short ? 0.00035 : 0.0001,
        fundingAt: liveNow, nextFundingAt, fundingIntervalHours: 8,
      }, resolvedMarket, liveNow);
    });
    return {
      schemaVersion: 1, monitorId: 'perpetual', streamId, sequence: 1, status: 'live',
      generatedAt: liveNow, staleAfterMs: 60_000, exchanges, quotes,
    };
  };

  // Precompute deterministic settled funding legs per base.
  const fundingLegs = new Map(), original = new Map(snapshot().quotes.map(q => [q.exchange + ':' + q.symbol, q]));
  for (const base of bases) {
    const pattern = stabilityPattern(pepe ? 'STEADY' : base);
    const { longRecords, shortRecords, coverage } = buildLegRecords(now, pattern, pattern.length);
    for (const exchange of venues) {
      const key = `${exchange}:${symbolOf(exchange, base)}`;
      const market = catalog.get(key);
      const liveSnap = original.get(key);
      const isPending = allPending || base.startsWith('A');
      fundingLegs.set(key, {
        key, exchange, symbol: market.symbol, identity: liveSnap.historyIdentity, listedAt: market.listedAt,
        status: isPending ? 'pending' : 'ready',
        fetchedAt: isPending ? null : Date.now(),
        coverage: isPending ? null : coverage,
        records: isPending ? [] : (exchange === 'binance' ? longRecords : shortRecords),
        backfillComplete: !isPending,
        freshUntil: Date.now() + 12 * HOUR,
        error: '',
      });
    }
  }
  const fundingHistory = {
    read({ pairs }) {
      const legs = Object.create(null);
      for (const pair of pairs) {
        for (const key of [pair.longKey, pair.shortKey]) {
          const leg = fundingLegs.get(key);
          if (leg) legs[key] = { ...leg, freshUntil: Date.now() + 12 * HOUR };
        }
      }
      return { schemaVersion: 1, generatedAt: Date.now(), legs };
    },
  };
  const marketMetrics = {
    read({ pairs }) {
      const liveNow = Date.now(), legs = Object.create(null);
      const quotes = snapshot().quotes;
      for (const pair of pairs) for (const key of [pair.longKey, pair.shortKey]) {
        const q = quotes.find(item => `${item.exchange}:${item.symbol}` === key);
        const field = { value: 5_000_000, currency: 'USDT', source: 'fixture', observedAt: liveNow, error: '' };
        legs[key] = { key, exchange: q.exchange, symbol: q.symbol, identity: q.metricsIdentity, status: 'ready', fetchedAt: liveNow, volume24h: field, openInterest: field, error: '' };
      }
      return { schemaVersion: 1, generatedAt: liveNow, legs };
    },
  };
  const scannerFundingHistory = scannerPendingOnly ? {
    read({ pairs }) {
      const legs = Object.create(null);
      for (const pair of pairs) for (const key of [pair.longKey, pair.shortKey]) {
        const leg = fundingLegs.get(key);
        if (leg) legs[key] = { ...leg, status: 'pending', fetchedAt: null, coverage: null, records: [], backfillComplete: false };
      }
      return { schemaVersion: 1, generatedAt: Date.now(), legs };
    },
  } : fundingHistory;
  const scanner = createPerpetualScannerDataService({
    getSnapshot: snapshot,
    getMarket: (exchange, symbol) => catalog.get(`${exchange}:${symbol}`),
    marketMetrics,
    fullArchive: cold > 0,
    fundingHistory: scannerFundingHistory,
  });
  const screenMeta = () => {
    const liveNow = Date.now();
    const fundamentals = Object.create(null);
    const metrics = Object.create(null);
    bases.forEach((base, idx) => {
      fundamentals[base] = base === 'MICRO'
        ? { coinId: 'micro-coin', name: 'Micro', marketCapRank: 500, fdvUsd: 50_000_000, marketCapUsd: 40_000_000, updatedAt: liveNow }
        : { coinId: base.toLowerCase(), name: base, marketCapRank: idx + 1, fdvUsd: 5_000_000_000, marketCapUsd: 4_500_000_000, updatedAt: liveNow };
      for (const exchange of venues) {
        metrics[`${exchange}:${symbolOf(exchange, base)}`] = {
          volume24hUsd: 8_000_000,
          volume24hAt: liveNow,
          openInterestUsd: 6_000_000,
          openInterestAt: liveNow,
          oiSupported: true,
          source: 'metrics',
        };
      }
    });
    return {
      schemaVersion: 1,
      generatedAt: liveNow,
      fundamentalsStatus: { ready: true, count: bases.length, error: null },
      fundamentals,
      metrics,
    };
  };
  const collector = {
    snapshot,
    screenMeta,
    scannerData: input => scanner.read(input),
    marketMetrics: input => marketMetrics.read(input),
    fundingHistory: input => fundingHistory.read(input),
    priceHistory: () => ({ schemaVersion: 1, generatedAt: Date.now(), legs: {} }),
    quality: () => ({ schemaVersion: 1, generatedAt: Date.now(), pairs: {}, assets: {}, assetErrors: {}, positioning: {}, positioningErrors: {} }),
    depthVerify: () => ({ schemaVersion: 1, generatedAt: Date.now(), notional: 20_000, items: {} }),
    fx: () => ({ baseCurrency: 'USDT', generatedAt: Date.now(), staleAfterMs: 180_000, rates: { USD: { bid: 1, ask: 1, at: Date.now(), source: 'fixture' } } }),
  };
  const monitor = { state: () => ({ markets: ['perpetual'], anthropic: null }), perpetual: () => collector };
  const site = await serve(t, () => ({
    views: { ...homeViews('nonempty'), monitor },
    ...(pepe && { shell: () => ({ modules: { nativeSpread: true, crossExKoru: true }, monitor: monitorScopes(monitor.state()) }) }),
  }));
  const page = await openPage(t, browser, site), requests = [];
  page.on('request', request => {
    if (request.url().endsWith('/perpetual/scanner-data')) requests.push(request.postDataJSON());
  });
  if (cold) {
    await page.addInitScript(() => localStorage.setItem('market-monitor:perpetual-scanner-ranges:v1', JSON.stringify({ longVolume: { min: '1' } })));
  }
  await page.addInitScript(() => { window.EventSource = class { close() {} }; });
  await page.goto(site.origin + '/#/perpetual');
  return { page, requests, catalog, rotate: () => { streamId += '-new'; }, removeCarry() {
    fundingLegs.get('bybit:STEADYUSDT').records = fundingLegs.get('binance:STEADYUSDT').records;
  }, stall() {
    for (const leg of fundingLegs.values()) Object.assign(leg, { status: 'pending', coverage: null, records: [], backfillComplete: false });
  } };
}

test('机会筛选沿用分批挂吃回本，叠加稳健门槛，桌面手机共用偏好与临时方向', async t => {
  const { page } = await openStabilityWorkspace(t);
  const home = page.url();
  const row = page.locator('.scanner-table-wrap tr.scanner-chart-row').filter({ hasText: 'STEADY' });
  const picks = page.getByRole('region', { name: '优先核对' }).locator('.perp-pick');
  const select = name => page.getByRole('combobox', { name, exact: true });
  const days = select('回本时间'), long = select('做多交易所'), short = select('做空交易所');
  await row.waitFor();
  assert.match(await row.locator('[data-column=breakEven]').innerText(), /天.*回本/);
  await page.locator('#perpetual-filter-toggle').click();
  assert.equal(await days.inputValue(), 'all');
  await days.selectOption('3');
  // 0.16% / 0.025% × 8 = 51.2h, while the independent convergence scenario exceeds 3 days.
  await row.getByText('回本 2.1天', { exact: true }).waitFor();
  await page.getByText(/按“深度 \/ 回本”列筛选/).waitFor();
  await days.selectOption('custom');
  await page.getByLabel('自定义回本天数').fill('2.1');
  await row.waitFor({ state: 'detached' });
  assert.equal(await picks.count(), 0);
  await days.selectOption('7');
  await row.waitFor();
  await picks.first().waitFor();
  assert.equal(await page.locator('[data-funding-stability-toggle]').getAttribute('aria-pressed'), 'true');
  await days.selectOption('custom');
  const custom = page.getByLabel('自定义回本天数');
  await custom.fill('0');
  await page.getByText('请输入大于 0 的天数', { exact: true }).waitFor();
  assert.equal(await row.count(), 0);
  await custom.fill('6.5');
  await long.selectOption('binance');
  await short.selectOption('bybit');
  await row.waitFor();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await page.locator('#perpetual-filter-toggle').scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
      && document.querySelector('#perpetual-filters').scrollWidth <= document.querySelector('#perpetual-filters').clientWidth), true);
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: process.env.TP_FILTER_SHOTS + '/opportunity-' + size.width + '.png' });
  }
  await short.selectOption('binance');
  await row.waitFor({ state: 'detached' });
  await short.selectOption('bybit');
  await page.reload();
  await row.waitFor();
  assert.equal(await custom.inputValue(), '6.5');
  assert.equal(await long.inputValue(), 'binance');
  assert.equal(await short.inputValue(), 'bybit');
  await page.goto(new URL('/?longExchange=bybit&shortExchange=binance#/perpetual', home).href);
  assert.equal(await long.inputValue(), 'bybit');
  await long.selectOption('');
  assert.equal(await short.inputValue(), 'binance');
  await page.goto(home);
  await row.waitFor();
  assert.equal(await long.inputValue(), '');
  assert.equal(await short.inputValue(), 'bybit');
  await page.getByRole('button', { name: '全部清除', exact: true }).click();
  assert.equal(await short.inputValue(), '');
  assert.equal(await days.inputValue(), 'all');
});

test('PEPE 稳定资金费排行可分别导入原生套利和 CrossEx，不发出交易请求', async t => {
  const { page } = await openStabilityWorkspace(t, { pepe: true });
  const row = page.locator('.scanner-table-wrap tbody tr').filter({ hasText: '1000PEPEUSDT' }).first();
  const native = row.getByRole('button', { name: /导入原生套利/ });
  const cross = row.getByRole('button', { name: /导入CrossEx/ });
  const writes = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && /\/api\/(native-spread|crossex)\//.test(request.url())) writes.push(request.url());
  });
  await page.route('**/api/native-spread/state', route => route.fulfill({ json: {
    venues: ['binance', 'okx'], transport: 'simulated', error: null, rules: [], jobs: [], portfolio: emptyNativePortfolioView(),
  } }));
  await page.route('**/api/native-spread/symbols', route => route.fulfill({ json: { symbols: ['PEPEUSDT'] } }));
  await native.waitFor();
  assert.ok(await native.isEnabled() && await cross.isEnabled(), await row.innerText());
  const entryFilter = page.getByRole('combobox', { name: '交易入口' });
  await entryFilter.selectOption('native');
  await native.waitFor();
  await page.locator('#perpetual-filter-toggle').click();
  await page.getByRole('combobox', { name: '回本时间' }).selectOption('3');
  assert.match(await row.locator('[data-column=breakEven]').innerText(), /已覆盖成本/);
  await page.locator('#perpetual-filter-toggle').click();
  await native.scrollIntoViewIfNeeded();
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/pepe-ranking.png' });
  await native.click();
  await page.getByText(/按 PEPE 数量填写/).waitFor();
  assert.equal(new URL(page.url()).hash, '#/native-spread/PEPEUSDT/binance/okx');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  await page.setViewportSize(mobile);
  await page.goBack();
  await cross.waitFor();
  assert.equal(await entryFilter.inputValue(), 'native');
  await entryFilter.selectOption('crossex');
  await cross.waitFor();
  const symbols = ['BINANCE_FUTURE_1000PEPE_USDT', 'OKX_FUTURE_PEPE_USDT'];
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: symbols.map(symbol => {
      const [venue, , base, quote] = symbol.split('_');
      return { venue, base, symbol, quote, supportCross: true };
    }),
  } }));
  const read = page.waitForRequest('**/api/crossex/state?*');
  await cross.click();
  const pair = JSON.parse(new URL((await read).url()).searchParams.get('pair'));
  assert.equal(new URL(page.url()).hash, '#/crossex/' + symbols.join('/'));
  assert.deepEqual([pair.legA.symbol, pair.legB.symbol, pair.legA.side, pair.legB.side, pair.ratio],
    [...symbols, 'LONG', 'SHORT', '1000']);
  assert.deepEqual(writes, []);
});

test('重开先显示上次匹配的只读排行，随后只补待回补及换代合约', async t => {
  const { page, requests, catalog } = await openStabilityWorkspace(t, { cold: 1 });
  const live = page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first();
  await live.waitFor();
  const rawReads = [];
  page.on('request', request => { if (request.url().endsWith('/perpetual/funding-history')) rawReads.push(request.url()); });
  await page.waitForFunction(() => localStorage.getItem('market-monitor:funding-preview:v1'));
  const hold = Promise.withResolvers();
  const quote = '**/api/monitor/perpetual/quote';
  await page.route(quote, async route => { await hold.promise; await route.continue(); });
  requests.length = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  const preview = page.getByRole('region', { name: '上次资金费排行' });
  try {
    await preview.waitFor();
    assert.match(await preview.innerText(), /上次匹配 1 \/ 10 组/);
    assert.match(await preview.innerText(), /北京时间.*只读快照/);
    assert.match(await preview.innerText(), /STEADY[\s\S]*Binance[\s\S]*Bybit[\s\S]*\+0\.0250%[\s\S]*90%/);
    assert.equal(await preview.locator('button, a, input').count(), 0);
    assert.equal(await live.count(), 0);
    assert.equal(requests.length, 0);
    for (const size of [{ width: 1280, height: 800 }, mobile]) {
      await page.setViewportSize(size);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  } finally { hold.resolve(); }
  await live.waitFor();
  await preview.waitFor({ state: 'detached' });
  assert.match(await live.locator('[data-history-hours="24"]').innerText(), /%/);
  assert.equal(rawReads.length, 0);
  await page.unroute(quote);
  assert.ok(requests.some(r => r.pairs.some(p => p.base === 'A0')));
  assert.ok(requests.every(r => !r.metrics && r.pairs.every(p => p.base === 'A0')), JSON.stringify(requests));
  // A new document in the same browser has no in-memory scanner instance.
  const next = await page.context().newPage();
  await next.addInitScript(() => { window.EventSource = class { close() {} }; });
  const changed = catalog.get('bybit:CAPUSDT');
  changed.listedAt += DAY;
  const calls = [];
  next.on('request', req => { if (req.url().endsWith('/perpetual/scanner-data')) calls.push(req.postDataJSON()); });
  await next.goto(page.url());
  await next.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first().waitFor({ timeout: 6000 });
  assert.ok(calls.some(r => r.metrics && r.pairs.some(p => p.base === 'CAP')));
  assert.ok(calls.some(r => !r.metrics && r.pairs.some(p => p.base === 'CAP')));
  assert.ok(calls.every(r => r.pairs.every(p => ['A0', 'CAP'].includes(p.base))));
});

test('完整历史刷新零请求，换行情流或禁用本地数据库回退正常读取，旧偏好和拒读撤下快照', async t => {
  const { page, requests, rotate } = await openStabilityWorkspace(t);
  const row = page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first();
  const preview = page.getByRole('region', { name: '上次资金费排行' });
  const key = 'market-monitor:funding-preview:v1';
  await row.waitFor();
  await page.waitForFunction(key => !!localStorage.getItem(key), key);
  assert.equal(requests.length, 1);
  requests.length = 0;
  await page.reload();
  await row.waitFor();
  assert.equal(requests.length, 0);
  rotate();
  await page.reload();
  await row.waitFor();
  assert.equal(requests.length, 1);
  const quote = '**/api/monitor/perpetual/quote';
  const hold = Promise.withResolvers();
  await page.route(quote, async route => { await hold.promise; await route.continue(); });
  await page.evaluate(() => localStorage.setItem('market-monitor:perpetual-scanner-sort:v1', JSON.stringify({ column: 'fundingSpread', direction: 'asc' })));
  await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Blocked', 'SecurityError'); } }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await page.locator('[data-funding-stability-toggle][aria-pressed=true]').waitFor();
    assert.equal(await preview.count(), 0);
  } finally { hold.resolve(); }
  await row.waitFor();
  assert.equal(requests.length, 2);
  await page.unroute(quote);
  const reject = Promise.withResolvers();
  await page.route(quote, async route => { await reject.promise; await route.fulfill({ status: 403, json: { message: '入口不可用' } }); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  try { await preview.waitFor(); } finally { reject.resolve(); }
  await preview.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
});

test('切流后全部待补时撤销磁盘快照，再次重开不复现旧匹配', async t => {
  const { page, rotate, stall } = await openStabilityWorkspace(t);
  const key = 'market-monitor:funding-preview:v1';
  const live = page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first();
  await live.waitFor();
  await page.waitForFunction(key => !!localStorage.getItem(key), key);
  const other = await page.context().newPage();
  await other.addInitScript(() => { window.EventSource = class { close() {} }; });
  await other.goto(page.url());
  await other.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first().waitFor({ timeout: 6000 });
  await other.route('**/api/monitor/perpetual/quote', route => route.abort());
  const delayed = await other.evaluate(key => localStorage.getItem(key), key);
  assert.ok(delayed);
  rotate();
  stall();
  await page.getByRole('button', { name: '刷新', exact: true }).first().click();
  await page.getByLabel('全量筛选状态').getByText(/30天稳健待补齐 4/).waitFor();
  assert.equal(await live.count(), 0);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
  await other.goto('about:blank');
  await other.close();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null, '旧标签页 pagehide 不得写回已撤销的排行');
  // Model a writer that passed its checks before retirement and committed
  // afterwards. A new document must still reject those exact bytes.
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, delayed]);
  const hold = Promise.withResolvers();
  await page.route('**/api/monitor/perpetual/quote', async route => { await hold.promise; await route.continue(); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await page.locator('[data-funding-stability-toggle][aria-pressed=true]').waitFor();
    assert.equal(await page.getByRole('region', { name: '上次资金费排行' }).count(), 0);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), delayed);
  } finally { hold.resolve(); }
});

test('同流待补变为零匹配要即时撤销快照，切页后重开也不再显示旧结果', async t => {
  const { page, removeCarry } = await openStabilityWorkspace(t);
  const key = 'market-monitor:funding-preview:v1';
  await page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first().waitFor();
  await page.waitForFunction(key => !!localStorage.getItem(key), key);
  removeCarry();
  await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
  const hold = Promise.withResolvers();
  const requested = page.waitForRequest('**/api/monitor/perpetual/scanner-data');
  await page.route('**/api/monitor/perpetual/scanner-data', async route => {
    await hold.promise;
    await route.continue();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const preview = page.getByRole('region', { name: '上次资金费排行' });
  try {
    await requested;
    await preview.waitFor();
    assert.match(await preview.innerText(), /STEADY/);
  } finally { hold.resolve(); }
  await page.getByLabel('全量筛选状态').getByText('匹配 0', { exact: true }).waitFor();
  await page.getByLabel('全量筛选状态').getByText(/未满30天或历史缺失 1/).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
  await page.getByRole('button', { name: '全部报价', exact: true }).click();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
  await page.reload();
  assert.equal(await page.getByRole('button', { name: '全部报价', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await preview.count(), 0);
  await page.getByRole('button', { name: '资金费套利', exact: true }).click();
  await page.locator('[data-funding-stability-toggle][aria-pressed=true]').waitFor();
  await page.getByLabel('全量筛选状态').getByText('匹配 0', { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
});

test('全目录前 180 对待回补，成交额筛选和历史分开读取，尾部合格组合直接入榜', async t => {
  const { page, requests } = await openStabilityWorkspace(t, { cold: 180 });
  const table = page.locator('.scanner-table-wrap');
  await table.locator('tbody tr').filter({ hasText: 'STEADY' }).first().waitFor({ timeout: 12_000 });
  const status = await page.getByLabel('全量筛选状态').innerText();
  assert.match(status, /30天稳健待补齐 180/);
  assert.match(status, /未满30天或历史缺失 1/);
  assert.ok(requests.some(r => r.historyKeys?.length > 30 && r.stability && !r.metrics));
  assert.ok(requests.some(r => r.metrics && !r.historyHours.length));
  assert.ok(!requests.some(r => r.metrics && r.historyHours.length));
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

test('全新浏览器默认进入资金费套利与30天稳健严格门槛，支持调参放宽、跳30天图、30天短名单及双视口无溢出', async t => {
  const { page } = await openStabilityWorkspace(t);
  const table = page.locator('.scanner-table-wrap');
  const stabilityToggle = page.locator('[data-funding-stability-toggle]');

  // 1. 默认聚焦「资金费套利」+「30天稳健」严格模式，按 30天稳健降序，只保留达标组合 STEADY
  await table.locator('tbody tr').filter({ hasText: 'STEADY' }).first().waitFor();
  assert.equal(await page.getByRole('button', { name: '资金费套利', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await stabilityToggle.getAttribute('aria-pressed'), 'true');
  assert.match(await stabilityToggle.innerText(), /≥80%\/≤2天/);
  assert.match(await page.locator('.scanner-rank-head h2').innerText(), /稳定资金费排行/);
  assert.equal(await table.locator('thead [data-column="fundingStability30d"]').getAttribute('aria-sort'), 'descending');
  assert.equal(await table.locator('tbody tr').count(), 1);
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'CAP' }).count(), 0);
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'NEWCOIN' }).count(), 0);
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'CHOPPY' }).count(), 0);
  assert.match(await page.getByLabel('全量筛选状态').innerText(), /未满30天或历史缺失 1/);

  // 2. 优先核对短名单在 30天稳健模式下按 30 天净结算覆盖成本展示 STEADY（即便 24h 费差低于往返摩擦）
  const shortlist = page.getByRole('region', { name: '优先核对' });
  const lead = shortlist.locator('.perp-pick').first();
  await lead.waitFor();
  assert.match(await lead.innerText(), /STEADY/);
  assert.match(await lead.innerText(), /30天实结扣费净估算/);
  assert.match(await lead.innerText(), /90% · \+/);
  assert.match(await lead.innerText(), /86% · 1天 · 0\.030%/);

  // 3. 1280x800 与 390x844 双视口均无横向溢出
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflow at ${size.width}`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // 4. 点击「30天稳健」单元格直达 30 天资金费稳定度图表
  await table.locator('tbody tr').first().locator('[data-column="fundingStability30d"] button').click();
  const card30 = page.getByRole('button', { name: '查看 30 天资金费稳定度' });
  await card30.waitFor();
  assert.equal(await card30.getAttribute('aria-pressed'), 'true');
  await page.getByRole('navigation', { name: '合约价差工作区' }).getByRole('button', { name: '发现机会', exact: true }).click();
  await table.locator('tbody tr').filter({ hasText: 'STEADY' }).first().waitFor();

  // 5. 在筛选面板放宽「30天最长连负 ≤」2 -> 3，CAP（连负 3 天）立即可见；恢复严格默认后再次过滤
  await page.locator('#perpetual-filter-toggle').click();
  const panel = page.locator('#perpetual-filters');
  assert.equal(await panel.locator('input[name="stability-min-pos-30d"]').inputValue(), '80');
  assert.equal(await panel.locator('input[name="stability-min-pos-7d"]').inputValue(), '70');
  assert.equal(await panel.locator('input[name="stability-max-neg-30d"]').inputValue(), '2');
  assert.equal(await panel.locator('input[name="stability-max-dd-30d"]').inputValue(), '0.15');
  await panel.locator('input[name="stability-max-neg-30d"]').fill('3');
  await table.locator('tbody tr').filter({ hasText: 'CAP' }).first().waitFor();
  assert.equal(await table.locator('tbody tr').count(), 2);
  assert.match(await table.locator('tbody tr').nth(1).innerText(), /CAP/);
  assert.match(await table.locator('tbody tr').nth(1).locator('[data-column="fundingStability30d"]').innerText(), /连负 3天/);
  await panel.getByRole('button', { name: '恢复严格默认' }).click();
  assert.equal(await panel.locator('input[name="stability-max-neg-30d"]').inputValue(), '2');
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'CAP' }).count(), 0);
  await panel.locator('.scanner-range-close').click();

  // 6. 工具栏一键关闭「30天稳健」显示全部 4 个组合，其中 NEWCOIN 明确标注「不足30天」；切「价格套利」「全部报价」可用
  await stabilityToggle.click();
  assert.equal(await stabilityToggle.getAttribute('aria-pressed'), 'false');
  await table.locator('tbody tr').filter({ hasText: 'NEWCOIN' }).first().waitFor();
  assert.equal(await table.locator('tbody tr').count(), 4);
  await table.locator('tbody tr').filter({ hasText: 'NEWCOIN' }).locator('[data-column="fundingStability30d"]').getByText(/不足30天/).waitFor();

  await page.getByRole('button', { name: '价格套利', exact: true }).click();
  assert.match(await page.locator('.scanner-rank-head h2').innerText(), /价差排行/);
  await page.getByRole('button', { name: '全部报价', exact: true }).click();
  await page.locator('.perp-quotes-caption').waitFor();
  await page.setViewportSize(mobile);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('所有候选组合仍在回补 30 天历史时显示待补齐提示，点击暂闭30天稳健可立即查看全部', async t => {
  const { page } = await openStabilityWorkspace(t, { allPending: true });
  const empty = page.locator('.perp-empty');
  await empty.getByText(/正在为候选组合补齐 30 天已结算资金费/).waitFor();
  await empty.getByRole('button', { name: '暂闭30天稳健', exact: true }).click();
  assert.equal(await page.locator('[data-funding-stability-toggle]').getAttribute('aria-pressed'), 'false');
  await page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first().waitFor();
  assert.match(await page.locator('.scanner-table-wrap tbody tr').first().locator('[data-column="fundingStability30d"]').innerText(), /待补齐/);
});

test('存在成交额筛选时暂闭30天稳健，表格30天稳健列回退实时历史而非被冻结的旧 scannerData 遮蔽', async t => {
  const { page } = await openStabilityWorkspace(t, { scannerPendingOnly: true });
  await page.locator('#perpetual-filter-toggle').click();
  await page.locator('[name="scanner-longVolume-min"]').fill('1000');
  await page.locator('.scanner-range-close').click();
  const empty = page.locator('.perp-empty');
  await empty.getByText(/正在为候选组合补齐 30 天已结算资金费/).waitFor();
  await empty.getByRole('button', { name: '暂闭30天稳健', exact: true }).click();
  const steadyRow = page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'STEADY' }).first();
  await steadyRow.waitFor();
  await steadyRow.locator('[data-column="fundingStability30d"]').getByText(/90%/).waitFor();
});

test('精选默认过滤低FDV与高波动标的，切全市场后立即可见且双视口无溢出', async t => {
  const { page } = await openStabilityWorkspace(t, { includeCuratedEdge: true });
  const table = page.locator('.scanner-table-wrap');
  const curatedBar = page.locator('.scanner-curated-bar');
  await table.locator('tbody tr').filter({ hasText: 'STEADY' }).first().waitFor();
  assert.equal(await curatedBar.getByRole('button', { name: '精选：高FDV低波强流动' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'MICRO' }).count(), 0);
  assert.equal(await table.locator('tbody tr').filter({ hasText: 'VOLATILE' }).count(), 0);
  assert.match(await table.locator('tbody tr').first().locator('[data-column="fdv"]').innerText(), /\$5\.0B|#\d+/);

  await curatedBar.getByRole('button', { name: '全市场', exact: true }).click();
  await table.locator('tbody tr').filter({ hasText: 'MICRO' }).first().waitFor();
  await table.locator('tbody tr').filter({ hasText: 'VOLATILE' }).first().waitFor();
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflow at ${size.width}`);
  }
});

test('资金费率排行默认精选排除低FDV与Kraken、标注Lighter按量核验，切全市场立即可见且双视口无溢出', async t => {
  const { page } = await openStabilityWorkspace(t);
  const now = Date.now();
  const quotes = [
    { exchange: 'binance', symbol: 'MICROUSDT', base: 'MICRO', quoteCurrency: 'USDT', assetClass: 'crypto', comparable: true, fundingRate: 0.008, fundingIntervalHours: 8, fundingAt: now, receivedAt: now, sourceTime: now, transport: 'ws' },
    { exchange: 'kraken', symbol: 'PF_XBTUSD', base: 'BTC', quoteCurrency: 'USD', assetClass: 'crypto', comparable: true, fundingRate: 0.004, fundingIntervalHours: 8, fundingAt: now, receivedAt: now, sourceTime: now, transport: 'ws' },
    { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', assetClass: 'crypto', comparable: true, fundingRate: 0.0009, fundingIntervalHours: 8, fundingAt: now, receivedAt: now, sourceTime: now, transport: 'ws' },
    { exchange: 'lighter', symbol: 'ETH', base: 'ETH', quoteCurrency: 'USDC', assetClass: 'crypto', comparable: true, fundingRate: 0.0007, fundingIntervalHours: 8, fundingAt: now, receivedAt: now, sourceTime: now, transport: 'ws' },
  ];
  const rankingMod = fundingRankingHttp(
    async () => ({
      schemaVersion: 1, status: 'live', generatedAt: now,
      coverage: { venues: 3, onlineVenues: 3, contracts: 4, eligible: 4, missing: 0, stale: 0 },
      topAbsApr: 8.76,
      rows: quotes.map(q => ({
        exchange: q.exchange, exchangeName: q.exchange === 'binance' ? 'Binance' : q.exchange === 'kraken' ? 'Kraken' : 'Lighter',
        symbol: q.symbol, quoteCurrency: q.quoteCurrency, fundingRate: q.fundingRate, intervalHours: 8,
        rate8h: q.fundingRate, annualizedRate: q.fundingRate * 1095, sourceAt: now, receivedAt: now, transport: 'ws',
      })),
    }),
    undefined,
    {
      liveQuotes: () => quotes,
      exchanges: () => [
        { id: 'binance', name: 'Binance', status: 'live' },
        { id: 'kraken', name: 'Kraken', status: 'live' },
        { id: 'lighter', name: 'Lighter', status: 'live' },
      ],
      screenMeta: () => ({
        schemaVersion: 1,
        generatedAt: now,
        fundamentalsStatus: { ready: true, count: 3, error: null },
        fundamentals: {
          BTC: { coinId: 'bitcoin', name: 'Bitcoin', marketCapRank: 1, fdvUsd: 2e12, marketCapUsd: 1.9e12, updatedAt: now },
          ETH: { coinId: 'ethereum', name: 'Ethereum', marketCapRank: 2, fdvUsd: 400e9, marketCapUsd: 400e9, updatedAt: now },
          MICRO: { coinId: 'micro', name: 'Micro', marketCapRank: 800, fdvUsd: 20e6, marketCapUsd: 15e6, updatedAt: now },
        },
        metrics: {
          'binance:MICROUSDT': { volume24hUsd: 20e6, volume24hAt: now, openInterestUsd: 10e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
          'kraken:PF_XBTUSD': { volume24hUsd: 20e6, volume24hAt: now, openInterestUsd: 10e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
          'binance:BTCUSDT': { volume24hUsd: 500e6, volume24hAt: now, openInterestUsd: 300e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
          'lighter:ETH': { volume24hUsd: 9e6, volume24hAt: now, openInterestUsd: 8e6, openInterestAt: now, oiSupported: true, source: 'metrics' },
        },
      }),
    },
  );
  await page.route('**/api/monitor/perpetual/funding-ranking*', async route => {
    const reply = await rankingMod.routes[0].handle({
      url: new URL(route.request().url()),
      method: 'GET',
      access: 'session',
      sessionId: 'browser-test',
      params: [],
      signal: new AbortController().signal,
      readJson: async () => ({}),
      guardReply() {},
    });
    await route.fulfill({ status: reply.status, json: reply.body });
  });

  await page.getByRole('navigation', { name: '合约价差工作区' }).getByRole('button', { name: '资金费率排行', exact: true }).click();
  const region = page.getByRole('region', { name: '公开资金费率排行' });
  await region.locator('tbody tr').filter({ hasText: 'BTCUSDT' }).first().waitFor();
  assert.equal(await region.getByRole('button', { name: '精选：高FDV强流动', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await region.locator('tbody tr').filter({ hasText: 'MICROUSDT' }).count(), 0);
  assert.equal(await region.locator('tbody tr').filter({ hasText: 'PF_XBTUSD' }).count(), 0);
  const lighterRow = region.locator('tbody tr').filter({ hasText: 'Lighter' });
  await lighterRow.getByText('$8.00M').waitFor();
  assert.equal(await lighterRow.getByText(/未披露/).count(), 0);

  await region.getByRole('button', { name: '全市场', exact: true }).click();
  await region.locator('tbody tr').filter({ hasText: 'MICROUSDT' }).first().waitFor();
  await region.locator('tbody tr').filter({ hasText: 'PF_XBTUSD' }).first().waitFor();
  await page.reload();
  await region.locator('tbody tr').filter({ hasText: 'MICROUSDT' }).first().waitFor();
  assert.equal(await region.getByRole('button', { name: '全市场', exact: true }).getAttribute('aria-pressed'), 'true');
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `funding-ranking overflow at ${size.width}`);
  }
});
