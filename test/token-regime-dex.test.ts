import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTokenRegimeClients, type TokenRegimeClients } from '../src/token-regime/clients.ts';
import { TOKEN_REGIME_DB_FILE, type TokenRegimeChainId } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const addr = '0x' + 'ab'.repeat(20);
const pool = '0x' + 'cd'.repeat(20);
const start = Date.UTC(2026, 11, 14, 18, 2);
const binding = (chainId: TokenRegimeChainId, tokenAddress = addr) =>
  ({ chainId, tokenAddress, decimals: 18, blockscoutBaseUrl: null });
const pair = (chainId: string, n: number, pairAddress = pool) => ({
  chainId,
  pairAddress,
  baseToken: { address: '0x' + 'Ab'.repeat(20) },
  liquidity: { usd: 1_000 * n },
  volume: { m5: n, h1: 10 * n, h6: 60 * n, h24: 240 * n },
  txns: { m5: { buys: 1, sells: n }, h1: { buys: n, sells: 1 }, h24: { buys: 20 * n, sells: 2 } },
  fdv: 100_000 * n,
});

function fixture(dir: string) {
  let now = start;
  const urls: string[] = [];
  let response: unknown[] = [];
  let interrupted = false;
  const client = createTokenRegimeClients({
    now: () => now,
    fetchImpl: async url => {
      urls.push(url);
      return Response.json({ pairs: response });
    },
  });
  const clients: TokenRegimeClients = {
    ...client,
    fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
    fetchBinanceOpenInterestBatch: async () => new Map(),
    fetchTokenPerpHistory: async () => [],
    scanErc20Transfers: async () => ({
      ok: false, events: [], lastBlock: null, lastBlockHash: null, reorgDetected: false,
      truncated: false, endpointLabel: 'mock', error: '未启用',
    }),
    fetchHolders: async () => ({
      ok: false, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: '未启用', blockscoutCooldownUntil: null,
    }),
    fetchLlamaValuation: async () =>
      ({ ok: true, tvlUsd: 60_000, fdvUsd: null, mcapUsd: null, source: 'DefiLlama', error: null }),
    fetchDexScreenerBatch: async (...args) => {
      const batch = await client.fetchDexScreenerBatch(...args);
      return interrupted ? { ...batch, error: '第二分包失败' } : batch;
    },
  };
  const store = createTokenRegimeStore({ dir });
  const feed = createTokenRegimeFeed({ store, clients, now: () => now });
  return {
    client, feed, store, urls,
    setPairs: (pairs: typeof response, error = false) => { response = pairs; interrupted = error; },
    advance: (ms: number) => { now += ms; },
    bind: (...ids: TokenRegimeChainId[]) => feed.saveWatchedToken({ symbol: 'ABC', chains: ids.map(id => binding(id)) }),
    view: () => feed.detailView('abc', '24h', '1h'),
  };
}

