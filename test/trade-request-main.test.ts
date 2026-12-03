import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { SIM_TRANSFER_PAIR } from '../src/simulation.ts';
import { bindAccounts, createHarness, openIntent, SESSION, settle, type Harness } from './harness.ts';

const nativeTicket = {
  symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
  automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' },
} as const;

async function status(h: Harness, domain: 'aster' | 'execution', operation: string, requestId: string, subject = SESSION) {
  return h.ex.tradeRequestReaders[domain].read({ domain, operation, requestId }, { subject, signal: new AbortController().signal });
}

test('主执行：任务回执与原号冲突跨清理、失租和接管保留', async t => {
  const h = createHarness({ budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const requestId = randomUUID(), body = { previewId: preview.id, requestId, confirmLive: true };
  const job = h.ex.confirm(body, SESSION).job;
  assert.equal((await settle(h, job.id)).status, 'completed');
  h.advance(91_000);
  h.ex.prune();
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(requestId), undefined);

  h.clock.now += 60_000; // No lease renewal.
  assert.throws(() => h.ex.confirm({ ...body, requestId: randomUUID() }, SESSION), /租约|写入权/i);
  const receipt = await status(h, 'execution', 'confirm', requestId);
  assert.equal(receipt.state, 'accepted');
  if (receipt.state === 'accepted') assert.equal(receipt.receipt.reference.id, job.id);
  const restart = h.restart();
  assert.equal(restart.acquire(), true);
  assert.equal(restart.confirm(body, SESSION).duplicate, true);
  assert.throws(() => restart.confirm({ ...body, previewId: randomUUID() }, SESSION), error => error instanceof ContractError && error.code === 'request_reused');
  assert.equal(restart.recentJobs(10).length, 1);
  assert.deepEqual(await status(h, 'execution', 'confirm', requestId, 'other-session'), { state: 'unknown' });
});

test('ASTER：接管后原开关回执有效，配对禁用后同号重放不再启用', async t => {
  const h = createHarness({ budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  const pairId = SIM_TRANSFER_PAIR.id;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const requestId = randomUUID(), body = { pairId, requestId, enabled: true };
  await h.ex.setTransferEnabled(body, SESSION);
  await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: false }, SESSION);
  h.advance(91_000);
  h.ex.prune();
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(requestId), undefined);
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  assert.equal((await h.ex.setTransferEnabled(body, SESSION)).enabled, false);
  assert.equal((await status(h, 'aster', 'transfer-switch', requestId)).state, 'accepted');
  assert.deepEqual(await status(h, 'aster', 'adl-config', requestId), { state: 'unknown' });
});

test('ASTER：旧配对从原主库取得稳定版本，拒绝过期配置在预期恢复及接管后仍有效', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const { id: pairId, config: expected } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  h.store.db.prepare("UPDATE transfer_pairs SET json=json_remove(json, '$.versionNonce') WHERE id=?").run(pairId);
  assert.equal(h.ex.transferPairs()[0]!.pairVersion, null);
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  const expectedPair = h.ex.transferPairs()[0]!.pairVersion;
  assert.match(expectedPair ?? '', /^[0-9a-f]{64}$/);
  const changed = { ...expected, threshold: '20' };
  const change = (before: typeof expected, config: typeof expected) =>
    h.ex.setTransferConfig({ pairId, expected: before, config, expectedPair, requestId: randomUUID() }, SESSION);
  assert.deepEqual(change(expected, changed).config, changed);
  const body = { pairId, expected, config: { ...expected, threshold: '30' }, expectedPair, requestId: randomUUID() };
  assert.throws(() => h.ex.setTransferConfig(body, SESSION), { code: 'config_changed' });
  assert.deepEqual(change(changed, expected).config, expected);
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  assert.equal(h.ex.transferPairs()[0]!.pairVersion, expectedPair);
  assert.deepEqual(await status(h, 'aster', 'transfer-config', body.requestId), { state: 'rejected', code: 'precondition_failed' });
  assert.throws(() => h.ex.setTransferConfig(body, SESSION), { code: 'config_changed' });
  assert.throws(() => h.ex.setTransferConfig({ ...body, config: changed }, SESSION), { code: 'request_reused' });
  assert.deepEqual(h.ex.transferPairs()[0]!.config, expected);
  assert.deepEqual(change(expected, body.config).config, body.config);
});

