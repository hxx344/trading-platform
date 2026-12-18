// Deterministic LIFO lifecycle manager, fail-closed switch probes, and safe SQLite row readers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readExecutorEventRows } from '../src/service/alerts-assembly.ts';
import { createServiceLifecycle, runIsolatedShutdownSteps } from '../src/service/lifecycle.ts';
import { alertModuleSwitchBlockers, dailyReportSwitchBlockers, replaySwitchBlockers } from '../src/service/module-registry.ts';
import { readStoredMainnetAccounts } from '../src/service/native-accounts-assembly.ts';

test('生命周期：正常停服按 drain(LIFO/并发) -> flush(FIFO) -> close(LIFO, 跳过 runtimeOwned) 顺序执行并幂等', async () => {
  const order: string[] = [];
  const lifecycle = createServiceLifecycle();

  lifecycle.register('oil.locks', () => { order.push('close:oil.locks'); });
  lifecycle.register('store', () => { order.push('close:store'); }, { runtimeOwned: true });
  lifecycle.register('executor', () => { order.push('close:executor'); }, { runtimeOwned: true });
  lifecycle.register('notifier', () => { order.push('close:notifier'); });
  lifecycle.register('summary', () => { order.push('close:summary'); });
  lifecycle.registerFlush('notifier.flush', () => { order.push('flush:notifier'); });
  lifecycle.registerFlush('readTokens.flush', () => { order.push('flush:readTokens'); });
  lifecycle.register('capYt', () => { order.push('drain:capYt'); }, { phase: 'drain' });
  lifecycle.registerParallelDrain('apyx+exdiv', [
    { label: 'apyx.drain', run: async () => { await new Promise(r => setTimeout(r, 15)); order.push('drain:apyx'); } },
    { label: 'exdiv.drain', run: async () => { await new Promise(r => setTimeout(r, 5)); order.push('drain:exdiv'); } },
  ]);
  lifecycle.register('crossEx', () => { order.push('drain:crossEx'); }, { phase: 'drain' });

  const errors = await lifecycle.closeAll({ mode: 'shutdown', log: () => undefined });
  assert.deepEqual(errors, []);
  assert.deepEqual(order, [
    'drain:crossEx',
    'drain:exdiv',
    'drain:apyx',
    'drain:capYt',
    'flush:notifier',
    'flush:readTokens',
    'close:summary',
    'close:notifier',
    'close:oil.locks',
  ]);

  // Idempotent: second call does nothing.
  const second = await lifecycle.closeAll({ mode: 'shutdown', log: () => undefined });
  assert.deepEqual(second, []);
  assert.equal(order.length, 9);
});

test('生命周期：启动中途失败回滚按严格 LIFO 关闭全部已注册资源（含 runtimeOwned），跳过 flush 且隔离全部异常', async () => {
  const order: string[] = [];
  const logs: string[] = [];
  const lifecycle = createServiceLifecycle();

  lifecycle.register('oil.locks', () => { order.push('oil.locks'); });
  lifecycle.register('store', () => { order.push('store'); }, { runtimeOwned: true });
  lifecycle.register('executor', () => { order.push('executor'); }, { runtimeOwned: true });
  lifecycle.register('notifier', () => { order.push('notifier'); throw new Error('notifier fail'); });
  lifecycle.register('summary', () => { order.push('summary'); throw new Error('summary fail'); });
  lifecycle.registerFlush('notifier.flush', () => { order.push('flush:should-skip'); });
  lifecycle.register('crossEx', async () => { order.push('crossEx'); throw new Error('crossEx fail'); }, { phase: 'drain' });

  const errors = await lifecycle.closeAll({ mode: 'rollback', log: line => logs.push(line) });
  assert.deepEqual(order, ['crossEx', 'summary', 'notifier', 'executor', 'store', 'oil.locks']);
  assert.deepEqual(errors, [
    { label: 'crossEx', error: 'crossEx fail' },
    { label: 'summary', error: 'summary fail' },
    { label: 'notifier', error: 'notifier fail' },
  ]);
  assert.equal(logs.length, 3);
  assert.ok(!order.includes('flush:should-skip'));
});

