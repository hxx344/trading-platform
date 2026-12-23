import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { packNumbers, unpackNumbers } from '../src/core/numeric-block.ts';
import { maintainSqlite } from '../src/service/sqlite-maintenance.ts';
import { blankCheckpoint, openSettlementStore, SettlementConflict, SETTLEMENT_FILE } from '../src/monitor/settlement-store.ts';
import { openPerpetualCache, PERPETUAL_CACHE_FILE } from '../src/monitor/perpetual-cache.ts';
import { legBlocks, LEG_BLOCK_SCHEMA, legRange, LEG_ROW_SCHEMA } from '../src/funding-arb/sample-blocks.ts';
import { FUNDING_ARB_DB_FILE } from '../src/funding-arb/store.ts';
import { settlementBlocks } from '../src/monitor/settlement-blocks.ts';

const BASE = Date.UTC(2026, 10, 1), HOUR = 3_600_000, DAY = HOUR * 24;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-maintain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, run: (...flags: string[]) => maintainSqlite(dir, flags, () => {}) };
}
test('数值块保留双精度、空值与不规则时差，错键、校验损坏和过大展开拒绝读取', () => {
  const rows = Array.from({ length: 96 }, (_, i) =>
    [i * 900_000 + 3, i % 5 ? i / 1e8 : null, i ? Math.PI / i : -0, i % 2 ? 1e-200 : -1e200, null]);
  const scales = [0, 1e8, 1e6, 1, 1];
  const buf = packNumbers('key', scales, rows, 96);
  assert.deepEqual(unpackNumbers('key', scales, buf, 96), rows);
  assert.throws(() => unpackNumbers('wrong', scales, buf, 96));
  assert.throws(() => unpackNumbers('key', scales, buf, 2));
  buf[3] ^= 1;
  assert.throws(() => unpackNumbers('key', scales, buf, 96));
});

test('压缩结算跨块、前后锚点、重放冲突、断点回滚、增量及解包后继续读取', t => {
  const { dir, run } = fixture(t);
  const file = join(dir, SETTLEMENT_FILE);
  let store = openSettlementStore(file);
  const rows = Array.from({ length: 2100 }, (_, i) => ({ time: BASE + i * HOUR + i % 9,
    rate: i % 3 ? (i - 500) / 1e8 : Math.PI / 1e8 }));
  const end = BASE + 2200 * HOUR;
  const contract = { id: 0, identity: 'contract', host: 'demo', listedAt: null };
  const { id, state } = store.commit(contract, { ...blankCheckpoint(), from: BASE, to: end }, rows, end);
  contract.id = id;
  store.close();
  run('--pack');
  run('--pack');
  const read = new DatabaseSync(file);
  const blocks = settlementBlocks(read);
  assert.deepEqual(blocks.neighbors(id, rows[800]!.time, true), rows.slice(794, 800).reverse());
  assert.deepEqual(blocks.neighbors(id, rows[800]!.time, false), rows.slice(801, 807));
  read.close();
  store = openSettlementStore(file);
  const extra = { time: end, rate: -0 };
  try {
    assert.deepEqual(store.records(id, rows[600]!.time, rows[1800]!.time), rows.slice(600, 1801));
    assert.throws(() => store.records(id, BASE, end), /区间无效/);
    const conflict = { ...rows[42]!, rate: -0.2 };
    assert.throws(() => store.checkOverlap(id, [conflict]), SettlementConflict);
    assert.throws(() => store.commit(contract, state, [extra, conflict], end), SettlementConflict);
    assert.deepEqual(store.records(id, end, end), []);
    const fail = new DatabaseSync(file);
    try {
      fail.exec("CREATE TRIGGER fail_save BEFORE UPDATE ON settlement_contracts BEGIN SELECT RAISE(ABORT,'disk full'); END");
      assert.throws(() => store.commit(contract, state, [extra], end), /disk full/);
      fail.exec('DROP TRIGGER fail_save');
      assert.deepEqual(store.records(id, end, end), []);
    } finally { fail.close(); }
    assert.equal(store.commit(contract, state, [rows[42]!, extra], end).state.count, 2101);
  } finally { store.close(); }
  run('--unpack');
  const reports: string[] = [];
  maintainSqlite(dir, ['--unpack'], s => reports.push(s));
  assert.ok(reports.some(s => s.includes('跳过收缩')));
  store = openSettlementStore(file);
  try {
    assert.equal(store.load(contract.identity, null)!.state.count, 2101);
    assert.deepEqual(store.records(id, end, end), [{ time: end, rate: 0 }]);
  } finally { store.close(); }
});

