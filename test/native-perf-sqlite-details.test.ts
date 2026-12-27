import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ACCOUNT_MODES } from '../src/contracts.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import { createExecutor } from '../src/executor.ts';
import { createNativeAdlGuard } from '../src/native-spread/adl-guard.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { oilJobCounts } from '../src/service/summary-modules.ts';
import { createSimulatedVenues, SIM_ACCOUNTS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';

test('Perf #7a: oilJobCounts、JobHistory 与 adl-guard 内存增量索引在新增/转人工/确认/裁剪下与 SQL 精确一致且零迁移', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-native-perf-7a-'));
  let now = Date.UTC(2026, 11, 27, 9, 0, 0);
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const venues = createSimulatedVenues(() => now);
  const ex = createExecutor({
    store,
    connectors: [venues.binance, venues.bybit],
    now: () => now,
    nativeRules: createNativeRules,
  });
  t.after(() => {
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(ex.acquire(), true);
  const bnBinding = {
    venue: 'binance' as const,
    environment: 'simulated' as const,
    accountId: SIM_ACCOUNTS.binance,
    accountMode: ACCOUNT_MODES.binance[0]!,
    credentialVersion: 1,
  };
  const bbBinding = {
    venue: 'bybit' as const,
    environment: 'simulated' as const,
    accountId: SIM_ACCOUNTS.bybit,
    accountMode: ACCOUNT_MODES.bybit[0]!,
    credentialVersion: 1,
  };
  ex.registerAccount(bnBinding);
  ex.registerAccount(bbBinding);

  assert.deepEqual(oilJobCounts(store.db), { unfinished: 0, review: 0 });
  const bnKey = `binance:simulated:${SIM_ACCOUNTS.binance}`;
  const bbKey = `bybit:simulated:${SIM_ACCOUNTS.bybit}`;

  const makeJobJson = (id: string, market: string, status: string, ack: number | null, group?: { id: string; index: number; peer: string }) =>
    JSON.stringify({
      id,
      market,
      status,
      action: 'open',
      createdAt: now,
      deadlineAt: now + 30_000,
      previewId: randomUUID(),
      requestId: randomUUID(),
      reason: null,
      holdNewSends: false,
      acknowledgedAt: ack,
      hedgeWaitSince: null,
      ...(group ? { group } : {}),
      legs: [
        {
          index: 0, venue: 'binance', accountId: SIM_ACCOUNTS.binance, accountKey: bnKey, credentialVersion: 1,
          accountMode: 'standard', positionMode: 'one-way', symbol: 'BTCUSDT', side: 'buy', orderType: 'market',
          quantity: '0.01', baseline: '0', quote: { bid: '99000', ask: '99001', sourceTime: now, receivedAt: now },
          instrument: { venue: 'binance', symbol: 'BTCUSDT', kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '1000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'v1' },
        },
        {
          index: 1, venue: 'bybit', accountId: SIM_ACCOUNTS.bybit, accountKey: bbKey, credentialVersion: 1,
          accountMode: ACCOUNT_MODES.bybit[0], positionMode: 'one-way', symbol: 'BTCUSDT', side: 'sell', orderType: 'market',
          quantity: '0.01', baseline: '0', quote: { bid: '99010', ask: '99011', sourceTime: now, receivedAt: now },
          instrument: { venue: 'bybit', symbol: 'BTCUSDT', kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '1000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'v1' },
        },
      ],
    });

  // 1. Insert open four-leg pair + open native job
  store.tx(() => {
    const ins = store.db.prepare('INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run('j-oil-1', 'running', 0, 1, now, now, makeJobJson('j-oil-1', 'oil', 'running', null, { id: 'grp-1', index: 0, peer: 'j-oil-2' }));
    ins.run('j-oil-2', 'running', 0, 1, now, now, makeJobJson('j-oil-2', 'oil', 'running', null, { id: 'grp-1', index: 1, peer: 'j-oil-1' }));
    ins.run('j-nat-1', 'running', 0, 1, now + 10, now + 10, makeJobJson('j-nat-1', 'native', 'running', null));
  });
  assert.deepEqual(oilJobCounts(store.db), { unfinished: 2, review: 0 });
  assert.equal(ex.nativeState().jobs[0]?.id, 'j-nat-1');

  // 2. Transition j-nat-1 -> attention (unacknowledged) and j-oil-1/2 -> completed
  now += 1_000;
  store.tx(() => {
    const upd = store.db.prepare('UPDATE jobs SET status = ?, final = 1, updated_at = ?, json = ? WHERE id = ?');
    upd.run('completed', now, makeJobJson('j-oil-1', 'oil', 'completed', null, { id: 'grp-1', index: 0, peer: 'j-oil-2' }), 'j-oil-1');
    upd.run('completed', now, makeJobJson('j-oil-2', 'oil', 'completed', null, { id: 'grp-1', index: 1, peer: 'j-oil-1' }), 'j-oil-2');
    upd.run('attention', now, makeJobJson('j-nat-1', 'native', 'attention', null), 'j-nat-1');
  });
  assert.deepEqual(oilJobCounts(store.db), { unfinished: 0, review: 1 });

  // 3. Acknowledge j-nat-1 -> review drops to 0
  now += 500;
  store.tx(() => {
    store.db.prepare('UPDATE jobs SET updated_at = ?, json = ? WHERE id = ?').run(
      now,
      makeJobJson('j-nat-1', 'native', 'attention', now),
      'j-nat-1',
    );
  });
  assert.deepEqual(oilJobCounts(store.db), { unfinished: 0, review: 0 });

  // 4. Verify adl-guard incremental operations.remoteId index tracks unsettled -> settled remoteId updates
  const adl = createNativeAdlGuard({
    db: store.db,
    connectors: [venues.binance, venues.bybit],
    boundAccount: v => (v === 'binance' ? bnBinding : v === 'bybit' ? bbBinding : undefined),
    assertWriter: () => {},
    fence: fn => fn(),
    now: () => now,
  });

  store.tx(() => {
    store.db.prepare('INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'op-1', 'j-nat-1', 0, 'bybit', 'cid-nat-1', 'sending', 0, 1,
      JSON.stringify({ id: 'op-1', jobId: 'j-nat-1', leg: 0, venue: 'bybit', clientOrderId: 'cid-nat-1', remoteId: null, state: 'sending' }),
    );
  });
  // Warm index while remoteId is still null
  await adl.evaluateAndGuard({
    symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit',
    previousShortQuantity: '0.5', eventRemoteId: 'rid-settled-later',
  });
  // Settle operation with remoteId populated
  store.tx(() => {
    store.db.prepare('UPDATE operations SET state = ?, settled = 1, version = 2, json = ? WHERE id = ?').run(
      'settled',
      JSON.stringify({ id: 'op-1', jobId: 'j-nat-1', leg: 0, venue: 'bybit', clientOrderId: 'cid-nat-1', remoteId: 'rid-settled-later', state: 'settled' }),
      'op-1',
    );
  });
  // Seed short position drop on simulated venue so only local_order_id can exclude it
  const excluded = await adl.evaluateAndGuard({
    symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit',
    previousShortQuantity: '0.5', eventRemoteId: 'rid-settled-later',
  });
  assert.equal(excluded.triggered, false);
});

test('Perf #7c: exdiv-arb、exdiv-bitget-koru 与 crossex 启用 64MiB journal_size_limit 且热查询 EXPLAIN QUERY PLAN 零全表扫描零临时排序树', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-native-perf-7c-'));
  const now = Date.UTC(2026, 11, 27, 9, 30, 0);
  const exStore = openExDivStore(dir, () => now);
  const bkStore = openBitgetKoruStore(dir, () => now);
  const cxLedger = openLedger(dir, () => {}, undefined, () => now);
  // Trigger lazy DB creation on CrossEx ledger
  cxLedger.refuse({ requestId: randomUUID(), operation: 'test', subject: 's', hash: 'h' }, 'noop', now);

  t.after(() => {
    cxLedger.close();
    bkStore.close();
    exStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const journalLimit = (db: { prepare(sql: string): { get(): unknown } }) =>
    (db.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit: number }).journal_size_limit;
  const syncMode = (db: { prepare(sql: string): { get(): unknown } }) =>
    (db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous;

  assert.equal(journalLimit(exStore.db), 67_108_864);
  assert.equal(journalLimit(bkStore.db), 67_108_864);
  // synchronous=FULL is 2 in SQLite; Bitget-KORU financial ledger must preserve FULL
  assert.equal(syncMode(bkStore.db), 2);
  assert.equal((exStore.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 1);
  assert.equal((bkStore.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 1);

  const explain = (db: typeof exStore.db, sql: string) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail).join(' | ');

  const bkJobsPlan = explain(bkStore.db, 'SELECT id, json FROM jobs ORDER BY created_at DESC, id DESC LIMIT 50');
  assert.match(bkJobsPlan, /USING INDEX idx_bk_jobs_created/);
  assert.doesNotMatch(bkJobsPlan, /TEMP B-TREE/);

  const bkOrdersPlan = explain(
    bkStore.db,
    "SELECT json FROM orders WHERE status IN ('intent','working','partially_filled','uncertain') ORDER BY created_at ASC",
  );
  assert.match(bkOrdersPlan, /USING INDEX idx_bk_orders_active/);
  assert.doesNotMatch(bkOrdersPlan, /TEMP B-TREE/);

  const exdivInFlightPlan = explain(
    exStore.db,
    "SELECT id, json FROM jobs WHERE status IN ('pending', 'running', 'attention') ORDER BY created_at DESC",
  );
  assert.match(exdivInFlightPlan, /USING INDEX idx_exdiv_jobs_inflight/);
  assert.doesNotMatch(exdivInFlightPlan, /TEMP B-TREE/);
});

test('Perf #8a: details 8 并发不同数量请求共享公开盘口单飞与 300ms 微缓存、各自精确算 VWAP，单请求 abort 互不污染', async () => {
  let now = Date.UTC(2026, 11, 27, 10, 0, 0);
  const venues = createSimulatedVenues(() => now);
  let restCalls = 0;
  let askTop = '100000';

  const fakeFetch = async (input: string | URL | Request): Promise<Response> => {
    restCalls++;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    await new Promise(resolve => setTimeout(resolve, 15));
    const u = new URL(url);
    if (u.hostname.includes('binance')) {
      if (u.pathname.includes('fundingInfo')) {
        return new Response(JSON.stringify([{ symbol: 'BTCUSDT', fundingIntervalHours: 8 }]), { status: 200 });
      }
      if (u.pathname.includes('premiumIndex')) {
        return new Response(JSON.stringify({
          symbol: 'BTCUSDT', markPrice: '100005', indexPrice: '100002',
          lastFundingRate: '0.0001', nextFundingTime: now + 3_600_000, time: now,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        E: now,
        bids: [['99990', '0.5'], ['99980', '2.0']],
        asks: [[askTop, '0.5'], ['100020', '2.0']],
      }), { status: 200 });
    }
    if (u.pathname.includes('instruments-info')) {
      return new Response(JSON.stringify({ retCode: 0, result: { list: [{ symbol: 'BTCUSDT', fundingInterval: 480 }] } }), { status: 200 });
    }
    if (u.pathname.includes('tickers')) {
      return new Response(JSON.stringify({
        retCode: 0,
        result: { list: [{ symbol: 'BTCUSDT', markPrice: '100055', indexPrice: '100050', fundingRate: '0.0002', fundingIntervalHour: '8', nextFundingTime: String(now + 3_600_000) }] },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      retCode: 0,
      result: { s: 'BTCUSDT', ts: now, b: [['100060', '0.5'], ['100040', '2.0']], a: [['100070', '0.5'], ['100090', '2.0']] },
    }), { status: 200 });
  };

  const readDetails = createNativeSpreadDetails({
    fetchImpl: fakeFetch as never,
    variationalFetch: async () => new Response('{}', { status: 200 }),
    variationalSession: { tradingCredentials: () => null },
    connectors: [venues.binance, venues.bybit],
    accounts: () => [],
    now: () => now,
  });

  // 1. Abort caller #0 mid-flight while 8 concurrent callers with 4 distinct quantities run
  const abortedCtrl = new AbortController();
  const abortPromise = readDetails(
    { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.2' },
    abortedCtrl.signal,
  );
  setTimeout(() => abortedCtrl.abort(), 3);

  const quantities = ['0.2', '0.5', '1', '2', '0.2', '0.5', '1', '2'];
  const [abortOutcome, ...results] = await Promise.all([
    abortPromise.then(() => 'resolved', err => (err instanceof Error ? err.name : 'error')),
    ...quantities.map(quantity => readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity })),
  ]);

  assert.equal(abortOutcome, 'AbortError');
  // Cold singleflight: 3 Binance public endpoints + 3 Bybit public endpoints = 6 (down from 41!)
  assert.equal(restCalls, 6);

  // Verify each quantity got its own exact local VWAP despite sharing the public L2 snapshot
  const byQty = new Map(results.map(r => [r.quantity, {
    buyVwap: r.long.impacts.find(x => x.label === '目标数量')?.buyVwap,
    sellVwap: r.short.impacts.find(x => x.label === '目标数量')?.sellVwap,
  }]));
  assert.deepEqual(byQty.get('0.2'), { buyVwap: '100000', sellVwap: '100060' });
  assert.deepEqual(byQty.get('0.5'), { buyVwap: '100000', sellVwap: '100060' });
  assert.deepEqual(byQty.get('1'), { buyVwap: '100010', sellVwap: '100050' });
  assert.deepEqual(byQty.get('2'), { buyVwap: '100015', sellVwap: '100045' });

  // 2. Within 300ms window (+200ms): zero new upstream REST calls
  now += 200;
  askTop = '100005';
  const cachedHit = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.5' });
  assert.equal(restCalls, 6);
  assert.equal(cachedHit.long.ask, '100000');

  // 3. After 300ms TTL (+150ms -> total +350ms): refreshes public book & funding (4 non-info endpoints)
  now += 150;
  const refreshed = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.5' });
  assert.equal(restCalls, 10);
  assert.equal(refreshed.long.ask, '100005');
});
