// Perf #2 与链上 SQLite WAL 上限回归测试：
// - 实例级预编译 SQL + cachedFullLegs 按 createdAt >= windowStartMs 内存切片（与直接 SQL 窗口查询 100% 等价，消除 range=30d 双倍 JSON.parse）
// - overview / attribution / execution 2,000 ms singleflight 合并缓存 + markImmutableView（DB 写入或超过 2s 立即失效）
// - external-arb 仅服务端 2,000 ms singleflight 缓存且严格不标 markImmutableView（观察钱包增删改/触发同步立即失效）
// - apyx (store / exec-store / flash-loop-store) 与 mev/store 建连均设置 PRAGMA journal_size_limit = 67108864 (64 MiB)
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import { ApyxFlashLoopStore } from '../src/apyx/flash-loop-store.ts';
import { createApyxStore } from '../src/apyx/store.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { isImmutableView } from '../src/read-view-server.ts';
import { createLegsReader, readLegsWindow } from '../src/service/analytics/legs-reader.ts';
import { DAY_MS } from '../src/service/analytics/types.ts';
import { ANALYTICS_VIEW_CACHE_TTL_MS, openAnalytics } from '../src/service/analytics/wiring.ts';
import { openStore } from '../src/store.ts';

const NOW_MS = Date.parse('2026-12-27T08:00:00Z');
const SYNTH_WALLET = `0x${'c3'.repeat(20)}`;

test('Perf #2a：createLegsReader 单次解析 cachedFullLegs 与内存窗口切片等价于直接 SQL 查询，且写入立即失效', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-perf2-legs-'));
  const store = openStore(join(dir, 'executor-live.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const insertJob = store.db.prepare(
    'INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, 1, 1, ?, ?, ?)',
  );
  const insertOp = store.db.prepare(
    'INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, 0, ?, ?, ?, 1, 1, ?)',
  );

  const addJob = (idx: number, createdAt: number) => {
    const id = `job-p2-${idx}`;
    const coid = 'pa1-' + id.replace(/-/g, '').slice(0, 24) + '-0';
    const jobJson = JSON.stringify({
      id,
      market: idx % 2 === 0 ? 'native' : 'oil',
      action: 'open',
      status: 'completed',
      createdAt,
      legs: [{
        index: 0,
        accountKey: 'binance:uid-1',
        venue: 'binance',
        symbol: idx % 2 === 0 ? 'BTCUSDT' : 'CLUSDT',
        side: 'long',
        orderSide: 'buy',
        reduceOnly: false,
        quantity: '2',
        baseline: '0',
        instrument: { contractSize: '1', settleAsset: 'USDT' },
        quote: { bid: '100', ask: '100' },
      }],
    });
    const opJson = JSON.stringify({
      id: `op-p2-${idx}`,
      jobId: id,
      leg: 0,
      kind: 'strategy',
      attempt: 0,
      venue: 'binance',
      clientOrderId: coid,
      state: 'filled',
      request: {
        type: 'chase',
        clientOrderId: coid,
        symbol: idx % 2 === 0 ? 'BTCUSDT' : 'CLUSDT',
        side: 'buy',
        positionSide: 'long',
        reduceOnly: false,
        quantity: '2',
      },
      filledQuantity: '2',
      averagePrice: '100',
      sentAt: createdAt + 5,
      lastCheckedAt: createdAt + 25,
    });
    insertJob.run(id, 'completed', createdAt, createdAt + 30, jobJson);
    insertOp.run(`op-p2-${idx}`, id, 'binance', coid, 'filled', opJson);
  };

  addJob(1, NOW_MS - 2 * DAY_MS);
  addJob(2, NOW_MS - 15 * DAY_MS);
  addJob(3, NOW_MS - 45 * DAY_MS);
  addJob(4, NOW_MS - 100 * DAY_MS);

  const reader = createLegsReader(store.db);
  for (const cutoff of [NOW_MS - 7 * DAY_MS, NOW_MS - 30 * DAY_MS, NOW_MS - 90 * DAY_MS, null]) {
    const sliced = reader.readWindow(cutoff);
    const direct = readLegsWindow(store.db, cutoff);
    assert.deepEqual(sliced, direct);
  }
  assert.equal(reader.readFull(), reader.readFull(), '无写入时 readFull 应复用同一已解析快照引用');

  // 同毫秒新增一笔成交 -> total_changes() 递增，cachedFullLegs 必须立即失效重算
  const prevFull = reader.readFull();
  addJob(5, NOW_MS - DAY_MS);
  const nextFull = reader.readFull();
  assert.notEqual(nextFull, prevFull);
  assert.equal(nextFull.jobsByModule.oil.length, 3);
  assert.deepEqual(reader.readWindow(NOW_MS - 7 * DAY_MS), readLegsWindow(store.db, NOW_MS - 7 * DAY_MS));
});

