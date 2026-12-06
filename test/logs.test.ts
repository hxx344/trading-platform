import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { LOG_RETENTION_MS, createServiceLog, logLevel, teeStream } from '../src/service/service-log.ts';

const withLog = (run: (log: ReturnType<typeof createServiceLog>, clock: { at: number }) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-logs-'));
  const clock = { at: Date.UTC(2026, 10, 13, 4) };
  const log = createServiceLog({ file: join(dir, 'logs.sqlite'), now: () => clock.at });
  try { run(log, clock); } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
};

test('页面日志：按行写入，分出告警与问题，新到旧分页，筛选只看问题', () => withLog(log => {
  assert.equal(logLevel('告警：【划转结果未知】p1'), 'alert');
  assert.equal(logLevel('用户推送 ***abcd 断开：连接出错（代码 1006）'), 'problem');
  assert.equal(logLevel('ASTER 服务已启动（1 个配对）'), 'info');
  log.take('第一行\n告警：【服务启动】\n半');
  log.take('行\x1b[31m 带控制字符\n\n   \n');
  log.append('余额采样失败：磁盘已满');
  const all = log.page({ limit: 2 });
  assert.deepEqual(all.items.map(row => [row.level, row.text]), [['problem', '余额采样失败：磁盘已满'], ['info', '半行 [31m 带控制字符']]);
  assert.equal(all.next, all.items[1]!.id);
  const older = log.page({ before: Number(all.next), limit: 2 });
  assert.deepEqual(older.items.map(row => row.text), ['告警：【服务启动】', '第一行']);
  assert.equal(older.next, null);
  assert.deepEqual(log.page({ filter: 'problems' }).items.map(row => row.level), ['problem', 'alert']);
}));

test('页面日志：每分钟最多 1200 行，超出的下一分钟记一行说明；超过 14 天的清理', () => withLog((log, clock) => {
  for (let i = 0; i < 1205; i++) log.append(`第 ${i} 行`);
  assert.equal(log.page({ limit: 1 }).items[0]!.text, '第 1199 行');
  clock.at += 60_000;
  log.append('下一分钟');
  assert.deepEqual(log.page({ limit: 2 }).items.map(row => row.text), ['下一分钟', '日志过多：有 5 行未写入页面日志（服务日志 journalctl 里完整）']);
  clock.at += LOG_RETENTION_MS + 60_000;
  log.append('两周后');
  log.prune();
  assert.deepEqual(log.page({}).items.map(row => row.text), ['两周后']);
}));

test('普通日志跨分钟填满缓冲区后仍写入问题和交易告警', () => withLog((log, clock) => {
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 1300; i++) log.append('普通记录');
    clock.at += 60_000;
  }
  log.append('行情连接断开');
  log.append('告警：订单需要核对');
  assert.deepEqual(log.page({ filter: 'problems' }).items.map(row => row.level), ['alert', 'problem']);
  clock.at += 60_000;
  log.append('恢复');
  assert.match(log.page({limit: 2}).items[1].text, /有 1061 行未写入/);
}));

