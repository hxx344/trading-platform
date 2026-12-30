import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { monitorScopes } from '../../src/shell-view.ts';
import { parseMonitorConfig } from '../../src/service/monitor-config.ts';
import { closeMonitor, monitorViews, openMonitor, settleMonitor, stopMonitor } from '../../src/service/monitor.ts';
import { fakePerpetualVenues } from '../../test/perpetual-fake.ts';
import { launchBrowser, openPage, serve } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

function perpetualVenues(listedAt, shortlist = false, hyperliquid = false, lighterAvnt = false) {
  const funding = { ETH: 0.0025, BNB: 0.003, XRP: 0.0018, DOGE: 0.0001 };
  const selected = row => shortlist ? Object.hasOwn(funding, row.base) : row.base === 'ETH';
  const fake = fakePerpetualVenues();
  const nextFundingAt = Date.now() + 3_600_000;
  const venues = lighterAvnt ? ['bybit', 'lighter'] : ['binance', hyperliquid ? 'hyperliquid' : 'bybit'];
  const contract = row => lighterAvnt ? {
    ...row, base: 'AVNT', rawBase: 'AVNT', symbol: row.exchange === 'lighter' ? 'AVNT' : 'AVNTPERP',
    quoteCurrency: 'USDC', settlementCurrency: 'USDC',
  } : row;
  return { ...fake,
    exchanges: fake.exchanges.filter(venue => venues.includes(venue.id)),
    discover: async (...args) => (await fake.discover(...args)).filter(selected).map(contract)
      .map(market => market.exchange === 'hyperliquid' ? { ...market, quoteCurrency: 'USDT', settlementCurrency: 'USDC' }
        : listedAt ? { ...market, listedAt } : market),
    parse(exchange, ...args) {
      const mid = exchange === 'binance' || exchange === 'lighter' ? 3400 : 3434;
      return fake.parse(exchange, ...args).filter(selected).map(contract).map(quote => ({
        ...quote, bid: mid - 0.01, ask: mid + 0.01, mark: mid, last: mid, fundingRate: exchange === 'bybit' ? (shortlist ? funding[quote.base] : 0.0004) : 0.0001,
        ...(exchange === 'hyperliquid' ? { quoteCurrency: 'USDT', fundingRate: -0.001 } : {}),
        ...(shortlist ? { nextFundingAt } : {}),
      }));
    },
  };
}

async function waitForMarketContent(page, market, dataset) {
  const panel = page.locator('[data-monitor="' + market + '"]');
  const empty = dataset === 'empty';
  if (market === 'moves') {
    const result = empty ? panel.getByText('暂无异动', { exact: true }) : panel.locator('[data-news-item="15989"]');
    await result.waitFor({ timeout: 12_000 });
  } else if (market === 'perpetual') {
    const result = empty ? panel.getByText('采集服务启动后，这里会显示实时合约价差。', { exact: true })
      : panel.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'ETH' }).first();
    await result.waitFor();
  } else if (empty) {
    // The server's not_ready reply is distinct from the initial loading placeholder.
    await panel.locator('.data-status .status-left').filter({ hasText: '等待后台首次报价' }).waitFor();
  } else {
    await panel.locator('.data-status .status-left').filter({ hasText: /\d\d:\d\d:\d\d UTC/ }).waitFor();
    await panel.locator('.metrics .metric-value').filter({ hasText: /\d/ }).first().waitFor();
  }
}

