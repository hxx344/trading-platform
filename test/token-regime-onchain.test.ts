import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTokenRegimeClients, type TokenRegimeClients, type OnchainTransferScanOutput } from '../src/token-regime/clients.ts';
import { BUILTIN_CEX_SEEDS, ERC20_TRANSFER_TOPIC, TOKEN_REGIME_DB_FILE } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { createTokenRegimeStore, type TokenRegimeStore } from '../src/token-regime/store.ts';
import type { OnchainTransferRecord, TokenChainBinding } from '../src/token-regime/types.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const HOUR = 3_600_000;
const T = Date.UTC(2026, 11, 15, 10);
const address = '0x' + '12'.repeat(20);
const user = '0x' + '34'.repeat(20);
const hot = BUILTIN_CEX_SEEDS[0]!.address;
const binding: TokenChainBinding = { chainId: 1, tokenAddress: address, decimals: 0, blockscoutBaseUrl: null };
const token = { id: 'cap', symbol: 'CAP', chains: [binding] };
const hex = (n: number) => '0x' + n.toString(16);
const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const topic = (a: string) => '0x' + a.slice(2).padStart(64, '0');

function offline(scan: TokenRegimeClients['scanErc20Transfers'], now = () => T, price: number | null = 1): TokenRegimeClients {
  return {
    async fetchBulkPerpMarkets() {
      return {
        rows: [{
          exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', price, change24hPct: null,
          fundingRate8h: null, fundingAnnualizedPct: null, oiCoin: 1000, oiUsd: null, volume24hUsd: null, updatedAt: now(),
        }],
        venueStatus: {},
      };
    },
    async fetchBinanceOpenInterestBatch() { return new Map(); },
    async fetchTokenPerpHistory() { return []; },
    scanErc20Transfers: scan,
    async fetchHolders() {
      return { ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null };
    },
    async fetchDexScreenerBatch() { return { byAddress: new Map(), error: null }; },
    async fetchLlamaValuation() { return { ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }; },
    async searchCandidates() { throw new Error('unexpected search'); },
    getCooldownSnapshot: () => ({}),
    close: async () => {},
  };
}

function chainFixture() {
  const state = {
    tip: 1250, failAt: -1, maxSpan: Infinity, fork: false, forkAfterRead: -1, invalidHeader: false, badLog: false,
    moveOnFork: false,
    spans: [] as Array<[number, number]>, marketReads: 0,
  };
  const when = (block: number) => T - (1250 - block) * 12_000;
  const blockHash = (block: number) => hash(block + (state.fork && block >= (state.moveOnFork ? 1240 : 1249) ? 100_000 : 0));
  const newClient = () => {
    const rpc = createTokenRegimeClients({
      now: () => when(state.tip),
      rpcUrls: { 1: ['https://fixture.invalid'] },
      fetchImpl: async (_url, init) => {
        const { method, params } = JSON.parse(String(init?.body));
        const ok = (result: unknown) => Response.json({ id: 1, jsonrpc: '2.0', result });
        if (method === 'eth_blockNumber') return ok(hex(state.tip));
        if (method === 'eth_getBlockByNumber') {
          const block = Number(params[0]);
          const response = ok({ number: params[0], hash: blockHash(block), timestamp: state.invalidHeader ? '0x0' : hex(when(block) / 1000) });
          if (block === state.forkAfterRead) state.fork = true;
          return response;
        }
        assert.equal(method, 'eth_getLogs');
        const lo = Number(params[0].fromBlock);
        const hi = Number(params[0].toBlock);
        state.spans.push([lo, hi]);
        if (lo === state.failAt || hi - lo + 1 > state.maxSpan) return ok(null);
        if (state.badLog) return ok([{ address, topics: [] }]);
        const moved = state.fork && state.moveOnFork;
        return ok([1001, 1118, 1236, moved ? 1240 : 1249].filter(b => lo <= b && b <= hi).map(block => ({
          address, topics: [ERC20_TRANSFER_TOPIC, topic(user), topic(hot)], data: hex(60_000),
          transactionHash: moved && block === 1240 ? hash(1249) : blockHash(block), logIndex: '0x0', blockNumber: hex(block), blockHash: blockHash(block),
        })));
      },
    });
    const clients = offline(rpc.scanErc20Transfers, () => when(state.tip));
    const bulk = clients.fetchBulkPerpMarkets;
    clients.fetchBulkPerpMarkets = signal => { state.marketReads++; return bulk(signal); };
    return clients;
  };
  return { state, when, newClient };
}

