import assert from 'node:assert/strict';
import { cpus, release, totalmem } from 'node:os';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { openCrossexStore } from '../../src/crossex/store.ts';
import { CANDLE_KEEP, HISTORY_KEEP_MS, HISTORY_VISIBLE_ROWS, PRUNE_BATCH, pruneCrossexHistory } from '../../src/crossex/retention.ts';
import { createLockWatch } from '../../src/service/crossex.ts';
import { createLiveRuntime } from '../../src/vendor/crossex/live-runtime.mjs';
import { createTerminalHistory } from '../../src/vendor/crossex/terminal-history.mjs';

const ms = value => Number(value.toFixed(2));
function distribution(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const percentile = q => ms(sorted[Math.ceil(sorted.length * q) - 1]);
  return { n: sorted.length, p95: percentile(0.95), p99: percentile(0.99), max: percentile(1) };
}

function seed(f, n, groups) {
  const { db } = f.store, old = f.now - HISTORY_KEEP_MS - n * 60_000;
  createTerminalHistory(f.store, () => assert.fail('fixture has no public network'), () => f.now);
  // The integer sequence is the seed. Four connection versions, 10% trades, 10% ledger, 80% candles.
  const seq = count => `WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i+1<${count})`;
  f.store.transaction(() => {
    for (const table of ['live_trades', 'live_account_book']) {
      db.exec(`${seq(n / 10)} INSERT INTO ${table} SELECT 1+(i%4), 'id-'||i, ${old}+i, json_object('fixture',i) FROM seq`);
    }
    db.exec(`${seq(n * 0.8)} INSERT INTO terminal_candles SELECT 'contract-'||((i%${groups})/2),
      CASE i%2 WHEN 0 THEN '1m' ELSE '5m' END, ${old}+(i/${groups})*(CASE i%2 WHEN 0 THEN 60000 ELSE 300000 END), ${old}+i, '{}' FROM seq`);
  });
  return old;
}

async function measurePhase(read, work) {
  const delay = monitorEventLoopDelay({ resolution: 1 }), polls = [];
  const poll = () => { const start = performance.now(); read(); polls.push(performance.now() - start); };
  const timer = setInterval(poll, 3);
  delay.enable();
  try {
    await pause(10);
    const start = performance.now();
    await work(poll);
    const elapsed = performance.now() - start;
    await pause(10);
    return { elapsed: ms(elapsed), polls: distribution(polls),
      loop: { n: delay.count, p95: ms(delay.percentile(95) / 1e6), p99: ms(delay.percentile(99) / 1e6), max: ms(delay.max / 1e6) } };
  } finally { clearInterval(timer); delay.disable(); }
}

