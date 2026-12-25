import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServiceLog } from '../src/service/service-log.ts';
import { projectReadTokenLogs } from '../src/service/log-aggregator.ts';
import { readTokenScope } from '../src/read-token.ts';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import { fundingArbHttp } from '../src/funding-arb/http.ts';
import { handle, platformGet, PlatformError, tokenScopes, type Scope, type Get } from '../tools/mcp/readonly.ts';
import { createSnapshot, SNAPSHOT_GROUP_IDS } from '../tools/mcp/snapshot.ts';
import { requestBudget } from '../tools/mcp/budget.ts';

const cfg = { base: new URL('https://mock.invalid'), token: 'test' };

test('runtime_metrics 只向 system 请求隔离指标，游标严格向前', async () => {
  const paths: string[] = [];
  const get = async (path: string) => { paths.push(path); return { stale: true, points: [], nextBefore: null }; };
  assert.equal((await call(get, 'runtime_metrics', {}, async () => ['public', 'portfolio'])).error, true);
  for (const args of [{ before: 0 }, { before: 1.5 }, { before: '1&x=2' }, { range: '1h' }]) {
    assert.equal((await call(get, 'runtime_metrics', args)).error, true);
  }
  assert.ok((await call(get, 'runtime_metrics', {}, async () => ['system'])).data.stale);
  assert.ok(!(await call(get, 'runtime_metrics', { before: 123 })).error);
  assert.deepEqual(paths, ['/api/metrics/runtime', '/api/metrics/runtime?before=123']);
});
async function call(get: Get, name: string, args: object, scopes?: () => Promise<readonly Scope[] | null>) {
  const res = await handle({ id: 1, method: 'tools/call', params: { name, arguments: args } }, get, scopes);
  const result = res?.result as { isError?: boolean; content: { text: string }[] };
  const text = result.content[0].text;
  return { error: result.isError, text, data: result.isError ? null : JSON.parse(text) };
}

test('真实内存日志超过 90 KiB 后按实际末条续读，包括原末页与 413', async () => {
  const log = createServiceLog({ file: ':memory:' });
  try {
    for (let i = 0; i < 120; i++) log.append('detail ' + i + ' ' + 'a'.repeat(1000), { source: 'executor' });
    for (const limit of [100, 120, 200]) {
      const ids: string[] = [];
      let before: string | undefined;
      do {
        const out = await call(async p => {
          const qs = new URL(p, cfg.base).searchParams;
          const n = Number(qs.get('limit'));
          if (n > 120) throw new PlatformError('too large', 413);
          return projectReadTokenLogs(log.query({ before: Number(qs.get('before')) || null, limit: n, source: 'executor' }));
        }, 'logs', before ? { limit, before } : { limit });
        assert.ok(!out.error && Buffer.byteLength(out.text) <= 92 * 1024);
        ids.push(...out.data.items.map((i: { id: string }) => i.id));
        before = out.data.next;
        if (before) assert.equal(before, ids.at(-1));
      } while (before && ids.length <= 120);
      assert.deepEqual(ids, Array.from({ length: 120 }, (_, i) => String(120 - i)));
    }
  } finally { log.close(); }
});

test('DEX 逐笔同毫秒、信号、样本保持 after 缩页，保留不透明游标，单行超限不交付残缺 JSON', async () => {
  for (const view of ['ticks', 'signals', 'samples']) {
    const requests: number[] = [];
    const next = 1780000000100007;
    const out = await call(async path => {
      const url = new URL(path, cfg.base);
      assert.equal(readTokenScope(url), 'portfolio');
      assert.equal(url.searchParams.get('after'), '13');
      const n = Number(url.searchParams.get('limit'));
      requests.push(n);
      if (n > 500) throw new PlatformError('413', 413);
      return { rows: Array(n).fill([1780000000100, 'x'.repeat(300)]), next };
    }, 'varlighter', { view, symbol: 'rh:AAPL', limit: 1000, after: 13 });
    assert.deepEqual(requests, [1000, 500, 250]);
    assert.equal(out.data.next, next);
    assert.equal(out.data.rows.length, 250);
  }
  const large = async () => ({ rows: [{ note: '超'.repeat(50000) }] });
  assert.equal((await call(large, 'varlighter', { view: 'signals', limit: 1 })).error, true);
  assert.equal((await call(large, 'host_status', {})).error, true);
});

