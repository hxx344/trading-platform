import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { registerModuleHttp, type ModuleRequest } from '../src/module-routes.ts';
import { openTokenRegime } from '../src/service/token-regime.ts';
import { createTokenRegimeClients, type TokenRegimeClients } from '../src/token-regime/clients.ts';
import type { AlphaControlClients } from '../src/token-regime/alpha-control-clients.ts';
import { TOKEN_REGIME_DB_FILE } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { tokenRegimeHttp, type TokenRegimeViews } from '../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const clock = Date.UTC(2026, 11, 16, 9);
const token = { id: 'cap', symbol: 'CAP', chains: [] };
const bar = {
  tokenId: token.id, exchange: 'binance', interval: '1h' as const, bucketTs: clock,
  closePrice: 5, oiCoin: 12, oiUsd: 60, fundingRate8h: null, volumeUsd: 30_000,
};

function mockClients(calls: string[]): TokenRegimeClients {
  return {
    ...createTokenRegimeClients({ fetchImpl: async () => { calls.push('unexpected'); throw new Error('禁止外部请求'); } }),
    async fetchBulkPerpMarkets() { calls.push('radar'); return { rows: [], venueStatus: {} }; },
    async fetchBinanceOpenInterestBatch() { calls.push('oi'); return new Map(); },
    async fetchTokenPerpHistory(id, _symbol, interval) { calls.push(id + '/' + interval); return []; },
    async fetchLlamaValuation() {
      calls.push('valuation');
      return { ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'fixture', error: null };
    },
  };
}

function postTo(views: TokenRegimeViews) {
  const routes = registerModuleHttp([tokenRegimeHttp(views)]);
  return async (path: string, body: unknown, readOnly = false) => {
    const url = new URL('/api/token-regime/' + path, 'http://fixture.invalid');
    const route = routes.match('POST', url.pathname);
    assert.ok(route);
    const request: ModuleRequest = {
      method: 'POST', url, params: route.params, signal: new AbortController().signal,
      readJson: async () => body, guardReply: () => {},
      ...(readOnly ? { access: 'read-token' as const } : { access: 'session' as const, sessionId: 'fixture' }),
    };
    const response = await route.handle(request);
    assert.ok('status' in response);
    assert.equal(response.status, 200);
    return response.body;
  };
}

test('采样 HTTP 与服务接线：暂停后无采集，重启保留单币选择、标签、历史与告警配置', async () => {
  await withTempDir('tp-regime-sampling-', async dir => {
    const calls: string[] = [];
    const start = () => {
      const store = createTokenRegimeStore({ dir });
      const manager = openTokenRegime(dir, {
        store, clients: mockClients(calls), now: () => clock, refreshCooldownMs: 0,
      }, { log: () => {} });
      return { manager, store, post: postTo(manager.views) };
    };
    const first = start();
    try {
      await first.post('watchlist/save', token);
      first.store.upsertPerpBars([bar]);
      first.store.saveAddressTag({
        chainId: 1, address: '0x' + '12'.repeat(20), tokenId: token.id, tagType: 'whale',
        label: '观察账户', exchangeName: null,
      }, clock);
      const { config, revision } = first.manager.views.alertsView();
      first.store.saveAlertConfig({ ...config, enabled: true }, revision, clock);
      await assert.rejects(first.post('sampling', { enabled: false }, true), { status: 403 });
      await assert.rejects(first.post('sampling', { enabled: 'false' }), { status: 400 });
      await assert.rejects(first.post('sampling', { enabled: false, tokenId: '' }), { status: 400 });
      await assert.rejects(first.post('sampling', { enabled: false, tokenId: 'missing' }), { status: 404 });
      assert.equal(first.manager.views.state().samplingEnabled, true);
      await first.post('sampling', { enabled: false, tokenId: token.id });
      await first.post('watchlist/save', { ...token, notes: '改备注' });
      assert.equal(first.manager.views.state().watchlist[0].enabled, false);
      await first.post('sampling', { enabled: false, requestId: 'pause' });
      await first.post('watchlist/save', { ...token, notes: '再次保存' });
      await first.post('refresh', {});
      await assert.rejects(first.manager.views.search('CAP'), { code: 'sampling_paused' });
      assert.equal(first.manager.views.state().samplingEnabled, false);
      assert.deepEqual(calls, []);
    } finally {
      first.manager.close();
    }

    const second = start();
    try {
      const state = second.manager.views.state();
      assert.equal(state.samplingEnabled, false);
      assert.equal(state.watchlist[0].notes, '再次保存');
      assert.equal(state.watchlist[0].enabled, false);
      assert.equal(second.manager.views.alertsView().config.enabled, true);
      const detail = second.manager.views.detail(token.id, '24h', '1h');
      assert.ok(detail.onchain.tags.some(tag => tag.label === '观察账户'));
      assert.equal(detail.series[0].price, bar.closePrice);
      let pauses = 0;
      await second.manager.loop({ stopped: () => pauses > 0, pause: async () => { pauses++; } });
      await second.post('refresh', { tokenId: token.id });
      assert.deepEqual(calls, []);
      await second.post('sampling', { enabled: true });
      await second.post('refresh', {});
      assert.deepEqual(calls, ['radar', 'oi']);
      await second.post('sampling', { enabled: true, tokenId: token.id });
      await second.post('refresh', {});
      assert.deepEqual(calls.slice(2), ['radar', 'oi', 'cap/1h', 'cap/4h', 'valuation']);
    } finally {
      second.manager.close();
    }
  });
});

