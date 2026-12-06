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
import { launchBrowser, openPage, serve } from './fixture.mjs';
import { buildInfo, instrument, network } from './loading-fixture.mjs';

const labels = { anthropic: 'Anthropic', oil: '原油', goldoil: '金油比', hynix: '海力士', perpetual: '合约价差', moves: '异动行情' };
let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

test('#68 六个行情页签分别测首次和再次进入；异动 200/204 都续期', async t => {
  for (const dataset of ['empty', 'nonempty']) {
    const views = [], switches = [];
    const site = await serve(t, async h => {
      const venues = fakeAnthropicVenues();
      const mon = openMonitor(parseMonitorConfig({ anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} }), h.dir,
        { env: {}, fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket, variationalFetch: venues.variationalFetch,
          perpetualOptions: fakePerpetualVenues(), chainArbFetch: chainArbFixture(), gateLedger: testGateLedger(), log() {} });
      t.after(async () => { stopMonitor(mon); await settleMonitor(mon); closeMonitor(mon); });
      const fake = fakeNews();
      const news = createNewsFeed({ ...fake, fetchImpl: dataset === 'empty' ? async () => Response.json({ items: [] }) : fake.fetchImpl, log() {} });
      t.after(() => news.close());
      if (dataset === 'nonempty') await Promise.all(['anthropic', 'oil', 'goldoil', 'hynix'].map(market => mon[market].refreshQuote()));
      const read = monitorViews(mon);
      const timed = (name, fn) => (...args) => {
        const start = performance.now(), view = fn(...args);
        views.push({ name, at: Date.now(), ms: performance.now() - start });
        return view;
      };
      return { views: { monitor: { ...read, state: timed('state', read.state), quote: timed('quote', read.quote), candles: timed('candles', read.candles) } },
        moduleHttp: registerModuleHttp([newsHttp(() => ({ flash: news.flash, moves: timed('moves', news.moves) }))]) };
    });
    const page = await openPage(t, browser, site);
    await instrument(page);
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable'); await session.send('Network.emulateNetworkConditions', network);
    const requests = [];
    page.on('request', req => requests.push(new URL(req.url()).pathname));
    await page.goto(site.origin + '/#/monitor');
    for (const pass of ['first', 'again']) {
      for (const [key, name] of Object.entries(labels)) {
        const tab = page.getByRole('tab', { name, exact: true });
        await tab.waitFor();
        const before = await page.evaluate(() => ({ at: performance.now(), commits: window.reactCommits }));
        const from = requests.length;
        await tab.click();
        const panel = page.locator('[data-monitor="' + key + '"]');
        await panel.locator('h1').waitFor();
        if (key === 'moves') await panel.getByRole('button', { name: '全部', exact: true }).waitFor();
        const metrics = await page.evaluate(before => ({ ms: performance.now() - before.at, commits: window.reactCommits - before.commits }), before);
        switches.push({ pass, key, ...metrics, requests: requests.slice(from) });
        if (pass === 'again') assert.ok(!requests.slice(from).some(path => path.startsWith('/assets/')), key + ' repeated asset load');
      }
    }
    // Repeated viewers call the real feed even if the public-view response is unchanged.
    const from = views.filter(x => x.name === 'moves').length;
    const unchanged = await page.waitForResponse(res => new URL(res.url()).pathname === '/api/news/moves' && res.status() === 204, { timeout: 16_000 });
    await unchanged.finished();
    assert.ok(views.filter(x => x.name === 'moves').length > from);
    assert.ok(!requests.some(path => path.startsWith('/api/state')));
    t.diagnostic(JSON.stringify({ ...buildInfo(browser), dataset, switches, views }));
    await page.close();
  }
});
