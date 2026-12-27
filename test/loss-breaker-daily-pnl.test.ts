import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivJob, ExDivPosition } from '../src/exdiv-arb/types.ts';
import { collectDailyLoss } from '../src/service/analytics/daily-loss.ts';
import type { PnlAttributionCollectors } from '../src/service/analytics/pnl-attribution.ts';

const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 26, 16);
const NOON = START + 12 * 3_600_000;
const daily = (netUsd: number | null, coverage: 'complete' | 'partial' | 'missing' = 'complete') => ({ netUsd, coverage, note: null });

const snapshot = (netUsd: number | null, dayStartMs = START) => ({ dayStartMs, netUsd, complete: netUsd !== null, note: netUsd === null ? '缺少 WETH 价格' : null });

test('熔断只读各引擎当日接口，不调用展示历史', async () => {
  const forbidden = () => { throw new Error('不应读取展示历史'); };
  const collectors = {
    apyxExec: { state: forbidden, history: forbidden, dailyRealized: () => daily(-80) },
    apyxFlashLoop: { state: forbidden, history: forbidden, dailyRealized: () => daily(-20) },
    options: { running: () => true, performance: forbidden, dailyRealized: () => daily(-5) },
    exdivArb: { state: forbidden, dailyRealized: () => daily(null, 'missing') },
  } as unknown as PnlAttributionCollectors;
  const { sources } = await collectDailyLoss(collectors, START, NOON);
  assert.deepEqual(sources.map(s => [s.module, s.coverage, s.netUsd]), [
    ['apyx-exec', 'complete', -80],
    ['apyx-flash-loop', 'complete', -20],
    ['options', 'complete', -5],
    ['exdiv-arb', 'missing', null],
  ]);
});

test('当日接口缺失或抛错时标缺失，不回退展示列表', async () => {
  const collectors = {
    apyxExec: { state: () => ({}), history: () => { throw new Error('不应回退'); } },
    options: { running: () => true, performance: () => ({ groups: [] }), dailyRealized: () => { throw new Error('账本锁住'); } },
  } as unknown as PnlAttributionCollectors;
  const { sources } = await collectDailyLoss(collectors, START, NOON);
  assert.deepEqual(sources.map(s => [s.module, s.coverage, s.netUsd]), [
    ['apyx-exec', 'missing', null],
    ['options', 'missing', null],
  ]);
});

test('MEV 离线、旧 Worker 和跨日快照均不当作零', async () => {
  const state = (raw: unknown) => ({ mevState: () => raw }) as PnlAttributionCollectors;
  const ready = { setup: { stage: 'ready' }, dailyLoss: snapshot(0) };
  assert.equal((await collectDailyLoss(state(ready), START, NOON)).sources[0]?.coverage, 'complete');
  for (const raw of [
    { ...ready, worker: { status: 'offline', stale: true } },
    { setup: { stage: 'none', remote: true, error: 'connect failed' } },
    { setup: { stage: 'ready' } },
    { setup: { stage: 'ready' }, dailyLoss: snapshot(0, START - DAY) },
    { setup: { stage: 'ready' }, dailyLoss: snapshot(null) },
    { ...ready, worker: { status: 'incompatible', stale: false } },
  ]) {
    const { sources } = await collectDailyLoss(state(raw), START, NOON);
    assert.deepEqual(sources.map(s => [s.coverage, s.netUsd]), [['missing', null]]);
  }
  const degraded = (await collectDailyLoss(state({ ...ready, dailyLoss: snapshot(-80), worker: { status: 'degraded', stale: false } }), START, NOON)).sources[0]!;
  assert.deepEqual([degraded.coverage, degraded.netUsd], ['partial', -80]);
  assert.equal((await collectDailyLoss(state({ setup: { stage: 'none' } }), START, NOON)).sources.length, 0);
});

test('引擎给出净额但声明不完整时标部分，亏损照计', async () => {
  const dailyLoss = { dayStartMs: START, netUsd: -80, complete: false, note: '另有 1 笔交易等待最终确认' };
  const collectors = {
    mevState: () => ({ setup: { stage: 'ready' }, dailyLoss }),
    dex: { readLive: async () => ({ dailyLoss }), readMaker: async () => ({ dailyLoss: { ...dailyLoss, netUsd: null } }) },
  } as unknown as PnlAttributionCollectors;
  const { sources } = await collectDailyLoss(collectors, START, NOON);
  const of = (module: string) => { const s = sources.find(item => item.module === module)!; return [s.coverage, s.netUsd, s.note]; };
  assert.deepEqual(of('mev'), ['partial', -80, dailyLoss.note]);
  assert.deepEqual(of('dex-live'), ['partial', -80, dailyLoss.note]);
  assert.deepEqual(of('dex-maker'), ['missing', null, dailyLoss.note]);
});