test('1000 → 1250 只限制终点；部分失败、重启、重叠、轻重组与流水写入失败不漏重', async () => {
  await withTempDir('regime-scan-', async dir => {
    const { state, newClient, when } = chainFixture();
    let store = createTokenRegimeStore({ dir });
    store.saveWatchedToken(token, T);
    store.upsertOnchainCursor({
      chainId: 1, tokenAddress: address, lastBlock: 1000, lastBlockHash: hash(1000), lastScanAt: when(1000), lastError: null,
    });
    const open = () => createTokenRegimeFeed({ store, clients: newClient(), now: () => when(state.tip) });
    let feed = open();
    const cursor = () => store.getOnchainCursor(1, address)!;
    try {
      state.failAt = 1039;
      await feed.pollOnce();
      assert.equal(cursor().lastBlock, 1000);
      assert.ok(cursor().lastError);
      assert.equal(cursor().lastScanAt, when(1000));
      assert.equal(store.queryOnchainTransfers('cap', 0).length, 0);
      state.failAt = -1;
      state.spans.length = 0;
      const first = await feed.pollOnce();
      assert.equal(first.sources.find(s => s.key === 'onchain')?.ok, false);
      assert.equal(first.watchlist[0]!.cexNetInflow24hUsd, null);
      assert.equal(cursor().lastBlock, 1038, '失败后缩为单个 40 块分片');
      assert.equal(cursor().coveredFrom, when(999), '旧库不能凭上次轮询时刻补齐覆盖');
      assert.equal(cursor().truncated, true);
      feed.close();
      store = createTokenRegimeStore({ dir });
      feed = open();
      await feed.pollOnce();
      assert.equal(cursor().lastBlock, 1156);
      await feed.pollOnce();
      assert.equal(cursor().truncated, false);
      assert.equal(cursor().lastBlock, 1250);
      assert.equal(cursor().coveredTo, T);
      assert.deepEqual(state.spans, [[999, 1038], [1037, 1076], [1077, 1116], [1117, 1156], [1155, 1194], [1195, 1234], [1235, 1250]]);
      assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(t => t.timestamp), [1249, 1236, 1118, 1001].map(when));
      state.fork = true;
      state.tip = 1251;
      const db = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
      try {
        db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON onchain_transfers BEGIN SELECT RAISE(ABORT,'disk full'); END");
        await feed.pollOnce();
        assert.equal(cursor().lastBlock, 1250);
        assert.match(cursor().lastError!, /disk full/);
        assert.equal(store.queryOnchainTransfers('cap', 0)[0]!.txHash, hash(1249), '回滚删除的孤块和游标');
        db.exec('DROP TRIGGER fail_insert');
      } finally { db.close(); }
      await feed.pollOnce();
      assert.equal(cursor().lastBlock, 1251);
      assert.equal(cursor().lastError, null);
      assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(t => t.txHash), [101249, 1236, 1118, 1001].map(hash));
      for (const fault of ['invalidHeader', 'badLog'] as const) {
        state[fault] = true;
        state.tip++;
        await feed.pollOnce();
        assert.equal(cursor().lastBlock, 1251);
        assert.ok(cursor().lastError);
        state[fault] = false;
      }
    } finally { feed.close(); }
  });
});

