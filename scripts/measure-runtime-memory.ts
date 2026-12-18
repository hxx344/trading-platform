// 每个场景单独启动一个 Node 进程。仅使用临时数据库、替身 Worker 和本地生成的行情。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { FUNDING_ARB_DB_FILE, openFundingArbStore } from '../src/funding-arb/store.ts';
import { createPerpetualFeed } from '../src/monitor/perpetual-feed.ts';
import { openCexWick } from '../src/service/cex-wick.ts';
import { FUNDING_HISTORY_FILE, FUNDING_HISTORY_STEP_MS as STEP, openVarFundingStore } from '../src/var-screener/funding-store.ts';
import { HISTORY_STEP_MS, MAX_HISTORY_SAMPLES, VarScreenerHistory } from '../src/var-screener/history.ts';
import type { VarStatsListing } from '../src/var-screener/model.ts';

const scenario = process.argv[2];
const base = Date.UTC(2026, 10, 1);
const now = () => base + 672 * STEP;
const round = (v: number) => Math.round(v * 10_000) / 10_000;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

function snapshot() {
  assert.ok(global.gc, '请使用 node --expose-gc');
  for (let i = 0; i < 3; i++) global.gc();
  return process.memoryUsage();
}

function delta(before: NodeJS.MemoryUsage) {
  const after = snapshot();
  return Object.fromEntries((['rss', 'heapUsed', 'external', 'arrayBuffers'] as const)
    .map(key => [key, round((after[key] - before[key]) / 1_048_576)]));
}

async function worker(dir: string) {
  const executorDb = new DatabaseSync(':memory:');
  executorDb.exec('CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL); CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0)');
  const stub = Object.assign(new EventEmitter(), { postMessage() {}, terminate: async () => 1 });
  const manager = openCexWick({ executorDb }, dir, {
    engineThread: 'auto', spawnEngineWorker: () => stub,
  }, { log() {}, notify() {} });
  let beats = 0;
  let before: NodeJS.MemoryUsage | undefined;
  let release!: () => void;
  const parked = new Promise<void>(resolve => { release = resolve; });
  const loop = manager.loop({
    stopped: () => false, notReady: () => null,
    pause(ms) {
      if (ms !== 1_000) return parked;
      if (++beats === 2_000) before = snapshot();
      return beats < 88_400 ? Promise.resolve() : parked;
    },
  });
  try {
    await nextTurn();
    assert.equal(beats, 88_400);
    assert.ok(before);
    const MiB = delta(before);
    const start = performance.now();
    stub.emit('exit', 1);
    await nextTurn();
    assert.equal(manager.views.state().setup.stage, 'error');
    return { beats: beats - 2_000, MiB, crashMs: round(performance.now() - start) };
  } finally {
    release();
    await manager.drain();
    await loop;
    executorDb.close();
  }
}

function ring() {
  const listings = Array.from({ length: 1_000 }, (_, i): VarStatsListing => ({
    ticker: 'S' + i, symbol: 'S' + i, name: 'S' + i, contractType: 'perpetual', category: 'crypto',
    markPrice: 100, volume24hUsd: null, longOiUsd: null, shortOiUsd: null, totalOiUsd: 1000 + i * 0.23,
    fundingAnnualized: null, fundingIntervalS: null, quoteUpdatedAt: null,
    spreadBaseBps: i % 7 === 0 ? null : 1.5432, spread1kBps: 1.003, spread100kBps: 2.1234,
  }));
  const history = new VarScreenerHistory();
  const before = snapshot();
  for (let i = 0; i < MAX_HISTORY_SAMPLES; i++) {
    for (const [j, item] of listings.entries()) item.spread1kBps = i % 29 === 0 ? null : ((i * 3 + j) % 23000) / 10000;
    history.record(listings, base + i * HISTORY_STEP_MS);
  }
  const MiB = delta(before);
  const rows = listings.map(s => history.statsOf(s.ticker, base + (MAX_HISTORY_SAMPLES - 1) * HISTORY_STEP_MS));
  assert.ok(rows.every(row => row.samples === MAX_HISTORY_SAMPLES));
  return { series: rows.length, MiB, hash: digest(rows) };
}

