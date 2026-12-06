// 逐笔录制保留期设置（docs/dexspread.md 第 30.9 节）：上下界与旧设置兼容、写入端跟随已保存的保留期、缩短前的只读预览与确认绑定。
// 库是临时目录里的真实 SQLite，写入端用进程内写入或替身线程；不连任何外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Worker } from 'node:worker_threads';
import { routePage, type VarLighterViews } from '../src/dex/host.ts';
import { readTokenAllows } from '../src/read-token.ts';
import { VAR_POLL_MS } from '../src/varlighter/engine.ts';
import { VarLighterError } from '../src/varlighter/errors.ts';
import { comboPairs, lighterMarket, parseRhMarkets } from '../src/varlighter/model.ts';
import { DEFAULT_RECORD_SETTINGS, RECORD_SETTINGS_KEY, createTickRecorder, directTickSink, normalizeRecordSettings, readRecordSettings, recordRetentionDays, workerTickSink,
  type TickSink, type TickSinkHandlers } from '../src/varlighter/recorder.ts';
import { createDexRecording } from '../src/varlighter/recording.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { ParamsError } from '../src/varlighter/strategy.ts';
import { DAY_MS, TICK_RETENTION_DAYS, TICK_SEQ, createTickWriter, openTickReader, openTickStore, type SignalRow, type TickStorageStatus } from '../src/varlighter/tick-store.ts';
import type { TickWorkerRequest } from '../src/varlighter/tick-worker.ts';
import type { RecordRetentionPreview, RecordingView } from '../src/varlighter/views.ts';

const T0 = Date.parse('2026-11-23T15:00:00Z');
const k = (t: number, n = 0) => t * TICK_SEQ + n;
const MARKET = { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100' };
const signal = (t: number): SignalRow => ({ t, pair: 'rh:BTC|lighter:BTC', direction: 'short_a', outcome: 'blocked', reason: '替身', deviation: 1, baseline: 0, entryBps: 15, aBid: 99, aAsk: 101, bBid: 99, bAsk: 101 });

function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-tick-retention-')), closers: (() => void)[] = [];
  t.after(() => { for (const close of closers.reverse()) { try { close(); } catch { /* 已经关过 */ } } rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { dir, closing: (close: () => void) => { closers.push(close); } };
}
const [rhMarket] = parseRhMarkets({ code: 200, order_book_details: [MARKET] });
const [PAIR] = comboPairs('rh|lighter', [lighterMarket('rh', rhMarket)], [lighterMarket('lighter', rhMarket)]);
const baseOptions = (now: () => number) => ({
  activeKeys: () => [PAIR.key], pairOf: () => PAIR, pairs: () => [PAIR],
  marketOf: (venue: string, symbol: string) => [PAIR.a, PAIR.b].find(leg => leg.venue === venue && leg.symbol === symbol)?.market,
  streamOf: () => ({ running: true, topAt: (_id: number, at: number) => ({ at, bid: 99, ask: 101, mark: null, index: null, funding: null }) }),
  now, varGapMs: 3 * VAR_POLL_MS, log: () => {},
});
const code = (expected: string) => (error: unknown) => error instanceof VarLighterError && error.code === expected;

test('保留天数：只收 1–30 的整数，旧设置没有这一项时按 7 天，损坏的值回到默认', () => {
  for (const days of [1, 7, 30]) assert.equal(readRecordSettings({ retentionDays: days }).retentionDays, days);
  for (const bad of [0, 31, -1, 1.5, '7', null, Number.NaN, Infinity]) assert.throws(() => readRecordSettings({ retentionDays: bad }), ParamsError);
  assert.equal('retentionDays' in readRecordSettings({ enabled: false }), false, '没改过保留期的设置不凭空写入这一项');
  assert.equal(readRecordSettings({ enabled: false }, { ...DEFAULT_RECORD_SETTINGS, retentionDays: 3 }).retentionDays, 3, '改别的开关保留已保存的保留期');
  const legacy = normalizeRecordSettings({ enabled: true, venues: { var: false }, symbols: ['BTC'] });
  assert.equal('retentionDays' in legacy, false);
  assert.equal(recordRetentionDays(legacy), TICK_RETENTION_DAYS);
  assert.equal(normalizeRecordSettings({ retentionDays: 12 }).retentionDays, 12);
  const warns: string[] = [];
  const broken = normalizeRecordSettings({ retentionDays: 365, symbols: ['BTC'] }, line => warns.push(line));
  assert.deepEqual([recordRetentionDays(broken), broken.symbols, warns.length], [TICK_RETENTION_DAYS, ['BTC'], 1]);
});

test('写入端：改保留期后下一次维护按新值清理并回报，越界的值不接受', () => {
  const store = openTickStore(':memory:');
  try {
    const writer = createTickWriter(store, () => {});
    writer.write({ seq: 1, ticks: [['rh:BTC', k(T0 - 5 * DAY_MS), 1, 2], ['rh:BTC', k(T0 - DAY_MS), 1, 2]], signals: [signal(T0 - 5 * DAY_MS)] });
    assert.equal(writer.maintain(T0).retentionMs, 7 * DAY_MS);
    assert.deepEqual([writer.setRetentionMs(0), writer.setRetentionMs(31 * DAY_MS), writer.setRetentionMs(Number.NaN)], [false, false, false]);
    assert.equal(writer.maintain(T0).retentionMs, 7 * DAY_MS);
    assert.equal(writer.setRetentionMs(3 * DAY_MS), true);
    const report = writer.maintain(T0);
    assert.equal(report.retentionMs, 3 * DAY_MS);
    const again = writer.write({ seq: 2, ticks: [['rh:BTC', k(T0 - 5 * DAY_MS), 1, 2], ['rh:BTC', k(T0 - DAY_MS), 1, 2]], signals: [] });
    assert.equal(again.written, 1, '五天前的行已按三天清掉（能再写入），一天前的还在');
  } finally { store.close(); }
});

test('录制库预览：逐腿主键定位、按区间有上限计数，不改库', t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file);
  closing(() => store.close());
  store.appendTicks([['rh:BTC', k(T0 - 10 * DAY_MS), 1, 2], ['rh:BTC', k(T0 - 5 * DAY_MS), 1, 2], ['rh:BTC', k(T0 - 2 * DAY_MS), 1, 2], ['lighter:BTC', k(T0 - DAY_MS), 1, 2]]);
  store.appendSignals([signal(T0 - 6 * DAY_MS), signal(T0 - DAY_MS)]);
  const reader = openTickReader(file);
  closing(() => reader.close());
  const cutoff = T0 - 3 * DAY_MS;
  assert.deepEqual(reader.retentionScan(cutoff), { legs: 2, affectedLegs: 1, oldestAt: T0 - 10 * DAY_MS, ticks: 2, ticksCapped: false, signals: 1, signalsCapped: false });
  assert.deepEqual(reader.retentionScan(cutoff, 1), { legs: 2, affectedLegs: 1, oldestAt: T0 - 10 * DAY_MS, ticks: 1, ticksCapped: true, signals: 1, signalsCapped: false });
  assert.deepEqual(reader.retentionScan(T0 - 20 * DAY_MS), { legs: 2, affectedLegs: 0, oldestAt: null, ticks: 0, ticksCapped: false, signals: 0, signalsCapped: false });
  assert.equal(reader.ticksAfter('rh:BTC', 0, 10).length, 3);
});

