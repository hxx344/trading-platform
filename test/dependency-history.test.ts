// The dependency incidents across restarts (src/service/dependency-history.ts, docs/observability.md 2.1): what the
// health watch saw and queued, the stretches no process sampled, the bounds, and that only a page session reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { HISTORY_MAX_EVENTS, HISTORY_MAX_NOTICES, HISTORY_RETENTION_MS, historyOpenError, openDependencyHistory, type Delivery, type IncidentRecorder } from '../src/service/dependency-history.ts';
import { FEED_DOWN_AFTER_MS, PROCESS_DOWN_AFTER_MS, STARTUP_GRACE_MS, createHealthWatch } from '../src/service/health-watch.ts';
import type { PerpetualStatusView } from '../src/monitor/perpetual.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createReadTokens, readTokenAllows, READ_SCOPES } from '../src/read-token.ts';
import { LoginThrottle } from '../src/login-password.ts';
import { bindAccounts, createHarness } from './harness.ts';
import {
  appendOlder, compareCursor, deliveryText, durationText, eventCursor, eventStateText, historyBands, historyPath, incidentCells, refreshOlder, shownEvents, timelineRows, type DependencyEvent,
} from '../web/src/operations/dependency-history-view.ts';

const START = Date.UTC(2026, 11, 8, 2);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dep-history-'));
  const file = join(dir, 'dependency-history.sqlite');
  const clock = { now: START };
  const outbox = new Map<number, Delivery>();
  let nextId = 1;
  const lines: string[] = [];
  const open = () => openDependencyHistory({ file, now: () => clock.now, log: line => lines.push(line), delivery: ids => new Map(ids.flatMap(id => outbox.has(id) ? [[id, outbox.get(id)!] as const] : [])) });
  return { dir, file, clock, outbox, lines, open, queue: (at: number) => { const id = nextId++; outbox.set(id, { sentAt: null, attempts: 0, lastError: null, nextAt: at }); return id; }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function watchWith(env: ReturnType<typeof setup>, history: IncidentRecorder | undefined, state = { market: true, queueFails: false, perpetual: null as PerpetualStatusView | null }) {
  const sent: string[] = [];
  const watch = createHealthWatch({
    marketSocketPath: '/run/market.sock', now: () => env.clock.now, log: line => env.lines.push(line), perpetual: () => state.perpetual,
    notify: text => { if (state.queueFails) throw new Error('database is locked'); sent.push(text); return env.queue(env.clock.now); },
    probeMarket: async () => { if (!state.market) throw new Error('connect ECONNREFUSED /run/market.sock'); return { instance: 'm1' }; },
    ...(history ? { history } : {}),
  });
  const step = async (ms: number) => { env.clock.now += ms; await watch.tick(); };
  return { watch, sent, state, step };
}

test('依赖时间线：短断线未达阈值也留下真实起止；长断线保留检测起点、最近证据、恢复时刻与告警/恢复的入队和投递', async () => {
  const env = setup();
  const history = env.open();
  try {
    const { state, step, sent } = watchWith(env, history.recorder);
    await step(0);
    state.market = false;
    await step(10_000);
    const blipAt = env.clock.now;
    state.market = true;
    await step(10_000);
    assert.deepEqual(sent, [], '短断线不告警');
    state.market = false;
    await step(10_000);
    const longAt = env.clock.now;
    await step(PROCESS_DOWN_AFTER_MS);
    const lastEvidence = env.clock.now;
    state.market = true;
    await step(10_000);
    const recoveredAt = env.clock.now;
    env.outbox.set(1, { sentAt: recoveredAt + 500, attempts: 0, lastError: null, nextAt: recoveredAt });
    const page = history.query({});
    assert.equal(page.items.length, 2);
    const [long, blip] = page.items as [typeof page.items[0], typeof page.items[0]];
    assert.deepEqual([blip.detectedAt, blip.recoveredAt, blip.state, blip.notices.length, blip.alerted], [blipAt, blipAt + 10_000, 'recovered', 0, false]);
    assert.deepEqual([long.detectedAt, long.lastEvidenceAt, long.recoveredAt, long.durationMs, long.durationKind, long.state], [longAt, lastEvidence, recoveredAt, recoveredAt - longAt, 'final', 'recovered']);
    assert.match(long.evidence, /ECONNREFUSED/);
    assert.equal(long.key, 'market');
    assert.deepEqual(long.notices.map(n => [n.kind, n.delivery, n.deliveredAt]), [['alert', 'sent', recoveredAt + 500], ['recovery', 'pending', null]]);
    assert.ok(long.alerted);
    assert.match(long.id, /^[0-9a-f]{16}$/);
    assert.equal(history.query({}).items[0]!.id, long.id, '事件编号稳定');
  } finally { history.close(); env.done(); }
});

test('依赖时间线：恢复通知连续入队失败期间 recoveredAt 不随重试延长，显示“已恢复、通知待交接”；入队后才结束，投递时刻另记', async () => {
  const env = setup();
  const history = env.open();
  try {
    const { state, step } = watchWith(env, history.recorder);
    state.market = false;
    await step(0);
    await step(PROCESS_DOWN_AFTER_MS);
    state.market = true; state.queueFails = true;
    await step(10_000);
    const recoveredAt = env.clock.now;
    for (let i = 0; i < 6; i++) await step(10_000);
    let event = history.query({}).items[0]!;
    assert.deepEqual([event.state, event.recoveredAt, event.closedAt, event.durationMs], ['recovered-pending', recoveredAt, null, recoveredAt - START]);
    assert.deepEqual(event.notices.map(n => n.kind), ['alert']);
    state.queueFails = false;
    await step(10_000);
    const queuedAt = env.clock.now;
    event = history.query({}).items[0]!;
    assert.deepEqual([event.state, event.recoveredAt, event.closedAt, event.durationMs], ['recovered', recoveredAt, queuedAt, recoveredAt - START], '恢复时刻仍是事实恢复的那一轮');
    assert.deepEqual(event.notices.map(n => [n.kind, n.queuedAt]), [['alert', START + PROCESS_DOWN_AFTER_MS], ['recovery', queuedAt]]);
    assert.equal(history.query({}).items.length, 1, '同一事件只有一行');
  } finally { history.close(); env.done(); }
});

test('依赖时间线：首报一直未能入队、问题已恢复时补报记为 late-recovery，事实恢复时刻不变', async () => {
  const env = setup();
  const history = env.open();
  try {
    const { state, step } = watchWith(env, history.recorder);
    state.market = false; state.queueFails = true;
    await step(0);
    await step(PROCESS_DOWN_AFTER_MS + 10_000);
    state.market = true;
    await step(10_000);
    const recoveredAt = env.clock.now;
    state.queueFails = false;
    await step(10_000);
    const event = history.query({}).items[0]!;
    assert.deepEqual([event.state, event.recoveredAt, event.alerted], ['recovered', recoveredAt, true]);
    assert.deepEqual(event.notices.map(n => n.kind), ['late-recovery']);
  } finally { history.close(); env.done(); }
});

test('依赖时间线：重启后上一进程未恢复的事件标为未知并记下停机区段，不补成恢复；本进程仍故障时接续，已正常时只记首次观察到正常', async () => {
  const env = setup();
  const first = env.open();
  const crashed = watchWith(env, first.recorder);
  crashed.state.market = false;
  crashed.state.perpetual = { running: true, venues: [{ id: 'binance', status: 'stale', lastMessageAt: START, error: 'socket hang up' }] } as unknown as PerpetualStatusView;
  await crashed.step(0);
  await crashed.step(FEED_DOWN_AFTER_MS);
  const lastSample = env.clock.now;
  // The first process dies here without close(): no stop is recorded.
  env.clock.now += 5 * 60_000;
  const restartedAt = env.clock.now;
  const second = env.open();
  try {
    const page = second.query({});
    assert.equal(page.items.length, 2);
    for (const event of page.items) {
      assert.equal(event.state, 'unknown');
      assert.equal(event.recoveredAt, null, '停机期间不补成恢复');
      assert.equal(event.durationKind, 'at-least');
      assert.equal(event.durationMs, lastSample - START);
      assert.deepEqual([event.restart?.unknownFrom, event.restart?.unknownTo, event.restart?.stoppedCleanly], [lastSample, restartedAt, false]);
    }
    assert.deepEqual(page.gaps, [{ from: lastSample, to: restartedAt, stoppedCleanly: false }]);
    const rerun = watchWith(env, second.recorder);
    rerun.state.market = false;
    rerun.state.perpetual = { running: true, venues: [{ id: 'binance', status: 'live', lastMessageAt: restartedAt, error: null }] } as unknown as PerpetualStatusView;
    await rerun.step(10_000);
    const after = second.query({});
    const market = after.items.filter(event => event.key === 'market');
    assert.equal(market.length, 2);
    const [current, old] = market as [typeof market[0], typeof market[0]];
    assert.deepEqual([current.state, current.priorId, current.detectedAt, current.runId === second.runId], ['open', old.id, restartedAt + 10_000, true], '新进程从自己第一次看到时算起');
    assert.equal(old.restart?.continuedBy, current.id);
    const feed = after.items.find(event => event.key.startsWith('feed:'))!;
    assert.deepEqual([feed.state, feed.recoveredAt, feed.restart?.healthySeenAt], ['unknown', null, restartedAt + 10_000], '只记下此后首次观察到正常');
    assert.equal(feed.subject, 'binance');
    // Seen to recover by this process: only the current episode gets a recovery.
    rerun.state.market = true;
    await rerun.step(10_000);
    const end = second.query({ key: 'market' }).items;
    assert.deepEqual(end.map(event => [event.state, event.recoveredAt]), [['recovered', restartedAt + 20_000], ['unknown', null]]);
  } finally { second.close(); first.close(); env.done(); }
});

test('依赖时间线：正常停止记下停止，下次启动的区段标为正常停止；监视关闭的事件不写恢复', async () => {
  const env = setup();
  const first = env.open();
  first.recorder.problem('feed:binance', '永续行情断流', 'binance', '数据过期', START, START);
  first.recorder.flush(START);
  env.clock.now += 10_000;
  first.recorder.closed('feed:binance', env.clock.now, 'forgotten');
  first.recorder.flush(env.clock.now);
  env.clock.now += 1_000;
  first.close();
  env.clock.now += 60_000;
  const second = env.open();
  try {
    const page = second.query({});
    assert.deepEqual([page.items[0]!.state, page.items[0]!.recoveredAt, page.items[0]!.endReason], ['unwatched', null, 'forgotten']);
    assert.equal(page.gaps.length, 1);
    assert.equal(page.gaps[0]!.stoppedCleanly, true);
    assert.equal(page.gaps[0]!.to, env.clock.now);
  } finally { second.close(); env.done(); }
});

test('依赖时间线：按依赖键筛选、按时间范围筛选与分页稳定，不重不漏', () => {
  const env = setup();
  const history = env.open();
  try {
    const r = history.recorder;
    for (let i = 0; i < 5; i++) {
      const at = START + i * 60_000;
      for (const key of ['market', 'stream:***9a7b']) {
        r.problem(key, key === 'market' ? '行情服务不可用' : 'ASTER 用户推送断开', key, `第 ${i} 次`, at, at);
        r.healthy(key, at + 10_000);
        r.closed(key, at + 10_000, 'handoff');
      }
      r.flush(at + 10_000);
    }
    env.clock.now = START + 10 * 60_000;
    const streams = history.query({ key: 'stream:***9a7b' });
    assert.equal(streams.items.length, 5);
    assert.ok(streams.items.every(item => item.key === 'stream:***9a7b'));
    assert.deepEqual(streams.keys.map(k => k.key), ['market', 'stream:***9a7b']);
    const seen: string[] = [];
    let cursor: string | null = null, pages = 0;
    do {
      const page = history.query({ limit: 3, before: cursor });
      seen.push(...page.items.map(item => item.id));
      cursor = page.next; pages++;
    } while (cursor && pages < 10);
    assert.equal(pages, 4);
    assert.equal(new Set(seen).size, 10, '分页不重不漏');
    const windowed = history.query({ from: START + 2 * 60_000, to: START + 3 * 60_000 + 1 });
    assert.deepEqual(windowed.items.map(item => item.detectedAt).sort(), [START + 2 * 60_000, START + 2 * 60_000, START + 3 * 60_000, START + 3 * 60_000]);
    assert.equal(history.query({ range: '1h', key: 'market' }).items.length, 5);
  } finally { history.close(); env.done(); }
});

test('依赖时间线：已结束的事件保留 7 天，总条数有上限，进行中的不清', () => {
  const env = setup();
  const history = env.open();
  try {
    const r = history.recorder;
    r.problem('old', '旧', 'old', 'x', START, START);
    r.healthy('old', START + 1_000);
    r.closed('old', START + 1_000, 'handoff');
    r.problem('ongoing', '进行中', 'ongoing', 'x', START, START);
    r.flush(START + 1_000);
    env.clock.now = START + HISTORY_RETENTION_MS + 2 * 3_600_000;
    r.problem('ongoing', '进行中', 'ongoing', 'x', START, env.clock.now);
    r.flush(env.clock.now);
    let keys = history.query({ from: 0 }).items.map(item => item.key);
    assert.deepEqual(keys, ['ongoing'], '7 天前结束的已清，进行中的保留');
    const base = env.clock.now;
    for (let i = 0; i < HISTORY_MAX_EVENTS + 20; i++) {
      const key = `k${i}`;
      r.problem(key, 't', key, 'x', base + i, base + i);
      r.closed(key, base + i, 'handoff');
      if (i % 500 === 499) r.flush(base);
    }
    env.clock.now = base + 60_000;
    r.flush(env.clock.now);
    const overLimit = history.query({ from: base, limit: 1 });
    assert.equal(overLimit.bands!.sampled[0], false, '小时清理前超过汇总上限，截断部分仍未知');
    assert.equal(overLimit.bands!.sampled[1], true, '未读取的事件不能延伸到其最后记录之后');
    env.clock.now = base + 2 * 3_600_000;
    r.flush(env.clock.now);
    const reader = new DatabaseSync(env.file, { readOnly: true });
    const count = reader.prepare('SELECT COUNT(*) AS n FROM dependency_events').get() as { n: number };
    reader.close();
    assert.equal(count.n, HISTORY_MAX_EVENTS);
    const capped = history.query({ from: base - 3_600_000, to: env.clock.now, key: 'market' });
    assert.equal(capped.bands!.sampled[0], false, '达到清理上限，最早保留记录之前不能断言没有故障');
    assert.equal(capped.bands!.sampled.at(-1), true, '清理边界不影响近期区间');
    keys = history.query({ from: 0, key: 'ongoing' }).items.map(item => item.key);
    assert.deepEqual(keys, ['ongoing']);
    assert.equal(history.query({ from: 0, key: 'k0' }).items.length, 0, '最旧的先清');
  } finally { history.close(); env.done(); }
});

test('依赖时间线：通知记录按条数上限清理时先清已结束事件的，进行中的故障超过 7 天仍保留其通知；WITHOUT ROWID 表不按 rowid 删除', () => {
  const env = setup();
  const history = env.open();
  const notices = () => {
    const reader = new DatabaseSync(env.file, { readOnly: true });
    try { return reader.prepare('SELECT COUNT(*) AS n, MIN(queued_at) AS oldest, SUM(event_id = (SELECT id FROM dependency_events WHERE dep_key = ?)) AS done FROM dependency_notices').get('done') as { n: number; oldest: number; done: number | null }; }
    finally { reader.close(); }
  };
  try {
    const r = history.recorder;
    r.problem('done', '永续行情断流', 'done', 'x', START, START);
    r.notice('done', 'alert', START + HISTORY_MAX_NOTICES, null);
    r.healthy('done', START + HISTORY_MAX_NOTICES);
    r.closed('done', START + HISTORY_MAX_NOTICES, 'handoff');
    r.problem('market', '行情服务不可用', 'market', 'x', START, START);
    for (let batch = 0; batch < HISTORY_MAX_NOTICES / 1000; batch++) {
      for (let i = 0; i < 1000; i++) r.notice('market', 'repeat', START + batch * 1000 + i, null);
      r.flush(START);
    }
    env.clock.now = START + 2 * 3_600_000;
    r.flush(env.clock.now);
    let count = notices();
    assert.equal(count.n, HISTORY_MAX_NOTICES);
    assert.equal(count.done, 0, '超出上限时先清已结束事件的通知，即使它更新');
    assert.equal(count.oldest, START, '进行中事件的通知保留');
    env.clock.now = START + HISTORY_RETENTION_MS + 4 * 3_600_000;
    r.problem('market', '行情服务不可用', 'market', 'x', START, env.clock.now);
    r.flush(env.clock.now);
    count = notices();
    assert.deepEqual([count.n, count.oldest], [HISTORY_MAX_NOTICES, START], '持续超过 7 天的故障不丢通知');
    assert.deepEqual(history.query({ key: 'market', from: 0 }).items[0]!.notices.slice(0, 1).map(n => n.queuedAt), [START]);
  } finally { history.close(); env.done(); }
});

test('依赖时间线：同一依赖同一毫秒先后两次故障各成一条，写库不因冲突失败（含带旧唯一索引的开发库）', () => {
  const env = setup();
  env.open().close();
  const raw = new DatabaseSync(env.file);
  raw.exec('CREATE UNIQUE INDEX IF NOT EXISTS dependency_events_episode ON dependency_events(run_id, dep_key, detected_at)');
  raw.close();
  const history = env.open();
  try {
    const r = history.recorder;
    r.problem('market', '行情服务不可用', 'market', 'x', START, START);
    r.healthy('market', START);
    r.closed('market', START, 'handoff');
    r.problem('market', '行情服务不可用', 'market', 'y', START, START);
    r.flush(START);
    const page = history.query({ from: 0 });
    assert.equal(page.items.length, 2);
    assert.equal(page.writes.failing, false);
    assert.ok(!env.lines.some(line => line.startsWith('依赖故障历史写入失败')), env.lines.join('\n'));
  } finally { history.close(); env.done(); }
});

test('依赖时间线：启动宽限内永续行情“连接中”不接续上一进程事件、不新增短事件；宽限后仍未连上才接续', async () => {
  const env = setup();
  const first = env.open();
  const crashed = watchWith(env, first.recorder);
  crashed.state.market = true;
  crashed.state.perpetual = { running: true, venues: ['binance', 'okx'].map(id => ({ id, status: 'stale', lastMessageAt: START, error: 'socket hang up' })) } as unknown as PerpetualStatusView;
  await crashed.step(0);
  await crashed.step(10_000);
  env.clock.now += 5 * 60_000;
  const second = env.open();
  try {
    const startedAt = env.clock.now;
    // binance and okx were down in the last process; gate is new. All start out connecting.
    const venues = ['binance', 'okx', 'gate'].map(id => ({ id, status: 'connecting', lastMessageAt: null as number | null, error: null }));
    const watch = createHealthWatch({ now: () => env.clock.now, log: line => env.lines.push(line), history: second.recorder,
      perpetual: () => ({ running: true, venues }) as never, notify: () => env.queue(env.clock.now) });
    await watch.tick();
    env.clock.now += 10_000;
    await watch.tick();
    let page = second.query({});
    assert.equal(page.items.length, 2, '宽限内不新增事件');
    assert.ok(page.items.every(event => event.state === 'unknown' && event.restart?.continuedBy === null && event.restart.healthySeenAt === null), '也不接续');
    for (const index of [0, 2]) venues[index] = { ...venues[index]!, status: 'live', lastMessageAt: env.clock.now + 10_000 };
    env.clock.now += 10_000;
    await watch.tick();
    env.clock.now = startedAt + STARTUP_GRACE_MS + 10_000;
    await watch.tick();
    page = second.query({});
    const old = (id: string) => page.items.find(event => event.subject === id && event.runId === first.runId)!;
    assert.equal(old('binance').restart?.healthySeenAt, startedAt + 20_000, '宽限内连上：只记首次观察到正常');
    const current = page.items.filter(event => event.runId === second.runId);
    assert.deepEqual(current.map(event => [event.subject, event.state, event.detectedAt, event.priorId]), [['okx', 'open', startedAt, old('okx').id]], '宽限后仍未连上：从首次观察起接续');
    assert.equal(old('okx').restart?.continuedBy, current[0]!.id);
    assert.ok(!page.items.some(event => event.key === 'feed:gate'), '启动期的“连接中”随后连上，不留短事件');
  } finally { second.close(); first.close(); env.done(); }
});

test('依赖时间线：重启前后时钟回拨时仍按启动顺序标出重启边界，未知区段不出现负长度', () => {
  const env = setup();
  const first = env.open();
  first.recorder.problem('market', '行情服务不可用', 'market', 'x', START, START);
  first.recorder.flush(START + 60_000);
  env.clock.now = START + 30_000;
  const second = env.open();
  try {
    const page = second.query({ from: 0, to: START + 120_000 });
    assert.deepEqual(page.gaps, [{ from: START + 60_000, to: START + 60_000, stoppedCleanly: false }]);
    const event = page.items[0]!;
    assert.deepEqual([event.state, event.restart?.unknownFrom, event.restart?.unknownTo], ['unknown', START + 60_000, START + 60_000]);
    assert.equal(page.bands!.sampled.at(-1), false, '回拨后未来区段不推算覆盖');
    env.clock.now = START + 120_000;
    second.recorder.flush(env.clock.now);
    const caughtUp = second.query({ from: START });
    assert.deepEqual(caughtUp.bands!.sampled.slice(29, 32), [true, false, true], '时钟追上后，恰在分格处的零长重启边界仍可见');
  } finally { second.close(); first.close(); env.done(); }
});

test('依赖时间线：写库失败只记一行日志，巡检与告警照常，恢复后补写且不重复；记录器抛错也不影响巡检', async () => {
  const env = setup();
  const history = env.open();
  const blocker = new DatabaseSync(env.file);
  try {
    const { state, step, sent } = watchWith(env, history.recorder);
    blocker.exec('BEGIN EXCLUSIVE');
    state.market = false;
    await step(0);
    await step(PROCESS_DOWN_AFTER_MS);
    await step(10_000);
    assert.equal(sent.length, 1, '写库失败不影响告警入队');
    assert.equal(history.query().bands, undefined, '写入失败时不提供完整快照');
    assert.equal(env.lines.filter(line => line.startsWith('依赖故障历史写入失败')).length, 1);
    blocker.exec('ROLLBACK');
    await step(10_000);
    assert.ok(env.lines.some(line => line.startsWith('依赖故障历史已恢复写入')));
    await step(10_000);
    const page = history.query({});
    assert.equal(page.items.length, 1);
    assert.deepEqual(page.items[0]!.notices.map(n => n.kind), ['alert'], '补写的通知不重复');
    assert.equal(page.items[0]!.detectedAt, START);
    assert.equal(page.writes.failing, false);
  } finally { blocker.close(); history.close(); }
  const throwing: IncidentRecorder = { problem() { throw new Error('boom'); }, healthy() { throw new Error('boom'); }, notice() { throw new Error('boom'); }, closed() { throw new Error('boom'); }, flush() { throw new Error('boom'); } };
  const lines = env.lines.length;
  const { state, step, sent } = watchWith(env, throwing);
  state.market = false;
  await step(0);
  await step(PROCESS_DOWN_AFTER_MS);
  state.market = true;
  await step(10_000);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /^【行情服务不可用】/);
  assert.match(sent[1]!, /^【行情服务不可用恢复】/);
  assert.equal(env.lines.slice(lines).filter(line => line.startsWith('依赖故障历史记录出错')).length, 1, '连续出错只记一行');
  env.done();
});