function seed(dir: string, market: boolean) {
  const file = join(dir, market ? FUNDING_HISTORY_FILE : FUNDING_ARB_DB_FILE);
  writeFileSync(file, '', { flag: 'wx' });
  (market ? openVarFundingStore({ dir, now }) : openFundingArbStore({ dir, now })).close();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA cache_size=-65536');
    db.exec(`WITH RECURSIVE
      symbols(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM symbols WHERE n < ${market ? 1000 : 500}),
      buckets(i,at) AS (SELECT 0,${base} UNION ALL SELECT i+1,at+${STEP} FROM buckets WHERE i<672),
      venues(v) AS (SELECT 'bybit' UNION ALL SELECT 'binance')
      ${market ? `
        INSERT INTO pair_funding_samples (symbol,venue,bucket_at,var_ann,ext_ann,diff_ann)
        SELECT printf('S%04d',n),'bybit',at,(n+i)/1000000.0,(n-3*i)/1000000.0,-4*i/1000000.0
        FROM symbols CROSS JOIN buckets` : `
        INSERT INTO leg_funding_samples (asset_key,venue,bucket_at,ann_rate,observed_at,bid,ask,book_at)
        SELECT printf('crypto:S%04d',n),v,at,(n+i+(CASE v WHEN 'bybit' THEN -100000 ELSE 0 END))/1000000.0,
               at+100,0.999999,1.000001,at+10
        FROM symbols CROSS JOIN venues CROSS JOIN buckets`}`);
  } finally { db.close(); }
}

async function restore(dir: string, market: boolean) {
  seed(dir, market);
  let seq = 0;
  let missed = 0;
  const socket = new EventEmitter();
  class FakeSocket {
    readyState = 1;
    send() {}
    close() { this.readyState = 3; }
    addEventListener = socket.on.bind(socket);
  }
  const contract = { id: 'bybit:BTCUSDT', exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingIntervalHours: 4 };
  const feed = createPerpetualFeed({
    exchanges: [{ id: 'bybit', name: 'Bybit', kind: 'cex' }],
    discover: async () => [contract],
    subscriptions: (_, markets) => [{ url: 'wss://example.invalid', subscribe: [], markets }],
    WebSocketImpl: FakeSocket, now: () => base + seq, observationIntervalMs: 100,
    parse: () => [{ ...contract, bid: 100000 + seq, ask: 100001 + seq, fundingRate: 0.0002, sourceTime: base + seq }],
  });
  const unsub = feed.subscribe(() => {});
  function tick() {
    seq++;
    socket.emit('message', { data: '{}' });
    const q = feed.fundingView()[0]?.contracts[0]?.quote;
    if (q?.bid !== 100000 + seq || q.bidAt !== base + seq) missed++;
  }
  const gaps: number[] = [];
  const ticks: number[] = [];
  const p99 = (values: number[]) => round(values.sort((a, b) => a - b)[Math.floor(values.length * 0.99)]!);
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = performance.now() + 5_000;
    while (!socket.listenerCount('message')) {
      assert.ok(performance.now() < deadline, '模拟行情订阅超时');
      await delay(5);
    }
    socket.emit('open');
    for (let i = 0; i < 200; i++) tick();
    assert.equal(missed, 0);
    const before = snapshot();
    const start = performance.now();
    let last = start;
    timer = setInterval(() => {
      const t = performance.now();
      gaps.push(t - last);
      last = t;
      tick();
      ticks.push(performance.now() - t);
    }, 2);
    const options = { dir, now, asyncHydrate: true };
    const store = market ? openVarFundingStore(options) : openFundingArbStore(options);
    try {
      const pairs = 'stats' in store ? (await store.stats('24h', now())).pairs : null;
      if ('pairHistory' in store) while (store.meta().hydrating) await delay(1);
      const restoreMs = round(performance.now() - start);
      await delay(5);
      clearInterval(timer);
      assert.equal(missed, 0);
      assert.ok(store.meta().persisted && gaps.length > 0);
      const MiB = delta(before);
      let hash: string;
      if ('pairHistory' in store) {
        assert.equal(store.meta().legSeriesCount, 1000);
        hash = digest(Array.from({ length: 500 }, (_, i) => {
          const key = 'crypto:S' + String(i + 1).padStart(4, '0');
          const { points, stability } = store.pairHistory(key, 'bybit', 'binance', 168, now());
          assert.equal(points.length, 673);
          return [stability, points[0], points.at(-1)];
        }));
      } else {
        assert.ok(pairs?.length === 1000 && pairs.every(p => p.samples === 97));
        hash = digest(pairs);
      }
      return { series: 1000, MiB, hash, restoreMs, ticks: gaps.length, gapP99Ms: p99(gaps), tickP99Ms: p99(ticks) };
    } finally { store.close(); }
  } finally {
    clearInterval(timer);
    unsub();
    feed.close();
  }
}

assert.ok(['worker', 'ring', 'market', 'executor'].includes(scenario), '选择 worker、ring、market 或 executor');
const dir = mkdtempSync(join(tmpdir(), 'tp-runtime-memory-'));
try {
  const result = scenario === 'worker' ? await worker(dir) : scenario === 'ring' ? ring() : await restore(dir, scenario === 'market');
  console.log(JSON.stringify({ scenario, node: process.version, ...result }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
