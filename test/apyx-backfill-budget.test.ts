import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { measureBackfill } from '../scripts/measure-apyx-backfill.ts';
import { advanceOracleBackfill } from '../src/apyx/backfill.ts';
import { createApyxStore } from '../src/apyx/store.ts';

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
  assert.deepEqual(store.oracleCoverage('1'), { low: 8n, high: 10n });
  store.close(); store = createApyxStore({ dir });
  fetch = async ids => [point(ids[0]!), { ...point(ids[1]!), cr: 0 }, point(base * 2n + 4n)];
  assert.equal((await run(base + 10n)).complete, false);
  assert.deepEqual(store.oracleCoverage('1'), { low: 6n, high: 10n });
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
  assert.deepEqual(store.oracleCoverage('1'), { low: 1n, high: 12n });
  assert.deepEqual(store.oracleCoverage('2'), { low: 1n, high: 2n });
});