test('缩短保留期：先预览，未确认或确认过期都不保存；确认后写入端按新值清理，延长不需要确认，重启后沿用', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const seed = openTickStore(file);
  seed.appendTicks([['rh:BTC', k(T0 - 10 * DAY_MS), 1, 2], ['rh:BTC', k(T0 - 5 * DAY_MS), 1, 2], ['rh:BTC', k(T0 - 2 * DAY_MS), 1, 2], ['lighter:BTC', k(T0 - DAY_MS), 1, 2]]);
  seed.appendSignals([signal(T0 - 6 * DAY_MS), signal(T0 - DAY_MS)]);
  seed.close();
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  closing(() => store.close());
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, symbols: ['BTC'] }, T0);
  const reader = openTickReader(file);
  closing(() => reader.close());
  let now = T0;
  const recording = createDexRecording({ ...baseOptions(() => now), store, sink: handlers => directTickSink(file, handlers, () => now), reader: () => reader });
  closing(() => { void recording.close(); });
  recording.syncLegs();
  assert.deepEqual([recording.view().policy?.retentionDays, recording.view().policy?.minRetentionDays, recording.view().policy?.maxRetentionDays], [7, 1, 30]);

  const preview = recording.retentionPreview({ retentionDays: 3 });
  assert.deepEqual(preview, {
    fromDays: 7, toDays: 3, shortens: true, at: T0, cutoffAt: T0 - 3 * DAY_MS, range: { from: T0 - 10 * DAY_MS, to: T0 - 3 * DAY_MS }, database: true,
    legs: { total: 2, affected: 1 }, ticks: { rows: 2, capped: false }, signals: { rows: 1, capped: false }, bytes: null, confirm: { from: 7, to: 3 },
  } satisfies RecordRetentionPreview);
  for (const bad of [{ retentionDays: 0 }, { retentionDays: 31 }, { retentionDays: 2.5 }, { retentionDays: 3, extra: 1 }, null]) {
    assert.throws(() => recording.retentionPreview(bad), code('invalid_params'));
  }

  // 未确认：拒绝，库里的设置与写入端都不变，旧数据还在。
  await assert.rejects(recording.update({ retentionDays: 3 }), code('retention_confirm_required'));
  await assert.rejects(recording.update({ retentionDays: 3, retentionConfirm: { from: 10, to: 3 } }), code('retention_confirm_stale'));
  await assert.rejects(recording.update({ retentionDays: 2, retentionConfirm: preview.confirm }), code('retention_confirm_stale'), '确认绑定预览时的目标值');
  await assert.rejects(recording.update({ retentionConfirm: preview.confirm }), code('invalid_params'));
  await assert.rejects(recording.update({ retentionDays: 3, retentionConfirm: { from: 7, to: 3, extra: 1 } }), code('invalid_params'));
  assert.equal(store.state<{ retentionDays?: number }>(RECORD_SETTINGS_KEY)?.retentionDays, undefined);
  assert.equal(recording.view().policy?.retentionDays, 7);
  now += 1_000; recording.onTop('rh', rhMarket.marketId, now); recording.flush();
  assert.equal(recording.view().storage?.retentionMs, 7 * DAY_MS);
  assert.equal(reader.ticksAfter('rh:BTC', 0, 10).filter(row => row.k < k(T0)).length, 2, '按 7 天清掉十天前的一行，五天和两天前的还在');

  const saved = await recording.update({ retentionDays: 3, retentionConfirm: preview.confirm });
  assert.deepEqual([saved.policy?.retentionDays, saved.settings?.retentionDays, store.state<{ retentionDays?: number }>(RECORD_SETTINGS_KEY)?.retentionDays], [3, 3, 3]);
  now += 1_000; recording.onTop('rh', rhMarket.marketId, now); recording.flush();
  assert.equal(recording.view().storage?.retentionMs, 3 * DAY_MS, '写入端回报已按新保留期清理');
  assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10).filter(row => row.k < k(T0)).map(row => Math.floor(row.k / TICK_SEQ)), [T0 - 2 * DAY_MS]);
  assert.deepEqual(reader.signalsAfter(null, 0, 10).map(row => row.t), [T0 - DAY_MS]);

  const extended = await recording.update({ retentionDays: 10 });
  assert.equal(extended.policy?.retentionDays, 10, '延长不需要确认');
  assert.equal(recording.retentionDays(), 10);
  await recording.close();

  // 重启：从同一份设置恢复，新写入端一建起来就拿到 10 天。
  const captured: { handlers?: TickSinkHandlers } = {};
  const restarted = createDexRecording({ ...baseOptions(() => now), store, sink: made => { captured.handlers = made; return { post: () => true, async close() {} } satisfies TickSink; } });
  assert.equal(restarted.view().policy?.retentionDays, 10);
  assert.equal(captured.handlers?.retentionMs?.(), 10 * DAY_MS);
  await restarted.close();
});

