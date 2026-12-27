import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { loadWebApp } from '../../src/web-assets.ts';
import { hash, launchBrowser, openPage } from './fixture.mjs';
import { buildInfo, instrument, loadingSite, network } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());
// The default page is 总览驾驶舱 (#/overview): its overview snapshot and the daily loss breaker, besides the shell's reads.
const homeApis = ['/api/host', '/api/read-token', '/api/risk/loss-breaker', '/api/risk/overview', '/api/shell', '/api/ticker-tape', '/api/update'];
const entryAsset = /^(?:index|OverviewPage|overview-model|vendor-react|vendor-icons|rolldown-runtime|api|request-ids)-[\w-]+\.(?:js|css)$/;
const pathname = url => new URL(url).pathname + new URL(url).search;
const unique = list => [...new Set(list)].sort();
// Starts at the first API request. The shortest regular home poll is 2 s.
const firstRoundMs = 1_500;

async function firstScreen(page, site, dataset, cache, encoding) {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Encoding': encoding } });
  await session.send('Network.emulateNetworkConditions', network);
  const calls = [], encodings = new Set();
  const started = Promise.withResolvers(), duplicate = Promise.withResolvers();
  const seen = new Set(), inFlight = new Set();
  const request = req => {
    const path = pathname(req.url());
    if (!path.startsWith('/api/')) return;
    const at = performance.now();
    if (!calls.length) started.resolve(at);
    calls.push({ path, at });
    if (inFlight.has(path) || (at - calls[0].at < firstRoundMs && seen.has(path))) duplicate.resolve(path);
    seen.add(path); inFlight.add(path);
  };
  const finished = req => inFlight.delete(pathname(req.url()));
  const response = res => { if (pathname(res.url()).startsWith('/assets/')) encodings.add(res.headers()['content-encoding'] ?? 'identity'); };
  page.on('request', request); page.on('response', response);
  page.on('requestfinished', finished); page.on('requestfailed', finished);
  const start = site.views.length;
  await page.goto(site.origin, { waitUntil: 'load' });
  await page.waitForFunction(() => performance.getEntriesByName('home-content').length && performance.getEntriesByName('first-contentful-paint').length);
  const windowEnd = started.promise.then(at => delay(Math.max(0, at + firstRoundMs - performance.now())));
  const settled = Promise.all([windowEnd, page.waitForLoadState('networkidle')]);
  const burst = await Promise.race([duplicate.promise, settled.then(() => null)]);
  assert.equal(burst, null, '重复首轮读取 ' + burst);
  const row = await page.evaluate(() => {
    const chunks = performance.getEntriesByType('resource').filter(r => new URL(r.name).pathname.startsWith('/assets/')).map(r => ({
      name: new URL(r.name).pathname.split('/').pop(), decodedBytes: r.decodedBodySize, encodedBytes: r.encodedBodySize, transferBytes: r.transferSize,
    }));
    return { chunks, fcpMs: performance.getEntriesByName('first-contentful-paint')[0].startTime,
      contentMs: performance.getEntriesByName('home-content')[0].startTime, commits: window.reactCommits };
  });
  page.off('request', request); page.off('response', response);
  page.off('requestfinished', finished); page.off('requestfailed', finished);
  await session.detach();
  const sum = field => row.chunks.reduce((n, chunk) => n + chunk[field], 0);
  const record = { dataset, cache, encoding, ...row, firstRoundMs, api: unique(calls.map(call => call.path)), calls, decodedBytes: sum('decodedBytes'),
    encodedBytes: sum('encodedBytes'), transferBytes: sum('transferBytes'), views: site.views.slice(start) };
  assert.deepEqual(record.api, homeApis);
  assert.ok(row.commits > 0);
  assert.ok(row.chunks.length > 0 && row.chunks.every(c => entryAsset.test(c.name)), JSON.stringify(row.chunks));
  assert.ok(record.decodedBytes <= 600_000, 'entry decoded bytes: ' + record.decodedBytes);
  if (cache === 'cold') {
    assert.ok(record.transferBytes > 0);
    assert.ok(encodings.has(encoding));
    if (encoding === 'gzip') assert.ok(record.encodedBytes <= 170_000, 'gzip entry bytes: ' + record.encodedBytes);
    else assert.equal(record.decodedBytes, record.encodedBytes);
  } else assert.equal(record.transferBytes, 0, 'immutable resources should come from private cache');
  return record;
}