test('快照在最慢源完成后统一判龄；窄读保留 5 秒，全量 5 秒轮询不超额', async () => {
  let now = Date.now(), calls = 0;
  const origin = now;
  const budget = requestBudget(() => now);
  budget.configure(120, 120);
  const read = createSnapshot(async path => {
    if (path === '/api/host') {
      await new Promise(resolve => setImmediate(resolve));
      now += 1500;
    }
    return { ok: true, value: { status: 'live', fetchedAt: origin - 34500, staleAfterMs: 35000, brent: { markPx: 95 } } };
  }, () => now);
  const result = await read(['market.monitor', 'system.host']);
  assert.equal(result.groups[1].rows[0].stale, true);
  assert.equal(Date.parse(result.generatedAt), origin + 1500);
  const full = createSnapshot(async path => {
    calls++;
    assert.equal(budget.admit(path), 0);
    return { ok: true, value: {} };
  }, () => now, budget.reuseMs);
  for (let i = 0; i < 12; i++, now += 5000) await full(SNAPSHOT_GROUP_IDS);
  assert.equal(calls, 78);
  assert.equal(budget.reuseMs(1), 5000);
});

test('自适应限速按普通和批量分桶，429 按 Retry-After 停发，跨工具只向摘要复用', async () => {
  let now = 0;
  const budget = requestBudget(() => now);
  budget.configure(1, 2);
  assert.equal(budget.admit('/api/status'), 0);
  assert.equal(budget.admit('/api/host'), 60);
  budget.pause('/api/host', 70);
  assert.equal(budget.admit('/api/varlighter/signals?after=1'), 0);
  now = 60000;
  assert.equal(budget.admit('/api/host'), 10);
  now += 10000;
  assert.equal(budget.admit('/api/host'), 0);
  const seen: string[] = [];
  const get = platformGet(cfg, async input => {
    const path = new URL(String(input)).pathname;
    seen.push(path);
    if (path === '/api/status') return Response.json({ message: 'busy' }, { status: 429, headers: { 'retry-after': '42' } });
    return Response.json({ generatedAt: Date.now(), cpu: { cores: 8 } });
  });
  await call(get, 'host_status', {});
  const snap = await call(get, 'snapshot', { groups: ['system.host'] });
  assert.equal(snap.data.groups[0].rows[1].value, 8);
  assert.ok(!('label' in snap.data.groups[0].rows[1]));
  await assert.rejects(get('/api/status'), /42/);
  await assert.rejects(get('/api/update'), /429/);
  await get('/api/varlighter/signals');
  assert.deepEqual(seen, ['/api/host', '/api/status', '/api/varlighter/signals']);
});

test('401 清除权限、快照和比较基线，晚到的 200/304 不得返回或回填', async () => {
  for (const code of [200, 304]) {
    let valid = true, reads = 0, slow = false, self = 0;
    function latch() {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { resolve, promise };
    }
    const gate = latch(), entered = latch();
    const get = platformGet(cfg, async (url, options) => {
      const path = new URL(String(url)).pathname;
      if (!valid) return Response.json({}, { status: 401 });
      if (path.endsWith('/self')) {
        self++;
        return Response.json({ scopes: ['system', 'portfolio'] });
      }
      if (path === '/api/host') {
        reads++;
        if (slow) {
          entered.resolve();
          await gate.promise;
          if (code === 304) return new Response(null, { status: 304 });
        } else assert.equal(new Headers(options?.headers).has('if-none-match'), false);
      }
      return Response.json({ generatedAt: new Date().toISOString(), schemaVersion: 1, exchanges: [] }, { headers: { etag: 'W/"etag"' } });
    });
    const scopes = tokenScopes(get);
    const snap = () => call(get, 'snapshot', { groups: ['system.host'] }, scopes);
    const diff = () => call(get, 'asset_positions', { view: 'platform_changes' }, scopes);
    await snap();
    assert.equal((await diff()).data.baseline, 'initial');
    slow = true;
    const late = call(get, 'host_status', {}, scopes);
    await entered.promise;
    valid = false;
    assert.equal((await call(get, 'update_status', {}, scopes)).error, true);
    assert.equal((await snap()).error, true);
    assert.ok((await handle({ method: 'tools/list', id: 5 }, get, scopes))?.error);
    gate.resolve();
    assert.equal((await late).error, true);
    slow = false;
    valid = true;
    assert.equal((await snap()).error, undefined);
    assert.equal(reads, 3);
    assert.equal(self, 2);
    assert.equal((await diff()).data.baseline, 'initial');
  }
});