test('持续拒绝大分片的节点，重启后从原游标缩至 10 块、3 块，保留重叠并分片追上', async () => {
  await withTempDir('regime-retry-', async dir => {
    const { state, newClient, when } = chainFixture();
    state.maxSpan = 3;
    let store = createTokenRegimeStore({ dir });
    const open = () => createTokenRegimeFeed({ store, clients: newClient(), now: () => T });
    let feed = open();
    try {
      feed.saveWatchedToken(token);
      store.upsertOnchainCursor({
        chainId: 1, tokenAddress: address, lastBlock: 1246, lastBlockHash: hash(1246), lastScanAt: when(1246), lastError: null,
      });
      state.tip = 1300;
      for (let i = 0; i < 3; i++) {
        await feed.pollOnce();
        assert.equal(store.getOnchainCursor(1, address)?.lastBlock, 1246);
      }
      feed.close();
      store = createTokenRegimeStore({ dir });
      feed = open();
      state.tip = 1250;
      for (const last of [1247, 1250]) {
        await feed.pollOnce();
        assert.equal(store.getOnchainCursor(1, address)?.lastBlock, last);
      }
      assert.deepEqual(state.spans, [[1245, 1284], [1245, 1284], [1245, 1254], [1245, 1247], [1246, 1248], [1249, 1250]]);
      assert.equal(store.getOnchainCursor(1, address)?.truncated, false);
      assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(t => t.txHash), [hash(1249)]);
      state.moveOnFork = true;
      state.fork = true;
      for (let i = 0; i < 4; i++) await feed.pollOnce();
      assert.equal(store.getOnchainCursor(1, address)?.lastBlock, 1241, '轻重组先重扫 1239–1241');
      assert.deepEqual(feed.detailView('cap', '24h', '1h').onchain.transfers.map(t => t.blockNumber), [1240]);
      for (let i = 0; i < 2; i++) await feed.pollOnce();
      assert.equal(store.getOnchainCursor(1, address)?.lastBlock, 1250);
      assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(t => [t.txHash, t.blockNumber]), [[hash(1249), 1240]]);
    } finally { feed.close(); }
  });
});

for (const maxSpan of [Infinity, 10]) {
  test(`节点恢复后在增长的链头下重新扩容，失败不越过日志且每轮最多三片（单片上限 ${maxSpan}）`, async t => {
    const { state, newClient, when } = chainFixture();
    const store = createTokenRegimeStore();
    const feed = createTokenRegimeFeed({ store, clients: newClient(), now: () => when(state.tip) });
    t.after(() => feed.close());
    feed.saveWatchedToken(token);
    store.upsertOnchainCursor({
      chainId: 1, tokenAddress: address, lastBlock: 1000, lastBlockHash: hash(1000), lastScanAt: when(1000), lastError: null,
    });
    state.maxSpan = maxSpan === 10 ? 10 : 3;
    let last = 1000;
    for (let i = 0; i < 60; i++) {
      if (i === 4) state.maxSpan = maxSpan;
      state.tip += 5;
      state.spans.length = 0;
      await feed.pollOnce();
      const cur = store.getOnchainCursor(1, address)!;
      assert.ok(state.spans.length >= 1 && state.spans.length <= 3);
      let next = last - 1;
      for (const [from, through] of state.spans) {
        assert.equal(from, next);
        assert.ok(through >= from && through - from < 40);
        next = through + 1;
      }
      if (state.spans.some(([from, to]) => to - from + 1 > state.maxSpan)) {
        assert.equal(cur.lastBlock, last);
        assert.ok(cur.lastError);
      } else {
        assert.equal(cur.lastError, null);
        assert.equal(cur.lastBlock, next - 1);
        assert.ok(cur.lastBlock > last);
        last = cur.lastBlock;
        if (!cur.truncated) break;
      }
    }
    assert.equal(last, state.tip);
    assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(t => t.blockNumber), [1249, 1236, 1118, 1001]);
  });
}

test('校验游标后、读取本轮终点前发生重组，不越过孤块并在下轮替换', async t => {
  const { state, newClient, when } = chainFixture();
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients: newClient(), now: () => when(state.tip) });
  t.after(() => feed.close());
  feed.saveWatchedToken(token);
  completeCursor(store);
  store.upsertOnchainCursor({ ...store.getOnchainCursor(1, address)!, lastBlock: 1250, lastBlockHash: hash(1250) });
  store.insertOnchainTransfers([{ ...transfer(1249, 'cex_inflow', when(1249), 1), blockNumber: 1249 }]);
  state.tip = 1251;
  state.forkAfterRead = 1250;
  const first = await feed.pollOnce();
  assert.equal(store.getOnchainCursor(1, address)!.lastBlock, 1250);
  assert.equal(first.watchlist[0]!.cexNetInflow24hUsd, null);
  await feed.pollOnce();
  assert.equal(store.getOnchainCursor(1, address)!.lastBlock, 1251);
  assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(r => r.txHash), [hash(101249)]);
});

