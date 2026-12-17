// Opt-in capacity measurements against the packaged UI and offline feed/store implementations.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createVarLighterEngine } from '../../src/varlighter/engine.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { createVarScreenerModule, varScreenerHttp } from '../../src/service/var-screener.ts';
import { createNativeSpreadDetails } from '../../src/native-spread/details.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { fakeVarScreener } from '../../test/var-screener-fake.ts';
import { fakePublicFetch } from '../../test/native-public-market-fake.ts';
import { hash, launchBrowser, openPage, serve } from './fixture.mjs';
import { buildInfo, homeCockpitHttp, homeViews, instrument, network } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

async function navigation(t, site) {
  const page = await openPage(t, browser, site);
  await instrument(page);
  const requests = [];
  page.on('request', req => requests.push(new URL(req.url()).pathname));
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.emulateNetworkConditions', network);
  await page.goto(site.origin);
  await page.waitForFunction(() => performance.getEntriesByName('home-content').length);
  assert.ok(!requests.some(path => /varlighter|varscreener|var-screener|nativespread|native-spread/i.test(path)));
  async function measure(action, visible) {
    const start = await page.evaluate(() => ({ time: performance.now(), commits: window.reactCommits }));
    const first = requests.length;
    await action();
    await visible.waitFor();
    const metrics = await page.evaluate(start => ({
      ms: performance.now() - start.time, commits: window.reactCommits - start.commits,
      resources: performance.getEntriesByType('resource').filter(r => r.startTime >= start.time).map(r => ({
        path: new URL(r.name).pathname, decoded: r.decodedBodySize, transfer: r.transferSize,
      })),
    }), start);
    return { ...metrics, api: requests.slice(first).filter(path => path.startsWith('/api/')) };
  }
  return { page, measure, requests };
}

/** Three fresh private caches; reload the app shell in the third context to keep assets, discard React state. */
async function visits(t, site, enter) {
  const runs = [];
  for (let i = 1; i <= 3; i++) {
    const visit = await navigation(t, site);
    runs.push({ cache: 'cold', round: i, ...await enter(visit) });
    if (i !== 3) { await visit.page.close(); continue; }
    await visit.page.goto(site.origin);
    await visit.page.waitForFunction(() => performance.getEntriesByName('home-content').length);
    runs.push({ cache: 'warm', round: 1, ...await enter(visit) });
    return { ...visit, runs };
  }
}

const at = Date.UTC(2026, 10, 13, 8, 15);
const minutes = 14 * 24 * 60;
function history(file, symbols) {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    const insert = db.prepare(`WITH RECURSIVE seq(t) AS (SELECT ? UNION ALL SELECT t+60000 FROM seq WHERE t<?)
      INSERT INTO leg_samples(symbol,t,received_at,regime,ratio,a_at,a_bid0,a_ask0,b_at,b_bid0,b_ask0,a_bid1k,a_ask1k,b_bid1k,b_ask1k)
      SELECT ?,t,t,'all',1,t,99,101,t,99,101,99,101,99,101 FROM seq`);
    for (const symbol of symbols) insert.run(at - (minutes - 1) * 60_000, at, 'var:' + symbol + '|rh:' + symbol);
    db.exec('COMMIT');
    return db.prepare('SELECT count(*) AS rows,count(DISTINCT symbol) AS pairs,min(t) AS first,max(t) AS last FROM leg_samples').get();
  } finally { db.close(); }
}

async function checkDeparture(t, site) {
  const page = await openPage(t, browser, site);
  // Install before mounting the real poller. Keep the performance runs on the native browser clock.
  await page.clock.install();
  const reads = [];
  page.on('request', req => reads.push(new URL(req.url()).pathname));
  const statePath = '/api/varlighter/state';
  await page.goto(site.origin + '/#/varlighter');
  await page.getByRole('region', { name: '价差总览', exact: true }).waitFor();
  const beforePoll = reads.filter(path => path === statePath).length;
  const poll = page.waitForResponse(res => new URL(res.url()).pathname === statePath);
  await page.clock.fastForward(5_000);
  const answer = await poll;
  assert.ok([200, 204].includes(answer.status()));
  await answer.finished();
  assert.ok(reads.filter(path => path === statePath).length > beforePoll);
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const left = reads.length;
  // Observe an unrelated poll as a positive control for elapsed time and delivery of browser requests.
  const shell = page.waitForRequest(req => new URL(req.url()).pathname === '/api/shell');
  await page.clock.fastForward(60_000);
  const shellResponse = await (await shell).response();
  assert.ok(shellResponse);
  await shellResponse.finished();
  assert.deepEqual(reads.slice(left).filter(path => path.startsWith('/api/varlighter')), [], '离页后仍读取 Var/Lighter');
  await page.close();
}