test('暂停中止在途请求，忽略中止的旧轮次不能再发请求或覆盖恢复后的样本', async t => {
  const calls: string[] = [];
  const clients = mockClients(calls);
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients, now: () => clock });
  t.after(() => feed.close());
  feed.saveWatchedToken(token);
  let release!: () => void;
  let started!: (signal: AbortSignal) => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const inFlight = new Promise<AbortSignal>(resolve => { started = resolve; });
  let first = true;
  clients.fetchTokenPerpHistory = async (_id, _symbol, interval, _limit, signal) => {
    calls.push(interval);
    if (interval !== '1h') return [];
    const slow = first;
    if (slow) {
      first = false;
      started(signal!);
      await blocked;
    }
    return [{
      exchange: 'binance', ok: true, bars: [{ ...bar, closePrice: slow ? 999 : 5 }],
      latestOiCoin: null, latestFunding8h: null, error: null,
    }];
  };
  const old = feed.refreshNow();
  const signal = await inFlight;
  await feed.refreshNow({ samplingEnabled: true });
  assert.equal(signal.aborted, false, '重复设置当前状态不打断在途轮次');
  await feed.refreshNow({ samplingEnabled: false });
  assert.ok(signal.aborted);
  assert.equal((await old).refreshed, false);
  assert.equal((await feed.refreshNow()).refreshed, false);
  await feed.pollOnce();
  assert.deepEqual(calls, ['radar', 'oi', '1h']);
  await feed.refreshNow({ samplingEnabled: true });
  await feed.pollOnce();
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(store.queryPerpBars(token.id, '1h', 0, clock)[0].closePrice, 5);
  assert.deepEqual(calls.slice(3), ['radar', 'oi', '1h', '4h', 'valuation']);
});

test('雷达在途时暂停，写入失败保持原状态，写入成功后不再补查 Binance OI', async t => {
  const calls: string[] = [];
  const clients = mockClients(calls);
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients, now: () => clock });
  t.after(() => feed.close());
  await feed.pollOnce();
  assert.ok(feed.stateView().sources.some(s => s.key === 'bulk_perp'));
  const save = store.saveSampling;
  store.saveSampling = () => { throw new Error('disk full'); };
  await assert.rejects(feed.refreshNow({ samplingEnabled: false }), /disk full/);
  assert.equal(feed.stateView().samplingEnabled, true);
  store.saveSampling = save;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  clients.fetchBulkPerpMarkets = async () => {
    calls.push('blocked');
    await blocked;
    return { rows: [], venueStatus: {} };
  };
  const old = feed.pollOnce();
  const pause = await feed.refreshNow({ samplingEnabled: false });
  assert.equal(pause.state.samplingEnabled, false);
  release();
  await old;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['radar', 'oi', 'blocked']);
  const resumed = await feed.refreshNow({ samplingEnabled: true });
  assert.equal(resumed.state.sources.some(s => s.key === 'bulk_perp'), false, '恢复时等待下一轮重采');
});