test('依赖时间线：库文件损坏时打开即失败（服务据此停用时间线），不影响其余', () => {
  const env = setup();
  writeFileSync(env.file, 'not a database'.repeat(200));
  try {
    let failure: unknown = null;
    try { env.open(); } catch (error) { failure = error; }
    assert.ok(failure, '打开即失败');
    const shown = historyOpenError(failure, env.file);
    assert.ok(shown.length > 0 && !shown.includes(env.dir), shown);
    assert.equal(historyOpenError(new Error(`unable to open ${env.file}`), env.file), 'unable to open dependency-history.sqlite');
    assert.equal(historyOpenError(new Error('open /var/lib/trading-platform/dependency-history.sqlite failed; see https://example.com/a?token=x'), '/srv/other.sqlite'),
      'open dependency-history.sqlite failed; see [URL]');
    assert.equal(historyOpenError(new Error('EACCES: permission denied, open \'D:\\data\\tp\\dependency-history.sqlite-wal\''), '/srv/other.sqlite'), "EACCES: permission denied, open 'dependency-history.sqlite-wal'");
    assert.equal(historyOpenError(new Error('database is locked'), env.file), 'database is locked');
  } finally { env.done(); }
});

test('依赖时间线接口：只对登录会话开放；只读令牌（含全部范围）403，未登录 401，非法参数 400', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dep-http-'));
  const h = createHarness();
  bindAccounts(h.ex);
  const queries: unknown[] = [];
  const tokens = createReadTokens({ dir, log: () => {} });
  const server = createExecutorServer({ executor: h.ex, accessToken: 'dep-access-0001', session: 'dep-session-0001', log: () => {}, readTokens: tokens, tokenThrottle: () => new LoginThrottle(),
    views: { dependencyHistory: query => { queries.push(query); return { available: true, items: [] }; } } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal(readTokenAllows(new URL('/api/dependencies/history', base)), false, '不在只读令牌白名单');
    assert.equal((await fetch(`${base}/api/dependencies/history`)).status, 401, '未登录');
    const login = await fetch(`${base}/login?token=dep-access-0001`, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const ok = await fetch(`${base}/api/dependencies/history?key=stream:***9a7b&range=24h&limit=20`, { headers: { cookie } });
    assert.equal(ok.status, 200);
    assert.deepEqual(queries.at(-1), { key: 'stream:***9a7b', range: '24h', from: null, to: null, before: null, limit: 20 });
    for (const bad of ['range=30d', 'limit=0', 'limit=101', 'before=abc', 'from=x', 'from=2000&to=1000', 'key=%3Cscript%3E']) assert.equal((await fetch(`${base}/api/dependencies/history?${bad}`, { headers: { cookie } })).status, 400, bad);
    const generated = await fetch(`${base}/api/read-token/generate`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ name: 'mcp', scopes: READ_SCOPES }) });
    const { token } = await generated.json() as { token: string };
    for (const path of ['/api/dependencies/history', '/api/dependencies/history?limit=5']) {
      const denied = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(denied.status, 403, path);
      assert.equal((await denied.json() as { code: string }).code, 'read_only');
    }
    assert.equal(queries.length, 1, '被拒的请求没有读到时间线');
  } finally { await new Promise(resolve => server.close(resolve)); h.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('依赖时间线页面：地址带筛选、时长按口径显示、未知区段插入时间线、通知投递状态文案', () => {
  assert.equal(historyPath({ key: '', range: '24h' }), '/api/dependencies/history?range=24h&limit=50');
  assert.equal(historyPath({ key: 'stream:***9a7b', range: '7d' }), '/api/dependencies/history?range=7d&limit=50&key=stream%3A***9a7b');
  assert.equal(durationText(95_000, 'final'), '1 分 35 秒');
  assert.equal(durationText(3 * 3_600_000 + 60_000, 'at-least'), '至少 3 小时 1 分');
  assert.equal(durationText(30_000, 'ongoing'), '30 秒（持续中）');
  assert.equal(eventStateText('unknown'), '未知（进程停止前未观察到恢复）');
  assert.equal(eventStateText('recovered-pending'), '已恢复，通知待交接');
  assert.equal(deliveryText({ kind: 'alert', queuedAt: 1, outboxId: 3, delivery: 'retrying', deliveredAt: null, attempts: 2, lastError: 'HTTP 500', nextAt: 9 }), '投递失败 2 次，待重试：HTTP 500');
  assert.equal(deliveryText({ kind: 'alert', queuedAt: 1, outboxId: 3, delivery: 'unknown', deliveredAt: null, attempts: null, lastError: null, nextAt: null }), '投递状态未知（已出发件箱保留期或无法读取）');
  const event = (id: string, detectedAt: number) => ({ id, detectedAt }) as never;
  const rows = timelineRows([event('b', 300), event('a', 100)], [{ from: 150, to: 250, stoppedCleanly: false }]);
  assert.deepEqual(rows.map(row => row.kind === 'gap' ? `gap:${row.gap.from}` : `event:${row.event.id}`), ['event:b', 'gap:150', 'event:a']);
});

test('依赖时间线页面：加载更早后又有新事件进来，第一页后移时中间的行不丢、不重复，更早部分随第一页刷新到最新状态', async () => {
  const id = (n: number) => n.toString(16).padStart(16, '0');
  const make = (n: number, state: DependencyEvent['state'] = 'recovered') => ({ id: id(n), detectedAt: START + n * 1000, state }) as DependencyEvent;
  let events = Array.from({ length: 120 }, (_, n) => make(n, n === 30 ? 'open' : 'recovered'));
  let now = START;
  const serve = (before: string | null, limit: number) => {
    const sorted = [...events].sort((a, b) => compareCursor(eventCursor(b), eventCursor(a))).filter(event => before === null || compareCursor(eventCursor(event), before) < 0);
    const items = sorted.slice(0, limit);
    return { items, next: sorted.length > limit ? eventCursor(items.at(-1)!) : null, now: ++now };
  };
  const numbers = (list: readonly DependencyEvent[]) => list.map(event => parseInt(event.id, 16));
  const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);
  const path = historyPath({ key: '', range: '24h' });
  const first = serve(null, 50);
  const older = appendOlder(path, first, null, serve(first.next, 50));
  assert.deepEqual(numbers(shownEvents(first, older).items), range(119, 20));
  events = [...events.map(event => event.id === id(30) ? make(30) : event), ...[120, 121, 122, 123, 124].map(n => make(n))];
  const second = serve(null, 50);
  assert.notEqual(second.next, older.start, '第一页后移，与更早部分断开');
  assert.deepEqual(numbers(shownEvents(second, older).items), range(124, 20), '补拉完成前，断档里的行仍按上一页显示');
  let calls = 0;
  const refreshed = await refreshOlder(async (before, limit) => { calls++; return serve(before, limit); }, second.next!, eventCursor(older.items.at(-1)!));
  const after = { path, start: second.next!, asOf: second.now, head: second.items, ...refreshed };
  const shown = shownEvents(second, after);
  assert.deepEqual(numbers(shown.items), range(124, 20), '补拉后不丢、不重复');
  assert.equal(calls, 1);
  assert.equal(shown.items.find(event => event.id === id(30))!.state, 'recovered', '更早部分里持续中的事件随刷新更新');
  assert.equal(shown.next, eventCursor(make(20)));
  const more = appendOlder(path, second, after, serve(shown.next, 50));
  assert.deepEqual(numbers(shownEvents(second, more).items), range(124, 0));
  assert.equal(shownEvents(second, more).next, null);
  assert.equal(shownEvents(second, more).partial, false);
  const advanced = serve(null, 50);
  await assert.rejects(refreshOlder(async () => { throw new Error('旧页读取失败'); }, advanced.next!, eventCursor(more.items.at(-1)!)));
  const retained = shownEvents(advanced, more);
  assert.equal(retained.next, null);
  assert.equal(retained.partial, true, '已经翻到末页，但尚未更新的旧记录不能作为正常采样依据');
  assert.equal(shownEvents(advanced, { ...more, asOf: advanced.now }).partial, false);
  const limited = await refreshOlder(async (before, limit) => serve(before, Math.min(limit, 10)), second.next!, eventCursor(make(0)), 2);
  assert.deepEqual([numbers(limited.items).length, limited.next], [20, eventCursor(make(55))], '超过页数上限时只保留已刷新的连续部分，可继续加载');
  const whole = { items: events.slice(0, 3), next: null, now: ++now };
  assert.equal(shownEvents(whole, more).partial, false);
  assert.deepEqual(numbers(shownEvents(whole, more).items), [2, 1, 0], '第一页已含全部事件时不再拼接更早部分');
});