test('生命周期：并行 drain 组内成员报错互相隔离，返回全部 LifecycleError 且不阻断同组成员与后续步骤', async () => {
  const logs: string[] = [];
  const order: string[] = [];
  const lifecycle = createServiceLifecycle();
  lifecycle.register('base', () => { order.push('base'); });
  lifecycle.registerParallelDrain('pair-drain', [
    { label: 'first', run: () => { throw new Error('first boom'); } },
    { label: 'second', run: async () => { order.push('second'); } },
  ]);

  const errors = await lifecycle.closeAll({ mode: 'shutdown', log: line => logs.push(line) });
  assert.deepEqual(errors, [{ label: 'first', error: 'first boom' }]);
  assert.deepEqual(order, ['second', 'base']);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /停机清理 first 失败：first boom/);
});

test('生命周期：parallelGroup 即时登记在启动中途失败回滚时零泄漏清理，并经空 log 完整返回并发成员异常', async () => {
  // 1) Mid-startup failure after registering apyx.drain (parallelGroup: 'live-drain') before exdivArb is ever created.
  const partialOrder: string[] = [];
  const partialLifecycle = createServiceLifecycle();
  partialLifecycle.register('oil.locks', () => { partialOrder.push('oil.locks'); });
  partialLifecycle.register('apyx.drain', () => {
    partialOrder.push('apyx.drain');
    throw new Error('apyx rollback boom');
  }, { phase: 'drain', parallelGroup: 'live-drain' });
  partialLifecycle.register('capYt.close', () => { partialOrder.push('capYt.close'); }, { phase: 'drain' });

  const partialErrors = await partialLifecycle.closeAll({ mode: 'rollback', log: () => undefined });
  assert.deepEqual(partialOrder, ['capYt.close', 'apyx.drain', 'oil.locks']);
  assert.deepEqual(partialErrors, [{ label: 'apyx.drain', error: 'apyx rollback boom' }]);

  // 2) Full pair registered at separate points into the same parallelGroup runs concurrently and reports rejected members in rollback.
  const rollbackOrder: string[] = [];
  const fullRollback = createServiceLifecycle();
  fullRollback.register('oil.locks', () => { rollbackOrder.push('oil.locks'); });
  fullRollback.register('apyx.drain', async () => {
    await new Promise(r => setTimeout(r, 15));
    rollbackOrder.push('apyx.drain');
  }, { phase: 'drain', parallelGroup: 'live-drain' });
  fullRollback.register('cexWick.drain', () => { rollbackOrder.push('cexWick.drain'); }, { phase: 'drain' });
  fullRollback.register('exdivArb.drain', async () => {
    await new Promise(r => setTimeout(r, 5));
    rollbackOrder.push('exdivArb.drain');
    throw new Error('exdiv rollback boom');
  }, { phase: 'drain', parallelGroup: 'live-drain' });

  const fullErrors = await fullRollback.closeAll({ mode: 'rollback', log: () => undefined });
  assert.deepEqual(rollbackOrder, ['exdivArb.drain', 'apyx.drain', 'cexWick.drain', 'oil.locks']);
  assert.deepEqual(fullErrors, [{ label: 'exdivArb.drain', error: 'exdiv rollback boom' }]);
  assert.deepEqual(await fullRollback.closeAll({ mode: 'rollback', log: () => undefined }), []);
});

test('runIsolatedShutdownSteps 兼容导出：顺序隔离每一步异常', async () => {
  const ran: string[] = [];
  const errors = await runIsolatedShutdownSteps([
    { label: 'a', run: () => { ran.push('a'); throw new Error('boom-a'); } },
    { label: 'b', run: () => { ran.push('b'); } },
  ], () => undefined);
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(errors, [{ label: 'a', error: 'boom-a' }]);
});