test('DexScreener 同址三链按链匹配，重复绑定和同池大小写应答只算一次，统计对齐绑定集合 Top 5', async () => {
  await withTempDir('tp-dex-regime-', async dir => {
    const f = fixture(dir);
    try {
      f.setPairs([
        pair('ethereum', 4), pair('eth', 4, '0x' + 'Cd'.repeat(20)),
        pair('base', 6), pair('bsc', 100), pair('unknown', 101),
        pair('ethereum', 1, '0x' + '01'.repeat(20)), pair('base', 2, '0x' + '02'.repeat(20)),
        pair('ethereum', 3, '0x' + '03'.repeat(20)), pair('base', 5, '0x' + '05'.repeat(20)),
        pair('base', 200, ''), pair('base', 0.5),
      ]);
      const eth = await f.client.fetchDexScreenerBatch([binding(1), binding(1, '0x' + 'AB'.repeat(20))]);
      assert.deepEqual([...eth.byAddress.keys()], [`1:${addr}`]);
      assert.equal(eth.byAddress.get(`1:${addr}`)?.pools.length, 3);
      f.bind(1);
      await f.feed.pollOnce();
      assert.equal(f.view().dex?.liquidityUsd, 8_000);
      assert.equal(f.view().token.fdvUsd, 400_000);
      f.bind(1, 8453, 1);
      assert.equal(f.view().dex, null, '绑定变化立即隔离旧合计');
      assert.equal(f.view().token.fdvUsd, null);
      const state = await f.feed.pollOnce(undefined, { forceSlow: true });
      const { dex, valuation } = f.view();
      assert.ok(dex);
      assert.deepEqual(dex.pools.map(p => p.liquidityUsd), [6_000, 5_000, 4_000, 3_000, 2_000]);
      assert.deepEqual(dex.pools.filter(p => p.pairAddress === pool).map(p => p.chainId), [8453, 1]);
      assert.ok(dex.pools.every(p => p.tokenAddress === addr));
      assert.equal(dex.liquidityUsd, 20_000);
      assert.deepEqual([dex.volumeM5, dex.volumeH1, dex.volumeH6, dex.volumeH24], [20, 200, 1_200, 4_800]);
      assert.deepEqual([dex.buysM5, dex.sellsM5, dex.buysH1, dex.sellsH1, dex.buysH24, dex.sellsH24], [5, 20, 20, 5, 400, 10]);
      assert.equal(state.watchlist[0].dexSellShareH1, 0.2);
      assert.equal(state.watchlist[0].fdvUsd, 600_000);
      assert.equal(state.watchlist[0].tvlFdvRatio, 0.1);
      assert.match(valuation.latest?.source ?? '', /DexScreener Base/);
      assert.deepEqual(valuation.latest?.fdvPool, { chainId: 8453, tokenAddress: addr, pairAddress: pool, sampledAt: start });
      assert.ok(f.urls.every(url => url.endsWith('/tokens/' + addr)), '同址跨链共用请求');
      f.bind(56);
      await f.feed.pollOnce();
      assert.equal(f.view().dex?.liquidityUsd, 100_000);
      assert.equal(f.view().token.fdvUsd, 10_000_000);
    } finally { f.feed.close(); }
  });
});

test('DEX 不能把缺买笔数当作全卖出证据，实测零可用，双边零时占比未知', async () => {
  await withTempDir('tp-dex-regime-', async dir => {
    const f = fixture(dir);
    try {
      f.bind(1);
      // 高位已有解锁压力，再加一条 DEX 支持证据就会进入派发预警。
      f.store.upsertPerpBars([1, 2, 3, 4].map(n => ({
        tokenId: 'abc', exchange: 'binance', interval: '1h' as const,
        bucketTs: start - 120_000 - (4 - n) * 3_600_000,
        closePrice: n, oiCoin: 100, oiUsd: n * 100, volumeUsd: 100, fundingRate8h: null,
      })));
      f.feed.saveUnlockEvent({
        tokenId: 'abc', unlockAt: start + 86_400_000, amountTokens: 123, pctCirculating: 2,
        category: 'airdrop', recipientAddress: null, note: '',
      });
      const p = pair('ethereum', 4);
      const withH1 = (h1: unknown) => ({ ...p, txns: { ...p.txns, h1 } });
      f.setPairs([withH1({ sells: 10 })]);
      const missing = await f.feed.pollOnce();
      assert.match(missing.sources.find(s => s.key === 'dexscreener')?.error ?? '', /txns\.h1\.buys/);
      assert.equal(missing.watchlist[0].dexSellShareH1, null);
      assert.notEqual(missing.watchlist[0].candidateRegime, 'distribution_warning');
      assert.ok(!missing.watchlist[0].evidences.some(e => e.id === 'dex-dist-dex-sell'));
      assert.equal(f.view().dex, null);

      f.setPairs([withH1({ buys: 0, sells: 10 })]);
      const selling = await f.feed.pollOnce();
      assert.equal(selling.watchlist[0].dexSellShareH1, 1);
      assert.equal(selling.watchlist[0].candidateRegime, 'distribution_warning');
      assert.ok(selling.watchlist[0].evidences.some(e => e.id === 'dex-dist-dex-sell'));
      f.setPairs([withH1({ buys: 8, sells: 0 })]);
      await f.feed.pollOnce();
      assert.equal(f.view().dex?.sellShareH1, 0);
      assert.equal(f.view().dex?.buySellRatioH1, null);
      f.setPairs([withH1({ buys: 0, sells: 0 })]);
      await f.feed.pollOnce();
      assert.equal(f.view().dex?.sellShareH1, null);
      assert.equal(f.view().dex?.buysH1, 0);
    } finally { f.feed.close(); }
  });
});