test('单币暂停保留无关检索，全局暂停中止检索，测试卡区分采样和告警配置', async t => {
  const clients = mockClients([]);
  let request!: AbortSignal;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  clients.searchCandidates = async (query, signal) => {
    request = signal!;
    await blocked;
    return { query, contracts: [], protocols: [], errors: [] };
  };
  let sent = '';
  const feed = createTokenRegimeFeed({
    clients, now: () => clock, alertRobotName: 'fixture',
    alertSendTest: async (text, card) => { sent = text + JSON.stringify(card); },
  });
  t.after(() => feed.close());
  feed.saveWatchedToken(token);
  const { config, revision } = feed.alertsView();
  feed.saveAlerts({ config: { ...config, enabled: true }, expectedRevision: revision });
  const searching = feed.searchCandidates('ABC');
  await feed.refreshNow({ tokenId: token.id, samplingEnabled: false });
  assert.equal(request.aborted, false);
  await feed.refreshNow({ samplingEnabled: false });
  assert.equal(request.aborted, true);
  release();
  await searching;
  await feed.testAlert();
  assert.match(sent, /告警配置已开启，后台采样已暂停/);
});

test('手动刷新期间编辑观察池后，不得把中断返回成成功', async t => {
  const calls: string[] = [];
  const clients = mockClients(calls);
  const feed = createTokenRegimeFeed({ clients, now: () => clock });
  t.after(() => feed.close());
  feed.saveWatchedToken(token);
  const job = feed.refreshNow();
  feed.saveWatchedToken({ ...token, notes: '更新' });
  const result = await job;
  assert.equal(result.refreshed, false);
  assert.equal(result.state.watchlist[0].notes, '更新');
  assert.deepEqual(calls, ['radar']);
});

test('单币刷新不能冒充全量刷新，停用或不存在的目标不报告成功，保留其他币的 DEX 降级状态', async t => {
  const calls: string[] = [];
  const clients = mockClients(calls);
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients, now: () => clock, refreshCooldownMs: 0 });
  t.after(() => feed.close());
  feed.saveWatchedToken(token);
  feed.saveWatchedToken({ symbol: 'ABC', id: 'abc', chains: [
    { chainId: 1, tokenAddress: '0x' + '34'.repeat(20), decimals: 18, blockscoutBaseUrl: null },
  ] });
  clients.fetchDexScreenerBatch = async () => ({ byAddress: new Map(), error: 'fixture limited' });
  clients.scanErc20Transfers = async () => { throw new Error('fixture missing'); };
  clients.fetchHolders = async () => ({ ok: false, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: '缺数', blockscoutCooldownUntil: null });
  const health = () => feed.stateView().sources.find(s => s.key === 'dexscreener');
  await feed.pollOnce();
  assert.equal(health()?.ok, false);
  calls.length = 0;
  const single = feed.refreshNow(token.id);
  const full = feed.refreshNow();
  assert.equal((await single).refreshed, true);
  assert.equal((await full).refreshed, false);
  assert.ok(!calls.includes('abc/1h'));
  assert.equal(health()?.error, 'fixture limited');
  clients.fetchDexScreenerBatch = async () => ({ byAddress: new Map(), error: null });
  await feed.refreshNow('abc');
  assert.equal(health()?.ok, true, '单币已覆盖全池合约，允许恢复 DEX 健康');
  assert.equal(health()?.at, clock);
  feed.saveWatchedToken({ ...token, chains: [
    { chainId: 1, tokenAddress: '0x' + '56'.repeat(20), decimals: 18, blockscoutBaseUrl: null },
  ] });
  clients.fetchDexScreenerBatch = async () => ({ byAddress: new Map(), error: 'fixture partial' });
  await feed.pollOnce();
  clients.fetchDexScreenerBatch = async () => ({ byAddress: new Map(), error: null });
  await feed.refreshNow('abc');
  assert.equal(health()?.error, 'fixture partial', '局部恢复不能解除其他绑定失败');
  await feed.refreshNow({ tokenId: token.id, samplingEnabled: false });
  calls.length = 0;
  assert.equal((await feed.refreshNow(token.id)).refreshed, false);
  assert.equal((await feed.refreshNow('missing')).refreshed, false);
  assert.deepEqual(calls, []);
});