test('v0.166.2 与 v1：旧写者清理原命令后仍可查证且不能以旧编号写入', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供 v0.166.2 源码'); return; }
  const legacy = await import(pathToFileURL(join(oldSource, 'src/executor.ts')).href) as typeof import('../src/executor.ts');
  const legacyStore = await import(pathToFileURL(join(oldSource, 'src/store.ts')).href) as typeof import('../src/store.ts');
  const h = createHarness({ budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  const pairId = SIM_TRANSFER_PAIR.id;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const requestId = randomUUID(), body = { pairId, requestId, enabled: true };
  await h.ex.setTransferEnabled(body, SESSION);
  h.ex.close();
  const store = legacyStore.openStore(h.file);
  try {
    const old = legacy.createExecutor({ store, connectors: [h.binance, h.bybit], transfers: h.aster, now: () => h.clock.now, budgets: { historyRetentionMs: 60_000 } });
    assert.equal(old.acquire(), true);
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='native_spread_rules'").get(), undefined);
    await old.setTransferEnabled({ ...body, requestId: randomUUID(), enabled: false }, SESSION);
    for (let elapsed = 0; elapsed < 100_000; elapsed += 10_000) {
      h.clock.now += 10_000;
      assert.equal(old.acquire(), true);
    }
    assert.equal(old.prune().commands, 2);
    await assert.rejects(old.setTransferEnabled(body, SESSION), /request_reused/);
    assert.equal(old.transferPairs()[0]!.enabled, false);
    old.close();
  } finally { store.close(); }
  assert.equal(h.restart().acquire(), true);
  assert.equal((await status(h, 'aster', 'transfer-switch', requestId)).state, 'accepted');
  assert.equal((await h.ex.setTransferEnabled(body, SESSION)).enabled, false);
  const raw = new DatabaseSync(h.file, { readOnly: true });
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()!.n, h.store.schemaVersion());
  } finally { raw.close(); }
});