test('更换 decimals 后，第二和第三轮补扫应重新按新精度记账', async t => {
  const { newClient } = chainFixture();
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients: newClient(), now: () => T });
  t.after(() => feed.close());
  feed.saveWatchedToken(token);
  for (let i = 0; i < 3; i++) await feed.pollOnce();
  assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(r => r.amountTokens), [60000, 60000, 60000, 60000]);
  store.insertOnchainTransfers([{ ...transfer(900, 'cex_inflow', T - 4_200_000, 60000), blockNumber: 900 }]);
  feed.saveWatchedToken({ ...token, chains: [{ ...binding, decimals: 2 }] });
  const amounts = () => feed.detailView('cap', '24h', '1h').onchain.transfers.map(t => t.amountTokens);
  assert.deepEqual(amounts(), []);
  await feed.pollOnce();
  assert.deepEqual(amounts(), [600]);
  for (let i = 0; i < 2; i++) await feed.pollOnce();
  assert.deepEqual(amounts(), [600, 600, 600, 600]);
  assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(r => r.amountTokens), [600, 600, 600, 600]);
});

test('冷启动固定 300 块起点，失败后重启、暂停、恢复仍从原起点补扫，空闲追块不重抓雷达', async () => {
  await withTempDir('regime-cold-', async dir => {
    const { state, newClient, when } = chainFixture();
    const start = () => createTokenRegimeFeed({ dir, clients: newClient(), now: () => when(state.tip) });
    let feed = start();
    try {
      feed.saveWatchedToken(token);
      state.failAt = 991;
      await feed.pollOnce();
      assert.equal(feed.detailView('cap', '24h', '1h').onchain.cursors[0]!.lastBlock, null);
      await feed.refreshNow({ samplingEnabled: false });
      feed.close();
      state.failAt = -1;
      state.spans.length = 0;
      state.tip += 50;
      feed = start();
      await feed.pollOnce();
      assert.equal(state.spans.length, 0);
      await feed.refreshNow({ samplingEnabled: true });
      let count = 0;
      await feed.loop({ stopped: () => count >= 4, pause: async () => { count++; } });
      assert.equal(state.marketReads, 2);
      assert.equal(state.spans[0]![0], 951);
      assert.equal(state.spans.at(-1)![1], 1300);
      const detail = feed.detailView('cap', '24h', '1h');
      assert.equal(detail.onchain.cursors[0]!.truncated, false);
      assert.equal(detail.token.cexNetInflow24hUsd, null);
      assert.equal(detail.token.cexNetInflow1hUsd, 240_000);
    } finally { feed.close(); }
  });
});

function scanResult(start: number, end = T, lastBlock = 10_000): OnchainTransferScanOutput {
  return {
    ok: true, events: [], firstBlock: lastBlock - 119, firstBlockAt: start, lastBlock, lastBlockAt: end,
    lastBlockHash: hash(lastBlock), truncated: false, reorgDetected: false, error: null, endpointLabel: 'fixture',
  };
}

function transfer(index: number, flowType: OnchainTransferRecord['flowType'], timestamp: number, usdValue: number | null): OnchainTransferRecord {
  return {
    chainId: 1, tokenId: 'cap', tokenAddress: address, txHash: hash(index), logIndex: index, blockNumber: 5000,
    timestamp, fromAddress: flowType === 'cex_inflow' ? user : hot,
    toAddress: flowType === 'cex_outflow' ? user : hot, amountTokens: usdValue ?? 1, usdValue, flowType,
    fromTagType: null, fromLabel: null, toTagType: null, toLabel: null, exchangeName: null,
  };
}

function completeCursor(store: TokenRegimeStore) {
  store.upsertOnchainCursor({
    chainId: 1, tokenId: 'cap', tokenAddress: address, decimals: 0, lastBlock: 10_000, lastBlockHash: hash(10_000),
    firstBlock: 100, coveredFrom: T - 25 * HOUR, coveredTo: T, lastScanAt: T, lastError: null,
  });
}