test('轮次超时仍清理过期数据并从未完成的币继续，手动刷新不报成功', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createTokenRegimeStore();
  let pruned = 0;
  store.pruneAndCheckpoint = () => { pruned++; };
  const clients = mockClients([]);
  const order: string[] = [];
  clients.fetchTokenPerpHistory = async (id, _s, interval) => {
    if (interval === '1h') {
      order.push(id);
      if (order.length === 2) t.mock.timers.tick(45_001);
    }
    return [];
  };
  const feed = createTokenRegimeFeed({ store, clients, now: () => clock, refreshCooldownMs: 0 });
  t.after(() => feed.close());
  for (const id of ['aaa', 'bbb', 'ccc']) feed.saveWatchedToken({ ...token, id, symbol: id.toUpperCase() });
  const timedOut = await feed.refreshNow();
  assert.equal(pruned, 1);
  assert.equal(timedOut.refreshed, false);
  assert.ok(timedOut.state.sources.some(s => s.key === 'poll' && s.degraded));
  assert.deepEqual(order, ['aaa', 'bbb']);
  assert.equal((await feed.refreshNow('aaa')).refreshed, true);
  assert.ok(feed.stateView().sources.some(s => s.key === 'poll' && s.degraded));
  const next = await feed.pollOnce();
  assert.deepEqual(order, ['aaa', 'bbb', 'aaa', 'bbb', 'ccc', 'aaa']);
  assert.equal(next.sources.some(s => s.key === 'poll' && s.degraded), false);
  assert.equal(pruned, 1);
});

test('DefiLlama 在节流期间保留失败和真实尝试时间，恢复后按 20 分钟时效判定', async t => {
  let now = clock;
  let attempts = 0;
  const clients = mockClients([]);
  clients.getCooldownSnapshot = (): Record<string, number> => now < clock + 300_000 && attempts ? { defillama: clock + 300_000 } : {};
  clients.fetchLlamaValuation = async () => {
    attempts++;
    return { ok: attempts > 1, tvlUsd: 50, fdvUsd: 100, mcapUsd: null, source: 'fixture', error: attempts === 1 ? '限流' : null };
  };
  const feed = createTokenRegimeFeed({ clients, now: () => now });
  t.after(() => feed.close());
  feed.saveWatchedToken({ ...token, llamaSlug: 'cap' });
  const health = () => feed.stateView().sources.find(s => s.key === 'defillama')!;
  await feed.pollOnce();
  assert.equal(health().ok, false);
  now += 60_000;
  await feed.pollOnce();
  assert.equal(attempts, 1);
  assert.equal(health().at, clock);
  assert.equal(health().ok, false);
  assert.match(health().error ?? '', /限流/);
  now += 14 * 60_000;
  await feed.pollOnce();
  assert.equal(attempts, 2);
  assert.equal(health().at, now);
  now += 6 * 60_000;
  assert.equal(health().ok, true);
  now += 15 * 60_000;
  assert.equal(health().ok, false);
});

test('采样配置不可读时保持暂停，无法写入时拒绝恢复', async () => {
  await withTempDir('tp-regime-sampling-bad-', async dir => {
    writeFileSync(join(dir, TOKEN_REGIME_DB_FILE), 'bad-token-regime-storage');
    const calls: string[] = [];
    const feed = createTokenRegimeFeed({ dir, clients: mockClients(calls) });
    try {
      assert.equal(feed.stateView().storageAvailable, false);
      assert.equal((await feed.pollOnce()).samplingEnabled, false);
      await assert.rejects(feed.refreshNow({ samplingEnabled: true }), { status: 503 });
      assert.deepEqual(calls, []);
    } finally {
      feed.close();
    }
  });
});

