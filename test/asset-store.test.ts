// The service's asset reads: "not imported" answers before the first import, the imported ledger read through the
// copied workbench functions after it, and an import picked up by a reader that is already open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { ASSET_DB_FILE, openAssetDb, SNAPSHOT_CLOSED } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore, parseImportInfo } from '../src/asset/store.ts';
import { notImported } from '../src/asset/views.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { OTHER_OWNER, OWNER, dayBefore, writeWorkbenchLedger } from './asset-fixture.ts';

const NOW = Date.parse('2026-11-10T04:00:00Z');
const TODAY = '2026-11-10';

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'tp-asset-store-'));
  const from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data');
  writeWorkbenchLedger(from, { now: NOW });
  const reader = createAssetStore(join(dataDir, ASSET_DB_FILE), { now: () => NOW });
  const load = (owner = OWNER) => importLedger({ from, owner, dataDir, now: () => NOW });
  return { root, from, dataDir, reader, load, done: () => { reader.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('资产读取：未导入时每个接口都给空数据并标明 imported:false', async () => {
  const w = workspace();
  try {
    assert.deepEqual(await w.reader.state(), notImported.state());
    assert.deepEqual(await w.reader.ledger(), notImported.ledger(TODAY));
    assert.deepEqual(await w.reader.history(), notImported.history(TODAY));
    assert.deepEqual(await w.reader.withdrawals(), notImported.withdrawals());
    assert.deepEqual(await w.reader.cashFlows(), notImported.cashFlows());
    assert.deepEqual(await w.reader.dailyChanges(), { imported: false, importedAt: null, generation: null, today: TODAY, windowStart: '2026-08-13', days: [] });
    assert.deepEqual(await w.reader.period('P1'), { imported: false, importedAt: null, generation: null, id: 'P1', rows: [] });
    // An empty file of a crashed first import (no tables yet) reads as not imported too.
    const empty = mkdtempSync(join(tmpdir(), 'tp-asset-empty-'));
    new DatabaseSync(join(empty, ASSET_DB_FILE)).close();
    const reader = createAssetStore(join(empty, ASSET_DB_FILE), { now: () => NOW });
    try { assert.equal((await reader.state()).imported, false); } finally { reader.close(); rmSync(empty, { recursive: true, force: true }); }
  } finally { w.done(); }
});

test('资产读取：导入后各接口按工作台口径给出账本、历史、每日变化、出金与资金流', async () => {
  const w = workspace();
  try {
    w.load();
    const importedAt = new Date(NOW).toISOString();
    const state = await w.reader.state();
    assert.ok(state.generation);
    assert.deepEqual(state, { imported: true, importedAt, generation: state.generation, source: { file: 'ledger.sqlite', owner: OWNER }, dataKind: 'personal', assets: 6,
      snapshots: { count: 9, first: dayBefore(NOW, 9), last: dayBefore(NOW, 1), archived: 1 } });

    const ledger = await w.reader.ledger();
    assert.equal(ledger.imported, true);
    assert.equal(ledger.today, TODAY);
    // The registered withdrawal is shown as one more row, the way assetDisplayRows does in the workbench.
    assert.equal(ledger.rows.length, 7);
    assert.equal(ledger.rows.filter(row => row.project.trim() === '出金').reduce((sum, row) => sum + (row.value ?? 0), 0), 800);
    assert.deepEqual(ledger.rows.map(row => row.value), [...ledger.rows.map(row => row.value)].sort((a, b) => (b ?? 0) - (a ?? 0)), '按估值从高到低');
    const summary = ledger.summary!;
    assert.equal(summary.valuation.total, 13_600 + 6_200 + 3_000 + 750 + 200 + 500);
    assert.equal(summary.exchanges.total, 13_600 + 6_200);
    assert.deepEqual(summary.byExchange.map(item => [item.mode, item.total, item.rows]), [['bybit', 13_600, 1], ['aster', 6_200, 1]]);
    assert.equal(summary.points.total, 200);
    assert.equal(summary.withdrawals.total, 500);
    assert.equal(ledger.ledger!.fx, 7.1);
    assert.equal(ledger.ledger!.withdrawals.length, 1);
    assert.ok(Object.values(ledger.ledger!.connections).every(connection => connection.configured === false && connection.label === undefined), '命令行导入不带连接，连接一律显示未配置、没有尾号');
    assert.equal(ledger.ledger!.asterAccounts.length, 1);
    assert.ok(!('walletAddress' in ledger.ledger!.asterAccounts[0]!));

    const history = await w.reader.history();
    assert.equal(history.dataKind, ledger.ledger!.dataKind);
    assert.equal(history.importedAt, ledger.importedAt);
    assert.deepEqual(history.periods.map(period => period.id).slice(0, 3), [`daily-${dayBefore(NOW, 1)}`, `daily-${dayBefore(NOW, 2)}`, `daily-${dayBefore(NOW, 3)}`]);
    assert.ok(history.periods.some(period => period.id === 'P1') && history.periods.some(period => period.archived && !period.included), '原表期次与导入前记录都在，导入前记录不进曲线');
    assert.ok(history.trend.length >= 10, '曲线含原表期次与每日快照');
    assert.ok(history.trend.every(point => Number.isFinite(point.adjusted)));
    assert.ok(history.annualized, '有年化指标');

    const daily = await w.reader.dailyChanges();
    assert.equal(daily.imported, true);
    assert.equal(daily.today, TODAY);
    assert.ok(daily.days.length >= 8, '每个有快照的日子都有一行');

    const withdrawals = await w.reader.withdrawals();
    assert.deepEqual(withdrawals.withdrawals.map(item => [item.date, item.amount]), [[dayBefore(NOW, 5), 300]]);
    assert.equal(withdrawals.embedded.total, 500);

    const flows = await w.reader.cashFlows();
    assert.equal(flows.audit.length, 3, '审计历史含全部版本');
    assert.deepEqual(flows.evidence.map(row => [row.amount, row.status]), [['1000', 'external']], '作废的不计入');
    assert.deepEqual(flows.voided.map(row => row.amount), ['-200']);

    const period = await w.reader.period('P1', state.generation);
    assert.equal(period!.rows.length, 6);
    for (const view of [ledger, history, daily, withdrawals, flows, period]) assert.equal(view?.generation, state.generation);
    assert.equal((await w.reader.period(`daily-${dayBefore(NOW, 2)}`))!.rows.length, 6);
    assert.deepEqual((await w.reader.period('archive-0f1e2d3c-4b5a-4968-8776-655443322110-1'))!.rows, []);
    assert.equal(await w.reader.period('P9'), null);
    assert.equal(await w.reader.period('daily-2030-01-01'), null);
  } finally { w.done(); }
});

test('资产读取：服务先启动后导入、再次导入换用户，已打开的读取都能看到新数据', async () => {
  const w = workspace();
  try {
    assert.equal((await w.reader.state()).imported, false);
    w.load();
    assert.equal((await w.reader.state()).source!.owner, OWNER);
    w.load(OTHER_OWNER);
    const state = await w.reader.state();
    assert.deepEqual([state.source!.owner, state.assets, state.snapshots.count], [OTHER_OWNER, 1, 1]);
    assert.equal((await w.reader.ledger()).rows.length, 1);
  } finally { w.done(); }
});

test('资产读取：导入记录损坏时读取报错，不当作未导入', async () => {
  assert.throws(() => parseImportInfo('{"importedAt":1}'), /import-info/);
  assert.deepEqual(parseImportInfo(JSON.stringify({ importedAt: 'x', file: 'f', owner: 'o', assets: '3', settings: ['a', 1] })), { importedAt: 'x', file: 'f', owner: 'o', assets: 3, snapshots: 0, settings: ['a'] });
  const w = workspace();
  try {
    w.load();
    const db = new DatabaseSync(join(w.dataDir, ASSET_DB_FILE));
    db.prepare("DELETE FROM settings WHERE key = 'source-ledger'").run();
    db.close();
    await assert.rejects(w.reader.ledger(), /缺少原表数据/);
  } finally { w.done(); }
});

/**
 * Runs `commit` right before the statement that follows the next import-info read, on whatever connection: an import by
 * another process landing between the metadata and the data of one answer (issue #11).
 */
function commitAfterImportInfo(commit: () => void) {
  const originalGet = StatementSync.prototype.get;
  const originalAll = StatementSync.prototype.all;
  let armed = false, fired = false;
  const wrap = <T extends typeof originalGet | typeof originalAll>(original: T): T =>
    function (this: StatementSync, ...args: Parameters<T>) {
      if (armed) {
        armed = false;
        fired = true;
        commit();
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      const result = (original as (...a: unknown[]) => unknown).apply(this, args);
      if (!fired && /^SELECT value FROM settings WHERE key = 'import-info'$/.test(this.sourceSQL)) armed = true;
      return result;
    } as T;
  StatementSync.prototype.get = wrap(originalGet);
  StatementSync.prototype.all = wrap(originalAll);
  return {
    fired: () => fired,
    restore: () => {
      StatementSync.prototype.get = originalGet;
      StatementSync.prototype.all = originalAll;
    },
  };
}

test('资产读取：另一连接在导入记录与数据之间提交整体替换，每个接口只给完整的一代（#11）', async () => {
  const w = workspace();
  try {
    const later = NOW + 60_000;
    const a = new Date(NOW).toISOString(), b = new Date(later).toISOString();
    const loadA = () => importLedger({ from: w.from, owner: OWNER, dataDir: w.dataDir, now: () => NOW });
    const loadB = () => importLedger({ from: w.from, owner: OTHER_OWNER, dataDir: w.dataDir, now: () => later });
    const kept = `daily-${dayBefore(NOW, 2)}`;
    // Each answer names its generation (importedAt) and carries data that differs between ledger A (alice) and B (bob).
    const reads: [string, () => Promise<unknown>, (answer: any) => [string | null, unknown]][] = [
      ['state', () => w.reader.state(), s => [s.importedAt, [s.source.owner, s.assets, s.snapshots.count]]],
      ['ledger', () => w.reader.ledger(), l => [l.importedAt, l.rows.length]],
      ['history', () => w.reader.history(), h => [h.importedAt, h.periods.filter((p: { id: string }) => p.id.startsWith('daily-')).length]],
      ['dailyChanges', () => w.reader.dailyChanges(), d => [d.importedAt, d.days.length]],
      ['withdrawals', () => w.reader.withdrawals(), d => [d.importedAt, d.withdrawals.length]],
      ['cashFlows', () => w.reader.cashFlows(), c => [c.importedAt, c.audit.length]],
      ['period', () => w.reader.period(kept), p => [p?.importedAt ?? null, p?.rows.length ?? null]],
    ];
    // The whole answers of A and B, read without interference; each endpoint's data differs between them.
    loadA();
    const ofA = await Promise.all(reads.map(([, read, pick]) => read().then(pick)));
    loadB();
    const ofB = await Promise.all(reads.map(([, read, pick]) => read().then(pick)));
    reads.forEach(([name], index) => {
      assert.equal(ofA[index]![0], a, name);
      // B has no daily snapshot of that day: its period answer is null.
      assert.equal(ofB[index]![0], name === 'period' ? null : b, name);
      assert.notDeepEqual(ofA[index]![1], ofB[index]![1], `${name}：A 与 B 的数据可区分`);
    });
    for (const [index, [name, read, pick]] of reads.entries()) {
      loadA();
      const hook = commitAfterImportInfo(loadB);
      let answer: unknown;
      try { answer = await read(); } finally { hook.restore(); }
      assert.ok(hook.fired(), `${name}：B 在这次应答的导入记录与数据之间提交`);
      assert.deepEqual(pick(answer), ofA[index], `${name}：应答整份属于提交前的 A，不混入 B`);
      assert.deepEqual(pick(await read()), ofB[index], `${name}：下一次读取整份是 B`);
    }
  } finally { w.done(); }
});

test('资产读取：读取事务出错即释放，不挡另一连接的写入，之后的读取看到最新提交（#11）', async () => {
  const w = workspace();
  try {
    w.load();
    const file = join(w.dataDir, ASSET_DB_FILE);
    const other = new DatabaseSync(file);
    try {
      // The import record breaks: the read fails inside its transaction, and the transaction is released.
      other.prepare("UPDATE settings SET value = '{}' WHERE key = 'import-info'").run();
      await assert.rejects(w.reader.state(), /import-info/);
      await assert.rejects(w.reader.ledger(), /import-info/);
      // A leftover transaction would keep the reader on the old state (or fail the next BEGIN); the next import shows at once.
      importLedger({ from: w.from, owner: OTHER_OWNER, dataDir: w.dataDir, now: () => NOW + 1 });
      assert.equal((await w.reader.state()).source!.owner, OTHER_OWNER);
    } finally { other.close(); }

    // db.ts snapshot(): a statement issued after the transaction ended throws instead of reading a later state; an
    // exception rolls the transaction back; a writer commits while a snapshot is open (WAL, nothing waits).
    const reader = openAssetDb(file, { mode: 'snapshot' });
    const writer = openAssetDb(file);
    try {
      const owner = (database: { prepare(sql: string): { get<T>(): T | null } }) => JSON.parse(database.prepare("SELECT value FROM settings WHERE key = 'import-info'").get<{ value: string }>()!.value).owner as string;
      await assert.rejects(reader.snapshot(async database => { await null; return database.prepare('SELECT 1 AS one').first(); }), new RegExp(SNAPSHOT_CLOSED));
      assert.throws(() => reader.snapshot(() => { throw new Error('读取中途失败'); }), /读取中途失败/);
      const seen = reader.snapshot(database => {
        const before = owner(database);
        writer.replace(() => { writer.prepare("UPDATE settings SET value = json_set(value, '$.owner', 'carol') WHERE key = 'import-info'").run(); });
        return [before, owner(database)];
      });
      assert.deepEqual(seen, [OTHER_OWNER, OTHER_OWNER], '同一读取事务内看不到中途提交的写入');
      assert.equal(reader.snapshot(owner), 'carol', '事务结束后的下一次读取看到它');
    } finally { reader.close(); writer.close(); }
  } finally { w.done(); }
});

test('服务配置：asset 可选，只接受空对象；只配 asset 即可启动', () => {
  const base = { secretsFile: '/etc/tp/secrets.json' };
  const only = parseServiceConfig({ ...base, asset: {} });
  assert.deepEqual([only.asset, only.oil], [{}, undefined]);
  assert.ok(!('asset' in parseServiceConfig(base)), '没有 asset 时配置里没有它');
  // A retired `pairs` block next to asset is ignored (docs/pair-removal.md) and does not change the asset block.
  const withRetired = parseServiceConfig({ ...base, pairs: [{ id: 'p1', main: 'main', long: 'a', short: 'b' }], asset: {} });
  assert.deepEqual(withRetired.asset, {});
  assert.throws(() => parseServiceConfig({ ...base, asset: { dataDir: '/x' } }), /asset 无效（本版本只接受空对象 \{\}）/);
  assert.throws(() => parseServiceConfig({ ...base, asset: [] }), /asset 无效/);
  assert.throws(() => parseServiceConfig({ ...base, asset: null }), /asset 无效/);
});

test('资产读视图缓存：同版本复用对象，跨连接行修改、本进程写入与跨日均立即失效', async () => {
  const w = workspace();
  let clock = NOW;
  const store = createAssetStore(join(w.dataDir, ASSET_DB_FILE), { now: () => clock });
  try {
    w.load();
    const l1 = await store.ledger();
    const l2 = await store.ledger();
    assert.equal(l1, l2, '同一数据版本内重复读取应命中视图缓存');

    // 另一连接直接更新数据行（不改 import-info），PRAGMA data_version 变化必须使缓存立即失效。
    const other = new DatabaseSync(join(w.dataDir, ASSET_DB_FILE));
    try {
      other.prepare("UPDATE settings SET value = '7.5' WHERE key = 'fx'").run();
    } finally { other.close(); }
    const l3 = await store.ledger();
    assert.notEqual(l3, l2, '外部连接写入后必须失效缓存');
    assert.equal(l3.ledger!.fx, 7.5);

    // 本进程写操作（editFx）后缓存必须立即失效。
    await store.editFx({ fx: 7.25 });
    const l4 = await store.ledger();
    assert.equal(l4.ledger!.fx, 7.25);

    // 北京时间跨日后 ledger 的 today 变更必须失效缓存。
    clock += 24 * 3_600_000;
    const l5 = await store.ledger();
    assert.notEqual(l5.today, l4.today);
  } finally {
    store.close();
    w.done();
  }
});

test('资产总览快速快照：overviewSnapshot 缓存复用、口径与 ledger+dailyChanges 一致且外部写入/跨日即失效', async () => {
  const w = workspace();
  let clock = NOW;
  const store = createAssetStore(join(w.dataDir, ASSET_DB_FILE), { now: () => clock });
  try {
    // 1. 未导入态安全返回 imported: false 且无缓存持仓 O(1) 返回空结果
    const emptySnap = await store.overviewSnapshot!();
    assert.equal(emptySnap.ledger.imported, false);
    assert.equal(emptySnap.dailyChanges.imported, false);
    assert.deepEqual(emptySnap.dailyChanges.days, []);
    const emptyPos = await store.cachedOverviewPositions!();
    assert.equal(emptyPos.exchanges.length, 0);

    // 2. 导入后与 ledger + dailyChanges().days[0] 精确一致并命中缓存
    w.load();
    const s1 = await store.overviewSnapshot!();
    const s2 = await store.overviewSnapshot!();
    assert.equal(s1, s2, '同数据版本内重复调用 overviewSnapshot 应命中缓存');
    const [fullLedger, fullDaily] = await Promise.all([store.ledger(), store.dailyChanges()]);
    assert.equal(s1.ledger.summary?.valuation.total, fullLedger.summary?.valuation.total);
    assert.equal(s1.ledger.today, fullLedger.today);
    assert.equal(s1.dailyChanges.days.length, 1);
    assert.equal(s1.dailyChanges.days[0]!.date, fullDaily.days[0]!.date);
    assert.equal(s1.dailyChanges.days[0]!.previousDate, fullDaily.days[0]!.previousDate);
    assert.equal(s1.dailyChanges.days[0]!.change, fullDaily.days[0]!.change);
    assert.equal(s1.dailyChanges.days[0]!.adjusted, fullDaily.days[0]!.adjusted);

    // 3. 外部连接修改数据行 -> PRAGMA data_version 变化立刻失效
    const other = new DatabaseSync(join(w.dataDir, ASSET_DB_FILE));
    try {
      other.prepare("UPDATE settings SET value = '7.8' WHERE key = 'fx'").run();
    } finally { other.close(); }
    const s3 = await store.overviewSnapshot!();
    assert.notEqual(s3, s2);
    assert.equal(s3.ledger.ledger!.fx, 7.8);

    // 4. 本进程写操作 -> 立刻失效
    await store.editFx({ fx: 7.3 });
    const s4 = await store.overviewSnapshot!();
    assert.equal(s4.ledger.ledger!.fx, 7.3);

    // 5. 北京时间跨日 -> 立刻失效
    clock += 24 * 3_600_000;
    const s5 = await store.overviewSnapshot!();
    assert.notEqual(s5.ledger.today, s4.ledger.today);
  } finally {
    store.close();
    w.done();
  }
});

test('资产总览快速快照：overviewSnapshot 透传 credentialFallback 且复用版本变化立刻失效缓存', async () => {
  const w = workspace();
  let enabled = false;
  let rev = 'v0';
  const store = createAssetStore(join(w.dataDir, ASSET_DB_FILE), {
    now: () => NOW,
    credentialFallback: {
      gate: () => (enabled ? {
        apiKey: 'cx-key',
        apiSecret: 'cx-secret',
        sourceId: 'crossex',
        sourceLabel: 'CrossEx',
        revision: rev,
      } : null),
      hyperliquid: () => null,
      revision: () => rev,
    },
  });
  try {
    w.load();
    const sOff = await store.overviewSnapshot!();
    const gateOff = sOff.ledger.ledger?.connections.gate;
    assert.equal(gateOff?.configured, false);
    assert.equal(gateOff?.reusedFrom, undefined);

    enabled = true;
    rev = 'v1';
    const sOn = await store.overviewSnapshot!();
    assert.notEqual(sOn, sOff, 'credentialFallback 版本变化后 overviewSnapshot 必须立即失效缓存');
    const gateOn = sOn.ledger.ledger?.connections.gate;
    assert.equal(gateOn?.configured, true);
    assert.equal(gateOn?.reusedFrom, 'crossex');
    assert.equal(gateOn?.reusedFromLabel, 'CrossEx');

    enabled = false;
    rev = 'v2';
    const sBack = await store.overviewSnapshot!();
    assert.notEqual(sBack, sOn);
    const gateBack = sBack.ledger.ledger?.connections.gate;
    assert.equal(gateBack?.configured, false);
  } finally {
    store.close();
    w.done();
  }
});

/** Writes a two-owner workbench DB whose A (genA) and B (genB) share identical total 1000 & importedAt but differ in composition. */
function writeSameTotalTwoGenLedger(file: string, now: number): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE assets (owner TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, id));
      CREATE TABLE connections (owner TEXT NOT NULL, exchange TEXT NOT NULL, encrypted TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(owner, exchange));
      CREATE TABLE sync_locks (owner TEXT PRIMARY KEY NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE settings (owner TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner, key));
      CREATE TABLE snapshots (owner TEXT NOT NULL, date TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, date));`);
    const insert = (table: string, owner: string, key: string, value: unknown) =>
      db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).run(owner, key, typeof value === 'string' ? value : JSON.stringify(value));
    const recent = new Date(now - 60_000).toISOString();
    const d1 = dayBefore(now, 2);
    const d2 = dayBefore(now, 1);

    // Owner A: held=900, withdrawn=100, adjusted=1000, daily change=0
    const rowsA = [
      { id: 'row-1', project: 'bybit', kind: '交易所', quantity: null, price: null, value: 900, cell: 'D2', mode: 'manual', updatedAt: recent, status: '手动估值' },
      { id: 'row-2', project: '出金', kind: '出金', quantity: null, price: null, value: 100, cell: 'D3', mode: 'manual', updatedAt: recent, status: '手动估值' },
    ];
    for (const r of rowsA) insert('assets', 'genA', r.id, r);
    insert('snapshots', 'genA', d1, { id: `daily-${d1}`, date: d1, total: 1000, fx: 7.1, cny: 7100, future: false, difference: 0, assets: rowsA });
    insert('snapshots', 'genA', d2, { id: `daily-${d2}`, date: d2, total: 1000, fx: 7.1, cny: 7100, future: false, difference: 0, assets: rowsA });
    insert('settings', 'genA', 'fx', '7.1');
    insert('settings', 'genA', 'source-ledger', {
      source: 'genA.xlsx', sheet: '资产', startedAt: d1, baselineId: 'P1', baselineDate: d1, fx: 7.1,
      periods: [{ id: 'P1', date: d1, total: 1000, fx: 7.1, cny: 7100, rows: rowsA, future: false, rowSum: 1000, difference: 0 }],
    });

    // Owner B: held=1000, withdrawn=0, adjusted=1000, daily change=+100 (900 -> 1000)
    const rowsBPrev = [
      { id: 'row-1', project: 'bybit', kind: '交易所', quantity: null, price: null, value: 900, cell: 'D2', mode: 'manual', updatedAt: recent, status: '手动估值' },
    ];
    const rowsBCurr = [
      { id: 'row-1', project: 'bybit', kind: '交易所', quantity: null, price: null, value: 1000, cell: 'D2', mode: 'manual', updatedAt: recent, status: '手动估值' },
    ];
    for (const r of rowsBCurr) insert('assets', 'genB', r.id, r);
    insert('snapshots', 'genB', d1, { id: `daily-${d1}`, date: d1, total: 900, fx: 7.1, cny: 6390, future: false, difference: 0, assets: rowsBPrev });
    insert('snapshots', 'genB', d2, { id: `daily-${d2}`, date: d2, total: 1000, fx: 7.1, cny: 7100, future: false, difference: 0, assets: rowsBCurr });
    insert('settings', 'genB', 'fx', '7.1');
    insert('settings', 'genB', 'source-ledger', {
      source: 'genB.xlsx', sheet: '资产', startedAt: d1, baselineId: 'P1', baselineDate: d1, fx: 7.1,
      periods: [{ id: 'P1', date: d1, total: 900, fx: 7.1, cny: 6390, rows: rowsBPrev, future: false, rowSum: 900, difference: 0 }],
    });
  } finally {
    db.close();
  }
}

test('资产日报原子快照：dailyReportSnapshot 未导入态、缓存失效、单事务防同毫秒换代混用（#210）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-asset-dr-snap-'));
  const from = join(root, 'two-gen.sqlite');
  const dataDir = join(root, 'data');
  let clock = NOW;
  let credRev = 'r0';
  writeSameTotalTwoGenLedger(from, NOW);
  const store = createAssetStore(join(dataDir, ASSET_DB_FILE), {
    now: () => clock,
    credentialFallback: {
      gate: () => null,
      hyperliquid: () => null,
      revision: () => credRev,
    },
  });
  try {
    // 1) 未导入态：三视图一致返回 imported: false 且无 generation
    const empty = await store.dailyReportSnapshot!();
    assert.equal(empty.state.imported, false);
    assert.equal(empty.ledger.imported, false);
    assert.equal(empty.dailyChanges.imported, false);
    assert.equal(empty.state.generation, null);
    assert.equal(empty.ledger.generation, null);
    assert.equal(empty.dailyChanges.generation, null);

    const loadA = () => importLedger({ from, owner: 'genA', dataDir, now: () => NOW });
    const loadB = () => importLedger({ from, owner: 'genB', dataDir, now: () => NOW }); // 刻意使用完全相同的 importedAt！
    loadA();
    const s1 = await store.dailyReportSnapshot!();
    const s2 = await store.dailyReportSnapshot!();
    assert.equal(s1, s2, '同数据版本内重复调用 dailyReportSnapshot 应命中缓存');
    assert.equal(s1.state.imported, true);
    assert.equal(s1.state.generation, s1.ledger.generation);
    assert.equal(s1.state.generation, s1.dailyChanges.generation);
    assert.equal(s1.ledger.summary?.measures.held, 900);
    assert.equal(s1.ledger.summary?.measures.withdrawn, 100);
    assert.equal(s1.ledger.summary?.measures.adjusted, 1000);
    assert.equal(s1.dailyChanges.days[0]?.change, 0);
    const genA = s1.state.generation!;
    const isoAt = s1.state.importedAt!;

    // 2) 外部连接在 import-info 与后续查询之间提交同 importedAt、同总值 1000、不同 generation/构成的 B：单事务读整份返回纯 A
    const hook = commitAfterImportInfo(loadB);
    let raced: Awaited<ReturnType<NonNullable<typeof store.dailyReportSnapshot>>>;
    try {
      // 外部修改一次 settings 让缓存先失效，迫使本次真正进入单事务读取并触发 hook
      const ext = new DatabaseSync(join(dataDir, ASSET_DB_FILE));
      try { ext.prepare("UPDATE settings SET value = '7.15' WHERE key = 'fx'").run(); } finally { ext.close(); }
      raced = await store.dailyReportSnapshot!();
    } finally {
      hook.restore();
    }
    assert.ok(hook.fired(), '必须在单事务内 import-info 读取后触发外部 B 提交');
    assert.equal(raced.state.generation, genA);
    assert.equal(raced.ledger.generation, genA);
    assert.equal(raced.dailyChanges.generation, genA);
    assert.equal(raced.ledger.summary?.measures.held, 900, '单事务内绝不混入 B 的 held=1000');
    assert.equal(raced.dailyChanges.days[0]?.change, 0, '单事务内绝不混入 B 的 change=+100');

    // 3) 下一次读取看到完整纯 B（同 importedAt、同总值 1000，但 generation 不同且构成完全一致）
    const afterB = await store.dailyReportSnapshot!();
    assert.equal(afterB.state.importedAt, isoAt);
    assert.notEqual(afterB.state.generation, genA);
    assert.equal(afterB.state.generation, afterB.ledger.generation);
    assert.equal(afterB.state.generation, afterB.dailyChanges.generation);
    assert.equal(afterB.ledger.summary?.measures.held, 1000);
    assert.equal(afterB.ledger.summary?.measures.withdrawn, 0);
    assert.equal(afterB.ledger.summary?.measures.adjusted, 1000);
    assert.equal(afterB.dailyChanges.days[0]?.change, 100);

    // 4) 本进程写、credentialFallback 变更与北京时间跨日均立即失效缓存
    await store.editFx({ fx: 7.4 });
    const afterFx = await store.dailyReportSnapshot!();
    assert.equal(afterFx.ledger.ledger?.fx, 7.4);
    credRev = 'r1';
    const afterCred = await store.dailyReportSnapshot!();
    assert.notEqual(afterCred, afterFx);
    clock += 24 * 3_600_000;
    const afterDay = await store.dailyReportSnapshot!();
    assert.notEqual(afterDay.ledger.today, afterCred.ledger.today);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('openAssetDb 预编译语句 LRU 缓存满 256 正常淘汰且 close() 后清理并拒绝复用', () => {
  const w = workspace();
  try {
    w.load();
    const db = openAssetDb(join(w.dataDir, ASSET_DB_FILE), { mode: 'snapshot' });
    const stmt0 = db.prepare('SELECT 0 AS v');
    assert.equal(stmt0.get<{ v: number }>()?.v, 0);
    // 超过 MAX_CACHED_STATEMENTS(256) 条不同 SQL 正常淘汰旧条目并可重新编译执行
    for (let i = 1; i <= 270; i++) {
      assert.equal(db.prepare(`SELECT ${i} AS v`).get<{ v: number }>()?.v, i);
    }
    assert.equal(stmt0.get<{ v: number }>()?.v, 0);
    db.close();
    assert.throws(() => stmt0.get(), /database is not open|closed/i);
  } finally {
    w.done();
  }
});