test('混合工具按 scope 精简发现，权限不足不发 GET，401 首次发现不列全部', async () => {
  const paths: string[] = [];
  const get: Get = async path => { paths.push(path); return {}; };
  const system = async () => ['system'] as const;
  const reply = await handle({ id: 1, method: 'tools/list' }, get, system);
  const result = JSON.stringify(reply?.result);
  assert.match(result, /crowdsec/);
  assert.doesNotMatch(result, /asset_positions|funding_arb|market\.monitor|chain_arb|jobId|notional/);
  assert.ok(Buffer.byteLength(result) < 3000);
  assert.equal((await call(get, 'platform_status', { view: 'overview', compact: false }, system)).error, true);
  assert.deepEqual(paths, []);
  await call(get, 'platform_status', { view: 'all' }, async () => ['portfolio']);
  assert.deepEqual(paths, ['/api/state?jobs=0']);
  for (const view of ['portfolio_summary', 'risk_summary', 'platform_changes']) {
    assert.equal((await call(get, 'asset_positions', { view }, system)).error, true);
    assert.equal((await call(get, 'asset_positions', { view, includeCycle: true })).error, true);
  }
  assert.equal(paths.length, 1);
  const denied = tokenScopes(async () => { throw new PlatformError('401', 401); });
  assert.ok((await handle({ method: 'tools/list', id: 5 }, get, denied))?.error);
});

test('按模块和视图逐参数校验，不支持的筛选和范围不能发送', async () => {
  let reads = 0;
  for (const args of [
    {}, { module: 'crossex', symbol: 'BTC' }, { module: 'token_regime', limit: 1 },
    { module: 'funding_arb', longVenue: 'bybit' }, { module: 'funding_arb', hours: 168 },
    { module: 'funding_arb', holdingHours: 1.1 }, { module: 'funding_arb', minGap: 1001 },
    { module: 'funding_arb', stability: 'bad' }, { module: 'funding_arb', notional: 0 },
    { module: 'funding_arb', view: 'detail', id: 'crypto:BTC', symbol: 'ETH' },
    { module: 'funding_arb', view: 'detail', symbol: 'BTC', longVenue: 'okx' },
    { module: 'funding_arb', view: 'detail', symbol: 'BTC', shortVenue: 'okx' },
    { module: 'funding_arb', view: 'detail', symbol: 'BTC', longVenue: 'okx', shortVenue: 'okx' },
    { module: 'funding_arb', view: 'backfill', leverage: 2 },
  ]) assert.equal((await call(async () => { reads++; }, 'module_state', args)).error, true, JSON.stringify(args));
  assert.equal(reads, 0);
});

test('真实资金费 HTTP 参数解析、只读投影和机会摘要复用相同的成本口径，不唤醒刷新', async t => {
  const feed = createFundingArbFeed({ enableExternalFallback: false, asyncHydrate: false });
  t.after(() => feed.close());
  const costs = { notional: 8000, leverage: 2, holdingHours: 36, bufferPct: 18, slippageBps: 1.2,
    execMode: 'maker', paybackBasis: 'current', varTier: '100k' };
  const views = fundingArbHttp({
    ...feed, refresh: feed.refreshNow,
    state(query, options) {
      assert.equal(options?.touch, false);
      return feed.stateView(query, options);
    },
    async detail(assetKey, options) {
      assert.equal(options?.touch, false);
      assert.equal(options?.noFetch, true);
      for (const [key, value] of Object.entries(costs)) assert.equal(Reflect.get(options!, key), value);
      return feed.detailView(assetKey, options);
    },
  });
  const get: Get = async path => {
    const url = new URL(path, cfg.base);
    assert.equal(readTokenScope(url), 'public');
    const route = views.routes.find(item => item.path === url.pathname)!;
    assert.equal(route.method, 'GET');
    const answer = await route.handle({ url, method: 'GET', params: [], access: 'read-token', scopes: ['public'],
      signal: new AbortController().signal, readJson: async () => assert.fail(), guardReply: () => {} });
    assert.ok('body' in answer && answer.status === 200);
    return answer.body;
  };
  const filters = { window: '7d', category: 'crypto', stability: 'high', maxPaybackDays: 8, viewMode: 'allPairs' };
  for (const view of ['state', 'funding_opportunities']) {
    const out = await call(get, 'module_state', { module: 'funding_arb', view, ...costs, ...filters,
      minGap: 25, symbol: 'BTC', venue: 'okx', sort: 'netDesc' }, async () => ['public']);
    assert.ok(out.data, out.text);
    assert.deepEqual(out.data.query, { ...costs, ...filters, strategy: 'all', perpLeverage: 10,
      spotUsdcBufferPct: 12, stakedHypeAprPct: 2.25, adlSplitMinUsd: 50000, page: 1,
      pageSize: view === 'state' ? 25 : 10, minGapAnnPct: 25, search: 'BTC', sort: 'netDesc', venue: 'okx' });
    assert.deepEqual(out.data.rows, []);
    assert.equal(out.data.monitorSource, 'idle');
    assert.equal(out.data.varSource, 'none');
    assert.equal(out.data.storageAvailable, true); // In-memory storage is available even when both feeds are idle.
    assert.ok(out.data.venues.length && out.data.venues.every((v: {ok: boolean}) => !v.ok));
    if (view === 'funding_opportunities') assert.doesNotMatch(out.text, /watchlist|private/);
  }
  const projected = await call(async () => ({ rows: [{ assetKey: 'crypto:BTC', watchedId: 'private',
    economics: { netUsd: 9, secret: 'private' } }] }), 'module_state', { module: 'funding_arb', view: 'funding_opportunities' });
  assert.equal(projected.data.rows[0].economics.netUsd, 9);
  assert.doesNotMatch(projected.text, /private/);
  const detail = await call(get, 'module_state', { module: 'funding_arb', view: 'detail', ...costs, hours: 168, symbol: 'btc' });
  assert.equal(detail.data?.assetKey, 'crypto:BTC', detail.text);
  assert.equal(detail.data.hours, 168);
  const pair = await call(async path => {
    const qs = new URL(path, cfg.base).searchParams;
    assert.equal(qs.get('longVenue'), 'okx');
    assert.equal(qs.get('shortVenue'), 'binance');
    return { valid: true };
  }, 'module_state', { module: 'funding_arb', view: 'detail', id: 'crypto:BTC', longVenue: 'okx', shortVenue: 'binance' });
  assert.equal(pair.data.valid, true);
});

