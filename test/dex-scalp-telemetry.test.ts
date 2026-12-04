// 剥头皮全链路下单与链路延时遥测（docs/dexspread.md 第 57 节）：
// - 双分辨率直方图（1 分钟 + 1 小时）精度、负值/常量/损坏 JSON、互斥分段查询、内存增量合并与重启零重复计数；
// - 订单遥测表写入、flip 四分支单次实单入账、零成交开仓单入账、启动幂等回填、旁路失败不阻断实盘、14 天清理；
// - 引擎缓存与立即失效、routePage 参数严格校验、零外网请求以及 SQLite 向后兼容（user_version 保持 0）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { createBinanceScalpFeed } from '../src/varlighter/binance-scalp-feed.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import { EntropyExecStream } from '../src/varlighter/entropy-exec.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import type { LowLatencySocket } from '../src/varlighter/low-latency-ws.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import { createScalpTrader, SCALP_LIVE_ACTIVE_KEY, SCALP_LIVE_CONFIG_KEY, SCALP_LIVE_HISTORY_KEY, SCALP_LIVE_OPEN_MISSES_KEY, type ScalpClosedTrade, type ScalpLiveCandidate, type ScalpLiveOrder, type ScalpLivePosition } from '../src/varlighter/scalp-live.ts';
import { DEFAULT_SCALP_LIVE_LIMITS, SCALP_PRESET_MAP } from '../src/varlighter/scalp.ts';
import {
  PendingLinkHist,
  SCALP_LINK_METRICS,
  SCALP_TELEMETRY_HOUR_MS,
  SCALP_TELEMETRY_MINUTE_MS,
  SCALP_TELEMETRY_RETENTION_DAYS,
  addLinkSample,
  addStoredHistRow,
  collectBackfillScalpOrders,
  createHistAccumulator,
  createLinkBucket,
  decodeHistBins,
  encodeHistBins,
  floorMinute,
  histToDist,
  planLinkHistSegments,
  summarizeScalpOrders,
  toStoredScalpOrder,
  type HistAccumulator,
  type ScalpLinkMetric,
  type StoredScalpOrder,
} from '../src/varlighter/scalp-telemetry.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import type { ScalpTelemetryView } from '../src/varlighter/views.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('链路直方图：正负区间与单点常量分位精度、损坏 JSON 防御跳过', () => {
  const bConst = createLinkBucket();
  for (let i = 0; i < 50; i++) addLinkSample(bConst, 17);
  const accConst = createHistAccumulator();
  addStoredHistRow(accConst, { minVal: bConst.min, maxVal: bConst.max, bins: encodeHistBins(bConst.bins) });
  assert.deepEqual(histToDist(accConst), { n: 50, min: 17, p50: 17, p90: 17, max: 17 });

  // 负时钟差与低毫秒精细区间
  const rawSamples: number[] = [];
  const bMix = createLinkBucket();
  for (let i = 0; i < 100; i++) {
    const v = -12 + i * 0.4; // [-12, 27.6]
    rawSamples.push(v);
    addLinkSample(bMix, v);
  }
  rawSamples.sort((a, b) => a - b);
  const exactP50 = rawSamples[Math.floor(0.5 * rawSamples.length)]!;
  const exactP90 = rawSamples[Math.floor(0.9 * rawSamples.length)]!;
  const accMix = createHistAccumulator();
  assert.equal(addStoredHistRow(accMix, { minVal: bMix.min, maxVal: bMix.max, bins: encodeHistBins(bMix.bins) }), true);
  const dist = histToDist(accMix);
  assert.equal(dist.n, 100);
  assert.equal(dist.min, -12);
  assert.equal(dist.max, 27.6);
  assert.ok(Math.abs(dist.p50! - exactP50) <= 1.0, `p50=${dist.p50} vs exact=${exactP50}`);
  assert.ok(Math.abs(dist.p90! - exactP90) <= 1.0, `p90=${dist.p90} vs exact=${exactP90}`);

  // 损坏 JSON、奇数长度、非法桶索引、倒挂 min/max 均安全跳过
  assert.equal(decodeHistBins('{bad'), null);
  assert.equal(decodeHistBins('[1,2,3]'), null);
  assert.equal(decodeHistBins('[-1,5]'), null);
  assert.equal(decodeHistBins('[99999,5]'), null);
  assert.equal(decodeHistBins('[1,0]'), null);
  assert.equal(addStoredHistRow(accMix, { minVal: 50, maxVal: 10, bins: '[1,5]' }), false);
  assert.equal(addStoredHistRow(accMix, { minVal: 1, maxVal: 10, bins: '{corrupt' }), false);
  assert.equal(accMix.n, 100);
});

