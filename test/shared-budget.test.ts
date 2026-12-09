// SharedRequestBudget (docs/aster-wick.md 17.4): same answers as RequestBudget, one allowance across threads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { AsterClient, IP_CEILING, RequestBudget } from '../src/live/aster-client.ts';
import { SHARED_BUDGET_BYTES, SharedRequestBudget } from '../src/live/shared-budget.ts';

const clock = (start = 1_800_000_000_000) => {
  let at = start;
  return { now: () => at, advance: (ms: number) => { at += ms; } };
};

test('共享额度：与 RequestBudget 对同一序列给出相同的放行、拒绝与状态', () => {
  const a = clock(), b = clock();
  const plain = new RequestBudget({ limitPerMinute: 300, adlReserve: 100, now: a.now });
  const shared = new SharedRequestBudget({ limitPerMinute: 300, adlReserve: 100, now: b.now });
  const steps: ((budget: RequestBudget | SharedRequestBudget) => unknown)[] = [
    x => x.take(150, 'normal'),
    x => x.take(60, 'normal'), // 210 > 200 (limit minus ADL reserve)
    x => x.take(50, 'normal'),
    x => x.take(60, 'adl'), // ADL may use the reserve
    x => x.take(60, 'adl'), // 320 > 300
    x => x.state(),
    x => { x.observe(IP_CEILING - 5); return x.take(10, 'normal'); }, // venue-reported IP weight
    x => { x.observe(10); return x.state().ipUsedThisMinute; }, // highest report of the minute counts
    x => x.take(10, 'adl'), // the ADL ceiling is higher
    x => { x.cooldown(30_000, '测试 HTTP 429'); return x.take(1, 'adl'); },
    x => { x.cooldown(5_000, '更短的不覆盖'); return x.state(); },
  ];
  for (const [index, step] of steps.entries()) {
    assert.deepEqual(step(shared), step(plain), `第 ${index + 1} 步`);
    a.advance(250); b.advance(250);
  }
  a.advance(61_000); b.advance(61_000);
  assert.deepEqual(shared.state(), plain.state(), '一分钟后权重与冷却都已释放');
  assert.equal(shared.take(200, 'normal'), null);
});

test('共享额度：按 100 毫秒分桶，过期权重最多晚 100 毫秒释放，只会更保守', () => {
  const c = clock(1_800_000_000_050);
  const budget = new SharedRequestBudget({ limitPerMinute: 200, adlReserve: 0, now: c.now });
  assert.equal(budget.take(200, 'normal'), null);
  c.advance(60_000);
  assert.notEqual(budget.take(1, 'normal'), null, '同一桶在 60 秒整时仍计入');
  c.advance(60);
  assert.equal(budget.state().usedLastMinute, 0);
  assert.equal(budget.take(1, 'normal'), null);
});

test('共享额度：attach 只接受本类创建的内存块', () => {
  assert.throws(() => SharedRequestBudget.attach(new ArrayBuffer(SHARED_BUDGET_BYTES)));
  assert.throws(() => SharedRequestBudget.attach(new SharedArrayBuffer(16)));
  assert.throws(() => SharedRequestBudget.attach(new SharedArrayBuffer(SHARED_BUDGET_BYTES)), /版本/);
  const owner = new SharedRequestBudget({ limitPerMinute: 500, adlReserve: 50 });
  const view = SharedRequestBudget.attach(owner.buffer);
  assert.equal(view.limitPerMinute, 500);
  assert.equal(view.adlReserve, 50);
  assert.equal(view.take(40, 'normal'), null);
  assert.equal(owner.state().usedLastMinute, 40);
  view.cooldown(10_000, '另一线程的冷却');
  assert.match(owner.take(1, 'adl') ?? '', /另一线程的冷却/);
});

test('共享额度：持锁线程中途消失时 50 毫秒后接管锁，不会卡死主线程', () => {
  const budget = new SharedRequestBudget({ limitPerMinute: 500, adlReserve: 0 });
  const lockWord = new Int32Array(budget.buffer, 0, 2);
  Atomics.store(lockWord, 0, 1); // a worker terminated inside the critical section
  const started = performance.now();
  assert.equal(budget.take(5, 'normal'), null);
  assert.ok(performance.now() - started < 2_000);
  assert.equal(budget.lockSteals, 1);
  assert.equal(Atomics.load(lockWord, 0), 0, '接管后正常释放');
  assert.equal(budget.state().usedLastMinute, 5);
});

test('共享额度：主线程与工作线程并发取用，总和不超过本进程上限', async () => {
  const budget = new SharedRequestBudget({ limitPerMinute: 2_000, adlReserve: 400 });
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    // Same layout as src/live/shared-budget.ts is exercised through the module in the main thread; here the worker
    // loads the module itself so both threads run the real code.
    import(workerData.module).then(({ SharedRequestBudget }) => {
      const view = SharedRequestBudget.attach(workerData.buffer);
      let granted = 0;
      for (let i = 0; i < 5000; i++) if (view.take(1, 'normal') === null) granted++;
      parentPort.postMessage(granted);
    });
  `, { eval: true, workerData: { buffer: budget.buffer, module: new URL('../src/live/shared-budget.ts', import.meta.url).href }, env: {} });
  let mainGranted = 0;
  const granted = new Promise<number>((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  for (let i = 0; i < 5000; i++) if (budget.take(1, 'normal') === null) mainGranted++;
  const workerGranted = await granted;
  await worker.terminate();
  assert.equal(mainGranted + workerGranted, 1_600, '两线程合计恰好用满 limit − adlReserve');
  assert.equal(budget.state().usedLastMinute, 1_600);
  assert.equal(budget.take(400, 'adl'), null, 'ADL 预留没有被挤占');
});

test('共享额度：AsterClient 接受共享额度，拒绝时不发出请求', async () => {
  let sent = 0;
  const budget = new SharedRequestBudget({ limitPerMinute: 100, adlReserve: 0 });
  const client = new AsterClient({ budget, fetchImpl: async () => { sent++; return new Response('{}', { status: 200 }); } });
  assert.equal(client.requestBudget, budget);
  budget.cooldown(60_000, '测试冷却');
  await assert.rejects(client.public('/fapi/v3/ping', {}, 1, 'normal', AbortSignal.timeout(1_000)), /冷却/);
  assert.equal(sent, 0);
});