test('标签与流水重算一起回滚，读取标签失败时不推进游标', async () => {
  await withTempDir('regime-tag-', async dir => {
    const store = createTokenRegimeStore({ dir });
    const feed = createTokenRegimeFeed({ store, clients: offline(async () => scanResult(T - 50_000, T, 10001)), now: () => T });
    feed.saveWatchedToken(token);
    completeCursor(store);
    store.insertOnchainTransfers([transfer(9, 'cex_inflow', T, 8)]);
    const db = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
    const rejectUpdates = "CREATE TRIGGER fail_update BEFORE UPDATE ON onchain_transfers BEGIN SELECT RAISE(ABORT,'disk full'); END";
    const save = () => feed.saveAddressTag({ chainId: 1, address: user, tokenId: null, tagType: 'cex_hot', label: 'CEX', exchangeName: '交易所' });
    try {
      db.exec(rejectUpdates);
      assert.throws(save, /disk full/);
      assert.equal(store.listAddressTags().some(tag => tag.address === user), false);
      assert.equal(feed.stateView().watchlist[0]!.cexNetInflow1hUsd, 8);
      db.exec('DROP TRIGGER fail_update');
      save();
      db.exec(rejectUpdates);
      assert.throws(() => feed.deleteAddressTag(1, user, null), /disk full/);
      assert.ok(store.listAddressTags().some(tag => tag.address === user));
      assert.equal(feed.stateView().watchlist[0]!.cexNetInflow1hUsd, 0);
      db.exec('ALTER TABLE address_tags RENAME TO unavailable');
      await assert.rejects(feed.pollOnce(), { status: 503 });
      assert.equal(store.getOnchainCursor(1, address)?.lastBlock, 10000);
    } finally { db.close(); feed.close(); }
  });
});

test('499 / 500 / 501 / 1502 行，与详情限制分离；同毫秒、内部归集、最早大额、标签重算、重启和查询失败', async () => {
  await withTempDir('regime-flow-', async dir => {
    const sent: string[] = [];
    const open = (store: TokenRegimeStore) => createTokenRegimeFeed({
      store, now: () => T, clients: offline(async () => scanResult(T - 30_000)),
      alertRobotName: 'fixture', alertNotify: text => { sent.push(text); return true; },
    });
    let store = createTokenRegimeStore({ dir });
    let feed = open(store);
    try {
      feed.saveWatchedToken(token);
      completeCursor(store);
      const alert = feed.alertsView();
      feed.saveAlerts({ expectedRevision: alert.revision, config: { ...alert.config, enabled: true } });
      const first = transfer(1, 'cex_inflow', T - HOUR, 200_000);
      assert.equal(store.insertOnchainTransfers([
        first, first, transfer(2, 'cex_outflow', T, 25_000), transfer(3, 'cex_outflow', T - 24 * HOUR, 350_000),
        transfer(4, 'cex_inflow', T - 24 * HOUR - 1, 999_999), transfer(5, 'cex_inflow', T + 1, 999_999),
        { ...transfer(6, 'cex_inflow', T - 180_000, 999_999), blockNumber: 99 },
      ]), 6);
      let n = 2;
      for (const size of [499, 500, 501, 1502]) {
        const batch = Array.from({ length: size - n }, (_, i) => transfer(100 + n + i, 'internal_cex_rebalance', T, 1_000_000));
        assert.equal(store.insertOnchainTransfers(batch), batch.length);
        n = size;
        const detail = feed.detailView('cap', '24h', '1h');
        assert.equal(detail.onchain.transfers.length, 150);
        assert.equal(detail.onchain.internalRebalanceCount24h, size - 2);
        assert.equal(detail.onchain.cexInflow1hUsd, 200_000);
        assert.equal(detail.onchain.cexOutflow1hUsd, 25_000);
        assert.equal(detail.onchain.cexNetInflow1hUsd, 175_000);
        assert.equal(detail.onchain.cexNetInflow24hUsd, -175_000);
      }
      await feed.pollOnce();
      assert.equal(sent.length, 2, '最早一笔的单笔和窗口净额均需告警');
      feed.close();
      store = createTokenRegimeStore({ dir });
      feed = open(store);
      await feed.pollOnce();
      assert.equal(sent.length, 2);
      assert.equal(feed.stateView().watchlist[0]!.cexNetInflow24hUsd, -175_000);
      feed.saveAddressTag({ chainId: 1, address: user, tokenId: 'cap', tagType: 'cex_hot', label: 'CEX', exchangeName: '交易所' });
      assert.equal(feed.detailView('cap', '24h', '1h').onchain.internalRebalanceCount24h, 1503);
      assert.equal(feed.stateView().watchlist[0]!.cexNetInflow24hUsd, 0);
      store.queryOnchainWindow = () => { throw new Error('SQLITE_BUSY'); };
      const failed = await feed.pollOnce();
      assert.equal(failed.watchlist[0]!.cexNetInflow24hUsd, null);
      assert.equal(failed.sources.find(s => s.key === 'onchain')?.ok, false);
      assert.equal(sent.length, 2);
    } finally { feed.close(); }
  });
});