test('页面日志按级别保留最新 50000 行，定时和显式裁剪后的同毫秒分页不漏不重', () => withLog((log, clock) => {
  const rows: { text: string; level: 'info' | 'problem' | 'alert' }[] = [];
  const add = (text: string, level: typeof rows[number]['level']) => { rows.push({ text, level }); log.append(text); };
  log.append('已过保留期');
  const expired = Number(log.page({}).items[0]!.id);
  clock.at += LOG_RETENTION_MS + 60_000;
  let oldCursor = 0;
  for (let minute = 0; minute <= 40; minute++, clock.at += 60_000) {
    if (minute === 38) rows.push({ text: '日志过多：有 1 行未写入页面日志（服务日志 journalctl 里完整）', level: 'info' });
    for (let i = 0; i < (minute === 37 ? 1200 : 1000); i++) add(`记录 ${minute}/${i}`, 'info');
    for (let i = 0; i < 200; i++) add(`读取失败 ${minute}/${i}`, 'problem');
    for (let i = 0; i < 50; i++) add(`告警：${minute}/${i}`, 'alert');
    if (minute === 37) {
      const original: string[] = [];
      const stream = new Writable({ write(chunk, _encoding, done) { original.push(String(chunk)); done(); } }) as unknown as NodeJS.WriteStream;
      const undo = teeStream(stream, log);
      try { stream.write('被限流的原始输出\n'); } finally { undo(); }
      assert.deepEqual(original, ['被限流的原始输出\n']);
    }
    const newest = log.page({ limit: 1 }).items[0]!;
    if (minute === 0) oldCursor = Number(newest.id);
  }

  const verify = () => {
    const keep = { info: 40_000, problem: 8_000, alert: 2_000 };
    const retained = rows.toReversed().filter(row => keep[row.level]-- > 0);
    assert.equal(retained.length, 50_000);
    for (const filter of ['all', 'problems'] as const) {
      const expected = filter === 'all' ? retained : retained.filter(row => row.level !== 'info');
      let offset = 0, cursor: number | null = null, lastId = Infinity;
      do {
        const page = log.page({ filter, before: cursor, limit: 197 });
        assert.deepEqual(page.items.map(row => row.text), expected.slice(offset, offset + 197).map(row => row.text));
        for (const row of page.items) { assert.ok(Number(row.id) < lastId); lastId = Number(row.id); }
        offset += page.items.length;
        cursor = page.next === null ? null : Number(page.next);
        if (cursor !== null) assert.equal(cursor, lastId);
      } while (cursor !== null);
      assert.equal(offset, expected.length);
      assert.deepEqual(log.page({ filter, before: oldCursor }), { items: [], next: null });
      assert.deepEqual(log.page({ filter, before: expired }), { items: [], next: null });
    }
  };
  verify();
  add('显式裁剪后的普通记录', 'info');
  add('读取失败 显式裁剪', 'problem');
  add('告警：显式裁剪', 'alert');
  log.prune();
  verify();
}));

test('批量写入失败时仍可读历史，恢复后只补写一次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-log-retry-')), file = join(dir, 'log.sqlite');
  const log = createServiceLog({ file }), admin = new DatabaseSync(file);
  try {
    log.append('旧记录');
    assert.equal(log.page({}).items.length, 1);
    admin.exec("CREATE TRIGGER hold BEFORE INSERT ON lines BEGIN SELECT RAISE(ABORT, 'temporary'); END");
    log.append('新记录');
    const pending = log.page({});
    assert.equal(pending.pendingWrites, 1);
    assert.deepEqual(pending.items.map(row => row.text), ['旧记录']);
    admin.exec('DROP TRIGGER hold');
    assert.deepEqual(log.page({}).items.map(row => row.text), ['新记录', '旧记录']);
  } finally { admin.close(); log.close(); rmSync(dir, {recursive: true, force: true}); }
});

test('页面日志：复制写入的流，原输出不变，撤销后不再复制', () => withLog(log => {
  const seen: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, done) { seen.push(String(chunk)); done(); } }) as unknown as NodeJS.WriteStream;
  const undo = teeStream(stream, log);
  stream.write('一行\n');
  stream.write(Buffer.from('字节行\n'));
  undo();
  stream.write('撤销后\n');
  assert.deepEqual(seen, ['一行\n', '字节行\n', '撤销后\n']);
  assert.deepEqual(log.page({}).items.map(row => row.text), ['字节行', '一行']);
}));

test('页面日志：标准输出的半行不会和标准错误的整行拼在一起', () => withLog(log => {
  log.take('前半', '1');
  log.take('错误输出一整行\n', '2');
  log.take('后半\n', '1');
  assert.deepEqual(log.page({}).items.map(row => row.text).reverse(), ['错误输出一整行', '前半后半']);
}));
