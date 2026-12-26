// 实盘逐笔一档录制（docs/dexspread.md 第 30 节）：录制库的写入、分页与清理，库满停写，主线程缓冲的游标、断点、关键帧与丢弃计数，
// 写入端失败不影响调用方，工作线程写库，以及引擎在一档推送与到线判断时的录制和只读视图。
// 行情、下单与账户全是替身，库是临时目录里的真实 SQLite；不连任何外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { varLighterViews, routePage } from '../src/dex/host.ts';
import { SETTINGS_KEY, TICKS_PAGE_MAX, VAR_POLL_MS, createVarLighterEngine, type EngineOptions } from '../src/varlighter/engine.ts';
import { HyperliquidStream, MAX_DEPTH_MARKETS, type SocketLike } from '../src/varlighter/feeds.ts';
import { LIVE_EXEC_BRAKES_KEY, LIVE_SETTINGS_KEY, createLiveTrader } from '../src/varlighter/live.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { comboPairs, lighterMarket, parseHyperliquidMarkets, parseRhMarkets, varMarket, type Sample } from '../src/varlighter/model.ts';
import { DEFAULT_RECORD_SETTINGS, RECORD_SETTINGS_KEY, RECORD_VENUES, SIGNAL_REPEAT_MS, TICK_KEYFRAME_MS, TICK_RESPAWN_MS, TICK_SRC_MAX_SKEW_MS, createTickRecorder, directTickSink, normalizeRecordSettings, readRecordSettings, workerTickSink, type TickSink, type TickSinkHandlers, type TopQuote } from '../src/varlighter/recorder.ts';
import { RECORD_SEED_RETRY_MS, createDexRecording } from '../src/varlighter/recording.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL, ParamsError } from '../src/varlighter/strategy.ts';
import { createCheckpointWorkerClient, type CheckpointWorkerLike } from '../src/varlighter/checkpoint-worker.ts';
import { createConcurrencyGate } from '../src/varlighter/query-worker.ts';
import { TICK_MAINTENANCE_MS, TICK_MIN_FREE_BYTES, TICK_PRUNE_BATCH_SIZE, TICK_SEQ, createTickWriter, freeBytesOf, openTickReader, openTickStore, type SignalRow, type TickAck, type TickBatch } from '../src/varlighter/tick-store.ts';
import { startTickMaintenance, type TickWorkerRequest } from '../src/varlighter/tick-worker.ts';
import { TOKEN_BLOCK_PAUSE_MS, TOKEN_ERROR_KEEP_MS, createVarQuoter, varInstrument } from '../src/varlighter/varquote.ts';
import { VARIATIONAL_STATS } from '../src/vendor/variational-market.mjs';
import { fakeVariationalToken } from './monitor-fake.ts';

const T0 = Date.parse('2026-11-23T15:00:00Z'); // 周一纽约 10:00（盘中）
const DAY = 86_400_000;
const LIVE_BTC = 'rh:BTC|lighter:BTC';
const k = (t: number, n = 0) => t * TICK_SEQ + n;
const round = (value: number | null) => value === null ? null : Math.round(value * 1e6) / 1e6;

function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-dex-ticks-')), closers: (() => void)[] = [];
  t.after(() => { for (const close of closers.reverse()) { try { close(); } catch { /* 已经关过 */ } } rmSync(dir, { recursive: true, force: true }); });
  return { dir, closing: (close: () => void) => { closers.push(close); } };
}
const signal = (t: number, extra: Partial<SignalRow> = {}): SignalRow => ({
  t, pair: LIVE_BTC, direction: 'short_a', outcome: 'blocked', reason: '对冲腿一档刚变价', deviation: 21.5, baseline: 1.2, entryBps: 15,
  aBid: 100.99, aAsk: 101.01, bBid: 99.99, bAsk: 100.01, ...extra,
});

test('录制库：一批一个事务、主键重复忽略、按游标分页、时间范围、按保留期清理、信号按配对筛选', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file);
  closing(() => store.close());
  assert.equal(store.appendTicks([]), 0);
  assert.equal(store.appendTicks([
    ['rh:BTC', k(T0), 100, 100.02], ['rh:BTC', k(T0, 1), 100.01, 100.03], ['lighter:BTC', k(T0), 99.99, 100.01],
    ['rh:BTC', k(T0 + 5), null, null], ['rh:BTC', k(T0 + 9), 100.5, 100.6],
  ]), 5);
  assert.equal(store.appendTicks([['rh:BTC', k(T0, 1), 1, 2], ['rh:BTC', k(T0 + 10), 100.6, 100.7]]), 1, '同一条腿同一游标的行只留第一次写入的');
  // 游标不是非负安全整数、腿键不是字符串的行跳过；价格不是有限数的按空值存。
  assert.equal(store.appendTicks([['rh:BTC', -1, 1, 2], ['rh:BTC', 1.5, 1, 2], [7 as never, k(T0 + 11), 1, 2], ['rh:BTC', k(T0 + 12), Number.NaN, Infinity]]), 1);
  assert.equal(store.appendSignals([signal(T0 + 1), signal(T0 + 2, { pair: 'lighter:NVDA|entropy:NVDA', outcome: 'opened', reason: null }), signal(T0 + 3, { reason: 'x'.repeat(500), deviation: Number.NaN })]), 3);
  assert.ok(store.bytes() > 0);

  const reader = openTickReader(file);
  closing(() => reader.close());
  const first = reader.ticksAfter('rh:BTC', 0, 3);
  assert.deepEqual(first, [
    { k: k(T0), bid: 100, ask: 100.02, bidQty: null, askQty: null },
    { k: k(T0, 1), bid: 100.01, ask: 100.03, bidQty: null, askQty: null },
    { k: k(T0 + 5), bid: null, ask: null, bidQty: null, askQty: null },
  ]);
  assert.deepEqual(reader.ticksAfter('rh:BTC', first[2]!.k, 10).map(row => row.k), [k(T0 + 9), k(T0 + 10), k(T0 + 12)], '游标不含本身');
  assert.deepEqual(reader.ticksAfter('rh:BTC', k(T0 + 10), 10), [{ k: k(T0 + 12), bid: null, ask: null, bidQty: null, askQty: null }]);
  assert.deepEqual(reader.ticksAfter('entropy:BTC', 0, 10), [], '没录过的腿');
  assert.deepEqual(reader.range('rh:BTC'), { firstAt: T0, lastAt: T0 + 12 });
  assert.deepEqual(reader.range('entropy:BTC'), { firstAt: null, lastAt: null });
  const all = reader.signalsAfter(null, 0, 10);
  assert.deepEqual(all.map(row => [row.id, row.t, row.outcome]), [[1, T0 + 1, 'blocked'], [2, T0 + 2, 'opened'], [3, T0 + 3, 'blocked']]);
  assert.deepEqual({ ...all[0], id: 0 }, { ...signal(T0 + 1), id: 0 });
  assert.deepEqual([all[1]!.reason, all[2]!.reason?.length, all[2]!.deviation], [null, 200, null]);
  assert.deepEqual(reader.signalsAfter(LIVE_BTC, 1, 10).map(row => row.id), [3]);
  assert.throws(() => openTickReader(path.join(dir, 'missing.sqlite')), Error, '只读端不建库');
  assert.equal(existsSync(path.join(dir, 'missing.sqlite')), false);

  assert.equal(store.prune(T0 + 9), 3 + 3 + 1, '早于界限的信号三条、rh 三条、lighter 一条');
  assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10).map(row => row.k), [k(T0 + 9), k(T0 + 10), k(T0 + 12)]);
  assert.deepEqual(reader.signalsAfter(null, 0, 10), []);
  assert.deepEqual(reader.range('lighter:BTC'), { firstAt: null, lastAt: null });
});

test('信号游标：先删最大编号、删光再重启，分页与按配对续拉都不复用已发出的编号', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite'), other = 'lighter:NVDA|entropy:NVDA';
  let store = openTickStore(file);
  closing(() => store.close());
  const reader = openTickReader(file);
  closing(() => reader.close());
  store.appendSignals([signal(T0 + 2), signal(T0 + 3, { pair: other }), signal(T0)]);
  const ids = (after: number, limit: number, pair: string | null = null) => reader.signalsAfter(pair, after, limit).map(row => row.id);
  assert.deepEqual(ids(0, 3), [1, 2, 3]);
  assert.equal(store.prune(T0 + 1), 1);
  store.appendSignals([signal(T0 + 4)]);
  assert.deepEqual(ids(3, 1), [4]);
  assert.equal(store.prune(T0 + 5), 3);
  assert.deepEqual(ids(4, 2), []);
  store.close(); store = openTickStore(file);
  store.appendSignals([signal(T0 + 6, { pair: other }), signal(T0 + 7), signal(T0 + 8)]);
  assert.deepEqual(ids(4, 2), [5, 6]);
  assert.deepEqual(ids(6, 2), [7]);
  assert.deepEqual(ids(4, 2, LIVE_BTC), [6, 7]);
  assert.deepEqual(ids(7, 2, LIVE_BTC), []);
});

test('升级旧录制库：保留现存行和数值游标，旧表此前已清空时也能续拉，回退的写入端继续遵守水位', t => {
  const { dir } = tempDir(t);
  for (const emptied of [false, true]) {
    const file = path.join(dir, emptied ? 'empty.sqlite' : 'kept.sqlite');
    const old = new DatabaseSync(file);
    const oldInsert = "INSERT INTO signals(t,pair,direction,outcome) VALUES (1,'old','short_a','opened')";
    try {
      old.exec(`CREATE TABLE signals (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL,
        outcome TEXT NOT NULL, reason TEXT, deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL)`);
      for (let i = 0; i < 3; i++) old.exec(oldInsert);
      old.exec(emptied ? 'DELETE FROM signals' : 'DELETE FROM signals WHERE id > 1');
    } finally { old.close(); }
    const store = openTickStore(file), reader = openTickReader(file);
    try {
      assert.deepEqual(reader.signalsAfter(null, 0, 10).map(row => row.id), emptied ? [] : [1]);
      store.appendSignals([signal(T0)]);
      const next = reader.signalsAfter(null, 3, 1)[0]!.id;
      assert.ok(next > 3 && Number.isSafeInteger(next));
      assert.deepEqual(reader.signalsAfter(null, next, 1), []);
      store.prune(T0 + 1);
      const rollback = new DatabaseSync(file);
      try { rollback.exec(oldInsert); } finally { rollback.close(); }
      assert.deepEqual(reader.signalsAfter(null, next, 1).map(row => row.id), [next + 1]);
    } finally { reader.close(); store.close(); }
  }
});

test('写入与清理：过期行每次维护清掉；库到上限或磁盘剩余空间不足后停写，应答如实报出', () => {
  const store = openTickStore(':memory:'), logs: string[] = [];
  try {
    const writer = createTickWriter(store, line => logs.push(line), 1, 7 * DAY);
    const batch = (seq: number, t: number): TickBatch => ({ seq, ticks: [['rh:BTC', k(t), 100, 100.02], ['lighter:BTC', k(t), 99.99, 100.01]], signals: [signal(t)] });
    assert.deepEqual(writer.write(batch(1, T0 - 8 * DAY)), { seq: 1, rows: 2, written: 2, signals: 1, bytes: null, full: false, error: null } satisfies TickAck);
    assert.deepEqual(writer.write(batch(2, T0)), { seq: 2, rows: 2, written: 2, signals: 1, bytes: null, full: false, error: null });
    writer.maintain(T0);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /上限，暂停写入/);
    const ack = writer.write(batch(3, T0 + 1_000));
    assert.deepEqual([ack.rows, ack.written, ack.signals, ack.full, ack.error, ack.bytes! > 1], [2, 0, 0, true, null, true], '停写后逐笔一档与信号都不落库');
    writer.maintain(T0 + 60_000);
    assert.equal(logs.length, 1, '到上限的日志十分钟一条');
  } finally { store.close(); }

  // 磁盘剩余空间低于下限也停写，回到 1.1 倍以上才恢复；读不到剩余空间时只按库的大小判断。
  const disk = openTickStore(':memory:');
  try {
    let free: number | null = 500;
    const lines: string[] = [], writer = createTickWriter(disk, line => lines.push(line), 1024 ** 3, 7 * DAY, () => free, 1_000);
    const one = (seq: number): TickBatch => ({ seq, ticks: [['rh:BTC', k(T0 + seq), 1, 2]], signals: [signal(T0 + seq)] });
    assert.deepEqual([writer.write(one(1)).written, writer.write(one(1)).full], [1, false]);
    writer.maintain(T0);
    assert.match(lines[0]!, /磁盘剩余 0 MiB，暂停写入逐笔录制库/);
    assert.deepEqual([writer.write(one(2)).written, writer.write(one(2)).signals, writer.write(one(2)).full], [0, 0, true]);
    free = 1_050; writer.maintain(T0 + 60_000);
    assert.equal(writer.write(one(3)).full, true, '刚过下限还不恢复');
    free = 1_100; writer.maintain(T0 + 120_000);
    assert.deepEqual([writer.write(one(4)).written, writer.write(one(5)).full], [1, false]);
    free = null; writer.maintain(T0 + 180_000);
    assert.equal(writer.write(one(6)).full, false);
    assert.equal(lines.length, 1);
  } finally { disk.close(); }

  // 保留期：只留七天内的行。
  const kept = openTickStore(':memory:');
  try {
    const writer = createTickWriter(kept, () => {});
    writer.write({ seq: 1, ticks: [['rh:BTC', k(T0 - 8 * DAY), 1, 2], ['rh:BTC', k(T0 - 6 * DAY), 1, 2]], signals: [signal(T0 - 8 * DAY), signal(T0 - DAY)] });
    writer.maintain(T0);
    const ack = writer.write({ seq: 2, ticks: [['rh:BTC', k(T0 - 8 * DAY), 1, 2], ['rh:BTC', k(T0 - 6 * DAY), 1, 2]], signals: [] });
    assert.deepEqual([ack.written, ack.full, ack.bytes! > 0], [1, false, true], '八天前的行已清掉（能再写入），六天前的还在（主键重复）');
  } finally { kept.close(); }

  // 库出错：应答带错误，不抛出。
  const broken = openTickStore(':memory:'), failing = createTickWriter(broken, line => logs.push(line));
  broken.close();
  const failed = failing.write({ seq: 9, ticks: [['rh:BTC', k(T0), 1, 2]], signals: [signal(T0)] });
  assert.deepEqual([failed.seq, failed.rows, failed.written, failed.signals, typeof failed.error], [9, 1, 0, 0, 'string']);
  failing.maintain(T0);
  assert.match(logs.at(-1)!, /逐笔录制库清理失败/);
});

/** 写入端替身：记下交来的批次，由测试决定何时应答。 */
function fakeSink() {
  const state = { batches: [] as TickBatch[], accept: true, closed: 0, graceMs: undefined as number | undefined, handlers: null as TickSinkHandlers | null };
  const make = (handlers: TickSinkHandlers): TickSink => {
    state.handlers = handlers;
    return { post(batch) { if (!state.accept) return false; state.batches.push(batch); return true; }, async close(graceMs) { state.closed++; state.graceMs = graceMs; } };
  };
  const ack = (batch: TickBatch, extra: Partial<TickAck> = {}) => state.handlers!.ack({ seq: batch.seq, rows: batch.ticks.length, written: batch.ticks.length, signals: batch.signals.length, bytes: 4096, full: false, error: null, ...extra });
  return { state, make, ack };
}

test('新录制批次接旧游标、重复批号不重复写信号；序号耗尽计丢弃，不影响其他腿或 Var 源时间', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const db = openTickStore(file), reader = openTickReader(file);
  closing(() => db.close()); closing(() => reader.close());
  const leg = 'rh:BTC', old = k(T0, TICK_SEQ - 3);
  db.appendTicks([[leg, old, 95, 96], ['var:BTC', k(T0, 1), 95, 96]]);
  const writer = createTickWriter(db, () => {}), stream = writer.recordingStream();
  const batch: TickBatch = { seq: 1, freshTicks: true, ticks: [
    [leg, k(T0 - 10), null, null], [leg, k(T0 - 10, 1), 98, 99], [leg, k(T0 - 10, 2), 99, 100],
    ['lighter:BTC', k(T0 - 10), 80, 81], ['var:BTC', k(T0, 1), 85, 86],
  ], signals: [signal(T0)] };
  const first = stream(batch);
  assert.deepEqual([first.written, first.signals], [3, 1]);
  assert.deepEqual(stream(batch), first);
  assert.deepEqual(reader.ticksAfter(leg, old, 10).map(r => [r.k, r.bid]), [[old + 1, null], [old + 2, 98]]);
  assert.deepEqual(reader.ticksAfter('var:BTC', 0, 10).map(r => r.bid), [95]);
  assert.equal(reader.signalsAfter(null, 0, 10).length, 1);
  const next: TickBatch = { seq: 2, freshTicks: true, ticks: [[leg, k(T0 + 1), null, null], [leg, k(T0 + 1, 1), 100, 101]], signals: [] };
  assert.equal(stream(next).written, 2);
  assert.equal(stream(batch).written, 0);
  assert.equal(reader.signalsAfter(null, 0, 10).length, 1);
});

test('录制器在耗尽序号的腿上续写断点和首价，迟到应答时满缓冲仍保留其他腿的顺序', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const db = openTickStore(file), reader = openTickReader(file);
  closing(() => db.close()); closing(() => reader.close());
  const a = 'rh:A', b = 'lighter:B', healthy = 'entropy:C', last = k(T0, TICK_SEQ - 1);
  db.appendTicks([[a, last, 10, 11], [b, last, 20, 21]]);
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make, maxPending: 12 });
  const write = createTickWriter(db, () => {}).recordingStream();
  const rows = (leg: string, after: number) => reader.ticksAfter(leg, after, 20).map(row => [row.k, row.bid, row.src]);
  recorder.setLegs(new Map([[a, null], [b, null], [healthy, null]]));
  recorder.tick(a, 11, 12, T0);
  recorder.tick(b, 21, 22, T0);
  recorder.tick(healthy, 30, 31, T0);
  recorder.tick(a, 12, 13, T0 + 1, 4, 5, T0);
  recorder.tick(a, 12.5, 13.5, T0 + 1);
  recorder.flush(T0 + 1);
  const first = write(sink.state.batches[0]!);
  // 写库已完成，ACK 尚未送达。已在上一批恢复的 A、需要在下一批恢复的 B 与健康腿交错入队。
  recorder.tick(healthy, 31, 32, T0 + 2);
  recorder.tick(b, 22, 23, T0 + 3, 40, 50, T0 + 1);
  recorder.tick(a, 13, 14, T0 + 2);
  recorder.tick(b, 23, 24, T0 + 3);
  assert.equal(recorder.status().pending, 12);
  assert.equal(recorder.tick(healthy, 32, 33, T0 + 4), false);
  recorder.flush(T0 + 4);
  assert.equal(sink.state.batches.length, 1);
  sink.state.handlers!.ack(first);
  sink.state.handlers!.ack(first); // 重复应答不再补断点或归还名额。
  assert.equal(recorder.status().pending, 5);
  recorder.tick(b, 24, 25, T0 + 3);
  recorder.flush(T0 + 5);
  const second = sink.state.batches[1]!;
  assert.deepEqual(second.ticks.map(row => [row[0], row[2]]), [[healthy, 31], [b, null], [b, 22], [a, 13], [b, 23], [b, 24]]);
  sink.state.handlers!.ack(write(second));
  assert.deepEqual(rows(a, last), [[k(T0 + 1), null, undefined], [k(T0 + 1, 1), 12, T0], [k(T0 + 1, 2), 12.5, undefined], [k(T0 + 2), 13, undefined]]);
  assert.deepEqual(reader.ticksAfter(b, last, 10).map(r => [r.k, r.bid, r.ask, r.bidQty, r.askQty, r.src]), [
    [k(T0 + 3), null, null, null, null, undefined], [k(T0 + 3, 1), 22, 23, 40, 50, T0 + 1],
    [k(T0 + 3, 2), 23, 24, null, null, undefined], [k(T0 + 3, 3), 24, 25, null, null, undefined],
  ]);
  assert.deepEqual(rows(healthy, 0), [[k(T0), null, undefined], [k(T0, 1), 30, undefined], [k(T0 + 2), 31, undefined]]);
  assert.deepEqual([recorder.status().written, recorder.status().dropped], [11, 5]);
});

