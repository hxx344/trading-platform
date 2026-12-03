import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { SIM_TRANSFER_PAIR } from '../src/simulation.ts';
import { bindAccounts, createHarness, openIntent, SESSION, settle, type Harness } from './harness.ts';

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
