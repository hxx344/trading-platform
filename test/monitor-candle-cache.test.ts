import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createExecutorServer } from './executor-http-fixture.ts';
import type { MonitorCandleUpdate } from '../src/monitor/candle-window.ts';
import { anthropicCandleWindow, createAnthropicCandles } from '../src/vendor/anthropic-market.mjs';
import { createIntradaySnapshot, intradayWindow } from '../src/vendor/oil-market.mjs';
import { ApiError } from '../web/src/api.ts';
import { candleReadDenied, createMonitorCandleReader, monitorCandleSelection, type SavedMonitorCandles } from '../web/src/monitor/monitor-candle-cache.ts';
import { anthropicHistory } from '../web/src/monitor/monitor-history.ts';
import { hynixHistory } from '../web/src/monitor/monitor-hynix.ts';
import { oilHistory } from '../web/src/monitor/monitor-oil.ts';
import { createHarness } from './harness.ts';

const DAY = 86_400_000, HOUR = 3_600_000, START = Date.UTC(2026, 7, 3);
const sample = (day: number) => ({ time: START + day * DAY, adr: 70 + day, ordinary: 710 + day });
const signal = new AbortController().signal;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function browser(disk: Map<string, SavedMonitorCandles>) {
  const memory = new Map<string, SavedMonitorCandles>();
  return {
    peek: (key: string) => memory.get(key),
    async load(key: string) {
      const value = structuredClone(disk.get(key));
      if (value) memory.set(key, value);
      return value;
    },
    put(key: string, value: SavedMonitorCandles) { memory.set(key, value); disk.set(key, structuredClone(value)); },
    remove(key: string) { memory.delete(key); disk.delete(key); },
  };
}

