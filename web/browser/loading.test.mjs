import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { hash, launchBrowser, openPage } from './fixture.mjs';
import { buildInfo, instrument, loadingSite, network } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());
const homeApis = ['/api/host', '/api/read-token', '/api/shell', '/api/state?jobs=0', '/api/update'];
const entryAsset = /^(?:index|vendor-react|vendor-icons|rolldown-runtime|api|request-ids)-[\w-]+\.(?:js|css)$/;
const pathname = url => new URL(url).pathname + new URL(url).search;
const unique = list => [...new Set(list)].sort();

async function firstScreen(page, site, dataset, cache, encoding) {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Encoding': encoding } });
  await session.send('Network.emulateNetworkConditions', network);
  const calls = [], encodings = new Set();
  const last = new Map(), duplicate = Promise.withResolvers();
  const request = req => {
    const path = pathname(req.url());
    if (!path.startsWith('/api/')) return;
    const at = performance.now();
    calls.push({ path, at });
    if (at - (last.get(path) ?? -Infinity) < 500) duplicate.resolve(path);
    last.set(path, at);
  };
  const response = res => { if (pathname(res.url()).startsWith('/assets/')) encodings.add(res.headers()['content-encoding'] ?? 'identity'); };
  page.on('request', request); page.on('response', response);
  const start = site.views.length;
  await page.goto(site.origin, { waitUntil: 'load' });
  await page.waitForFunction(() => performance.getEntriesByName('pairs-content').length && performance.getEntriesByName('first-contentful-paint').length);
  // A repeated call can itself prevent the 500ms quiet window. Report its path immediately.
  const burst = await Promise.race([duplicate.promise, page.waitForLoadState('networkidle').then(() => null)]);
  assert.equal(burst, null, '重复首轮读取 ' + burst);
  const row = await page.evaluate(() => {
    const chunks = performance.getEntriesByType('resource').filter(r => new URL(r.name).pathname.startsWith('/assets/')).map(r => ({
      name: new URL(r.name).pathname.split('/').pop(), decodedBytes: r.decodedBodySize, encodedBytes: r.encodedBodySize, transferBytes: r.transferSize,
    }));
    return { chunks, fcpMs: performance.getEntriesByName('first-contentful-paint')[0].startTime,
      contentMs: performance.getEntriesByName('pairs-content')[0].startTime, commits: window.reactCommits };
  });
  page.off('request', request); page.off('response', response);
  await session.detach();
  const sum = field => row.chunks.reduce((n, chunk) => n + chunk[field], 0);
  const record = { dataset, cache, encoding, ...row, api: unique(calls.map(call => call.path)), calls, decodedBytes: sum('decodedBytes'),
    encodedBytes: sum('encodedBytes'), transferBytes: sum('transferBytes'), views: site.views.slice(start) };
  const expected = dataset === 'nonempty' ? [...homeApis, '/api/aster/unwind/state?pairId=sim-pair', '/api/transfer-pairs/sim-pair/balances?range=24h'].sort() : homeApis;
  assert.deepEqual(record.api, expected);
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

test('#68 生产构建分空/非空数据，三次冷开、一次暖开与 identity；首轮 API 和分块预算', async t => {
  const report = { ...buildInfo(browser), runs: [] };
  for (const dataset of ['empty', 'nonempty']) {
    const site = await loadingSite(t, dataset);
    for (let i = 0; i < 4; i++) {
      // Separate contexts empty the HTTP cache. A second navigation in the third context measures warm cache.
      const page = await openPage(t, browser, site);
      await instrument(page);
      report.runs.push(await firstScreen(page, site, dataset, 'cold', i === 3 ? 'identity' : 'gzip'));
      if (i === 2) report.runs.push(await firstScreen(page, site, dataset, 'warm', 'gzip'));
      await page.close();
    }
  }
  if (process.env.TP_WEB_BASELINE_REPORT) writeFileSync(process.env.TP_WEB_BASELINE_REPORT, JSON.stringify(report, null, 2) + '\n');
  t.diagnostic(JSON.stringify(report));
});

test('#68 匿名访问、快讯轮询 200/204、进入配对恢复精简读取、坏分块后重新载入', async t => {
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
  site.news.connection.state = 'retrying';
  site.news.connection.since = Date.now() - 2_000;
  page.on('request', req => requests.push(pathname(req.url())));
  await page.route(/\/assets\/NewsPage-[\w-]+\.js$/, route => route.abort(), { times: 1 });
  await page.goto(site.origin + '/#/news');
  await page.getByRole('button', { name: '刷新页面', exact: true }).click();
  await page.getByText('固定快讯样本').waitFor();
  const age = page.getByText(/推送断开 \d+ 秒/);
  let previous = Number((await age.innerText()).match(/断开 (\d+) 秒/)[1]);
  const step = async status => {
    const response = page.waitForResponse(res => pathname(res.url()) === '/api/news' && res.status() === status);
    const res = await response;
    await res.finished();
    await page.waitForFunction(last => Number(document.body.textContent.match(/断开 (\d+) 秒/)?.[1]) > last, previous);
    previous = Number((await age.innerText()).match(/断开 (\d+) 秒/)[1]);
    samples.push({ status, ageSeconds: previous, commits: await page.evaluate(() => window.reactCommits) });
  };
  await step(204);
  site.news.items[0].zh = '更新后的固定样本';
  await step(200);
  await page.getByText('更新后的固定样本').waitFor();
  await step(204);
  assert.ok(!requests.some(path => path.startsWith('/api/state')));
  assert.deepEqual(unique(requests.filter(path => path.startsWith('/api/'))), ['/api/host', '/api/news', '/api/read-token', '/api/shell', '/api/update']);
  await hash(page, '/');
  await page.locator('[data-pair-row]').waitFor();
  assert.ok(requests.includes('/api/state?jobs=0'));
  assert.ok(!requests.includes('/api/state'));
  t.diagnostic(JSON.stringify({ dataset: 'nonempty', samples, unchangedRate: 2 / 3, views: site.views }));
});
