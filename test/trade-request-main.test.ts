import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { createExecutor, type Executor } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { openStore, type Store } from '../src/store.ts';
import { SIM_ACCOUNTS, SIM_TRANSFER_PAIR, createSimulatedVenues } from '../src/simulation.ts';
import { tradeRequestIdForDomain } from '../src/trade-request.ts';
import { bindAccounts, createHarness, openIntent, SESSION, START, settle, type Harness } from './harness.ts';

const nativeTicket = {
  symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
  automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' },
} as const;

async function status(h: Pick<Harness, 'ex'>, domain: 'aster' | 'execution', operation: string, requestId: string, subject = SESSION) {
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

const executionBaselineVersion = process.env.TP_EXECUTION_ENTRY_BASELINE_VERSION ?? '0.168.0';
test(`正式 v${executionBaselineVersion} 与候选往返接管同一执行库：沿用原号、原任务和在途委托`, async t => {
  const baseline = process.env.TP_EXECUTION_ENTRY_BASELINE_SOURCE;
  if (!baseline) { t.skip(`没有提供 v${executionBaselineVersion} 源码`); return; }
  assert.equal(JSON.parse(readFileSync(join(baseline, 'package.json'), 'utf8')).version, executionBaselineVersion);
  const previousExecutor = await import(pathToFileURL(join(baseline, 'src/executor.ts')).href) as typeof import('../src/executor.ts');
  const previousRules = await import(pathToFileURL(join(baseline, 'src/native-spread/rules.ts')).href) as typeof import('../src/native-spread/rules.ts');
  const previousStore = await import(pathToFileURL(join(baseline, 'src/store.ts')).href) as typeof import('../src/store.ts');
  const previous = { createExecutor: previousExecutor.createExecutor, createNativeRules: previousRules.createNativeRules, openStore: previousStore.openStore };
  const current = { createExecutor, createNativeRules, openStore };
  const dir = mkdtempSync(join(tmpdir(), 'tp-execution-entry-'));
  const file = join(dir, 'executor.sqlite');
  let at = START;
  const { binance, bybit } = createSimulatedVenues(() => at);
  let closeActive: () => void = () => {};
  t.after(() => { try { closeActive(); } finally { rmSync(dir, { recursive: true, force: true }); } });

  let generation = 0;
  function takeOver(version: typeof current): { ex: Executor; store: Store } {
    closeActive();
    const store = version.openStore(file);
    closeActive = () => store.close();
    const ex = version.createExecutor({ store, connectors: [binance, bybit], now: () => at, nativeRules: version.createNativeRules });
    closeActive = () => { try { ex.close(); } finally { store.close(); } };
    assert.equal(ex.acquire(), true);
    assert.equal(ex.generation, ++generation);
    return { ex, store };
  }
  const nextNumber = () => tradeRequestIdForDomain('execution', randomUUID());
  const dispatches = () => [binance.arrived.place, bybit.arrived.place];
  async function receipt(ex: Executor, operation: string, requestId: string, kind: string, id: string) {
    const result = await status({ ex }, 'execution', operation, requestId);
    assert.equal(result.state, 'accepted');
    assert.deepEqual(result.receipt.reference, { kind, id });
    assert.deepEqual(await status({ ex }, 'execution', operation, requestId, 'another-login'), { state: 'unknown' });
  }
  async function finish(ex: Executor, id: string) {
    for (let i = 0; i < 8; i++) {
      at += 1_000;
      await ex.tickJobs();
      const job = ex.jobView(id);
      if (job.status === 'completed') return job;
    }
    assert.fail(`任务 ${id} 未结清：${JSON.stringify(ex.jobView(id))}`);
  }

  const original = takeOver(previous);
  const schemaVersion = original.store.schemaVersion();
  bindAccounts(original.ex);
  binance.setBook(nativeTicket.symbol, { bid: '98999', ask: '99000' });
  bybit.setBook(nativeTicket.symbol, { bid: '99990', ask: '99991' });
  const { id: ruleId } = await original.ex.nativePreview(nativeTicket, SESSION);
  const start = { previewId: ruleId, requestId: nextNumber(), confirmLive: true };
  assert.equal(original.ex.startNative(start, SESSION).duplicate, false);
  await original.ex.tickNative();
  const [nativeJob] = original.ex.nativeState().jobs;
  assert.ok(nativeJob);
  const nativeConfirm = original.store.db.prepare(`SELECT json_extract(json, '$.requestId') AS requestId,
    json_extract(json, '$.previewId') AS previewId FROM jobs WHERE id=?`).get(nativeJob.id);
  assert.ok(typeof nativeConfirm?.requestId === 'string' && typeof nativeConfirm.previewId === 'string');
  binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
  await original.ex.tickJobs();
  const originalLead = original.ex.jobView(nativeJob.id).legs[0]!.operation;
  assert.ok(originalLead);
  assert.equal(originalLead.filledQuantity, '0.006');
  assert.deepEqual(dispatches(), [1, 0]);

  const candidate = takeOver(current);
  assert.equal(candidate.store.schemaVersion(), schemaVersion);
  await receipt(candidate.ex, 'native-start', start.requestId, 'native-rule', ruleId);
  assert.equal(candidate.ex.startNative(start, SESSION).duplicate, true);
  assert.throws(() => candidate.ex.startNative(start, 'another-login'), { code: 'request_reused' });
  assert.equal(candidate.ex.confirmedJob(nativeConfirm.requestId, nativeConfirm.previewId, `native-rule:${ruleId}`), nativeJob.id);
  const hedged = await finish(candidate.ex, nativeJob.id);
  assert.deepEqual(hedged.legs.map(leg => leg.filledQuantity), ['0.006', '0.006']);
  assert.equal(hedged.legs[0]!.operation?.clientOrderId, originalLead.clientOrderId);
  assert.deepEqual(dispatches(), [1, 1]);
  await candidate.ex.tickNative();
  assert.deepEqual(candidate.ex.nativeState().rules.map(rule => [rule.id, rule.phase, rule.held]), [[ruleId, 'holding', '0.006']]);
  const stop = { requestId: nextNumber(), session: SESSION };
  assert.equal(candidate.ex.stopNative(ruleId, stop).phase, 'ended');

  const gold = await candidate.ex.preview({ market: 'goldoil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000, legs: [
    { venue: 'binance', symbol: 'CLUSDT', side: 'short', orderType: 'market', notional: '1000' },
    { venue: 'binance', symbol: 'XAUUSDT', side: 'long', orderType: 'market', notional: '1000' },
  ] }, SESSION);
  const confirm = { previewId: gold.id, requestId: nextNumber(), confirmLive: true };
  const goldId = candidate.ex.confirm(confirm, SESSION).job.id;
  binance.inject({ operation: 'place', mode: 'lost-response' });
  await candidate.ex.tickJobs();
  const unacknowledgedLead = candidate.ex.jobView(goldId).legs[0]!.operation;
  assert.equal(unacknowledgedLead?.state, 'unknown');
  assert.deepEqual(dispatches(), [2, 1]);

  const rollback = takeOver(previous);
  assert.equal(rollback.store.schemaVersion(), schemaVersion);
  await receipt(rollback.ex, 'native-stop', stop.requestId, 'native-rule', ruleId);
  await receipt(rollback.ex, 'confirm', confirm.requestId, 'job', goldId);
  assert.equal(rollback.ex.stopNative(ruleId, stop).phase, 'ended');
  assert.equal(rollback.ex.confirm(confirm, SESSION).job.id, goldId);
  assert.equal(rollback.ex.recentJobs(10).length, 2);
  assert.deepEqual(dispatches(), [2, 1]);
  const recoveredGold = await finish(rollback.ex, goldId);
  assert.equal(recoveredGold.legs[0]!.operation?.clientOrderId, unacknowledgedLead.clientOrderId);
  assert.deepEqual(recoveredGold.legs.map(leg => [leg.symbol, leg.filledQuantity, leg.attempts]), [['CLUSDT', '14.28', 1], ['XAUUSDT', '0.377', 1]]);
  assert.deepEqual(dispatches(), [3, 1]);

  const upgraded = takeOver(current);
  await receipt(upgraded.ex, 'native-start', start.requestId, 'native-rule', ruleId);
  await receipt(upgraded.ex, 'native-stop', stop.requestId, 'native-rule', ruleId);
  await receipt(upgraded.ex, 'confirm', confirm.requestId, 'job', goldId);
  assert.deepEqual(upgraded.ex.goldoilHeld(), {
    [`binance:simulated:${SIM_ACCOUNTS.binance}`]: { long: { XAUUSDT: '0.377' }, short: { CLUSDT: '14.28' }, uncertain: { long: [], short: [] } },
  });
  await upgraded.ex.tick();
  await upgraded.ex.tickNative();
  assert.deepEqual(upgraded.ex.unfinished(), []);
  assert.deepEqual(upgraded.ex.nativeState().rules.map(rule => [rule.id, rule.phase]), [[ruleId, 'ended']]);
  assert.deepEqual(dispatches(), [3, 1]);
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

test('ASTER 换绑拒绝用原账本持久化，失租和配对版本不可读时无法断定拒绝', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const { id: pairId, pairVersion: expectedPair, config: expected, long } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const replacement = `0x${'d'.repeat(36)}${long.slice(-4)}`;
  const newPair = h.ex.registerTransferPair({ ...SIM_TRANSFER_PAIR, long: replacement });
  assert.equal(newPair.long, long);
  assert.notEqual(newPair.pairVersion, expectedPair);
  const adlBefore = h.ex.adlPairs()[0]!.config;
  const nextNumber = () => tradeRequestIdForDomain('aster', randomUUID());
  const switchBody = { pairId, requestId: nextNumber(), enabled: true, expectedPair };
  const configBody = { pairId, requestId: nextNumber(), expected, config: { ...expected, threshold: '20' }, expectedPair };
  const adlBody = { pairId, requestId: nextNumber(), autoReduce: true, batchNotional: '750', expectedPair };

  h.clock.now += 100_000;
  await assert.rejects(h.ex.setTransferEnabled(switchBody, SESSION), { code: 'writer_lost' });
  assert.throws(() => h.ex.setAdlConfig(adlBody, SESSION), { code: 'writer_lost' });
  assert.deepEqual(await status(h, 'aster', 'transfer-switch', switchBody.requestId), { state: 'unknown' });
  assert.deepEqual(await status(h, 'aster', 'adl-config', adlBody.requestId), { state: 'unknown' });
  assert.equal(h.restart().acquire(), true);

  h.store.db.prepare("UPDATE transfer_pairs SET json=json_remove(json, '$.versionNonce') WHERE id=?").run(pairId);
  const unknown = { code: 'trade_request_result_unavailable', status: 503 };
  await assert.rejects(h.ex.setTransferEnabled(switchBody, SESSION), unknown);
  assert.throws(() => h.ex.setAdlConfig(adlBody, SESSION), unknown);
  assert.throws(() => h.ex.setTransferConfig(configBody, SESSION), unknown);
  for (const [operation, body] of [['transfer-switch', switchBody], ['transfer-config', configBody], ['adl-config', adlBody]] as const) {
    assert.deepEqual(await status(h, 'aster', operation, body.requestId), { state: 'unknown' });
  }

  const current = h.ex.registerTransferPair({ ...SIM_TRANSFER_PAIR, long: replacement });
  assert.ok(current.pairVersion);
  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN pair_identity TO unreadable_pair_identity');
  const reads = h.aster.calls['sub-accounts'];
  await assert.rejects(h.ex.setTransferEnabled(switchBody, SESSION), { code: 'pair_changed' });
  assert.throws(() => h.ex.setAdlConfig(adlBody, SESSION), { code: 'pair_changed' });
  assert.throws(() => h.ex.setTransferConfig(configBody, SESSION), { code: 'config_changed' });
  assert.equal(h.aster.calls['sub-accounts'], reads);
  assert.equal(h.ex.transferPairs()[0]!.enabled, false);
  assert.deepEqual(h.ex.transferPairs()[0]!.config, expected);
  assert.deepEqual(h.ex.adlPairs()[0]!.config, adlBefore);

  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  for (const [operation, body] of [['transfer-switch', switchBody], ['transfer-config', configBody], ['adl-config', adlBody]] as const) {
    assert.deepEqual(await status(h, 'aster', operation, body.requestId), { state: 'rejected', code: 'precondition_failed' });
    assert.deepEqual(await status(h, 'aster', operation, body.requestId, 'different-session'), { state: 'unknown' });
    assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(body.requestId), undefined);
  }
  await assert.rejects(h.ex.setTransferEnabled(switchBody, SESSION), { code: 'pair_changed' });
  assert.throws(() => h.ex.setAdlConfig(adlBody, SESSION), { code: 'pair_changed' });
  await assert.rejects(h.ex.setTransferEnabled({ ...switchBody, expectedPair: current.pairVersion }, SESSION), { code: 'request_reused' });
  assert.throws(() => h.ex.setAdlConfig({ ...adlBody, expectedPair: current.pairVersion }, SESSION), { code: 'request_reused' });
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

test('正式旧库的划转与原生恰有同一 UUID 时分开查询，复升不会继续旧开关', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供正式旧版源码'); return; }
  const oldExecutor = await import(pathToFileURL(join(oldSource, 'src/executor.ts')).href) as typeof import('../src/executor.ts');
  const oldStore = await import(pathToFileURL(join(oldSource, 'src/store.ts')).href) as typeof import('../src/store.ts');
  const oldNative = await import(pathToFileURL(join(oldSource, 'src/native-spread/rules.ts')).href) as typeof import('../src/native-spread/rules.ts');
  const h = createHarness({ nativeSpread: true });
  t.after(() => h.dispose());
  // Let the formal old writer create the historical records in a separate, fresh main database.
  const previousFile = join(h.dir, 'formal.sqlite');
  const oldDb = oldStore.openStore(previousFile);
  const requestId = randomUUID(), nativeSubject = 'legacy-native-session';
  const switchBody = { pairId: SIM_TRANSFER_PAIR.id, requestId, enabled: true };
  const lookupAccounts = h.aster.subAccounts;
  let ruleId: string;
  try {
    const old = oldExecutor.createExecutor({ store: oldDb, nativeRules: oldNative.createNativeRules,
      connectors: [h.binance, h.bybit], transfers: h.aster, now: () => h.clock.now });
    assert.equal(old.acquire(), true);
    bindAccounts(old);
    old.registerTransferPair(SIM_TRANSFER_PAIR);
    h.aster.subAccounts = async () => { throw new Error('模拟归属查询暂不可用'); };
    await assert.rejects(old.setTransferEnabled(switchBody, SESSION));
    h.aster.subAccounts = lookupAccounts;
    const { id } = await old.nativePreview(nativeTicket, nativeSubject);
    ruleId = id;
    assert.equal(old.startNative({ previewId: ruleId, requestId, confirmLive: true }, nativeSubject).duplicate, false);
    old.close();
  } finally {
    h.aster.subAccounts = lookupAccounts;
    oldDb.close();
  }

  const store = openStore(previousFile);
  try {
    const current = createExecutor({ store, nativeRules: createNativeRules, connectors: [h.binance, h.bybit],
      transfers: h.aster, now: () => h.clock.now });
    assert.equal(current.acquire(), true);
    const query = (domain: 'aster' | 'execution', operation: string, subject: string) => current.tradeRequestReaders[domain].read(
      { domain, operation, requestId }, { subject, signal: new AbortController().signal });
    const pair = await query('aster', 'transfer-switch', SESSION);
    const rule = await query('execution', 'native-start', nativeSubject);
    assert.equal(pair.state, 'accepted');
    assert.equal(rule.state, 'accepted');
    if (pair.state === 'accepted') assert.deepEqual(pair.receipt.reference, { kind: 'transfer-pair', id: switchBody.pairId });
    if (rule.state === 'accepted') assert.deepEqual(rule.receipt.reference, { kind: 'native-rule', id: ruleId });
    assert.deepEqual(await query('aster', 'transfer-switch', nativeSubject), { state: 'unknown' });
    assert.deepEqual(await query('execution', 'native-start', SESSION), { state: 'unknown' });
    await assert.rejects(current.setTransferEnabled(switchBody, SESSION), { status: 409, code: 'request_reused' });
    assert.equal(current.transferPairs()[0]!.enabled, false);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM native_spread_rules').get()!.n, 1);
    current.close();
  } finally { store.close(); }
});

test('ASTER 可选投影编号列不可读时，原任务、原生、划转和 ADL 仍可按原号停发', async t => {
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
  assert.equal(db.prepare('SELECT kind FROM trade_request_identities WHERE request_id=?').get(enableId)!.kind, 'transfer-enable');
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

test('ASTER 配对投影只有与权威命令完全匹配才可显示详情，孤立投影不占号', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const { id: pairId, config: expected } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const requestId = randomUUID(), config = { ...expected, threshold: '20' };
  h.ex.setTransferConfig({ pairId, requestId, expected, config }, SESSION);
  const db = h.store.db;
  const projection = db.prepare('SELECT kind,session,job_id,digest FROM trade_request_receipts WHERE request_id=?').get(requestId)!;
  for (const field of ['kind', 'session', 'job_id', 'digest']) {
    const write = db.prepare(`UPDATE trade_request_receipts SET ${field}=? WHERE request_id=?`);
    write.run('different', requestId);
    const result = await status(h, 'aster', 'transfer-config', requestId);
    assert.equal(result.state, 'accepted');
    if (result.state === 'accepted') assert.deepEqual(result.result, { state: 'unavailable' });
    write.run(projection[field]!, requestId);
  }
  const proven = await status(h, 'aster', 'transfer-config', requestId);
  assert.equal(proven.state === 'accepted' && proven.result.state, 'available');
  const orphan = randomUUID();
  db.prepare(`INSERT INTO trade_request_receipts(request_id,kind,digest,session,job_id,pair_identity)
    SELECT ?,kind,digest,session,job_id,pair_identity FROM trade_request_receipts WHERE request_id=?`).run(orphan, requestId);
  assert.deepEqual(await status(h, 'aster', 'transfer-config', orphan), { state: 'unknown' });
  const fresh = { ...config, threshold: '30' };
  assert.deepEqual(h.ex.setTransferConfig({ pairId, requestId: orphan, expected: config, config: fresh }, SESSION).config, fresh);
  const accepted = await status(h, 'aster', 'transfer-config', orphan);
  assert.equal(accepted.state, 'accepted');
  if (accepted.state === 'accepted') assert.deepEqual(accepted.result, { state: 'unavailable' });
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
