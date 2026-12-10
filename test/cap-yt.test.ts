import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ASSET_DB_FILE } from '../src/asset/db.ts';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore } from '../src/asset/store.ts';
import type { HubPositions } from '../src/asset/positions-types.ts';
import {
  CAP_YT_CAMPAIGN,
  isCapPerpSymbol,
  sanitizeCapYtError,
} from '../src/cap-yt/contracts.ts';
import {
  buildCapYtSnapshot,
  computeYtExpectedCashYieldUsd,
  extractCapShortHedgesFromAsset,
  type CapYtCampaignInput,
  type CapYtMarketInput,
} from '../src/cap-yt/model.ts';
import { CAP_YT_MAX_MANUAL_HEDGES, createCapYtStore } from '../src/cap-yt/store.ts';
import { createCapYtFeed } from '../src/cap-yt/feed.ts';
import type { CapYtClients } from '../src/cap-yt/clients.ts';
import { capYtHttp } from '../src/cap-yt/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES, readTokenAllows } from '../src/read-token.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const W1_ID = '11111111-1111-4111-8111-111111111111';
const W2_ID = '22222222-2222-4222-8222-222222222222';
const W1_ADDR = '0x1111111111111111111111111111111111111a2b';
const W2_ADDR = '0x2222222222222222222222222222222222223c4d';
const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;

test('isCapPerpSymbol 精确匹配 CAP 永续并拒绝误匹配标的', () => {
  for (const ok of ['CAP', 'CAPUSDT', 'CAP_USDT', 'CAP-USD', 'CAP-USDT-SWAP', 'CAP-PERP', 'cap/usdt']) {
    assert.equal(isCapPerpSymbol(ok), true, ok);
  }
  for (const bad of ['', 'CAPTAIN', 'CAPTAINUSDT', 'ICAP', 'ICAPUSDT', '1000CAP', '1000CAPUSDT', 'WCAP', 'MARKETCAP', 'CAPXUSDT']) {
    assert.equal(isCapPerpSymbol(bad), false, bad);
  }
});

test('sanitizeCapYtError 剥离 42 位以太坊地址与 URL', () => {
  const err = new Error(`读取 https://api.cap.app/v1/pendle-campaign/1/accounts/${W1_ADDR}?k=1 失败，地址 ${W2_ADDR.toUpperCase()}`);
  const clean = sanitizeCapYtError(err, 'fallback');
  assert.equal(ETH_ADDR_RE.test(clean), false, clean);
  assert.equal(clean.includes('https://'), false, clean);
});