test('Alpha 扫描接线：注入替身 clients 默认静默零外网；显式 alphaClients 支持 30s 冷却、暂停中止与 HTTP 校验', async t => {
  let now = clock;
  const alphaCalls: string[] = [];
  const addr = '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa';
  const alphaKey = `bsc:${addr}`;

  // 1) 未显式传入 alphaClients 且注入了 clients 替身 -> 强制 silent 零外网
  const silentFeed = createTokenRegimeFeed({ clients: mockClients([]), now: () => now });
  t.after(() => silentFeed.close());
  const silentRes = await silentFeed.refreshAlphaControl();
  assert.equal(silentRes.refreshed, false);
  assert.equal(silentRes.state.counts.total, 0);

  // 2) 显式传入 alphaClients -> 支持手动刷新、30s 冷却、暂停中止丢弃与 HTTP 参数校验
  let releaseHolders: (() => void) | null = null;
  let blockDiscovery = false;
  let releaseDiscovery!: () => void;
  const discoveryStarted = new Promise<void>(resolve => { releaseHolders = resolve; });
  const discoveryGate = new Promise<void>(resolve => { releaseDiscovery = resolve; });

  const alphaClients: AlphaControlClients = {
    async fetchDiscoveryBulk(signal) {
      alphaCalls.push('discovery');
      if (blockDiscovery) {
        releaseHolders?.();
        await discoveryGate;
        if (signal?.aborted) throw new Error('aborted');
      }
      return {
        alphaTokens: [{
          alphaKey,
          alphaId: 'ALPHA_778',
          tokenId: 't-778',
          symbol: 'BTW',
          name: 'Bitway',
          chainIdRaw: '56',
          chainName: 'BSC',
          chainNorm: 'bsc',
          evmChainId: 56,
          contractAddress: addr,
          decimals: 18,
          listingTime: now - 60 * 86_400_000,
          onlineTge: true,
          onlineAirdrop: false,
          listingCex: false,
          cexCoinName: null,
          offline: false,
          offsell: false,
          fullyDelisted: false,
          stockState: false,
          rwaInfo: null,
          alphaStatus: 'ACTIVE',
          priceUsd: 0.012,
          marketCapUsd: 24_000_000,
          fdvUsd: 120_000_000,
          liquidityUsd: 420_000,
          volume24hUsd: 800_000,
          holdersCount: 40_000,
          totalSupply: 10_000_000_000,
          circulatingSupply: 2_000_000_000,
        }],
        bnSpotPriceByBase: new Map(),
        bnMonitoringAssets: new Set(),
        bnTagsByBase: new Map(),
        bitgetPerpsByBase: new Map([['BTW', {
          symbol: 'BTWUSDT', base: 'BTW', priceUsd: 0.012, oiCoin: 400_000_000, oiUsd: 4_800_000,
          volume24hUsd: 12_000_000, fundingRateRaw: -0.0005, fundingIntervalHours: 8, fundingRate8h: -0.0005,
        }]]),
        bithumbKrwByBase: new Map(),
        bithumbUsdtKrw: 1400,
        upbitKrwMetaByBase: new Map(),
        alphaListOk: true,
        bnSpotOk: true,
        sources: [],
      };
    },
    fetchUpbitTickers: async () => new Map(),
    fetchBinanceOpenInterest: async () => null,
    fetchGoPlusSecurity: async () => {
      alphaCalls.push('goplus');
      return {
        ok: true,
        security: {
          verdict: 'CLEAN', supported: true, source: 'goplus_evm', isMintable: false, isHoneypot: false,
          canTakeBackOwnership: false, transferPausable: false, isBlacklisted: false, selfdestruct: false,
          slippageModifiable: false, isProxy: false, isOpenSource: true, buyTaxPct: 0, sellTaxPct: 0, transferTaxPct: 0,
          holderCount: 40_000, criticalReasons: [], cautionReasons: [], checkedAt: now,
        },
        fallbackHolders: [],
        error: null,
      };
    },
    fetchOkxWeb3Holders: async () => ({
      ok: true,
      supported: true,
      holderCount: 40_000,
      holders: [
        { address: '0x76d7753100000000000000000000000000000001', pct: 92.0, amount: 9_200_000_000, label: 'Vault' },
        { address: '0x7d45571300000000000000000000000000000003', pct: 6.5, amount: 650_000_000 },
      ],
      error: null,
    }),
    fetchEvmAddressProfiles: async () => ({
      ok: true,
      profiles: new Map([
        ['0x76d7753100000000000000000000000000000001', { isContract: true, nonce: 1 }],
        ['0x7d45571300000000000000000000000000000003', { isContract: false, nonce: 0 }],
      ]),
      endpointLabel: 'mock-rpc',
      error: null,
    }),
    fetchDailyKlines: async () => null,
    getSourceStatuses: () => [],
    getCooldownSnapshot: () => ({}),
    close: async () => {},
  };

  const store = createTokenRegimeStore();
  const manager = openTokenRegime(':memory:', {
    store,
    clients: mockClients([]),
    alphaClients,
    now: () => now,
  }, { log: () => {} });
  t.after(() => manager.close());

  const routes = registerModuleHttp([tokenRegimeHttp(manager.views)]);
  const callRoute = async (method: 'GET' | 'POST', pathAndQuery: string, body?: unknown, readOnly = false) => {
    const url = new URL(pathAndQuery, 'http://fixture.invalid');
    const route = routes.match(method, url.pathname);
    assert.ok(route, `路由未注册：${method} ${url.pathname}`);
    const request: ModuleRequest = {
      method, url, params: route.params, signal: new AbortController().signal,
      readJson: async () => body ?? {}, guardReply: () => {},
      ...(readOnly ? { access: 'read-token' as const } : { access: 'session' as const, sessionId: 'fixture' }),
    };
    const res = await route.handle(request);
    assert.ok('status' in res);
    return res;
  };

  // 首次通过 POST /alpha-control/refresh（兼容 requestId 与 alphaKey）
  const r1 = await callRoute('POST', '/api/token-regime/alpha-control/refresh', {
    requestId: '12345678-1234-4123-8123-123456789abc',
  });
  assert.equal(r1.status, 200);
  assert.equal((r1.body as { refreshed: boolean }).refreshed, true);
  assert.equal(manager.views.state().kpis.alphaCandidate45_90Count, 1);

  // 30s 冷却内再次调用返回 refreshed: false 且 cooldownRemainingMs > 0
  now += 5_000;
  const r2 = await callRoute('POST', '/api/token-regime/alpha-control/refresh', { alphaKey });
  assert.equal(r2.status, 200);
  assert.equal((r2.body as { refreshed: boolean; cooldownRemainingMs: number }).refreshed, false);
  assert.ok((r2.body as { cooldownRemainingMs: number }).cooldownRemainingMs > 0);

  // 只读令牌调用 POST /alpha-control/refresh -> 403
  await assert.rejects(callRoute('POST', '/api/token-regime/alpha-control/refresh', {}, true), { status: 403 });

  // GET /alpha-control 参数校验与查询过滤
  assert.equal((await callRoute('GET', '/api/token-regime/alpha-control?minAgeDays=90&maxAgeDays=45')).status, 400);
  assert.equal((await callRoute('GET', '/api/token-regime/alpha-control?verdict=invalid')).status, 400);
  const filtered = await callRoute('GET', '/api/token-regime/alpha-control?minAgeDays=45&maxAgeDays=90&verdict=candidate');
  assert.equal(filtered.status, 200);
  assert.equal((filtered.body as { items: unknown[] }).items.length, 1);

  // 暂停采样中止在途 Alpha 扫描，且暂停态 refresh 返回 refreshed: false 零请求
  now += 35_000;
  blockDiscovery = true;
  const inflight = manager.views.refreshAlphaControl!({});
  await discoveryStarted;
  await manager.views.refresh({ samplingEnabled: false });
  releaseDiscovery();
  const abortedRes = await inflight;
  assert.equal(abortedRes.refreshed, false);

  const callsBeforePaused = alphaCalls.length;
  const pausedRefresh = await callRoute('POST', '/api/token-regime/alpha-control/refresh', {});
  assert.equal(pausedRefresh.status, 200);
  assert.equal((pausedRefresh.body as { refreshed: boolean }).refreshed, false);
  assert.equal(alphaCalls.length, callsBeforePaused, '暂停态不得发起任何 Alpha 外部请求');
});