test('正式 v0.166.2 把配对从 A 换到同尾号 B 再换回 A，回升不复用旧代次', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供 v0.166.2 源码'); return; }
  const legacy = await import(pathToFileURL(join(oldSource, 'src/executor.ts')).href) as typeof import('../src/executor.ts');
  const legacyStore = await import(pathToFileURL(join(oldSource, 'src/store.ts')).href) as typeof import('../src/store.ts');
  const h = createHarness();
  t.after(() => h.dispose());
  const { id: pairId, pairVersion: expectedPair, config, long } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const next = { ...config, threshold: '20' };
  const enable = { pairId, requestId: randomUUID(), enabled: true, expectedPair };
  const configure = { pairId, requestId: randomUUID(), expectedPair, expected: config, config: next };
  const adl = { pairId, requestId: randomUUID(), expectedPair, autoReduce: true, batchNotional: '500' };
  const stopAdl = { ...adl, requestId: randomUUID(), autoReduce: false, stopOnly: true };
  await h.ex.setTransferEnabled(enable, SESSION);
  h.ex.setTransferConfig(configure, SESSION);
  h.ex.setAdlConfig(adl, SESSION);
  h.ex.setAdlConfig(stopAdl, SESSION);
  h.ex.close();

  const store = legacyStore.openStore(h.file);
  try {
    store.db.exec('PRAGMA recursive_triggers=ON');
    const old = legacy.createExecutor({ store, connectors: [h.binance, h.bybit], transfers: h.aster, adl: h.asterTrading, now: () => h.clock.now });
    assert.equal(old.acquire(), true);
    const pairRow = () => ({ ...store.db.prepare("SELECT version, json_extract(json, '$.versionNonce') AS nonce FROM transfer_pairs WHERE id=?").get(pairId)! });
    const before = pairRow();
    assert.equal(typeof before.nonce, 'string');
    const adjusted = { ...next, threshold: '25' };
    assert.deepEqual(old.setTransferConfig({ pairId, requestId: randomUUID(), expected: next, config: adjusted }, SESSION).config, adjusted);
    assert.deepEqual(pairRow(), { version: Number(before.version) + 1, nonce: before.nonce });
    assert.equal(old.setAdlConfig({ pairId, requestId: randomUUID(), autoReduce: true, batchNotional: '500' }, SESSION).config.autoReduce, true);

    const replacement = `0x${'d'.repeat(36)}${SIM_TRANSFER_PAIR.long.slice(-4)}`;
    assert.equal(old.registerTransferPair({ ...SIM_TRANSFER_PAIR, long: replacement }).long, long);
    assert.deepEqual(pairRow(), { version: Number(before.version) + 2, nonce: null });
    assert.equal(old.registerTransferPair(SIM_TRANSFER_PAIR).long, long);
    assert.deepEqual(pairRow(), { version: Number(before.version) + 3, nonce: null });
    const oldEnable = { pairId, requestId: randomUUID(), enabled: true };
    assert.equal((await old.setTransferEnabled(oldEnable, SESSION)).enabled, true);
    assert.equal((await old.setTransferEnabled(oldEnable, SESSION)).enabled, true);
    old.close();
  } finally { store.close(); }

  assert.equal(h.restart().acquire(), true);
  const current = h.ex.transferPairs()[0]!;
  assert.notEqual(current.pairVersion, expectedPair);
  assert.equal(h.ex.adlPairs()[0]!.config.autoReduce, true);
  for (const [operation, requestId] of [
    ['transfer-switch', enable.requestId], ['transfer-config', configure.requestId],
    ['adl-config', adl.requestId], ['adl-config', stopAdl.requestId],
  ] as const) {
    const result = await status(h, 'aster', operation, requestId);
    assert.equal(result.state, 'accepted');
    if (result.state === 'accepted') assert.deepEqual(result.result, { state: 'unavailable' });
  }
  await assert.rejects(h.ex.setTransferEnabled(enable, SESSION), { code: 'trade_request_result_unavailable' });
  await assert.rejects(h.ex.setTransferEnabled({ ...enable, enabled: false, requestId: randomUUID() }, SESSION), { code: 'pair_changed' });
  assert.throws(() => h.ex.setAdlConfig({ ...stopAdl, requestId: randomUUID() }, SESSION), { code: 'pair_changed' });
  assert.throws(() => h.ex.setAdlConfig({ ...adl, requestId: randomUUID(), batchNotional: '750' }, SESSION), { code: 'pair_changed' });
  assert.equal(h.ex.transferPairs()[0]!.enabled, true);
  assert.deepEqual(h.ex.adlPairs()[0]!.config, { autoReduce: true, batchNotional: '500' });
  assert.equal(h.ex.setAdlConfig({ ...adl, requestId: randomUUID(), expectedPair: current.pairVersion, batchNotional: '750' }, SESSION).config.batchNotional, '750');
});

