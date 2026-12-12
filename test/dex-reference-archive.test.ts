import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir } from './helpers/temp-dir.ts';
import { archiveSegments, readWindow, syncLock, type LabRow } from '../tools/varlighter/lab-archive.ts';
import { windowReport, windowReports } from '../tools/varlighter/lab-window.ts';
import { listSegments, openSpool } from '../tools/varlighter/reference-spool.ts';

const T = Date.now();
const quote = (sym: string, t: number) => ({
  kind: 'sample', symbol: 'xyz:' + sym + '|entropy:' + sym, t, receivedAt: t, decisionAt: t, observedAt: t,
  aAt: t, aDepthAt: t, aReceivedAt: t, aAsk0: 101, aBid0: 100, aAsk1k: 101, aBid1k: 100, aIndex: null,
  bAt: t, bDepthAt: t, bReceivedAt: t, bAsk0: 100, bBid0: 99, bAsk1k: 100, bBid1k: 99, bIndex: null, ratio: 1,
});

test('冷热回放一致，跨标的、同毫秒和缺失字段保持原始顺序，窄窗口只解压相交片', t => {
  const dir = makeTempDir('lab-index-', t);
  const spool = openSpool(dir, 2);
  const at = T + 60000;
  spool.write(quote('MU', T));
  for (const [i, coin] of ['xyz:MU', 'io:MU'].entries()) {
    spool.write({ kind: 'order', observedAt: at, at, coin, oid: i, reduceOnly: false });
    spool.write({ kind: 'fill', coin, observedAt: at, at, isSnapshot: false, oid: i, tid: i, pos: 0, qty: 1, price: 100,
      feeUsd: 0, realizedPnlUsd: 0, side: i ? 'sell' : 'buy' });
  }
  spool.write(quote('MU', at + 1));
  spool.write(quote('NVDA', at + 2));
  spool.write({ kind: 'gap', symbol: 'xyz:NVDA|entropy:NVDA', observedAt: at + 3 });
  spool.write(quote('MU', at + 60000));
  spool.close();
  const symbols = ['MU', 'NVDA'];
  const before = symbols.map(s => windowReport(dir, s, at, at + 100));
  assert.equal(before[0].variants[2].entries, 1);
  assert.deepEqual(before.map(r => r.gaps), [0, 1]);
  assert.equal(archiveSegments(dir).added, 3);
  const current = windowReports(dir, symbols, at, at + 100);
  assert.deepEqual(current.reports, before);
  assert.deepEqual(current.scan, { indexed: 1, decoded: 1, rows: 7 });
  const names = listSegments(dir);
  const result = archiveSegments(dir, { targetBytes: 0, retained: new Set([names[2]]) });
  assert.deepEqual([result.added, result.released, result.hotBytes], [0, 2, statSync(join(dir, names[2])).size]);
  assert.deepEqual(listSegments(dir), [names[2]]);
  assert.deepEqual(windowReports(dir, symbols, at, at + 100), current);
  const later = openSpool(dir, 3);
  later.write(quote('MU', at + 61000));
  later.close();
  const mixed = windowReports(dir, symbols, at, at + 62000);
  assert.deepEqual(mixed.reports.map(r => r.samples), [3, 1]);
  assert.deepEqual(mixed.reports[0].versions, [2, 3]);
  assert.ok(mixed.reports.every(r => r.gaps > 0 && r.variants.every(v => v.netUsd === null)));
  assert.equal(archiveSegments(dir).added, 1);
  assert.deepEqual(windowReports(dir, symbols, at, at + 62000).reports, mixed.reports);
  assert.throws(() => windowReports(dir, ['MU', 'MU'], at, at + 100));
});

test('按接收时间定位时钟回拨，合并的缺口跨窗口仍能阻止收益误报', t => {
  const dir = makeTempDir('lab-clock-', t);
  const spool = openSpool(dir, 3);
  spool.write(quote('MU', T + 10000));
  spool.write(quote('MU', T));
  spool.write({ kind: 'gap', reason: 'stale', symbol: 'xyz:MU|entropy:MU',
    observedAt: T + 18000, firstObservedAt: T + 2000, lastObservedAt: T + 16000, occurrences: 15 });
  spool.close();
  assert.ok(listSegments(dir).every(name => Number(name.slice(0, 13)) > T));
  archiveSegments(dir, { retained: new Set(), targetBytes: 0 });
  assert.equal(windowReport(dir, 'MU', T, T + 1000).samples, 1);
  assert.equal(windowReport(dir, 'MU', T + 4500, T + 9000).gaps, 1);
  assert.equal(windowReport(dir, 'MU', T + 16500, T + 17000).gaps, 0);
  assert.equal(windowReport(dir, 'MU', T + 1000, T + 2000).gaps, 0);
});

test('坏归档或硬链接不覆盖原件，容量不足保留所有热分片，重试可以继续', t => {
  const dir = makeTempDir('lab-space-', t);
  const path = join(dir, 'columns-v1.sqlite');
  const spool = openSpool(dir, 3);
  spool.write({ kind: 'order', observedAt: T, payload: randomBytes(80_000).toString('hex') });
  spool.close();
  const names = listSegments(dir);
  assert.throws(() => archiveSegments(dir, { retained: new Set(), targetBytes: 0, limitBytes: 32 * 1024 }), /已满|上限/);
  assert.deepEqual(listSegments(dir), names);
  assert.equal(archiveSegments(dir).added, 1);
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE blocks SET digest='bad'"); } finally { db.close(); }
  assert.throws(() => archiveSegments(dir, { retained: new Set(), targetBytes: 0 }), /校验/);
  assert.throws(() => windowReport(dir, 'MU', T, T + 10), /校验/);
  assert.deepEqual(listSegments(dir), names);
  const elsewhere = makeTempDir('lab-path-', t);
  const other = join(dir, 'file');
  writeFileSync(other, 'private');
  linkSync(other, join(elsewhere, 'columns-v1.sqlite'));
  assert.throws(() => archiveSegments(elsewhere), /单链接/);
  assert.equal(readFileSync(other, 'utf8'), 'private');
});

test('同一来源拒绝重叠同步，锁释放后恢复，单片的字段 null 和缺省不丢失', t => {
  const dir = makeTempDir('lab-lock-', t);
  const lock = syncLock(dir, 'a'.repeat(64));
  try { assert.throws(() => syncLock(dir, 'a'.repeat(64)), /同步/); } finally { lock.close(); }
  syncLock(dir, 'a'.repeat(64)).close();
  const spool = openSpool(dir, 2);
  for (const extra of [{ x: null }, {}, { x: 3 }]) spool.write({ kind: 'gap', observedAt: T, ...extra });
  spool.close();
  archiveSegments(dir, { retained: new Set(), targetBytes: 0 });
  const rows: LabRow[] = [];
  readWindow(dir, T, T + 1, r => rows.push(r));
  assert.deepEqual(rows.map(r => [Object.hasOwn(r, 'x'), r.x]), [[true, null], [false, undefined], [true, 3]]);
});