test('迟到应答需在已排满一个毫秒的报价前补断点，尾价丢弃一次，下一毫秒重新补齐', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const db = openTickStore(file), reader = openTickReader(file);
  closing(() => db.close()); closing(() => reader.close());
  const leg = 'rh:A', last = k(T0, TICK_SEQ - 1);
  db.appendTicks([[leg, last, 10, 11]]);
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  const write = createTickWriter(db, () => {}).recordingStream();
  recorder.setLegs(new Map([[leg, null]]));
  recorder.tick(leg, 11, 12, T0);
  recorder.flush(T0);
  const first = write(sink.state.batches[0]!);
  for (let i = 0; i < TICK_SEQ; i++) recorder.tick(leg, 100 + i, 101 + i, T0 + 1);
  recorder.tick(leg, 20, 21, T0 + 2, 4, 5, T0 + 1);
  sink.state.handlers!.ack(first);
  recorder.flush(T0 + 3);
  sink.state.handlers!.ack(write(sink.state.batches[1]!));
  const rows = reader.ticksAfter(leg, last, TICK_SEQ + 5);
  assert.equal(rows.length, TICK_SEQ + 2);
  assert.deepEqual(rows.slice(0, 2).map(r => [r.k, r.bid]), [[k(T0 + 1), null], [k(T0 + 1, 1), 100]]);
  assert.deepEqual(rows.slice(-3).map(r => [r.k, r.bid, r.src]), [
    [k(T0 + 1, TICK_SEQ - 1), 100 + TICK_SEQ - 2, undefined], [k(T0 + 2), null, undefined], [k(T0 + 2, 1), 20, T0 + 1],
  ]);
  assert.deepEqual([recorder.status().dropped, recorder.status().written], [3, rows.length]);
});

function diskLimitedRecording(t: test.TestContext, leg: string) {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const db = openTickStore(file), reader = openTickReader(file);
  closing(() => db.close()); closing(() => reader.close());
  let free = 2_000;
  const writer = createTickWriter(db, () => {}, 2 ** 30, 7 * DAY, () => free, 1_000);
  const write = writer.recordingStream(), sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  recorder.setLegs(new Map([[leg, null]]));
  return { file, db, reader, recorder, write, sink, setFreeBytes(bytes: number) { free = bytes; return writer.maintain(T0).full; } };
}

test('磁盘拒写同毫秒 997 行后从持久游标续录，迟到 ACK 保留首价、数量和来源时间，重启后仍可续拉', async t => {
  const leg = 'rh:A';
  const { file, db, reader, recorder, write, sink, setFreeBytes } = diskLimitedRecording(t, leg);
  recorder.tick(leg, 10, 11, T0);
  recorder.flush(T0);
  sink.state.handlers!.ack(write(sink.state.batches[0]!));
  const old = reader.ticksAfter(leg, 0, 10);
  const cursor = old.at(-1)!.k;
  assert.equal(cursor, k(T0, 1));

  assert.equal(setFreeBytes(0), true);
  for (let i = 0; i < 997; i++) recorder.tick(leg, 100 + i, 101 + i, T0);
  recorder.flush(T0);
  const refused = write(sink.state.batches[1]!);
  assert.deepEqual([refused.rows, refused.written, refused.full], [997, 0, true]);
  recorder.tick(leg, 2000, 2001, T0, 4, 5, T0 - 2);
  recorder.tick(leg, 2002, 2003, T0, 6, 7, T0 - 1);
  sink.state.handlers!.ack(refused);
  sink.state.handlers!.ack(refused);
  assert.equal(setFreeBytes(2_000), false);
  recorder.tick(leg, 2004, 2005, T0, 8, 9, T0);
  recorder.flush(T0);
  const next = sink.state.batches[2];
  assert.ok(next, '未写入库的 997 个序号不能挡住同毫秒的恢复报价');
  sink.state.handlers!.ack(write(next));
  const restored = reader.ticksAfter(leg, cursor, 10);
  assert.deepEqual(restored.map(r => [r.k, r.bid, r.ask, r.bidQty, r.askQty, r.src]), [
    [cursor + 1, null, null, null, null, undefined],
    [cursor + 2, 2000, 2001, 4, 5, T0 - 2], [cursor + 3, 2002, 2003, 6, 7, T0 - 1], [cursor + 4, 2004, 2005, 8, 9, T0],
  ]);
  assert.deepEqual([recorder.status().written, recorder.status().dropped, recorder.status().pending], [6, 997, 0]);
  await recorder.close(T0);
  db.close();

  const restarted = createTickRecorder({ sink: handlers => directTickSink(file, handlers, () => T0) });
  restarted.setLegs(new Map([[leg, null]]));
  restarted.tick(leg, 3000, 3001, T0 - 1, 10, 11, T0 - 2);
  await restarted.close(T0);
  assert.deepEqual(reader.ticksAfter(leg, 0, 6), [...old, ...restored]);
  assert.deepEqual(reader.ticksAfter(leg, restored.at(-1)!.k, 10).map(r => [r.k, r.bid, r.bidQty, r.src]), [
    [cursor + 5, null, null, undefined], [cursor + 6, 3000, 10, T0 - 2],
  ]);
});

test('拒写应答先于新价时释放该毫秒所有未写序号，已写但迟到的下一批仍占真实位置', t => {
  const leg = 'binance:A';
  const { reader, recorder, write, sink, setFreeBytes } = diskLimitedRecording(t, leg);
  setFreeBytes(0);
  for (let i = 1; i < TICK_SEQ; i++) recorder.tick(leg, i, i + 1, T0);
  recorder.flush(T0);
  sink.state.handlers!.ack(write(sink.state.batches[0]!));
  setFreeBytes(2_000);
  assert.equal(recorder.tick(leg, 2000, 2001, T0, 2, 3, T0 - 1), true);
  recorder.flush(T0);
  const delayed = write(sink.state.batches[1]!);
  const old = reader.ticksAfter(leg, 0, 10);
  assert.deepEqual(old.map(r => [r.k, r.bid, r.src]), [[k(T0), null, undefined], [k(T0, 1), 2000, T0 - 1]]);
  recorder.tick(leg, 3000, 3001, T0, 4, 5, T0);
  sink.state.handlers!.ack(delayed);
  recorder.flush(T0);
  sink.state.handlers!.ack(write(sink.state.batches[2]!));
  assert.deepEqual(reader.ticksAfter(leg, k(T0, 1), 10).map(r => [r.k, r.bid, r.bidQty, r.src]), [[k(T0, 2), 3000, 4, T0]]);
  assert.deepEqual([recorder.status().written, recorder.status().dropped], [3, TICK_SEQ]);
});

test('同毫秒只剩两个持久位置时保留断点和首价，只丢超出的实价，下一毫秒另起断点', t => {
  const leg = 'arcus:A';
  const { db, reader, recorder, write, sink, setFreeBytes } = diskLimitedRecording(t, leg);
  const last = k(T0, 997);
  db.appendTicks([[leg, last, 10, 11]]);
  setFreeBytes(0);
  recorder.tick(leg, 11, 12, T0);
  recorder.flush(T0);
  const refused = write(sink.state.batches[0]!);
  recorder.tick(leg, 12, 13, T0, 8, 9, T0 - 1);
  recorder.tick(leg, 13, 14, T0);
  recorder.tick(leg, 14, 15, T0 + 1, 10, 11, T0);
  sink.state.handlers!.ack(refused);
  setFreeBytes(2_000);
  recorder.flush(T0 + 1);
  sink.state.handlers!.ack(write(sink.state.batches[1]!));
  assert.deepEqual(reader.ticksAfter(leg, last, 10).map(r => [r.k, r.bid, r.ask, r.bidQty, r.askQty, r.src]), [
    [last + 1, null, null, null, null, undefined], [last + 2, 12, 13, 8, 9, T0 - 1],
    [k(T0 + 1), null, null, null, null, undefined], [k(T0 + 1, 1), 14, 15, 10, 11, T0],
  ]);
  assert.deepEqual([recorder.status().written, recorder.status().dropped], [4, 3]);
});

test('没有双腿批次时，维护独立回报收紧与恢复、保留失败前的时刻，线程退出撤销其读数', t => {
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  const store = openTickStore(':memory:');
  let free = 2_000;
  const writer = createTickWriter(store, () => {}, 2 ** 30, 7 * DAY, () => free, 1_000);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 });
  assert.equal(recorder.status().storage, null);
  const timer = startTickMaintenance(writer.maintain, status => sink.state.handlers!.storage!(status));
  try {
    const initial = recorder.status().storage!;
    assert.deepEqual(initial, { checkedAt: T0, bytes: store.bytes(), freeBytes: 2_000, full: false, error: null, retentionMs: 7 * DAY });
    free = 500; t.mock.timers.tick(TICK_MAINTENANCE_MS);
    const stopped = recorder.status().storage!;
    assert.deepEqual(stopped, { ...initial, checkedAt: T0 + TICK_MAINTENANCE_MS, freeBytes: 500, full: true });
    t.mock.method(store, 'prune', () => { throw new Error('维护替身失败'); }, { times: 1 });
    t.mock.timers.tick(TICK_MAINTENANCE_MS);
    assert.deepEqual(recorder.status().storage, { ...stopped, error: '维护替身失败' });
    free = 1_100; t.mock.timers.tick(TICK_MAINTENANCE_MS);
    assert.deepEqual(recorder.status().storage, { ...initial, checkedAt: T0 + 3 * TICK_MAINTENANCE_MS, freeBytes: 1_100 });
    assert.deepEqual([sink.state.batches.length, recorder.status().lastWriteAt], [0, null]);
    sink.state.handlers!.lost();
    assert.equal(recorder.status().storage, null);
  } finally { clearInterval(timer); store.close(); }
});

test('同步构造 Worker 失败只结算一次丢弃，实际收到新线程维护报告后恢复', async () => {
  let now = T0, attempts = 0;
  const worker = Object.assign(new EventEmitter(), {
    postMessage(message: TickWorkerRequest) { if (message.type === 'close') queueMicrotask(() => worker.emit('exit', 0)); },
  });
  const recorder = createTickRecorder({ sink: handlers => workerTickSink('unused', handlers, () => now, undefined, () => {
    if (++attempts === 1) throw new Error('构造失败替身');
    return worker as unknown as Worker;
  }) });
  recorder.signal(signal(now)); recorder.flush(now);
  assert.match(recorder.status().error!, /启动失败：构造失败替身/);
  assert.deepEqual([recorder.status().pending, recorder.status().dropped, recorder.status().storage], [0, 1, null]);
  now += 2_000; recorder.signal(signal(now)); recorder.flush(now);
  assert.deepEqual([attempts, recorder.status().dropped], [1, 2], '退避期间不重复拉起');
  now = T0 + TICK_RESPAWN_MS;
  recorder.setRefPairs([{ pair: LIVE_BTC, bases: [{ symbol: 'BTC', mark: 1 }] }]);
  assert.equal(attempts, 2);
  assert.match(recorder.status().error!, /构造失败替身/, '启动线程后仍等真实报告');
  worker.emit('message', { type: 'storage', status: { checkedAt: now, bytes: 4096, freeBytes: null, full: false, error: null } });
  assert.deepEqual([recorder.status().error, recorder.status().storage?.checkedAt, recorder.status().lastWriteAt, recorder.status().dropped], [null, now, null, 2]);
  await recorder.close(now);
  assert.equal(recorder.status().storage, null);
});

test('主线程缓冲：每条腿的第一行之前先记断点；同一毫秒按序号区分、时钟回拨不倒退；每秒核对补漏掉的变化、断点与关键帧', async () => {
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  const tops: Record<string, TopQuote | null> = { 'rh:BTC': { bid: 100, ask: 100.02 }, 'lighter:BTC': null };
  recorder.setLegs(new Map(Object.keys(tops).map(key => [key, () => tops[key]!])));
  recorder.tick('rh:BTC', 100, 100.02, T0);
  recorder.tick('rh:BTC', 100.01, 100.03, T0);
  recorder.tick('rh:BTC', 100.02, 100.04, T0 - 5); // 时钟回拨
  recorder.tick('entropy:BTC', 1, 2, T0); // 不在录的腿
  recorder.tick('rh:BTC', 0, 1, T0); recorder.tick('rh:BTC', 2, 1, T0); recorder.tick('rh:BTC', Number.NaN, 1, T0); // 不成立的一档
  recorder.signal(signal(T0));
  assert.deepEqual(recorder.status(), { on: true, legs: 2, written: 0, signals: 0, dropped: 0, pending: 5, lastWriteAt: null, bytes: null, full: false, error: null, storage: null });

  tops['rh:BTC'] = { bid: 100.02, ask: 100.04 };
  recorder.flush(T0 + 1_000);
  assert.equal(sink.state.batches.length, 1);
  assert.deepEqual(sink.state.batches[0]!.ticks, [['rh:BTC', k(T0), null, null], ['rh:BTC', k(T0, 1), 100, 100.02], ['rh:BTC', k(T0, 2), 100.01, 100.03], ['rh:BTC', k(T0, 3), 100.02, 100.04]],
    '开始录的第一行之前先记一条断点（它之前的价不知道）；价格没变、没到关键帧间隔时核对不加行；还没有过一档的腿先不记');
  assert.deepEqual(sink.state.batches[0]!.signals, [signal(T0)]);
  assert.equal(recorder.status().pending, 5, '四条逐笔和一个信号交出未应答，全部算在途');
  sink.ack(sink.state.batches[0]!);
  assert.deepEqual(recorder.status(), { on: true, legs: 2, written: 4, signals: 1, dropped: 0, pending: 0, lastWriteAt: T0 + 1_000, bytes: 4096, full: false, error: null, storage: null });

  // 推送漏掉的变化、新出现的腿由核对补上；一档不可用记一条断点，之后不重复记。
  tops['rh:BTC'] = { bid: 100.5, ask: 100.52 }; tops['lighter:BTC'] = { bid: 99.9, ask: 100 };
  recorder.flush(T0 + 2_000);
  assert.deepEqual(sink.state.batches[1]!.ticks, [['rh:BTC', k(T0 + 2_000), 100.5, 100.52], ['lighter:BTC', k(T0 + 2_000), null, null], ['lighter:BTC', k(T0 + 2_000, 1), 99.9, 100]]);
  tops['rh:BTC'] = null; tops['lighter:BTC'] = { bid: 5, ask: 4 };
  sink.ack(sink.state.batches[1]!);
  recorder.flush(T0 + 3_000);
  assert.deepEqual(sink.state.batches[2]!.ticks, [['rh:BTC', k(T0 + 3_000), null, null], ['lighter:BTC', k(T0 + 3_000), null, null]], '买卖价倒挂的一档按不可用');
  recorder.flush(T0 + 4_000);
  assert.equal(sink.state.batches.length, 3, '没有新行时不交批');
  sink.ack(sink.state.batches[2]!);
  tops['rh:BTC'] = { bid: 100.5, ask: 100.52 };
  recorder.flush(T0 + 5_000);
  assert.deepEqual(sink.state.batches[3]!.ticks, [['rh:BTC', k(T0 + 5_000), 100.5, 100.52]]);
  // 核对与推送落在同一毫秒：序号接着排。
  sink.ack(sink.state.batches[3]!);
  recorder.tick('rh:BTC', 100.6, 100.62, T0 + 5_000);
  tops['rh:BTC'] = { bid: 100.6, ask: 100.62 };
  recorder.flush(T0 + 5_000);
  assert.deepEqual(sink.state.batches[4]!.ticks, [['rh:BTC', k(T0 + 5_000, 1), 100.6, 100.62]]);
  recorder.flush(T0 + 5_000 + TICK_KEYFRAME_MS - 1);
  assert.equal(sink.state.batches.length, 5);
  sink.ack(sink.state.batches[4]!);
  recorder.flush(T0 + 5_000 + TICK_KEYFRAME_MS);
  assert.deepEqual(sink.state.batches[5]!.ticks, [['rh:BTC', k(T0 + 5_000 + TICK_KEYFRAME_MS), 100.6, 100.62]], '一分钟没有记录的腿补一条同价的关键帧');

  // 不再用到的腿停录；读一档的函数抛错按不可用。
  sink.ack(sink.state.batches[5]!);
  recorder.setLegs(new Map([['rh:BTC', () => { throw new Error('流已关闭'); }]]));
  recorder.tick('lighter:BTC', 99.9, 100, T0 + 70_000);
  recorder.flush(T0 + 70_000);
  assert.deepEqual(sink.state.batches[6]!.ticks, [['rh:BTC', k(T0 + 70_000), null, null]]);
  assert.equal(recorder.status().legs, 1);
  sink.ack(sink.state.batches[6]!);

  recorder.tick('rh:BTC', 101, 101.02, T0 + 71_000);
  await recorder.close(T0 + 71_000);
  assert.deepEqual([sink.state.batches[7]!.ticks, sink.state.closed], [[['rh:BTC', k(T0 + 71_000), 101, 101.02]], 1], '关闭时把缓冲交出去');
  recorder.tick('rh:BTC', 102, 102.02, T0 + 72_000); recorder.signal(signal(T0 + 72_000)); recorder.flush(T0 + 72_000);
  await recorder.close(T0 + 72_000);
  assert.deepEqual([sink.state.batches.length, sink.state.closed], [8, 1], '关闭后不再录');
});