test('依赖时间线色带：旧接口没有汇总时，仍区分本次采样、空档、前次运行、已知故障和分页未知', () => {
  const env = setup();
  const history = env.open();
  try {
    const page = {
      ...history.query({}), bands: undefined, now: START + 60_000, from: START, to: START + 60_000,
      run: { startedAt: START + 1000, lastSeenAt: START + 59_000 },
      gaps: [{ from: START + 2500, to: START + 3500, stoppedCleanly: false }],
    };
    const events = [{ key: 'market', detectedAt: START + 3100, lastEvidenceAt: START + 4250, recoveredAt: null } as DependencyEvent];
    const cells = incidentCells(historyBands(page, events, false), 'market');
    assert.equal(cells.length, 60);
    assert.deepEqual(cells.slice(0, 6), ['unknown', 'clear', 'unknown', 'mixed', 'incident', 'clear']);
    assert.equal(cells.at(-1), 'unknown');
    assert.equal(incidentCells(historyBands(page, events, true), 'market')[4], 'mixed');
    assert.ok(incidentCells(historyBands({ ...page, run: null }, [], false), 'market').every(v => v === 'unknown'));
    assert.ok(incidentCells(historyBands({ ...page, writes: { ...page.writes, dropped: 1 } }, [], false), 'market').every(v => v === 'unknown'));
  } finally { history.close(); env.done(); }
});

