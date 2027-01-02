import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withMarketMetadata } from '../../src/vendor/perpetual-stream.mjs';
import { createPerpetualScannerDataService } from '../../src/vendor/perpetual-scanner-data-service.mjs';
import { hash, mobile, openPage, serve } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';
import { browser, openRanking } from './monitor-loading-fixture.mjs';

async function scannerPage(t, count, size, invalid, venues = ['binance', 'bybit']) {
  const exchanges = venues.map(id => ({ id, name: id, kind: 'cex', status: 'live',
    marketCount: count, quoteCount: count, lastMessageAt: Date.now(), error: null }));
  const catalog = new Map(), listedAt = Date.now() - 100 * 86_400_000;
  const nextFundingAt = Date.now() + 3_600_000;
  let sequence = 0, amount = 100;
  for (let i = 0; i < count; i++) for (const { id: exchange } of exchanges) {
    const base = 'T' + String(i).padStart(3, '0'), symbol = base + 'USDT';
    catalog.set(exchange + ':' + symbol, { exchange, base, symbol, quoteCurrency: 'USDT', listedAt,
      assetClass: 'crypto', identityVerified: true, identitySource: 'fixture', contractSize: 1 });
  }
  const snapshot = () => {
    const now = Date.now();
    const quotes = [...catalog.values()].map(market => {
      const bybit = market.exchange === 'bybit', mid = bybit ? 101 : 100;
      return withMarketMetadata({ ...market, bid: mid - .01, ask: mid + .01, mark: mid, last: mid, bidAskAt: now,
        bidAt: now, askAt: now, markAt: now, receivedAt: now, sourceTime: now, transport: 'ws',
        fundingRate: bybit ? .003 : .0001, fundingAt: now, nextFundingAt, fundingIntervalHours: 8,
        ...(bybit ? { takerFeeRate: .00055, takerFeeSource: 'bybit-standard', takerFeeAt: now } : {}) }, market, now);
    });
    return { schemaVersion: 1, monitorId: 'perpetual', streamId: 'fixture', sequence: ++sequence, status: 'live',
      generatedAt: now, staleAfterMs: 60_000, exchanges, quotes };
  };
  const legs = ({ pairs }, history = false) => {
    const { quotes, generatedAt } = snapshot(), result = {};
    for (const p of pairs) for (const key of [p.longKey, p.shortKey]) {
      const { exchange, symbol, metricsIdentity } = quotes.find(q => q.exchange + ':' + q.symbol === key);
      const field = { value: amount, currency: 'USDT', source: 'fixture', observedAt: generatedAt, error: '' };
      result[key] = { key, exchange, symbol, identity: metricsIdentity, fetchedAt: generatedAt, error: '',
        ...(history ? { status: 'unsupported', coverage: null, records: [], listedAt } : { status: 'ready', volume24h: field, openInterest: field }) };
    }
    return { schemaVersion: 1, generatedAt, legs: result };
  };
  const scanner = createPerpetualScannerDataService({ getSnapshot: snapshot, getMarket: (exchange, symbol) =>
    exchange === 'binance' && symbol === invalid ? undefined : catalog.get(exchange + ':' + symbol), marketMetrics: { read: legs } });
  const collector = { snapshot, scannerData: input => scanner.read(input), marketMetrics: input => legs(input),
    fundingHistory: input => legs(input, true),
    quality: () => ({ schemaVersion: 1, generatedAt: Date.now(), pairs: {}, assets: {}, assetErrors: {}, positioning: {}, positioningErrors: {} }),
    fx: () => ({ baseCurrency: 'USDT', generatedAt: Date.now(), staleAfterMs: 180_000,
      rates: { USD: { bid: 1, ask: 1, at: Date.now(), source: 'fixture' } } }) };
  const monitor = { state: () => ({ markets: ['perpetual'], anthropic: null }), perpetual: () => collector };
  const site = await serve(t, () => ({ views: { ...homeViews('nonempty'), monitor } }));
  const page = await openPage(t, browser, site, size), reads = [];
  page.on('response', response => {
    if (!/perpetual\/(scanner-data|metrics)$/.test(response.url())) return;
    const req = response.request();
    reads.push({ name: response.url().split('/').pop(), status: response.status(), bytes: req.postDataBuffer().length, pairs: req.postDataJSON().pairs });
  });
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor(url) { if (url.endsWith('/perpetual/stream')) window.quoteStream = this; }
      close() {}
    };
    localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2, sortBy: 'funding' }));
    localStorage.setItem('market-monitor:perpetual-scanner-sort:v1', JSON.stringify({ column: 'roc', direction: 'desc' }));
    localStorage.setItem('market-monitor:perpetual-scanner-ranges:v1', JSON.stringify({ longVolume: { min: '1' }, shortVolume: { min: '1' } }));
  });
  await page.goto(site.origin + '/#/perpetual');
  return { page, reads, snapshot, replace() {
    amount = 1000;
    for (const [key, market] of catalog) catalog.set(key, { ...market, contractSize: 10 });
  } };
}