test('#68 Var/Lighter 空库与 210 配对 14 天；实际总览、后台历史和离页轮询', async t => {
  for (const count of [0, 210]) {
    const symbols = Array.from({ length: count }, (_, i) => i ? 'T' + String(i).padStart(3, '0') : 'BTC');
    const catalog = symbols.map((symbol, i) => ({ symbol, market_id: i + 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2,
      min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100' }));
    const listings = symbols.map(ticker => ({ ticker, name: ticker, mark_price: '100', quotes: { updated_at: new Date(at - 2_000).toISOString(),
      base: { bid: '99', ask: '101' }, size_1k: { bid: '99', ask: '101' } } }));
    const viewMs = [];
    let file, store, engine;
    // Register before serve's directory cleanup. The engine takes ownership only after its construction succeeds.
    t.after(() => { if (engine) engine.close(); else store?.close(); });
    const site = await serve(t, h => {
      file = join(h.dir, 'varlighter.sqlite');
      return { views: { ...homeViews('empty'), varlighter: { page: async ({ path }) => {
        if (path !== 'state') return { status: 404, body: { message: '未提供该视图' } };
        const start = performance.now(), body = engine.views.state();
        viewMs.push(performance.now() - start);
        assert.equal(body.rows.length, count);
        return { status: 200, body };
      } } }, moduleHttp: registerModuleHttp([homeCockpitHttp('empty')]) };
    });
    store = openVarLighterStore(file);
    const size = history(file, symbols);
    assert.equal(size.rows, count * minutes);
    assert.equal(size.pairs, count);
    engine = createVarLighterEngine({ store, now: () => at, connect: () => ({ addEventListener() {}, close() {}, send() {} }),
      fetchImpl: async url => Response.json(url.includes('orderBookDetails') ? { code: 200, order_book_details: url.includes('api.rh.') ? catalog : [] } : { listings }) });
    const signal = new AbortController().signal;
    await engine.refreshCatalog(signal, 'rh');
    await engine.pollVar(signal);
    const { runs, page } = await visits(t, site, async ({ page, measure }) => ({
      overview: await measure(() => hash(page, '/varlighter'), page.getByRole('region', { name: '价差总览', exact: true })),
    }));
    let background = null;
    if (count) {
      // The production engine sends history to a worker only while its service loop owns the database.
      const done = Promise.withResolvers();
      let stopped = false;
      const running = engine.loop({ stopped: () => stopped, pause: () => done.promise });
      let previous = performance.now(), maxGapMs = 0, heartbeats = 0;
      const beat = () => { const current = performance.now(); maxGapMs = Math.max(maxGapMs, current - previous); previous = current; heartbeats++; };
      const timer = setInterval(beat, 5), start = performance.now();
      try {
        const result = await engine.views.symbolAsync('var:BTC|rh:BTC', 336, 500);
        assert.equal(result.samples, minutes);
        assert.ok(heartbeats > 0, 'server timers run while the cold history worker reads');
        beat();
        background = { ms: performance.now() - start, maxGapMs, heartbeats, samples: result.samples, points: result.points.length };
      } finally { clearInterval(timer); stopped = true; done.resolve(); await running; }
    }
    await page.close();
    await checkDeparture(t, site);
    t.diagnostic(JSON.stringify({ ...buildInfo(browser), size, runs, viewMs, background }));
  }
});

test('#68 筛选 600 标的、原生详情往返与离页后 120 秒按需休眠', async t => {
  const fake = fakeVarScreener(), sockets = [], viewMs = [], detailsMs = [];
  let publicReads = 0, observed = 0;
  const site = await serve(t, h => {
    const screener = createVarScreenerModule({ ...fake, async fetchImpl(...args) {
      publicReads++;
      const sample = await (await fake.fetchImpl(...args)).json();
      const base = sample.listings.find(row => row.ticker === 'BTC-PERP');
      const original = sample.listings;
      const listings = [...original, ...Array.from({ length: 600 - original.length }, (_, i) => ({ ...base, ticker: 'T' + i + '-PERP', name: 'Test ' + i }))];
      return Response.json({ ...sample, listings, num_markets: listings.length });
    }, connect(url) {
      const socket = fake.connect(url);
      const lifetime = { role: new URL(url).pathname, at: Date.now(), opened: null, received: false, closed: null };
      socket.addEventListener('open', () => { lifetime.opened = Date.now(); });
      socket.addEventListener('message', () => { lifetime.received = true; });
      socket.addEventListener('close', () => { lifetime.closed ??= Date.now(); });
      sockets.push(lifetime);
      return { addEventListener: socket.addEventListener.bind(socket), send: socket.send.bind(socket), close() {
        lifetime.closed = Date.now(); socket.close();
      } };
    } }, h.dir);
    let stopped = false;
    const done = Promise.withResolvers();
    const running = screener.run({ stopped: () => stopped, pause: () => done.promise });
    t.after(async () => { stopped = true; done.resolve(); await running; });
    const raw = screener.views;
    const views = { ...raw, view(query) {
      const start = performance.now(), data = raw.view(query);
      viewMs.push(performance.now() - start);
      observed = Math.max(observed, data?.items?.length ?? 0);
      return data;
    } };
    const details = createNativeSpreadDetails({ fetchImpl: fakePublicFetch, variationalFetch: async () => Response.json({}, { status: 404 }),
      variationalSession: { tradingCredentials: () => null }, connectors: [h.binance, h.bybit], accounts: () => [], varScreenerDetail: screener.listingDetail });
    return { views: { ...homeViews('empty'), nativeSpread: { details: async (...args) => {
      const start = performance.now(), result = await details(...args);
      assert.ok([result.long, result.short].some(leg => leg.ask && leg.bid), 'synthetic depth reaches the real comparison');
      detailsMs.push(performance.now() - start); return result;
    } } }, moduleHttp: registerModuleHttp([homeCockpitHttp('empty'), varScreenerHttp(() => views)]) };
  }, { nativeSpread: true });
  const { page, requests, runs } = await visits(t, site, async ({ page, measure }) => {
    const row = page.locator('[data-ticker] .var-native-jump').first();
    const screener = await measure(() => hash(page, '/var-screener'), row);
    const details = await measure(() => row.click(), page.locator('.ns-leg-card[data-leg]').first());
    const back = await measure(() => page.goBack(), row);
    return { screener, details, back };
  });
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const left = Date.now(), from = requests.length, reads = publicReads;
  const statusAtDeparture = sockets.find(item => item.role.endsWith('/market_status') && item.opened !== null && item.received && item.closed === null);
  assert.ok(statusAtDeparture, '离页时市场状态 WS 应已收到行情');
  // Observe the real server idle timer; common REST and the market-status socket have independent lifetimes.
  await delay(121_500);
  const price = sockets.filter(item => item.role.includes('prices'));
  assert.ok(price.length > 0 && price.every(item => item.closed !== null), JSON.stringify(sockets));
  assert.ok(price.some(item => item.closed - left >= 115_000 && item.closed - left < 125_000));
  assert.equal(statusAtDeparture.closed, null, '价格 WS 休眠时离页前的市场状态连接应保持在线');
  assert.ok(!requests.slice(from).some(path => path.startsWith('/api/var-screener') || path.startsWith('/api/native-spread')));
  assert.ok(publicReads > reads);
  assert.equal(observed, 600);
  t.diagnostic(JSON.stringify({ ...buildInfo(browser), observed, runs, viewMs, detailsMs, sockets, publicReads, idleMs: Date.now() - left }));
});
