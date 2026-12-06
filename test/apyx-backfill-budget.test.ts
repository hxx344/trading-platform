import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { measureBackfill } from '../scripts/measure-apyx-backfill.ts';
import { advanceOracleBackfill } from '../src/apyx/backfill.ts';
import { APYX_DB_FILE, createApyxStore } from '../src/apyx/store.ts';

for (const size of [10_000, 100_000]) test(`Apyx ${size} 轮旧库补洞，新 head 只查新增轮次`, async () => {
  const { initial, increment } = await measureBackfill(size);
  assert.equal(initial.requests, 1);
  assert.equal(increment.requests, 1);
  assert.ok(increment.scanned <= 4);
});

test('Apyx 扫描预算、部分及错号回包、重启、RPC 失败、中止与 phase 切换都保留已证实区间', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-checkpoint-'));
  let store = createApyxStore({ dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = 1n << 64n;
  const point = (id: bigint) => ({ roundId: String(id), at: 1_000, cr: 0.9 });
  const history = [10n, 9n, 8n, 7n, 3n, 2n, 1n];
  store.upsertOracleRounds(history.map(n => point(base + n)));
  let stop = new AbortController();
  let fetch = async (ids: readonly bigint[]) => ids.map(point);
  const requests: bigint[][] = [];
  const run = (head: bigint, budget = 20) => advanceOracleBackfill({ head, store, batchSize: 3, maxBatches: 1, pauseMs: 0,
    scanBudget: budget, stopped: () => false, signal: stop.signal,
    rpc: { async fetchOracleRoundsBatch(ids) { requests.push([...ids]); return fetch(ids); } } });
  const first = await run(base + 10n, 3);
  assert.deepEqual([first.complete, first.scanned, first.requests], [false, 3, 0]);
  assert.deepEqual(store.oracleScan('1'), { low: 8n, high: 10n, next: 'newer' });
  store.close(); store = createApyxStore({ dir });
  fetch = async ids => [point(ids[0]!), { ...point(ids[1]!), cr: 0 }, point(base * 2n + 4n)];
  assert.equal((await run(base + 10n)).complete, false);
  assert.deepEqual(store.oracleScan('1'), { low: 1n, high: 10n, next: 'newer' });
  assert.deepEqual(store.oracleRetries('1', 10n, 20), [5n, 4n]);
  assert.equal(store.hasOracleRound(String(base * 2n + 4n)), false);
  assert.equal(store.hasOracleRound(String(base + 5n)), false);
  fetch = async () => { throw Error('暂时不可用'); };
  await assert.rejects(run(base + 10n), /暂时不可用/);
  store.close(); store = createApyxStore({ dir });
  fetch = async ids => { stop.abort(); return ids.map(point); };
  assert.equal((await run(base + 10n)).complete, false);
  assert.equal(store.hasOracleRound(String(base + 5n)), false);
  stop = new AbortController();
  fetch = async ids => ids.map(point);
  // 新 phase 的相同低位编号独立；回到旧 phase 可先接新增轮次，再补旧洞。
  assert.equal((await run(2n * base + 2n)).complete, true);
  assert.deepEqual(requests.at(-1), [2n * base + 2n, 2n * base + 1n]);
  store.upsertOracleRounds([point(base + 12n)]);
  assert.equal((await run(base + 12n)).complete, false);
  assert.deepEqual(requests.at(-1), [base + 11n]);
  assert.equal((await run(base + 12n)).complete, true);
  assert.deepEqual(requests.at(-1), [base + 5n, base + 4n]);
  assert.equal(store.oracleScan('1')?.high, 12n);
  assert.equal(store.oracleScan('2')?.low, 1n);
  assert.deepEqual(store.oracleRetries('1', 12n, 20), []);
});

test('同 phase 的 head 退到已扫描范围以下再恢复，旧洞在同次采集只消耗一次 RPC', async t => {
  const store = createApyxStore();
  t.after(() => store.close());
  const point = (id: bigint) => ({ roundId: String(id), at: 1_000, cr: 1 });
  store.upsertOracleRounds([point(10n)]);
  let recovered = false;
  const reads: bigint[][] = [];
  const run = (head: bigint, scanBudget = 20) => advanceOracleBackfill({
    head, store, batchSize: 3, maxBatches: 3, scanBudget, pauseMs: 0, stopped: () => false, signal: new AbortController().signal,
    rpc: { async fetchOracleRoundsBatch(ids) { reads.push([...ids]); return ids.filter(id => recovered || id !== 7n).map(point); } },
  });
  assert.equal((await run(10n, 5)).complete, false);
  assert.equal((await run(3n)).complete, true);
  reads.length = 0;
  assert.equal((await run(10n)).complete, false);
  assert.deepEqual(reads, [[4n, 5n, 7n]]);
  recovered = true;
  assert.equal((await run(10n)).complete, true);
  assert.equal(store.status().oracleRounds, 10);
});

test('回退后先重试的洞与向前扫描重叠，只用一批 RPC 并保留待补轮次', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-overlap-'));
  let store = createApyxStore({ dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls: bigint[] = [];
  let available = false;
  const run = (head: bigint, scanBudget = 30) => advanceOracleBackfill({
    head, store, batchSize: 1, maxBatches: 8, scanBudget, pauseMs: 0, stopped: () => false, signal: new AbortController().signal,
    rpc: { async fetchOracleRoundsBatch(ids) {
      calls.push(...ids);
      return ids.filter(n => n !== 9n || available).map(n => ({ roundId: String(n), at: 1_000, cr: 1 }));
    } },
  });
  assert.equal((await run(10n, 5)).complete, false);
  assert.equal((await run(3n)).complete, true);
  calls.length = 0;
  assert.equal((await run(10n)).complete, false);
  assert.deepEqual(calls, [4n, 9n, 5n]);
  assert.equal(store.oracleScan('0')?.high, 10n);
  store.close(); store = createApyxStore({ dir });
  assert.deepEqual(store.oracleRetries('0', 10n, 8), [9n]);
  calls.length = 0; available = true;
  assert.equal((await run(10n)).complete, true);
  assert.deepEqual(calls, [9n]);
});

for (const holeCount of [1, 72]) test(`Apyx 600 轮含 ${holeCount} 个连续空洞，重启后仍扫描到第一轮并轮流重试`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-retry-'));
  const base = 1n << 64n;
  const point = (n: bigint) => ({ roundId: String(base + n), at: Number(n) * 1_000, cr: 1 });
  let store = createApyxStore({ dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.upsertOracleRounds([point(600n)]);
  store.close();
  const old = new DatabaseSync(join(dir, APYX_DB_FILE));
  old.exec("INSERT INTO oracle_coverage VALUES('1','600','600'); DROP TABLE oracle_scan; DROP TABLE oracle_retry;");
  old.close();
  store = createApyxStore({ dir });
  const holes = new Set(Array.from({ length: holeCount }, (_, i) => 599n - BigInt(i)));
  const attempted: bigint[] = [];
  async function poll(head = 600n, maxBatches = 3) {
    const result = await advanceOracleBackfill({
      head: base + head, store, batchSize: 50, maxBatches, pauseMs: 0, scanBudget: 119,
      signal: new AbortController().signal, stopped: () => false,
      rpc: { async fetchOracleRoundsBatch(ids) {
        assert.ok(ids.length <= 50);
        const rounds = ids.map(id => id - base);
        attempted.push(...rounds);
        return rounds.filter(n => !holes.has(n)).map(point);
      } },
    });
    assert.ok(result.scanned <= 119 && result.requests <= maxBatches);
    return result.complete;
  }
  for (let i = 0; i < 20; i++) {
    assert.equal(await poll(), false);
    if (i === 2) { store.close(); store = createApyxStore({ dir }); }
  }
  assert.ok(attempted.includes(343n) && attempted.includes(1n));
  assert.equal(store.status().oracleRounds, 600 - holeCount);
  assert.equal(await poll(343n), true, '更高处的空洞不影响回退到的 head');
  if (holeCount > 1) {
    const recovered = 600n - BigInt(holeCount);
    holes.delete(recovered);
    for (let i = 0; i < 3; i++) assert.equal(await poll(600n, 1), false);
    assert.ok(store.hasOracleRound(String(base + recovered)), '队首整批仍不可读时，后排已恢复的编号也有重试机会');
  }
  holes.clear();
  for (let i = 0; i < 3 && !await poll(600n, 1); i++) { /* 跨轮共享恢复进度 */ }
  assert.equal(await poll(600n, 0), true);
  assert.equal(store.status().oracleRounds, 600);
});