test('拒绝外表级联引用、未知触发器与版本，保留原历史与引用行', t => {
  const { dir, run } = fixture(t);
  const file = join(dir, SETTLEMENT_FILE);
  openSettlementStore(file).close();
  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO settlements VALUES(1,${BASE},0.125);
    CREATE TABLE refs(contract INTEGER,time INTEGER,FOREIGN KEY(contract,time) REFERENCES settlements(contract,time) ON DELETE CASCADE);
    INSERT INTO refs SELECT contract,time FROM settlements`);
  db.close();
  assert.throws(() => run('--pack'), /外键/);
  const check = new DatabaseSync(file);
  assert.equal(check.prepare('SELECT time FROM refs').get()!.time, BASE);
  assert.equal(check.prepare('SELECT rate FROM settlements').get()!.rate, 0.125);
  check.exec('DROP TABLE refs; CREATE TRIGGER extension AFTER UPDATE ON settlement_hosts BEGIN DELETE FROM settlements; END');
  check.close();
  assert.throws(() => run('--pack'), /触发器/);
  const newer = new DatabaseSync(file);
  newer.exec('DROP TRIGGER extension; PRAGMA user_version=2');
  newer.close();
  assert.throws(() => run('--pack'), /版本/);
});

test('裁剪水位损坏拒绝读取和解包，修复后源块仍保留两行', t => {
  const { dir, run } = fixture(t);
  const file = join(dir, FUNDING_ARB_DB_FILE);
  const db = new DatabaseSync(file);
  db.exec(LEG_ROW_SCHEMA);
  db.exec(`INSERT INTO leg_funding_samples(asset_key,venue,bucket_at,ann_rate)
    VALUES ('crypto:A','bybit',${BASE},0.1),('crypto:A','bybit',${BASE + 900000},0.2)`);
  db.close();
  run('--pack');
  const damaged = new DatabaseSync(file);
  const blocks = legBlocks(damaged);
  blocks.prune(BASE);
  damaged.exec('UPDATE leg_history_floor SET cutoff=cutoff+1');
  assert.throws(() => blocks.prune(BASE + DAY), /水位/);
  assert.throws(() => legRange(damaged, 'crypto:A', 'bybit', 'key', BASE, BASE + DAY, BASE + DAY), /水位/);
  damaged.close();
  assert.throws(() => run('--unpack'), /水位/);
  const fix = new DatabaseSync(file);
  fix.exec("UPDATE leg_history_floor SET cutoff=cutoff-1; ALTER TABLE leg_history_floor ADD COLUMN state TEXT; UPDATE leg_history_floor SET state='keep'");
  fix.close();
  assert.throws(() => run('--unpack'), /水位表结构/);
  const extension = new DatabaseSync(file);
  assert.equal(extension.prepare('SELECT state FROM leg_history_floor').get()!.state, 'keep');
  extension.exec('ALTER TABLE leg_history_floor DROP COLUMN state');
  extension.close();
  run('--unpack');
  const check = new DatabaseSync(file);
  assert.deepEqual(check.prepare('SELECT bucket_at FROM leg_funding_samples ORDER BY bucket_at').all().map(r => r.bucket_at), [BASE, BASE + 900000]);
  check.close();
});

test('块尾时间损坏时拒绝裁剪并保留水位，清理积压分批验证回收', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(LEG_BLOCK_SCHEMA);
    const blocks = legBlocks(db);
    for (const at of [BASE, BASE + 900000, BASE + DAY]) {
      blocks.insert('A', 'bybit', at, 0.01, 0, 1, null, null, null, 5, 1, at, 2, 3, at);
    }
    blocks.seal();
    db.exec('UPDATE leg_funding_samples SET last_at=first_at WHERE sealed=1');
    assert.throws(() => blocks.prune(BASE + 900000), /压缩块/);
    const count = () => db.prepare('SELECT count(*) AS n FROM leg_funding_samples').get()!.n;
    assert.equal(count(), 2);
    assert.equal(db.prepare('SELECT cutoff FROM leg_history_floor').get()!.cutoff, 0);
    db.exec('UPDATE leg_funding_samples SET last_at=first_at+900000 WHERE sealed=1');
    for (let i = 0; i < 40; i++) blocks.insert('B'+i, 'bybit', BASE, 0, 0, 1, null, null, null, 5, 1, BASE, 2, 3, BASE);
    blocks.prune(BASE + 900000);
    assert.equal(count(), 10);
    blocks.seal();
    assert.equal(count(), 2);
  } finally { db.close(); }
});

test('坏块不能解包，未知列不丢失，转换失败保留原表', t => {
  const { dir, run } = fixture(t);
  const file = join(dir, SETTLEMENT_FILE);
  openSettlementStore(file).close();
  const sql = (q: string) => {
    const db = new DatabaseSync(file);
    try { db.exec(q); } finally { db.close(); }
  };
  sql(`INSERT INTO settlements VALUES(1,${BASE},1.5)`);
  assert.throws(() => run('--pack'));
  sql('UPDATE settlements SET rate=0.125; ALTER TABLE settlements ADD COLUMN extra TEXT');
  assert.throws(() => run('--pack'), /结构/);
  sql('ALTER TABLE settlements DROP COLUMN extra');
  run('--pack');
  sql('UPDATE settlements SET payload=zeroblob(30)');
  assert.throws(() => run('--unpack'));
  const store = openSettlementStore(file);
  try { assert.throws(() => store.records(1, BASE, BASE)); } finally { store.close(); }
});

test('停机后仍在 WAL 的已提交记录随库转换，旁路链接和孤立文件拒绝操作', t => {
  const { dir, run } = fixture(t);
  const file = join(dir, SETTLEMENT_FILE);
  writeFileSync(file + '-wal', 'orphan');
  assert.throws(() => run('--pack'), /孤立/);
  rmSync(file + '-wal');
  openSettlementStore(file).close();
  linkSync(file, file + '-shm');
  assert.throws(() => run('--pack'), /链接/);
  rmSync(file + '-shm');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO settlements VALUES(3,${BASE},0.01234567891)");
    process.exit(0);
  `, file], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(existsSync(file + '-wal'));
  run('--pack');
  const store = openSettlementStore(file);
  try { assert.deepEqual(store.records(3, BASE, BASE), [{ time: BASE, rate: 0.01234567891 }]); }
  finally { store.close(); }
});