test('资金费机会空页保留部分故障和正常覆盖，不转发原始错误', async () => {
  for (const ok of [true, false]) {
    const venues = ['okx', 'binance'].map(id => ({ id, ok: id === 'okx' || ok, source: 'monitor', count: 8, updatedAt: 1234 }));
    const out = await call(async () => ({ venues: venues.map(v => ({ ...v, error: 'private' })),
      monitorSource: 'monitor', varSource: 'var_directory', storageAvailable: true, rows: [], query: { private: true } }),
    'module_state', { module: 'funding_arb', view: 'funding_opportunities' });
    assert.deepEqual(out.data.venues, venues);
    assert.equal(out.data.storageAvailable, true);
    assert.doesNotMatch(out.text, /private/);
  }
});

test('历史增量先按毫秒过滤再分页，同刻双序列一起返回，拒绝缺失时间', async () => {
  const series = [4, 1, 3, 2].map(at => ({ at, time: at }));
  const get: Get = async () => ({ data: series });
  const args = { view: 'candles', market: 'oil', points: 2, after: 1 };
  const first = await call(get, 'market_quotes', args);
  assert.deepEqual(first.data.data.map((r: { time: number }) => r.time), [2, 3]);
  assert.equal(first.data.incremental.hasMore, true);
  const second = await call(get, 'market_quotes', { ...args, after: first.data.incremental.through });
  assert.deepEqual(second.data.data, [series[0]]);
  assert.equal(second.data.incremental.hasMore, false);
  const apyx = await call(async () => ({ samples: series, oracleRounds: series }), 'module_state', { module: 'apyx', view: 'history', after: 3 });
  assert.equal(apyx.data.incremental.returned, 2);
  assert.equal(apyx.data.incremental.through, 4);
  const stats = await call(async () => ({ points: series }), 'var_screener', { view: 'history', symbol: 'BTC', venue: 'binance', after: 1, points: 1 });
  assert.deepEqual(stats.data?.points, [series[3]], stats.text);
  assert.equal((await call(async () => ({ data: [{}] }), 'market_quotes', args)).error, true);
});

test('执行器任务和 DEX 分开统计，仅读取已授权账户的累计腿成交，缺价不参与滑点均值', async () => {
  let reads = 0;
  const get: Get = async path => {
    reads++;
    assert.equal(path, '/api/state');
    return { transport: 'simulated', jobs: [{ market: 'oil', reason: 'private', status: 'attention', legs: [
      { orderSide: 'buy', averagePrice: '101', plannedQuantity: '2', filledQuantity: '1', previewQuote: { ask: '100' },
        operation: { state: 'canceled', remoteId: 'private', filledQuantity: '0' } },
      { orderSide: 'sell', averagePrice: '99', filledQuantity: '2', previewQuote: { bid: '100' } },
      { orderSide: 'buy', averagePrice: null, filledQuantity: '0' },
    ] }] };
  };
  const args = { view: 'execution_quality' };
  assert.equal((await call(get, 'platform_status', args, async () => ['system'])).error, true);
  assert.equal(reads, 0);
  const out = await call(get, 'platform_status', args, async () => ['portfolio']);
  assert.equal(out.data.transport, 'simulated');
  assert.equal(out.data.jobs[0].legs[0].fillPct, 50);
  assert.equal(out.data.meanAdverseBps, 100);
  assert.equal(out.data.pricedLegs, 2);
  assert.equal(out.data.attention, 1);
  assert.doesNotMatch(out.text, /private/);
});