test('正式 v0.166.2 接管：原生启动号与未清理、已归档的主命令双向隔离', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供 v0.166.2 源码'); return; }
  const legacy = await import(pathToFileURL(join(oldSource, 'src/executor.ts')).href) as typeof import('../src/executor.ts');
  const legacyStore = await import(pathToFileURL(join(oldSource, 'src/store.ts')).href) as typeof import('../src/store.ts');
  const legacyNative = await import(pathToFileURL(join(oldSource, 'src/native-spread/rules.ts')).href) as typeof import('../src/native-spread/rules.ts');
  const h = createHarness({ nativeSpread: true, budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const { id: pairId } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const plan = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: plan.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  const archivedStop = randomUUID();
  h.ex.requestStop(job.id, archivedStop, SESSION);
  assert.equal((await settle(h, job.id)).status, 'stopped');
  h.advance(91_000);
  h.ex.prune();
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(archivedStop), undefined);
  assert.equal(h.store.db.prepare('SELECT kind FROM trade_request_identities WHERE request_id=?').get(archivedStop)!.kind, 'stop');

  const preview = await h.ex.nativePreview(nativeTicket, SESSION);
  const started = { previewId: preview.id, requestId: randomUUID(), confirmLive: true };
  assert.equal(h.ex.startNative(started, SESSION).duplicate, false);
  h.ex.close();
  const store = legacyStore.openStore(h.file);
  const enabled = { pairId, requestId: randomUUID(), enabled: true };
  const oldStart = { requestId: randomUUID(), previewId: '', confirmLive: true };
  const conflict = { code: 'ERR_SQLITE_ERROR', message: 'request_reused' };
  try {
    const old = legacy.createExecutor({ nativeRules: legacyNative.createNativeRules, store,
      connectors: [h.binance, h.bybit], transfers: h.aster, now: () => h.clock.now });
    assert.equal(old.acquire(), true);
    assert.equal(old.startNative(started, SESSION).duplicate, true);
    await assert.rejects(old.setTransferEnabled({ ...enabled, requestId: started.requestId }, SESSION), conflict);
    assert.equal(old.transferPairs()[0]!.enabled, false);
    assert.equal((await old.setTransferEnabled(enabled, SESSION)).enabled, true);
    assert.equal((await old.setTransferEnabled(enabled, SESSION)).enabled, true);

    old.stopNative(started.previewId);
    oldStart.previewId = (await old.nativePreview(nativeTicket, SESSION)).id;
    assert.throws(() => old.startNative({ ...oldStart, requestId: archivedStop }, SESSION), conflict);
    assert.throws(() => old.startNative({ ...oldStart, requestId: enabled.requestId }, SESSION), conflict);
    assert.equal(old.startNative(oldStart, SESSION).duplicate, false);
    assert.equal(old.startNative(oldStart, SESSION).duplicate, true);
    await assert.rejects(old.setTransferEnabled({ ...enabled, requestId: oldStart.requestId, enabled: false }, SESSION), conflict);
    assert.equal(old.transferPairs()[0]!.enabled, true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM native_spread_rules').get()!.n, 2);
    old.close();
  } finally { store.close(); }

  assert.equal(h.restart().acquire(), true);
  for (const start of [started, oldStart]) {
    const known = await status(h, 'execution', 'native-start', start.requestId);
    assert.equal(known.state, 'accepted');
    if (known.state === 'accepted') assert.deepEqual(known.receipt.reference, { kind: 'native-rule', id: start.previewId });
    assert.deepEqual(await status(h, 'aster', 'transfer-switch', start.requestId), { state: 'unknown' });
    assert.deepEqual(await status(h, 'execution', 'native-start', start.requestId, 'another-login'), { state: 'unknown' });
  }
  assert.equal((await status(h, 'execution', 'stop', archivedStop)).state, 'accepted');
  assert.deepEqual(await status(h, 'execution', 'native-start', archivedStop), { state: 'unknown' });
  assert.deepEqual(await status(h, 'execution', 'native-start', enabled.requestId), { state: 'unknown' });
  assert.equal((await status(h, 'aster', 'transfer-switch', enabled.requestId)).state, 'accepted');
  assert.equal(h.ex.startNative(oldStart, SESSION).duplicate, true);
});

test('过渡表编号列不可读时，原任务、原生、ASTER 划转和 ADL 仍可按原号停发', async t => {
  const h = createHarness({ nativeSpread: true });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const { id: pairId, pairVersion: expectedPair } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const enable = { pairId, requestId: randomUUID(), enabled: true };
  await h.ex.setTransferEnabled(enable, SESSION);
  const adl = { pairId, autoReduce: true, batchNotional: '500' };
  h.ex.setAdlConfig({ ...adl, requestId: randomUUID() }, SESSION);
  const { id: ruleId } = await h.ex.nativePreview(nativeTicket, SESSION);
  const start = { previewId: ruleId, requestId: randomUUID(), confirmLive: true };
  const refused = randomUUID();
  h.store.db.exec(`CREATE TRIGGER test_native_start_conflict BEFORE INSERT ON native_spread_rules
    WHEN NEW.request='${refused}' BEGIN SELECT RAISE(ROLLBACK, 'request_reused'); END`);
  assert.throws(() => h.ex.startNative({ ...start, requestId: refused }, SESSION), { code: 'request_reused', status: 409 });
  assert.deepEqual(await status(h, 'execution', 'native-start', refused), { state: 'unknown' });
  h.store.db.exec('DROP TRIGGER test_native_start_conflict');
  h.ex.startNative(start, SESSION);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);

  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN request_id TO unreadable_number');
  const stop = randomUUID(), native = randomUUID(), disable = randomUUID(), closeAdl = randomUUID();
  assert.throws(() => h.ex.requestStop(job.id, start.requestId, SESSION), { code: 'request_reused' });
  await assert.rejects(h.ex.setTransferEnabled({ ...enable, enabled: false, expectedPair }, 'another-login'), { code: 'request_reused' });
  assert.equal(h.ex.requestStop(job.id, stop, SESSION).stopRequested, true);
  assert.equal(h.ex.stopNative(ruleId, { requestId: native, session: SESSION }).phase, 'ended');
  const disabling = { ...enable, requestId: disable, enabled: false, expectedPair };
  assert.equal((await h.ex.setTransferEnabled(disabling, SESSION)).enabled, false);
  const adlStop = { ...adl, requestId: closeAdl, autoReduce: false, stopOnly: true, expectedPair };
  assert.equal(h.ex.setAdlConfig(adlStop, SESSION).config.autoReduce, false);

  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  for (const [domain, operation, id] of [
    ['execution', 'stop', stop], ['execution', 'native-stop', native], ['aster', 'transfer-switch', disable], ['aster', 'adl-config', closeAdl],
  ] as const) assert.equal((await status(h, domain, operation, id)).state, 'accepted');
  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN unreadable_number TO request_id');
  assert.equal((await h.ex.setTransferEnabled({ ...enable, requestId: randomUUID() }, SESSION)).enabled, true);
  h.ex.setAdlConfig({ ...adl, requestId: randomUUID() }, SESSION);
  assert.equal((await h.ex.setTransferEnabled(disabling, SESSION)).enabled, true);
  assert.equal(h.ex.setAdlConfig(adlStop, SESSION).config.autoReduce, true);
});