describe('loading', { concurrency: 2 }, () => {
test('#68 生产构建分空/非空数据，三次冷开、一次暖开与 identity；首轮 API 和分块预算', async t => {
  const report = { ...buildInfo(browser), runs: [] };
  const [emptyRuns, nonemptyRuns] = await Promise.all(['empty', 'nonempty'].map(async dataset => {
    const runs = [];
    const site = await loadingSite(t, dataset);
    for (let i = 0; i < 4; i++) {
      // Separate contexts empty the HTTP cache. A second navigation in the third context measures warm cache.
      const page = await openPage(t, browser, site);
      await instrument(page);
      runs.push(await firstScreen(page, site, dataset, 'cold', i === 3 ? 'identity' : 'gzip'));
      if (i === 2) runs.push(await firstScreen(page, site, dataset, 'warm', 'gzip'));
      await page.close();
    }
    return runs;
  }));
  report.runs.push(...emptyRuns, ...nonemptyRuns);
  const requested = new Set(report.runs.flatMap(run => run.chunks.map(chunk => chunk.name)));
  const jsAssets = [...loadWebApp(process.env.TP_WEB_TEST_DIST).assets]
    .filter(([name]) => name.endsWith('.js'))
    .map(([name, asset]) => [name, asset.body ?? gunzipSync(asset.gzip)]);
  const vaultChunks = jsAssets
    .filter(([, body]) => body.includes('revokeRelayerApprovals') && body.includes('approveRelayer'));
  assert.ok(vaultChunks.length > 0, '发布包须包含冷钱包本地核验使用的通用金库意图编码分块');
  for (const [name] of vaultChunks) assert.ok(!requested.has(name), '默认首页不应下载金库本地核验分块 ' + name);
  const flVaultChunks = jsAssets
    .filter(([, body]) => body.includes('ownerWithdrawCollateral') && body.includes('isRouterAllowed'));
  assert.ok(flVaultChunks.length > 0, '发布包须包含循环贷冷钱包本地核验使用的意图编码分块');
  for (const [name] of flVaultChunks) assert.ok(!requested.has(name), '默认首页不应下载循环贷金库本地核验分块 ' + name);
  for (const [name, body] of jsAssets) {
    assert.ok(!body.includes('ApyxCowVault'), '发布包不应包含旧合约标识 ApyxCowVault：' + name);
    assert.ok(!body.includes('ApyxFlashLoopVault'), '发布包不应包含旧合约标识 ApyxFlashLoopVault：' + name);
  }
  if (process.env.TP_WEB_BASELINE_REPORT) writeFileSync(process.env.TP_WEB_BASELINE_REPORT, JSON.stringify(report, null, 2) + '\n');
  t.diagnostic(JSON.stringify(report));
});

function statusRates(statuses) {
  const count = status => statuses.filter(value => value === status).length;
  const total = statuses.length, unchanged204 = count(204), notModified304 = count(304);
  return { statuses, total, unchanged204, notModified304, unchanged204Rate: unchanged204 / total, notModified304Rate: notModified304 / total };
}

test('#68 匿名访问、快讯轮询 200/204、回到默认页（总览驾驶舱）不读 /api/state、坏分块后重新载入', async t => {
  const site = await loadingSite(t, 'nonempty');
  const page = await openPage(t, browser, site);
  await instrument(page);
  const anonymous = await browser.newContext();
  try {
    assert.equal((await anonymous.request.get(site.origin)).status(), 401);
    const html = await (await page.context().request.get(site.origin)).text();
    const asset = /src="(\/assets\/[^"]+)"/.exec(html)[1];
    assert.equal((await anonymous.request.get(site.origin + asset)).status(), 401);
  } finally { await anonymous.close(); }
  const requests = [], samples = [];
  const start = Date.UTC(2026, 10, 13, 8, 15);
  await page.clock.install({ time: new Date(start) });
  site.news.connection.state = 'retrying';
  site.news.connection.since = start + 58_000;
  page.on('request', req => requests.push(pathname(req.url())));
  const newsChunkPattern = /\/assets\/NewsPage-[\w-]+\.js$/;
  const abortNewsChunk = route => route.abort();
  await page.route(newsChunkPattern, abortNewsChunk);
  await page.goto(site.origin + '/#/news');
  const reloadButton = page.getByRole('button', { name: '刷新页面', exact: true });
  await reloadButton.waitFor();
  await page.unroute(newsChunkPattern, abortNewsChunk);
  await reloadButton.click();
  await page.getByText('固定快讯样本').waitFor();
  // Let React finish the lazy reload before freezing its timers for the six-second polling window.
  const isNews = message => pathname(message.url()) === '/api/news';
  const beforeWindow = page.waitForResponse(isNews);
  await page.clock.pauseAt(new Date(start + 60_000));
  await (await beforeWindow).finished();
  const age = page.getByText(/推送断开 \d+ 秒/);
  let previous = Number((await age.innerText()).match(/断开 (\d+) 秒/)[1]);
  const windowRequests = [];
  const observe = req => { if (isNews(req)) windowRequests.push(req); };
  page.on('request', observe);
  const step = async () => {
    const response = page.waitForResponse(isNews);
    await page.clock.fastForward(2_000);
    const res = await response;
    await res.finished();
    await page.waitForFunction(last => Number(document.body.textContent.match(/断开 (\d+) 秒/)?.[1]) > last, previous);
    previous = Number((await age.innerText()).match(/断开 (\d+) 秒/)[1]);
    samples.push({ status: res.status(), ageSeconds: previous, commits: await page.evaluate(() => window.reactCommits) });
  };
  await step();
  site.news.items[0].zh = '更新后的固定样本';
  await step();
  await page.getByText('更新后的固定样本').waitFor();
  await step();
  page.off('request', observe);
  // Include late responses to every request started inside the six-second window.
  const statuses = await Promise.all(windowRequests.map(async req => {
    const res = await req.response();
    assert.ok(res, '窗口内的快讯请求须收到应答');
    assert.ifError(await res.finished());
    return res.status();
  }));
  const rates = statusRates(statuses);
  t.diagnostic(JSON.stringify({ dataset: 'nonempty', transport: 'session', windowMs: 6_000, samples, ...rates, views: site.views }));
  assert.deepEqual(statuses, [204, 200, 204], '快讯观察窗口内的全部应答');
  assert.ok(!requests.some(path => path.startsWith('/api/state')));
  assert.deepEqual(unique(requests.filter(path => path.startsWith('/api/'))), ['/api/host', '/api/news', '/api/read-token', '/api/shell', '/api/ticker-tape', '/api/update']);
  await page.clock.resume();
  await hash(page, '/');
  await page.locator('[data-overview-cockpit]').waitFor();
  assert.ok(requests.includes('/api/risk/overview'));
  assert.ok(!requests.some(path => path.startsWith('/api/state')));
});

test('#68 只读快讯的 ETag 实际 304 命中率', async t => {
  const site = await loadingSite(t, 'nonempty', { publicToken: true });
  const client = await browser.newContext();
  t.after(() => client.close());
  let etag;
  const read = async () => {
    const headers = { authorization: 'Bearer ' + site.publicToken };
    if (etag) headers['if-none-match'] = etag;
    const res = await client.request.get(site.origin + '/api/news', { headers });
    try {
      etag = res.headers().etag;
      assert.ok(etag);
      if (res.status() === 304) assert.equal((await res.body()).length, 0);
      return res.status();
    } finally { await res.dispose(); }
  };
  assert.equal(await read(), 200);
  const statuses = [await read()];
  site.news.items[0].zh = '变更后的令牌快讯样本';
  statuses.push(await read(), await read());
  t.diagnostic(JSON.stringify({ dataset: 'nonempty', transport: 'public-token-etag', ...statusRates(statuses) }));
  assert.deepEqual(statuses, [304, 200, 304]);
});
});
