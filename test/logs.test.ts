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
  log.flush();
  clock.at += 60_000;
  log.append('恢复');
  assert.match(log.page({limit: 2}).items[1].text, /有 1061 行未写入/);
}));

test('页面日志按级别保留最新 50000 行，定时和显式裁剪后的同毫秒分页不漏不重', () => withLog((log, clock) => {
  const rows: { text: string; level: 'info' | 'problem' | 'alert' }[] = [];
  const add = (text: string, level: typeof rows[number]['level']) => { rows.push({ text, level }); log.append(text); };
  log.append('已过保留期');
  log.flush();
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
    log.flush();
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

test('批量写入失败时仍可读历史与内存未刷盘行，恢复后只补写一次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-log-retry-')), file = join(dir, 'log.sqlite');
  const log = createServiceLog({ file }), admin = new DatabaseSync(file);
  try {
    log.append('旧记录');
    log.flush();
    assert.equal(log.page({}).items.length, 1);
    admin.exec("CREATE TRIGGER hold BEFORE INSERT ON lines BEGIN SELECT RAISE(ABORT, 'temporary'); END");
    log.append('新记录');
    // query() 不触发 flush()，在写触发器存在时直接合并返回未刷盘的新记录与已落盘旧记录
    assert.deepEqual(log.page({}).items.map(row => row.text), ['新记录', '旧记录']);
    assert.equal(log.page({}).pendingWrites, undefined);
    // 后台/显式 flush() 遇到写失败后上报 pendingWrites，读路径仍无锁可用且不丢内存行
    assert.throws(() => log.flush(), /temporary/);
    const pending = log.page({});
    assert.equal(pending.pendingWrites, 1);
    assert.deepEqual(pending.items.map(row => row.text), ['新记录', '旧记录']);
    admin.exec('DROP TRIGGER hold');
    log.flush();
    const recovered = log.page({});
    assert.equal(recovered.pendingWrites, undefined);
    assert.deepEqual(recovered.items.map(row => row.text), ['新记录', '旧记录']);
    assert.equal(admin.prepare('SELECT COUNT(*) AS n FROM lines').get()!.n, 2);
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

test('service-log query() 不触发写事务：外部排他写锁期间内存未刷盘行立即可见，跨边界分页与过滤语义一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-log-nolock-'));
  const file = join(dir, 'logs.sqlite');
  let clock = Date.UTC(2026, 11, 20, 8, 0, 0);
  const log = createServiceLog({ file, now: () => clock });
  const writer = new DatabaseSync(file);
  try {
    log.append('已落盘执行器普通行 traceId=tr-1', { source: 'executor', at: clock });
    clock += 1_000;
    log.append('请求失败：已落盘行情错误 traceId=tr-1', { source: 'market', at: clock });
    log.flush();
    assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM lines').get()!.n, 2);

    // 另一连接持有 BEGIN IMMEDIATE 写锁：若 query() 尝试 flush() 将触发 2000ms busy_timeout 并抛错
    writer.exec('BEGIN IMMEDIATE');
    try {
      clock += 1_000;
      log.append('未刷盘执行器行A keyword_hit traceId=tr-1', { source: 'executor', at: clock });
      clock += 1_000;
      log.append('告警：未刷盘执行器告警B keyword_hit traceId=tr-2', { source: 'executor', at: clock });
      clock += 1_000;
      log.append('未刷盘DEX行C', { source: 'dex', at: clock });

      const started = performance.now();
      const p1 = log.query({ limit: 2 });
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 500, `读查询不得等待写锁（实测 ${elapsed.toFixed(1)}ms）`);
      assert.deepEqual(p1.items.map(r => [r.id, r.text]), [
        ['5', '未刷盘DEX行C'],
        ['4', '告警：未刷盘执行器告警B keyword_hit traceId=tr-2'],
      ]);
      assert.equal(p1.next, '4');

      // before 游标平滑穿过内存 pending 与已落盘 SQLite 边界，无重复无遗漏
      const p2 = log.query({ before: Number(p1.next), limit: 2 });
      assert.deepEqual(p2.items.map(r => [r.id, r.text]), [
        ['3', '未刷盘执行器行A keyword_hit traceId=tr-1'],
        ['2', '请求失败：已落盘行情错误 traceId=tr-1'],
      ]);
      assert.equal(p2.next, '2');
      const p3 = log.query({ before: Number(p2.next), limit: 2 });
      assert.deepEqual(p3.items.map(r => [r.id, r.text]), [
        ['1', '已落盘执行器普通行 traceId=tr-1'],
      ]);
      assert.equal(p3.next, null);

      // 验证各类过滤条件在 pending + SQLite 合并视图上完全一致
      assert.deepEqual(
        log.query({ filter: 'problems' }).items.map(r => r.id),
        ['4', '2'],
      );
      assert.deepEqual(
        log.query({ source: 'executor', q: 'KEYWORD_HIT' }).items.map(r => r.id),
        ['4', '3'],
      );
      assert.deepEqual(
        log.query({ traceId: 'tr-1' }).items.map(r => r.id),
        ['3', '2', '1'],
      );
      assert.deepEqual(
        log.query({ from: Date.UTC(2026, 11, 20, 8, 0, 1), to: Date.UTC(2026, 11, 20, 8, 0, 3) }).items.map(r => r.id),
        ['4', '3', '2'],
      );

      // 确认读期间 SQLite 仍只有最初 2 行（0 次写操作）
      assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM lines').get()!.n, 2);
    } finally {
      writer.exec('ROLLBACK');
    }

    // 释放写锁后刷盘，落盘后的 ID 与刷盘前虚拟 ID 完全一致且零重复
    log.flush();
    assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM lines').get()!.n, 5);
    assert.deepEqual(
      log.query({ limit: 10 }).items.map(r => r.id),
      ['5', '4', '3', '2', '1'],
    );
  } finally {
    writer.close();
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service-log source=executor UNION ALL 子查询：交错 NULL 与 executor 行严格按 id DESC 分页且走 lines_source 索引', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-log-union-'));
  const file = join(dir, 'logs.sqlite');
  const baseAt = Date.UTC(2026, 11, 21, 0, 0, 0);
  const init = createServiceLog({ file, now: () => baseAt });
  init.close();

  // 直接构造交错的 NULL（旧版回滚行）、'executor'、'market'、'dex' 行
  const seed = new DatabaseSync(file);
  const expectedExecutorIds: string[] = [];
  try {
    const ins = seed.prepare('INSERT INTO lines (at, level, text, source, trace_id) VALUES (?, ?, ?, ?, ?)');
    seed.exec('BEGIN');
    for (let i = 1; i <= 60; i++) {
      const source = i % 4 === 0 ? null : i % 4 === 1 ? 'executor' : i % 4 === 2 ? 'market' : 'dex';
      const level = i % 3 === 0 ? 'problem' : 'info';
      ins.run(baseAt + i * 1_000, level, `row-${i}`, source, i % 5 === 0 ? 'trace-five' : null);
      if (source === null || source === 'executor') expectedExecutorIds.push(String(i));
    }
    seed.exec('COMMIT');
  } finally {
    seed.close();
  }

  const capturedSqls: string[] = [];
  const log = createServiceLog({ file, now: () => baseAt + 100_000 });
  try {
    // 追加 3 条未刷盘日志（2 条 executor + 1 条 market）
    log.append('pending-exec-61', { source: 'executor', level: 'problem', traceId: 'trace-five' });
    log.append('pending-mkt-62', { source: 'market' });
    log.append('pending-exec-63', { source: 'executor' });
    expectedExecutorIds.push('61', '63');
    expectedExecutorIds.reverse(); // 严格按 id DESC

    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function patched(sql: string) {
      capturedSqls.push(String(sql));
      return origPrepare.call(this, sql);
    };
    const pagedIds: string[] = [];
    try {
      let before: number | null = null;
      do {
        const page = log.query({ source: 'executor', before, limit: 7 });
        for (const item of page.items) {
          assert.equal(item.source, 'executor');
          pagedIds.push(item.id);
        }
        before = page.next === null ? null : Number(page.next);
      } while (before !== null);
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }

    assert.deepEqual(pagedIds, expectedExecutorIds, 'UNION ALL + pending 跨页结果须与全局 id DESC 精确一致');

    // 带组合过滤条件（problems + traceId）时同时命中 pending(61)、NULL 分支(60) 与 executor 分支(45)
    const filtered = log.query({ source: 'executor', filter: 'problems', traceId: 'trace-five', limit: 20 });
    assert.deepEqual(
      filtered.items.map(r => r.id),
      ['61', '60', '45'],
    );
  } finally {
    log.close();
  }

  const unionSql = capturedSqls.find(s => s.includes('UNION ALL'));
  assert.ok(unionSql, 'source=executor 应生成 UNION ALL 子查询');
  const planDb = new DatabaseSync(file);
  try {
    const planDetails = planDb.prepare(`EXPLAIN QUERY PLAN ${unionSql}`).all().map(r => String(r.detail));
    assert.ok(planDetails.some(d => d.includes('USING INDEX lines_source')), `应命中 lines_source 索引: ${planDetails.join(' | ')}`);
    assert.equal(planDetails.some(d => /\bSCAN lines\b/.test(d)), false, `不得全表扫描 lines: ${planDetails.join(' | ')}`);
  } finally {
    planDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