test('主线程缓冲：在途行数到上限后丢弃并计数；批次交不出去、写入端失联、写库失败都只计数与限频记日志', () => {
  const sink = fakeSink(), logs: string[] = [], recorder = createTickRecorder({ sink: sink.make, log: line => logs.push(line), maxPending: 3 });
  let top: TopQuote | null = null;
  recorder.setLegs(new Map([['rh:BTC', () => top]]));
  for (let index = 0; index < 5; index++) recorder.tick('rh:BTC', 100 + index, 101 + index, T0 + index);
  assert.deepEqual([recorder.status().pending, recorder.status().dropped], [3, 3], '开头的断点加两条价占满上限，后三条丢弃');
  recorder.flush(T0 + 1_000); // 一档不可用：断点行也超出上限
  assert.deepEqual([sink.state.batches[0]!.ticks, recorder.status().pending, recorder.status().dropped], [[['rh:BTC', k(T0), null, null], ['rh:BTC', k(T0, 1), 100, 101], ['rh:BTC', k(T0 + 1), 101, 102]], 3, 4]);
  recorder.tick('rh:BTC', 200, 201, T0 + 1_500);
  assert.equal(recorder.status().dropped, 5, '已交出未应答的也占上限');

  // 写入端失联：未应答的批次计入丢弃，在途清零后恢复录制。
  sink.state.handlers!.lost();
  assert.deepEqual([recorder.status().pending, recorder.status().dropped, recorder.status().error], [0, 8, '录制线程退出']);
  sink.ack(sink.state.batches[0]!);
  assert.equal(recorder.status().written, 0, '失联前那批的迟到应答不重复计数');

  // 交不出去的批次（线程还没重新拉起）计入丢弃。
  sink.state.accept = false;
  recorder.tick('rh:BTC', 300, 301, T0 + 2_000); recorder.tick('rh:BTC', 301, 302, T0 + 2_001);
  assert.equal(recorder.status().pending, 3, '丢过行之后的第一条价之前先记断点');
  recorder.flush(T0 + 3_000);
  assert.deepEqual([recorder.status().pending, recorder.status().dropped, sink.state.batches.length], [0, 12, 1], '核对的断点超出上限丢一条，交不出去的三条全丢');

  // 写库失败：没写进去的行计入丢弃，错误留在状态里，日志一分钟一条；下一批成功后清掉。
  sink.state.accept = true;
  top = { bid: 400, ask: 401 };
  for (const at of [T0 + 4_000, T0 + 5_000]) {
    recorder.tick('rh:BTC', 400, 401, at);
    recorder.flush(at + 500);
    sink.ack(sink.state.batches.at(-1)!, { written: 0, signals: 0, error: 'database or disk is full' });
  }
  assert.deepEqual(sink.state.batches.slice(1).map(batch => batch.ticks.map(row => row[2])), [[null, 400], [null, 400]], '上一批没写进去，这一批的第一行之前又是断点');
  assert.deepEqual([recorder.status().dropped, recorder.status().error, recorder.status().lastWriteAt], [16, 'database or disk is full', null]);
  assert.deepEqual(logs.filter(line => line.includes('写库失败')).length, 1);
  top = { bid: 500, ask: 501 };
  recorder.tick('rh:BTC', 500, 501, T0 + 6_000);
  recorder.flush(T0 + 6_500);
  sink.ack(sink.state.batches.at(-1)!, { full: true });
  assert.deepEqual([recorder.status().error, recorder.status().written, recorder.status().full, recorder.status().lastWriteAt], [null, 2, true, T0 + 6_500]);
  // 写成功之后不再插断点。
  recorder.tick('rh:BTC', 500, 501, T0 + 7_000);
  recorder.flush(T0 + 7_500);
  assert.deepEqual(sink.state.batches.at(-1)!.ticks, [['rh:BTC', k(T0 + 7_000), 500, 501]]);
  sink.ack(sink.state.batches.at(-1)!);

  // 信号：同一配对、方向、原因连续被挡时一秒内只记第一条；原因变了、发单之后重新计；没写进去的信号也计入丢弃。
  const before = recorder.status().dropped;
  for (const [offset, extra] of [[0, {}], [10, {}], [SIGNAL_REPEAT_MS - 1, {}], [SIGNAL_REPEAT_MS, {}], [SIGNAL_REPEAT_MS + 1, { reason: '冷却中' }], [SIGNAL_REPEAT_MS + 2, { reason: '冷却中' }],
    [SIGNAL_REPEAT_MS + 3, { outcome: 'opened', reason: null }], [SIGNAL_REPEAT_MS + 4, { reason: '冷却中' }], [SIGNAL_REPEAT_MS + 5, { pair: 'rh:ETH|lighter:ETH', reason: '冷却中' }]] as [number, Partial<SignalRow>][]) {
    recorder.signal(signal(T0 + 8_000 + offset, extra));
  }
  recorder.flush(T0 + 10_000);
  const sent = sink.state.batches.at(-1)!;
  assert.deepEqual(sent.signals.map(row => [row.t - T0 - 8_000, row.outcome, row.reason, row.pair === LIVE_BTC]), [
    [0, 'blocked', '对冲腿一档刚变价', true], [SIGNAL_REPEAT_MS, 'blocked', '对冲腿一档刚变价', true], [SIGNAL_REPEAT_MS + 1, 'blocked', '冷却中', true],
    [SIGNAL_REPEAT_MS + 3, 'opened', null, true], [SIGNAL_REPEAT_MS + 4, 'blocked', '冷却中', true], [SIGNAL_REPEAT_MS + 5, 'blocked', '冷却中', false],
  ]);
  sink.ack(sent, { signals: 2 });
  assert.deepEqual([sent.ticks.length, recorder.status().dropped - before], [0, 4], '没写进去的四条信号计入丢弃');

  // 写入端自己抛错、建不起来：都不抛给调用方。
  const throwing = createTickRecorder({ sink: () => ({ post() { throw new Error('通道已关闭'); }, async close() { throw new Error('关不掉'); } }), log: line => logs.push(line) });
  throwing.setLegs(new Map([['rh:BTC', () => ({ bid: 1, ask: 2 })]]));
  assert.doesNotThrow(() => throwing.flush(T0));
  assert.equal(throwing.status().error, '通道已关闭');
  const absent = createTickRecorder({ sink: () => { throw new Error('目录不可写'); }, log: line => logs.push(line) });
  absent.setLegs(new Map([['rh:BTC', () => ({ bid: 1, ask: 2 })]]));
  absent.tick('rh:BTC', 1, 2, T0); absent.signal(signal(T0)); absent.flush(T0);
  assert.deepEqual([absent.status().on, absent.status().error, absent.status().pending], [false, '目录不可写', 0]);
  const off = createTickRecorder({ sink: null });
  off.tick('rh:BTC', 1, 2, T0); off.flush(T0);
  assert.deepEqual([off.status().on, off.status().pending], [false, 0]);
});

test('主线程缓冲：失败应答晚到时在首价前补断点；带数字的被挡原因与提交前没放行的信号同样限频', () => {
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  let top: TopQuote = { bid: 10, ask: 11 };
  recorder.setLegs(new Map([['rh:BTC', () => top], ['lighter:BTC', () => ({ bid: 20, ask: 21 })]]));
  recorder.flush(T0);
  assert.deepEqual(sink.state.batches[0]!.ticks.map(row => [row[0], row[2]]), [['rh:BTC', null], ['rh:BTC', 10], ['lighter:BTC', null], ['lighter:BTC', 20]]);
  sink.ack(sink.state.batches[0]!);
  recorder.tick('rh:BTC', 12, 13, T0 + 100); top = { bid: 12, ask: 13 };
  recorder.flush(T0 + 1_000);
  assert.deepEqual(sink.state.batches[1]!.ticks, [['rh:BTC', k(T0 + 100), 12, 13]]);
  // 失败应答到达时两条新价已进缓冲。
  recorder.tick('rh:BTC', 14, 15, T0 + 1_100); recorder.tick('rh:BTC', 16, 17, T0 + 1_200); top = { bid: 16, ask: 17 };
  sink.ack(sink.state.batches[1]!, { written: 0, error: 'disk I/O error' });
  recorder.flush(T0 + 2_000);
  assert.deepEqual(sink.state.batches[2]!.ticks, [['rh:BTC', k(T0 + 1_100), null, null], ['rh:BTC', k(T0 + 1_100, 1), 14, 15], ['rh:BTC', k(T0 + 1_200), 16, 17]]);
  // 只有一条缓冲报价时也保留原接收时刻，下一秒无需重采这条价。
  recorder.tick('rh:BTC', 18, 19, T0 + 2_100); top = { bid: 18, ask: 19 };
  sink.ack(sink.state.batches[2]!, { written: 2 });
  recorder.flush(T0 + 3_000);
  assert.deepEqual(sink.state.batches[3]!.ticks, [['rh:BTC', k(T0 + 2_100), null, null], ['rh:BTC', k(T0 + 2_100, 1), 18, 19]]);
  sink.ack(sink.state.batches[3]!);
  // 另一条腿的报价未出现在失败批次中，关键帧保持连续。
  recorder.flush(T0 + TICK_KEYFRAME_MS);
  assert.deepEqual(sink.state.batches[4]!.ticks.filter(row => row[0] === 'lighter:BTC'), [['lighter:BTC', k(T0 + TICK_KEYFRAME_MS), 20, 21]]);
  assert.deepEqual([recorder.status().dropped, recorder.status().written], [2, 4 + 2 + 2]);
  sink.ack(sink.state.batches[4]!);
  // 只丢信号、逐笔行都写进去时不标缺口。
  recorder.signal(signal(T0 + 70_000, { reason: '实时价差偏离 12.3 基点低于入场阈值' }));
  recorder.signal(signal(T0 + 70_001, { reason: '实时价差偏离 9.85 基点低于入场阈值' }));
  recorder.signal(signal(T0 + 70_002, { outcome: 'unsent', reason: null }));
  recorder.signal(signal(T0 + 70_003, { outcome: 'unsent', reason: null }));
  recorder.signal(signal(T0 + 70_004, { reason: '实时价差偏离 3 基点低于入场阈值' }));
  recorder.tick('rh:BTC', 30, 31, T0 + 70_100); top = { bid: 30, ask: 31 };
  recorder.flush(T0 + 71_000);
  const sent = sink.state.batches.at(-1)!;
  assert.deepEqual(sent.signals.map(row => [row.t - T0, row.outcome]), [[70_000, 'blocked'], [70_002, 'unsent'], [70_004, 'blocked']]);
  sink.ack(sent, { signals: 0 });
  recorder.tick('rh:BTC', 32, 33, T0 + 71_100); top = { bid: 32, ask: 33 };
  recorder.flush(T0 + 72_000);
  assert.deepEqual(sink.state.batches.at(-1)!.ticks, [['rh:BTC', k(T0 + 71_100), 32, 33]]);
  assert.equal(recorder.status().dropped, 5);
});

test('前批应答晚过两轮或连续失败：后批留在缓冲，恢复后两条腿的第一段有效价格之前都有断点', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), reader = openTickReader(file);
  closing(() => store.close()); closing(() => reader.close());
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  const writer = createTickWriter(store, () => {});
  const legs = ['rh:BTC', 'lighter:BTC'];
  let bid = 10;
  recorder.setLegs(new Map(legs.map(leg => [leg, () => ({ bid, ask: bid + 1 })])));
  const tickBoth = (time: number) => {
    bid++;
    for (const leg of legs) recorder.tick(leg, bid, bid + 1, time);
  };
  recorder.flush(T0);
  sink.state.handlers!.ack(writer.write(sink.state.batches[0]!));
  tickBoth(T0 + 1_000); recorder.flush(T0 + 1_000);
  for (const ms of [2_000, 3_000]) { tickBoth(T0 + ms); recorder.flush(T0 + ms); }
  assert.equal(sink.state.batches.length, 2, '前批还没确认，后两轮数据均未交给不可修改的 Worker 队列');
  sink.ack(sink.state.batches[1]!, { written: 0, error: 'I/O' });
  recorder.flush(T0 + 3_001);
  tickBoth(T0 + 4_000); recorder.flush(T0 + 4_000);
  tickBoth(T0 + 5_000); recorder.flush(T0 + 5_000);
  assert.equal(sink.state.batches.length, 3);
  sink.ack(sink.state.batches[2]!, { written: 0, error: 'I/O' });
  sink.ack(sink.state.batches[1]!); // 迟到的重复 ACK 不得恢复上一段
  recorder.flush(T0 + 5_001);
  sink.state.handlers!.ack(writer.write(sink.state.batches[3]!));
  for (const leg of legs) assert.deepEqual(reader.ticksAfter(leg, 0, 20).map(row => [row.k, row.bid]), [
    [k(T0), null], [k(T0, 1), 10], [k(T0 + 4_000), null], [k(T0 + 4_000, 1), 14], [k(T0 + 5_000), 15],
  ]);
  assert.equal(recorder.status().pending, 0);
});

test('只有信号且 Worker 长时间不回 ACK：总量与批次均有界，部分应答、重复应答和退出后准确归还额度', async () => {
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  const send = (n: number) => { recorder.signal(signal(T0 + n * 1_000)); recorder.flush(T0 + n * 1_000); };
  for (let i = 0; i < 12_000; i++) send(i);
  assert.deepEqual([sink.state.batches.length, recorder.status().pending, recorder.status().dropped], [1, 10_000, 2_000]);
  const first = sink.state.batches[0]!;
  sink.ack(first); sink.ack(first);
  send(12_000);
  const second = sink.state.batches[1]!;
  assert.equal(second.signals.length, 10_000);
  sink.ack(second, { signals: 237 });
  sink.ack(second);
  assert.deepEqual([recorder.status().pending, recorder.status().signals, recorder.status().dropped], [0, 238, 11_763]);
  send(12_001);
  sink.state.handlers!.lost(); sink.ack(sink.state.batches[2]!);
  send(12_002);
  sink.ack(sink.state.batches[3]!);
  assert.deepEqual([recorder.status().pending, recorder.status().signals, recorder.status().dropped], [0, 239, 11_764]);
  await recorder.close(T0 + 13_000_000);
});

test('停服等待前批时先处理失败应答再交最后一批，重复关闭与写入端共享 1.5 秒宽限', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  recorder.signal(signal(T0)); recorder.flush(T0);
  recorder.signal(signal(T0 + 2_000));
  const close = recorder.close(T0 + 2_000);
  assert.equal(recorder.close(T0 + 2_001), close);
  assert.deepEqual([sink.state.batches.length, sink.state.closed], [1, 0]);
  elapsed = 1_400;
  t.mock.timers.tick(1_400);
  sink.ack(sink.state.batches[0]!, { signals: 0, error: 'disk full' });
  await close;
  assert.equal(sink.state.graceMs, 100, '前批用了 1.4 秒，关闭写入端剩 100 毫秒');
  assert.deepEqual(sink.state.batches.map(batch => batch.signals.map(row => row.t)), [[T0], [T0 + 2_000]]);
  assert.deepEqual([sink.state.closed, recorder.status().pending, recorder.status().dropped], [1, 0, 2], '关闭后仍无应答的末批同样记入丢弃');
});

test('停服宽限内前批一直没有应答：不交后批，两批都结算一次', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  recorder.signal(signal(T0)); recorder.flush(T0); recorder.signal(signal(T0 + 2_000));
  const closed = recorder.close(T0 + 2_000);
  elapsed = 1_500; t.mock.timers.tick(elapsed);
  await closed;
  sink.ack(sink.state.batches[0]!);
  assert.deepEqual([sink.state.batches.length, sink.state.closed, sink.state.graceMs], [1, 1, 0]);
  assert.deepEqual([recorder.status().pending, recorder.status().signals, recorder.status().dropped], [0, 0, 2]);
});

test('真实录制 Worker 忽略关闭请求时，1.5 秒后仅强制终止一次', { timeout: 15_000 }, async t => {
  const { dir } = tempDir(t);
  let ready!: () => void;
  const wrote = new Promise<void>(resolve => { ready = resolve; });
  const sink = workerTickSink(path.join(dir, 'ticks.sqlite'), { ack: ready, lost() {}, log() {} });
  try {
    assert.ok(sink.post({ seq: 1, ticks: [], signals: [signal(Date.now())] }));
    await wrote;
    const post = Worker.prototype.postMessage;
    let closeRequests = 0;
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, message: { type: string }) {
      if (message.type === 'close') { closeRequests++; return; }
      post.call(this, message);
    });
    const terminate = t.mock.method(Worker.prototype, 'terminate');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const closing = sink.close();
    assert.equal(closing, sink.close());
    t.mock.timers.tick(1_499);
    assert.deepEqual([closeRequests, terminate.mock.callCount()], [1, 0]);
    t.mock.timers.tick(1);
    await closing;
    assert.equal(terminate.mock.callCount(), 1);
    assert.equal(sink.post({ seq: 2, ticks: [], signals: [] }), false);
  } finally {
    t.mock.timers.tick(1_500);
    await sink.close();
  }
});

test('工作线程写库：批次经线程落进库文件并应答；关闭后线程退出，库可读', async t => {
  const { dir } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const acks: TickAck[] = [], logs: string[] = [];
  const makeSink: NonNullable<EngineOptions['tickSink']> = workerTickSink;
  const inProcessFeed = () => { throw new Error('工作线程不应调用进程内的行情连接'); };
  const sink = makeSink(file, { ack: ack => acks.push(ack), lost: () => logs.push('lost'), log: line => logs.push(line) }, Date.now,
    { connect: inProcessFeed, fetchImpl: inProcessFeed });
  try {
    assert.equal(sink.post({ seq: 1, ticks: [['rh:BTC', k(T0), 100, 100.02], ['rh:BTC', k(T0, 1), 100.01, 100.03]], signals: [signal(T0)] }), true);
    assert.equal(sink.post({ seq: 2, ticks: [['rh:BTC', k(T0, 1), 9, 9], ['lighter:BTC', k(T0 + 1), null, null]], signals: [] }), true);
    for (let waited = 0; acks.length < 2 && waited < 20_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(acks.map(ack => [ack.seq, ack.rows, ack.written, ack.signals, ack.full, ack.error]), [[1, 2, 2, 1, false, null], [2, 2, 1, 0, false, null]]);
  } finally { await sink.close(); }
  assert.equal(sink.post({ seq: 3, ticks: [], signals: [] }), false, '关闭后不再交批');
  assert.deepEqual(logs, []);
  const reader = openTickReader(file);
  try {
    assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10), [{ k: k(T0), bid: 100, ask: 100.02, bidQty: null, askQty: null }, { k: k(T0, 1), bid: 100.01, ask: 100.03, bidQty: null, askQty: null }]);
    assert.deepEqual(reader.ticksAfter('lighter:BTC', 0, 10), [{ k: k(T0 + 1), bid: null, ask: null, bidQty: null, askQty: null }]);
    assert.equal(reader.signalsAfter(null, 0, 10).length, 1);
  } finally { reader.close(); }
});

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
const MARKET = { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100' };
const stats = (mid: number, type = 'update') => ({ type: `${type}/market_stats`, channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: String(mid - 0.01), best_ask_price: String(mid + 0.01), mark_price: String(mid) } } });
const bookOf = (mid: number) => ({ type: 'subscribed/order_book', channel: 'order_book:1', order_book: { code: 0, bids: [{ price: String(mid - 0.01), size: '1000' }], asks: [{ price: String(mid + 0.01), size: '1000' }] } });
const venueOf = (url: string) => url.includes('hyperliquid') ? 'entropy' : url.includes('mainnet') ? 'lighter' : 'rh';
function sample(symbol: string, t: number, mid: number): Sample {
  return {
    symbol, t, receivedAt: t + 1_000, regime: 'all', ratio: 1, captureKind: 'decision', decisionAt: t + 1_000,
    aRxAt: null, bRxAt: t + 1_000, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    aAt: t, aMark: mid, aIndex: null, aFunding: 0,
    aBid0: mid - 0.01, aAsk0: mid + 0.01, aBid1k: mid - 0.02, aAsk1k: mid + 0.02, aBid100k: null, aAsk100k: null,
    aBidRx: null, aAskRx: null, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: t - 500, bMark: mid, bIndex: mid, bFunding: 0,
    bBid0: mid - 0.01, bAsk0: mid + 0.01, bBid1k: mid - 0.02, bAsk1k: mid + 0.02, bBid100k: null, bAsk100k: null,
    bBidRx: mid - 0.01, bAskRx: mid + 0.01, bBidTk: null, bAskTk: null, bTkAt: null,
  };
}

function recordingEngine(t: test.TestContext, at = T0, tickSink?: Parameters<typeof createVarLighterEngine>[0]['tickSink'], markets = [MARKET]) {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite')), keys = createLiveKeysStore(dir);
  // 假值私钥，不对应任何真实账户。
  keys.set('rh', { accountIndex: 11, apiKeyIndex: 5, privateKey: 'cd'.repeat(40) });
  keys.set('lighter', { accountIndex: 12, apiKeyIndex: 5, privateKey: 'ab'.repeat(40) });
  store.setState(SETTINGS_KEY, { revision: 3, global: { ...DEFAULT_GLOBAL, minSamples: 10, minNetBps: 0, slippageBps: 0 }, symbols: { [LIVE_BTC]: { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 1000, entryBps: 15, exitBps: 5, cooldownMinutes: 0 } }, confirmed: [], combos: ['rh|lighter'], pairs: [] }, at);
  store.addSamples(Array.from({ length: 12 }, (_, index) => sample(LIVE_BTC, at - (12 - index) * 60_000, 100)));
  store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [LIVE_BTC], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } }, at);
  store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, volatilityPauseBps: 0, missPauseCount: 0, momentumBlockBps: 0 }, at);
  const state = { clock: at, placed: [] as string[], logs: [] as string[] };
  const trader = (venue: string) => ({
    async place(order: { side: string; qty: number; limit: number; beforeSend?: () => void; onDispatched?: () => void }) {
      order.beforeSend?.();
      state.placed.push(`${venue} ${order.side}`);
      order.onDispatched?.();
      return { kind: 'done' as const, filledQty: order.qty, avgPrice: order.limit, note: '替身' };
    },
    async resolve() { return { kind: 'absent' as const, reason: '替身' }; },
  });
  const account = (index: number) => ({ code: 200, accounts: [{ account_index: index, collateral: '1000', available_balance: '1000', total_asset_value: '1000', positions: [] }] });
  const sockets = new Map<string, FakeSocket>();
  const engine = createVarLighterEngine({ store, tickStoreFile: tickFile, tickSink, now: () => state.clock, log: line => { state.logs.push(line); },
    fetchImpl: async (url: string) => url.includes('/account?') ? Response.json(account(Number(new URL(url).searchParams.get('value')))) : Response.json({ code: 200, order_book_details: markets }),
    connect: url => { const socket = new FakeSocket(); sockets.set(venueOf(url), socket); return socket; },
    liveKeys: keys, signerProblem: () => null, traders: venue => trader(venue) as never });
  let closed = false;
  const close = () => { if (!closed) { closed = true; engine.close(); } };
  closing(close);
  async function start() {
    engine.startStreams();
    for (const socket of sockets.values()) socket.open();
    for (const venue of ['rh', 'lighter'] as const) await engine.refreshCatalog(new AbortController().signal, venue);
    for (const venue of ['rh', 'lighter']) { sockets.get(venue)!.push(stats(100, 'subscribed')); sockets.get(venue)!.push(bookOf(100)); }
  }
  return { dir, closing, tickFile, engine, store, sockets, state, start, close };
}