test('首次失败、部分链、窗口不足、空结果、长期过期与恢复均按最慢链时间判断，缺价不视作零', async t => {
  let at = T;
  const store = createTokenRegimeStore();
  const results = new Map<number, OnchainTransferScanOutput>();
  const feed = createTokenRegimeFeed({
    store, now: () => at,
    clients: offline(async ({ chainId }) => {
      const result = results.get(chainId);
      if (!result) throw new Error('RPC timeout');
      return result;
    }, () => at),
  });
  t.after(() => feed.close());
  feed.saveWatchedToken({ ...token, chains: [binding, { ...binding, chainId: 8453 }] });
  store.upsertPerpBars([0.3, 1.05, 1.12, 1].map((price, i) => ({
    tokenId: 'cap', exchange: 'bybit', interval: '1h', bucketTs: T - (3 - i) * HOUR, closePrice: price,
    oiCoin: 1000, oiUsd: 1000 * price, fundingRate8h: null, volumeUsd: null,
  })));
  const assertUnknown = () => {
    const detail = feed.detailView('cap', '24h', '1h');
    assert.equal(detail.token.cexNetInflow24hUsd, null);
    assert.equal(detail.onchain.cexNetInflow24hUsd, null);
    assert.ok(!detail.token.evidences.some(e => e.dimension === 'onchain' && e.stance === 'supporting'));
    assert.equal(feed.stateView().sources.find(s => s.key === 'onchain')?.degraded, true);
  };
  await feed.pollOnce();
  assertUnknown();
  results.set(1, scanResult(T - 25 * HOUR));
  await feed.pollOnce();
  assertUnknown();
  results.set(8453, scanResult(T - 24 * HOUR + 60_000, T - 10_000));
  await feed.pollOnce();
  assertUnknown();
  assert.equal(feed.stateView().watchlist[0]!.cexNetInflow1hUsd, 0);
  at += 120_000;
  results.set(1, scanResult(T - 10_000, at, 10_010));
  results.set(8453, scanResult(T - 20_000, at - 10_000, 10_010));
  const full = (await feed.pollOnce()).watchlist[0]!;
  assert.equal(full.flowCoverage.through, at - 10_000);
  assert.equal(full.cexNetInflow24hUsd, 0);
  assert.equal(full.candidateRegime, 'high_washout');
  assert.ok(full.evidences.some(e => e.id === 'onchain-washout-onchain' && e.measuredAt === at - 10_000));
  at += 6 * 60_000;
  assertUnknown();
  results.delete(1);
  await feed.pollOnce();
  assertUnknown();
  assert.equal(store.getOnchainCursor(1, address)?.lastScanAt, T + 120_000);
  results.set(1, scanResult(at - 30_000, at, 10_040));
  results.set(8453, scanResult(at - 30_000, at, 10_040));
  assert.equal((await feed.pollOnce()).watchlist[0]!.cexNetInflow24hUsd, 0);
  store.insertOnchainTransfers([{ ...transfer(999, 'cex_inflow', at - 10_000, null), blockNumber: 10_039 }]);
  assertUnknown();
  assert.equal(feed.detailView('cap', '24h', '1h').onchain.cexNetInflow1hUsd, null);
});

test('同一窗口超过 400 个大额候选，重启后不会重复通知', async () => {
  await withTempDir('regime-alerts-', async dir => {
    let sent = 0;
    for (let round = 0; round < 2; round++) {
      const store = createTokenRegimeStore({ dir });
      const feed = createTokenRegimeFeed({
        store, clients: offline(async () => scanResult(T - 10_000)), now: () => T,
        alertRobotName: 'mock', alertNotify: () => { sent++; return true; },
      });
      try {
        if (round === 0) {
          feed.saveWatchedToken(token);
          completeCursor(store);
          const { revision, config } = feed.alertsView();
          feed.saveAlerts({ expectedRevision: revision, config: { ...config, enabled: true, cexInflow1hNetMinUsd: null } });
          store.insertOnchainTransfers(Array.from({ length: 501 }, (_, i) => transfer(i, 'cex_inflow', T, 65_000)));
        }
        await feed.pollOnce();
        assert.equal(sent, 501);
      } finally { feed.close(); }
    }
  });
});