test('保存失败：设置写库失败时保留期与写入端都保持旧值，不报已生效', async t => {
  const { closing } = tempDir(t);
  const store = openVarLighterStore(':memory:');
  closing(() => store.close());
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, symbols: [], retentionDays: 5 }, T0);
  let fail = true;
  const sent: number[] = [];
  const captured: { handlers?: TickSinkHandlers } = {};
  const recording = createDexRecording({
    ...baseOptions(() => T0),
    store: { state: store.state, setState: store.setState, event: store.event, writeLiveTransaction(work) { if (fail) throw new Error('磁盘替身拒写'); store.writeLiveTransaction(work); } },
    sink: made => { captured.handlers = made; return { post: () => true, retention: ms => { sent.push(ms); }, async close() {} } satisfies TickSink; },
  });
  closing(() => { void recording.close(); });
  assert.equal(captured.handlers?.retentionMs?.(), 5 * DAY_MS);
  await assert.rejects(recording.update({ retentionDays: 9 }), /磁盘替身拒写/);
  assert.deepEqual([recording.view().policy?.retentionDays, store.state<{ retentionDays: number }>(RECORD_SETTINGS_KEY)?.retentionDays, sent, captured.handlers?.retentionMs?.()], [5, 5, [], 5 * DAY_MS]);
  fail = false;
  await recording.update({ retentionDays: 9 });
  assert.deepEqual([recording.view().policy?.retentionDays, sent, captured.handlers?.retentionMs?.()], [9, [9 * DAY_MS], 9 * DAY_MS]);
  assert.throws(() => createDexRecording({ ...baseOptions(() => T0), store, sink: null }).retentionPreview({ retentionDays: 3 }), code('recording_unavailable'));
});