export async function runRetentionBaseline(t, fixture) {
  const budget = Number(process.env.CROSSEX_LOAD_MAX_PAUSE_MS || Infinity);
  const addedStall = Number(process.env.CROSSEX_LOAD_STALL_MS || 0);
  assert.ok(budget > 0 && Number.isFinite(addedStall) && addedStall >= 0);
  if (addedStall) assert.ok(Number.isFinite(budget), 'Specify CROSSEX_LOAD_MAX_PAUSE_MS for the negative control');
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
  t.diagnostic(JSON.stringify({ revision, node: process.version, sqlite: process.versions.sqlite, os: [process.platform, release(), process.arch],
    cpu: cpus()[0].model, logical: cpus().length, ramGiB: ms(totalmem() / 2**30) }));
  for (const n of [50_000, 500_000]) for (let round = 1; round <= 3; round++) {
    if (addedStall && (n !== 50_000 || round !== 1)) continue; // One injected first batch is sufficient for the negative control.
    await t.test(`${n}/${round}`, async t => {
      const f = fixture(t, { requestTimeoutMs: 60_000, storeFactory: dir => openCrossexStore(dir, {
        secret: { apiKey: 'test-api-key-1234', apiSecret: 'test-secret-5678' }, limits: { maxOpen: 3, notionalPerLeg: 100, maxTotalNotional: 2000 },
      }) });
      await f.connect();
      const groups = n === 50_000 ? 64 : 512, old = seed(f, n, groups);
      const { db } = f.store, preview = await f.preview(), requestId = 'baseline-request-1';
      const started = Promise.withResolvers(), gate = Promise.withResolvers();
      const send = f.client.createOrder;
      f.client.createOrder = async payload => { started.resolve(); await gate.promise; return send(payload); };
      const confirmation = f.confirm(preview, requestId);
      await started.promise;
      const identities = () => ['live_orders', 'live_executions', 'live_requests'].map(table => db.prepare(`SELECT id FROM ${table} ORDER BY id`).all());
      const protectedIds = identities();
      let rebuilt;
      const live = { live: f.runtime, store: f.store, createLive: () => rebuilt = createLiveRuntime(f.store, f.runtimeOptions) };
      const read = () => live.live.view().live;
      const expected = read();
      assert.equal(expected.recentTrades.length, HISTORY_VISIBLE_ROWS);
      const normal = await measurePhase(read, async poll => { for (let i = 0; i < 20; i++) { poll(); await pause(2); } });
      const tx = [], batches = [], progress = {};
      const timed = { db, transaction(fn) {
        const start = performance.now();
        try { return f.store.transaction(fn); } finally { tx.push(performance.now() - start); }
      } };
      const watch = createLockWatch(live, { notifyOnce() {}, log() {}, now: () => f.now, leaseNow: () => f.now, elapsed: () => f.now, stopWaitMs: 8 });
      try {
        f.advance(60_001);
        const leaseStart = performance.now();
        const waiting = watch().then(() => ms(performance.now() - leaseStart));
        const cleanup = await measurePhase(read, async poll => {
          let more;
          do {
            const start = performance.now();
            const result = pruneCrossexHistory(timed, f.now);
            if (addedStall && batches.length === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, addedStall);
            batches.push(performance.now() - start);
            for (const [table, value] of Object.entries(result.deleted)) {
              assert.ok(value <= PRUNE_BATCH); progress[table] = (progress[table] ?? 0) + value;
            }
            more = result.more;
            poll(); await pause(2);
          } while (more);
        });
        const drainWait = await waiting;
        assert.equal(live.live, f.runtime);
        assert.deepEqual(identities(), protectedIds);
        for (const [table, key] of [['live_trades', 'recentTrades'], ['live_account_book', 'accountBook']]) {
          assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, HISTORY_VISIBLE_ROWS);
          assert.deepEqual(read()[key], expected[key]);
        }
        const kept = db.prepare('SELECT identity, interval, count(*) n, min(opened_at) lo, max(opened_at) hi FROM terminal_candles GROUP BY identity, interval').all();
        assert.equal(kept.length, groups);
        for (const row of kept) {
          const group = Number(row.identity.split('-')[1]) * 2 + Number(row.interval === '5m');
          const step = row.interval === '1m' ? 60_000 : 300_000;
          const newest = old + Math.floor((n * 0.8 - 1 - group) / groups) * step;
          assert.deepEqual([row.n, row.lo, row.hi], [CANDLE_KEEP, newest - (CANDLE_KEEP - 1) * step, newest]);
        }
        gate.resolve();
        const original = await confirmation;
        await f.runtime.stop();
        db.prepare('INSERT OR REPLACE INTO live_owner VALUES (1,?,?)').run('fixture-other', f.now + 1000);
        await watch();
        assert.equal(rebuilt, undefined);
        assert.equal(db.prepare('SELECT owner FROM live_owner').get().owner, 'fixture-other');
        f.advance(1001);
        const recovery = await measurePhase(read, async () => { await watch(); });
        assert.equal(rebuilt.ownsLock(), true);
        assert.equal((await rebuilt.confirm({ previewId: preview.id, requestId })).id, original.id);
        await rebuilt.refresh();
        assert.equal(f.calls.create.length, 1);
        assert.equal(f.calls.cancel.length, 0);
        t.diagnostic(JSON.stringify({ n, groups, round, normal, cleanup, recovery, drainWait, transactions: distribution(tx), batches: distribution(batches), progress }));
        const maxPause = Math.max(cleanup.loop.max, ...batches);
        assert.ok(maxPause <= budget, `cleanup maximum pause ${ms(maxPause)} ms exceeds ${budget} ms`);
      } finally { gate.resolve(); await confirmation; await rebuilt?.stop(); }
    });
  }
}