test('引擎：启用配对的每条腿在一档推送时录下，到线被挡与发单各记一条信号；关闭时落库，只读视图按游标分页', async t => {
  const { dir, closing, tickFile, engine, sockets, state, start, close } = recordingEngine(t);
  assert.deepEqual(engine.views.ticks(LIVE_BTC, 'a', null, null), { leg: 'rh:BTC', columns: ['t', 'bid', 'ask'], rows: [], next: null, firstAt: null, lastAt: null, retentionDays: 7 }, '还没录到东西');
  assert.deepEqual(engine.views.signals(null, null, null), { symbol: null, rows: [], next: null, retentionDays: 7 });

  await start();
  assert.deepEqual([engine.views.state().sources.record?.on, engine.views.state().sources.record?.legs], [true, 2]);

  // RH 冲高约 100 基点：到线，账户读数还没有，被实盘检查挡下。
  state.clock = T0 + 1_000; sockets.get('rh')!.push(bookOf(101));
  state.clock = T0 + 5_000;
  assert.equal(Object.values(engine.sampleLive().blocked).reduce((sum, count) => sum + count, 0), 1);
  // 账户读到后再推一次：发单。
  await engine.refreshAccounts(() => AbortSignal.timeout(1000));
  state.clock = T0 + 6_000; sockets.get('lighter')!.push(stats(100)); sockets.get('rh')!.push(bookOf(101.02));
  await engine.live()!.idle();
  assert.deepEqual(state.placed, ['rh sell', 'lighter buy']);
  assert.ok(engine.views.state().sources.record!.pending >= 3, '主循环没在跑时行留在缓冲里');
  close();
  assert.deepEqual(state.logs.filter(line => line.includes('逐笔录制')), []);

  const reader = openTickReader(tickFile);
  try {
    const rh = reader.ticksAfter('rh:BTC', 0, 100), lighter = reader.ticksAfter('lighter:BTC', 0, 100);
    const at = (rows: typeof rh, time: number) => rows.filter(row => Math.floor(row.k / TICK_SEQ) === time).map(row => [round(row.bid), round(row.ask)]);
    assert.deepEqual(at(rh, T0 + 1_000), [[100.99, 101.01]]);
    assert.deepEqual(at(rh, T0 + 6_000), [[101.01, 101.03]]);
    assert.ok(at(rh, T0).some(([bid, ask]) => bid === 99.99 && ask === 100.01), '订阅后的第一档');
    assert.ok(lighter.some(row => row.bid !== null && row.bid < 100.01), 'B 腿也在录');
    assert.deepEqual([rh[0]!.bid, lighter[0]!.bid], [null, null], '每条腿开始录的第一行是断点');
    for (const rows of [rh, lighter]) assert.deepEqual(rows.map(row => row.k), [...rows.map(row => row.k)].sort((x, y) => x - y));
    const signals = reader.signalsAfter(null, 0, 100);
    assert.deepEqual(signals.slice(0, 2).map(row => [row.t, row.pair, row.outcome, row.reason, row.entryBps]), [
      [T0 + 1_000, LIVE_BTC, 'blocked', 'Lighter RH 账户读数不够新', 15], [T0 + 5_000, LIVE_BTC, 'blocked', 'Lighter RH 账户读数不够新', 15],
    ]);
    assert.deepEqual(signals.slice(2).map(row => [row.t, row.outcome, row.reason]), [[T0 + 6_000, 'opened', null]]);
    const opened = signals[2]!;
    assert.ok(opened.deviation! > 90 && opened.baseline !== null && opened.aBid! > 100.9 && opened.bAsk! < 100.1, JSON.stringify(opened));
    assert.equal(signals[0]!.direction, opened.direction);
  } finally { reader.close(); }

  // 另起一个引擎读同一个录制库：视图只按腿键读库，不看配对是否在采集。
  const second = createVarLighterEngine({ store: openVarLighterStore(path.join(dir, 'second.sqlite')), tickStoreFile: tickFile, connect: () => new FakeSocket(), now: () => T0 + 10_000 });
  closing(() => second.close());
  const page = second.views.ticks(LIVE_BTC, 'a', null, '2');
  assert.deepEqual([page.leg, page.columns, page.rows.length, page.firstAt, page.lastAt, page.retentionDays], ['rh:BTC', ['t', 'bid', 'ask'], 2, T0, T0 + 6_000, 7]);
  assert.ok(page.next !== null && Math.floor(page.next / TICK_SEQ) === page.rows[1]![0]);
  const all: unknown[][] = [...page.rows];
  let next: number | null = page.next;
  for (let guard = 0; next !== null && guard < 50; guard++) { const more = second.views.ticks(LIVE_BTC, 'a', String(next), '2'); all.push(...more.rows); next = more.next; }
  assert.deepEqual(all, second.views.ticks(LIVE_BTC, undefined, undefined, undefined).rows, '分页读完与一次读全相同');
  assert.deepEqual(all.at(-1)!.map(value => round(value as number)), [T0 + 6_000, 101.01, 101.03]);
  assert.equal(second.views.ticks(LIVE_BTC, 'b', null, null).leg, 'lighter:BTC');
  assert.equal(second.views.ticks(LIVE_BTC, 'a', null, null).next, null);
  assert.deepEqual(second.views.ticks('lighter:NVDA|entropy:NVDA', 'b', null, null).rows, [], '没录过的配对给空页');
  const firstSignals = second.views.signals(LIVE_BTC, null, '2');
  assert.deepEqual([firstSignals.symbol, firstSignals.rows.map(row => row.id), firstSignals.next], [LIVE_BTC, [1, 2], 2]);
  assert.deepEqual(second.views.signals(null, '2', null).rows.map(row => [row.id, row.outcome]), [[3, 'opened']]);
  assert.deepEqual(second.views.signals('lighter:NVDA|entropy:NVDA', null, null).rows, []);
  for (const [call, pattern] of [
    [() => second.views.ticks('BTC|', 'a', null, null), /配对键无效/], [() => second.views.ticks(null, 'a', null, null), /配对键无效/],
    [() => second.views.ticks(LIVE_BTC, 'c', null, null), /leg 须为 a、b、binance 或 arcus/], [() => second.views.ticks(LIVE_BTC, 'a', '-1', null), /after 须为非负整数/],
    [() => second.views.ticks(LIVE_BTC, 'a', '1e3', null), /after 须为非负整数/], [() => second.views.ticks(LIVE_BTC, 'a', null, '0'), /limit 须为/],
    [() => second.views.ticks(LIVE_BTC, 'a', null, String(TICKS_PAGE_MAX + 1)), /limit 须为/], [() => second.views.signals('x', null, null), /配对键无效/],
    [() => second.views.signals(null, null, '1001'), /limit 须为/], [() => second.views.signals(null, 'abc', null), /after 须为非负整数/],
  ] as [() => unknown, RegExp][]) assert.throws(call, pattern);
});

test('引擎通过真实 Worker 录制提交取消与定时采样开仓，主循环退出等待尾批落盘，只读视图可续读', async t => {
  const at = Date.now(), batches: number[] = [];
  let stopped = false, wake = () => {}, closed = 0, exited = false;
  const paused = new Promise<void>(resolve => { wake = resolve; });
  const h = recordingEngine(t, at, (file, handlers, now) => {
    const sink = workerTickSink(file, handlers, now);
    return {
      post(batch) { batches.push(batch.seq); return sink.post(batch); },
      async close(graceMs) { closed++; await sink.close(graceMs); exited = true; },
    };
  });
  assert.ok((freeBytesOf(h.tickFile) ?? 0) >= TICK_MIN_FREE_BYTES, '真实录制线程需要临时库所在磁盘剩余至少 2 GiB');
  await h.start();
  await h.engine.refreshAccounts(() => AbortSignal.timeout(1000));
  const loop = h.engine.loop({ stopped: () => stopped, pause: () => paused });
  try {
    const add = h.store.addNewSamples;
    const sampleSpy = t.mock.method(h.store, 'addNewSamples', (rows: readonly Sample[]) => add(rows));
    // 注：不改 src/varlighter/engine.ts 时黑盒 recordingEngine 未暴露 prepare→commit 注入钩子，
    // 这里在 liveClosedVersion 切到 commit 边界（见下方显式 prepare→update→commit 零魔法数断言）模拟撤销勾选。
    const readClosedVersion = h.store.liveClosedVersion;
    let closedVersionCalls = 0, withdrawn = false, samplesAtCommit = -1;
    t.mock.method(h.store, 'liveClosedVersion', () => {
      const version = readClosedVersion();
      if (h.state.clock === at + 1_000 && !withdrawn) {
        closedVersionCalls++;
        if (closedVersionCalls === 4) {
          samplesAtCommit = sampleSpy.mock.callCount();
          withdrawn = true;
          h.engine.views.liveSettings({ pairs: [] });
          return `${version}:revoked`;
        }
      }
      return version;
    });
    // 预演已通过，addNewSamples 不再挡在发包前；在 prepare→commit 边界撤销勾选，真实提交闭包仍必须拒绝这一笔。
    h.state.clock = at + 1_000;
    h.sockets.get('rh')!.push(bookOf(101));
    assert.deepEqual([withdrawn, samplesAtCommit, sampleSpy.mock.callCount(), h.state.placed, h.engine.views.live().lastSkip?.reason], [true, 0, 1, [], '这个配对没有开实盘']);

    // 显式 prepare() → live.update() → commit(postSend) 零魔法数校验：撤销配置后必拦单且 postSend 兜底仅 1 次。
    {
      const { dir: d2, closing: c2 } = tempDir(t);
      const s2 = openVarLighterStore(path.join(d2, 'explicit.sqlite'));
      c2(() => s2.close());
      const k2 = createLiveKeysStore(d2);
      k2.set('rh', { accountIndex: 11, apiKeyIndex: 5, privateKey: 'cd'.repeat(40) });
      k2.set('lighter', { accountIndex: 12, apiKeyIndex: 5, privateKey: 'ab'.repeat(40) });
      s2.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [LIVE_BTC], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } }, at);
      s2.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, volatilityPauseBps: 0, missPauseCount: 0, momentumBlockBps: 0 }, at);
      const mkLeg = (venue: 'rh' | 'lighter', id: number) => ({ venue, symbol: 'BTC', market: { venue, symbol: 'BTC', name: 'BTC', id, mark: 100, index: null, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0 } });
      const pair = { key: LIVE_BTC, a: mkLeg('rh', 1), b: mkLeg('lighter', 2), ratio: 1, symbol: 'BTC', name: 'BTC', kind: 'crypto' as const, identity: 'verified' as const, gapBps: 0, custom: false, note: '' };
      let placed2 = 0, postSendCalls = 0;
      const live2 = createLiveTrader({
        store: s2, keys: k2, now: () => at, log: () => {}, signalFor: () => AbortSignal.timeout(1_000),
        trader: () => ({ async place() { placed2++; return { kind: 'done' as const, filledQty: 0, avgPrice: null, note: '未发出', notSent: true as const }; }, async resolve() { return { kind: 'absent' as const, reason: '' }; } }),
        venueProblem: () => null, pairOf: key => (key === LIVE_BTC ? pair : undefined),
        quote: info => ({ bid: (info.venue === 'rh' ? 101 : 100) - 0.01, ask: (info.venue === 'rh' ? 101 : 100) + 0.01, at, changedAt: at }),
        takerFeeBps: () => 0, account: () => ({ at, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
        readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
      });
      const commitFn = live2.prepare(pair, { direction: 'a_rich', notionalUsd: 100, strategy: { entrySpread: 99, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false } }, sample(LIVE_BTC, at, 101));
      assert.equal(typeof commitFn, 'function');
      live2.update({ pairs: [] }, () => false);
      (commitFn as (postSend?: () => void) => void)(() => { postSendCalls++; });
      await live2.idle();
      assert.deepEqual([placed2, postSendCalls, live2.active().length, live2.view().lastSkip?.reason], [0, 1, 0, '这个配对没有开实盘']);
    }

    h.state.clock = at + 6_000;
    h.sockets.get('lighter')!.push(bookOf(100)); h.sockets.get('rh')!.push(bookOf(101));
    h.engine.views.liveSettings({ pairs: [LIVE_BTC] });
    assert.deepEqual(h.engine.sampleLive(), { at: at + 6_000, due: 1, written: 1, noTop: 0, blocked: {} });
    await h.engine.live()!.idle();
    assert.deepEqual(h.state.placed, ['rh sell', 'lighter buy']);
    assert.deepEqual(batches, [1], '下一轮主循环尚未运行，两条信号留给 finally 交付');
  } finally { stopped = true; wake(); await loop; }
  assert.deepEqual([exited, closed, batches], [true, 1, [1, 2]]);
  assert.deepEqual(h.engine.views.state().sources.record?.signals, 2, '尾批的 ACK 也已计入');
  const first = h.engine.views.signals(LIVE_BTC, null, '1');
  assert.deepEqual(first.rows.map(row => [row.t, row.outcome]), [[at + 1_000, 'unsent']]);
  const next = h.engine.views.signals(null, String(first.next), null);
  assert.deepEqual(next.rows.map(row => [row.t, row.outcome]), [[at + 6_000, 'opened']]);
  assert.ok(h.engine.views.ticks(LIVE_BTC, 'a', null, null).rows.some(row => row[0] === at + 1_000));
  h.close();
  assert.equal(closed, 1, '主循环收尾后关闭引擎不再关闭同一工作线程');
});

test('工作线程起不来：批次计入丢弃并记日志，主线程不受影响；过了重试间隔重新拉起并恢复写入', async t => {
  const { dir } = tempDir(t), folder = path.join(dir, 'later'), file = path.join(folder, 'ticks.sqlite');
  const acks: TickAck[] = [], logs: string[] = [];
  let clock = T0, lost = 0;
  const sink = workerTickSink(file, { ack: ack => acks.push(ack), lost: () => { lost++; }, log: line => logs.push(line) }, () => clock);
  const until = async (done: () => boolean) => { for (let waited = 0; !done() && waited < 20_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50)); };
  try {
    // 目录还不存在：线程打不开库就退出。
    assert.equal(sink.post({ seq: 1, ticks: [['rh:BTC', k(T0), 1, 2]], signals: [] }), true);
    await until(() => lost > 0);
    assert.deepEqual([lost, acks.length], [1, 0]);
    assert.ok(logs.some(line => line.includes('逐笔录制线程退出')), logs.join('\n'));
    clock = T0 + TICK_RESPAWN_MS - 1;
    assert.equal(sink.post({ seq: 2, ticks: [['rh:BTC', k(T0 + 1), 1, 2]], signals: [] }), false, '重试间隔内不拉起线程，批次不交出');
    mkdirSync(folder);
    clock = T0 + TICK_RESPAWN_MS;
    assert.equal(sink.post({ seq: 3, ticks: [['rh:BTC', k(T0 + 2), 3, 4]], signals: [signal(T0 + 2)] }), true);
    await until(() => acks.length > 0);
    assert.deepEqual(acks.map(ack => [ack.seq, ack.written, ack.signals, ack.error]), [[3, 1, 1, null]]);
    assert.equal(lost, 1);
  } finally { await sink.close(); }
  const reader = openTickReader(file);
  try { assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10), [{ k: k(T0 + 2), bid: 3, ask: 4, bidQty: null, askQty: null }]); } finally { reader.close(); }
});

test('引擎：录制库文件损坏时不录、不影响引擎；只读接口报 503 而不是空页', t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite'), logs: string[] = [];
  writeFileSync(tickFile, 'x'.repeat(8192));
  let clock = T0;
  const engine = createVarLighterEngine({ store: openVarLighterStore(path.join(dir, 'varlighter.sqlite')), tickStoreFile: tickFile, connect: () => new FakeSocket(), now: () => clock, log: line => logs.push(line) });
  closing(() => engine.close());
  const record = engine.views.state().sources.record!;
  assert.deepEqual([record.on, typeof record.error], [false, 'string']);
  assert.equal(logs.filter(line => line.includes('逐笔录制没有启动')).length, 1);
  const unavailable = (error: unknown) => (error as { status?: number }).status === 503 && /逐笔录制库暂时读不了/.test((error as Error).message);
  assert.throws(() => engine.views.ticks(LIVE_BTC, 'a', null, null), unavailable);
  assert.throws(() => engine.views.signals(null, null, null), unavailable);
  clock = T0 + 59_000;
  assert.throws(() => engine.views.ticks(LIVE_BTC, 'b', null, null), unavailable);
  assert.equal(logs.filter(line => line.includes('逐笔录制库打不开')).length, 1, '打不开的日志一分钟一条');
  assert.equal(engine.views.state().sources.record?.on, false, '引擎照常运行');
});

test('引擎：没有给录制库路径的测试引擎不录，状态如实显示', async t => {
  const { dir, closing } = tempDir(t);
  const engine = createVarLighterEngine({ store: openVarLighterStore(path.join(dir, 'varlighter.sqlite')), connect: () => new FakeSocket(), now: () => T0 });
  closing(() => engine.close());
  assert.deepEqual(engine.views.state().sources.record, {
    on: false, legs: 0, written: 0, signals: 0, dropped: 0, pending: 0, lastWriteAt: null, bytes: null, full: false, error: null, storage: null,
    available: false,
    settings: DEFAULT_RECORD_SETTINGS,
    venueLegs: { var: 0, rh: 0, lighter: 0, entropy: 0, xyz: 0 },
    policy: { retentionDays: 7, maxBytes: 20 * 1024 ** 3, minFreeBytes: 2 * 1024 ** 3, maintenanceMs: 60_000, minRetentionDays: 1, maxRetentionDays: 30 },
  });
  assert.equal(existsSync(path.join(dir, 'ticks.sqlite')), false);
  assert.deepEqual(engine.views.ticks(LIVE_BTC, 'a', null, null).rows, []);
  await assert.rejects(() => engine.views.recording({ enabled: false }), (error: { status?: number; code?: string }) => error.status === 409 && error.code === 'recording_unavailable');
});