test('归档投影无法写入时，原合约任务停止与 ASTER 禁用仍落盘', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const pairId = SIM_TRANSFER_PAIR.id;
  await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: true }, SESSION);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const job = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION).job;
  h.store.db.exec("CREATE TRIGGER test_archive_projection_error BEFORE INSERT ON trade_request_receipts BEGIN SELECT RAISE(ABORT,'projection unavailable'); END");

  const stopId = randomUUID();
  h.ex.requestStop(job.id, stopId, SESSION);
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
  assert.equal((await settle(h, job.id)).status, 'stopped');
  const disable = { pairId, enabled: false, requestId: randomUUID() };
  assert.equal((await h.ex.setTransferEnabled(disable, SESSION)).enabled, false);
  const answer = await status(h, 'aster', 'transfer-switch', disable.requestId);
  assert.equal(answer.state, 'accepted');
  assert.throws(() => h.ex.requestStop(job.id, disable.requestId, SESSION), { code: 'request_reused' });
});

test('合约任务详情损坏时，保留原回执并阻止自动规则按拒绝处理重放', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const requestId = randomUUID(), body = { previewId: preview.id, requestId, confirmLive: true };
  const { job } = h.ex.confirm(body, SESSION);
  h.store.db.prepare("UPDATE jobs SET json='{}' WHERE id=?").run(job.id);
  assert.throws(() => h.ex.confirm(body, SESSION), { status: 503, code: 'trade_request_result_unavailable' });
  const answer = await status(h, 'execution', 'confirm', requestId);
  assert.equal(answer.state, 'accepted');
  if (answer.state === 'accepted') assert.deepEqual(answer.result, { state: 'unavailable' });
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n, 1);
});