test('Perf #2b：overview/attribution/execution 2s singleflight + markImmutableView；external-arb 仅服务端 singleflight 不标 immutable 且写操作即刻失效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-perf2-views-'));
  const store = openStore(join(dir, 'executor-live.sqlite'));
  let clock = NOW_MS;
  let historyCalls = 0;

  const runtime = openAnalytics({
    now: () => clock,
    dataDir: dir,
    storeDb: store.db,
    oilEnabled: true,
    asset: {
      history: async () => {
        historyCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 15));
        return {
          imported: true,
          dataKind: 'personal',
          today: '2026-12-27',
          trend: [
            { id: 1, date: '2026-12-24', time: NOW_MS - 3 * DAY_MS, total: 10_000, withdrawn: 0, held: 10_000, adjusted: 10_000 },
            { id: 2, date: '2026-12-25', time: NOW_MS - 2 * DAY_MS, total: 10_100, withdrawn: 0, held: 10_100, adjusted: 10_100 },
            { id: 3, date: '2026-12-26', time: NOW_MS - DAY_MS, total: 10_050, withdrawn: 0, held: 10_050, adjusted: 10_050 },
            { id: 4, date: '2026-12-27', time: NOW_MS, total: 10_200, withdrawn: 0, held: 10_200, adjusted: 10_200 },
          ],
        };
      },
    },
  });
  t.after(async () => {
    await runtime.drainClose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) 8 并发 overview('30d') 合并为 1 次底层读取，且返回同一 markImmutableView 对象引用
  const ac = new AbortController();
  const burst = await Promise.all(Array.from({ length: 8 }, () => runtime.views.overview('30d', ac.signal)));
  assert.equal(historyCalls, 1, 'c=8 并发 overview 应 singleflight 合并为 1 次底层读取');
  assert.equal(isImmutableView(burst[0]), true);
  for (const item of burst) {
    assert.equal(item, burst[0], '2s 内相同 range 的 overview 应复用同一不可变视图引用');
  }

  // 2) 1,500ms (< 2,000ms TTL) 内热读仍命中缓存；推进过 2,000ms 后重算
  clock += ANALYTICS_VIEW_CACHE_TTL_MS - 500;
  const hotHit = await runtime.views.overview('30d', ac.signal);
  assert.equal(hotHit, burst[0]);
  assert.equal(historyCalls, 1);

  clock += 1_000;
  const refreshed = await runtime.views.overview('30d', ac.signal);
  assert.notEqual(refreshed, burst[0]);
  assert.equal(historyCalls, 2);
  assert.equal(isImmutableView(refreshed), true);

  // 3) attribution（含 ?module=oil HTTP 派生响应）与 execution 均标记 markImmutableView
  const attr = await runtime.views.attribution('30d', ac.signal);
  const exec = await runtime.views.execution('30d', ac.signal);
  assert.equal(isImmutableView(attr), true);
  assert.equal(isImmutableView(exec), true);

  const attrRoute = runtime.module.http!.routes.find(r => r.method === 'GET' && r.path === '/api/analytics/attribution')!;
  const filteredReply = await attrRoute.handle({
    access: 'session',
    url: new URL('http://127.0.0.1/api/analytics/attribution?range=30d&module=oil'),
    signal: ac.signal,
    readJson: async () => null,
  } as never);
  assert.ok('body' in filteredReply && isImmutableView(filteredReply.body));

  // 4) 单调用方中途 abort 不拖垮同飞的健康调用方
  clock += ANALYTICS_VIEW_CACHE_TTL_MS + 100;
  const abortOne = new AbortController();
  const keepTwo = new AbortController();
  const p1 = runtime.views.overview('30d', abortOne.signal);
  const p2 = runtime.views.overview('30d', keepTwo.signal);
  abortOne.abort(new DOMException('caller1 cancelled', 'AbortError'));
  await assert.rejects(p1, /caller1 cancelled|aborted/i);
  const res2 = await p2;
  assert.equal(res2.portfolio.endEquityUsd, 10_200);

  // 5) external-arb：服务端 2,000 ms singleflight 复用，严格不标 markImmutableView，且观察钱包写操作同毫秒立即失效
  const extBurst = await Promise.all(Array.from({ length: 4 }, () => runtime.views.externalArb!('30d', ac.signal)));
  assert.equal(extBurst[0], extBurst[1]);
  assert.equal(isImmutableView(extBurst[0]), false, 'external-arb 含观察钱包列表，严禁标记 markImmutableView');
  assert.equal(extBurst[0]!.watchWallets.length, 0);

  await runtime.views.addExternalArbWatchWallet!({
    address: SYNTH_WALLET,
    label: 'perf2-watch',
    scopes: ['hyperliquid'],
  });
  const extAfterAdd = await runtime.views.externalArb!('30d', ac.signal);
  assert.notEqual(extAfterAdd, extBurst[0], '添加观察地址后同毫秒内 external-arb 缓存必须立即失效');
  assert.equal(extAfterAdd.watchWallets.length, 1);
  assert.equal(isImmutableView(extAfterAdd), false);
});