test('开关校验与兼容：readRecordSettings 局部更新与严格报错，normalizeRecordSettings 兼容回退', () => {
  assert.deepEqual(RECORD_VENUES, ['var', 'lighter', 'rh', 'entropy', 'xyz', 'binance', 'arcus']);
  const partial = readRecordSettings({ venues: { var: false, binance: false, arcus: false } }, DEFAULT_RECORD_SETTINGS);
  assert.deepEqual(partial, { enabled: true, venues: { var: false, lighter: true, rh: true, entropy: true, xyz: true, binance: false, arcus: false } });
  assert.deepEqual(readRecordSettings({ enabled: false }, partial), { ...partial, enabled: false });
  for (const bad of [null, [], 'x', { extra: true }, { enabled: 'yes' }, { venues: 'all' }, { venues: { okx: false } }, { venues: { var: 1 } }]) {
    assert.throws(() => readRecordSettings(bad), ParamsError);
  }
  const warns: string[] = [];
  assert.deepEqual(normalizeRecordSettings(null, line => warns.push(line)), DEFAULT_RECORD_SETTINGS);
  assert.equal(warns.length, 0);
  const compat = normalizeRecordSettings({ enabled: false, venues: { var: false, future_dex: true } }, line => warns.push(line));
  assert.deepEqual(compat, { enabled: false, venues: { var: false, lighter: true, rh: true, entropy: true, xyz: true, binance: true, arcus: true } });
  assert.equal(warns.length, 0, '未来版本新增的场所键静默忽略');
  const broken = normalizeRecordSettings({ enabled: 'bad', venues: 'bad' }, line => warns.push(line));
  assert.deepEqual(broken, DEFAULT_RECORD_SETTINGS);
  assert.equal(warns.length, 2);
  // 币种名单（第 50 节）：局部增减保持顺序；没迁移过的旧配置不凭空多出名单。
  assert.deepEqual(readRecordSettings({ symbols: { BTC: true, ETH: true } }, partial).symbols, ['BTC', 'ETH']);
  assert.deepEqual(readRecordSettings({ symbols: { BTC: false, SOL: true, ETH: true } }, { ...partial, symbols: ['BTC', 'ETH'] }).symbols, ['ETH', 'SOL']);
  assert.deepEqual(readRecordSettings({ enabled: false }, { ...partial, symbols: ['BTC'] }).symbols, ['BTC']);
  for (const bad of [{ symbols: ['BTC'] }, { symbols: { 'a b': true } }, { symbols: { BTC: 1 } }, { symbols: Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`S${index}`, true])) }]) {
    assert.throws(() => readRecordSettings(bad), ParamsError);
  }
  assert.deepEqual(normalizeRecordSettings({ symbols: ['BTC', 'BTC', 7, 'x y', 'ETH'] }).symbols, ['BTC', 'ETH']);
  assert.deepEqual(normalizeRecordSettings({ symbols: 'all' }).symbols, [], '名单损坏时按空名单处理，不重新跟随启用配对');
  assert.equal('symbols' in normalizeRecordSettings({ enabled: true }), false, '旧配置没有名单，留给录制模块迁移');
});

test('按币种名单录制：名单已保存后不再跟随启用配对，空名单不录，加入币种后按上架场所录', async t => {
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const [market] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('rh|lighter', [lighterMarket('rh', market)], [lighterMarket('lighter', market)]);
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, symbols: [] }, T0);
  let now = T0, resynced = 0;
  const recording = createDexRecording({
    store, sink: handlers => directTickSink(file, handlers, () => now),
    activeKeys: () => [pair.key], pairOf: () => pair, pairs: () => [pair],
    marketOf: (venue, symbol) => [pair.a, pair.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
    depthOn: venue => venue === 'rh',
    resync: () => { resynced++; recording.syncLegs(); },
    streamOf: () => ({ running: true, topAt: (_id, at) => ({ at, bid: 99, ask: 101, mark: null, index: null, funding: null }) }),
    now: () => now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
  });
  closing(() => { void recording.close(); });
  recording.syncLegs();
  assert.deepEqual([recording.view().legs, recording.view().settings?.symbols, recording.markets('rh')], [0, [], []], '配对启用着，但名单是空的');
  recording.onTop('rh', market.marketId, now);
  assert.equal(recording.view().pending, 0);

  const added = await recording.update({ symbols: { BTC: true, DOGE: true } });
  assert.equal(resynced, 1, '名单变化后交给引擎重排行情订阅');
  assert.deepEqual(added.settings?.symbols, ['BTC', 'DOGE']);
  assert.deepEqual(added.symbols, [
    { symbol: 'BTC', legs: [{ venue: 'rh', mode: 'tick' }, { venue: 'lighter', mode: 'stats' }] },
    { symbol: 'DOGE', legs: [] },
  ], '没有场所上架的代码留在名单里，不录任何腿');
  assert.deepEqual([added.legs, recording.markets('rh').map(item => item.symbol)], [2, ['BTC']]);
  assert.deepEqual(store.state(RECORD_SETTINGS_KEY), added.settings);
  now += 1_000;
  recording.onTop('rh', market.marketId, now);
  assert.equal(recording.view().pending, 2, '断点与第一条价');

  const off = await recording.update({ venues: { rh: false } });
  assert.deepEqual(off.symbols?.[0], { symbol: 'BTC', legs: [{ venue: 'rh', mode: 'off' }, { venue: 'lighter', mode: 'stats' }] });
  assert.deepEqual(recording.markets('rh'), [], '场所开关关着时不为录制订阅这个场所');
  await recording.close();
});

test('按币种名单录制：Lighter 腿在盘口逐笔与全市场行情之间切换时，断点写在新口径的第一条价之前', async t => {
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const [market] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('rh|lighter', [lighterMarket('rh', market)], [lighterMarket('lighter', market)]);
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, venues: { ...DEFAULT_RECORD_SETTINGS.venues, lighter: false, binance: false, arcus: false }, symbols: ['BTC'] }, T0);
  let now = T0, deep = true, bid = 99;
  const recording = createDexRecording({
    store, sink: handlers => directTickSink(file, handlers, () => now),
    activeKeys: () => [], pairOf: () => undefined, pairs: () => [],
    marketOf: (venue, symbol) => [pair.a, pair.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
    depthOn: () => deep,
    streamOf: () => ({ running: true, topAt: (_id, at) => ({ at, bid, ask: bid + 2, mark: null, index: null, funding: null }) }),
    now: () => now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
  });
  let closed = false;
  closing(() => { if (!closed) void recording.close(); });
  recording.syncLegs();
  recording.onTop('rh', market.marketId, now);
  // 引擎先通知口径要变，行情流随即推来一条全市场行情价，之后才同步录制腿。
  now += 1_000; deep = false; bid = 98;
  recording.depthChanging('rh', market.marketId, false);
  recording.onTop('rh', market.marketId, now);
  recording.syncLegs();
  now += 1_000; bid = 97;
  recording.onTop('rh', market.marketId, now);
  // 没有事先通知的切换（行情流重建）由 syncLegs 自己发现。
  now += 1_000; deep = true; bid = 96;
  recording.syncLegs();
  recording.onTop('rh', market.marketId, now);
  await recording.close(); closed = true;
  const reader = openTickReader(file);
  try {
    assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 20).map(row => row.bid), [null, 99, null, 98, 97, null, 96]);
  } finally { reader.close(); }
});

test('按币种名单录制：迁移写库失败时退避重试且不接受名单改动，总开关关着升级后仍是升级时的币种，剥头皮配对取 Entropy 代码', async t => {
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const [market] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('rh|lighter', [lighterMarket('rh', market)], [lighterMarket('lighter', market)]);
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, enabled: false }, T0);
  let now = T0, failing = true, attempts = 0;
  const logs: string[] = [];
  const flaky: typeof store = Object.assign(Object.create(store) as typeof store, {
    writeLiveTransaction: (work: () => void) => { attempts++; if (failing) throw new Error('disk I/O error'); store.writeLiveTransaction(work); },
  });
  const recording = createDexRecording({
    store: flaky, sink: handlers => directTickSink(file, handlers, () => now),
    activeKeys: () => [pair.key, 'binance:NVDAUSDT|entropy:NVDA'], pairOf: key => key === pair.key ? pair : undefined, pairs: () => [pair],
    marketOf: (venue, symbol) => [pair.a, pair.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
    streamOf: () => ({ running: true, topAt: (_id, at) => ({ at, bid: 99, ask: 101, mark: null, index: null, funding: null }) }),
    now: () => now, varGapMs: 3 * VAR_POLL_MS, log: line => logs.push(line),
  });
  closing(() => { void recording.close(); });
  recording.syncLegs();
  recording.syncLegs();
  recording.markets('rh');
  assert.deepEqual([attempts, logs.filter(line => line.includes('币种名单没有保存')).length, recording.view().settings?.symbols], [1, 1, undefined], '退避期内不重复写事务');
  await assert.rejects(() => recording.update({ symbols: { ETH: true } }), (error: { status?: number; code?: string }) => error.status === 503 && error.code === 'recording_list_unsaved');
  assert.equal(store.state<{ symbols?: string[] }>(RECORD_SETTINGS_KEY)?.symbols, undefined, '没迁移成功时不以空名单为底落库');

  now += RECORD_SEED_RETRY_MS; failing = false;
  recording.syncLegs();
  assert.equal(attempts, 2);
  assert.deepEqual(recording.view().settings, { ...DEFAULT_RECORD_SETTINGS, enabled: false, symbols: ['BTC', 'NVDA'] }, '总开关关着也迁移，剥头皮键取 Entropy 代码');
  assert.equal(recording.view().legs, 0);
  const opened = await recording.update({ enabled: true });
  assert.deepEqual([opened.settings?.symbols, opened.legs], [['BTC', 'NVDA'], 2], '重开后录的仍是升级时的币种');
  await recording.close();
});

test('录制缓冲：快速连切 setEnabled(false)->setEnabled(true) 仍恢复开启；gap() 仅首次写断点时返回 true', async () => {
  const batches: TickBatch[] = [];
  let closes = 0;
  let sinkGen = 0;
  const recorder = createTickRecorder({
    sink: handlers => {
      const id = ++sinkGen;
      return {
        post(batch) { batches.push(batch); handlers.ack({ seq: batch.seq, rows: batch.ticks.length, written: batch.ticks.length, signals: batch.signals.length, bytes: 1, full: false, error: null }); return true; },
        async close() { closes += id > 0 ? 1 : 0; },
      };
    },
  });
  recorder.setLegs(new Map([['var:BTC', null]]));
  assert.equal(recorder.tick('var:BTC', 100, 101, T0), true);
  recorder.flush(T0 + 3 * TICK_KEYFRAME_MS);
  assert.equal(batches.flatMap(b => b.ticks).length, 2, '轮询腿（read=null）flush 时不补 60 秒假关键帧');
  assert.equal(recorder.gap('var:BTC', T0 + 1_000), true);
  assert.equal(recorder.gap('var:BTC', T0 + 2_000), false, '已是断点态不再重复写断点');

  const off = recorder.setEnabled(false, T0 + 3_000);
  const backOn = recorder.setEnabled(true, T0 + 4_000);
  assert.equal(recorder.enabled(), false);
  await Promise.all([off, backOn]);
  assert.equal(recorder.enabled(), true, '背靠背关后立刻开须恢复启用状态');
  assert.equal(recorder.status().on, true);
  assert.equal(recorder.status().legs, 1, '跳过拆卸时保留原跟踪腿与游标，无需重调 setLegs');
  assert.equal(recorder.tick('var:BTC', 102, 103, T0 + 5_000), true);
  await recorder.close(T0 + 6_000);
  assert.equal(closes >= 1, true);
  assert.deepEqual(batches.flatMap(b => b.ticks).map(r => [r[0], Math.floor(r[1] / TICK_SEQ), r[2], r[3]]), [
    ['var:BTC', T0, null, null],
    ['var:BTC', T0, 100, 101],
    ['var:BTC', T0 + 1_000, null, null],
    ['var:BTC', T0 + 5_000, 102, 103],
  ]);
});

test('录制缓冲：异步 teardownSink 尚在等待 close() 时并发 setEnabled(true)，须等旧 sink 完全退出后再建新 sink', async () => {
  let opened = 0, closed = 0, releaseClose!: () => void;
  const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
  const recorder = createTickRecorder({
    sink: handlers => {
      const id = ++opened;
      return {
        post(batch) { handlers.ack({ seq: batch.seq, rows: batch.ticks.length, written: batch.ticks.length, signals: batch.signals.length, bytes: 1, full: false, error: null }); return true; },
        async close() {
          if (id === 1) await closeGate;
          closed++;
        },
      };
    },
  });
  assert.equal(opened, 1);
  const disabling = recorder.setEnabled(false, T0 + 1_000);
  await new Promise(resolve => setImmediate(resolve));
  const enabling = recorder.setEnabled(true, T0 + 2_000);
  assert.equal(opened, 1, '旧 sink.close() 未完成前绝不能提前启动第二个 sink');
  releaseClose();
  await Promise.all([disabling, enabling]);
  assert.deepEqual([opened, closed, recorder.enabled(), recorder.status().on], [2, 1, true, true]);
  await recorder.close(T0 + 3_000);
});

test('工作线程写入端：运行时异步 exit 触发 lost 清空维护读数并限频，满 TICK_RESPAWN_MS 后自动重拉起并恢复', async () => {
  let now = T0, spawns = 0;
  const workers: (EventEmitter & { postMessage(msg: TickWorkerRequest): void })[] = [];
  const logs: string[] = [];
  const recorder = createTickRecorder({
    log: line => logs.push(line),
    sink: handlers => workerTickSink('unused', handlers, () => now, undefined, () => {
      spawns++;
      const worker = Object.assign(new EventEmitter(), {
        postMessage(message: TickWorkerRequest) { if (message.type === 'close') queueMicrotask(() => worker.emit('exit', 0)); },
      });
      workers.push(worker);
      return worker as unknown as Worker;
    }),
  });
  recorder.signal(signal(now));
  recorder.flush(now);
  assert.equal(spawns, 1);
  workers[0]!.emit('message', { type: 'storage', status: { checkedAt: now, bytes: 2048, freeBytes: 8192, full: false, error: null } });
  assert.equal(recorder.status().storage?.bytes, 2048);

  // 工作线程意外退出：触发 lost，清 storage，置 error，进入退避。
  workers[0]!.emit('exit', 137);
  assert.equal(recorder.status().storage, null);
  assert.match(recorder.status().error ?? '', /退出/);

  now += TICK_RESPAWN_MS - 1;
  recorder.signal({ ...signal(now), outcome: 'opened' });
  recorder.flush(now);
  assert.equal(spawns, 1, '退避期内不重拉起');

  now += 1;
  recorder.signal({ ...signal(now), outcome: 'opened' });
  recorder.flush(now);
  assert.equal(spawns, 2, '退避期满后自动拉起新线程');
  workers[1]!.emit('message', { type: 'storage', status: { checkedAt: now, bytes: 4096, freeBytes: 8192, full: false, error: null } });
  assert.equal(recorder.status().error, null);
  assert.equal(recorder.status().storage?.bytes, 4096);
  await recorder.close(now);
});

test('仅录 Binance 参考腿：线程退出后按退避恢复原订阅，退避期间关闭订阅则保持停止', async t => {
  let now = T0;
  const workers: EventEmitter[] = [];
  const received: TickWorkerRequest[][] = [];
  const recorder = createTickRecorder({
    sink: handlers => workerTickSink('unused', handlers, () => now, undefined, () => {
      const messages: TickWorkerRequest[] = [];
      const worker = Object.assign(new EventEmitter(), {
        postMessage(msg: TickWorkerRequest) {
          messages.push(msg);
          if (msg.type === 'close') queueMicrotask(() => worker.emit('exit', 0));
        },
      });
      workers.push(worker);
      received.push(messages);
      return worker as unknown as Worker;
    }),
  });
  t.after(() => recorder.close(now));
  const pairs = [{ pair: LIVE_BTC, bases: [{ symbol: 'BTC', mark: 100 }] }];
  recorder.setRefPairs(pairs);
  assert.deepEqual(received, [[{ type: 'refs', pairs }]]);
  workers[0].emit('exit', 1);
  now += TICK_RESPAWN_MS - 1;
  recorder.flush(now);
  assert.equal(workers.length, 1);
  recorder.flush(++now);
  recorder.flush(++now);
  assert.deepEqual(received, [[{ type: 'refs', pairs }], [{ type: 'refs', pairs }]]);
  workers[1].emit('exit', 1);
  recorder.setRefPairs([]);
  now += TICK_RESPAWN_MS;
  recorder.flush(now);
  assert.equal(workers.length, 2);
});

test('独立录制：设置事件写入失败时继续按旧场所录价，重试成功后按新配置落库', async t => {
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const [market] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('rh|lighter', [lighterMarket('rh', market)], [lighterMarket('lighter', market)]);
  let failEvent = true, now = T0;
  const recording = createDexRecording({
    store: {
      state: store.state, setState: store.setState, writeLiveTransaction: store.writeLiveTransaction,
      event(...args) { if (failEvent) throw new Error('audit write failed'); store.event(...args); },
    },
    sink: handlers => directTickSink(file, handlers, () => now),
    activeKeys: () => [pair.key], pairOf: () => pair, pairs: () => [pair],
    marketOf: (venue, symbol) => [pair.a, pair.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
    streamOf: () => ({ running: true, topAt: (_id, at) => ({ at, bid: 99, ask: 101, mark: null, index: null, funding: null }) }),
    now: () => now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
  });
  closing(() => { void recording.close(); });
  recording.syncLegs();
  const patch = { venues: { rh: false } };
  await assert.rejects(recording.update(patch), /audit write failed/);
  assert.equal(store.state(RECORD_SETTINGS_KEY), null);
  assert.equal(recording.view().settings?.venues.rh, true);
  recording.onTop('rh', market.marketId, now);
  failEvent = false;
  const saved = await recording.update(patch);
  assert.deepEqual(store.state(RECORD_SETTINGS_KEY), saved.settings);
  assert.equal(saved.venueLegs?.rh, 0);
  now += 1_000;
  recording.onTop('rh', market.marketId, now);
  recording.onTop('lighter', market.marketId, now);
  await recording.close();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10).map(row => [row.k, row.bid]), [[k(T0), null], [k(T0, 1), 99]]);
  assert.deepEqual(reader.ticksAfter('lighter:BTC', 0, 10).map(row => [row.k, row.bid]), [[k(now), null], [k(now, 1), 99]]);
});

test('引擎：并发重叠开关 Promise.all([off, on]) 最终保持开启并正常续录', async t => {
  const { tickFile, engine, sockets, state, start, close } = recordingEngine(t);
  await start();
  const [r1, r2] = await Promise.all([
    engine.views.recording({ enabled: false }),
    engine.views.recording({ enabled: true }),
  ]);
  assert.ok(r1 && r2);
  assert.deepEqual([engine.views.state().sources.record?.on, engine.views.state().sources.record?.settings?.enabled, engine.views.state().sources.record?.legs], [true, true, 2]);
  state.clock = T0 + 1_000;
  sockets.get('rh')!.push(bookOf(102.5));
  close();

  const reader = openTickReader(tickFile);
  try {
    const rhTicks = reader.ticksAfter('rh:BTC', 0, 50).map(r => [Math.floor(r.k / TICK_SEQ), round(r.bid), round(r.ask)]);
    assert.ok(rhTicks.some(r => r[0] === T0 + 1_000 && r[2] === 102.51));
  } finally { reader.close(); }
});

