import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgyCliRunner, createAiExecutionGate, withAiExecutionGate, type AiRunResult } from '../src/ai/agy-runner.ts';
import { dailyReportModule } from '../src/daily-report/module.ts';
import { createDailyReportService } from '../src/daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../src/daily-report/store.ts';
import type { Executor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import type { Store } from '../src/store.ts';

// The parent exits only after its child has inherited both pipes and installed the TERM handler.
// On Linux the stubborn child cannot exit from EPIPE, so closing the pipes alone cannot pass this test.
const descendant = `
  const fs = require('node:fs');
  process.on('SIGTERM', () => {
    fs.writeFileSync('term', '1');
    if (process.argv[1] === 'timeout') process.exit(0);
  });
  if (process.platform === 'win32') {
    process.stdout.on('error', () => process.exit(0));
    setInterval(() => process.stdout.write(' '), 30);
  }
  setTimeout(() => process.exit(99), 12000);
  fs.writeFileSync('tree', process.ppid + ' ' + process.pid);
  process.send('ready');
`;
const parent = `
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, process.argv[2]], {
    // A regular Node child on Windows dies with its parent. Keep the Windows pipe fixture alive explicitly.
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true, detached: process.platform === 'win32',
  });
  child.once('message', () => process.exit(0));
`;

async function waitUntil(done: () => boolean, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  while (!done()) {
    assert.ok(performance.now() < deadline, '等待子进程或模块收尾超时');
    await delay(10);
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  return true;
}

for (const scenario of ['timeout', 'cancelled', 'missing-close'] as const) {
  const missingClose = scenario === 'missing-close';
  const cause = missingClose ? 'cancelled' : scenario;
  test(`agy 父进程已退出且后代持有双管道，${scenario} 有界收尾，日报关闭后才释放租约`, { timeout: 15_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-agy-stop-'));
    const workDir = join(dir, 'work');
    const script = join(dir, 'parent.cjs');
    writeFileSync(script, parent);
    const started = performance.now();
    const events: string[] = [];
    const mark = (name: string) => events.push(`${name} +${Math.round(performance.now() - started)}ms`);
    const gate = createAiExecutionGate();
    const cli = createAgyCliRunner({ bin: process.execPath, baseArgs: [script, cause], workDir, timeoutGraceMs: 0 });
    let child!: ChildProcessWithoutNullStreams;
    let grandchild = 0;
    let releaseClose: (() => void) | undefined;
    const results: AiRunResult[] = [];
    const spawned = channel('child_process');
    const observe = (message: unknown) => {
      child = (message as { process: ChildProcessWithoutNullStreams }).process;
      child.once('exit', () => mark('exit'));
      child.once('close', () => mark('close'));
    };
    const timeoutMs = cause === 'timeout' ? 1_500 : 30_000;
    let runStarted = 0;
    const runner = withAiExecutionGate({
      ...cli,
      async run(request) {
        runStarted = performance.now();
        // Observe only this synchronous spawn, never a process created by another test or by teardown.
        spawned.subscribe(observe);
        let pending: Promise<AiRunResult>;
        try { pending = cli.run({ ...request, timeoutMs }); }
        finally { spawned.unsubscribe(observe); }
        const result = await pending;
        results.push(result);
        mark('settled');
        return result;
      },
    }, gate);
    const store = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));
    const service = createDailyReportService({ store, runner, collectors: {}, dir });
    const report = dailyReportModule(service);
    const runtime = runExecutor({
      dir, port: 0, startedMessage: 'test', drainMs: 300, passes: [],
      executor: {
        budgets: { leaseTtlMs: 60_000 }, retired: false, acquire: () => true,
        maintain() {}, stopSending() {}, close() { mark('lease-released'); },
      } as unknown as Executor,
      store: { maintainWal: () => ({ walBytes: 0 }), close() { mark('store-closed'); } } as unknown as Store,
      onStopping() { mark('stop'); report.beginStop!(); report.beginStop!(); },
      async onStopped() { await service.close(); mark('report-closed'); },
    });
    t.after(async () => {
      // A failed guard assertion must not leave teardown waiting on the very event this case withholds.
      if (!results.length) releaseClose?.();
      if (grandchild && alive(grandchild)) process.kill(grandchild, 'SIGKILL');
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    service.refresh();
    await waitUntil(() => !!child && child.exitCode !== null, 4_000);
    const [leader, descendantPid] = readFileSync(join(workDir, 'tree'), 'utf8').split(' ').map(Number);
    assert.equal(child.pid, leader);
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 1 && descendantPid !== process.pid);
    grandchild = descendantPid;
    assert.equal(child.exitCode, 0);
    assert.ok(alive(grandchild) && !child.stdout.destroyed && !child.stderr.destroyed);
    assert.ok(gate.busy);
    if (missingClose) {
      // Drop only this exited child's close event. Leave its streams, other children and the global emitter intact.
      const emit = child.emit.bind(child);
      t.mock.method(child, 'emit', (event: string | symbol, ...args: unknown[]) => {
        if (event !== 'close') return emit(event, ...args);
        mark('close-dropped');
        releaseClose = () => emit(event, ...args);
        return false;
      });
    }
    const deadline = cause === 'timeout' ? runStarted + timeoutMs : performance.now();
    if (cause === 'timeout') await waitUntil(() => results.length > 0, timeoutMs + 5_000);
    const stopped = runtime.shutdown();
    if (missingClose) await waitUntil(() => results.length > 0, 5_000);
    await stopped;
    const elapsed = performance.now() - deadline;
    t.diagnostic(`PID ${process.pid} → ${leader} → ${grandchild}, ${events.join(', ')}, 中止至停服 ${Math.round(elapsed)}ms`);
    assert.ok(elapsed >= -10 && elapsed < 5_000, '3 秒终止和 1.5 秒收尾后只允许少量调度偏差');
    if (missingClose) assert.ok(elapsed >= 4_450, '缺少 close 时应等完 3 秒终止和 1.5 秒收尾宽限期');
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.ok, false);
    assert.equal(result.kind, cause);
    assert.deepEqual(events.map(event => event.split(' ')[0]), [
      'exit', ...(cause === 'cancelled' ? ['stop'] : []), missingClose ? 'close-dropped' : 'close', 'settled',
      ...(cause === 'timeout' ? ['stop'] : []), 'report-closed', 'lease-released', 'store-closed',
    ]);
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
    if (process.platform !== 'win32') assert.ok(existsSync(join(workDir, 'term')), '后代必须收到发给独立进程组的 SIGTERM');
    await waitUntil(() => !alive(grandchild), 1_000);
    grandchild = 0;
    assert.equal(gate.busy, false);
    assert.deepEqual(readdirSync(workDir).filter(name => name.startsWith('schema-')), []);
  });
}