test('指定多空交易所先筛全量再分组，暂停中改方向恢复第一页，固定顺序不留旧代表腿', async t => {
  const { page } = await scannerPage(t, 24, undefined, undefined, ['binance', 'bybit', 'okx']);
  const matches = count => page.getByLabel('全量筛选状态').getByText('匹配 ' + count, { exact: true }).waitFor();
  const rows = page.locator('.scanner-table-wrap tr.scanner-chart-row');
  const preview = page.getByRole('complementary', { name: '组合快速查看' });
  await matches(144);
  await page.getByRole('button', { name: '固定顺序' }).click();
  await page.getByRole('button', { name: '下一页' }).click();
  await rows.first().locator('.scanner-preview-toggle').click();
  await preview.getByText('列表已暂停').waitFor();
  await page.locator('#perpetual-filter-toggle').click();
  await page.getByLabel('做多交易所', { exact: true }).selectOption('bybit');
  await matches(48);
  await page.getByLabel('做空交易所', { exact: true }).selectOption('binance');
  await matches(24);
  await preview.getByText('本页首行').waitFor();
  assert.equal(await rows.count(), 20);
  assert.equal(await rows.locator('.scanner-group-toggle').count(), 0);
  for (const label of await rows.locator('.scanner-preview-toggle').evaluateAll(nodes => nodes.map(n => n.ariaLabel))) {
    assert.match(label, /做多 bybit .*做空 binance/);
  }
  await page.getByRole('button', { name: '下一页' }).click();
  assert.equal(await rows.count(), 4);
});

test('固定排行第二页保留展开币种，代表腿撤销后预览、暂停和核验使用新组合', async t => {
  const { page, snapshot } = await scannerPage(t, 24, undefined, undefined, ['binance', 'bybit', 'okx']);
  const matches = count => page.getByLabel('全量筛选状态').getByText('匹配 ' + count, { exact: true }).waitFor();
  await matches(144);
  await page.getByRole('button', { name: '立即重排' }).click();
  await page.getByRole('button', { name: '固定顺序' }).click();
  await page.getByRole('button', { name: '下一页' }).click();
  const rows = page.locator('.scanner-table-wrap tbody tr.scanner-chart-row');
  const preview = page.getByRole('complementary', { name: '组合快速查看' });
  const children = page.locator('.scanner-table-wrap tr.scanner-group-child');
  await rows.first().getByRole('button', { name: '展开 T020 的其他 5 个组合' }).click();
  await children.nth(4).waitFor();
  assert.match(await preview.innerText(), /T020[\s\S]*binance/);

  // Lose one entire group on page one and the Bybit leg on page two.
  // Binance/OKX remains verified across the change.
  const frame = snapshot();
  frame.quotes = frame.quotes.filter(q => q.base !== 'T000' && !(q.base === 'T020' && q.exchange === 'bybit'));
  await page.evaluate(data => window.quoteStream.onmessage({ data: JSON.stringify(data) }), frame);
  await matches(134);
  assert.equal(await rows.count(), 4);
  assert.equal(await children.count(), 1);
  assert.match(await rows.first().innerText(), /T020/);
  assert.equal(await rows.first().getAttribute('data-preview'), 'true');
  assert.match(await preview.innerText(), /T020/);
  assert.doesNotMatch(await preview.innerText(), /bybit/);
  const label = await children.locator('.scanner-preview-toggle').getAttribute('aria-label');
  const [, long, short] = label.match(/做多 (binance|okx) T020USDT，做空 (binance|okx) T020USDT/);
  const series = page.waitForRequest(req => req.url().endsWith('/perpetual/quality') && req.postDataJSON().pairs.some(p => p.includeSeries));
  await children.locator('.scanner-preview-toggle').click();
  await preview.getByText('列表已暂停').waitFor();
  assert.equal(await children.getAttribute('data-preview'), 'true');
  assert.deepEqual(await preview.locator('.scanner-leg').allTextContents().then(legs => legs.map(s => s.match(/binance|okx/)?.[0])), [long, short]);
  const selected = (await series).postDataJSON().pairs.filter(p => p.includeSeries);
  assert.deepEqual(selected.map(p => [p.longKey, p.shortKey]), [[long + ':T020USDT', short + ':T020USDT']]);
  await preview.getByRole('button', { name: '恢复列表' }).click();
  await matches(144);
  await preview.getByText('本页首行').waitFor();
  assert.match(await preview.innerText(), /T020[\s\S]*binance/);
  assert.doesNotMatch(await preview.innerText(), /bybit/);
  assert.equal(await rows.first().getAttribute('data-preview'), 'true');
  assert.equal(await children.count(), 5);

  // Losing Binance instead requires a new registration for Bybit/OKX.
  // During that read neither direction may be retained as an eligible row.
  await page.getByRole('button', { name: '立即重排' }).click();
  await preview.getByText('bybit', { exact: true }).waitFor();
  const hold = Promise.withResolvers();
  await page.route('**/perpetual/scanner-data', async route => { await hold.promise; await route.continue(); });
  const pending = snapshot();
  pending.quotes = pending.quotes.filter(q => q.base !== 'T000' && !(q.base === 'T020' && q.exchange === 'binance'));
  try {
    await page.evaluate(data => window.quoteStream.onmessage({ data: JSON.stringify(data) }), pending);
    await matches(132);
    assert.equal(await rows.filter({ hasText: 'T020' }).count(), 0);
    assert.doesNotMatch(await preview.innerText(), /T020/);
  } finally { hold.resolve(); }
  await matches(134);
  assert.equal(await rows.filter({ hasText: 'T020' }).count(), 2);
  assert.equal(await rows.first().getAttribute('data-preview'), 'true');
  assert.doesNotMatch(await rows.filter({ hasText: 'T020' }).first().innerText(), /binance/);
});