test('工作线程写入端：拉起时带上已保存的保留期，运行中改了就发给线程', async () => {
  const spawned: (number | undefined)[] = [], messages: TickWorkerRequest[] = [];
  const recorder = createTickRecorder({ retentionMs: 5 * DAY_MS, sink: handlers => workerTickSink('unused', handlers, () => T0, undefined, (_file, retentionMs) => {
    spawned.push(retentionMs);
    const worker = Object.assign(new EventEmitter(), {
      postMessage(message: TickWorkerRequest) { messages.push(message); if (message.type === 'close') queueMicrotask(() => worker.emit('exit', 0)); },
    });
    return worker as unknown as Worker;
  }) });
  recorder.setRetention(4 * DAY_MS);
  assert.deepEqual(spawned, [], '线程还没起时只记下');
  recorder.signal(signal(T0)); recorder.flush(T0);
  assert.deepEqual(spawned, [4 * DAY_MS]);
  recorder.setRetention(2 * DAY_MS);
  assert.deepEqual(messages.filter(message => message.type === 'retention'), [{ type: 'retention', ms: 2 * DAY_MS }]);
  await recorder.close(T0);
});

test('真实录制线程：启动时按已保存的保留期维护，改了以后立即按新值清理并回报', { timeout: 20_000 }, async t => {
  const { dir } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const reports: TickStorageStatus[] = [];
  let wake: (() => void) | null = null;
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`等待线程回报超时：${JSON.stringify(reports.at(-1))}`);
      await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 50); });
    }
  };
  const recorder = createTickRecorder({ retentionMs: 3 * DAY_MS, sink: handlers => workerTickSink(file, { ...handlers, storage(status) { handlers.storage?.(status); if (status) reports.push(status); wake?.(); } }) });
  try {
    recorder.signal(signal(Date.now())); recorder.flush(Date.now());
    await until(() => reports.some(report => report.retentionMs === 3 * DAY_MS));
    recorder.setRetention(2 * DAY_MS);
    await until(() => reports.at(-1)?.retentionMs === 2 * DAY_MS);
  } finally { await recorder.close(Date.now()); }
});

test('接口：预览经页面路由可达，只读令牌不能读预览，也不能写设置', async () => {
  const bodies: unknown[] = [];
  const views = {
    recordingPreview(body: unknown) { bodies.push(body); return { toDays: 3 }; },
    recording: async (body: unknown) => { bodies.push(body); throw new VarLighterError(409, 'retention_confirm_required', '须先预览并确认'); },
    failure: (error: unknown) => error instanceof VarLighterError ? { status: error.status, body: { code: error.code, message: error.message }, internal: false } : { status: 500, body: { code: 'internal', message: '内部错误' }, internal: true },
  } as unknown as VarLighterViews;
  const preview = await routePage(views, { method: 'POST', path: 'recording/retention-preview', query: [], body: { retentionDays: 3 } }, () => {});
  assert.deepEqual([preview.status, preview.body], [200, { toDays: 3 }]);
  const refused = await routePage(views, { method: 'POST', path: 'recording', query: [], body: { retentionDays: 3 } }, () => {});
  assert.deepEqual([refused.status, (refused.body as { code: string }).code], [409, 'retention_confirm_required']);
  for (const p of ['/api/varlighter/recording', '/api/varlighter/recording/retention-preview']) assert.equal(readTokenAllows(new URL(p, 'http://x')), false, p);
  assert.equal(bodies.length, 2);
});

test('状态视图：settings 只在保存过时带 retentionDays，policy 给出生效值与上下界', async t => {
  const { closing } = tempDir(t);
  const store = openVarLighterStore(':memory:');
  closing(() => store.close());
  const recording = createDexRecording({ ...baseOptions(() => T0), store, sink: () => ({ post: () => true, async close() {} }) });
  closing(() => { void recording.close(); });
  const view: RecordingView = recording.view();
  assert.equal(view.settings && 'retentionDays' in view.settings, false);
  assert.deepEqual([view.policy?.retentionDays, view.policy?.minRetentionDays, view.policy?.maxRetentionDays], [7, 1, 30]);
  assert.equal(recording.retentionPreview({ retentionDays: 9 }).confirm, null, '延长不需要确认');
  assert.equal(recording.retentionPreview({ retentionDays: 9 }).database, false, '没有只读连接时如实标出');
});