async function openRanking(t, { settlementGap = false, listedAt, crossEx = false, shortlist = false, hyperliquid = false, lighterAvnt = false, fresh = false } = {}) {
  const site = await serve(t, async h => {
    const mon = openMonitor(parseMonitorConfig({ perpetual: {} }), h.dir,
      { env: {}, perpetualOptions: perpetualVenues(listedAt, shortlist, hyperliquid, lighterAvnt), log() {} });
    t.after(async () => { stopMonitor(mon); await settleMonitor(mon); closeMonitor(mon); });
    mon.perpetual.start();
    // The first snapshot can precede both simulated WebSocket ticks. Wait for actual quotes.
    const deadline = Date.now() + 4_000;
    const target = shortlist ? 8 : 2;
    while (mon.perpetual.status().quotes < target && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(mon.perpetual.status().quotes, target);
    const monitor = monitorViews(mon);
    return {
      views: { ...homeViews('nonempty'), monitor },
      ...(crossEx && { shell: () => ({ modules: { crossExKoru: true }, monitor: monitorScopes(monitor.state()) }) }),
    };
  });
  const page = await openPage(t, browser, site);
  if (!fresh) {
    // Existing spread/ranking tests verify returning-user spread mode without forcing fresh-browser 30d stability.
    await page.addInitScript(() => {
      if (localStorage.getItem('market-monitor:perpetual:v1') === null) {
        localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2, sortBy: 'gross' }));
      }
    });
  }
  if (shortlist) await page.route('**/api/monitor/perpetual/funding-history', async route => {
    const report = await (await route.fetch()).json();
    const hour = 3_600_000, to = report.generatedAt;
    for (const leg of Object.values(report.legs)) {
      const rate = leg.exchange === 'binance' ? 0.0001 : leg.symbol.startsWith('BNB') ? 0.002 : 0.0005;
      const records = Array.from({ length: 5 }, (_, i) => ({ time: to - (4 - i) * 8 * hour, rate }));
      Object.assign(leg, { status: 'ready', fetchedAt: to, coverage: { from: to - 32 * hour, to }, records,
        backfillComplete: true, freshUntil: to + hour, error: '' });
    }
    await route.fulfill({ json: report });
  });
  if (settlementGap) await page.route('**/api/monitor/perpetual/funding-history', async route => {
    const report = await (await route.fetch()).json();
    const hour = 3_600_000, to = report.generatedAt;
    for (const leg of Object.values(report.legs)) {
      // Full query coverage and plenty of records on every day, except one hourly settlement.
      const records = Array.from({ length: 769 }, (_, i) => ({ time: to - (768 - i) * hour, rate: 0.0001 }))
        .filter(row => leg.exchange !== 'binance' || row.time !== to - 5 * hour);
      Object.assign(leg, { status: 'ready', fetchedAt: to, coverage: { from: to - 768 * hour, to }, records,
        backfillComplete: true, freshUntil: to + hour, error: '' });
    }
    await route.fulfill({ json: report });
  });
  let seriesReads = 0;
  await page.route('**/api/monitor/perpetual/quality', async route => {
    const selected = route.request().postDataJSON().pairs.filter(pair => pair.includeSeries);
    if (!selected.length) return route.continue();
    seriesReads++;
    const response = await route.fetch();
    const report = await response.json();
    const at = Math.floor(report.generatedAt / 60_000) * 60_000;
    const { base, longKey, shortKey } = selected[0];
    const pair = report.pairs[JSON.stringify([base, longKey, shortKey])];
    pair.priceSeries = [[at - 240_000, 0.21], [at - 180_000, 0.22], [at - 60_000, 0.25]];
    pair.spread.lastAt = at - 60_000;
    await route.fulfill({ json: report });
  });
  await page.goto(site.origin + '/#/perpetual');
  if (lighterAvnt) await page.locator('.scanner-table-wrap tbody tr').filter({ hasText: 'AVNT' }).first().waitFor();
  else await waitForMarketContent(page, 'perpetual', 'nonempty');
  const preview = page.getByRole('complementary', { name: '组合快速查看' });
  const table = page.locator('.scanner-table-wrap');
  const row = table.locator('tr[data-preview="true"]');
  return { page, preview, table, row, seriesReads: () => seriesReads };
}

export { browser, perpetualVenues, openRanking, waitForMarketContent };