test('DEX 使用完整当日字段，且不请求顺势短线七天汇总', async () => {
  let scalpReads = 0;
  const collectors = {
    dex: {
      readLive: async () => ({ dailyLoss: snapshot(-80) }),
      readMaker: async () => ({ dailyLoss: snapshot(-20) }),
      readScalpProfit: async () => { scalpReads++; throw new Error('不应读取'); },
    },
  } as PnlAttributionCollectors;
  const { sources } = await collectDailyLoss(collectors, START, NOON);
  assert.deepEqual(sources.map(s => [s.module, s.coverage, s.netUsd]), [
    ['dex-live', 'complete', -80],
    ['dex-maker', 'complete', -20],
    ['dex-scalp', 'uncovered', null],
  ]);
  assert.equal(scalpReads, 0);

  collectors.dex!.readLive = async () => ({ trades: [{ netUsd: 0 }] });
  const old = await collectDailyLoss(collectors, START, NOON);
  assert.deepEqual(old.sources.find(s => s.module === 'dex-live'), {
    module: 'dex-live', label: 'DEX 价差实盘', coverage: 'missing', netUsd: null,
    note: 'DEX 当日净额缺失或统计日不一致，DEX 进程需升级',
  });
});

test('除息当日平仓不受最近任务数量影响，缺手续费时始终标缺失', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-daily-'));
  const store = openExDivStore(dir, () => NOON);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(store.dailyRealized(START, START + DAY), { coverage: 'complete', netUsd: 0, note: null });

  store.upsertJob({
    id: 'close-today', requestId: 'close-today', eventId: 'event', positionId: 'pos', action: 'close', mode: 'live',
    source: 'manual', status: 'completed', notionalLeg1Usd: 100, message: null, createdAt: NOON, updatedAt: NOON,
    legs: [{ id: 'leg', jobId: 'close-today', legIndex: 1, clientOrderId: 'close-leg', status: 'filled', filledQty: '1', feeUsd: null, updatedAt: NOON }],
  } as unknown as ExDivJob);
  for (let i = 0; i < 45; i++) {
    store.upsertJob({
      id: `open-${i}`, requestId: `open-${i}`, eventId: 'event', positionId: null, action: 'open', mode: 'live',
      source: 'manual', status: 'completed', notionalLeg1Usd: 100, message: null, createdAt: NOON + i + 1, updatedAt: NOON + i + 1, legs: [],
    } as unknown as ExDivJob);
  }
  assert.equal(store.dailyRealized(START, START + DAY).coverage, 'missing');
  assert.equal(store.dailyRealized(START - DAY, START).coverage, 'complete');
});

test('除息人工结束和部分减仓活动标缺失，模拟盘不污染实盘', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-daily-position-'));
  const store = openExDivStore(dir, () => NOON);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const position = (id: string, mode: 'live' | 'shadow', patch: Partial<ExDivPosition>) => store.upsertPosition({
    id, eventId: 'event', eventName: 'event', path: 'A', mode, status: 'closed',
    leg1Venue: 'binance', leg1Symbol: 'KORUUSDT', leg1Side: 'short', leg1Qty: '0', leg1EntryPrice: 1, leg1ClosePrice: 1,
    leg2Venue: 'binance', leg2Symbol: 'EWYUSDT', leg2Side: 'long', leg2Qty: '0', leg2EntryPrice: 1, leg2ClosePrice: 1,
    notionalLeg1Usd: 100, estimatedPnlUsd: null, realizedPnlUsd: -10, attentionReason: null,
    openedAt: START - DAY, closedAt: NOON, updatedAt: NOON, ...patch,
  } as ExDivPosition);
  position('shadow', 'shadow', {});
  assert.deepEqual(store.dailyRealized(START, START + DAY), { coverage: 'complete', netUsd: 0, note: null });
  position('live-partial', 'live', { status: 'open', closedAt: null, realizedPnlUsd: -5 });
  assert.equal(store.dailyRealized(START, START + DAY).coverage, 'missing');
  position('live-closed', 'live', {});
  assert.equal(store.dailyRealized(START, START + DAY).coverage, 'missing');
});