test('回执投影列不可读时，保持已知冲突并按原租约停止任务和 ASTER 划转', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const pairId = SIM_TRANSFER_PAIR.id, enableId = randomUUID();
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  await h.ex.setTransferEnabled({ pairId, requestId: enableId, enabled: true }, SESSION);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  const db = h.store.db;
  // Leave one known ID only in the archive. The original business tables remain readable.
  db.prepare('DELETE FROM commands WHERE request_id=?').run(enableId);
  db.prepare('DELETE FROM trade_request_identities WHERE request_id=?').run(enableId);
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN pair_identity TO missing_projection');
  await assert.rejects(h.ex.setTransferEnabled({ pairId, requestId: enableId, enabled: false }, 'other-login'), { code: 'request_reused' });
  assert.equal(h.ex.transferPairs()[0]!.enabled, true);
  assert.throws(() => h.ex.requestStop(job.id, enableId, SESSION), { code: 'request_reused' });
  assert.equal(h.ex.jobView(job.id).stopRequested, false);
  const stopId = randomUUID(), disableId = randomUUID();
  assert.equal(h.ex.requestStop(job.id, stopId, SESSION).stopRequested, true);
  assert.throws(() => h.ex.requestStop(job.id, stopId, 'another-login'), { code: 'request_reused' });
  assert.equal((await h.ex.setTransferEnabled({ pairId, requestId: disableId, enabled: false }, SESSION)).enabled, false);
  assert.equal((await status(h, 'aster', 'transfer-switch', disableId)).state, 'accepted');
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN missing_projection TO pair_identity');
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
  await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: true }, SESSION);
  assert.equal((await h.ex.setTransferEnabled({ pairId, requestId: disableId, enabled: false }, SESSION)).enabled, true);
  h.clock.now += 60_000;
  await assert.rejects(h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: false }, SESSION), /租约|写入权/);
  assert.equal(h.ex.transferPairs()[0]!.enabled, true);
});

test('回执投影列不可读时，ADL 只允许保持批次金额的显式停止', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const pairId = SIM_TRANSFER_PAIR.id;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const config = { pairId, autoReduce: true, batchNotional: '500', requestId: randomUUID() };
  h.ex.setAdlConfig(config, SESSION);
  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN pair_identity TO missing_projection');
  const stop = { ...config, autoReduce: false, stopOnly: true };
  assert.throws(() => h.ex.setAdlConfig(stop, SESSION), { code: 'request_reused' });
  assert.throws(() => h.ex.setAdlConfig({ ...stop, batchNotional: '300', requestId: randomUUID() }, SESSION), { code: 'adl_config_changed' });
  assert.throws(() => h.ex.setAdlConfig({ ...stop, autoReduce: true, requestId: randomUUID() }, SESSION), { code: 'invalid_value' });
  const requestId = randomUUID();
  assert.deepEqual(h.ex.setAdlConfig({ ...stop, requestId }, SESSION).config, { autoReduce: false, batchNotional: '500' });
  const found = await status(h, 'aster', 'adl-config', requestId);
  assert.equal(found.state, 'accepted');
  if (found.state === 'accepted') assert.equal(found.result.state, 'available');
  assert.deepEqual(h.ex.setAdlConfig({ ...stop, requestId }, SESSION).config, { autoReduce: false, batchNotional: '500' });
});