test('双分辨率链路直方图：分钟+整点无重无漏、跨重启累加不重算、写盘失败保留有界增量', () => {
  const dir = tempDir('tp-scalp-hist-');
  const file = join(dir, 'varlighter.sqlite');
  try {
    const baseHour = Date.UTC(2026, 11, 1, 10, 0, 0);
    const store = openVarLighterStore(file);
    try {
      // 模拟跨 4 小时样本：10:30 (20ms x10), 11:15 (30ms x10), 12:45 (40ms x10), 13:10 (50ms x10)
      const pending = new PendingLinkHist(5);
      for (let i = 0; i < 10; i++) pending.add(baseHour + 30 * SCALP_TELEMETRY_MINUTE_MS, 'feed_adj', 20);
      for (let i = 0; i < 10; i++) pending.add(baseHour + 75 * SCALP_TELEMETRY_MINUTE_MS, 'feed_adj', 30);
      for (let i = 0; i < 10; i++) pending.add(baseHour + 165 * SCALP_TELEMETRY_MINUTE_MS, 'feed_adj', 40);
      // 第一次 flush（时间来到 13:05，10:30/11:15/12:45 都已完成）
      const batch1 = pending.readyToFlush(baseHour + 185 * SCALP_TELEMETRY_MINUTE_MS, false);
      store.mergeScalpLinkHist(batch1);
      pending.ackFlushed(batch1);
      assert.equal(pending.hasPending(), false);

      // 分钟内重启：同一 12:45 再落 10 条 40ms，验证 read-merge-upsert 增量相加（20 条而非覆盖成 10 条）
      const pendingRestart = new PendingLinkHist(5);
      for (let i = 0; i < 10; i++) pendingRestart.add(baseHour + 165 * SCALP_TELEMETRY_MINUTE_MS, 'feed_adj', 40);
      const batchRestart = pendingRestart.readyToFlush(baseHour + 185 * SCALP_TELEMETRY_MINUTE_MS, true);
      store.mergeScalpLinkHist(batchRestart);
      pendingRestart.ackFlushed(batchRestart);

      // 当前分钟 13:10 仍在内存中未落盘
      for (let i = 0; i < 10; i++) pendingRestart.add(baseHour + 190 * SCALP_TELEMETRY_MINUTE_MS, 'feed_adj', 50);

      // 查询 [10:30, 13:10]：段 1 分钟 [10:30,10:59] + 段 2 整点 [11:00,12:00] + 段 3 分钟 [13:00,13:10] + pending 13:10
      const segs = planLinkHistSegments(baseHour + 30 * SCALP_TELEMETRY_MINUTE_MS, baseHour + 190 * SCALP_TELEMETRY_MINUTE_MS);
      assert.deepEqual(segs.minuteRanges, [
        [baseHour + 30 * SCALP_TELEMETRY_MINUTE_MS, baseHour + 59 * SCALP_TELEMETRY_MINUTE_MS],
        [baseHour + 180 * SCALP_TELEMETRY_MINUTE_MS, baseHour + 190 * SCALP_TELEMETRY_MINUTE_MS],
      ]);
      assert.deepEqual(segs.hourRange, [baseHour + SCALP_TELEMETRY_HOUR_MS, baseHour + 3 * SCALP_TELEMETRY_HOUR_MS]);

      const accs = Object.fromEntries(SCALP_LINK_METRICS.map(m => [m, createHistAccumulator()])) as Record<ScalpLinkMetric, HistAccumulator>;
      for (const [s, e] of segs.minuteRanges) {
        for (const row of store.scalpLinkHistRange(60, s, e)) addStoredHistRow(accs[row.metric], row);
      }
      if (segs.hourRange) {
        for (const row of store.scalpLinkHistRange(3600, segs.hourRange[0], segs.hourRange[1] - SCALP_TELEMETRY_HOUR_MS)) {
          addStoredHistRow(accs[row.metric], row);
        }
      }
      pendingRestart.mergeInto(segs.fromMin, segs.toMin, accs);
      const dist = histToDist(accs.feed_adj);
      // 总计：10(20ms) + 10(30ms) + 20(40ms) + 10(50ms) = 50 条
      assert.equal(dist.n, 50);
      assert.equal(dist.min, 20);
      assert.equal(dist.max, 50);
      assert.ok(Math.abs(dist.p50! - 40) <= 2, `p50=${dist.p50}`);
      assert.ok(Math.abs(dist.p90! - 50) <= 2, `p90=${dist.p90}`);

      // 未落盘超上限时丢弃最旧分钟，防写盘持续失败导致内存增长
      const bounded = new PendingLinkHist(3);
      for (let m = 0; m < 6; m++) bounded.add(baseHour + m * SCALP_TELEMETRY_MINUTE_MS, 'hl_ping', 10 + m);
      const allPending = bounded.readyToFlush(baseHour + 10 * SCALP_TELEMETRY_MINUTE_MS, true);
      assert.equal(allPending.length, 3);
      assert.equal(allPending[0]!.minuteAt, baseHour + 3 * SCALP_TELEMETRY_MINUTE_MS);

      // 14 天清理
      const deleted = store.pruneScalpLinkHist(baseHour + (SCALP_TELEMETRY_RETENTION_DAYS + 1) * 86_400_000);
      assert.ok(deleted > 0);
      assert.equal(store.earliestScalpLinkAt().feed, null);
    } finally {
      store.close();
    }
    // 核实 user_version 保持 0，兼容旧版本打开
    const rawDb = new DatabaseSync(file, { readOnly: true });
    try {
      const uv = (rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      assert.equal(uv, 0);
    } finally { rawDb.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('实盘结算回调：flip 建新仓只发 1 笔规范实单、零成交开仓单入账、回调抛错绝不阻断实盘状态机', async () => {
  const dir = tempDir('tp-scalp-live-cb-');
  try {
    const store = openVarLighterStore(join(dir, 'varlighter.sqlite'));
    try {
      const keys = createLiveKeysStore(dir);
      keys.set('entropy_scalp', { address: '0x' + 'ab'.repeat(20), privateKey: '0x' + '11'.repeat(32) });
      const market: MarketSpec = {
        venue: 'entropy', symbol: 'NVDA', name: 'NVDA', coin: 'io:NVDA', id: 1,
        sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.2,
        deployerFeeScale: 1, growthMode: 'enabled', mark: 100, index: 100, fundingHourly: 0,
      };
      const cand: ScalpLiveCandidate = {
        pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', binanceSymbol: 'NVDAUSDT', quoteAsset: 'USDT',
        entropy: { venue: 'entropy', symbol: 'NVDA', market }, entropyCoin: 'io:NVDA',
      };
      let clock = Date.UTC(2026, 11, 4, 15, 0, 0);
      const binHistory: { at: number; price: number }[] = [{ at: clock, price: 100 }];
      const entHistory: { at: number; price: number }[] = [{ at: clock, price: 100 }];
      const quoteAt = (hist: { at: number; price: number }[], at: number) => {
        let hit = hist[0]!;
        for (const pt of hist) if (pt.at <= at) hit = pt;
        return { bid: hit.price - 0.01, ask: hit.price + 0.01, at: hit.at };
      };
      const outcomes: { fillAll?: boolean; fillQty?: number; avgPrice: number | null; note: string; iocMiss?: true }[] = [
        // 1) 开仓零成交 IOC miss
        { fillAll: false, avgPrice: null, note: 'Order could not immediately match', iocMiss: true },
        // 2) 开仓全成
        { fillAll: true, avgPrice: 100.01, note: '已成交' },
        // 3) 反手全成（平旧仓 + 开反向新仓）-> 应只触发 1 次回调，qty 与 filledQty 均为整单数量
        { fillAll: true, avgPrice: 100.12, note: '已成交' },
      ];
      const recorded: { pairKey: string; order: ScalpLiveOrder }[] = [];
      let shouldThrowOnCallback = true;

      const trader = createScalpTrader({
        store,
        keys,
        now: () => clock,
        monoNow: () => clock,
        log: () => {},
        trader: () => ({
          place: async req => {
            const next = outcomes.shift()!;
            clock += 200;
            return {
              kind: 'done',
              filledQty: next.fillQty !== undefined ? next.fillQty : (next.fillAll ? req.qty : 0),
              avgPrice: next.avgPrice,
              note: next.note,
              ackAt: clock,
              confirmAt: clock,
              confirmSource: 'sync',
              prepMs: 3,
              httpMs: 197,
              totalMs: 200,
              submitTransport: 'ws',
              ...(next.iocMiss ? { iocMiss: true as const } : {}),
            };
          },
          resolve: async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'none' }),
        }),
        venueProblem: () => null,
        candidateOf: key => key === cand.pairKey ? cand : undefined,
        leadQuoteAt: (_sym, at) => quoteAt(binHistory, at),
        entropyQuoteAt: (_leg, at) => quoteAt(entHistory, at),
        takerFeeBps: () => 0.2,
        account: () => ({ at: clock, snapshot: { equity: 5000, collateral: 5000, available: 4500, unrealizedPnl: 0, positions: [], accountMode: 'disabled' } }),
        readAccount: async () => ({ equity: 5000, collateral: 5000, available: 4500, unrealizedPnl: 0, positions: [], accountMode: 'disabled' }),
        signalFor: () => new AbortController().signal,
        onOrderRecorded: (pairKey, order) => {
          recorded.push({ pairKey, order });
          if (shouldThrowOnCallback) {
            shouldThrowOnCallback = false;
            throw new Error('simulated telemetry callback failure');
          }
        },
      });

      const preset = SCALP_PRESET_MAP.get('sndk_balanced')!;
      trader.updateConfig({
        on: true,
        limits: DEFAULT_SCALP_LIVE_LIMITS,
        pairs: { [cand.pairKey]: { enabled: true, presetId: preset.id, ...preset.params, triggerBps: 8, exitBps: 8, exit: 'flip', notionalUsd: 500, cooldownSec: 0 } },
      }, k => k === cand.pairKey ? cand : undefined);

      // 1) 触发开仓零成交（同时注入回调抛错，验证不阻断后续发单）
      clock += 100;
      binHistory.push({ at: clock, price: 100.12 });
      trader.onLeadTick(cand, clock);
      await trader.idle();
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0]!.order.role, 'open');
      assert.equal(recorded[0]!.order.filledQty, 0);
      assert.equal(recorded[0]!.order.iocMiss, true);
      assert.equal(trader.active().length, 0);

      // 2) 再次触发开仓全成（先让 100.0 稳定超过 windowMs=1000ms，再脉冲到 100.12）
      clock += 2_000;
      binHistory.push({ at: clock, price: 100.0 });
      entHistory.push({ at: clock, price: 100.0 });
      clock += 1_200;
      binHistory.push({ at: clock, price: 100.12 });
      trader.onLeadTick(cand, clock);
      await trader.idle();
      assert.equal(recorded.length, 2);
      assert.equal(recorded[1]!.order.role, 'open');
      assert.ok(recorded[1]!.order.filledQty > 4.9);
      const openQty = recorded[1]!.order.filledQty;
      assert.equal(trader.active().length, 1);

      // 3) 反向脉冲触发 flip（平旧仓 + 开反向新仓）
      clock += 2_000;
      entHistory.push({ at: clock, price: 100.12 });
      binHistory.push({ at: clock, price: 100.12 });
      clock += 1_200;
      binHistory.push({ at: clock, price: 99.98 });
      trader.onLeadTick(cand, clock);
      await trader.idle();
      assert.equal(recorded.length, 3, 'flip 应仅触发一次规范实单回调');
      assert.equal(recorded[2]!.order.role, 'flip');
      assert.ok(recorded[2]!.order.qty > openQty * 1.9, `flip qty=${recorded[2]!.order.qty} 应含平仓与反手新开两段`);
      assert.equal(recorded[2]!.order.filledQty, recorded[2]!.order.qty);
      assert.equal(trader.active().length, 1);
      assert.equal(trader.active()[0]!.side, 'sell');

      // 4) flip 零成交分支（IOC miss）、部分成交分支（< priorRem）与人工平仓（close）各只发 1 笔规范实单
      outcomes.push(
        { fillAll: false, avgPrice: null, note: 'Order could not immediately match', iocMiss: true },
        { fillQty: 1.5, avgPrice: 100.10, note: '部分成交' },
        { fillAll: true, avgPrice: 100.09, note: '已成交' },
      );
      clock += 2_000;
      entHistory.push({ at: clock, price: 99.98 });
      binHistory.push({ at: clock, price: 99.98 });
      clock += 1_200;
      binHistory.push({ at: clock, price: 100.12 });
      trader.onLeadTick(cand, clock);
      await trader.idle();
      assert.equal(recorded.length, 4, 'flip 零成交应仅触发一次回调');
      assert.equal(recorded[3]!.order.role, 'flip');
      assert.equal(recorded[3]!.order.filledQty, 0);
      assert.equal(recorded[3]!.order.iocMiss, true);

      // 紧接着 IOC miss 无需等 1 秒，部分成交 1.5（小于原持仓）仍保持 open 且仅触发 1 次回调
      clock += 100;
      binHistory.push({ at: clock, price: 100.13 });
      trader.onLeadTick(cand, clock);
      await trader.idle();
      assert.equal(recorded.length, 5, 'flip 部分成交应仅触发一次回调');
      assert.equal(recorded[4]!.order.role, 'flip');
      assert.equal(recorded[4]!.order.filledQty, 1.5);
      assert.equal(trader.active().length, 1);

      const activeId = trader.active()[0]!.id;
      trader.manualClose({ id: activeId });
      await trader.idle();
      assert.equal(recorded.length, 6, 'close 应触发一次回调');
      assert.equal(recorded[5]!.order.role, 'close');
      assert.ok(recorded[5]!.order.filledQty > 0);
      assert.equal(trader.active().length, 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('启动幂等回填 + 引擎 GET /api/varlighter/scalp/telemetry 参数校验、时间窗口过滤、缓存失效与零外网请求', async () => {
  const dir = tempDir('tp-scalp-engine-tel-');
  const file = join(dir, 'varlighter.sqlite');
  let clock = Date.UTC(2026, 11, 4, 18, 0, 0);
  let networkCalls = 0;
  try {
    const seedStore = openVarLighterStore(file);
    // 预置升级前的 2 笔历史成交（含跨仓同一 clientId 的 flip 拆单）与 1 笔零成交开仓单，覆盖 30 分钟与 30 小时前
    const tRecent = clock - 30 * 60_000;
    const tOld = clock - 30 * 3_600_000;
    const seedHistory: ScalpClosedTrade[] = [
      {
        id: 'h-1', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', entropySymbol: 'io:NVDA',
        side: 'buy', openedAt: tRecent - 10_000, closedAt: tRecent, qty: 2, entryPrice: 100, exitPrice: 100.1,
        notionalUsd: 200, grossUsd: 0.2, feesUsd: 0.01, netUsd: 0.19, netBps: 9.5, reason: 'flip', estimated: false,
        orders: [
          { role: 'open', side: 'buy', clientId: 2 ** 45 + 1, qty: 2, filledQty: 2, expectedPrice: 100, limitPrice: 100.02, avgPrice: 100.01, slippageBps: 1.0, leadMoveBps: 8, signalAt: tRecent - 10_700, sentAt: tRecent - 10_680, ackAt: tRecent - 10_010, confirmAt: tRecent - 10_000, confirmSource: 'sync', status: '已成交', prepMs: 4, httpMs: 670, totalMs: 680, submitTransport: 'ws' },
          { role: 'flip', side: 'sell', clientId: 2 ** 45 + 2, qty: 2, filledQty: 2, expectedPrice: 100.1, limitPrice: 100.08, avgPrice: 100.1, slippageBps: 0.0, leadMoveBps: -9, signalAt: tRecent - 720, sentAt: tRecent - 700, ackAt: tRecent - 10, confirmAt: tRecent, confirmSource: 'sync', status: '已成交', prepMs: 5, httpMs: 690, totalMs: 700, submitTransport: 'ws' },
        ],
      },
      {
        id: 'h-2', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', entropySymbol: 'io:NVDA',
        side: 'sell', openedAt: tRecent, closedAt: tRecent + 5_000, qty: 2, entryPrice: 100.1, exitPrice: 100.0,
        notionalUsd: 200, grossUsd: 0.2, feesUsd: 0.01, netUsd: 0.19, netBps: 9.5, reason: 'reverse', estimated: false,
        orders: [
          // 同一 clientId 的另一半 flip：回填时应合并为 qty=4, filledQty=4 且只计 1 笔
          { role: 'flip', side: 'sell', clientId: 2 ** 45 + 2, qty: 2, filledQty: 2, expectedPrice: 100.1, limitPrice: 100.08, avgPrice: 100.1, slippageBps: 0.0, leadMoveBps: -9, signalAt: tRecent - 720, sentAt: tRecent - 700, ackAt: tRecent - 10, confirmAt: tRecent, confirmSource: 'sync', status: '已成交', prepMs: 5, httpMs: 690, totalMs: 700, submitTransport: 'ws' },
          { role: 'close', side: 'buy', clientId: 2 ** 45 + 3, qty: 2, filledQty: 2, expectedPrice: 100.0, limitPrice: 100.3, avgPrice: 100.02, slippageBps: 2.0, leadMoveBps: 0, signalAt: tRecent + 4_200, sentAt: tRecent + 4_220, ackAt: tRecent + 4_990, confirmAt: tRecent + 5_000, confirmSource: 'sync', status: '已成交', prepMs: 6, httpMs: 770, totalMs: 780, submitTransport: 'ws' },
        ],
      },
    ];
    seedStore.setState(SCALP_LIVE_CONFIG_KEY, { on: false, limits: DEFAULT_SCALP_LIVE_LIMITS, pairs: {} }, clock);
    seedStore.setState(SCALP_LIVE_HISTORY_KEY, seedHistory, clock);
    seedStore.setState(SCALP_LIVE_OPEN_MISSES_KEY, [{
      pairKey: 'binance:SNDKUSDT|entropy:SNDK',
      order: { role: 'open', side: 'buy', clientId: 2 ** 45 + 4, qty: 5, filledQty: 0, expectedPrice: 60, limitPrice: 60.02, avgPrice: null, slippageBps: null, leadMoveBps: 10, signalAt: tOld - 900, sentAt: tOld - 880, ackAt: tOld - 10, confirmAt: tOld, confirmSource: 'sync', status: 'Order could not immediately match', prepMs: 7, httpMs: 870, totalMs: 880, submitTransport: 'ws', iocMiss: true },
    }], clock);
    // 预置两条不同时间段的链路延时直方图
    const b1 = createLinkBucket(), b2 = createLinkBucket(), bPing = createLinkBucket();
    addLinkSample(b1, 15);
    addLinkSample(b2, 45);
    addLinkSample(bPing, 6.2);
    seedStore.mergeScalpLinkHist([
      { minuteAt: floorMinute(tRecent), metric: 'feed_adj', bucket: b1 },
      { minuteAt: floorMinute(tRecent), metric: 'feed_raw', bucket: b1 },
      { minuteAt: floorMinute(tRecent), metric: 'hl_ping', bucket: bPing },
      { minuteAt: floorMinute(tOld), metric: 'feed_adj', bucket: b2 },
      { minuteAt: floorMinute(tOld), metric: 'feed_raw', bucket: b2 },
    ]);
    seedStore.close();

    const store = openVarLighterStore(file);
    const keys = createLiveKeysStore(dir);
    const engine = createVarLighterEngine({
      store,
      liveKeys: keys,
      now: () => clock,
      monoNow: () => clock,
      fetchImpl: async () => { networkCalls++; throw new Error('must not fetch'); },
      connect: () => { networkCalls++; throw new Error('must not connect'); },
    });
    const views = varLighterViews({ engine, error: null });
    try {
      // 1) 参数严格校验（未知参数、越界 hours/limit、非法 symbol）
      for (const query of [
        [['foo', '1']],
        [['hours', '0']],
        [['hours', '337']],
        [['hours', '1.5']],
        [['limit', '201']],
        [['limit', '-1']],
        [['symbol', 'lighter:NVDA|entropy:NVDA']],
      ] as [string, string][][]) {
        const res = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query, noFetch: true }, () => {});
        assert.equal(res.status, 400, JSON.stringify(query));
      }

      // 2) hours=1 只包含近 30 分钟的 3 笔订单（flip 已合并 qty=4）和 1 条 feed_adj=15ms + hl_ping=6.2ms
      const r1 = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(r1.status, 200);
      const v1 = r1.body as ScalpTelemetryView;
      assert.equal(v1.hours, 1);
      assert.equal(v1.summary.sent, 3);
      assert.equal(v1.summary.filled, 3);
      assert.equal(v1.summary.iocMiss, 0);
      assert.equal(v1.summary.slippageBps.mean, 1.0);
      assert.equal(v1.ordersTotal, 3);
      assert.equal(v1.ordersShown, 3);
      const flipRow = v1.orders.find(o => o.clientId === 2 ** 45 + 2)!;
      assert.equal(flipRow.qty, 4);
      assert.equal(flipRow.filledQty, 4);
      assert.equal(v1.link.feedAdjustedMs.n, 1);
      assert.equal(v1.link.feedAdjustedMs.p50, 15);
      assert.equal(v1.link.execPingRttMs.n, 1);
      assert.equal(v1.link.execPingRttMs.p50, 6.2);

      // 3) hours=72 纳入 30 小时前的零成交开仓单与 45ms 链路样本，且 telemetrySince === 启动时刻（诚实覆盖）
      const r72 = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '72']], noFetch: true }, () => {});
      assert.equal(r72.status, 200);
      const v72 = r72.body as ScalpTelemetryView;
      assert.equal(v72.summary.sent, 4);
      assert.equal(v72.summary.filled, 3);
      assert.equal(v72.summary.iocMiss, 1);
      assert.equal(v72.link.feedAdjustedMs.n, 2);
      assert.equal(v72.telemetrySince, clock);
      assert.ok(v72.earliestOrderAt !== null && v72.earliestOrderAt < v72.telemetrySince!);

      // 4) symbol 过滤与 limit=0
      const rSym = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '72'], ['symbol', 'binance:SNDKUSDT|entropy:SNDK'], ['limit', '0']], noFetch: true }, () => {});
      assert.equal(rSym.status, 200);
      const vSym = rSym.body as ScalpTelemetryView;
      assert.equal(vSym.summary.sent, 1);
      assert.equal(vSym.summary.iocMiss, 1);
      assert.equal(vSym.ordersShown, 0);
      assert.equal(vSym.ordersTotal, 1);
      assert.equal(vSym.orders.length, 0);

      // 5) 零外网请求确认
      assert.equal(networkCalls, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('采集回调：Binance onLagSample 与 EntropyExecStream onPingRtt 输出正确样本且抛错不影响行情/连接', async () => {
  const stop = new AbortController();
  let t = 1_700_000_000_000;
  let feedSocket: LowLatencySocket | null = null;
  const lagEvents: { rawMs: number | null; queueMs: number | null; wireRawMs: number | null; clockOffsetMs: number | null }[] = [];
  const feed = createBinanceScalpFeed({
    fetchImpl: (async (url: string | URL) => {
      if (String(url).includes('exchangeInfo')) {
        return Response.json({ symbols: [{ symbol: 'NVDAUSDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT' }] });
      }
      return Response.json({ serverTime: t + 10 });
    }) as typeof fetch,
    connect: () => {
      const sock: LowLatencySocket = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => { sock.readyState = 3; } };
      feedSocket = sock;
      return sock;
    },
    now: () => t,
    monoNow: () => t,
    stopSignal: stop.signal,
    onLagSample: sample => {
      lagEvents.push({ rawMs: sample.rawMs, queueMs: sample.queueMs, wireRawMs: sample.wireRawMs, clockOffsetMs: sample.clockOffsetMs });
      throw new Error('boom');
    },
  });
  feed.setEntropyMarkets([{ venue: 'entropy', id: 1, symbol: 'NVDA', coin: 'io:NVDA', name: 'NVDA', mark: 100, index: 100, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.2 }]);
  feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
  feed.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(feedSocket, '应已建立 Binance WS 连接');
  (feedSocket as LowLatencySocket).onopen?.({});
  feed.tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  t += 100;
  (feedSocket as LowLatencySocket).onmessage?.({ data: JSON.stringify({ e: 'bookTicker', u: 100, s: 'NVDAUSDT', b: '140.0', a: '140.1', T: t - 14, E: t - 9 }) });
  assert.equal(lagEvents.length, 1);
  assert.equal(lagEvents[0]!.rawMs, 14);
  assert.equal(lagEvents[0]!.queueMs, 5);
  assert.equal(lagEvents[0]!.wireRawMs, 9);
  assert.equal(lagEvents[0]!.clockOffsetMs, 10);
  // 回调抛错后行情照常入顶档
  assert.deepEqual(feed.top('NVDAUSDT', t), { bid: 140.0, ask: 140.1, at: t });
  feed.close();

  // EntropyExecStream onPingRtt
  let execSocket: SocketLike | null = null;
  let execNow = 1_700_000_060_000;
  let execMono = 1_000;
  const pings: { at: number; rtt: number }[] = [];
  const exec = new EntropyExecStream({
    connect: () => {
      const sock: SocketLike = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => { sock.readyState = 3; } };
      execSocket = sock;
      return sock;
    },
    now: () => execNow,
    monoNow: () => execMono,
    onPingRtt: (at, rtt) => {
      pings.push({ at, rtt });
      throw new Error('boom');
    },
  });
  exec.start();
  assert.ok(execSocket, '应已建立 EntropyExecStream 连接');
  (execSocket as SocketLike).onopen?.({});
  execNow += 15_000;
  execMono += 15_000;
  (exec as unknown as { tick(): void }).tick();
  execNow += 8;
  execMono += 8.4;
  (execSocket as SocketLike).onmessage?.({ data: JSON.stringify({ channel: 'pong' }) });
  assert.equal(pings.length, 1);
  assert.equal(pings[0]!.at, execNow);
  assert.ok(Math.abs(pings[0]!.rtt - 8.4) < 0.01);
  assert.equal(exec.status().connected, true);
  exec.close();
});