test('新增开关 fail-closed 忙碌探测：告警模块、AI 日报与离线回放均在不可读或活跃态拦截', () => {
  assert.match(
    alertModuleSwitchBlockers('资金费套利', '「资金费套利」页', () => undefined).join(''),
    /告警状态不可读/,
  );
  assert.match(
    alertModuleSwitchBlockers('资金费套利', '「资金费套利」页', () => ({ storageAvailable: false, storageError: 'SQLITE_BUSY', config: { enabled: false } })).join(''),
    /存储不可用.*SQLITE_BUSY/,
  );
  assert.match(
    alertModuleSwitchBlockers('资金费套利', '「资金费套利」页', () => ({ storageAvailable: true, storageError: null, config: { enabled: true } })).join(''),
    /飞书告警仍在启用中/,
  );
  assert.deepEqual(
    alertModuleSwitchBlockers('资金费套利', '「资金费套利」页', () => ({ storageAvailable: true, storageError: null, config: { enabled: false } })),
    [],
  );

  // Daily report fail-closed checks
  const unavailableDr = dailyReportSwitchBlockers({
    view: () => ({ available: false, storeError: 'disk err', running: null, settings: { enabled: false } }) as ReturnType<import('../src/daily-report/service.ts').DailyReportService['view']>,
  }, () => 0);
  assert.match(unavailableDr.join(''), /存储不可用.*disk err/);

  const busyDr = dailyReportSwitchBlockers({
    view: () => ({
      available: true,
      storeError: null,
      running: { runId: 'r1', trigger: 'manual', reportDate: '2026-12-18', startedAt: 1 },
      settings: { enabled: true },
    }) as ReturnType<import('../src/daily-report/service.ts').DailyReportService['view']>,
  }, () => 2);
  assert.equal(busyDr.length, 3);
  assert.match(busyDr[0]!, /正在生成中.*手动任务 2026-12-18/);
  assert.match(busyDr[1]!, /2 条日报正在重新推送飞书/);
  assert.match(busyDr[2]!, /定时任务仍在启用中/);

  const idleDr = dailyReportSwitchBlockers({
    view: () => ({ available: true, storeError: null, running: null, settings: { enabled: false } }) as ReturnType<import('../src/daily-report/service.ts').DailyReportService['view']>,
  }, () => 0);
  assert.deepEqual(idleDr, []);

  // Replay fail-closed checks
  assert.deepEqual(replaySwitchBlockers(() => 0), []);
  assert.match(replaySwitchBlockers(() => 1).join(''), /1 个离线回放模拟任务正在运行/);
});

test('SQLite 安全行映射：readExecutorEventRows 与 readStoredMainnetAccounts 准确解析并过滤畸形行', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE events(seq INTEGER, type TEXT, at INTEGER, json TEXT, job_id TEXT)');
    db.exec("INSERT INTO events VALUES (1, 'job-created', 1000, '{}', 'j1'), (2, 'note', 2000, '{}', NULL)");
    assert.deepEqual(readExecutorEventRows(db, 0, 10), [
      { seq: 1, type: 'job-created', at: 1000, json: '{}', jobId: 'j1' },
      { seq: 2, type: 'note', at: 2000, json: '{}', jobId: null },
    ]);

    db.exec('CREATE TABLE accounts(venue TEXT, environment TEXT, account_id TEXT, account_mode TEXT, credential_version INTEGER)');
    db.exec("INSERT INTO accounts VALUES ('binance', 'mainnet', 'acc1', 'one-way', 2), ('unknown', 'mainnet', 'acc2', 'one-way', 1)");
    assert.deepEqual(readStoredMainnetAccounts(db), [
      { venue: 'binance', environment: 'mainnet', accountId: 'acc1', accountMode: 'one-way', credentialVersion: 2 },
    ]);
  } finally {
    db.close();
  }
});

test('部署与安装脚本静态契约：src/service/main.ts 保留 hash-password 与 check-config 入口字面锚点', () => {
  const mainSource = readFileSync(fileURLToPath(new URL('../src/service/main.ts', import.meta.url)), 'utf8');
  assert.ok(mainSource.includes("'hash-password'"), "src/service/main.ts must keep 'hash-password' for install.sh --set-password compatibility");
  assert.equal(
    mainSource.split("if (values['check-config']) {").length - 1,
    1,
    "src/service/main.ts must keep exactly one if (values['check-config']) { branch for deploy/test-install.sh instrumentation",
  );
});