test('候选归档摘要不可读取时也拒绝已知的不同任务和会话', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  const requestId = randomUUID(), db = h.store.db;
  db.prepare('INSERT INTO trade_request_receipts(request_id,kind,digest,session,job_id,accepted_at) VALUES (?,?,?,?,?,?)')
    .run(requestId, 'stop', 'old-fixture', SESSION, randomUUID(), h.clock.now);
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN digest TO broken_digest');
  assert.throws(() => h.ex.requestStop(job.id, requestId, SESSION), { status: 409, code: 'request_reused' });
  db.prepare('UPDATE trade_request_receipts SET job_id=? WHERE request_id=?').run(job.id, requestId);
  assert.throws(() => h.ex.requestStop(job.id, requestId, 'other-login'), { status: 409, code: 'request_reused' });
  assert.deepEqual(await status(h, 'execution', 'stop', requestId, 'other-login'), { state: 'unknown' });
  assert.deepEqual(await status(h, 'execution', 'acknowledge', requestId), { state: 'unknown' });
  assert.throws(() => h.ex.requestStop(job.id, requestId, SESSION), { status: 503, code: 'trade_request_unavailable' });
  assert.equal(h.ex.jobView(job.id).stopRequested, false);
});

test('删去旧投影后停发仍落最小凭证，清理和重启后旧号不能停掉后来的重新启用', async t => {
  const h = createHarness({ budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  const pairId = SIM_TRANSFER_PAIR.id;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: true }, SESSION);
  h.store.db.exec('DROP TABLE trade_request_receipts');
  const body = { pairId, enabled: false, requestId: randomUUID() };
  assert.equal((await h.ex.setTransferEnabled(body, SESSION)).enabled, false);
  assert.ok(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(body.requestId));
  h.advance(91_000);
  h.ex.prune();
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(body.requestId), undefined);
  assert.ok(h.store.db.prepare('SELECT 1 FROM trade_request_identities WHERE request_id=?').get(body.requestId));
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  await h.ex.setTransferEnabled({ ...body, requestId: randomUUID(), enabled: true }, SESSION);
  assert.equal((await h.ex.setTransferEnabled(body, SESSION)).enabled, true);
  await assert.rejects(h.ex.setTransferEnabled(body, 'other-login'), { code: 'request_reused' });
  assert.equal((await status(h, 'aster', 'transfer-switch', body.requestId)).state, 'accepted');
});

test('停发不写可回滚的投影，原 commands 触发的显式冲突仍是 409', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const pairId = SIM_TRANSFER_PAIR.id;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: true }, SESSION);
  h.ex.setAdlConfig({ pairId, requestId: randomUUID(), autoReduce: true, batchNotional: '500' }, SESSION);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  h.store.db.exec("CREATE TRIGGER projection_rollback BEFORE INSERT ON trade_request_receipts BEGIN SELECT RAISE(ROLLBACK,'projection unavailable'); END");
  h.store.db.exec("CREATE TRIGGER original_rejects_stop BEFORE INSERT ON commands WHEN NEW.kind='stop' BEGIN SELECT RAISE(ROLLBACK,'request_reused'); END");
  const stopId = randomUUID();
  assert.throws(() => h.ex.requestStop(job.id, stopId, SESSION), { status: 409, code: 'request_reused' });
  assert.equal(h.ex.jobView(job.id).stopRequested, false);
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'unknown');
  h.store.db.exec('DROP TRIGGER original_rejects_stop');
  assert.equal(h.ex.requestStop(job.id, stopId, SESSION).stopRequested, true);
  const disable = { pairId, requestId: randomUUID(), enabled: false };
  assert.equal((await h.ex.setTransferEnabled(disable, SESSION)).enabled, false);
  const adl = { pairId, requestId: randomUUID(), autoReduce: false, batchNotional: '500', stopOnly: true };
  assert.equal(h.ex.setAdlConfig(adl, SESSION).config.autoReduce, false);
  assert.equal((await status(h, 'aster', 'transfer-switch', disable.requestId)).state, 'accepted');
  assert.equal((await status(h, 'aster', 'adl-config', adl.requestId)).state, 'accepted');
});

