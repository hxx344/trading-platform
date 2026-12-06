// 录制保留期设置（docs/dexspread.md 第 30.9 节）的页面逻辑：输入校验、请求体、预览说明与写入端是否已生效。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readRecordSettings } from '../../src/varlighter/recorder.ts';
import {
  RECORD_RETENTION_MAX_DAYS, RECORD_RETENTION_MIN_DAYS, recordRetentionInput, recordingRetentionBody, retentionApplied, retentionPreviewLines,
} from '../src/varlighter/varlighter-form.ts';

const DAY = 86_400_000;

test('保留天数输入：越界、非整数、与当前相同都在本地拒绝，缩短与延长分开', () => {
  assert.deepEqual([RECORD_RETENTION_MIN_DAYS, RECORD_RETENTION_MAX_DAYS], [1, 30]);
  assert.deepEqual(recordRetentionInput(' 3 ', 7), { ok: true, days: 3, shortens: true });
  assert.deepEqual(recordRetentionInput('30', 7), { ok: true, days: 30, shortens: false });
  for (const raw of ['', '0', '31', '2.5', '-1', 'abc', '1e1', '7 天']) assert.equal(recordRetentionInput(raw, 7).ok, false, raw);
  assert.deepEqual(recordRetentionInput('7', 7), { ok: false, error: '保留期已是 7 天' });
  assert.equal(recordRetentionInput('12', 7, 1, 10).ok, false, '服务给的上下界优先');
});

test('保存请求：延长只带天数，缩短原样带回预览给的确认，服务端校验同一份请求体', () => {
  assert.deepEqual(recordingRetentionBody(10), { retentionDays: 10 });
  assert.deepEqual(recordingRetentionBody(3, { from: 7, to: 3 }), { retentionDays: 3, retentionConfirm: { from: 7, to: 3 } });
  const { retentionConfirm, ...settings } = recordingRetentionBody(3, { from: 7, to: 3 });
  assert.deepEqual(retentionConfirm, { from: 7, to: 3 });
  assert.equal(readRecordSettings(settings).retentionDays, 3);
});

test('预览说明：有数据、计数到上限、没有可删的、库还没建都如实说明', () => {
  const time = at => `T${at}`;
  const base = { fromDays: 7, toDays: 3, shortens: true, at: 100, cutoffAt: 50, database: true, legs: { total: 4, affected: 2 }, bytes: 1024 ** 2, confirm: { from: 7, to: 3 } };
  const full = retentionPreviewLines({ ...base, range: { from: 10, to: 50 }, ticks: { rows: 100000, capped: true }, signals: { rows: 12, capped: false } }, time);
  assert.match(full[0], /从 7 天改为 3 天：T50 之前/);
  assert.match(full[1], /T10 至 T50.*2 \/ 4 条腿/);
  assert.match(full[2], /逐笔至少 100,000 行，信号 12 条/);
  assert.match(full.at(-1), /不估算.*当前在用 .*MiB/);
  const none = retentionPreviewLines({ ...base, range: null, ticks: { rows: 0, capped: false }, signals: { rows: 0, capped: false } }, time);
  assert.match(none[1], /不会删除任何行/);
  const missing = retentionPreviewLines({ ...base, database: false, range: null, bytes: null, ticks: { rows: 0, capped: false }, signals: { rows: 0, capped: false } }, time);
  assert.match(missing[1], /还没有建出来/);
  assert.doesNotMatch(missing.at(-1), /当前在用/);
  const changed = retentionPreviewLines({ ...base, fromDays: 3, shortens: false, confirm: null, range: null, ticks: { rows: 0, capped: false }, signals: { rows: 0, capped: false } }, time);
  assert.equal(changed.length, 1);
  assert.match(changed[0], /已是 3 天.*不会删除数据/);
});

test('写入端生效判断：只有回报的实际保留期等于新值才算已生效', () => {
  const on = { on: true, settings: { enabled: true, venues: {} } };
  assert.equal(retentionApplied({ ...on, storage: { checkedAt: 1, bytes: 1, freeBytes: 1, full: false, error: null, retentionMs: 3 * DAY } }, 3), 'applied');
  assert.equal(retentionApplied({ ...on, storage: { checkedAt: 1, bytes: 1, freeBytes: 1, full: false, error: null, retentionMs: 7 * DAY } }, 3), 'pending');
  assert.equal(retentionApplied({ ...on, storage: null }, 3), 'pending');
  assert.equal(retentionApplied({ ...on, storage: { checkedAt: 1, bytes: 1, freeBytes: 1, full: false, error: null } }, 3), 'unknown', '旧线程不报实际值');
  assert.equal(retentionApplied({ on: false, settings: { enabled: false, venues: {} }, storage: null }, 3), 'stopped');
  assert.equal(retentionApplied({ ...on, on: false, storage: null }, 3), 'down', '总开关开着但写入端没起来，不说成总开关关着');
});
