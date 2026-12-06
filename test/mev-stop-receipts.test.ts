import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDomainRequestJournal } from '../src/service/domain-request-journal.ts';
import { mevStopReceipts } from '../src/service/mev-stop-receipts.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mev-stop-journal-'));
  const file = join(dir, 'mev.sqlite');
  const db = new DatabaseSync(file);
  const authority = openDomainRequestJournal(db);
  let at = 100, applied = 0, side: DatabaseSync | undefined;
  const open = () => mevStopReceipts(file, () => at, () => {});
  let receipts = open();
  t.after(() => {
    receipts.close();
    side?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    db,
    side: () => side ??= new DatabaseSync(join(dir, 'mev-stop-retries.sqlite')),
    reopen() { receipts.close(); receipts = open(); },
    stop(id: string, session: string, subject = 'operator') {
      return receipts.stop({ requestId: id, subject }, session, () => {
        applied++;
        return { mode: 'observe' };
      }, () => undefined);
    },
    status: (id: string) => authority.status('live-stop', id, 'operator'),
    applied: () => applied,
    nextTime() { at += 100; },
  };
}

async function waitFor(check: () => boolean, message: string) {
  const until = Date.now() + 4000;
  while (!check() && Date.now() < until) await delay(20);
  assert.ok(check(), message);
}

test('MEV 刚重启读不到补记库时仅重放主库已确认的原号，恢复后新编号可以受理', async t => {
  const f = fixture(t);
  await f.stop('recorded', 'session-1');
  f.db.exec('BEGIN IMMEDIATE');
  await f.stop('deferred', 'session-2');
  assert.equal(f.status('deferred').state, 'unknown');
  f.db.exec('ROLLBACK');
  const side = f.side();
  side.exec('BEGIN EXCLUSIVE');
  f.reopen();
  const applied = f.applied();
  assert.deepEqual(await f.stop('recorded', 'session-1'), { mode: 'observe' });
  for (const id of ['deferred', 'fresh']) {
    await assert.rejects(f.stop(id, 'session-3'), { code: 'trade_request_unavailable', status: 503 });
  }
  assert.equal(f.applied(), applied);
  side.exec('ROLLBACK');
  await assert.rejects(f.stop('deferred', 'session-3'), { code: 'request_reused' });
  assert.deepEqual(await f.stop('fresh', 'session-3'), { mode: 'observe' });
  assert.equal(f.status('fresh').state, 'accepted');
  f.reopen();
  assert.deepEqual(await f.stop('fresh', 'session-3'), { mode: 'observe' });
  assert.equal(f.applied(), applied + 1);
});

test('MEV 主库的旧绑定暂不可读时，重放不能停止另一会话', async t => {
  const f = fixture(t);
  await f.stop('original', 'session-1');
  f.reopen();
  f.db.exec('BEGIN EXCLUSIVE');
  await assert.rejects(f.stop('original', 'session-2'), { code: 'trade_request_unavailable', status: 503 });
  await assert.rejects(f.stop('fresh', 'session-2'), { code: 'trade_request_unavailable', status: 503 });
  assert.equal(f.applied(), 1);
  f.db.exec('ROLLBACK');
  await assert.rejects(f.stop('original', 'session-2'), { code: 'request_reused' });
  assert.deepEqual(await f.stop('original', 'session-1'), { mode: 'observe' });
  assert.deepEqual(await f.stop('fresh', 'session-2'), { mode: 'observe' });
  assert.equal(f.applied(), 2);
});

test('MEV 两个停止编号分别使用先解锁的库，重启后按各自的原会话和时间补齐', async t => {
  const f = fixture(t);
  f.db.exec('BEGIN IMMEDIATE');
  await f.stop('a', 'session-1');
  const side = f.side();
  side.exec('BEGIN IMMEDIATE');
  f.nextTime();
  await f.stop('b', 'session-2');
  const markers = () => side.prepare('SELECT id FROM stops ORDER BY id').all().map(row => row.id);
  assert.deepEqual(markers(), ['a']);
  side.exec('ROLLBACK');
  await waitFor(() => markers().length === 2, '主库仍忙时，第二笔停止也须先保存到补记库');
  assert.equal(f.status('b').state, 'unknown');

  side.exec('BEGIN IMMEDIATE');
  f.reopen();
  f.db.exec('ROLLBACK');
  await waitFor(() => f.status('b').state === 'accepted', '第一笔无法清理时，第二笔仍须写入健康的主库');
  assert.deepEqual(markers(), ['a', 'b']);
  side.exec('ROLLBACK');
  await waitFor(() => markers().length === 0, '已补的两笔记录须在解锁后清理');
  for (const [id, session, at] of [['a', 'session-1', 100], ['b', 'session-2', 200]] as const) {
    const result = f.status(id);
    assert.equal(result.state, 'accepted');
    assert.equal(result.receipt.reference.id, session);
    assert.equal(result.receipt.acceptedAt, at);
  }
  assert.equal(f.applied(), 2);
});