test('原生旧启动编号只须查占用，原生会话列失效不阻断其他域停发', async t => {
  const h = createHarness({ nativeSpread: true });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const pairId = SIM_TRANSFER_PAIR.id;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: true }, SESSION);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  const nativeId = randomUUID();
  h.store.db.prepare('INSERT INTO native_spread_rules(id,request,session,ended,json) VALUES (?,?,?,1,?)')
    .run(randomUUID(), nativeId, SESSION, '{}');
  h.store.db.exec('ALTER TABLE native_spread_rules RENAME COLUMN session TO unreadable_session');
  assert.throws(() => h.ex.requestStop(job.id, nativeId, SESSION), { code: 'request_reused' });
  assert.equal(h.ex.jobView(job.id).stopRequested, false);
  assert.equal(h.ex.requestStop(job.id, randomUUID(), SESSION).stopRequested, true);
  assert.equal((await h.ex.setTransferEnabled({ pairId, requestId: randomUUID(), enabled: false }, SESSION)).enabled, false);
});

test('旧候选补迁失败，修复后接管重试并保留现有权威归属与旧拒绝', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const requestId = randomUUID(), refusalId = randomUUID(), currentId = randomUUID(), target = randomUUID();
  const currentTarget = randomUUID();
  h.ex.close();
  const db = h.store.db;
  db.exec('DROP TRIGGER trade_request_archive; DROP TRIGGER trade_request_no_reuse; DROP TABLE trade_request_identities');
  const old = db.prepare('INSERT INTO trade_request_receipts(request_id,kind,digest,session,job_id,accepted_at,refusal_code) VALUES (?,?,?,?,?,?,?)');
  old.run(requestId, 'stop', 'candidate', SESSION, target, h.clock.now, null);
  old.run(refusalId, 'confirm', 'candidate', SESSION, target, h.clock.now, 'preview_invalid');
  old.run(currentId, 'stop', 'candidate', 'old-login', target, h.clock.now, null);
  db.prepare('INSERT INTO commands(request_id,kind,digest,session,job_id,accepted_at) VALUES (?,?,?,?,?,?)')
    .run(currentId, 'stop', 'current', SESSION, currentTarget, h.clock.now);
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN digest TO unreadable_digest');
  assert.equal(h.restart().acquire(), true);
  assert.equal(db.prepare('SELECT 1 FROM trade_request_identities WHERE request_id=?').get(requestId), undefined);
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN unreadable_digest TO digest');
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  db.exec('DROP TABLE trade_request_receipts');
  assert.equal(db.prepare('SELECT 1 FROM trade_request_identities WHERE request_id=?').get(currentId), undefined);
  const current = await status(h, 'execution', 'stop', currentId);
  assert.equal(current.state, 'accepted');
  if (current.state === 'accepted') assert.equal(current.receipt.reference.id, currentTarget);
  assert.deepEqual(await status(h, 'execution', 'stop', currentId, 'old-login'), { state: 'unknown' });
  const migrated = await status(h, 'execution', 'stop', requestId);
  assert.equal(migrated.state, 'accepted');
  if (migrated.state === 'accepted') assert.equal(migrated.receipt.reference.id, target);
  assert.deepEqual(await status(h, 'execution', 'confirm', refusalId), { state: 'rejected', code: 'precondition_failed' });
  assert.throws(() => h.ex.requestStop(randomUUID(), requestId, SESSION), { code: 'request_reused' });
});