test('套利样本封存失败回滚，过期前缀精确裁剪，换合约不串档', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(LEG_BLOCK_SCHEMA);
    db.exec("CREATE TABLE funding_contracts(id INTEGER PRIMARY KEY, identity TEXT); INSERT INTO funding_contracts VALUES(1,'A'),(2,'B')");
    const blocks = legBlocks(db);
    for (let i = 0; i < 99; i++) {
      const at = BASE + i * 900_000;
      blocks.insert('coin', 'bybit', at, 0.03, null, 8, null, null, null, 3, i === 3 ? 2 : 1, at, 1, 2, at - 9);
    }
    const read = () => legRange(db, 'coin', 'bybit', 'A', 0, BASE + DAY * 2, BASE + DAY * 2);
    const all = read();
    assert.equal(all.size, 98);
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON leg_funding_samples BEGIN SELECT RAISE(ABORT,'disk full'); END");
    assert.throws(() => blocks.seal(), /disk full/);
    assert.deepEqual(read(), all);
    db.exec('DROP TRIGGER fail');
    blocks.seal();
    assert.deepEqual(read(), all);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leg_funding_samples').get()!.n, 4);
    blocks.prune(BASE + HOUR);
    assert.deepEqual(read(), new Map([...all].filter(([at]) => at >= BASE + HOUR)));
    blocks.prune(BASE + DAY);
    assert.equal(read().size, 3);
  } finally { db.close(); }
});