test('Perf #2c：apyx (store / exec-store / flash-loop-store) 与 mev/store 连接均设置 PRAGMA journal_size_limit = 67108864 (64 MiB)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-perf2-wal-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const EXPECTED_LIMIT = 67_108_864;
  assert.equal(EXPECTED_LIMIT, 64 * 1024 * 1024);

  const execSqlWithLimit: DatabaseSync[] = [];
  const origExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function patchedExec(this: DatabaseSync, sql: string) {
    const res = origExec.call(this, sql);
    if (/PRAGMA\s+journal_size_limit\s*=\s*67108864\b/i.test(sql)) {
      const row = this.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit: number };
      assert.equal(row.journal_size_limit, EXPECTED_LIMIT);
      execSqlWithLimit.push(this);
    }
    return res;
  };

  let apyxStore: ReturnType<typeof createApyxStore> | undefined;
  let execStore: ApyxExecStore | undefined;
  let flStore: ApyxFlashLoopStore | undefined;
  let mevStore: ReturnType<typeof openMevStore> | undefined;
  try {
    apyxStore = createApyxStore({ dir });
    assert.equal(apyxStore.recordSample({
      cappedCr: 1.0,
      apxUsd: 0.99,
      apyInApx: 1.05,
      apyVaultRate: 1.05,
      apyImpliedUsd: 1.0395,
      strcUsd: 100,
      apxToCr: -0.01,
      apyToVault: 0,
      apyToNav: -0.01,
      curveUsdcBal: 500_000,
      morphoUsdcUtil: 0.85,
      morphoUsdcBorrowApy: 0.08,
      morphoApxUtil: 0.5,
      morphoApxBorrowApy: 0.05,
    }, 1_800_000_000_000), true);
    execStore = ApyxExecStore.openInDir(dir);
    flStore = ApyxFlashLoopStore.openInDir(dir);
    mevStore = openMevStore(join(dir, MEV_FILE));

    assert.equal(execSqlWithLimit.length, 4, '四个 SQLite 存储连接初始化均须执行 PRAGMA journal_size_limit = 67108864');
    const readLimit = (db: DatabaseSync) =>
      (db.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit: number }).journal_size_limit;
    assert.equal(readLimit(execStore.db), EXPECTED_LIMIT);
    assert.equal(readLimit(flStore.db), EXPECTED_LIMIT);
  } finally {
    DatabaseSync.prototype.exec = origExec;
    mevStore?.close();
    flStore?.close();
    execStore?.close();
    apyxStore?.close();
  }
});