test('引擎：总开关关停写入、重启保持关闭、重开写断点、失败可重试与 HTTP 路由', async t => {
  const { dir, closing, tickFile, engine, store, sockets, state, start, close } = recordingEngine(t);
  await start();
  state.clock = T0 + 1_000; sockets.get('rh')!.push(bookOf(101));
  state.clock = T0 + 5_000;
  engine.sampleLive();
  assert.ok(engine.views.state().sources.record!.pending >= 2);

  // 关闭总开关：排空并停止，后续行情和信号不再入库。
  const offView = await engine.views.recording({ enabled: false });
  assert.equal(offView.on, false);
  assert.equal(offView.settings?.enabled, false);
  assert.equal(offView.legs, 0);
  const writtenBeforeOff = offView.written;
  state.clock = T0 + 6_000; sockets.get('rh')!.push(bookOf(103));
  state.clock = T0 + 10_000; engine.sampleLive();
  assert.deepEqual([engine.views.state().sources.record?.pending, engine.views.state().sources.record?.written], [0, writtenBeforeOff]);
  close();

  // 使用同一个 store 重启新引擎：总开关保持关闭。
  const store2 = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const sockets2 = new Map<string, FakeSocket>();
  const engine2 = createVarLighterEngine({
    store: store2, tickStoreFile: tickFile, now: () => state.clock, log: line => { state.logs.push(line); },
    fetchImpl: async () => Response.json({ code: 200, order_book_details: [MARKET] }),
    connect: url => { const s = new FakeSocket(); sockets2.set(venueOf(url), s); return s; },
  });
  closing(() => engine2.close());
  assert.equal(engine2.views.state().sources.record?.on, false);
  assert.equal(engine2.views.state().sources.record?.settings?.enabled, false);
  engine2.startStreams();
  for (const s of sockets2.values()) s.open();
  for (const v of ['rh', 'lighter'] as const) await engine2.refreshCatalog(new AbortController().signal, v);
  state.clock = T0 + 12_000;
  for (const v of ['rh', 'lighter']) { sockets2.get(v)!.push(stats(100, 'subscribed')); sockets2.get(v)!.push(bookOf(100)); }
  assert.equal(engine2.views.state().sources.record?.legs, 0, '重启后开关仍为关时不得起录');

  // 重新开启总开关并推新一档：写入先带 (null, null) 断点或新报价，HTTP 路由 200/400/409 正确。
  const hostViews = varLighterViews({ engine: engine2, error: null });
  const okRes = await routePage(hostViews, { method: 'POST', path: 'recording', query: [], body: { enabled: true } }, () => {});
  assert.equal(okRes.status, 200);
  assert.equal((okRes.body as { on: boolean }).on, true);
  assert.equal((okRes.body as { legs: number }).legs, 2);
  const badRes = await routePage(hostViews, { method: 'POST', path: 'recording', query: [], body: { venues: { okx: false } } }, () => {});
  assert.equal(badRes.status, 400);
  state.clock = T0 + 13_000; sockets2.get('rh')!.push(bookOf(102));
  engine2.close();

  const reader = openTickReader(tickFile);
  try {
    const rhTicks = reader.ticksAfter('rh:BTC', 0, 100).map(r => [Math.floor(r.k / TICK_SEQ), round(r.bid), round(r.ask)]);
    assert.ok(rhTicks.some(r => r[0] === T0 + 1_000 && r[1] === 100.99));
    assert.equal(rhTicks.some(r => r[0] === T0 + 6_000), false, '关闭期间推的一档不落库');
    assert.deepEqual(rhTicks.filter(r => r[0] === T0 + 13_000), [
      [T0 + 13_000, null, null], [T0 + 13_000, 101.99, 102.01],
    ], '原库续录时在恢复后的第一条报价之前留下断点');
  } finally { reader.close(); }

  // 写入端首次开启失败后再次提交 { enabled: true } 允许重试。
  let failOpen = true;
  const retryEngine = createVarLighterEngine({
    store: openVarLighterStore(path.join(dir, 'retry.sqlite')),
    tickStoreFile: path.join(dir, 'retry-ticks.sqlite'),
    tickSink: (file, handlers, getNow) => { if (failOpen) throw new Error('boom'); return directTickSink(file, handlers, getNow); },
    connect: () => new FakeSocket(), now: () => T0,
  });
  closing(() => retryEngine.close());
  assert.equal(retryEngine.views.state().sources.record?.on, false);
  failOpen = false;
  const retried = await retryEngine.views.recording({ enabled: true });
  assert.equal(retried.on, true);
});

test('引擎：真实 workerTickSink 快速开关总开关 OFF->ON 多次无并发写库错误', async t => {
  const { tickFile, engine, state, start, close } = recordingEngine(t, T0, (file, handlers, getNow) => workerTickSink(file, handlers, getNow));
  await start();
  for (let i = 0; i < 3; i++) {
    state.clock += 1_000;
    const off = await engine.views.recording({ enabled: false });
    const on = await engine.views.recording({ enabled: true });
    assert.deepEqual([off.on, on.on, on.error], [false, true, null]);
  }
  await engine.views.recording({ enabled: false });
  close();
  await new Promise(resolve => setTimeout(resolve, 50));
  const reader = openTickReader(tickFile);
  reader.close();
  assert.deepEqual(state.logs.filter(line => line.includes('逐笔录制')), []);
});

test('引擎：按币种名单录制与配对启用无关，名单从启用配对迁移一次，Lighter 盘口名额实盘优先', async t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  store.setState(SETTINGS_KEY, { revision: 3, global: { ...DEFAULT_GLOBAL }, symbols: { [LIVE_BTC]: { ...DEFAULT_SYMBOL, enabled: true } }, confirmed: [], combos: ['rh|lighter'], pairs: [] }, T0);
  const extras = Array.from({ length: 11 }, (_, index) => `S${String(index + 1).padStart(2, '0')}`);
  const markets = [MARKET, ...extras.map((symbol, index) => ({ ...MARKET, symbol, market_id: index + 2 }))];
  const clock = { now: T0 }, sockets = new Map<string, FakeSocket>();
  const engine = createVarLighterEngine({ store, tickStoreFile: tickFile, now: () => clock.now,
    fetchImpl: async () => Response.json({ code: 200, order_book_details: markets }),
    connect: url => { const socket = new FakeSocket(); sockets.set(venueOf(url), socket); return socket; } });
  let closed = false;
  closing(() => { if (!closed) engine.close(); });
  engine.startStreams();
  for (const socket of sockets.values()) socket.open();
  for (const venue of ['rh', 'lighter'] as const) await engine.refreshCatalog(new AbortController().signal, venue);
  for (const socket of sockets.values()) socket.push(stats(100, 'subscribed'));
  const record = () => engine.views.state().sources.record!;
  assert.deepEqual(record().settings?.symbols, ['BTC'], '升级后沿用启用配对的币种');
  assert.deepEqual(record().symbols, [{ symbol: 'BTC', legs: [{ venue: 'rh', mode: 'tick' }, { venue: 'lighter', mode: 'tick' }] }]);

  // 从没启用过配对的币种：加入名单即开始录。实盘的 BTC 先占一个盘口名额，名单里靠前的 9 个用剩下的，其余按全市场行情录。
  const added = await engine.views.recording({ symbols: Object.fromEntries(extras.map(symbol => [symbol, true])) });
  assert.deepEqual(added.settings?.symbols, ['BTC', ...extras]);
  assert.deepEqual(added.venueLegs, { var: 0, rh: 12, lighter: 12, entropy: 0, xyz: 0 });
  assert.deepEqual(added.symbols!.map(row => row.legs.find(leg => leg.venue === 'rh')?.mode), [...Array<string>(10).fill('tick'), 'stats', 'stats']);
  const booked = (venue: string) => sockets.get(venue)!.sent.filter(message => message.type === 'subscribe' && String(message.channel).startsWith('order_book/')).map(message => message.channel);
  assert.deepEqual(booked('rh'), Array.from({ length: 10 }, (_, index) => `order_book/${index + 1}`));
  clock.now = T0 + 1_000;
  sockets.get('rh')!.push({ type: 'update/market_stats', channel: 'market_stats:all', market_stats: { 11: { market_id: 11, best_bid_price: '49.99', best_ask_price: '50.01', mark_price: '50' } } });

  // 反过来：BTC 配对仍然启用，移出名单后不再录。
  sockets.get('rh')!.push(bookOf(100));
  const removed = await engine.views.recording({ symbols: { BTC: false } });
  assert.deepEqual(removed.settings?.symbols, extras);
  assert.deepEqual(removed.symbols!.map(row => row.legs.find(leg => leg.venue === 'rh')?.mode), [...Array<string>(9).fill('tick'), 'stats', 'stats'], '实盘的 BTC 仍占着它的名额');
  assert.deepEqual(store.state<{ symbols: string[] }>(RECORD_SETTINGS_KEY)?.symbols, extras);
  clock.now = T0 + 2_000;
  sockets.get('rh')!.push(bookOf(101));
  const invalid = (error: { status?: number; code?: string }) => error.status === 400 && error.code === 'invalid_params';
  await assert.rejects(() => engine.views.recording({ symbols: { 'bad symbol': true } }), invalid);
  await assert.rejects(() => engine.views.recording({ symbols: ['BTC'] }), invalid);
  engine.close(); closed = true;

  const reader = openTickReader(tickFile);
  try {
    assert.ok(reader.ticksAfter('rh:S10', 0, 10).some(row => Math.floor(row.k / TICK_SEQ) === T0 + 1_000 && row.bid === 49.99), '没启用配对的币种录到了一档');
    const btcRows = reader.ticksAfter('rh:BTC', 0, 50);
    assert.ok(btcRows.length > 0 && btcRows.every(row => Math.floor(row.k / TICK_SEQ) < T0 + 2_000), '移出前录到过，移出名单后启用中的配对也不录');
  } finally { reader.close(); }
});

test('双场所满额录制：启用实盘、持仓保留名额、平仓释放、停录复录的订阅与旧游标', async t => {
  const extras = Array.from({ length: MAX_DEPTH_MARKETS }, (_, i) => ({ ...MARKET, symbol: `R${i + 1}`, market_id: i + 2 }));
  const last = extras.at(-1)!;
  const h = recordingEngine(t, T0, undefined, [MARKET, ...extras]);
  const venues = ['rh', 'lighter'] as const;
  await h.start();
  const setEnabled = (enabled: boolean) => h.engine.views.settings({ revision: h.engine.views.state().settings.revision, symbols: { [LIVE_BTC]: { enabled } } });
  setEnabled(false);
  await h.engine.views.recording({ symbols: { BTC: false, ...Object.fromEntries(extras.map(m => [m.symbol, true])) } });
  const orders = (venue: string) => h.sockets.get(venue)!.sent.filter(m => String(m.channel).startsWith('order_book/'));
  const mode = () => h.engine.views.state().sources.record!.symbols!.find(row => row.symbol === last.symbol)?.legs.map(l => l.mode);
  const depths = () => h.engine.views.state().sources.venues.filter(v => v.venue === 'rh' || v.venue === 'lighter').map(v => v.depth.map(d => d.marketId));
  const pushBooks = (mid: number) => {
    for (const v of venues) h.sockets.get(v)!.push({ ...bookOf(mid), channel: `order_book:${last.market_id}` });
  };
  for (const v of venues) h.sockets.get(v)!.push({ type: 'update/market_stats', channel: 'market_stats:all', market_stats: {
    [last.market_id]: { market_id: last.market_id, best_bid_price: '95', best_ask_price: '96', mark_price: '95.5' },
  } });
  h.state.clock++; pushBooks(100);
  assert.deepEqual(mode(), ['tick', 'tick']);
  assert.deepEqual(depths(), [[], []]);

  let stopped = false, wake!: () => void;
  const paused = new Promise<void>(resolve => { wake = resolve; });
  const loop = h.engine.loop({ stopped: () => stopped, pause: () => paused });
  const reader = openTickReader(h.tickFile);
  try {
    const cursors = venues.map(v => reader.ticksAfter(`${v}:${last.symbol}`, 0, 10).at(-1)!);
    assert.deepEqual(cursors.map(r => r.bid), [99.99, 99.99]);
    const offsets = venues.map(v => orders(v).length);
    h.state.clock += 100;
    setEnabled(true); setEnabled(true);
    assert.deepEqual(mode(), ['stats', 'stats']);
    assert.deepEqual(depths(), [[1], [1]]);
    for (const [i, v] of venues.entries()) assert.deepEqual(orders(v).slice(offsets[i]).map(m => [m.type, m.channel]),
      [['unsubscribe', `order_book/${last.market_id}`], ['subscribe', 'order_book/1']]);

    // 实盘替身成交后撤掉策略启用：持仓仍占两边名额，直到正式平仓完成。
    await h.engine.refreshAccounts(() => AbortSignal.timeout(1_000));
    h.state.clock = T0 + 6_000;
    h.sockets.get('lighter')!.push(bookOf(100)); h.sockets.get('rh')!.push(bookOf(101.02));
    await h.engine.live()!.idle();
    const position = h.engine.live()!.active()[0]!;
    assert.equal(position.state, 'open');
    setEnabled(false);
    assert.deepEqual(mode(), ['stats', 'stats']);
    assert.deepEqual(depths(), [[1], [1]]);
    h.engine.views.liveClose({ id: position.id });
    await h.engine.live()!.idle();
    assert.equal(h.engine.live()!.active().length, 0);
    assert.deepEqual(mode(), ['tick', 'tick']);
    assert.deepEqual(depths(), [[], []]);
    h.state.clock++; pushBooks(101);

    await h.engine.views.recording({ enabled: false });
    assert.equal(h.engine.views.state().sources.record!.on, false);
    h.state.clock -= 2;
    pushBooks(105);
    await h.engine.views.recording({ enabled: true });
    h.state.clock++; pushBooks(102);
    await h.engine.views.recording({ enabled: false });
    for (const [i, v] of venues.entries()) {
      const rows = reader.ticksAfter(`${v}:${last.symbol}`, cursors[i].k, 30);
      assert.deepEqual(rows.map(r => r.bid), [null, 95, null, 100.99, null, 101.99], `${v} 的退订同步慢价、恢复与重开首价均在断点之后`);
      assert.ok(rows.every((r, j) => r.k > (j ? rows[j - 1].k : cursors[i].k)));
      const active = new Set<string>();
      for (const m of orders(v)) {
        if (m.type === 'subscribe') { assert.ok(!active.has(String(m.channel))); active.add(String(m.channel)); }
        else assert.ok(active.delete(String(m.channel)));
        assert.ok(active.size <= MAX_DEPTH_MARKETS);
      }
      assert.equal(active.size, 0);
    }
  } finally { reader.close(); stopped = true; wake(); await loop; }
});

test('引擎：分场所开关控制单腿与信号过滤', async t => {
  const { tickFile, engine, sockets, state, start, close } = recordingEngine(t);
  await start();
  // 先关 RH、留 Lighter：信号仍记（因为另一条腿仍在录），但 RH 逐笔停录、Lighter 继续。
  const partial = await engine.views.recording({ venues: { rh: false } });
  assert.deepEqual(partial.venueLegs, { var: 0, rh: 0, lighter: 1, entropy: 0, xyz: 0 });
  state.clock = T0 + 1_000;
  sockets.get('rh')!.push(bookOf(102));
  sockets.get('lighter')!.push(bookOf(99.5));
  state.clock = T0 + 5_000;
  engine.sampleLive();
  assert.equal(engine.views.signals(null, null, null).rows.length, 0, '尚未 flush 到库');

  // 再关 Lighter：两腿都关时，信号也不再记录。
  await engine.views.recording({ venues: { lighter: false } });
  state.clock = T0 + 10_000;
  sockets.get('rh')!.push(bookOf(103));
  engine.sampleLive();
  // 重开 RH，记入恢复后的新报价。
  await engine.views.recording({ venues: { rh: true } });
  state.clock = T0 + 11_000;
  sockets.get('rh')!.push(bookOf(100.5));
  close();

  const reader = openTickReader(tickFile);
  try {
    const rhTimes = reader.ticksAfter('rh:BTC', 0, 100).map(r => Math.floor(r.k / TICK_SEQ));
    const lighterTimes = reader.ticksAfter('lighter:BTC', 0, 100).map(r => Math.floor(r.k / TICK_SEQ));
    assert.equal(rhTimes.includes(T0 + 1_000), false, 'RH 关闭期间一档不录');
    assert.ok(lighterTimes.includes(T0 + 1_000), 'Lighter 打开期间正常录');
    assert.ok(rhTimes.includes(T0 + 11_000), 'RH 重开后恢复');
    const sigs = reader.signalsAfter(null, 0, 20);
    assert.deepEqual(sigs.map(s => s.t), [T0 + 1_000, T0 + 5_000], '推送与采样在单腿开启时记信号，两腿全关后不再记信号');
  } finally { reader.close(); }
});

test('Var 游标查询失败可重试，查询期间重开场所须等本次订阅的新报价', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const quote = { at: T0 + 1, bid0: 99, ask0: 101, bid1k: 98, ask1k: 102, bid100k: null, ask100k: null };
  const listing = { ticker: 'BTC', name: 'Bitcoin', mark: 100, quote, fundingRate: null, fundingIntervalS: null };
  const [rh] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('var|rh', [varMarket(listing)], [lighterMarket('rh', rh)]);
  let reads = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const now = () => T0 + VAR_POLL_MS;
  const recording = createDexRecording({
    store, sink: handlers => ({
      ...directTickSink(file, handlers, now),
      async varCursors() { if (++reads === 1) throw new Error('busy'); await gate; return new Map([['BTC', T0]]); },
    }),
    activeKeys: () => [pair.key], pairOf: () => pair, pairs: () => [pair], streamOf: () => null,
    marketOf: (venue, symbol) => [pair.a, pair.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
    now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
  });
  closing(() => { void recording.close(); });
  recording.syncLegs();
  const listings = new Map([['BTC', listing]]);
  await recording.varQuotes(new Map(), listings);
  assert.equal(recording.view().pending, 0, '未取得旧水位时跳过报价');
  const pending = recording.varQuotes(new Map(), listings);
  await recording.update({ venues: { var: false } });
  await recording.update({ venues: { var: true } });
  release();
  await pending;
  assert.equal(recording.view().pending, 0, '旧订阅的迟到数据不能进入新订阅');
  await recording.varQuotes(new Map(), listings);
  await recording.varQuotes(new Map(), listings);
  assert.equal(reads, 2, '水位恢复后复用内存值');
  await recording.close();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(reader.ticksAfter('var:BTC', 0, 10).map(row => [row.k, row.bid]), [[k(quote.at), null], [k(quote.at, 1), 99]]);
});

test('引擎重启续录 Var 时忽略旧库游标之前的报价，增量拉取从断点和新价继续', async t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite');
  const start = Date.now() - 30_000, leg = 'var:BTC', pair = 'var:BTC|rh:BTC', cursor = k(start, 1);
  const old = openTickStore(tickFile);
  old.appendTicks([[leg, k(start), null, null], [leg, cursor, 99, 101]]);
  old.close();
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  store.setState(SETTINGS_KEY, { revision: 1, global: DEFAULT_GLOBAL, symbols: { [pair]: { ...DEFAULT_SYMBOL, enabled: true } },
    confirmed: [], combos: ['var|rh'], pairs: [] }, start);
  store.setState(RECORD_SETTINGS_KEY, { venues: { binance: false } }, start);
  let quoteAt = start - 10_000, now = start + 1_000;
  const engine = createVarLighterEngine({
    store, tickStoreFile: tickFile, tickSink: workerTickSink, now: () => now, connect: () => new FakeSocket(),
    fetchImpl: async url => url === VARIATIONAL_STATS
      ? Response.json({ listings: [{ ticker: 'BTC', name: 'Bitcoin', mark_price: '100', quotes: {
        updated_at: new Date(quoteAt).toISOString(), base: { bid: '100', ask: '102' }, size_1k: { bid: '99', ask: '103' },
      } }] })
      : Response.json({ code: 200, order_book_details: [MARKET] }),
  });
  closing(() => engine.close());
  const signal = new AbortController().signal;
  await engine.refreshCatalog(signal, 'rh');
  const lock = new DatabaseSync(tickFile);
  let polling: Promise<void>;
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    const clock = performance.now();
    polling = engine.pollVar(signal);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(performance.now() - clock < 1_500, '录制库锁不占用 DEX 主线程等待 SQLite 的两秒忙超时');
    assert.equal(engine.views.state().sources.var.poll?.listings, 1, '等待录制游标时行情采样已完成');
  } finally { lock.close(); }
  await polling;
  now += VAR_POLL_MS;
  await engine.pollVar(signal); // 已解锁，首份公开报价仍落后于旧库。
  quoteAt = start;
  now += VAR_POLL_MS;
  await engine.pollVar(signal);
  quoteAt = now;
  now += VAR_POLL_MS;
  await engine.pollVar(signal);
  assert.equal((await engine.views.recording({ enabled: false })).dropped, 0);
  const resume = engine.views.ticks(pair, 'a', String(cursor), null).rows;
  assert.deepEqual(resume, [[quoteAt, null, null], [quoteAt, 100, 102]]);
  assert.deepEqual(engine.views.ticks(pair, 'a', null, null).rows, [[start, null, null], [start, 99, 101], ...resume]);
});