function blip(recorder: IncidentRecorder, key: string, at: number) {
  recorder.problem(key, '永续行情断流', key, '断流', at, at);
  recorder.healthy(key, at + 10_000);
  recorder.closed(key, at + 10_000, 'handoff');
}

test('依赖时间线色带：24 小时内末格重启 3 秒，保留此前 59 格和重启前后的故障', () => {
  const env = setup(), first = env.open();
  const to = START + 86_400_000;
  blip(first.recorder, 'feed:lighter', to - 4_619_000);
  env.clock.now = to - 1_351_000; // 17:52:29, with the window ending at 18:15
  first.recorder.flush(env.clock.now);
  first.close();
  env.clock.now += 3_000;
  const second = env.open();
  try {
    blip(second.recorder, 'feed:lighter', to - 1_045_000);
    second.recorder.flush(to - 4_000);
    env.clock.now = to;
    const page = second.query({ range: '24h' });
    assert.equal(page.next, null);
    const bands = historyBands(page, page.items, false);
    for (const key of ['market', 'dex', 'control'] as const) {
      assert.deepEqual(incidentCells(bands, key), [...Array(59).fill('clear'), 'unknown']);
    }
    assert.deepEqual(incidentCells(bands, 'perpetual').slice(-4), ['incident', 'clear', 'clear', 'mixed']);
    const hour = second.query({ range: '1h' });
    assert.deepEqual(incidentCells(hour.bands!, 'market').slice(-24, -21), ['clear', 'unknown', 'clear']);
    assert.equal(incidentCells(hour.bands!, 'perpetual').at(-1), 'clear', '当前最后一格已采样');
    const week = second.query({ range: '7d' });
    assert.equal(week.bands!.sampled[0], false, '最早运行记录之前不视作正常采样');
    assert.equal(week.bands!.sampled.at(-2), true);
  } finally { second.close(); env.done(); }
});

