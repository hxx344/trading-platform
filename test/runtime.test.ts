// The shared run loop with a stand-in executor: an orderly stop sends nothing new, lets a pass that is writing finish
// before the lease is handed back, and a process without the jobs pass still prunes history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExecutor } from '../src/runtime.ts';
import type { Executor } from '../src/executor.ts';
import type { Store } from '../src/store.ts';

function standIn(writeMs: number) {
  const events: string[] = [];
  let maintained = 0, writing: Promise<void> | null = null;
  const executor = {
    budgets: { leaseTtlMs: 60_000 },
    retired: false,
    acquire: () => true,
    // The first jobs pass is a write that takes writeMs; later passes return at once.
    tickJobs: () => {
      if (writing) return Promise.resolve();
      events.push('write-start');
      writing = new Promise(resolve => setTimeout(() => { events.push('write-done'); resolve(); }, writeMs));
      return writing;
    },
    maintain: () => { maintained++; },
    stopSending: () => { events.push('stop-sending'); },
    close: () => { events.push('close'); },
  } as unknown as Executor;
  const store = { maintainWal: () => ({ walBytes: 0 }), close: () => { events.push('store-close'); } } as unknown as Store;
  return { executor, store, events, maintained: () => maintained };
}

test('续租心跳先发现失效，运行日志和单次停止通知收到同一份现场', { timeout: 5_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-heartbeat-'));
  const { executor, store } = standIn(0);
  const detail = '写入租约已失去（续租超时），持有者未变化';
  const lines: string[] = [], stops: [string, string][] = [];
  const exitCode = process.exitCode;
  const run = runExecutor({
    executor: { ...executor, budgets: { ...executor.budgets, leaseTtlMs: 60 }, acquire: () => false, leaseLossDetail: detail },
    store, dir, port: 0, passes: [], startedMessage: 'test', log: line => lines.push(line),
    onStopping: (reason, message) => stops.push([reason, message]),
  });
  t.after(async () => { await run.shutdown(); process.exitCode = exitCode; rmSync(dir, { recursive: true, force: true }); });
  await run.done;
  assert.deepEqual(stops, [['lease-lost', detail]]);
  assert.deepEqual(lines.filter(line => line === detail), [detail]);
  assert.equal(process.exitCode, 1);
});