test('引擎：Var 轮询录制覆盖仅采集/逆序手动对/mismatch 排除、60s 不补假帧、token 询价优先与小量胜出、旧时间戳保护、断档及开关不重算丢弃', async t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const BTC_PAIR = 'var:BTC|rh:BTC', BTC_LIGHTER = 'var:BTC|lighter:BTC', ETH_OFF = 'var:ETH|rh:ETH', OPENAI_MIS = 'var:OPENAI|rh:OPENAI', SOL_REV = 'rh:SOL|var:SOL';
  store.setState(SETTINGS_KEY, {
    revision: 4,
    global: { ...DEFAULT_GLOBAL },
    combos: ['var|rh', 'var|lighter'],
    pairs: [{ a: { venue: 'rh', symbol: 'SOL' }, b: { venue: 'var', symbol: 'SOL' }, ratio: 1, kind: 'crypto', note: '逆序' }],
    confirmed: [],
    symbols: {
      [BTC_PAIR]: { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 500 },
      [BTC_LIGHTER]: { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 200 },
      [SOL_REV]: { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 1000 },
      [ETH_OFF]: { ...DEFAULT_SYMBOL, enabled: false },
      [OPENAI_MIS]: { ...DEFAULT_SYMBOL, enabled: true },
    },
  }, T0);

  const clock = { now: T0 };
  const token = fakeVariationalToken(T0 + 86_400_000, 'var-test');
  const tokenReplies = new Map<string, { bid: string; ask: string; mark: string; atOffsetMs: number }>();
  const tokenCalls: { underlying: string; qty: string }[] = [];
  let varFetchOk = true;
  let statsPayloads: { btcAt: number; btcBid: string; btcAsk: string; solAt: number; solBid: string; solAsk: string } = {
    btcAt: T0 - 5_000, btcBid: '99.90', btcAsk: '100.10',
    solAt: T0 - 5_000, solBid: '19.90', solAsk: '20.10',
  };
  let omitBtcQuote = false;
  const rhMarkets = [
    { ...MARKET, symbol: 'BTC', market_id: 1, mark_price: '100' },
    { ...MARKET, symbol: 'ETH', market_id: 2, mark_price: '50' },
    { ...MARKET, symbol: 'SOL', market_id: 3, mark_price: '20' },
    { ...MARKET, symbol: 'OPENAI', market_id: 4, mark_price: '500' },
  ];
  const quoter = createVarQuoter({
    source: () => ({ token, problem: '' }),
    now: () => clock.now,
    fetcher: (async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as { instrument: Record<string, unknown>; qty: string };
      const sym = String(req.instrument.underlying);
      tokenCalls.push({ underlying: sym, qty: req.qty });
      const reply = tokenReplies.get(`${sym}:${req.qty}`) ?? tokenReplies.get(sym);
      if (!reply) return new Response('no', { status: 404 });
      return Response.json({
        instrument: varInstrument('crypto', sym), qty: req.qty, bid: reply.bid, ask: reply.ask, mark_price: reply.mark,
        timestamp: new Date(clock.now + reply.atOffsetMs).toISOString(),
      });
    }) as typeof fetch,
  });
  const rhSocket = new FakeSocket(), lighterSocket = new FakeSocket();
  const engine = createVarLighterEngine({
    store, tickStoreFile: tickFile, now: () => clock.now, quoter,
    fetchImpl: async (url: string) => {
      if (url === VARIATIONAL_STATS) {
        if (!varFetchOk) return new Response('down', { status: 503 });
        const btc1k = { bid: String(Number(statsPayloads.btcBid) - 0.1), ask: String(Number(statsPayloads.btcAsk) + 0.1) };
        const sol1k = { bid: String(Number(statsPayloads.solBid) - 0.1), ask: String(Number(statsPayloads.solAsk) + 0.1) };
        return Response.json({ listings: [
          { ticker: 'BTC', name: 'BTC', mark_price: '100', funding_rate: '0', funding_interval_s: 3600,
            ...(omitBtcQuote ? {} : { quotes: { updated_at: new Date(statsPayloads.btcAt).toISOString(), base: { bid: statsPayloads.btcBid, ask: statsPayloads.btcAsk }, size_1k: btc1k } }) },
          { ticker: 'ETH', name: 'ETH', mark_price: '50', funding_rate: '0', funding_interval_s: 3600,
            quotes: { updated_at: new Date(clock.now - 1_000).toISOString(), base: { bid: '49.90', ask: '50.10' }, size_1k: { bid: '49.80', ask: '50.20' } } },
          { ticker: 'SOL', name: 'SOL', mark_price: '20', funding_rate: '0', funding_interval_s: 3600,
            quotes: { updated_at: new Date(statsPayloads.solAt).toISOString(), base: { bid: statsPayloads.solBid, ask: statsPayloads.solAsk }, size_1k: sol1k } },
          { ticker: 'OPENAI', name: 'OPENAI', mark_price: '100', funding_rate: '0', funding_interval_s: 3600,
            quotes: { updated_at: new Date(clock.now - 1_000).toISOString(), base: { bid: '99.90', ask: '100.10' }, size_1k: { bid: '99.80', ask: '100.20' } } },
        ] });
      }
      return Response.json({ code: 200, order_book_details: rhMarkets });
    },
    connect: url => url.includes('mainnet') ? lighterSocket : rhSocket,
  });
  let closed = false;
  closing(() => { if (!closed) engine.close(); });

  engine.startStreams();
  rhSocket.open();
  lighterSocket.open();
  await engine.refreshCatalog(new AbortController().signal, 'rh');
  await engine.refreshCatalog(new AbortController().signal, 'lighter');

  // 1) 同代码 BTC 有多个启用配对（qty=5 与 qty=2）时，最贴近一档的最小 qty 询价优先；SOL 用公开报价（未配置 tokenReplies）。
  tokenReplies.set('BTC:5', { bid: '99.90', ask: '100.10', mark: '100', atOffsetMs: -800 });
  tokenReplies.set('BTC:2', { bid: '99.96', ask: '100.04', mark: '100', atOffsetMs: -500 });
  await engine.pollVar(new AbortController().signal);
  assert.ok(tokenCalls.some(c => c.underlying === 'BTC' && c.qty === '2') && tokenCalls.some(c => c.underlying === 'BTC' && c.qty === '5'));
  assert.deepEqual(engine.views.state().sources.record?.venueLegs, { var: 3, rh: 3, lighter: 3, entropy: 0, xyz: 0 }, '名单从启用配对的键迁移（目录还没取到，BTC、OPENAI、SOL），每个币种在上架它的场所各录一条腿；没启用的 ETH 不在名单里');

  // 加一个 200 美元名义（qty=2）配对验证最小 qty 优先：使用自定义手动配对 BTC/rh。
  // 下一步先测试公开回退时时间戳不倒退（token 失效且 quote.at <= token.at 时跳过）。
  tokenReplies.clear();
  clock.now += VAR_POLL_MS;
  statsPayloads = {
    btcAt: T0 - 10_000, btcBid: '99.50', btcAsk: '100.50', // 比刚才 token.at = T0 - 500 更旧，不应覆盖
    solAt: T0 + VAR_POLL_MS - 1_000, solBid: '20.00', solAsk: '20.20',
  };
  await engine.pollVar(new AbortController().signal);

  // 公开 quote 更新为更新的时间戳，并推进 Var 轮询失败 > 3 * VAR_POLL_MS：先记一次 gap，再失联时不重复提前 varRecordedAt 导致丢失首个恢复报价。
  clock.now += VAR_POLL_MS;
  statsPayloads.btcAt = clock.now - 2_000; statsPayloads.btcBid = '100.10'; statsPayloads.btcAsk = '100.30';
  await engine.pollVar(new AbortController().signal);

  varFetchOk = false;
  clock.now += 4 * VAR_POLL_MS;
  await engine.pollVar(new AbortController().signal); // writes gap at clock.now
  const gapAt = clock.now;
  clock.now += 4 * VAR_POLL_MS;
  await engine.pollVar(new AbortController().signal); // state.bid 已是 null，不得再写 gap 也不会伪造 varRecordedAt

  // 恢复后给出比第一次 gap 晚、但比第二次假想时间早的合法报价：仍能录下！
  varFetchOk = true;
  statsPayloads.btcAt = gapAt + 5_000; statsPayloads.btcBid = '101.00'; statsPayloads.btcAsk = '101.20';
  clock.now += 10_000;
  await engine.pollVar(new AbortController().signal);

  // 跟上一轮最新报价，再模拟单轮缺失 quote（<= 3 * VAR_POLL_MS）：走 markGap，下一条报价前自动补断点。
  clock.now += VAR_POLL_MS;
  const freshAt = clock.now - 1_000;
  statsPayloads.btcAt = freshAt; statsPayloads.btcBid = '101.50'; statsPayloads.btcAsk = '101.70';
  await engine.pollVar(new AbortController().signal);

  omitBtcQuote = true;
  clock.now += VAR_POLL_MS;
  await engine.pollVar(new AbortController().signal);

  omitBtcQuote = false;
  clock.now += VAR_POLL_MS;
  const afterMarkGapAt = clock.now - 500;
  statsPayloads.btcAt = afterMarkGapAt; statsPayloads.btcBid = '101.80'; statsPayloads.btcAsk = '102.00';
  await engine.pollVar(new AbortController().signal);

  // 关闭并重开 venues.var：旧 quote.at 跳过不触发主键冲突，新 quote.at 前带断点正常写入。
  await engine.views.recording({ venues: { var: false } });
  await engine.views.recording({ venues: { var: true } });
  clock.now += 5_000;
  await engine.pollVar(new AbortController().signal);
  clock.now += VAR_POLL_MS;
  const afterToggleAt = clock.now - 1_000;
  statsPayloads.btcAt = afterToggleAt; statsPayloads.btcBid = '102.00'; statsPayloads.btcAsk = '102.20';
  await engine.pollVar(new AbortController().signal);

  const beforeCloseStats = engine.views.state().sources.record!;
  assert.equal(beforeCloseStats.dropped, 0, 'Var 重复开关与回退不触发丢弃/主键冲突');
  await engine.views.recording({ enabled: false });
  const btcView = engine.views.ticks(BTC_PAIR, 'a', null, null);
  assert.equal(btcView.leg, 'var:BTC');
  assert.equal(btcView.rows.length, 10);
  engine.close(); closed = true;

  const reader = openTickReader(tickFile);
  try {
    const btcRows = reader.ticksAfter('var:BTC', 0, 100).map(r => [Math.floor(r.k / TICK_SEQ), round(r.bid), round(r.ask)]);
    assert.deepEqual(btcRows, [
      [T0 - 500, null, null],
      [T0 - 500, 99.96, 100.04],
      [T0 + 2 * VAR_POLL_MS - 2_000, 100.1, 100.3],
      [gapAt, null, null],
      [gapAt + 5_000, 101, 101.2],
      [freshAt, 101.5, 101.7],
      [afterMarkGapAt, null, null],
      [afterMarkGapAt, 101.8, 102],
      [afterToggleAt, null, null],
      [afterToggleAt, 102, 102.2],
    ]);
    assert.ok(reader.ticksAfter('var:SOL', 0, 20).length >= 2, '逆序手动对里的 Var 腿照样按轮询时刻写入');
    assert.deepEqual(reader.ticksAfter('var:ETH', 0, 20), [], '未启用配对的 Var 腿不录');
    assert.ok(reader.ticksAfter('var:OPENAI', 0, 20).length >= 2, '规格不一致是配对层面的判定：迁移时目录还没取到，OPENAI 按配对键进了名单，Var 上照常按币种录');
  } finally { reader.close(); }
});

test('tickStore：旧 4 列库自动兼容迁移、旧版本写入兼容与断点/无效挂单量归零规范', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { dir, closing } = tempDir(t), legacyFile = path.join(dir, 'legacy-ticks.sqlite');
  const raw = new DatabaseSync(legacyFile);
  raw.exec(`
    CREATE TABLE legs (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
    CREATE TABLE ticks (leg INTEGER NOT NULL, k INTEGER NOT NULL, bid REAL, ask REAL, PRIMARY KEY (leg, k)) WITHOUT ROWID;
    CREATE TABLE signals (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
      deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL);
    INSERT INTO legs (id, key) VALUES (1, 'binance:NVDAUSDT'), (2, 'rh:NVDA');
    INSERT INTO ticks (leg, k, bid, ask) VALUES (1, ${k(T0)}, 180.1, 180.2), (2, ${k(T0)}, 180.0, 180.3);
  `);
  raw.close();

  // 未迁移前只读打开旧库（保留实例跨越原位迁移）：迁移前返回 null，后台迁移并写入 6 元组后同一个只读实例无需重开即可读出真实挂单量。
  const longLivedReader = openTickReader(legacyFile);
  closing(() => longLivedReader.close());
  assert.deepEqual(longLivedReader.ticksAfter('binance:NVDAUSDT', 0, 10), [{ k: k(T0), bid: 180.1, ask: 180.2, bidQty: null, askQty: null }]);

  // 新版 store 打开旧库：就地 ALTER TABLE 补列并保留历史行，可继续写 6 元组（含 0 与断点归 null、负数/NaN 忽略）。
  const store = openTickStore(legacyFile);
  closing(() => store.close());
  assert.equal(store.appendTicks([
    ['binance:NVDAUSDT', k(T0 + 1), 180.15, 180.25, 12.5, 0],
    ['binance:NVDAUSDT', k(T0 + 2), null, null, 8, 9],
    ['binance:NVDAUSDT', k(T0 + 3), 180.2, 180.3, -1, Number.NaN],
  ]), 3);
  assert.deepEqual(longLivedReader.ticksAfter('binance:NVDAUSDT', k(T0), 10), [
    { k: k(T0 + 1), bid: 180.15, ask: 180.25, bidQty: 12.5, askQty: 0 },
    { k: k(T0 + 2), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(T0 + 3), bid: 180.2, ask: 180.3, bidQty: null, askQty: null },
  ], '长缓存只读端在写端迁移后自动切换到 5 列查询');

  // 模拟回退到 v0.173.0：仅插入 (leg, k, bid, ask) 四列仍可成功。
  const compatDb = new DatabaseSync(legacyFile);
  try {
    compatDb.prepare('INSERT OR IGNORE INTO ticks (leg, k, bid, ask) VALUES (?, ?, ?, ?)').run(1, k(T0 + 4), 180.22, 180.32);
  } finally { compatDb.close(); }

  const postReader = openTickReader(legacyFile);
  closing(() => postReader.close());
  assert.deepEqual(postReader.ticksAfter('binance:NVDAUSDT', 0, 10), [
    { k: k(T0), bid: 180.1, ask: 180.2, bidQty: null, askQty: null },
    { k: k(T0 + 1), bid: 180.15, ask: 180.25, bidQty: 12.5, askQty: 0 },
    { k: k(T0 + 2), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(T0 + 3), bid: 180.2, ask: 180.3, bidQty: null, askQty: null },
    { k: k(T0 + 4), bid: 180.22, ask: 180.32, bidQty: null, askQty: null },
  ]);
  assert.deepEqual(postReader.ticksAfter('rh:NVDA', 0, 10), [{ k: k(T0), bid: 180, ask: 180.3, bidQty: null, askQty: null }]);
});