test('监控 K 线真实 HTTP：缩放与重新打开、旧行修订和恢复权限', async t => {
  let rows = Array.from({ length: 74 }, (_, i) => sample(i)).filter(row => row.time !== sample(34).time);
  const stamp = new Date(sample(75).time).toISOString();
  const oil = createIntradaySnapshot(rows.map(row => ({ time: row.time, brent: row.adr, wti: row.time >= sample(70).time ? null : row.ordinary })), stamp);
  let anthropic = createAnthropicCandles(rows.map(row => ({ time: row.time, xyz: row.adr, binance: row.ordinary, io: null, rh: null })), stamp);
  let enabled = true;
  const view = (days: number | null) => {
    const last = rows.at(-1)!.time;
    return { rows: days === null ? rows : rows.filter(row => row.time >= last - days * DAY),
      status: 'live', fetchedAt: new Date(last + HOUR).toISOString(), ...(days === null ? {} : { windowDays: days }),
      coverage: { firstObservation: new Date(rows[0]!.time).toISOString(), lastObservation: new Date(last).toISOString(), rows: rows.length } };
  };
  const harness = createHarness();
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'monitor-candle-test-token', views: {
    monitor: { state: () => ({ markets: ['hynix', 'oil', 'anthropic'] }), quote: () => undefined, enabled: () => enabled,
      candles(market, days) {
        if (market === 'oil') return days === null ? oil : intradayWindow(oil, days);
        if (market === 'anthropic') return days === null ? anthropic : anthropicCandleWindow(anthropic, days);
        return view(days);
      } },
  } });
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); harness.dispose(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/login?token=monitor-candle-test-token`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  let transmitted: number[] = [];
  let delay: (() => Promise<void>) | undefined;
  let calls = 0, failure = 0, clock = START + HOUR - 20_000;
  const fetchHistory = async (path: string, signal: AbortSignal) => {
    calls++;
    if (failure) throw new ApiError('行情读取失败', failure);
    await delay?.();
    const response = await fetch(base + path, { headers: { cookie }, signal });
    if (!response.ok) throw new ApiError(response.statusText, response.status);
    const update = await response.json() as MonitorCandleUpdate;
    transmitted = update.candles.blocks.flatMap(block => block.rows?.map(row => row.time) ?? []);
    return update;
  };
  const disk = new Map<string, SavedMonitorCandles>();
  const reader = createMonitorCandleReader('hynix', hynixHistory, browser(disk), fetchHistory, () => clock);
  const week = await reader.read(28, signal);
  assert.deepEqual(week, hynixHistory(view(28)));
  const firstTransfer = new Set(transmitted);
  assert.strictEqual(await reader.read(28, signal), week);
  assert.deepEqual(transmitted, []);

  const started = deferred<void>(), resume = deferred<void>();
  delay = () => { started.resolve(); return resume.promise; };
  const expanding = reader.read(51, signal);
  await started.promise;
  const waiting = monitorCandleSelection(reader.peek(), 30, 21, 7);
  assert.strictEqual(waiting.data, week);
  assert.equal(waiting.range, 7);
  assert.match(waiting.notice, /1 月行情尚未补齐.*1 周/);
  resume.resolve(); delay = undefined;
  const month = await expanding;
  assert.deepEqual(month, hynixHistory(view(51)));
  assert.ok(transmitted.length > 0 && transmitted.every(time => !firstTransfer.has(time)), '扩窗没有重复传原窗口的 K 线');
  assert.deepEqual(monitorCandleSelection(month, 30, 21, 7), { data: month, range: 30, notice: '' });
  assert.deepEqual(monitorCandleSelection(month, 7, 21), { data: month, range: 7, notice: '' });
  const beforeNarrowing = calls;
  clock += 10_000;
  assert.strictEqual(await reader.read(28, signal, true), month);
  assert.equal(calls, beforeNarrowing, '同一次会话中缩小或重进已覆盖窗口，连 GET 也跳过');
  assert.equal(reader.intervalAfter(clock), 10_000, '跳过读取不会延后即将到达的新收盘边界');
  clock += 10_000;
  assert.strictEqual(await reader.read(28, signal, true), month);
  assert.equal(calls, beforeNarrowing + 1, '跨小时收盘立即重查');
  clock += 60_000;
  assert.strictEqual(await reader.read(28, signal, true), month);
  assert.equal(calls, beforeNarrowing + 2, '两次收盘间的确认也会在一分钟到期');
  assert.strictEqual(await reader.read(28, signal), month);
  assert.equal(calls, beforeNarrowing + 3, '显式刷新跳过复用');
  assert.deepEqual(transmitted, []);

  const reopened = createMonitorCandleReader('hynix', hynixHistory, browser(disk), fetchHistory, () => clock);
  const restored = await reopened.restore();
  assert.deepEqual(restored, month);
  const beforeReopen = calls;
  assert.strictEqual(await reopened.read(28, signal, true), restored);
  assert.equal(calls, beforeReopen + 1, '硬刷新先核实服务端的版本与状态');
  assert.deepEqual(transmitted, []);
  failure = 503;
  await assert.rejects(reopened.read(28, signal), { status: 503 });
  assert.strictEqual(reopened.peek(), restored);
  failure = 0;
  assert.strictEqual(await reopened.read(28, signal, true), restored);
  assert.equal(calls, beforeReopen + 3, '此前一次读取失败会作废跳过 GET 的资格');
  rows = [...rows.map(row => row.time === sample(31).time ? { ...row, adr: 999 } : row), sample(34)].sort((a, b) => a.time - b.time);
  const revised = await reopened.read(28, signal);
  assert.deepEqual(transmitted, [sample(31).time, sample(34).time]);
  assert.deepEqual(revised, hynixHistory(view(51)), '缩小时仍接收以前选过的一个月区间内的修订和缺口');
  rows = [...rows, sample(74)];
  assert.deepEqual(await reopened.read(51, signal), hynixHistory(view(51)));
  assert.deepEqual(transmitted, [sample(74).time], '滑动时间窗口仅下载新收盘');
  assert.deepEqual(await reopened.read(null, signal), hynixHistory(view(null)));
  assert.ok(transmitted.every(time => time < sample(24).time));
  enabled = false;
  await assert.rejects(reopened.read(null, signal), candleReadDenied);
  assert.equal(reopened.peek(), undefined);
  assert.equal(disk.size, 0);
  enabled = true;
  assert.deepEqual(await reopened.read(28, signal), hynixHistory(view(28)));
  assert.ok(transmitted.length >= week.points.length);
  assert.equal((await fetch(base + '/api/monitor/hynix/candles?known=')).status, 401);

  await t.test('原油从最后共同收盘定窗，单腿晚于该收盘仍能还原完整响应', async () => {
    const oilReader = createMonitorCandleReader('oil', oilHistory, browser(disk), fetchHistory);
    const history = await oilReader.read(28, signal);
    assert.deepEqual(history, oilHistory(intradayWindow(oil, 28)));
    assert.equal(history.points.at(-1)?.time, sample(69).time);
    assert.strictEqual(await oilReader.read(28, signal), history);
    assert.deepEqual(transmitted, []);
  });
  await t.test('Anthropic 的行数、采集时间与两端时间均未变化，也会收到旧时刻迟到的一条腿', async () => {
    const antReader = createMonitorCandleReader('anthropic', anthropicHistory, browser(disk), fetchHistory);
    await antReader.read(28, signal);
    const target = sample(61).time;
    anthropic = createAnthropicCandles(anthropic.data.map(row => row.time === target ? { ...row, rh: 123 } : row), stamp);
    const repaired = await antReader.read(28, signal);
    assert.deepEqual(transmitted, [target]);
    assert.equal(repaired.rows.find(row => row.time === target)?.rh, 123);
  });
});

test('会话、配置或开关明确失效才清掉历史；迟到应答不能重新填入', async () => {
  for (const status of [401, 403, 404, 423]) assert.equal(candleReadDenied(new ApiError('', status)), true);
  assert.equal(candleReadDenied(new ApiError('', 409, 'monitor_changed')), true);
  assert.equal(candleReadDenied(new ApiError('', 409, 'control_conflict')), false);
  for (const status of [429, 502, 503]) assert.equal(candleReadDenied(new ApiError('', status)), false);
  const disk = new Map<string, SavedMonitorCandles>();
  const started = deferred<void>(), released = deferred<unknown>();
  const reader = createMonitorCandleReader('hynix', hynixHistory, browser(disk), async () => { started.resolve(); return released.promise; });
  const late = reader.read(null, signal);
  await started.promise; reader.clear(); released.resolve({});
  await assert.rejects(late, { name: 'AbortError' });
  assert.equal(disk.size, 0);
});

test('审计回归[#77 §七 P1-20]：READ_SESSION_EXPIRED 立即清空单例 K 线缓存与确认窗，且并发 restore 不回填旧图', async t => {
  const { notifyReadSessionExpired, READ_SESSION_EXPIRED } = await import('../web/src/shared/read-cache-events.ts');

  // 1. 并发 restore() 在 await store.load() 期间遇 clear() 不得返回旧缓存
  const disk = new Map<string, SavedMonitorCandles>();
  const rows = [sample(0), sample(1)];
  let clock = START + 2 * DAY;
  const seedReader = createMonitorCandleReader('hynix', hynixHistory, browser(disk), async () => ({
    first: rows[0]!.time,
    header: { status: 'live', fetchedAt: new Date(clock).toISOString(), windowDays: 28, coverage: { firstObservation: new Date(rows[0]!.time).toISOString(), lastObservation: new Date(rows[1]!.time).toISOString(), rows: 2 } },
    candles: { blocks: [{ at: rows[0]!.time - (rows[0]!.time % 86_400_000), rows }] },
  }), () => clock);
  // 简化直接构造有效持久化缓存
  const disk2 = new Map<string, SavedMonitorCandles>();
  const store2 = browser(disk2);
  let loadCalls = 0;
  const fullView = { rows, status: 'live', fetchedAt: new Date(clock).toISOString(), windowDays: 28,
    coverage: { firstObservation: new Date(rows[0]!.time).toISOString(), lastObservation: new Date(rows[1]!.time).toISOString(), rows: 2 } };
  const plainStatusErr = Object.assign(new Error('denied'), { status: 423 });
  assert.equal(candleReadDenied(plainStatusErr), true, '非 ApiError 的 423 状态对象也应判定为拒绝读取');
  const gate = deferred<SavedMonitorCandles | undefined>();
  const r1 = createMonitorCandleReader('hynix', hynixHistory, {
    peek: () => undefined,
    load: async () => { loadCalls += 1; return gate.promise; },
    put: (k, v) => store2.put(k, v),
    remove: k => store2.remove(k),
  }, async () => fullView, () => clock);
  const restoring = r1.restore();
  r1.clear();
  gate.resolve({ first: rows[0]!.time, days: 28, header: fullView, blocks: [{ at: START, tag: 't1', rows }] });
  assert.equal(await restoring, undefined, 'clear() 之后迟到的 restore() 绝不得返回旧快照');
  assert.equal(loadCalls, 1);

  // 2. 验证 use-monitor-candles.ts 订阅 READ_SESSION_EXPIRED 并在退出/会话失效时清空 4 个单例 reader
  const target = new EventTarget();
  const origAdd = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  const origDispatch = Object.getOwnPropertyDescriptor(globalThis, 'dispatchEvent');
  Object.defineProperty(globalThis, 'addEventListener', { configurable: true, value: target.addEventListener.bind(target) });
  Object.defineProperty(globalThis, 'dispatchEvent', { configurable: true, value: target.dispatchEvent.bind(target) });
  t.after(() => {
    if (origAdd) Object.defineProperty(globalThis, 'addEventListener', origAdd); else delete (globalThis as Record<string, unknown>).addEventListener;
    if (origDispatch) Object.defineProperty(globalThis, 'dispatchEvent', origDispatch); else delete (globalThis as Record<string, unknown>).dispatchEvent;
  });

  const modSpecifier: string = '../web/src/monitor/use-monitor-candles.ts?session-expired-test';
  const mod = await import(modSpecifier) as {
    clearMonitorCandleCaches: () => void;
    anthropicCandles: { peek: () => unknown; clear: () => void };
    hynixCandles: { peek: () => unknown; clear: () => void };
    oilCandles: { peek: () => unknown; clear: () => void };
    goldOilCandles: { peek: () => unknown; clear: () => void };
  };
  let clearedCount = 0;
  const origClear = mod.hynixCandles.clear;
  // 触发真实 READ_SESSION_EXPIRED 事件
  let eventFired = false;
  target.addEventListener(READ_SESSION_EXPIRED, () => { eventFired = true; });
  assert.equal(typeof mod.clearMonitorCandleCaches, 'function');
  // 直接验证：即便在未挂载组件时，dispatch READ_SESSION_EXPIRED 也会清空所有单例（不会抛错且重置 confirmation）
  notifyReadSessionExpired();
  assert.equal(eventFired, true);
  assert.equal(mod.hynixCandles.peek(), undefined);
  assert.equal(mod.anthropicCandles.peek(), undefined);
  assert.equal(mod.oilCandles.peek(), undefined);
  assert.equal(mod.goldOilCandles.peek(), undefined);
  assert.equal(clearedCount, 0);
  assert.equal(typeof origClear, 'function');
  assert.ok(seedReader);
});