test('#203: 持续 3 块限幅下无空闲追块（单轮 44s）经真实 loop() 退避试探收敛，跨重启、静止链头与限幅放宽均正常', async () => {
  await withTempDir('regime-203-', async dir => {
    const { state, newClient, when } = chainFixture();
    state.maxSpan = 3;
    state.tip = 1250;
    let clock = when(state.tip);
    let pollDurationMs = 44_000; // activePollMs=60s -> waitMs=16s < 17s，无法进入 catchUpBetweenPolls

    const open = () => {
      const store = createTokenRegimeStore({ dir });
      const rawClients = newClient();
      const origBulk = rawClients.fetchBulkPerpMarkets;
      rawClients.fetchBulkPerpMarkets = async signal => {
        const res = await origBulk(signal);
        clock += pollDurationMs;
        return res;
      };
      const feed = createTokenRegimeFeed({
        store,
        clients: rawClients,
        now: () => clock,
        activePollMs: 60_000,
        idlePollMs: 60_000,
        activeViewerTtlMs: 120_000,
      });
      return { store, feed };
    };

    let { store, feed } = open();
    try {
      feed.saveWatchedToken(token);
      store.upsertOnchainCursor({
        chainId: 1,
        tokenAddress: address,
        lastBlock: 1200,
        lastBlockHash: hash(1200),
        lastScanAt: when(1200),
        lastError: null,
      });

      let last = 1200;
      let rounds = 0;
      let probeFailures = 0;
      let caughtUpAtRound = -1;
      let sawUnknownWhileBehind = false;
      const pauseDurations: number[] = [];

      // 1. 真实 feed.loop() 驱动：每轮耗时 44s（waitMs=16s < 17s，不触发空闲追块），每轮链头 +5 块，maxSpan=3
      await feed.loop({
        stopped: () => caughtUpAtRound >= 0 || rounds >= 80,
        pause: async ms => {
          pauseDurations.push(ms);
          clock += ms;
          state.tip += 5;
          rounds++;
          const cur = store.getOnchainCursor(1, address)!;
          if (cur.lastError) probeFailures++;
          assert.ok(state.spans.length >= 1 && state.spans.length <= 3, `单轮分片不得超 3：${state.spans.length}`);
          let next = last - 1;
          for (const [lo, hi] of state.spans) {
            assert.equal(lo, next, '扫描区间必须连续且保留重叠');
            next = hi + 1;
          }
          if (!cur.lastError) {
            assert.equal(cur.lastBlock, next - 1);
            assert.ok(cur.lastBlock! > last);
            last = cur.lastBlock!;
          } else {
            assert.equal(cur.lastBlock, last, '失败不得越过未扫区块');
          }
          if (cur.truncated) {
            const view = feed.detailView('cap', '24h', '1h', { touch: true });
            assert.equal(view.token.cexNetInflow24hUsd, null);
            sawUnknownWhileBehind = true;
          } else if (!cur.lastError && cur.lastBlock === state.tip - 5) {
            caughtUpAtRound = rounds;
          }
          state.spans.length = 0;
        },
      });
      assert.ok(pauseDurations.every(ms => ms <= 16_000), '本场景须确保始终未触发 17s 空闲追块');
      assert.ok(caughtUpAtRound > 0 && caughtUpAtRound < 75, `持续 3 块限幅应收敛追上链头，实际 rounds=${rounds}`);
      assert.ok(sawUnknownWhileBehind, '追块未追平时流量必须保持未知');
      assert.ok(probeFailures <= 8, `探测失败次数须受退避收敛，实际 ${probeFailures}`);
      assert.deepEqual(store.queryOnchainTransfers('cap', 0).map(tr => tr.blockNumber), [1249, 1236]);

      // 2. 强制触发一次向上探测失败并立即重启：重启后保持已验证 9 块上限与退避计数，不回退到 3 块
      state.tip = last;
      store.upsertOnchainCursor({
        ...store.getOnchainCursor(1, address)!,
        retryBlocks: 10,
        retryProbeWait: -1,
        retryProbeBackoff: 8,
      });
      state.tip += 5;
      state.spans.length = 0;
      await feed.pollOnce();
      const afterProbeFail = store.getOnchainCursor(1, address)!;
      assert.ok(afterProbeFail.lastError);
      assert.equal(afterProbeFail.retryBlocks, 9, '向上探测失败必须直接回退到 9 块上限而非 3 块');
      assert.equal(afterProbeFail.retryProbeBackoff, 16);
      assert.equal(afterProbeFail.retryProbeWait, 16);

      feed.close();
      ({ store, feed } = open());
      const afterRestart = store.getOnchainCursor(1, address)!;
      assert.equal(afterRestart.retryBlocks, 9);
      assert.equal(afterRestart.retryProbeWait, 16);
      assert.equal(afterRestart.retryProbeBackoff, 16);

      // 重启后下一轮立即按 9 块（3×3）追平，不报错
      state.spans.length = 0;
      await feed.pollOnce();
      const afterRecover = store.getOnchainCursor(1, address)!;
      assert.equal(afterRecover.lastError, null);
      assert.equal(afterRecover.lastBlock, state.tip);
      assert.equal(afterRecover.truncated, false);
      assert.equal(afterRecover.retryBlocks, 9, '追上链头后保留 9 块上限，避免持续 3 块限幅节点立即再次失败');

      // 3. 静止链头 20 轮：不误升档、零失败
      for (let i = 0; i < 20; i++) {
        state.spans.length = 0;
        await feed.pollOnce();
        const cur = store.getOnchainCursor(1, address)!;
        assert.equal(cur.lastError, null);
        assert.equal(cur.retryBlocks, 9);
        assert.equal(cur.retryProbeBackoff, 16);
      }

      // 4. 节点放宽限幅到 10 块后，随真实出块耗尽退避并成功探测升级；放宽到 Infinity 后恢复 40/120 块预算
      state.maxSpan = 10;
      let reachedTenTier = false;
      for (let i = 0; i < 25; i++) {
        state.tip += 5;
        state.spans.length = 0;
        await feed.pollOnce();
        const cur = store.getOnchainCursor(1, address)!;
        assert.equal(cur.lastError, null);
        if (state.spans.some(([lo, hi]) => hi - lo + 1 > 3)) {
          reachedTenTier = true;
          assert.equal(cur.retryProbeBackoff, null);
          break;
        }
      }
      assert.ok(reachedTenTier, '节点放宽至 10 块后必须通过真实大跨度探测解除 3 块退避');

      state.maxSpan = Infinity;
      state.tip += 100;
      state.spans.length = 0;
      await feed.pollOnce();
      assert.ok(state.spans.some(([lo, hi]) => hi - lo + 1 >= 40), '解除退避后应恢复 40 块单片与 120 块预算');
      assert.equal(store.getOnchainCursor(1, address)!.retryBlocks, null);

      // 5. 空闲时间充足（pollDurationMs=1s -> waitMs=59s >= 17s）：真实 loop() 启用空闲追块加速收敛且不重抓雷达
      state.maxSpan = 3;
      pollDurationMs = 1_000;
      const readsBeforeIdle = state.marketReads;
      state.tip += 40;
      let idleCaught = false;
      let idlePauses = 0;
      let sawIdleCatchupPause = false;
      await feed.loop({
        stopped: () => idleCaught || idlePauses >= 20,
        pause: async ms => {
          idlePauses++;
          if (ms === 15_000) sawIdleCatchupPause = true;
          clock += ms;
          const cur = store.getOnchainCursor(1, address)!;
          if (!cur.truncated && !cur.lastError && cur.lastBlock === state.tip) idleCaught = true;
        },
      });
      assert.ok(sawIdleCatchupPause, '空闲窗口充足时应进入 15s 空闲追块');
      assert.ok(idleCaught, '空闲窗口充足时 loop() 应通过空闲追块快速收敛');
      assert.ok(state.marketReads - readsBeforeIdle <= 6, '空闲追块不应按步重抓全市场雷达');
    } finally {
      feed.close();
    }
  });
});