test('交易所时间：6 列旧库原位加列，长期只读连接自动切换，回退的旧写入语句照常可写；只读视图有来源时间的页给 6 列', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  // v0.186.3 的表结构：有挂单量两列，没有 src_ms。
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE legs (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
    CREATE TABLE ticks (leg INTEGER NOT NULL, k INTEGER NOT NULL, bid REAL, ask REAL, bid_qty REAL, ask_qty REAL, PRIMARY KEY (leg, k)) WITHOUT ROWID;
    CREATE TABLE signals (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
      deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL);
    INSERT INTO legs (id, key) VALUES (1, 'rh:BTC'), (2, 'lighter:BTC');
    INSERT INTO ticks (leg, k, bid, ask, bid_qty, ask_qty) VALUES (1, ${k(T0)}, 100, 100.02, NULL, NULL), (2, ${k(T0)}, 99.99, 100.01, 3, 4);
  `);
  raw.close();
  const longLived = openTickReader(file);
  closing(() => longLived.close());
  assert.deepEqual(longLived.ticksAfter('rh:BTC', 0, 10), [{ k: k(T0), bid: 100, ask: 100.02, bidQty: null, askQty: null }], '迁移前按没有来源时间读');

  const store = openTickStore(file);
  assert.equal(store.appendTicks([
    ['rh:BTC', k(T0 + 1), 100.01, 100.03, null, null, T0 - 79],
    ['rh:BTC', k(T0 + 2), null, null, null, null, T0], // 断点不带来源时间
    ['rh:BTC', k(T0 + 3), 100.02, 100.04, 5, 6, 1.5], // 不是正整数的不记
    ['rh:BTC', k(T0 + 4), 100.03, 100.05, null, null, -1],
    ['rh:BTC', k(T0 + 5), 100.04, 100.06],
  ]), 5);
  const expected = [
    { k: k(T0 + 1), bid: 100.01, ask: 100.03, bidQty: null, askQty: null, src: T0 - 79 },
    { k: k(T0 + 2), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(T0 + 3), bid: 100.02, ask: 100.04, bidQty: 5, askQty: 6 },
    { k: k(T0 + 4), bid: 100.03, ask: 100.05, bidQty: null, askQty: null },
    { k: k(T0 + 5), bid: 100.04, ask: 100.06, bidQty: null, askQty: null },
  ];
  assert.deepEqual(longLived.ticksAfter('rh:BTC', k(T0), 10), expected, '写入端迁移后同一个只读连接读出来源时间');
  assert.deepEqual(longLived.ticksAfter('lighter:BTC', 0, 10), [{ k: k(T0), bid: 99.99, ask: 100.01, bidQty: 3, askQty: 4 }], '升级前的行保持没有来源时间');
  store.close();
  // 再开一次不重复加列；回退到 v0.186.3 后的写入语句（显式六列）仍可写。
  openTickStore(file).close();
  const compat = new DatabaseSync(file);
  try { compat.prepare('INSERT OR IGNORE INTO ticks (leg, k, bid, ask, bid_qty, ask_qty) VALUES (?, ?, ?, ?, ?, ?)').run(1, k(T0 + 6), 100.05, 100.07, null, null); }
  finally { compat.close(); }
  assert.deepEqual(longLived.ticksAfter('rh:BTC', k(T0 + 5), 10), [{ k: k(T0 + 6), bid: 100.05, ask: 100.07, bidQty: null, askQty: null }]);

  const engine = createVarLighterEngine({ store: openVarLighterStore(path.join(dir, 'view.sqlite')), tickStoreFile: file, connect: () => new FakeSocket(), now: () => T0 + 10_000 });
  closing(() => engine.close());
  const page = engine.views.ticks(LIVE_BTC, 'a', null, null);
  assert.deepEqual([page.leg, page.columns], ['rh:BTC', ['t', 'bid', 'ask', 'bidQty', 'askQty', 'src']]);
  assert.deepEqual(page.rows, [
    [T0, 100, 100.02, null, null, null], [T0 + 1, 100.01, 100.03, null, null, T0 - 79], [T0 + 2, null, null, null, null, null],
    [T0 + 3, 100.02, 100.04, 5, 6, null], [T0 + 4, 100.03, 100.05, null, null, null], [T0 + 5, 100.04, 100.06, null, null, null], [T0 + 6, 100.05, 100.07, null, null, null],
  ]);
  assert.deepEqual(engine.views.ticks(LIVE_BTC, 'a', String(k(T0 + 4)), null).columns, ['t', 'bid', 'ask'], '一行来源时间都没有的页，列与原来相同');
  assert.deepEqual(engine.views.ticks(LIVE_BTC, 'b', null, null).columns, ['t', 'bid', 'ask', 'bidQty', 'askQty']);
});

test('交易所时间：录制器只给收到推送当时写下的行带来源时间，离谱的值、断点、每秒核对与关键帧都不带', () => {
  const sink = fakeSink(), recorder = createTickRecorder({ sink: sink.make });
  let top: TopQuote | null = { bid: 100, ask: 100.02 };
  recorder.setLegs(new Map([['entropy:NVDA', () => top], ['binance:NVDAUSDT', null]]));
  recorder.tick('entropy:NVDA', 100, 100.02, T0, null, null, T0 - 120);
  recorder.tick('entropy:NVDA', 100.01, 100.03, T0 + 5, null, null, T0 + 5 + TICK_SRC_MAX_SKEW_MS + 1); // 与本机时刻差得离谱
  recorder.tick('entropy:NVDA', 100.02, 100.04, T0 + 6, null, null, 1.5);
  recorder.tick('entropy:NVDA', 100.03, 100.05, T0 + 7, null, null, T0 + 7 - TICK_SRC_MAX_SKEW_MS);
  recorder.tick('binance:NVDAUSDT', 180.1, 180.2, T0 + 8, 12, 0, T0 + 3);
  recorder.tick('binance:NVDAUSDT', 180.2, 180.3, T0 + 9, 12, 7, 1); // 测试桩里的占位时间
  top = { bid: 100.5, ask: 100.6 };
  recorder.flush(T0 + 1_000);
  assert.deepEqual(sink.state.batches[0]!.ticks, [
    ['entropy:NVDA', k(T0), null, null],
    ['entropy:NVDA', k(T0, 1), 100, 100.02, null, null, T0 - 120],
    ['entropy:NVDA', k(T0 + 5), 100.01, 100.03],
    ['entropy:NVDA', k(T0 + 6), 100.02, 100.04],
    ['entropy:NVDA', k(T0 + 7), 100.03, 100.05, null, null, T0 + 7 - TICK_SRC_MAX_SKEW_MS],
    ['binance:NVDAUSDT', k(T0 + 8), null, null],
    ['binance:NVDAUSDT', k(T0 + 8, 1), 180.1, 180.2, 12, 0, T0 + 3],
    ['binance:NVDAUSDT', k(T0 + 9), 180.2, 180.3, 12, 7],
    ['entropy:NVDA', k(T0 + 1_000), 100.5, 100.6],
  ]);
  sink.ack(sink.state.batches[0]!);
  recorder.flush(T0 + 1_000 + TICK_KEYFRAME_MS);
  assert.deepEqual(sink.state.batches[1]!.ticks, [['entropy:NVDA', k(T0 + 1_000 + TICK_KEYFRAME_MS), 100.5, 100.6]], '关键帧不带来源时间');
});

test('交易所时间：Hyperliquid 的 bbo 与 l2Book 推送的区块时间只对应刚到的那个一档点，录制随行写下', async t => {
  let clock = T0;
  const sockets: FakeSocket[] = [], tops: number[] = [];
  const stream = new HyperliquidStream({ connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, now: () => clock, onTop: id => tops.push(id) });
  t.after(() => stream.close());
  stream.setMarkets(new Map([[0, 'io:NVDA'], [1, 'io:SNDK']]));
  stream.setDepthMarkets(new Map([[1, 'io:SNDK']]));
  stream.start();
  sockets[0]!.open();
  sockets[0]!.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: T0 - 140, bbo: [{ px: '180.00', sz: '5', n: 1 }, { px: '180.10', sz: '5', n: 1 }] } });
  const point = stream.topAt(0, clock)!;
  assert.deepEqual([point.at, point.bid, point.ask, 'src' in point, stream.topSource(0, clock), stream.topSource(0, clock - 1), stream.topSource(1, clock)],
    [T0, 180, 180.1, false, T0 - 140, null, null], '一档点的形状不变，区块时间另给');
  clock = T0 + 300;
  sockets[0]!.push({ channel: 'l2Book', data: { coin: 'io:SNDK', time: T0 + 210, levels: [[{ px: '99.9', sz: '10', n: 1 }], [{ px: '100.1', sz: '10', n: 1 }]] } });
  assert.equal(stream.topSource(1, clock), T0 + 210);
  clock = T0 + 600;
  sockets[0]!.push({ channel: 'bbo', data: { coin: 'io:NVDA', bbo: [{ px: '180.05', sz: '5', n: 1 }, { px: '180.15', sz: '5', n: 1 }] } });
  assert.deepEqual([stream.topAt(0, clock)?.bid, stream.topSource(0, clock), stream.topSource(0, T0)], [180.05, null, null], '没带时间的推送不沿用上一条的区块时间');
  clock = T0 + 900;
  sockets[0]!.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: '1795000000000', bbo: [{ px: '180.06', sz: '5', n: 1 }, { px: '180.16', sz: '5', n: 1 }] } });
  assert.equal(stream.topSource(0, clock), null, '不是数字的时间不记');
  clock = T0 + 1_200;
  sockets[0]!.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: T0 + 1_100, bbo: [{ px: '180.07', sz: '5', n: 1 }, { px: '180.17', sz: '5', n: 1 }] } });
  assert.equal(stream.topSource(0, clock), T0 + 1_100);
  sockets[0]!.onclose?.({});
  assert.equal(stream.topSource(0, clock), null, '断线清掉');
  assert.equal(tops.length, 5);

  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const [market] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('rh|lighter', [lighterMarket('rh', market)], [lighterMarket('lighter', market)]);
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, symbols: ['BTC'] }, T0);
  let now = T0;
  const recording = createDexRecording({
    store, sink: handlers => directTickSink(file, handlers, () => now),
    activeKeys: () => [pair.key], pairOf: key => key === pair.key ? pair : undefined, pairs: () => [pair],
    marketOf: (venue, symbol) => [pair.a, pair.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
    streamOf: venue => ({
      running: true, topAt: (_id, at) => ({ at, bid: 99, ask: 101, mark: null, index: null, funding: null }),
      ...(venue === 'rh' ? { topSource: (_id: number, at: number) => at - 80 } : {}),
    }),
    now: () => now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
  });
  recording.syncLegs();
  recording.onTop('rh', pair.a.market.id, now);
  recording.onTop('lighter', pair.b.market.id, now);
  now += 1_000;
  recording.flush();
  await recording.close();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10), [
    { k: k(T0), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(T0, 1), bid: 99, ask: 101, bidQty: null, askQty: null, src: T0 - 80 },
  ]);
  assert.deepEqual(reader.ticksAfter('lighter:BTC', 0, 10), [
    { k: k(T0), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(T0, 1), bid: 99, ask: 101, bidQty: null, askQty: null },
  ], '行情流没有来源时间的场所照旧');
});

test('交易所时间：真实 Hyperliquid 行情流经 onTop 到录制库，价变的推送带区块时间，同价盘口推送不产生新行', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const [market] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
  const [pair] = comboPairs('rh|lighter', [lighterMarket('rh', market)], [lighterMarket('lighter', market)]);
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, symbols: ['NVDA'] }, T0);
  let clock = T0;
  const sockets: FakeSocket[] = [];
  // 与引擎的 onTop 相同：收到通知时另取一次本机时刻交给录制。
  const stream: HyperliquidStream = new HyperliquidStream({ connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, now: () => clock,
    onTop: id => recording.onTop('entropy', id, clock) });
  t.after(() => stream.close());
  const recording = createDexRecording({
    store, sink: handlers => directTickSink(file, handlers, () => clock),
    activeKeys: () => [], pairOf: () => undefined, pairs: () => [],
    marketOf: (venue, symbol) => venue === 'entropy' && symbol === 'NVDA' ? { ...pair.a.market, id: 0 } : undefined,
    streamOf: venue => venue === 'entropy' ? stream : null,
    now: () => clock, varGapMs: 3 * VAR_POLL_MS, log: () => {},
  });
  stream.setMarkets(new Map([[0, 'io:NVDA']]));
  stream.setDepthMarkets(new Map([[0, 'io:NVDA']]));
  stream.start();
  sockets[0]!.open();
  recording.syncLegs();
  const book = (bid: string, ask: string, time: number) => ({ channel: 'l2Book', data: { coin: 'io:NVDA', time, levels: [[{ px: bid, sz: '10', n: 1 }], [{ px: ask, sz: '10', n: 1 }]] } });
  sockets[0]!.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: T0 - 90, bbo: [{ px: '180.00', sz: '5', n: 1 }, { px: '180.10', sz: '5', n: 1 }] } });
  clock = T0 + 200;
  sockets[0]!.push(book('180.00', '180.10', T0 + 150)); // 同价：不记点、不通知
  clock = T0 + 400;
  sockets[0]!.push(book('180.05', '180.15', T0 + 330));
  clock = T0 + 1_000;
  recording.flush();
  await recording.close();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(reader.ticksAfter('entropy:NVDA', 0, 10), [
    { k: k(T0), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(T0, 1), bid: 180, ask: 180.1, bidQty: null, askQty: null, src: T0 - 90 },
    { k: k(T0 + 400), bid: 180.05, ask: 180.15, bidQty: null, askQty: null, src: T0 + 330 },
  ]);
});

for (const [venue, coin] of [['entropy', 'io:NVDA'], ['xyz', 'xyz:NVDA']] as const) {
  test(`${venue} 录制：迟到的补盘口沿用期间独立推送的买卖档，完整推送后不产生旧价记录`, async t => {
    const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
    const store = openVarLighterStore(':memory:');
    closing(() => store.close());
    store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, symbols: ['NVDA'] }, T0);
    const [market] = parseHyperliquidMarkets([{ collateralToken: 0, universe: [{ name: coin, szDecimals: 2 }] }, [{}]], venue);
    let now = T0;
    const socket = new FakeSocket();
    const stream: HyperliquidStream = new HyperliquidStream({ venue, now: () => now, connect: () => socket, onTop: id => recording.onTop(venue, id, now) });
    const recording = createDexRecording({
      store, sink: handlers => directTickSink(file, handlers, () => now),
      activeKeys: () => [], pairOf: () => undefined, pairs: () => [],
      marketOf: (v, symbol) => v === venue && symbol === market.symbol ? market : undefined, streamOf: v => v === venue ? stream : null,
      now: () => now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
    });
    const request = () => {
      socket.sent.length = 0;
      socket.push({ channel: 'pong' }); stream.tick();
      const posts = socket.sent.filter(row => row.method === 'post');
      assert.deepEqual(posts.map(row => row.request), [{ type: 'info', payload: { type: 'l2Book', coin } }]);
      return posts[0]!.id;
    };
    const level = (px: number, sz: number) => ({ px: String(px), sz: String(sz) });
    const reply = (id: unknown, bid: number, ask: number) => socket.push({ channel: 'post', data: { id, response: { type: 'info', payload: {
      type: 'l2Book', data: { coin, time: now - 100, levels: [[level(bid, 1)], [level(ask, 2)]] },
    } } } });
    const quote = () => {
      const top = stream.topAt(market.id, now)!;
      return [top.at, top.bid, top.ask, top.bidSz, top.askSz, stream.topSource(market.id, top.at)];
    };
    try {
      stream.setMarkets(new Map([[market.id, coin]])); stream.setDepthMarkets(new Map([[market.id, coin]]));
      stream.start(); socket.open(); recording.syncLegs();
      const old = request();
      socket.push({ channel: 'bbo', data: { coin, time: T0 - 80, bbo: [level(110, 7), level(120, 8)] } }); // 请求和推送同毫秒
      now += 30; reply(old, 100, 130);
      assert.deepEqual(quote(), [T0, 110, 120, 7, 8, T0 - 80]);

      now = T0 + 61_000;
      const bidOnly = request();
      socket.push({ channel: 'bbo', data: { coin, bbo: [level(115, 11), null] } });
      now += 20; reply(bidOnly, 100, 122);
      assert.deepEqual(quote(), [now, 115, 122, 11, 2, null]);

      now = T0 + 122_000;
      const askOnly = request();
      socket.push({ channel: 'l2Book', data: { coin, levels: [[], [level(123, 9)]] } });
      now += 20; reply(askOnly, 112, 130);
      assert.deepEqual(quote(), [now, 112, 123, 1, 9, null]);
    } finally { await recording.close(); stream.close(); }
    const reader = openTickReader(file);
    closing(() => reader.close());
    assert.deepEqual(reader.ticksAfter(`${venue}:NVDA`, 0, 20).filter(row => row.bid !== null).map(row => [Math.floor(row.k / TICK_SEQ), row.bid, row.ask, row.src ?? null]),
      [[T0, 110, 120, T0 - 80], [T0 + 61_020, 115, 122, null], [T0 + 122_020, 112, 123, null]]);
  });
}

test('R3 P2-21：tick-store 分批 prune、query-worker 取消/排队超时不启僵尸任务、checkpoint-worker 超时终止与多实例排空', async () => {
  // 1) tick-store 分批清理严格遵守 batchSize 与 maxDeleted 上限
  const store = openTickStore(':memory:');
  try {
    const rows = Array.from({ length: 15 }, (_, i) => ['rh:BTC', k(T0 - 10 * DAY + i * 1_000), 100 + i, 101 + i] as [string, number, number, number]);
    store.appendTicks(rows);
    store.appendSignals(Array.from({ length: 5 }, (_, i) => signal(T0 - 10 * DAY + i * 1_000)));
    assert.ok(TICK_PRUNE_BATCH_SIZE >= 1_000);
    const firstPass = store.prune(T0, { batchSize: 4, maxDeleted: 7 });
    assert.equal(firstPass, 7, '受 maxDeleted=7 限制仅删 7 行');
    const restPass = store.prune(T0, { batchSize: 4 });
    assert.equal(restPass, 13, '剩余 13 行按 batchSize=4 全部删净');
  } finally {
    store.close();
  }

  // 2) createConcurrencyGate 支持 AbortSignal 与 queueTimeoutMs：被取消的排队者绝不启动 task()
  const gate = createConcurrencyGate(1, { queueTimeoutMs: 500 });
  let releaseHold!: () => void;
  const holding = gate(() => new Promise<string>(resolve => { releaseHold = () => resolve('held'); }));
  let abortedRan = false;
  let timedOutRan = false;
  const ac = new AbortController();
  const abortedP = gate(async () => { abortedRan = true; return 'bad'; }, { signal: ac.signal });
  const timedOutP = gate(async () => { timedOutRan = true; return 'bad'; }, { queueTimeoutMs: 25 });
  const survivorP = gate(async () => 'ok');
  ac.abort();
  await assert.rejects(abortedP, /取消/);
  await assert.rejects(timedOutP, /排队超时/);
  releaseHold();
  assert.equal(await holding, 'held');
  assert.equal(await survivorP, 'ok');
  assert.equal(abortedRan, false, '已取消的排队请求不得拉起僵尸任务');
  assert.equal(timedOutRan, false, '排队超时的请求不得拉起僵尸任务');

  // 3) checkpoint-worker：卡死检查点超时终止，且多引擎关一不杀另一引擎的在途检查点
  interface FakeCkptWorker extends CheckpointWorkerLike {
    terminated: boolean;
    pending: Array<{ id: number; file: string }>;
    reply(msg: { id: number; ok: true; result: { busy: number; log: number; checkpointed: number; sqliteMs: number } }): void;
  }
  const ckptWorkers: FakeCkptWorker[] = [];
  const client = createCheckpointWorkerClient({
    timeoutMs: 40,
    createWorker: () => {
      const ee = new EventEmitter();
      const w: FakeCkptWorker = {
        terminated: false,
        pending: [],
        on: ee.on.bind(ee),
        postMessage(msg: { id: number; file: string }) { w.pending.push(msg); },
        reply(msg) { ee.emit('message', msg); },
        ref() {},
        unref() {},
        async terminate() {
          w.terminated = true;
          queueMicrotask(() => ee.emit('exit', 0));
          return 0;
        },
      };
      ckptWorkers.push(w);
      return w;
    },
  });
  // (a) 卡死检查点超时终止 Worker
  await assert.rejects(client.checkpointFile('stuck.sqlite'), /检查点超时/);
  assert.equal(ckptWorkers[0]!.terminated, true);
  // (b) 引擎 B 在途检查点期间引擎 A 调 closeCheckpointWorker()：不中途强杀 B，待 B 完成后自动排空销毁
  const inFlightB = client.checkpointFile('engine-b.sqlite', 500);
  const wB = ckptWorkers[1]!;
  client.closeCheckpointWorker();
  assert.equal(wB.terminated, false, '仍有他引擎在途检查点时不得立刻强杀');
  const reqB = wB.pending[0]!;
  wB.reply({ id: reqB.id, ok: true, result: { busy: 0, log: 1, checkpointed: 1, sqliteMs: 1.2 } });
  const resB = await inFlightB;
  assert.equal(resB.checkpointed, 1);
  assert.equal(wB.terminated, true, '在途检查点排空后旧 Worker 应自动终止释放');
});

test('R3 P2-22（varquote）：并发 200 清除 pausedToken 使 usable 与 view().status 一致，5m 暂停期保留 error 且抗墙钟回拨', async () => {
  let wall = T0;
  let mono = 10_000;
  const tok = fakeVariationalToken(T0 + 86_400_000, 'concurrent');
  let releaseSecond!: (res: Response) => void;
  let reqIdx = 0;
  const quoter = createVarQuoter({
    source: () => ({ token: tok, problem: '' }),
    now: () => wall,
    monoNow: () => mono,
    fetcher: (async () => {
      reqIdx++;
      if (reqIdx === 1) return new Response('', { status: 403 });
      if (reqIdx === 2) return new Promise<Response>(resolve => { releaseSecond = resolve; });
      return new Response('', { status: 403 });
    }) as typeof fetch,
  });

  // 1) 并发两路：第 1 路 403 设 pausedToken，第 2 路在途 200 返回必须同时清除 pausedToken，保持 usable() 与 view().status 一致
  const p1 = quoter.quote('crypto', 'BTC', '1', AbortSignal.timeout(5000));
  const p2 = quoter.quote('crypto', 'ETH', '1', AbortSignal.timeout(5000));
  await assert.rejects(p1, /被拦截/);
  assert.deepEqual([quoter.usable(), quoter.view().status], [false, 'unavailable']);
  releaseSecond(Response.json({
    instrument: varInstrument('crypto', 'ETH'), qty: '1', bid: '3000', ask: '3001', mark_price: '3000.5',
    timestamp: new Date(wall - 100).toISOString(),
  }));
  await p2;
  assert.deepEqual([quoter.usable(), quoter.view().status], [true, 'ready'], '并发 200 成功后 usable 与 status 必须同时恢复一致');

  // 2) 再次 403 进入 5 分钟暂停：过 90s（TOKEN_ERROR_KEEP_MS）但仍在暂停期内，view().error 须继续保留；墙钟回拨不影响单调 5m 计时
  await assert.rejects(quoter.quote('crypto', 'BTC', '1', AbortSignal.timeout(5000)), /被拦截/);
  wall -= 60_000; // 墙钟回拨 1 分钟
  mono += TOKEN_ERROR_KEEP_MS + 10_000; // 单调前进 100s（> 90s 但 < 5m）
  assert.equal(quoter.usable(), false);
  assert.equal(quoter.view().status, 'unavailable');
  assert.match(quoter.view().error ?? '', /被拦截/, '被拦截暂停期内超过 90s 仍应展示阻塞原因');
  mono += TOKEN_BLOCK_PAUSE_MS - (TOKEN_ERROR_KEEP_MS + 10_000);
  assert.equal(quoter.usable(), true, '单调时钟满 5 分钟即结束暂停，不受墙钟回拨拉长');
});