test('computeYtExpectedCashYieldUsd 与 buildCapYtSnapshot 计算现金收益、扩容情景与对冲覆盖', () => {
  const now = Date.UTC(2026, 10, 18, 0, 0, 0); // 120 days before 2027-03-18
  const daysLeft = (CAP_YT_CAMPAIGN.maturityMs - now) / 86_400_000;
  const yieldUsd = computeYtExpectedCashYieldUsd(1_000_000, 0.08, daysLeft);
  assert.ok(yieldUsd !== null);
  const expectedYield = 1_000_000 * (Math.pow(1.08, daysLeft / 365) - 1) * 0.95;
  assert.ok(Math.abs(yieldUsd! - expectedYield) < 0.01);

  const campaign: CapYtCampaignInput = {
    asOf: new Date(now).toISOString(),
    startMs: CAP_YT_CAMPAIGN.startMs,
    maturityMs: CAP_YT_CAMPAIGN.maturityMs,
    capTotal: 15_000_000,
    ytTotal: 20_000_000,
    holders: 450,
    cumulativeCapAllocated: 2_000_000,
  };
  const market: CapYtMarketInput = {
    ytPriceUsd: 0.045,
    ptPriceUsd: 0.955,
    syPriceUsd: 1.0,
    impliedApy: 0.125,
    underlyingApy: 0.08,
    liquidityUsd: 4_000_000,
    volume24hUsd: 500_000,
    totalTvlUsd: 20_000_000,
    capPriceUsd: 0.05,
    capPriceSource: 'Gate',
  };

  const snap = buildCapYtSnapshot({
    now,
    staleAfterMs: 180_000,
    assetEnabled: true,
    assetImported: true,
    positionsStatus: 'ok',
    positionsError: null,
    campaign,
    market,
    onchainTotalSupply: 21_000_000,
    funding: [],
    wallets: [
      {
        walletId: W1_ID,
        name: '主力',
        label: '1a2b',
        unreadable: false,
        onchainYt: 1_000_000,
        eligibleYt: 1_000_000,
        accruedCap: 100_000,
        allocatedShare: 1_000_000 / 20_000_000,
        asOf: new Date(now).toISOString(),
        costUsd: 40_000,
        error: null,
      },
      {
        walletId: W2_ID,
        name: '新仓',
        label: '3c4d',
        unreadable: false,
        onchainYt: 200_000,
        eligibleYt: 0,
        accruedCap: 0,
        allocatedShare: 0,
        asOf: new Date(now).toISOString(),
        costUsd: null,
        error: null,
      },
    ],
    autoHedges: [{
      id: 'auto:g1:CAP_USDT',
      source: 'asset',
      venue: 'Gate',
      accountName: 'Gate 主户',
      symbol: 'CAP_USDT',
      qty: 300_000,
      entryPriceUsd: 0.06,
      markPriceUsd: 0.05,
      notionalUsd: 15_000,
      unrealizedPnlUsd: 3_000,
      note: '',
      updatedAt: now,
    }],
    manualHedges: [{
      id: 'm1',
      venue: 'Lighter',
      qty: 100_000,
      entryPriceUsd: 0.04,
      note: '手动补仓',
      updatedAt: now,
    }],
    sources: {
      rpc: { ok: true, at: now, error: null, detail: 'mock' },
      cap: { ok: true, at: now, error: null },
      pendle: { ok: true, at: now, error: null },
      price: { ok: true, at: now, error: null, detail: 'Gate' },
      asset: { ok: true, at: now, error: null },
    },
    storage: { degraded: false, error: null },
  });

  // W2 has onchainYt > 0 & eligibleYt === 0 -> pendingEligibility = true, effectiveYt = 200_000
  assert.equal(snap.wallets[1]!.pendingEligibility, true);
  assert.equal(snap.position.totalEffectiveYt, 1_200_000);
  assert.equal(snap.position.totalOnchainYt, 1_200_000);
  assert.equal(snap.position.totalEligibleYt, 1_000_000);
  assert.equal(snap.position.basisMode, 'cost');
  assert.equal(snap.campaign.remainingCapPool, 13_000_000);

  // Total hedged = 400_000, weighted entry = (300k*0.06 + 100k*0.04) / 400k = 0.055
  assert.equal(snap.hedge.autoShortCap, 300_000);
  assert.equal(snap.hedge.manualShortCap, 100_000);
  assert.equal(snap.hedge.totalHedgedCap, 400_000);
  assert.ok(Math.abs((snap.hedge.weightedEntryPriceUsd ?? 0) - 0.055) < 1e-6);
  // Locked value = 400k * 0.055 = $22,000
  assert.ok(Math.abs((snap.hedge.lockedCapValueUsd ?? 0) - 22_000) < 1e-4);

  // Scenarios include current + 65M -> 25M expansion milestone
  const expanded = snap.scenarios.find(s => s.poolCap === 25_000_000);
  assert.ok(expanded, '包含 65M -> 25M 扩容情景');
  assert.equal(expanded.targetYtTotal, 65_000_000);
  assert.ok((expanded.expectedTotalCap ?? 0) > snap.position.accruedCap);
});

