import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { parseMonitorConfig } from '../../src/service/monitor-config.ts';
import { closeMonitor, monitorViews, openMonitor, settleMonitor, stopMonitor } from '../../src/service/monitor.ts';
import { createNewsFeed } from '../../src/news/feed.ts';
import { newsHttp } from '../../src/service/news.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { fakeAnthropicVenues } from '../../test/monitor-fake.ts';
import { fakePerpetualVenues } from '../../test/perpetual-fake.ts';
import { chainArbFixture, testGateLedger } from '../../test/chain-arb-fake.ts';
import { fakeNews } from '../../test/news-fake.ts';
import { hash, launchBrowser, openPage, serve } from './fixture.mjs';
import { buildInfo, homeViews, instrument, network } from './loading-fixture.mjs';

const labels = { anthropic: 'Anthropic', oil: '原油', goldoil: '金油比', hynix: '海力士', perpetual: '合约价差', moves: '异动行情' };
let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

function perpetualVenues() {
  const fake = fakePerpetualVenues();
  return { ...fake,
    exchanges: fake.exchanges.filter(venue => ['binance', 'bybit'].includes(venue.id)),
    discover: async (...args) => (await fake.discover(...args)).filter(market => market.base === 'ETH'),
    parse(exchange, ...args) {
      const mid = exchange === 'binance' ? 3400 : 3434;
      return fake.parse(exchange, ...args).filter(quote => quote.base === 'ETH').map(quote => ({
        ...quote, bid: mid - 0.01, ask: mid + 0.01, mark: mid, last: mid, fundingRate: 0.0001,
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

test('#68 六个行情页签分别测首次和再次进入；异动 200/204 都续期', async t => {
  const info = buildInfo(browser);
  const results = await Promise.all(['empty', 'nonempty'].map(async dataset => {
    const views = [], switches = [];
    const site = await serve(t, async h => {
      const venues = fakeAnthropicVenues();
      const mon = openMonitor(parseMonitorConfig({ anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} }), h.dir,
        { env: {}, fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket, variationalFetch: venues.variationalFetch,
          perpetualOptions: perpetualVenues(), chainArbFetch: chainArbFixture(), gateLedger: testGateLedger(), log() {} });
      t.after(async () => { stopMonitor(mon); await settleMonitor(mon); closeMonitor(mon); });
      const fake = fakeNews();
      const news = createNewsFeed({ ...fake, fetchImpl: dataset === 'empty' ? async () => Response.json({ items: [] }) : fake.fetchImpl, log() {} });
      t.after(() => news.close());
      if (dataset === 'nonempty') {
        mon.perpetual.start();
        await Promise.all(['anthropic', 'oil', 'goldoil', 'hynix'].map(market => mon[market].refreshQuote()));
      }
      const read = monitorViews(mon);
      const timed = (name, fn) => (...args) => {
        const start = performance.now(), view = fn(...args);
        views.push({ name, at: Date.now(), ms: performance.now() - start });
        return view;
      };
      return { views: { ...homeViews(dataset), monitor: { ...read, state: timed('state', read.state), quote: timed('quote', read.quote), candles: timed('candles', read.candles) } },
        moduleHttp: registerModuleHttp([newsHttp(() => ({ flash: news.flash, moves: timed('moves', news.moves) }))]) };
    });
    const page = await openPage(t, browser, site);
    await instrument(page);
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable'); await session.send('Network.emulateNetworkConditions', network);
    const requests = [];
    page.on('request', req => requests.push(new URL(req.url()).pathname));
    await page.goto(site.origin);
    await page.waitForFunction(() => performance.getEntriesByName('home-content').length);
    const monitorStart = requests.length;
    for (const pass of ['first', 'again']) {
      for (const [key, name] of Object.entries(labels)) {
        const before = await page.evaluate(() => ({ at: performance.now(), commits: window.reactCommits }));
        const from = requests.length;
        if (pass === 'first' && key === 'anthropic') await hash(page, '/monitor');
        else await page.getByRole('tab', { name, exact: true }).click();
        await waitForMarketContent(page, key, dataset);
        const metrics = await page.evaluate(before => ({ ms: performance.now() - before.at, commits: window.reactCommits - before.commits }), before);
        switches.push({ pass, key, ...metrics, requests: requests.slice(from) });
        if (pass === 'first' && key === 'anthropic') assert.ok(requests.slice(from).includes('/api/monitor/anthropic/quote'), '首次默认页签计入其报价请求');
        if (pass === 'again') assert.ok(!requests.slice(from).some(path => path.startsWith('/assets/')), key + ' repeated asset load');
      }
    }
    // Repeated viewers call the real feed even if the public-view response is unchanged.
    const from = views.filter(x => x.name === 'moves').length;
    const unchanged = await page.waitForResponse(res => new URL(res.url()).pathname === '/api/news/moves' && res.status() === 204, { timeout: 16_000 });
    await unchanged.finished();
    assert.ok(views.filter(x => x.name === 'moves').length > from);
    assert.ok(!requests.slice(monitorStart).some(path => path.startsWith('/api/state')));
    await page.close();
    return { ...info, dataset, switches, views };
  }));
  for (const row of results) t.diagnostic(JSON.stringify(row));
});
