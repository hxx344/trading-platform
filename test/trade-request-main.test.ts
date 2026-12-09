import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { createExecutor, type Executor } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { openStore, type Store } from '../src/store.ts';
import { SIM_ACCOUNTS, createSimulatedVenues } from '../src/simulation.ts';
import { TRADE_REQUEST_DOMAINS, tradeRequestIdForDomain } from '../src/trade-request.ts';
import { bindAccounts, createHarness, openIntent, SESSION, START, settle, type Harness } from './harness.ts';

const nativeTicket = {
  symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
  automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' },
} as const;

async function status(h: Pick<Harness, 'ex'>, domain: 'execution', operation: string, requestId: string, subject = SESSION) {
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

test('已下线的 ASTER 配对：执行器不再提供 aster 与 aster-gtx 交易请求域，旧配对命令照常过期归档且原号不能复用', async t => {
  const h = createHarness({ budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  assert.deepEqual(Object.keys(h.ex.tradeRequestReaders), ['execution']);
  for (const domain of ['aster', 'aster-gtx']) assert.equal((TRADE_REQUEST_DOMAINS as readonly string[]).includes(domain), false, domain);

  // A command the retired pair ledger accepted before the upgrade: it has no job, yet still ages out with the history.
  const retired = randomUUID();
  h.store.db.prepare('INSERT INTO commands(request_id, kind, digest, session, job_id, accepted_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(retired, 'transfer-enable', 'retired-digest', SESSION, 'sim-pair', h.clock.now);
  h.advance(91_000);
  assert.equal(h.ex.prune().commands, 1);
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(retired), undefined);
  assert.equal(h.store.db.prepare('SELECT kind FROM trade_request_identities WHERE request_id=?').get(retired)!.kind, 'transfer-enable');
  const preview = await h.ex.preview(openIntent(), SESSION);
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId: retired, confirmLive: true }, SESSION), { status: 409, code: 'request_reused' });
  assert.deepEqual(await status(h, 'execution', 'confirm', retired), { state: 'unknown' });
  assert.equal(h.ex.recentJobs(10).length, 0);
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
  const oldStart = { requestId: randomUUID(), previewId: '', confirmLive: true };
  const conflict = { code: 'ERR_SQLITE_ERROR', message: 'request_reused' };
  try {
    const old = legacy.createExecutor({ nativeRules: legacyNative.createNativeRules, store,
      connectors: [h.binance, h.bybit], now: () => h.clock.now });
    assert.equal(old.acquire(), true);
    assert.equal(old.startNative(started, SESSION).duplicate, true);

    old.stopNative(started.previewId);
    oldStart.previewId = (await old.nativePreview(nativeTicket, SESSION)).id;
    assert.throws(() => old.startNative({ ...oldStart, requestId: archivedStop }, SESSION), conflict);
    assert.equal(old.startNative(oldStart, SESSION).duplicate, false);
    assert.equal(old.startNative(oldStart, SESSION).duplicate, true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM native_spread_rules').get()!.n, 2);
    old.close();
  } finally { store.close(); }

  assert.equal(h.restart().acquire(), true);
  for (const start of [started, oldStart]) {
    const known = await status(h, 'execution', 'native-start', start.requestId);
    assert.equal(known.state, 'accepted');
    if (known.state === 'accepted') assert.deepEqual(known.receipt.reference, { kind: 'native-rule', id: start.previewId });
    assert.deepEqual(await status(h, 'execution', 'stop', start.requestId), { state: 'unknown' });
    assert.deepEqual(await status(h, 'execution', 'native-start', start.requestId, 'another-login'), { state: 'unknown' });
  }
  assert.equal((await status(h, 'execution', 'stop', archivedStop)).state, 'accepted');
  assert.deepEqual(await status(h, 'execution', 'native-start', archivedStop), { state: 'unknown' });
  assert.equal(h.ex.startNative(oldStart, SESSION).duplicate, true);
});

test('旧投影表编号列不可读时，原任务与原生仍可按原号停发', async t => {
  const h = createHarness({ nativeSpread: true });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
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

  // The retired pairs' projection table is kept for a rollback but neither read nor written any more.
  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN request_id TO unreadable_number');
  const stop = randomUUID(), native = randomUUID();
  assert.throws(() => h.ex.requestStop(job.id, start.requestId, SESSION), { code: 'request_reused' });
  assert.equal(h.ex.requestStop(job.id, stop, SESSION).stopRequested, true);
  assert.throws(() => h.ex.requestStop(job.id, stop, 'another-login'), { code: 'request_reused' });
  assert.equal(h.ex.stopNative(ruleId, { requestId: native, session: SESSION }).phase, 'ended');

  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  for (const [operation, id] of [['stop', stop], ['native-stop', native]] as const) assert.equal((await status(h, 'execution', operation, id)).state, 'accepted');
  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN unreadable_number TO request_id');
  assert.equal(h.ex.requestStop(job.id, stop, SESSION).stopRequested, true);
});

test('旧投影表无法写入时，原合约任务停止仍落盘', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const job = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION).job;
  h.store.db.exec("CREATE TRIGGER test_archive_projection_error BEFORE INSERT ON trade_request_receipts BEGIN SELECT RAISE(ABORT,'projection unavailable'); END");

  const stopId = randomUUID();
  h.ex.requestStop(job.id, stopId, SESSION);
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
  assert.equal((await settle(h, job.id)).status, 'stopped');
  assert.throws(() => h.ex.requestStop(job.id, stopId, 'other-login'), { code: 'request_reused' });
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM trade_request_receipts').get()!.n, 0);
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

test('旧投影列不可读时，保持只在归档中的已知冲突并按原租约停止任务', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const confirmId = randomUUID();
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: confirmId, confirmLive: true }, SESSION);
  // Another contract: CLUSDT has the unfinished job above.
  const later = await h.ex.preview({ ...openIntent(), symbol: 'BZUSDT' }, SESSION);
  const db = h.store.db;
  // Leave one known ID only in the archive. The original business tables remain readable.
  db.prepare('DELETE FROM commands WHERE request_id=?').run(confirmId);
  assert.equal(db.prepare('SELECT kind FROM trade_request_identities WHERE request_id=?').get(confirmId)!.kind, 'confirm');
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN pair_identity TO missing_projection');
  assert.throws(() => h.ex.requestStop(job.id, confirmId, SESSION), { code: 'request_reused' });
  assert.equal(h.ex.jobView(job.id).stopRequested, false);
  const stopId = randomUUID();
  assert.equal(h.ex.requestStop(job.id, stopId, SESSION).stopRequested, true);
  assert.throws(() => h.ex.requestStop(job.id, stopId, 'another-login'), { code: 'request_reused' });
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
  db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN missing_projection TO pair_identity');
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
  h.clock.now += 60_000;
  assert.throws(() => h.ex.confirm({ previewId: later.id, requestId: randomUUID(), confirmLive: true }, SESSION), /租约|写入权/);
  assert.equal(h.ex.recentJobs(10).length, 1);
});