async function stopDuringWrite(drainMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-runtime-'));
  const { executor, store, events } = standIn(300);
  const lines: string[] = [];
  try {
    const run = runExecutor({ executor, store, dir, port: 0, passes: ['jobs'], startedMessage: 'test', drainMs, log: line => lines.push(line) });
    for (let i = 0; i < 50 && !events.includes('write-start'); i++) await new Promise(resolve => setTimeout(resolve, 5));
    await run.shutdown();
    return { events, lines };
  } finally {
    process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const when of ['停止前', '收尾中'] as const) {
  test(`写入校验在${when}发现失租，停止信号与在途循环都不会丢失或重复报告`, { timeout: 5_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-lease-stop-'));
    const { executor, store } = standIn(0);
    let finishPass!: () => void;
    const pass = new Promise<void>(resolve => { finishPass = resolve; });
    const detail = '写入租约已失去（其他实例已接管），持有者已变化';
    let loss: string | null = null, late: string | null = null;
    const stops: [string, string][] = [], lines: string[] = [];
    const exitCode = process.exitCode;
    const run = runExecutor({
      executor: { ...executor, get retired() { return loss !== null; }, get leaseLossDetail() { return loss; }, tickJobs: () => pass },
      store, dir, port: 0, passes: ['jobs'], drainMs: 2_000, startedMessage: 'test', log: line => lines.push(line),
      onStopping: (reason, message) => stops.push([reason, message]), onStopped: info => { late = info; },
    });
    t.after(async () => { finishPass(); await run.shutdown(); process.exitCode = exitCode; rmSync(dir, { recursive: true, force: true }); });
    if (when === '停止前') loss = detail;
    const stopped = run.shutdown();
    loss = detail;
    finishPass();
    await stopped;
    assert.deepEqual(stops, when === '停止前' ? [['lease-lost', detail]] : [['signal', '']]);
    assert.equal(late, when === '收尾中' ? detail : null);
    assert.deepEqual(lines.filter(line => line === detail), [detail]);
  });
}

test('运行循环：停止时先等进行中的写入完成再交还租约；没有两腿任务循环时也清理历史', async () => {
  const drained = await stopDuringWrite(5_000);
  assert.deepEqual(drained.events, ['write-start', 'stop-sending', 'write-done', 'close', 'store-close']);

  // Without draining (the prototype entry), the lease goes first and the write ends after it.
  const immediate = await stopDuringWrite(0);
  assert.deepEqual(immediate.events, ['write-start', 'close', 'write-done', 'store-close']);

  // A write that outlasts the drain limit is left to the next start, and the operator is told.
  const dir = mkdtempSync(join(tmpdir(), 'tp-runtime-'));
  const slow = standIn(400);
  const lines: string[] = [];
  try {
    const run = runExecutor({ executor: slow.executor, store: slow.store, dir, port: 0, passes: ['jobs'], startedMessage: 'test', drainMs: 100, log: line => lines.push(line) });
    for (let i = 0; i < 50 && !slow.events.includes('write-start'); i++) await new Promise(resolve => setTimeout(resolve, 5));
    await run.shutdown();
    assert.deepEqual(slow.events.slice(0, 3), ['write-start', 'stop-sending', 'close']);
    assert.ok(lines.some(line => /仍有循环未结束/.test(line)));
  } finally {
    process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }

  // A service without two-leg markets runs no pass at all and still prunes history on its own schedule.
  const idleDir = mkdtempSync(join(tmpdir(), 'tp-runtime-'));
  const idle = standIn(0);
  try {
    const run = runExecutor({ executor: idle.executor, store: idle.store, dir: idleDir, port: 0, passes: [], startedMessage: 'test', drainMs: 1_000, log: () => undefined });
    for (let i = 0; i < 50 && idle.maintained() < 1; i++) await new Promise(resolve => setTimeout(resolve, 5));
    await run.shutdown();
    assert.ok(idle.maintained() >= 1, '服务进程应运行历史清理');
    assert.ok(!idle.events.includes('write-start'), '没有两腿任务循环时不跑任务轮');
  } finally {
    process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGTERM');
    rmSync(idleDir, { recursive: true, force: true });
  }
});

test('没有两腿任务循环时，历史清理每轮先取租约：取不到就不再清理，并按失去租约停止', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-prune-lease-'));
  const { executor, store, maintained } = standIn(0);
  const detail = '写入租约已失去（其他实例已接管），持有者已变化';
  let rounds = 0, lost = false;
  const stops: [string, string][] = [];
  const exitCode = process.exitCode;
  const run = runExecutor({
    executor: {
      ...executor,
      // The first round holds the lease; the second finds it taken over, the way Executor.acquire retires itself.
      acquire: () => { rounds++; if (rounds >= 2) lost = true; return !lost; },
      get retired() { return lost; }, get leaseLossDetail() { return lost ? detail : null; },
    },
    store, dir, port: 0, passes: [], startedMessage: 'test', log: () => undefined,
    onStopping: (reason, message) => stops.push([reason, message]),
  });
  t.after(async () => { await run.shutdown(); process.exitCode = exitCode; process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGTERM'); rmSync(dir, { recursive: true, force: true }); });
  await run.done;
  assert.equal(maintained(), 1, '失去租约后的那一轮不应再清理历史');
  assert.ok(rounds >= 2);
  assert.deepEqual(stops, [['lease-lost', detail]]);
  assert.equal(process.exitCode, 1);
});

test('P1-B1: 永不退出循环超时后仍必执行 onStopped 与 store.close()，且 executor.close() 延后至外部模块停机完成之后', { timeout: 5_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-runtime-p1b1-'));
  const events: string[] = [];
  const lines: string[] = [];
  const { executor, store } = standIn(0);
  const run = runExecutor({
    executor: {
      ...executor,
      tickJobs: () => {
        events.push('hung-start');
        return new Promise<void>(() => { /* intentionally never resolves */ });
      },
      stopSending: () => { events.push('stop-sending'); },
      close: () => { events.push('executor-close'); },
    },
    store: {
      ...store,
      close: () => { events.push('store-close'); },
    },
    dir,
    port: 0,
    passes: ['jobs'],
    drainMs: 80,
    postDrainGraceMs: 120,
    startedMessage: 'test',
    log: line => lines.push(line),
    onStopped: async () => {
      events.push('onStopped-start');
      await new Promise(resolve => setTimeout(resolve, 30));
      events.push('onStopped-done');
    },
  });
  t.after(() => {
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < 50 && !events.includes('hung-start'); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const startedAt = performance.now();
  await run.shutdown('signal');
  const elapsedMs = performance.now() - startedAt;

  assert.ok(elapsedMs < 2_000, `有界宽限必须按时退出，实际耗时 ${Math.round(elapsedMs)} ms`);
  assert.deepEqual(events, ['hung-start', 'stop-sending', 'onStopped-start', 'onStopped-done', 'executor-close', 'store-close']);
  assert.ok(lines.some(line => /仍有循环未结束/.test(line)));
  assert.ok(lines.some(line => /停止宽限.*仍有循环未退出/.test(line)));
});