test('依赖时间线色带：多次重启不会填平没有采样的运行，末端故障仍显示', () => {
  const env = setup(), first = env.open();
  env.clock.now = START + 20_000;
  first.recorder.flush(env.clock.now);
  first.close();
  env.clock.now += 3000;
  const unsampled = env.open();
  env.clock.now = START + 30_000;
  const current = env.open();
  try {
    env.clock.now = START + 60_000;
    const beforeTick = current.query({ from: START });
    assert.deepEqual(beforeTick.bands!.sampled, [...Array(20).fill(true), ...Array(40).fill(false)]);
    current.recorder.problem('control', '控制面断开', 'control', '超时', env.clock.now, env.clock.now);
    current.recorder.flush(env.clock.now);
    const afterTick = current.query({ from: START });
    assert.deepEqual(afterTick.bands!.sampled, [...Array(20).fill(true), ...Array(10).fill(false), ...Array(30).fill(true)]);
    assert.equal(incidentCells(afterTick.bands!, 'control').at(-1), 'incident');
  } finally { current.close(); unsampled.close(); env.done(); }
});

test('依赖时间线色带：写库失败丢弃的记录在恢复和重启后仍标未知，不改变真实停机区段', () => {
  const env = setup(), first = env.open();
  const lock = new DatabaseSync(env.file);
  let second: typeof first | undefined;
  try {
    first.recorder.flush(START + 60_000);
    lock.exec('BEGIN EXCLUSIVE');
    blip(first.recorder, 'market', START + 75_000);
    first.recorder.flush(START + 90_000);
    for (let i = 0; i < 1000; i++) blip(first.recorder, 'feed:lighter', START + 125_000 + i);
    env.clock.now = START + 3_000_000;
    first.recorder.flush(env.clock.now);
    const failed = first.query({ from: START });
    assert.equal(failed.writes.dropped, 1);
    assert.equal(failed.writes.failing, true);
    assert.equal(failed.bands, undefined, '丢弃标记与本轮记录在同一事务中重试');
    lock.exec('ROLLBACK');
    first.recorder.flush(env.clock.now);
    const saved = first.query({ from: START, key: 'market' });
    assert.equal(saved.writes.failing, false);
    assert.deepEqual(incidentCells(historyBands(saved, saved.items, false), 'market').slice(0, 3), ['clear', 'unknown', 'clear']);
    first.close();
    env.clock.now += 3000;
    second = env.open();
    env.clock.now = START + 3_600_000;
    second.recorder.flush(env.clock.now);
    const page = second.query({ range: '1h', key: 'market' });
    assert.equal(page.writes.dropped, 0);
    assert.equal(page.items.length, 0);
    for (const ms of [74_999, 75_000, 75_001]) {
      const edge = second.query({ key: 'market', from: START, to: START + ms });
      assert.equal(edge.bands!.sampled.at(-1), ms < 75_000, '丢失区间从查询右端点开始也必须标未知');
    }
    assert.deepEqual(incidentCells(page.bands!, 'market').slice(0, 3), ['clear', 'unknown', 'clear']);
    assert.deepEqual(page.gaps, [{ from: START + 3_000_000, to: START + 3_003_000, stoppedCleanly: true }]);
    env.clock.now += HISTORY_RETENTION_MS + 1;
    second.recorder.flush(env.clock.now);
    assert.equal(lock.prepare('SELECT COUNT(*) AS n FROM dependency_record_losses').get()!.n, 0);
  } finally { lock.close(); second?.close(); first.close(); env.done(); }
});