test('删去旧投影表后停发仍落最小凭证，清理和重启后原号仍只认原会话', async t => {
  const h = createHarness({ budgets: { historyRetentionMs: 60_000 } });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  h.store.db.exec('DROP TABLE trade_request_receipts');
  const stopId = randomUUID();
  assert.equal(h.ex.requestStop(job.id, stopId, SESSION).stopRequested, true);
  assert.ok(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(stopId));
  assert.equal((await settle(h, job.id)).status, 'stopped');
  h.advance(91_000);
  h.ex.prune();
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(stopId), undefined);
  assert.ok(h.store.db.prepare('SELECT 1 FROM trade_request_identities WHERE request_id=?').get(stopId));
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  assert.equal(h.ex.requestStop(job.id, stopId, SESSION).id, job.id);
  assert.throws(() => h.ex.requestStop(job.id, stopId, 'other-login'), { code: 'request_reused' });
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
});

test('停发不写旧投影表，原 commands 触发的显式冲突仍是 409', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);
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
  assert.equal((await status(h, 'execution', 'stop', stopId)).state, 'accepted');
});

test('原生旧启动编号只须查占用，原生会话列失效不阻断任务停发', async t => {
  const h = createHarness({ nativeSpread: true });
  t.after(() => h.dispose());
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  const nativeId = randomUUID();
  h.store.db.prepare('INSERT INTO native_spread_rules(id,request,session,ended,json) VALUES (?,?,?,1,?)')
    .run(randomUUID(), nativeId, SESSION, '{}');
  h.store.db.exec('ALTER TABLE native_spread_rules RENAME COLUMN session TO unreadable_session');
  assert.throws(() => h.ex.requestStop(job.id, nativeId, SESSION), { code: 'request_reused' });
  assert.equal(h.ex.jobView(job.id).stopRequested, false);
  assert.equal(h.ex.requestStop(job.id, randomUUID(), SESSION).stopRequested, true);
});