test('清理仅删除两份退役录制，拒绝伪装账本、硬链接、写入中的库和错误参数', t => {
  const { dir, run } = fixture(t);
  const files = ['aster-wick-recording.sqlite', 'cex-wick-recording.sqlite'].map(n => join(dir, n));
  const ledger = join(dir, 'aster-wick.sqlite');
  writeFileSync(ledger, 'ledger');
  const remove = '--delete-retired-recordings';
  assert.throws(() => run('--unpack', remove));
  assert.throws(() => run('--delete-all'));
  linkSync(ledger, files[0]!);
  assert.throws(() => run(remove), /链接/);
  rmSync(files[0]!);
  for (const [i, name] of files.entries()) {
    const db = new DatabaseSync(name);
    try {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=1;
        CREATE TABLE rec_sessions(session_id TEXT,started_at INTEGER);
        CREATE TABLE rec_books(venue INTEGER,sym_id INTEGER,k INTEGER,bid TEXT,ask TEXT);
        CREATE TABLE rec_symbols(id INTEGER);
        CREATE TABLE rec_agg_trades(k INTEGER);
        CREATE TABLE rec_universe_scans(id INTEGER);
        CREATE TABLE rec_universe_items(id INTEGER);
        CREATE TABLE rec_events(session_id TEXT,symbol TEXT,kind TEXT${i ? ',venue TEXT' : ''});`);
      if (!i) {
        db.exec('BEGIN IMMEDIATE');
        assert.throws(() => run(remove), /lock|busy/i);
        db.exec('ROLLBACK; CREATE TABLE orders(id INTEGER)');
      }
    } finally { db.close(); }
  }
  run();
  assert.throws(() => run(remove), /非预期/);
  assert.ok(files.every(f => existsSync(f)));
  const repaired = new DatabaseSync(files[0]!);
  repaired.exec('DROP TABLE orders');
  repaired.close();
  run(remove);
  run(remove);
  assert.ok(files.every(f => !existsSync(f)));
  assert.equal(readFileSync(ledger, 'utf8'), 'ledger');
});

test('独立公开缓存重压 gzip 后原 API 逐值读取', t => {
  const { dir, run } = fixture(t);
  const file = join(dir, PERPETUAL_CACHE_FILE);
  let cache = openPerpetualCache(file);
  const rows = Array.from({ length: 500 }, (_, i) => ['bybit', i % 10, null, 1.234567891]);
  cache.saveQualitySample(BASE, rows);
  cache.close();
  const extra = new DatabaseSync(file);
  extra.exec('CREATE TRIGGER extension AFTER UPDATE ON quality_samples BEGIN DELETE FROM quality_samples; END');
  extra.close();
  assert.throws(() => run('--pack'), /触发器/);
  const fix = new DatabaseSync(file);
  fix.exec('DROP TRIGGER extension');
  fix.close();
  run('--pack');
  cache = openPerpetualCache(file);
  try { assert.deepEqual([...cache.loadQualitySamples(BASE)], [{ bucket: BASE, rows }]); }
  finally { cache.close(); }
});
