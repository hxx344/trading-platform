// Query the same state view as GET /api/goldoil/state. All persisted job and operation shapes come from a simulated fill.
import assert from 'node:assert/strict';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import test from 'node:test';
import type { Job, Operation } from '../src/legs/executor.ts';
import { goldoilViews, type OilRuntime } from '../src/service/oil.ts';
import { SIM_BINDINGS } from '../src/simulation.ts';
import { bindAccounts, createHarness, previewAndConfirm, settle } from './harness.ts';

const samples = process.env.GOLDOIL_SCALE_FULL === '1' ? 20 : 5;
type Seed = { job: Job; ops: Operation[] };
async function template(): Promise<Seed> {
  const h = createHarness();
  try {
    bindAccounts(h.ex);
    const { jobId } = await previewAndConfirm(h, { market: 'goldoil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000,
      legs: [{ venue: 'binance', symbol: 'CLUSDT', side: 'short', orderType: 'market', notional: '1000' },
        { venue: 'binance', symbol: 'XAUUSDT', side: 'long', orderType: 'market', notional: '1000' }] });
    assert.equal((await settle(h, jobId)).status, 'completed');
    const get = (row: unknown) => JSON.parse((row as { json: string }).json);
    return { job: get(h.store.db.prepare('SELECT json FROM jobs WHERE id=?').get(jobId)), ops: h.store.db.prepare('SELECT json FROM operations WHERE job_id=? ORDER BY leg').all(jobId).map(get) };
  } finally { h.dispose(); }
}

function history(db: DatabaseSync, seed: Seed, size: number) {
  const put = db.prepare('INSERT INTO jobs (id,status,final,version,created_at,updated_at,json) VALUES (?, ?,1,1,?,?,?)');
  const order = db.prepare('INSERT INTO operations (id,job_id,leg,venue,client_order_id,state,settled,version,json) VALUES (?,?,?,?,?,?,1,1,?)');
  const change = db.prepare('UPDATE operations SET version=version+1, state=?, settled=?, json=? WHERE id=?');
  const gold: { id: string; close: boolean; fill: number[]; unknown: boolean[] }[] = [];
  let next = 0;
  const op = (index: number, leg: number) => {
    const entry = gold[index]!, orig = seed.ops[leg]!, id = entry.id + '-' + leg;
    return { ...orig, id, jobId: entry.id, clientOrderId: id, filledQuantity: String(entry.fill[leg]), state: entry.unknown[leg] ? 'unknown' : orig.state };
  };
  const append = (isGold: boolean) => {
    const id = String(++next), index = gold.length, close = isGold && index % 5 === 0;
    const legs = isGold ? seed.job.legs : seed.job.legs.map(leg => ({ ...leg, symbol: leg.symbol === 'XAUUSDT' ? 'BZUSDT' : leg.symbol }));
    const job = { ...seed.job, id, action: close ? 'close' : 'open', legs, createdAt: next };
    put.run(id, job.status, next, next, JSON.stringify(job));
    if (isGold) {
      gold.push({ id, close, fill: close ? [5, 3] : [3, 1], unknown: [false, false] });
      for (const leg of [0, 1]) {
        const row = op(index, leg);
        order.run(row.id, id, leg, row.venue, row.clientOrderId, row.state, JSON.stringify(row));
      }
    }
  };
  db.exec('BEGIN');
  try { for (let i = 0; i < size; i++) append(i % 100 === 0); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
  return {
    add: () => append(true),
    update(unknown: boolean) {
      const entry = gold[1]!;
      entry.fill[1] = entry.fill[1]! + 1;
      entry.unknown[1] = unknown;
      const row = op(1, 1);
      change.run(row.state, unknown ? 0 : 1, JSON.stringify(row), row.id);
    },
    expected() {
      const qty = [0, 0], uncertain = gold.some(job => job.unknown[1]);
      for (const job of gold) for (const i of [0, 1]) qty[i] = Math.max(0, qty[i]! + (job.close ? -1 : 1) * job.fill[i]!);
      return { count: gold.length, held: { venue: 'binance', long: { XAUUSDT: String(qty[1]) }, short: { CLUSDT: String(qty[0]) },
        uncertain: { long: uncertain ? ['XAUUSDT'] : [], short: [] } }, ids: gold.slice(-20).reverse().map(job => job.id) };
    },
  };
}

test('金油 state 历史规模基线：1 千、1 万、10 万任务的冷读、热读、增量与恢复', async t => {
  const seed = await template();
  let reads = 0;
  for (const method of ['all', 'get'] as const) {
    const original = StatementSync.prototype[method];
    t.mock.method(StatementSync.prototype, method, function (this: StatementSync, ...args: unknown[]) { reads++; return Reflect.apply(original, this, args); });
  }
  const runtime = { config: { accounts: SIM_BINDINGS }, goldoil: { positionsView: () => ({ accounts: [] }) } } as unknown as OilRuntime;
  for (const size of [1_000, 10_000, 100_000]) {
    const h = createHarness();
    const writer = new DatabaseSync(h.file);
    try {
      bindAccounts(h.ex);
      const data = history(writer, seed, size);
      let state = goldoilViews(runtime, h.ex).state;
      for (const scenario of ['cold', 'hot', 'append', 'old-fill', 'unknown', 'restart']) {
        const ms: number[] = [], lag: number[] = [], heap: number[] = [], sql: number[] = [];
        for (let i = 0; i < samples; i++) {
          if (scenario === 'cold' || scenario === 'restart') {
            const old = h.store;
            state = goldoilViews(runtime, h.restart()).state;
            old.close();
          }
          if (scenario === 'append') data.add();
          if (scenario === 'old-fill' || scenario === 'unknown') data.update(scenario === 'unknown' && i % 2 === 0);
          const expected = data.expected(), before = reads, memory = process.memoryUsage().heapUsed;
          await yieldTurn();
          const start = performance.now(), heartbeat = yieldTurn().then(() => performance.now() - start);
          const result = state();
          ms.push(performance.now() - start);
          heap.push((process.memoryUsage().heapUsed - memory) / 1048576);
          sql.push(reads - before); lag.push(await heartbeat);
          assert.deepEqual(result.goldoilHeld[0], expected.held);
          assert.deepEqual(result.jobs.map(job => job.id), expected.ids);
          const cold = scenario === 'cold' || scenario === 'restart';
          assert.ok(sql.at(-1)! <= 160 + (cold ? 2 * expected.count : 0), '只重读新增或版本变化的任务');
        }
        const quantile = (values: number[], p: number) => +values.slice().sort((a, b) => a - b)[Math.ceil(samples * p) - 1]!.toFixed(2);
        const p95 = quantile(ms, 0.95);
        t.diagnostic(JSON.stringify({ size, scenario, samples, p50Ms: quantile(ms, 0.5), p95Ms: p95, p95LagMs: quantile(lag, 0.95), p95HeapDeltaMiB: quantile(heap, 0.95), maxSql: Math.max(...sql) }));
        assert.ok(p95 < (scenario === 'cold' || scenario === 'restart' ? 5_000 : 1_000), `${size} ${scenario} p95=${p95} ms`);
      }
    } finally { writer.close(); h.dispose(); }
  }
});