test('订单汇总边界：fillRate、filled+iocMiss+otherZero 恒等、截断标志与回填去重', () => {
  const rows: StoredScalpOrder[] = [
    { clientId: 1, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'open', side: 'buy', qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 100.1, avgPrice: 100.05, slippageBps: 5, leadMoveBps: 8, signalAt: 900, sentAt: 1000, ackAt: 1500, confirmAt: 1600, confirmSource: 'sync', status: '已成交', prepMs: 4, httpMs: 500, totalMs: 600, submitTransport: 'ws', iocMiss: false },
    { clientId: 2, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'open', side: 'buy', qty: 1, filledQty: 0, expectedPrice: 100, limitPrice: 100.1, avgPrice: null, slippageBps: null, leadMoveBps: 8, signalAt: 1900, sentAt: 2000, ackAt: 2700, confirmAt: 2800, confirmSource: 'sync', status: 'Order could not immediately match', prepMs: 5, httpMs: 700, totalMs: 800, submitTransport: 'ws', iocMiss: true },
    { clientId: 3, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'close', side: 'sell', qty: 1, filledQty: 0, expectedPrice: 100, limitPrice: 99.7, avgPrice: null, slippageBps: null, leadMoveBps: 0, signalAt: 2900, sentAt: 3000, ackAt: 3900, confirmAt: 4000, confirmSource: 'sync', status: 'insufficient margin', prepMs: 6, httpMs: 900, totalMs: null, submitTransport: 'http', iocMiss: false },
  ];
  const s = summarizeScalpOrders(rows, true);
  assert.equal(s.sent, 3);
  assert.equal(s.filled + s.iocMiss + s.otherZero, s.sent);
  assert.deepEqual([s.filled, s.iocMiss, s.otherZero], [1, 1, 1]);
  assert.equal(s.totalMs.p50, 800);
  assert.equal(s.totalMs.p90, 1000);
  assert.equal(s.slippageBps.n, 1);
  assert.equal(s.slippageBps.mean, 5);
  assert.equal(s.truncated, true);

  // collectBackfillScalpOrders 过滤 14 天以前旧订单且去重
  const backfilled = collectBackfillScalpOrders(
    [{ pairKey: 'binance:NVDAUSDT|entropy:NVDA', orders: [{ role: 'flip', side: 'sell', clientId: 10, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 99.9, avgPrice: 100, slippageBps: 0, leadMoveBps: -8, signalAt: 5000, sentAt: 5010, ackAt: 5500, confirmAt: 5510, confirmSource: 'sync', status: '已成交' }] }],
    [{ pairKey: 'binance:NVDAUSDT|entropy:NVDA', orders: [{ role: 'flip', side: 'sell', clientId: 10, qty: 2, filledQty: 2, expectedPrice: 100, limitPrice: 99.9, avgPrice: 100, slippageBps: 0, leadMoveBps: -8, signalAt: 5000, sentAt: 5010, ackAt: 5500, confirmAt: 5510, confirmSource: 'sync', status: '已成交' }, { role: 'open', side: 'buy', clientId: 9, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 100.1, avgPrice: 100, slippageBps: 0, leadMoveBps: 8, signalAt: 100, sentAt: 100, ackAt: 200, confirmAt: 200, confirmSource: 'sync', status: '已成交' }] }],
    [],
    4000,
  );
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0]!.clientId, 10);
  assert.equal(backfilled[0]!.qty, 3);
  assert.equal(backfilled[0]!.filledQty, 3);

  // 未知用途不污染 byRole.open
  const unknown = toStoredScalpOrder('binance:NVDAUSDT|entropy:NVDA', {
    role: 'custom_role' as unknown as 'open',
    side: 'buy', clientId: 11, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 100.1, avgPrice: 100,
    slippageBps: 0, leadMoveBps: 0, signalAt: 1000, sentAt: 1000, ackAt: 1100, confirmAt: 1100, confirmSource: 'sync', status: '已成交',
  });
  assert.equal(unknown?.role, 'custom_role');
  const sumUnknown = summarizeScalpOrders([unknown!], false);
  assert.equal(sumUnknown.sent, 1);
  assert.equal(sumUnknown.byRole.open.sent, 0);
});

