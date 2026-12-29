import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { parseMonitorConfig } from '../../src/service/monitor-config.ts';
import { closeMonitor, monitorViews, openMonitor, settleMonitor, stopMonitor } from '../../src/service/monitor.ts';
import { createNewsFeed } from '../../src/news/feed.ts';
import { newsHttp } from '../../src/service/news.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { fakeAnthropicVenues } from '../../test/monitor-fake.ts';
import { chainArbFixture, testGateLedger } from '../../test/chain-arb-fake.ts';
import { fakeNews } from '../../test/news-fake.ts';
import { hash, openPage, serve } from './fixture.mjs';
import { buildInfo, homeCockpitHttp, homeViews, instrument, network } from './loading-fixture.mjs';
import { browser, perpetualVenues, waitForMarketContent } from './monitor-loading-fixture.mjs';

const labels = { anthropic: 'Anthropic', oil: '原油', goldoil: '金油比', hynix: '海力士', perpetual: '合约价差', moves: '异动行情' };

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
        const deadline = Date.now() + 8_000;
        while (mon.perpetual.status().quotes < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        // Warm ETH's 30-day settled funding so fresh-browser default (资金费套利 + 30天稳健) renders ETH immediately.
        const pair = { base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT' };
        const pairKey = JSON.stringify([pair.base, pair.longKey, pair.shortKey]);
        while (Date.now() < deadline) {
          const scan = await mon.perpetual.scannerData({ pairs: [pair], metrics: false, historyHours: [72, 168, 720], stability: true });
          if (scan.history[pairKey]?.[720]?.stability?.status === 'ready') break;
          await new Promise(resolve => setTimeout(resolve, 60));
        }
      }
      const read = monitorViews(mon);
      const timed = (name, fn) => (...args) => {
        const start = performance.now(), view = fn(...args);
        views.push({ name, at: Date.now(), ms: performance.now() - start });
        return view;
      };
      return { views: { ...homeViews(dataset), monitor: { ...read, state: timed('state', read.state), quote: timed('quote', read.quote), candles: timed('candles', read.candles) } },
        moduleHttp: registerModuleHttp([homeCockpitHttp(dataset), newsHttp(() => ({ flash: news.flash, moves: timed('moves', news.moves) }))]) };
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
        if (key === 'perpetual') {
          await hash(page, '/perpetual');
        } else if (pass === 'first' && key === 'anthropic') {
          await hash(page, '/monitor');
        } else if (key === 'moves') {
          await hash(page, '/monitor');
          await page.getByRole('tab', { name, exact: true }).click();
        } else {
          await page.getByRole('tab', { name, exact: true }).click();
        }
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