test('extractCapShortHedgesFromAsset 正确处理币本位与合约张数，忽略多单与离线账户', () => {
  const iso = new Date().toISOString();
  const positions: HubPositions = {
    schemaVersion: 1,
    generatedAt: iso,
    exchanges: [
      {
        id: 'gate',
        name: 'Gate',
        accounts: [{
          id: 'gate-1',
          name: 'Gate A',
          configured: true,
          revision: '1',
          scopes: [{
            id: 'futures',
            label: '合约',
            status: 'live',
            refreshing: false,
            fetchedAt: iso,
            error: null,
            positions: [
              { id: 'p1', symbol: 'CAP_USDT', instrumentId: 'CAP_USDT', side: 'short', quantity: '5000', quantityUnit: '张', contractSize: '10', entryPrice: '0.042', markPrice: '0.04', notional: '2000', unrealizedPnl: '100', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
              { id: 'p2', symbol: 'CAP_USDT', instrumentId: 'CAP_USDT', side: 'long', quantity: '10000', quantityUnit: 'CAP', contractSize: '1', entryPrice: '0.04', markPrice: '0.04', notional: '400', unrealizedPnl: '0', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
              { id: 'p3', symbol: 'CAPTAIN_USDT', instrumentId: 'CAPTAIN_USDT', side: 'short', quantity: '999', quantityUnit: 'CAPTAIN', contractSize: '1', entryPrice: '1', markPrice: '1', notional: '999', unrealizedPnl: '0', leverage: '1', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
            ],
          }],
        }],
      },
      {
        id: 'okx',
        name: 'OKX',
        accounts: [{
          id: 'okx-err',
          name: 'OKX 离线',
          configured: true,
          revision: '1',
          scopes: [{
            id: 'swap',
            label: '永续',
            status: 'error',
            refreshing: false,
            fetchedAt: iso,
            error: 'auth failed',
            positions: [
              { id: 'p4', symbol: 'CAP-USDT-SWAP', instrumentId: 'CAP-USDT-SWAP', side: 'short', quantity: '999999', quantityUnit: 'CAP', contractSize: '1', entryPrice: '0.04', markPrice: '0.04', notional: '40000', unrealizedPnl: '0', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
            ],
          }],
        }],
      },
    ],
  };
  const hedges = extractCapShortHedgesFromAsset(positions);
  assert.equal(hedges.length, 1);
  assert.equal(hedges[0]!.qty, 50_000);
  assert.equal(hedges[0]!.venue, 'Gate');
  assert.equal(hedges[0]!.symbol, 'CAP_USDT');
});

test('AssetStore.evmWalletAddresses 端到端解封真实 EVM 地址并隔离损坏密文', async () => {
  await withTempDir('tp-cap-yt-asset-', async dir => {
    const dataDir = join(dir, 'asset');
    const unimported = createAssetStore(join(dataDir, ASSET_DB_FILE));
    try {
      const empty = await unimported.evmWalletAddresses();
      assert.deepEqual(empty, { imported: false, wallets: [] });
    } finally {
      unimported.close();
    }

    const from = join(dir, 'workbench.sqlite');
    writeWorkbenchLedger(from);
    importLedger({ from, owner: OWNER, dataDir });
    if (process.platform === 'win32') {
      writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
    }

    const store = createAssetStore(join(dataDir, ASSET_DB_FILE), {
      sources: {
        verifyZerionKey: async () => {},
        readZerionPositions: async () => ({ total: 0, updatedAt: new Date().toISOString(), details: [] }),
      },
    });
    try {
      await store.saveEvmKey({ apiKey: 'zk_test_1234567890' });
      await store.addEvmWallet({ id: W1_ID, name: '主力钱包', walletAddress: '0x' + W1_ADDR.slice(2).toUpperCase() });
      await store.addEvmWallet({ id: W2_ID, name: '损坏测试', walletAddress: W2_ADDR });
      const okRes = await store.evmWalletAddresses();
      assert.equal(okRes.imported, true);
      assert.equal(okRes.wallets.length, 2);
      assert.equal(okRes.wallets[0]!.address, W1_ADDR.toLowerCase());
      assert.equal(okRes.wallets[0]!.unreadable, false);
      assert.equal(okRes.wallets[0]!.label.toLowerCase(), '1a2b');

      // 破坏第二条钱包的密文，验证不抛异常、标记 unreadable=true 且不泄露密文
      const badId = okRes.wallets[1]!.id;
      const rawDb = new DatabaseSync(join(dataDir, ASSET_DB_FILE));
      try {
        rawDb.prepare('UPDATE connections SET encrypted = ? WHERE exchange = ?').run('corrupted-cipher-blob', `evm-wallet:${badId}`);
      } finally {
        rawDb.close();
      }
      const partial = await store.evmWalletAddresses();
      assert.equal(partial.wallets.length, 2);
      assert.equal(partial.wallets[0]!.address, W1_ADDR.toLowerCase());
      assert.equal(partial.wallets[1]!.address, null);
      assert.equal(partial.wallets[1]!.unreadable, true);
    } finally {
      store.close();
    }
  });
});

test('createCapYtStore 持久化、30 条上限、5 分钟分桶与损坏路径优雅降级', async () => {
  await withTempDir('tp-cap-yt-store-', dir => {
    const store = createCapYtStore({ dir });
    try {
      assert.equal(store.status().degraded, false);
      store.saveCostBasis(W1_ID, 38_000, 1_000);
      assert.equal(store.listCostBasis().get(W1_ID), 38_000);
      store.saveCostBasis(W1_ID, null, 2_000);
      assert.equal(store.listCostBasis().has(W1_ID), false);

      const ids: string[] = [];
      for (let i = 0; i < CAP_YT_MAX_MANUAL_HEDGES; i++) {
        const rec = store.saveManualHedge({ venue: 'Gate', qty: 100 + i, entryPriceUsd: 0.04, note: `n${i}` }, 10_000 + i);
        ids.push(rec.id);
      }
      assert.throws(() => {
        store.saveManualHedge({ venue: 'Gate', qty: 999, entryPriceUsd: 0.04, note: 'overflow' }, 50_000);
      }, /最多保存/);

      // 更新已有记录不受 30 条新增上限限制
      const updated = store.saveManualHedge({ id: ids[0], venue: 'Lighter', qty: 250, entryPriceUsd: 0.05, note: 'edited' }, 60_000);
      assert.equal(updated.qty, 250);
      assert.equal(store.deleteManualHedge(ids[0]!), true);
      assert.equal(store.listManualHedges().length, CAP_YT_MAX_MANUAL_HEDGES - 1);

      // 同一 5 分钟桶覆盖写入
      const base = Math.floor(Date.now() / 300_000) * 300_000;
      store.recordSample({ at: base + 10_000, ytTotal: 10_000_000, holders: 100, cumulativeCapAllocated: 500_000, ytPriceUsd: 0.04, capPriceUsd: 0.03, myEffectiveYt: 1_000, myAccruedCap: 10 });
      store.recordSample({ at: base + 90_000, ytTotal: 11_000_000, holders: 110, cumulativeCapAllocated: 550_000, ytPriceUsd: 0.041, capPriceUsd: 0.031, myEffectiveYt: 1_200, myAccruedCap: 12 });
      const samples = store.querySamples(base - 60_000, base + 300_000);
      assert.equal(samples.length, 1);
      assert.equal(samples[0]!.ytTotal, 11_000_000);
    } finally {
      store.close();
    }

    // 传入不存在的嵌套目录模拟 SQLite 打开失败 -> 降级只读但不崩溃
    const degraded = createCapYtStore({ dir: join(dir, 'nonexistent', 'nested', 'missing') });
    try {
      assert.equal(degraded.status().degraded, true);
      assert.throws(() => degraded.saveCostBasis(W1_ID, 100, 1_000));
    } finally {
      degraded.close();
    }
  });
});

test('createCapYtFeed：L089 并发写不被在途轮询覆盖、10 秒刷新冷却与零地址泄露', async () => {
  await withTempDir('tp-cap-yt-feed-', async dir => {
    let clock = Date.UTC(2026, 10, 20, 0, 0, 0);
    let releaseRpc: (() => void) | null = null;
    let resolveRpcStarted!: () => void;
    const rpcStarted = new Promise<void>(resolve => { resolveRpcStarted = resolve; });
    let rpcCalls = 0;

    const clients: CapYtClients = {
      async fetchOnchainYt(addresses) {
        rpcCalls++;
        if (rpcCalls === 1) {
          resolveRpcStarted();
          await new Promise<void>(resolve => { releaseRpc = resolve; });
        }
        return {
          endpointLabel: 'mock-rpc',
          totalSupply: 18_000_000,
          balances: new Map(addresses.map(a => [a, 500_000])),
        };
      },
      async fetchCapCampaign() {
        return { asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 16_000_000, holders: 300, cumulativeCapAllocated: 1_500_000 };
      },
      async fetchCapAccount() {
        return { asOf: new Date(clock).toISOString(), ytBalance: 500_000, ytTotal: 16_000_000, allocatedShare: 0.03125, cumulativeCapAllocated: 60_000 };
      },
      async fetchCapTimeseries() {
        return [{ at: clock - 3_600_000, ytTotal: 15_500_000, holders: 290, cumulativeCapAllocated: 1_450_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null }];
      },
      async fetchPendleMarket() {
        return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.125, underlyingApy: 0.07, liquidityUsd: 3_000_000, volume24hUsd: 400_000, totalTvlUsd: 16_000_000 };
      },
      async fetchCapPriceAndFunding() {
        return { capPriceUsd: 0.04, capPriceSource: 'Gate', funding: [], errors: [] };
      },
    };

    const feed = createCapYtFeed({
      dir,
      clients,
      now: () => clock,
      readEvmWallets: async () => ({
        imported: true,
        wallets: [{ id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false }],
      }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }),
    });
    try {
      // 发起在途刷新
      const pending = feed.refreshNow();
      await rpcStarted;

      // 在途期间提交成本与手动对冲（L089）
      feed.saveCostBasis(W1_ID, 21_000);
      const afterHedge = feed.saveManualHedge({ venue: 'Gate', qty: 88_000, entryPriceUsd: 0.045, note: '并发写' });
      assert.equal(afterHedge.hedge.manualShortCap, 88_000);

      // 放行在途旧轮询，验证绝不覆写已提交的投入成本与手动对冲
      releaseRpc!();
      const first = await pending;
      assert.equal(first.refreshed, true);
      assert.equal(first.snapshot.position.totalCostUsd, 21_000);
      assert.equal(first.snapshot.hedge.manualShortCap, 88_000);
      assert.equal(first.snapshot.position.totalOnchainYt, 500_000);

      // 10 秒冷却内再次刷新返回 refreshed=false
      clock += 3_000;
      const cooled = await feed.refreshNow();
      assert.equal(cooled.refreshed, false);
      assert.ok(cooled.cooldownRemainingMs > 0);
      assert.equal(rpcCalls, 1);

      // 超过 10 秒冷却后允许再次刷新
      clock += 8_000;
      const second = await feed.refreshNow();
      assert.equal(second.refreshed, true);
      assert.equal(rpcCalls, 2);

      // 序列化视图与历史绝不包含任何 42 位以太坊地址（排除 contracts 字段中的公开合约地址）
      const viewWithoutContracts = { ...feed.view(), contracts: null };
      assert.equal(ETH_ADDR_RE.test(JSON.stringify(viewWithoutContracts)), false, '快照中不能泄露用户 EVM 地址');
      const hist = await feed.history('7d');
      assert.equal(ETH_ADDR_RE.test(JSON.stringify(hist)), false);
    } finally {
      feed.close();
    }
  });
});

test('capYtHttp 安全边界：只读令牌全路由拒绝 403，会话读写校验严格且拦截 42 位地址', async () => {
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt')), false);
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt/history?range=7d')), false);

  await withTempDir('tp-cap-yt-http-', async dir => {
    const h = createHarness();
    bindAccounts(h.ex);
    const now = Date.UTC(2026, 10, 21, 0, 0, 0);
    const feed = createCapYtFeed({
      dir,
      now: () => now,
      clients: {
        async fetchOnchainYt() { return { endpointLabel: 'mock', totalSupply: 15_000_000, balances: new Map([[W1_ADDR, 100_000]]) }; },
        async fetchCapCampaign() { return { asOf: new Date(now).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 200, cumulativeCapAllocated: 1_000_000 }; },
        async fetchCapAccount() { return { asOf: new Date(now).toISOString(), ytBalance: 100_000, ytTotal: 15_000_000, allocatedShare: 100_000 / 15_000_000, cumulativeCapAllocated: 12_000 }; },
        async fetchCapTimeseries() { return []; },
        async fetchPendleMarket() { return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.12, underlyingApy: 0.07, liquidityUsd: 2_000_000, volume24hUsd: 200_000, totalTvlUsd: 15_000_000 }; },
        async fetchCapPriceAndFunding() { return { capPriceUsd: 0.04, capPriceSource: 'Gate', funding: [], errors: [] }; },
      },
      readEvmWallets: async () => ({
        imported: true,
        wallets: [{ id: W1_ID, name: '钱包A', label: '1a2b', address: W1_ADDR, unreadable: false }],
      }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(now).toISOString(), exchanges: [] }),
    });
    await feed.refreshNow();

    const tokens = createReadTokens({ dir, now: () => now, log: () => {} });
    const server = createExecutorServer({
      executor: h.ex,
      accessToken: 'cap-yt-test-token',
      session: 'cap-yt-session-secret',
      readTokens: tokens,
      moduleHttp: registerModuleHttp([capYtHttp({
        view: opts => feed.view(opts),
        history: (range, sig) => feed.history(range, sig),
        refresh: sig => feed.refreshNow(sig),
        saveCostBasis: (walletId, costUsd) => feed.saveCostBasis(walletId, costUsd),
        saveManualHedge: input => feed.saveManualHedge(input),
        deleteManualHedge: id => feed.deleteManualHedge(id),
      })]),
    });
    const { base } = await listenServer(server);
    try {
      const cookie = await loginCookie(base, 'cap-yt-test-token');
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

      // 未登录一律 401
      assert.equal((await fetch(base + '/api/cap-yt')).status, 401);

      // 只读令牌全路由拒绝 403
      const genRes = await fetch(base + '/api/read-token/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'mcp', scopes: [...READ_SCOPES] }),
      });
      assert.equal(genRes.status, 200);
      const { token: readTok } = await genRes.json() as { token: string };
      for (const [method, path, body] of [
        ['GET', '/api/cap-yt', undefined],
        ['GET', '/api/cap-yt/history?range=7d', undefined],
        ['POST', '/api/cap-yt/refresh', {}],
        ['POST', '/api/cap-yt/cost-basis', { walletId: W1_ID, costUsd: 100 }],
        ['POST', '/api/cap-yt/hedges/save', { venue: 'Gate', qty: 10, entryPriceUsd: null, note: '' }],
        ['POST', '/api/cap-yt/hedges/delete', { id: 'x' }],
      ] as const) {
        const res = await fetch(base + path, {
          method,
          headers: { authorization: `Bearer ${readTok}`, ...(body ? { 'content-type': 'application/json', 'x-pa-executor': '1' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(res.status, 403, `${method} ${path} 应拒绝只读令牌`);
      }

      // 网页会话正常读写
      const snapRes = await fetch(base + '/api/cap-yt', { headers: { cookie } });
      assert.equal(snapRes.status, 200);
      const snap = await snapRes.json() as { wallets: Array<{ walletId: string }>; contracts: unknown };
      assert.equal(snap.wallets[0]!.walletId, W1_ID);
      assert.equal(ETH_ADDR_RE.test(JSON.stringify({ ...snap, contracts: null })), false);

      // 非法/重复 range 被拒
      assert.equal((await fetch(base + '/api/cap-yt/history?range=99d', { headers: { cookie } })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/history?range=7d&range=30d', { headers: { cookie } })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/history?range=30d', { headers: { cookie } })).status, 200);

      // 成本保存与额外字段拦截
      assert.equal((await fetch(base + '/api/cap-yt/cost-basis', { method: 'POST', headers, body: JSON.stringify({ walletId: 'bad-id', costUsd: 100 }) })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/cost-basis', { method: 'POST', headers, body: JSON.stringify({ walletId: W1_ID, costUsd: 100, extra: 1 }) })).status, 400);
      const costOk = await fetch(base + '/api/cap-yt/cost-basis', { method: 'POST', headers, body: JSON.stringify({ walletId: W1_ID, costUsd: 4_500 }) });
      assert.equal(costOk.status, 200);
      assert.equal((await costOk.json() as { position: { totalCostUsd: number } }).position.totalCostUsd, 4_500);

      // 手动对冲含 42 位地址被拒
      const badHedge = await fetch(base + '/api/cap-yt/hedges/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ venue: 'Gate', qty: 1000, entryPriceUsd: 0.04, note: `钱包 ${W1_ADDR}` }),
      });
      assert.equal(badHedge.status, 400);

      // 正常增删手动对冲
      const saveHedge = await fetch(base + '/api/cap-yt/hedges/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ venue: 'Gate', qty: 10_000, entryPriceUsd: 0.042, note: '主对冲' }),
      });
      assert.equal(saveHedge.status, 200);
      const savedSnap = await saveHedge.json() as { hedge: { positions: Array<{ id: string }> } };
      const hid = savedSnap.hedge.positions[0]!.id;
      const delHedge = await fetch(base + '/api/cap-yt/hedges/delete', {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: hid }),
      });
      assert.equal(delHedge.status, 200);
      assert.equal((await delHedge.json() as { hedge: { manualShortCap: number } }).hedge.manualShortCap, 0);
    } finally {
      await closeServer(server);
      feed.close();
      h.dispose();
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  });
});