test('DEX 多池中任何一池缺数或计数非法时不写半批合计，不延长旧快照时效', async () => {
  await withTempDir('tp-dex-regime-', async dir => {
    const f = fixture(dir);
    try {
      f.bind(1, 8453);
      const base = pair('base', 6);
      f.setPairs([pair('ethereum', 4), base]);
      await f.feed.pollOnce();
      f.advance(60_000);
      for (const bad of [
        { ...base, txns: { ...base.txns, h1: { buys: 2 } } },
        { ...base, txns: { ...base.txns, m5: { buys: -1, sells: 10 } } },
        { ...base, txns: { ...base.txns, h24: { buys: 10, sells: 2.5 } } },
        { ...base, txns: { ...base.txns, h1: { buys: 'bad', sells: 10 } } },
        { ...base, volume: { ...base.volume, h1: null } },
      ]) {
        f.setPairs([pair('ethereum', 20), bad]);
        const state = await f.feed.pollOnce();
        assert.equal(state.sources.find(s => s.key === 'dexscreener')?.degraded, true);
        assert.equal(f.view().dex?.liquidityUsd, 10_000);
        assert.equal(f.view().dex?.sampledAt, start);
      }
      f.advance(4 * 60_000 + 1);
      assert.equal(f.view().dex, null);
      assert.equal(f.view().token.dexSellShareH1, null);
    } finally { f.feed.close(); }
  });
});

test('DEX 分包失败不刷新旧时间，重启保留源时刻，过期或空应答撤除卖笔占比与 FDV 回退', async () => {
  await withTempDir('tp-dex-regime-', async dir => {
    let f = fixture(dir);
    try {
      f.bind(1);
      f.setPairs([pair('ethereum', 4)]);
      await f.feed.pollOnce();
      f.feed.close();
      f = fixture(dir);
      f.advance(2 * 60_000);
      f.setPairs([pair('ethereum', 40)], true);
      await f.feed.pollOnce();
      assert.equal(f.view().dex?.sampledAt, start);
      assert.equal(f.view().token.fdvUsd, 400_000);
      f.advance(3 * 60_000 + 1);
      assert.equal(f.view().dex, null);
      assert.equal(f.view().token.fdvUsd, null);
      assert.equal(f.view().token.dexSellShareH1, null);
      assert.equal(f.view().token.tvlFdvRatio, null);
      f.setPairs([pair('ethereum', 7)]);
      await f.feed.pollOnce();
      assert.equal(f.view().token.fdvUsd, 700_000);
      f.setPairs([]);
      await f.feed.pollOnce();
      assert.equal(f.view().dex, null);
      assert.equal(f.view().token.fdvUsd, null);
    } finally { f.feed.close(); }
  });
});

test('升级旧库时不把缺少链合约口径的 DEX 与 FDV 估算重新用于研判', async () => {
  await withTempDir('tp-dex-regime-', async dir => {
    let f = fixture(dir);
    try {
      f.bind(1);
      f.setPairs([pair('ethereum', 4)]);
      await f.feed.pollOnce();
      f.feed.close();
      // v0.287.0 的 ON CONFLICT 只更新它认识的列，同桶覆盖后新版的 binding_key 与 sampled_at 仍在。
      const rolledBack = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
      try {
        rolledBack.exec(`UPDATE dex_samples SET pools_json = json_remove(pools_json, '$[0].tokenAddress');
          UPDATE valuation_samples SET fdv_usd = 99999, source = 'DefiLlama+FDV推算';`);
      } finally { rolledBack.close(); }
      f = fixture(dir);
      assert.equal(f.view().dex, null);
      assert.equal(f.view().token.fdvUsd, null);
      f.feed.close();
      const db = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
      try {
        db.exec(`ALTER TABLE dex_samples DROP COLUMN binding_key;
          ALTER TABLE dex_samples DROP COLUMN sampled_at;
          ALTER TABLE valuation_samples DROP COLUMN binding_key;
          ALTER TABLE valuation_samples DROP COLUMN sampled_at;`);
      } finally { db.close(); }
      f = fixture(dir);
      assert.equal(f.view().dex, null);
      assert.equal(f.view().token.fdvUsd, null);
      f.setPairs([pair('ethereum', 3)]);
      await f.feed.pollOnce();
      assert.equal(f.view().token.fdvUsd, 300_000);
    } finally { f.feed.close(); }
  });
});