test('依赖时间线：积压超过上限时保留已入库故障的关闭更新，再次故障只出现一条持续中', () => {
  const env = setup(), history = env.open();
  try {
    const r = history.recorder;
    r.problem('market', '行情服务', 'market', '超时', START, START);
    r.flush(START);
    const id = history.query().items[0]!.id;
    r.healthy('market', START + 10_000);
    r.closed('market', START + 10_000, 'handoff');
    for (let i = 0; i < 1000; i++) blip(r, 'feed:lighter', START + 60_000 + i * 20_000);
    env.clock.now += 21_000_000;
    r.flush(env.clock.now);
    const saved = history.query({ key: 'market' });
    assert.equal(saved.writes.dropped, 1);
    assert.deepEqual(saved.items.map(e => [e.id, e.state, e.durationMs]), [[id, 'recovered', 10_000]]);
    assert.equal(history.query({ key: 'feed:lighter', to: START + 60_000 }).items.length, 0);
    r.problem('market', '行情服务', 'market', '再次超时', env.clock.now, env.clock.now);
    r.flush(env.clock.now);
    assert.deepEqual(history.query({ key: 'market' }).items.map(e => e.state), ['open', 'recovered']);
  } finally { history.close(); env.done(); }
});

test('依赖时间线色带：通知积压丢弃只标记相关区间，重复写入维持每次运行一条缺失记录', () => {
  const env = setup(), history = env.open();
  const db = new DatabaseSync(env.file, { readOnly: true });
  try {
    const r = history.recorder;
    r.problem('market', '行情服务', 'market', '超时', START, START);
    for (const offset of [60_000, 180_000]) {
      for (let i = 0; i <= 2000; i++) r.notice('market', 'repeat', START + offset + i, null);
      r.flush(START + offset + 3000);
    }
    env.clock.now += 3_600_000;
    r.flush(env.clock.now);
    const page = history.query({ range: '1h' });
    assert.equal(page.writes.dropped, 2);
    assert.deepEqual(page.bands!.sampled.slice(0, 5), [true, false, false, false, true]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dependency_record_losses').get()!.n, 1);
  } finally { db.close(); history.close(); env.done(); }
});

test('依赖时间线色带：未落盘的复发、恢复与新故障按同一证据汇总，分页和筛选不改变结论', () => {
  const env = setup(), history = env.open();
  try {
    const r = history.recorder;
    for (let i = 0; i < 50; i++) blip(r, 'feed:lighter', START + i * 60_000);
    r.problem('market', '行情服务', 'market', '超时', START + 51 * 60_000, START + 51 * 60_000);
    r.healthy('market', START + 52 * 60_000);
    env.clock.now += 3_600_000;
    r.flush(env.clock.now - 10_000);
    r.problem('market', '行情服务', 'market', '复发', START + 51 * 60_000, env.clock.now);
    r.problem('control', '页面控制面', 'control', '超时', env.clock.now, env.clock.now);
    const paged = history.query({ range: '1h', limit: 50 });
    const whole = history.query({ range: '1h', limit: 100 });
    assert.ok(paged.next && !whole.next);
    assert.deepEqual(paged.items.slice(0, 2).map(e => [e.key, e.state]), [['control', 'open'], ['market', 'open']]);
    assert.deepEqual(paged.keys.map(entry => entry.key), ['control', 'feed:lighter', 'market']);
    assert.equal(whole.items.length, 52);
    assert.deepEqual(paged.bands, whole.bands);
    assert.deepEqual(incidentCells(paged.bands!, 'market').slice(-4), Array(4).fill('incident'));
    assert.equal(incidentCells(paged.bands!, 'control').at(-1), 'incident');
    assert.equal(incidentCells(history.query({ range: '1h', key: 'market' }).bands!, 'control').at(-1), 'clear');
    r.flush(env.clock.now);
    env.clock.now += 60_000;
    r.healthy('market', env.clock.now);
    const recovered = history.query({ range: '1h', limit: 1 });
    assert.deepEqual(recovered.bands, history.query({ range: '1h', limit: 100 }).bands);
    assert.equal(incidentCells(recovered.bands!, 'market').at(-1), 'mixed', '恢复落盘前，末格有故障证据但没有完整采样');
  } finally { history.close(); env.done(); }
});

test('依赖时间线：首次未落盘、窗外恢复后复发与同毫秒并列的明细在写入前后游标一致', () => {
  const env = setup(), history = env.open();
  try {
    const r = history.recorder;
    r.problem('market', '行情服务', 'market', '超时', START, START);
    r.healthy('market', START + 10_000);
    env.clock.now += 7_200_000;
    r.flush(env.clock.now - 5000);
    assert.equal(history.query({ range: '1h' }).items.length, 0);
    r.problem('control', '控制面', 'control', '超时', env.clock.now, env.clock.now);
    const only = history.query({ range: '1h', key: 'control' });
    assert.deepEqual(only.items.map(e => e.key), ['control']);
    assert.ok(only.keys.some(k => k.key === 'control'));
    assert.equal(incidentCells(only.bands!, 'control').at(-1), 'incident');
    assert.equal(history.query({ range: '1h', to: env.clock.now - 1, key: 'control' }).items.length, 0);
    r.problem('dex', 'DEX', 'dex', '超时', env.clock.now, env.clock.now);
    r.problem('market', '行情服务', 'market', '复发', START, env.clock.now);
    const all = history.query({ range: '1h' });
    assert.equal(all.items.length, 3);
    assert.deepEqual(all.items.map(e => e.state), ['open', 'open', 'open']);
    assert.equal(all.items[2]!.relapses, 1);
    assert.equal(all.items[2]!.key, 'market');
    const first = history.query({ range: '1h', limit: 1 });
    const second = history.query({ range: '1h', limit: 1, before: first.next });
    assert.deepEqual(first.bands, all.bands);
    assert.ok(first.next && second.next);
    r.flush(env.clock.now);
    const last = history.query({ range: '1h', limit: 1, before: second.next });
    assert.equal(last.next, null);
    assert.deepEqual([...first.items, ...second.items, ...last.items].map(e => e.id), all.items.map(e => e.id));
    assert.deepEqual(history.query({ range: '1h' }).items, all.items);
  } finally { history.close(); env.done(); }
});

test('依赖时间线色带：关闭时补写积压不延长采样，未巡检就停机不产生覆盖', () => {
  const env = setup(), first = env.open();
  first.recorder.flush(START + 119_000);
  first.recorder.problem('market', '行情服务', 'market', '超时', START + 122_000, START + 122_000);
  env.clock.now = START + 126_000;
  first.close();
  env.clock.now = START + 129_000;
  const empty = env.open();
  env.clock.now += 120_000;
  empty.close();
  env.clock.now += 3000;
  const current = env.open();
  try {
    env.clock.now = START + 3_600_000;
    current.recorder.flush(env.clock.now);
    const page = current.query({ range: '1h' });
    assert.equal(page.gaps.at(-1)!.from, START + 119_000);
    assert.equal(page.items[0]!.restart!.unknownFrom, START + 119_000);
    assert.deepEqual(incidentCells(page.bands!, 'market').slice(0, 6), ['clear', 'unknown', 'mixed', 'unknown', 'unknown', 'clear']);
  } finally { current.close(); env.done(); }
});

test('依赖时间线色带：末页起始的长故障、场所筛选和新快照均独立于明细翻页', () => {
  const env = setup(), history = env.open();
  try {
    const r = history.recorder;
    r.problem('market', '行情服务断开', 'market', '超时', START, START);
    for (let i = 1; i <= 51; i++) blip(r, i === 1 ? 'feed:other' : 'feed:lighter', START + i * 60_000 + 1000);
    env.clock.now += 3_600_000;
    r.problem('market', '行情服务断开', 'market', '超时', START, env.clock.now - 1000);
    r.flush(env.clock.now);
    const first = history.query({ range: '1h' });
    assert.equal(first.items.length, 50);
    assert.ok(first.next && first.items.every(event => event.key === 'feed:lighter'));
    const bands = historyBands(first, first.items, true);
    assert.ok(incidentCells(bands, 'market').every(value => value === 'incident'));
    assert.ok(incidentCells(bands, 'dex').every(value => value === 'clear'));
    assert.equal(incidentCells(bands, 'perpetual')[1], 'incident');
    const selected = history.query({ range: '1h', key: 'feed:lighter', limit: 1 });
    assert.deepEqual(incidentCells(selected.bands!, 'perpetual').slice(1, 3), ['clear', 'incident']);
    assert.ok(incidentCells(selected.bands!, 'market').every(value => value === 'clear'));
    const older = history.query({ range: '1h', before: first.next });
    assert.equal(older.bands, undefined, '后续明细页不重复计算快照');
    r.healthy('market', env.clock.now + 1000);
    r.closed('market', env.clock.now + 1000, 'handoff');
    env.clock.now += 120_000;
    r.flush(env.clock.now);
    const fresh = history.query({ range: '1h', limit: 1 });
    assert.equal(incidentCells(historyBands(fresh, older.items, true), 'market').at(-1), 'clear', '旧页未刷新不能覆盖新快照');
    assert.equal(incidentCells(historyBands({ ...fresh, writes: { ...fresh.writes, failing: true } }, [], false), 'dex').at(-1), 'unknown');
  } finally { history.close(); env.done(); }
});

test('依赖时间线：停止监视的依赖（unwatchedKeys）重启后幂等收敛为 unwatched 且不伪造恢复时间', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dep-unwatch-'));
  const file = join(dir, 'dependency-history.sqlite');
  let now = START;
  const openWith = (unwatchedKeys?: readonly string[]) =>
    openDependencyHistory({ file, now: () => now, log: () => {}, ...(unwatchedKeys ? { unwatchedKeys } : {}) });
  try {
    const h1 = openWith();
    h1.recorder.problem('dex', 'DEX 价差服务不可用', 'dex', '连接超时', now, now);
    h1.recorder.problem('market', '行情服务不可用', 'market', '连接超时', now, now);
    h1.recorder.problem('control', '控制面不可用', 'control', '端口无应答', now, now);
    h1.recorder.healthy('control', now + 5_000);
    h1.recorder.flush(now + 10_000);
    h1.close();

    // 开启 unwatchedKeys=['dex'] 后，dex 未恢复事件收敛为 unwatched（endReason='forgotten', recoveredAt=null），
    // control 已看到恢复保留，market 照常转为 restart/unknown。
    now += 60_000;
    const h2 = openWith(['dex']);
    const items = h2.query({ range: '24h' }).items;
    const dex = items.find(i => i.key === 'dex')!;
    const market = items.find(i => i.key === 'market')!;
    const control = items.find(i => i.key === 'control')!;
    assert.equal(dex.state, 'unwatched');
    assert.equal(dex.endReason, 'forgotten');
    assert.equal(dex.recoveredAt, null);
    assert.equal(dex.closedAt, now);
    assert.equal(dex.restart, null);
    assert.equal(market.state, 'unknown');
    assert.equal(market.endReason, 'restart');
    assert.equal(control.recoveredAt, START + 5_000);
    // 确认 healthy 不再为已收敛事件写入 healthySeenAt
    h2.recorder.healthy('dex', now + 1000);
    h2.recorder.flush(now + 1000);
    h2.close();

    // 幂等重开：再次启动不应改写已收敛的 closedAt
    const firstClosedAt = dex.closedAt;
    now += 120_000;
    const h3 = openWith(['dex']);
    const dexAgain = h3.query({ range: '24h', key: 'dex' }).items[0]!;
    assert.equal(dexAgain.closedAt, firstClosedAt);
    assert.equal(dexAgain.state, 'unwatched');
    h3.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