for (const size of [undefined, mobile]) test('满批筛选、尾批、清除与合约换代 ' + (size?.width ?? 1280), async t => {
  const { page, reads, replace } = await scannerPage(t, 31, size);
  const status = page.getByLabel('全量筛选状态');
  await status.getByText('匹配 62', { exact: true }).waitFor();
  assert.deepEqual(reads.map(r => [r.name, r.pairs.length, r.status]), [['scanner-data', 30, 200], ['scanner-data', 1, 200]]);
  assert.ok(reads.every(r => r.bytes <= 16384 && r.pairs.every(p => !('identity' in p) && p.longListedAt)));
  await page.locator('#perpetual-filter-toggle').click();
  await page.locator('[name="scanner-spread-min"]').fill('0');
  await status.getByText('未达条件 31', { exact: true }).waitFor();
  const firstRead = page.waitForResponse('**/perpetual/metrics');
  await page.locator('.scanner-range-actions button').first().click();
  await status.waitFor({ state: 'detached' });
  await firstRead;
  const metric = page.locator('[data-metric="openInterest"] button').first();
  await page.locator('[data-metric="openInterest"] button[aria-label*="100 USDT"]').first().waitFor({ state: 'attached' });
  assert.match(await metric.getAttribute('aria-label'), /100 USDT/);
  replace();
  const reread = page.waitForResponse('**/perpetual/metrics');
  await page.locator('.perp-heading-actions .perp-refresh').last().click();
  await reread;
  await page.locator('[data-metric="openInterest"] button[aria-label*="1,000 USDT"]').first().waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('一对目录失效只排除该对，尾批成功仍提示，取消范围后撤下提示', async t => {
  const { page, reads } = await scannerPage(t, 31, undefined, 'T000USDT');
  await page.getByLabel('全量筛选状态').getByText('匹配 60', { exact: true }).waitFor();
  const warning = page.getByText(/1 对读取失败.*校验失败/);
  await warning.waitFor();
  assert.equal(reads.at(-1).status, 200);
  assert.ok(reads.some(r => r.status === 400 && r.pairs.length === 1));
  await page.locator('#perpetual-filter-toggle').click();
  await page.locator('.scanner-range-actions button').first().click();
  await warning.waitFor({ state: 'detached' });
});

test('三所金额筛选中共同对手失效后，仍补读另外两所的两个方向', async t => {
  const { page, reads } = await scannerPage(t, 1, undefined, 'T000USDT', ['binance', 'bybit', 'okx']);
  const status = page.getByLabel('全量筛选状态');
  await status.getByText('匹配 2', { exact: true }).waitFor();
  assert.match(await status.innerText(), /缺失或过期 4/);
  assert.deepEqual(reads.map(r => r.status), [400, 400, 400, 200]);
  assert.equal(reads.at(-1).pairs[0].longKey, 'bybit:T000USDT');
  assert.equal(reads.at(-1).pairs[0].shortKey, 'okx:T000USDT');
});

test('合约价差切回沿用当前采集代次的筛选和汇率，换代会重新采集', async t => {
  const { page } = await openRanking(t, { shortlist: true });
  await page.addInitScript(() => {
    window.EventSource = class { close() {} };
    localStorage.setItem('market-monitor:perpetual:v1', JSON.stringify({ version: 2, sortBy: 'funding' }));
    localStorage.setItem('market-monitor:perpetual-scanner-ranges:v1', JSON.stringify({ longVolume: { min: '1' }, shortVolume: { min: '1' } }));
  });
  let generation = 'one', queries = 0, snapshots = 0, fx = 0;
  const identities = new Map();
  await page.route('**/api/monitor/perpetual/quote', async route => {
    snapshots++;
    const snapshot = await (await route.fetch()).json();
    for (const quote of snapshot.quotes) identities.set(quote.exchange + ':' + quote.symbol, quote.metricsIdentity);
    await route.fulfill({ json: { ...snapshot, streamId: generation } });
  });
  await page.route('**/api/monitor/perpetual/fx', async route => {
    fx++;
    await route.fulfill({ json: { baseCurrency: 'USDT', generatedAt: Date.now(), staleAfterMs: 180_000,
      rates: { USD: { bid: 1, ask: 1, at: Date.now(), source: 'mock' } } } });
  });
  await page.route('**/api/monitor/perpetual/scanner-data', async route => {
    queries++;
    const { pairs } = route.request().postDataJSON(), now = Date.now(), metrics = {};
    for (const pair of pairs) for (const key of [pair.longKey, pair.shortKey]) {
      const [exchange, symbol] = key.split(':');
      const metric = { currency: 'USDT', value: 100, observedAt: now, error: '', source: 'fixture' };
      metrics[key] = { key, exchange, symbol, identity: identities.get(key) ?? key, status: 'ready', fetchedAt: now, volume24h: metric, openInterest: metric, error: '' };
    }
    await route.fulfill({ json: { schemaVersion: 1, generatedAt: now, history: {}, metrics } });
  });
  const lead = page.locator('.perp-pick').first();
  await page.reload(); await lead.waitFor({ timeout: 8000 });
  assert.deepEqual([snapshots, queries, fx], [1, 1, 1]);
  for (const reset of [false, true]) {
    await hash(page, '/'); await page.locator('.perpetual-panel').waitFor({ state: 'detached' });
    if (reset) generation = 'two';
    await hash(page, '/perpetual'); await lead.waitFor({ timeout: 8000 });
    assert.deepEqual([snapshots, queries, fx], reset ? [3, 2, 2] : [2, 1, 1]);
    assert.match(await lead.innerText(), /BNB/);
  }
});

test('链上单币报价在轮询间隔内失效，桌面和手机均及时撤下旧报价', async t => {
  const site = await serve(t, () => ({
    shell: () => ({ modules: { monitor: true }, monitor: { perpetual: { enabled: true, revision: 1 } } }),
  }));
  const page = await openPage(t, browser, site);
  await page.clock.install();
  await page.route('**/api/monitor/perpetual/chain-arb?*', route => route.fulfill({ json: {
    asOf: 1_800_000_000_000, expiresAt: 1_800_000_004_000, deposit: false, withdraw: false,
    dex: { at: 1_800_000_000_000, price: 2, execution: { quotedQuantity: 500, receivedQuantity: 499, impactBps: 20, blockNumber: 1234 } },
    spot: { error: 'fixture' }, perp: { error: 'fixture' },
  } }));
  await page.goto(site.origin + '/#/chain-arb');
  await page.getByRole('button', { name: '单币测算', exact: true }).click();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole('button', { name: /^(查询|刷新)报价$/ }).click();
    const quote = page.getByText('模拟买入实收', { exact: true });
    await quote.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.clock.fastForward(4100);
    await page.getByText('本次报价已过期', { exact: true }).waitFor();
    assert.equal(await quote.count(), 0);
  }
});

test('合约价差工作区双腿顺序一致，手机跳至筛选与排行不暂停行情', async t => {
  const { page, preview, table, seriesReads } = await openRanking(t, { shortlist: true });
  const picks = page.getByRole('region', { name: '优先核对' });
  const first = picks.locator('.perp-pick').first();
  await first.waitFor();
  assert.deepEqual(await first.locator('.perp-pick-legs b').allTextContents(), ['多', '空']);
  assert.deepEqual(await preview.locator('.scanner-side').allTextContents(), ['多', '空']);
  await first.getByText('收敛净价差').waitFor();
  await first.getByText('手续费与滑点').waitFor();
  for (const width of [1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, String(width));
    assert.ok(await picks.evaluate(el => el.scrollWidth <= el.clientWidth), String(width));
  }
  for (const [label, id] of [['去筛选', 'spread-filters'], ['去排行', 'spread-results']]) {
    await picks.getByRole('button', { name: label }).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), id);
  }
  assert.equal(seriesReads(), 0);
  assert.equal(await table.locator('tr[data-preview="true"]').count(), 1);
  await page.getByRole('button', { name: '全部报价', exact: true }).click();
  await page.locator('.perp-quotes-caption').waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});