test('P1 回归：非整点起始样本跨整点查询时 firstFeedInWindowAt/firstExecInWindowAt 保持真实分钟时刻而非截断到整点', async () => {
  const dir = tempDir('tp-scalp-p1-minute-');
  const file = join(dir, 'varlighter.sqlite');
  try {
    const startMin = Date.UTC(2026, 11, 4, 11, 45, 0);
    const queryNow = Date.UTC(2026, 11, 4, 13, 10, 0);
    const seed = openVarLighterStore(file);
    try {
      const bFeed = createLinkBucket(), bPing = createLinkBucket();
      addLinkSample(bFeed, 18);
      addLinkSample(bPing, 6.5);
      seed.mergeScalpLinkHist([
        { minuteAt: startMin, metric: 'feed_adj', bucket: bFeed },
        { minuteAt: startMin, metric: 'feed_raw', bucket: bFeed },
        { minuteAt: startMin, metric: 'hl_ping', bucket: bPing },
      ]);
      seed.setState('scalpTelemetrySince', startMin, startMin);
    } finally { seed.close(); }

    const store = openVarLighterStore(file);
    const keys = createLiveKeysStore(dir);
    const engine = createVarLighterEngine({ store, liveKeys: keys, now: () => queryNow, monoNow: () => queryNow });
    const views = varLighterViews({ engine, error: null });
    try {
      // hours=24 在 13:10 查询时，11:00 落入 segs.hourRange（res=3600），但 firstFeedInWindowAt 须精确等于 11:45
      const res = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '24']], noFetch: true }, () => {});
      assert.equal(res.status, 200);
      const view = res.body as ScalpTelemetryView;
      assert.equal(view.link.feedAdjustedMs.n, 1);
      assert.equal(view.link.earliestFeedAt, startMin);
      assert.equal(view.link.firstFeedInWindowAt, startMin, '不能被 res=3600 截断到 11:00');
      assert.equal(view.link.earliestExecAt, startMin);
      assert.equal(view.link.firstExecInWindowAt, startMin, '不能被 res=3600 截断到 11:00');
      assert.ok(view.link.firstFeedInWindowAt! >= view.telemetrySince!);
    } finally { engine.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('引擎缓存命中/过期/时钟回拨失效、写盘失败暂存补写、直方图失败重试、停服刷出当前分钟与回填失败隔离', async () => {
  const dir = tempDir('tp-scalp-cache-fail-');
  const file = join(dir, 'varlighter.sqlite');
  let clock = Date.UTC(2026, 11, 4, 15, 20, 30);
  const scalpAddr = '0x' + 'ab'.repeat(20);
  const scalpKey = '0x' + '11'.repeat(32);
  const market: MarketSpec = {
    venue: 'entropy', symbol: 'NVDA', name: 'NVDA', coin: 'io:NVDA', id: 1,
    sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.2,
    deployerFeeScale: 1, growthMode: 'enabled', mark: 100, index: 100, fundingHourly: 0,
  };
  try {
    const keys = createLiveKeysStore(dir);
    keys.set('entropy_scalp', { address: scalpAddr, privateKey: scalpKey });
    const seed = openVarLighterStore(file);
    try {
      const activePos: ScalpLivePosition = {
        id: 'pos-fail-retry-1',
        pairKey: 'binance:NVDAUSDT|entropy:NVDA',
        symbol: 'NVDA',
        leadVenue: 'binance',
        leadSymbol: 'NVDAUSDT',
        leadMarketId: null,
        entropySymbol: 'io:NVDA',
        entropyCode: 'NVDA',
        entropyMarketId: 1,
        accountHash: keys.read().keys.entropy_scalp ? 'stub' : 'stub',
        market,
        side: 'buy',
        state: 'open',
        openedAt: clock - 10_000,
        updatedAt: clock - 10_000,
        qty: 2,
        entryQuote: 200,
        exitQty: 0,
        exitQuote: 0,
        feesUsd: 0.01,
        estimated: false,
        plan: {
          notionalUsd: 200, limitBps: 2, maxHoldSec: 300, exit: 'reverse', exitBps: 8,
          followShare: 0.5, windowMs: 1000, feeBps: 0.2, closeSlippageBps: 30, cooldownSec: 0, presetId: 'nvda_conservative_rev',
        },
        pending: null,
        tries: 0,
        retryAt: 0,
        closeReason: null,
        closeSignalAt: null,
        note: '',
        orders: [],
      };
      // 使用与 livekeys.accountHashOf 一致的真实指纹
      const { accountHashOf } = await import('../src/varlighter/livekeys.ts');
      activePos.accountHash = accountHashOf('entropy_scalp', keys.read().keys)!;
      const preset = SCALP_PRESET_MAP.get('nvda_conservative_rev')!;
      seed.setState(SCALP_LIVE_CONFIG_KEY, {
        on: true,
        limits: DEFAULT_SCALP_LIVE_LIMITS,
        pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, presetId: 'custom', ...preset.params, triggerBps: 100 } },
      }, clock);
      seed.setState(SCALP_LIVE_ACTIVE_KEY, [activePos], clock);
    } finally { seed.close(); }

    const store = openVarLighterStore(file);
    let summaryReads = 0;
    let failNextOrderWrite = false;
    let orderWriteFailures = 0;
    let failNextHistWrite = false;
    let histWriteFailures = 0;
    const origSummary = store.scalpOrderSummaryRows.bind(store);
    const origUpsert = store.upsertScalpOrder.bind(store);
    const origMerge = store.mergeScalpLinkHist.bind(store);
    const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      scalpOrderSummaryRows: (...args: Parameters<typeof store.scalpOrderSummaryRows>) => {
        summaryReads++;
        return origSummary(...args);
      },
      upsertScalpOrder: (order: StoredScalpOrder) => {
        if (failNextOrderWrite) {
          failNextOrderWrite = false;
          orderWriteFailures++;
          throw new Error('SQLITE_BUSY order simulated');
        }
        return origUpsert(order);
      },
      mergeScalpLinkHist: (items: Parameters<typeof store.mergeScalpLinkHist>[0]) => {
        if (failNextHistWrite) {
          failNextHistWrite = false;
          histWriteFailures++;
          throw new Error('SQLITE_BUSY hist simulated');
        }
        return origMerge(items);
      },
    }) as typeof store;

    const binanceSockets: LowLatencySocket[] = [];
    const entropySockets: SocketLike[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      if (url.includes('exchangeInfo')) {
        return Response.json({ symbols: [{ symbol: 'NVDAUSDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT' }] });
      }
      if (url.includes('fapi/v1/time')) {
        return Response.json({ serverTime: clock + 5 });
      }
      if (body.type === 'metaAndAssetCtxs') {
        const dex = body.dex === 'xyz' ? 'xyz' : 'io';
        return Response.json([
          { universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '100.0', oraclePx: '100.0', funding: '0' }],
        ]);
      }
      return Response.json({});
    }) as typeof fetch;

    const engine = createVarLighterEngine({
      store: wrappedStore,
      liveKeys: keys,
      now: () => clock,
      monoNow: () => clock,
      fetchImpl,
      traders: () => ({
        place: async req => {
          clock += 120;
          return { kind: 'done', filledQty: req.qty, avgPrice: 100.0, note: '已成交', ackAt: clock, confirmAt: clock, confirmSource: 'sync', prepMs: 3, httpMs: 117, totalMs: 120, submitTransport: 'ws' };
        },
        resolve: async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'none' }),
      }),
      connect: (url: string) => {
        const sock: LowLatencySocket = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => { sock.readyState = 3; } };
        if (url.includes('fstream.binance.com')) binanceSockets.push(sock);
        else entropySockets.push(sock);
        return sock;
      },
    });
    const views = varLighterViews({ engine, error: null });
    const min1 = floorMinute(clock);
    let min2 = min1;
    try {
      // 1) 同键 10s 内缓存命中（不重复查库），超 10s 与时钟回拨均失效重查
      await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(summaryReads, 1);
      clock += 5_000;
      await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(summaryReads, 1, '10s 内应命中缓存');
      clock += 11_000;
      await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(summaryReads, 2, '超过 10s 应失效重查');
      clock -= 2_000;
      await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(summaryReads, 3, '时钟回拨应立即失效重查');

      // 2) 在真实 engine.loop() 中运行：启动 Binance WS 与 Entropy 盘口 → 注入当前分钟样本 → 触发订单写盘失败补写与直方图落盘失败重试 → 停服刷出当前分钟
      const ac = new AbortController();
      await engine.refreshCatalog(ac.signal, 'entropy');
      let stopLoop = false;
      const loopPromise = engine.loop({
        stopped: () => stopLoop,
        pause: () => new Promise(resolve => setTimeout(resolve, 15)),
      });
      try {
        await routePage(views, { method: 'GET', path: 'scalp', query: [] }, () => {});
        for (let i = 0; i < 30 && binanceSockets.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 15));
        assert.ok(binanceSockets.length >= 1, '应已通过真实引擎建立 Binance WS 连接');
        for (const s of binanceSockets) s.onopen?.({});
        for (const s of entropySockets) {
          s.onopen?.({});
          s.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '99.99', sz: '10' }, { px: '100.01', sz: '10' }] } }) });
        }
        binanceSockets[0]!.onmessage?.({ data: JSON.stringify({ e: 'bookTicker', u: 1001, s: 'NVDAUSDT', b: '99.99', a: '100.01', T: clock - 15, E: clock - 10 }) });
        // 落盘前 SQLite 尚无该分钟行，但遥测视图已通过 pendingLinkHist 实时合并可见
        assert.equal(store.scalpLinkHistRange(60, min1, min1).length, 0);
        clock += 11_000;
        const liveTel = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
        assert.equal((liveTel.body as ScalpTelemetryView).link.feedRawMs.n, 1, '内存未落盘样本应立即参与查询');

        // 3) 注入订单遥测写盘失败：先刷一条新鲜 Entropy BBO，人工平仓仍正常完成不阻断，失败订单暂存 pendingOrderWrites 并立即失效缓存
        for (const s of entropySockets) {
          s.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '99.99', sz: '10' }, { px: '100.01', sz: '10' }] } }) });
        }
        failNextOrderWrite = true;
        const closeRes = await routePage(views, { method: 'POST', path: 'scalp/close', query: [], body: { id: 'pos-fail-retry-1' } }, () => {});
        assert.equal(closeRes.status, 200);
        await engine.scalp()!.idle();
        assert.equal(orderWriteFailures, 1, '必须真正触发 upsertScalpOrder 写盘异常分支');
        assert.equal(engine.scalp()!.active().length, 0, '遥测写盘失败不得阻断实盘平仓结算');
        assert.equal(store.scalpOrdersCount(0, clock + 10_000, null), 0, '失败订单此时尚未落盘');
        const readsBefore = summaryReads;
        await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
        assert.equal(summaryReads, readsBefore + 1, '新单入账（即便落盘暂存）应立即递增 epoch 失效缓存');

        // 4) 推进过 60s 让真实 loop 触发 flushScalpTelemetry(false)：补写订单成功、直方图首次落盘失败并保留在 pendingLinkHist
        failNextHistWrite = true;
        clock += 65_000;
        min2 = floorMinute(clock);
        for (let i = 0; i < 30 && histWriteFailures === 0; i++) await new Promise(resolve => setTimeout(resolve, 15));
        assert.equal(histWriteFailures, 1, '必须真正触发 mergeScalpLinkHist 落盘异常分支');
        // 在当前未结束分钟 min2 再喂 1 条真实样本（u 递增），随后停服测试 finally 中 flushScalpTelemetry(true)
        const openSock = binanceSockets.find(s => s.readyState === 1);
        assert.ok(openSock, '停服前仍应有在线 Binance WS 槽位');
        openSock.onopen?.({});
        openSock.onmessage?.({ data: JSON.stringify({ e: 'bookTicker', u: 1002, s: 'NVDAUSDT', b: '100.00', a: '100.02', T: clock - 20, E: clock - 12 }) });
      } finally {
        stopLoop = true;
        await loopPromise;
      }
    } finally {
      engine.close();
    }

    // 5) 停服后重开只读库核验：失败暂存的平仓订单已补写进 scalp_orders；重试的 min1 与停服刷出的当前分钟 min2 均落盘且无重复计数
    const verifyStore = openVarLighterStore(file);
    try {
      const persistedOrders = verifyStore.scalpOrdersRecent(0, clock + 10_000, null, 10);
      assert.equal(persistedOrders.length, 1, '失败暂存的实盘订单应已补写落盘');
      assert.equal(persistedOrders[0]!.role, 'close');
      assert.equal(persistedOrders[0]!.filledQty, 2);
      const feedRawRows = verifyStore.scalpLinkHistRange(60, min1, min2).filter(r => r.metric === 'feed_raw');
      assert.equal(feedRawRows.reduce((s, r) => s + r.n, 0), 2, '重试分钟与停服当前分钟均已落盘且零重复计数');
      const hourRows = verifyStore.scalpLinkHistRange(3600, Math.floor(min1 / 3_600_000) * 3_600_000, Math.floor(min2 / 3_600_000) * 3_600_000).filter(r => r.metric === 'feed_raw');
      assert.equal(hourRows.reduce((s, r) => s + r.n, 0), 2, '整点聚合表与分钟表样本数严格一致');
    } finally { verifyStore.close(); }

    // 6) 启动回填抛错不阻断引擎启动：先写入非空 openMisses 确保 seedRows.length > 0 且真正调用 backfillScalpOrders
    const seedMiss = openVarLighterStore(file);
    try {
      seedMiss.setState(SCALP_LIVE_OPEN_MISSES_KEY, [{
        pairKey: 'binance:NVDAUSDT|entropy:NVDA',
        order: { role: 'open', side: 'buy', clientId: 2 ** 45 + 777, qty: 1, filledQty: 0, expectedPrice: 100, limitPrice: 100.1, avgPrice: null, slippageBps: null, leadMoveBps: 8, signalAt: clock - 1000, sentAt: clock - 900, ackAt: clock - 100, confirmAt: clock, confirmSource: 'sync', status: 'Order could not immediately match', iocMiss: true },
      }], clock);
    } finally { seedMiss.close(); }

    const store2 = openVarLighterStore(file);
    let backfillCalls = 0;
    const brokenBackfill = Object.assign(Object.create(Object.getPrototypeOf(store2)), store2, {
      backfillScalpOrders: () => {
        backfillCalls++;
        throw new Error('simulated backfill failure');
      },
    }) as typeof store2;
    const engine2 = createVarLighterEngine({ store: brokenBackfill, liveKeys: keys, now: () => clock, monoNow: () => clock });
    try {
      assert.equal(backfillCalls, 1, '必须真正进入并触发 backfillScalpOrders 异常分支');
      const views2 = varLighterViews({ engine: engine2, error: null });
      const res = await routePage(views2, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(res.status, 200);
    } finally { engine2.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
