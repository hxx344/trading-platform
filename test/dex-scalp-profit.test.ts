// 剥头皮盈利曲线与 90 天平仓流水（docs/dexspread.md 第 61 节）：
// - 三代返佣拆账守恒（v0.174 无返佣 / v0.175 80% / v0.176 130% 负净费率）；
// - 首笔即亏、同毫秒合并与双口径最大回撤、保峰谷降采样极值/终点/回撤恒等、超上限截断取最新；
// - SQLite 向后兼容（user_version 保持 0）、启动幂等回填与独立 scalpTradesSince、90 天分批清理；
// - 真实引擎缓存与时钟回拨失效、写盘/回填失败隔离、内存待写合并去重、停服刷盘、严格参数校验与零外网请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import type { LowLatencySocket } from '../src/varlighter/low-latency-ws.ts';
import { accountHashOf, createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import {
  SCALP_LIVE_ACTIVE_KEY,
  SCALP_LIVE_CONFIG_KEY,
  SCALP_LIVE_HISTORY_KEY,
  type ScalpClosedTrade,
  type ScalpLivePosition,
} from '../src/varlighter/scalp-live.ts';
import { DEFAULT_SCALP_LIVE_LIMITS, SCALP_PRESET_MAP } from '../src/varlighter/scalp.ts';
import {
  SCALP_PROFIT_HOUR_MS,
  SCALP_PROFIT_MAX_SCAN,
  SCALP_PROFIT_RETENTION_DAYS,
  buildScalpProfitSeries,
  collectBackfillScalpTrades,
  downsampleScalpProfitPoints,
  mergePendingScalpTrades,
  toStoredScalpTrade,
  type StoredScalpTrade,
} from '../src/varlighter/scalp-profit.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import type { ScalpProfitView } from '../src/varlighter/views.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTrade(overrides: Partial<StoredScalpTrade> & { id: string; closedAt: number; netUsd: number }): StoredScalpTrade {
  const grossUsd = overrides.grossUsd ?? overrides.netUsd;
  const grossFeesUsd = overrides.grossFeesUsd ?? 0.086;
  const rebateUsd = overrides.rebateUsd ?? 0;
  const feesUsd = overrides.feesUsd ?? (grossFeesUsd - rebateUsd);
  const netBeforeRebateUsd = overrides.netBeforeRebateUsd ?? (overrides.netUsd - rebateUsd);
  const notionalUsd = overrides.notionalUsd ?? 500;
  return {
    pairKey: 'binance:SNDKUSDT|entropy:SNDK',
    symbol: 'SNDK',
    entropySymbol: 'io:SNDK',
    side: 'buy',
    openedAt: overrides.closedAt - 15_000,
    qty: 8,
    entryPrice: 61,
    exitPrice: 61.1,
    notionalUsd,
    grossUsd,
    feesUsd,
    grossFeesUsd,
    rebateUsd,
    netBeforeRebateUsd,
    netBeforeRebateBps: notionalUsd > 0 ? (netBeforeRebateUsd / notionalUsd) * 10_000 : 0,
    netBps: notionalUsd > 0 ? (overrides.netUsd / notionalUsd) * 10_000 : 0,
    reason: 'flip',
    estimated: false,
    ...overrides,
  };
}

test('toStoredScalpTrade：兼容 0% / 80% / 130% 负净费率三代记录并保持费用返佣守恒', () => {
  // v0.174 无返佣字段旧记录
  const legacy: ScalpClosedTrade = {
    id: 't-old', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', entropySymbol: 'io:NVDA',
    side: 'buy', openedAt: 1_000, closedAt: 11_000, qty: 2, entryPrice: 140, exitPrice: 140.5, notionalUsd: 280,
    grossUsd: 1.0, feesUsd: 0.05, netUsd: 0.95, netBps: 33.93, reason: 'reverse', estimated: false, orders: [],
  };
  const sLegacy = toStoredScalpTrade(legacy);
  assert.ok(sLegacy);
  assert.equal(sLegacy.grossFeesUsd, 0.05);
  assert.equal(sLegacy.rebateUsd, 0);
  assert.equal(sLegacy.netBeforeRebateUsd, 0.95);
  assert.ok(Math.abs((sLegacy.grossFeesUsd - sLegacy.rebateUsd) - sLegacy.feesUsd) < 1e-9);
  assert.ok(Math.abs((sLegacy.netBeforeRebateUsd + sLegacy.rebateUsd) - sLegacy.netUsd) < 1e-9);

  // v0.175 80% 返佣
  const t80: ScalpClosedTrade = {
    ...legacy, id: 't-80', grossUsd: 1.0, grossFeesUsd: 0.1, rebateUsd: 0.08, feesUsd: 0.02,
    netBeforeRebateUsd: 0.9, netBeforeRebateBps: 32.14, netUsd: 0.98, netBps: 35.0,
  };
  const s80 = toStoredScalpTrade(t80);
  assert.ok(s80);
  assert.equal(s80.rebateUsd, 0.08);
  assert.equal(s80.netBeforeRebateUsd, 0.9);
  assert.equal(s80.netUsd, 0.98);

  // v0.176 130% 返佣（负净手续费）
  const t130: ScalpClosedTrade = {
    ...legacy, id: 't-130', grossUsd: 0.5, grossFeesUsd: 0.1, rebateUsd: 0.13, feesUsd: -0.03,
    netBeforeRebateUsd: 0.4, netBeforeRebateBps: 14.29, netUsd: 0.53, netBps: 18.93,
  };
  const s130 = toStoredScalpTrade(t130);
  assert.ok(s130);
  assert.equal(s130.feesUsd, -0.03);
  assert.ok(Math.abs((s130.grossFeesUsd - s130.rebateUsd) - s130.feesUsd) < 1e-9);
  assert.ok(Math.abs((s130.netBeforeRebateUsd + s130.rebateUsd) - s130.netUsd) < 1e-9);

  // 局部残缺记录（仅含 rebateUsd 或仅含 grossFeesUsd）：互补推导保持守恒
  const onlyRebate = toStoredScalpTrade({ ...legacy, id: 't-only-reb', grossUsd: 1.0, feesUsd: 0.02, rebateUsd: 0.08, netUsd: 0.98 });
  assert.ok(onlyRebate);
  assert.ok(Math.abs(onlyRebate.grossFeesUsd - 0.10) < 1e-9);
  assert.ok(Math.abs((onlyRebate.grossFeesUsd - onlyRebate.rebateUsd) - onlyRebate.feesUsd) < 1e-9);
  assert.ok(Math.abs((onlyRebate.netBeforeRebateUsd + onlyRebate.rebateUsd) - onlyRebate.netUsd) < 1e-9);

  const onlyGross = toStoredScalpTrade({ ...legacy, id: 't-only-gross', grossUsd: 1.0, feesUsd: 0.02, grossFeesUsd: 0.10, netUsd: 0.98 });
  assert.ok(onlyGross);
  assert.ok(Math.abs(onlyGross.rebateUsd - 0.08) < 1e-9);
  assert.ok(Math.abs((onlyGross.grossFeesUsd - onlyGross.rebateUsd) - onlyGross.feesUsd) < 1e-9);
  assert.ok(Math.abs((onlyGross.netBeforeRebateUsd + onlyGross.rebateUsd) - onlyGross.netUsd) < 1e-9);

  // 非法记录安全返回 null
  assert.equal(toStoredScalpTrade(null), null);
  assert.equal(toStoredScalpTrade({ ...legacy, id: '' }), null);
  assert.equal(toStoredScalpTrade({ ...legacy, netUsd: Number.NaN }), null);
  assert.equal(toStoredScalpTrade({ ...legacy, closedAt: -1 }), null);
});

test('buildScalpProfitSeries：首笔即亏、同毫秒合并与双口径最大回撤、平局不误计亏损', () => {
  const rows: StoredScalpTrade[] = [
    // 第 1 笔直接亏损：从峰值 0 起算回撤
    makeTrade({ id: 'a1', closedAt: 100_000, grossUsd: -2.0, grossFeesUsd: 0.1, rebateUsd: 0.13, feesUsd: -0.03, netBeforeRebateUsd: -2.1, netUsd: -1.97, reason: 'reverse' }),
    // 第 2、3 笔同毫秒：先大亏 -3 再反弹 +4，同刻合并点应保留最深回撤
    makeTrade({ id: 'a2', closedAt: 200_000, grossUsd: -3.0, grossFeesUsd: 0.1, rebateUsd: 0.13, feesUsd: -0.03, netBeforeRebateUsd: -3.1, netUsd: -2.97, reason: 'timeout' }),
    makeTrade({ id: 'a3', closedAt: 200_000, grossUsd: 4.0, grossFeesUsd: 0.1, rebateUsd: 0.13, feesUsd: -0.03, netBeforeRebateUsd: 3.9, netUsd: 4.03, reason: 'flip' }),
    // 第 4 笔平局（netUsd = 0）
    makeTrade({ id: 'a4', closedAt: 300_000, grossUsd: -0.03, grossFeesUsd: 0.1, rebateUsd: 0.13, feesUsd: -0.03, netBeforeRebateUsd: -0.13, netUsd: 0, reason: 'manual' }),
    // 第 5 笔大赚创新高
    makeTrade({ id: 'a5', closedAt: 400_000, grossUsd: 5.0, grossFeesUsd: 0.1, rebateUsd: 0.13, feesUsd: -0.03, netBeforeRebateUsd: 4.9, netUsd: 5.03, reason: 'trail' }),
  ];

  const { summary, points, downsampled } = buildScalpProfitSeries(rows, 300, false);
  assert.equal(downsampled, false);
  assert.equal(summary.trades, 5);
  assert.equal(summary.wins, 2);
  assert.equal(summary.losses, 2);
  assert.equal(summary.flat, 1);
  assert.equal(summary.wins + summary.losses + summary.flat, summary.trades);
  assert.ok(Math.abs(summary.netUsd - (-1.97 - 2.97 + 4.03 + 0 + 5.03)) < 1e-9);
  assert.ok(Math.abs(summary.netBeforeRebateUsd - (-2.1 - 3.1 + 3.9 - 0.13 + 4.9)) < 1e-9);
  assert.ok(Math.abs((summary.netBeforeRebateUsd + summary.rebateUsd) - summary.netUsd) < 1e-9);
  // 返后最深回撤出现在 a2 后：cum = -4.94（峰值 0），返前最深回撤出现在 a2 后：cum = -5.20（峰值 0）
  assert.ok(Math.abs(summary.maxDrawdownUsd - 4.94) < 1e-9);
  assert.ok(Math.abs(summary.maxDrawdownBeforeRebateUsd - 5.20) < 1e-9);
  assert.ok(summary.profitFactor !== null && Math.abs(summary.profitFactor - ((4.03 + 5.03) / (1.97 + 2.97))) < 1e-9);

  // 同毫秒合并后严格递增为 4 个点
  assert.equal(points.length, 4);
  for (let i = 1; i < points.length; i++) assert.ok(points[i]!.t > points[i - 1]!.t);
  assert.equal(points[1]!.count, 2);
  assert.equal(points[1]!.cumTrades, 3);
  assert.equal(points[1]!.pairKey, undefined, '同刻多笔合并应省略单笔元数据');
  assert.ok(Math.abs(points[1]!.drawdownNetUsd - (-4.94)) < 1e-9, '同刻合并应保留刻内最深回撤');
  assert.ok(Math.abs(points.at(-1)!.cumNetUsd - summary.netUsd) < 1e-9);

  // 全部盈利时 profitFactor 为 null，grossLossUsd 为 0
  const allWin = buildScalpProfitSeries([makeTrade({ id: 'w1', closedAt: 1000, netUsd: 2.5 })], 300);
  assert.equal(allWin.summary.profitFactor, null);
  assert.equal(allWin.summary.grossProfitUsd, 2.5);
  assert.equal(allWin.summary.grossLossUsd, 0);
  assert.equal(allWin.summary.maxDrawdownUsd, 0);

  // 空数组边界、withoutTop5Usd、medianHoldMs、byReason 及原型键防碰撞
  const empty = buildScalpProfitSeries([], 300);
  assert.equal(empty.summary.trades, 0);
  assert.equal(empty.summary.winRate, null);
  assert.equal(empty.summary.medianHoldMs, null);
  assert.equal(empty.summary.withoutTop5Usd, 0);
  assert.deepEqual(empty.points, []);

  const sixRows = [
    makeTrade({ id: 's1', openedAt: 100_000, closedAt: 105_000, netUsd: 10, reason: 'flip' }),
    makeTrade({ id: 's2', openedAt: 200_000, closedAt: 210_000, netUsd: 8, reason: 'flip' }),
    makeTrade({ id: 's3', openedAt: 300_000, closedAt: 320_000, netUsd: 6, reason: 'trail' }),
    makeTrade({ id: 's4', openedAt: 400_000, closedAt: 430_000, netUsd: 4, reason: 'constructor' }),
    makeTrade({ id: 's5', openedAt: 500_000, closedAt: 540_000, netUsd: 2, reason: 'reverse' }),
    makeTrade({ id: 's6', openedAt: 600_000, closedAt: 650_000, netUsd: -1, reason: 'timeout' }),
  ];
  const six = buildScalpProfitSeries(sixRows, 300);
  assert.equal(six.summary.withoutTop5Usd, -1, '去 Top5 应等于剩余 1 笔的净盈亏');
  assert.equal(six.summary.medianHoldMs, 30_000, '6 笔持有 [5s,10s,20s,30s,40s,50s] 中位索引 3 为 30s');
  assert.equal(six.summary.byReason.flip?.trades, 2);
  assert.equal(six.summary.byReason.flip?.netUsd, 18);
  assert.equal(six.summary.byReason['constructor']?.trades, 1, '原型同名 reason 键安全计数');
});

test('downsampleScalpProfitPoints：保峰谷压缩严格守恒终点、全局极值、双口径最大回撤与时间递增', () => {
  const trades: StoredScalpTrade[] = [];
  for (let i = 0; i < 1_200; i++) {
    let delta = Math.sin(i / 17) * 0.4 + 0.05;
    let rebate = 0.08;
    // 在 320 制造尖峰，在 610 制造返后最深回撤，在 910 制造高返佣低返前双口径背离谷底
    if (i === 320) delta = 28.0;
    if (i === 610) delta = -42.0;
    if (i === 910) { delta = -8.0; rebate = 20.0; }
    const grossFeesUsd = 0.06;
    const feesUsd = grossFeesUsd - rebate;
    const grossUsd = delta + feesUsd;
    trades.push(makeTrade({
      id: `ds-${String(i).padStart(4, '0')}`,
      closedAt: 1_700_000_000_000 + i * 5_000,
      grossUsd,
      grossFeesUsd,
      rebateUsd: rebate,
      feesUsd,
      netBeforeRebateUsd: delta - rebate,
      netUsd: delta,
    }));
  }

  const full = buildScalpProfitSeries(trades, 2_000);
  assert.equal(full.downsampled, false);
  const fullMaxNet = Math.max(...full.points.map(p => p.cumNetUsd));
  const fullMinNet = Math.min(...full.points.map(p => p.cumNetUsd));
  const fullMaxBefore = Math.max(...full.points.map(p => p.cumNetBeforeRebateUsd));
  const fullMinBefore = Math.min(...full.points.map(p => p.cumNetBeforeRebateUsd));

  for (const budget of [120, 30, 8, 5, 1]) {
    const res = downsampleScalpProfitPoints(full.points, budget);
    assert.equal(res.downsampled, true);
    assert.ok(res.points.length <= budget && res.points.length >= 1, `budget=${budget} actual=${res.points.length}`);
    for (let i = 1; i < res.points.length; i++) assert.ok(res.points[i]!.t > res.points[i - 1]!.t);
    assert.equal(res.points.at(-1)!.cumNetUsd, full.summary.netUsd, `budget=${budget} 终点必一致`);
    if (budget >= 4) {
      assert.equal(Math.max(...res.points.map(p => p.cumNetUsd)), fullMaxNet, `budget=${budget} 全局最高峰必保留`);
      assert.equal(Math.min(...res.points.map(p => p.cumNetUsd)), fullMinNet, `budget=${budget} 全局最低谷必保留`);
      assert.ok(Math.abs(Math.min(...res.points.map(p => p.drawdownNetUsd)) - (-full.summary.maxDrawdownUsd)) < 1e-9, `budget=${budget} 含返佣最深回撤必保留`);
    }
    if (budget >= 5) {
      assert.equal(res.points[0]!.t, full.points[0]!.t, `budget=${budget} 首点必保留`);
    }
    if (budget >= 6) {
      assert.ok(Math.abs(Math.min(...res.points.map(p => p.drawdownBeforeRebateUsd)) - (-full.summary.maxDrawdownBeforeRebateUsd)) < 1e-9, `budget=${budget} 返前最深回撤必保留`);
    }
    if (budget >= 8) {
      assert.equal(Math.max(...res.points.map(p => p.cumNetBeforeRebateUsd)), fullMaxBefore, `budget=${budget} 返前全局最高峰必保留`);
      assert.equal(Math.min(...res.points.map(p => p.cumNetBeforeRebateUsd)), fullMinBefore, `budget=${budget} 返前全局最低谷必保留`);
    }
  }

  // points=0 仅返回空点列且不标降采样
  const zero = downsampleScalpProfitPoints(full.points, 0);
  assert.deepEqual(zero, { points: [], downsampled: false });
});

test('mergePendingScalpTrades：去重合并内存待写成交并在超上限时截取最新窗口', () => {
  const dbRows = [
    makeTrade({ id: 't1', closedAt: 1_000, netUsd: 1 }),
    makeTrade({ id: 't2', closedAt: 2_000, netUsd: 2 }),
    makeTrade({ id: 't3', closedAt: 3_000, netUsd: 3 }),
  ];
  const pending = [
    makeTrade({ id: 't2', closedAt: 2_000, netUsd: 2.5 }), // 同 id 覆盖不重复计数
    makeTrade({ id: 't4', closedAt: 4_000, netUsd: 4 }),   // 新增
    makeTrade({ id: 't5', closedAt: 5_000, netUsd: 5, pairKey: 'binance:NVDAUSDT|entropy:NVDA' }), // 异配对过滤
  ];
  const merged = mergePendingScalpTrades(dbRows, 3, pending, 0, 10_000, 'binance:SNDKUSDT|entropy:SNDK', false, 3);
  assert.equal(merged.truncated, true);
  assert.equal(merged.total, 4);
  assert.deepEqual(merged.rows.map(r => r.id), ['t2', 't3', 't4']);
  assert.equal(merged.rows[0]!.netUsd, 2.5);

  // 已截断输入（dbTotal > dbRows.length）叠加内存待写：保留 truncated=true 且正确累增 total
  const preTrunc = mergePendingScalpTrades(dbRows, 500, [makeTrade({ id: 't6', closedAt: 6_000, netUsd: 6 })], 0, 10_000, 'binance:SNDKUSDT|entropy:SNDK', true, 3);
  assert.equal(preTrunc.truncated, true);
  assert.equal(preTrunc.total, 501);
  assert.deepEqual(preTrunc.rows.map(r => r.id), ['t2', 't3', 't6']);
});

test('store 与回填：user_version 保持 0、幂等回填不覆盖规范行、90 天分批清理与配对按频次排序', () => {
  const dir = tempDir('tp-scalp-profit-store-');
  const file = join(dir, 'varlighter.sqlite');
  try {
    const now = Date.UTC(2026, 11, 5, 10, 0, 0);
    const store = openVarLighterStore(file);
    try {
      const canonical = makeTrade({ id: 't-canon', closedAt: now - 3_600_000, netUsd: 1.23, pairKey: 'binance:NVDAUSDT|entropy:NVDA' });
      store.upsertScalpTrade(canonical);
      const history: ScalpClosedTrade[] = [
        {
          id: 't-canon', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', entropySymbol: 'io:NVDA',
          side: 'buy', openedAt: now - 3_700_000, closedAt: now - 3_600_000, qty: 2, entryPrice: 140, exitPrice: 140.5, notionalUsd: 280,
          grossUsd: 9.99, feesUsd: 0, netUsd: 9.99, netBps: 100, reason: 'flip', estimated: false, orders: [],
        },
        {
          id: 't-backfill', pairKey: 'binance:SNDKUSDT|entropy:SNDK', symbol: 'SNDK', leadVenue: 'binance', entropySymbol: 'io:SNDK',
          side: 'sell', openedAt: now - 7_200_000, closedAt: now - 7_100_000, qty: 8, entryPrice: 61, exitPrice: 60.8, notionalUsd: 488,
          grossUsd: 1.6, feesUsd: 0.04, netUsd: 1.56, netBps: 31.9, reason: 'reverse', estimated: false, orders: [],
        },
        {
          id: 't-expired', pairKey: 'binance:SNDKUSDT|entropy:SNDK', symbol: 'SNDK', leadVenue: 'binance', entropySymbol: 'io:SNDK',
          side: 'buy', openedAt: now - 100 * 86_400_000, closedAt: now - 95 * 86_400_000, qty: 8, entryPrice: 60, exitPrice: 60.1, notionalUsd: 480,
          grossUsd: 0.8, feesUsd: 0.04, netUsd: 0.76, netBps: 15.8, reason: 'flip', estimated: false, orders: [],
        },
      ];
      const seed = collectBackfillScalpTrades(history, now - SCALP_PROFIT_RETENTION_DAYS * 86_400_000);
      assert.deepEqual(seed.map(r => r.id), ['t-backfill', 't-canon'], '超 90 天旧记录不回填');
      assert.equal(store.backfillScalpTrades(seed), 1, '已存在的规范行不覆写');
      assert.equal(store.backfillScalpTrades(seed), 0, '二次回填完全幂等');
      const rows = store.scalpTradesRangeAsc(0, now, null, 10);
      assert.equal(rows.find(r => r.id === 't-canon')?.netUsd, 1.23, 'INSERT OR IGNORE 保留已落盘规范行');

      // 写入 2 条超 90 天老行与 1 条额外 SNDK 行，验证频次排序、反向截取与分批清理
      store.upsertScalpTrade(makeTrade({ id: 't-old-1', closedAt: now - 91 * 86_400_000, netUsd: 0.5 }));
      store.upsertScalpTrade(makeTrade({ id: 't-old-2', closedAt: now - 92 * 86_400_000, netUsd: 0.5 }));
      const desc2 = store.scalpTradesRecentDesc(0, now, null, 2);
      assert.deepEqual(desc2.map(r => r.id), ['t-canon', 't-backfill'], 'scalpTradesRecentDesc 按最新倒序返回');
      assert.deepEqual(desc2.reverse().map(r => r.id), ['t-backfill', 't-canon'], '反转后与升序区间一致');
      assert.deepEqual(store.scalpTradePairs(), ['binance:SNDKUSDT|entropy:SNDK', 'binance:NVDAUSDT|entropy:NVDA']);
      assert.equal(store.pruneScalpTrades(now, 1), 1, '分批清理遵守 limit');
      assert.equal(store.pruneScalpTrades(now, 10), 1, '继续清理剩余过期行');
      assert.equal(store.scalpTradesCount(0, now, null), 2);
    } finally { store.close(); }

    // 确认 PRAGMA user_version 保持 0，支持无损回滚至 v0.176.0
    const rawDb = new DatabaseSync(file);
    try {
      const uv = rawDb.prepare('PRAGMA user_version').get() as { user_version: number };
      assert.equal(uv.user_version, 0);
    } finally { rawDb.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实引擎集成：独立 scalpTradesSince、缓存与时钟回拨、参数校验、零外网、写盘失败内存合并与停服刷盘', async () => {
  const dir = tempDir('tp-scalp-profit-engine-');
  const file = join(dir, 'varlighter.sqlite');
  try {
    let clock = Date.UTC(2026, 11, 5, 8, 0, 0);
    const keys = createLiveKeysStore(dir);
    keys.set('entropy_scalp', { address: '0x' + 'cd'.repeat(20), privateKey: '0x' + '22'.repeat(32) });
    const market: MarketSpec = {
      venue: 'entropy', symbol: 'NVDA', name: 'NVDA', coin: 'io:NVDA', id: 1,
      sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.9,
      deployerFeeScale: 1, growthMode: 'enabled', mark: 100, index: 100, fundingHourly: 0,
    };
    const seedStore = openVarLighterStore(file);
    try {
      // 模拟已升级过 v0.172.0 的机器（已有更早的 scalpTelemetrySince），验证 scalpTradesSince 独立初始化不复用旧键
      seedStore.setState('scalpTelemetrySince', clock - 5 * 86_400_000, clock - 5 * 86_400_000);
      const preset = SCALP_PRESET_MAP.get('nvda_conservative_rev')!;
      seedStore.setState(SCALP_LIVE_CONFIG_KEY, {
        on: false,
        limits: DEFAULT_SCALP_LIVE_LIMITS,
        pairs: { 'binance:NVDAUSDT|entropy:NVDA': { enabled: true, presetId: preset.id, ...preset.params } },
      }, clock);
      const seededHistory: ScalpClosedTrade[] = [
        {
          id: 'hist-1', pairKey: 'binance:SNDKUSDT|entropy:SNDK', symbol: 'SNDK', leadVenue: 'binance', entropySymbol: 'io:SNDK',
          side: 'buy', openedAt: clock - 3 * SCALP_PROFIT_HOUR_MS, closedAt: clock - 2 * SCALP_PROFIT_HOUR_MS,
          qty: 8, entryPrice: 61.0, exitPrice: 61.2, notionalUsd: 488, grossUsd: 1.6, feesUsd: -0.025,
          grossFeesUsd: 0.085, rebateUsd: 0.11, netBeforeRebateUsd: 1.515, netBeforeRebateBps: 31.05,
          netUsd: 1.625, netBps: 33.3, reason: 'flip', estimated: false, orders: [],
        },
      ];
      seedStore.setState(SCALP_LIVE_HISTORY_KEY, seededHistory, clock);
      const openPos: ScalpLivePosition = {
        id: 'pos-profit-fail-1',
        pairKey: 'binance:NVDAUSDT|entropy:NVDA',
        symbol: 'NVDA',
        leadVenue: 'binance',
        leadSymbol: 'NVDAUSDT',
        leadMarketId: null,
        entropySymbol: 'io:NVDA',
        entropyCode: 'NVDA',
        entropyMarketId: 1,
        accountHash: accountHashOf('entropy_scalp', keys.read().keys)!,
        market,
        state: 'open',
        side: 'buy',
        plan: { ...preset.params, presetId: preset.id, feeBps: -0.2592 },
        openedAt: clock - 30_000,
        updatedAt: clock - 30_000,
        qty: 2,
        entryQuote: 200,
        exitQty: 0,
        exitQuote: 0,
        feesUsd: -0.005,
        grossFeesUsd: 0.017,
        rebateUsd: 0.022,
        estimated: false,
        tries: 0,
        retryAt: 0,
        pending: null,
        closeReason: null,
        closeSignalAt: null,
        note: '',
        orders: [],
      };
      seedStore.setState(SCALP_LIVE_ACTIVE_KEY, [openPos], clock);
    } finally { seedStore.close(); }

    const rawStore = openVarLighterStore(file);
    // 写入一条升级前旧领先源历史行，验证 availablePairs 自动过滤不可查询旧键
    rawStore.upsertScalpTrade(makeTrade({ id: 'legacy-rh-1', pairKey: 'rh:SNDK|entropy:SNDK', closedAt: clock - 4 * SCALP_PROFIT_HOUR_MS, netUsd: 0.2 }));
    let countReads = 0;
    let recentDescReads = 0;
    let simulateTruncated = false;
    let failTradeWritesRemaining = 0;
    let tradeWriteFailures = 0;
    const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(rawStore)), rawStore, {
      scalpTradesCount: (from: number, to: number, pairKey: string | null) => {
        countReads++;
        if (simulateTruncated) return SCALP_PROFIT_MAX_SCAN + 5;
        return rawStore.scalpTradesCount(from, to, pairKey);
      },
      scalpTradesRecentDesc: (from: number, to: number, pairKey: string | null, limit: number) => {
        recentDescReads++;
        return rawStore.scalpTradesRecentDesc(from, to, pairKey, limit);
      },
      upsertScalpTrade: (trade: StoredScalpTrade) => {
        if (failTradeWritesRemaining > 0) {
          failTradeWritesRemaining--;
          tradeWriteFailures++;
          throw new Error('simulated sqlite busy');
        }
        return rawStore.upsertScalpTrade(trade);
      },
    }) as typeof rawStore;

    let fetchCalls = 0;
    const entropySockets: LowLatencySocket[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls++;
      const url = String(input instanceof Request ? input.url : input);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      if (url.includes('exchangeInfo')) {
        return Response.json({ symbols: [{ symbol: 'NVDAUSDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT' }] });
      }
      if (body.type === 'metaAndAssetCtxs') {
        const dex = body.dex === 'xyz' ? 'xyz' : 'io';
        return Response.json([
          { universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '101.00', oraclePx: '101.00', funding: '0' }],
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
          clock += 80;
          return { kind: 'done', filledQty: req.qty, avgPrice: 101.0, note: '已成交', ackAt: clock, confirmAt: clock, confirmSource: 'sync', prepMs: 3, httpMs: 77, totalMs: 80, submitTransport: 'ws' };
        },
        resolve: async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'none' }),
      }),
      connect: (url: string) => {
        const sock: LowLatencySocket = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => { sock.readyState = 3; } };
        if (!url.includes('fstream.binance.com')) entropySockets.push(sock);
        return sock;
      },
    });
    const views = varLighterViews({ engine, error: null });

    try {
      // 1) 验证 scalpTradesSince 独立于 scalpTelemetrySince，且 GET scalp/profit 零外网请求
      const r0 = await routePage(views, { method: 'GET', path: 'scalp/profit', query: [], noFetch: true }, () => {});
      assert.equal(r0.status, 200);
      const v0 = r0.body as ScalpProfitView;
      assert.equal(v0.hours, 168);
      assert.equal(v0.tradesSince, clock, 'scalpTradesSince 必须独立记录本次升级时刻而非复用 scalpTelemetrySince');
      assert.equal(v0.tradesTotal, 2);
      assert.equal(v0.pointsShown, 2);
      assert.equal(v0.summary.trades, 2);
      assert.deepEqual(v0.availablePairs, ['binance:SNDKUSDT|entropy:SNDK'], '历史旧领先源 rh:SNDK|entropy:SNDK 不进入可查询 availablePairs');
      assert.equal(fetchCalls, 0, 'GET scalp/profit 绝不触发外网请求');

      // 2) 10s 缓存命中、超 10s 失效、时钟回拨失效
      assert.equal(countReads, 1);
      clock += 5_000;
      await routePage(views, { method: 'GET', path: 'scalp/profit', query: [], noFetch: true }, () => {});
      assert.equal(countReads, 1, '10s 内命中缓存');
      clock += 11_000;
      await routePage(views, { method: 'GET', path: 'scalp/profit', query: [], noFetch: true }, () => {});
      assert.equal(countReads, 2, '超 10s 缓存失效');
      clock -= 2_000;
      await routePage(views, { method: 'GET', path: 'scalp/profit', query: [], noFetch: true }, () => {});
      assert.equal(countReads, 3, '时钟回拨立即失效');

      // 3) hours=0 / points=0 / symbol 过滤 & 严格参数校验
      const rAll = await routePage(views, { method: 'GET', path: 'scalp/profit', query: [['hours', '0'], ['points', '0']], noFetch: true }, () => {});
      assert.equal(rAll.status, 200);
      const vAll = rAll.body as ScalpProfitView;
      assert.equal(vAll.hours, 0);
      assert.equal(vAll.pointsShown, 0);
      assert.deepEqual(vAll.points, []);
      assert.equal(vAll.summary.trades, 2);
      assert.ok(vAll.from <= vAll.to, 'hours=0 始终保持 from <= to');

      // 触发 dbTruncated=true 路径：确认实际调用 scalpTradesRecentDesc 并标记 summary.truncated
      simulateTruncated = true;
      clock += 11_000;
      const rTrunc = await routePage(views, { method: 'GET', path: 'scalp/profit', query: [['hours', '168']], noFetch: true }, () => {});
      simulateTruncated = false;
      assert.equal(rTrunc.status, 200);
      assert.equal(recentDescReads, 1, '超 maxScan 时必须走 scalpTradesRecentDesc 反向截取路径');
      assert.equal((rTrunc.body as ScalpProfitView).summary.truncated, true);
      assert.equal((rTrunc.body as ScalpProfitView).tradesTotal, SCALP_PROFIT_MAX_SCAN + 5);
      clock += 11_000;

      const rSym = await routePage(views, { method: 'GET', path: 'scalp/profit', query: [['symbol', 'binance:NVDAUSDT|entropy:NVDA']], noFetch: true }, () => {});
      assert.equal(rSym.status, 200);
      assert.equal((rSym.body as ScalpProfitView).tradesTotal, 0);
      assert.deepEqual((rSym.body as ScalpProfitView).availablePairs, ['binance:SNDKUSDT|entropy:SNDK'], '按标的过滤时 availablePairs 仍列全量');

      for (const q of [
        [['foo', '1']],
        [['hours', '-1']],
        [['hours', '2161']],
        [['hours', 'abc']],
        [['points', '-1']],
        [['points', '1001']],
        [['symbol', 'lighter:NVDA|entropy:NVDA']],
      ] as [string, string][][]) {
        const bad = await routePage(views, { method: 'GET', path: 'scalp/profit', query: q, noFetch: true }, () => {});
        assert.equal(bad.status, 400, JSON.stringify(q));
      }

      // 4) 在真实 engine.loop() 中触发平仓并注入 upsertScalpTrade 写盘失败：不阻断平仓、立即失效缓存、内存待写合并立即可见、停服刷盘补写落盘
      await engine.refreshCatalog(new AbortController().signal, 'entropy');
      let stopLoop = false;
      const loopPromise = engine.loop({
        stopped: () => stopLoop,
        pause: () => new Promise(resolve => setTimeout(resolve, 15)),
      });
      try {
        await routePage(views, { method: 'GET', path: 'scalp', query: [] }, () => {});
        for (let i = 0; i < 30 && entropySockets.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 15));
        assert.ok(entropySockets.length >= 1, '应已建立 Entropy 行情连接');
        for (const s of entropySockets) {
          s.onopen?.({});
          s.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'io:NVDA', time: clock, bbo: [{ px: '100.99', sz: '10' }, { px: '101.01', sz: '10' }] } }) });
        }
        // 注入连续两次写盘失败（首次 onFinished + 60s 周期首次补写均失败，保留队列并在停服 flush 补写成功）
        failTradeWritesRemaining = 2;
        const closeRes = await routePage(views, { method: 'POST', path: 'scalp/close', query: [], body: { id: 'pos-profit-fail-1' } }, () => {});
        assert.equal(closeRes.status, 200);
        await engine.scalp()!.idle();
        assert.equal(tradeWriteFailures, 1, '必须真正触达 upsertScalpTrade 首次异常分支');
        assert.equal(engine.scalp()!.active().length, 0, '平仓流水写盘失败不得阻断实盘结算');
        assert.equal(rawStore.scalpTradesCount(0, clock + 10_000, null), 2, '失败记录尚未写入 SQLite');

        const readsBefore = countReads;
        const rMerged = await routePage(views, { method: 'GET', path: 'scalp/profit', query: [], noFetch: true }, () => {});
        assert.equal(rMerged.status, 200);
        assert.equal(countReads, readsBefore + 1, '新平仓立即递增 epoch 失效缓存');
        const vMerged = rMerged.body as ScalpProfitView;
        assert.equal(vMerged.tradesTotal, 3, '查询应通过 pendingTradeWrites 实时合并未落盘新成交');
        assert.equal(vMerged.pointsShown, 3);
        assert.ok(vMerged.availablePairs.includes('binance:NVDAUSDT|entropy:NVDA'));

        // 推进 65s 触发 loop 首次补写再失败（验证队列保留不丢记录）
        clock += 65_000;
        for (let i = 0; i < 30 && tradeWriteFailures < 2; i++) await new Promise(resolve => setTimeout(resolve, 15));
        assert.equal(tradeWriteFailures, 2, '必须真正触达 60s 补写二次失败分支');
        assert.equal(rawStore.scalpTradesCount(0, clock + 10_000, null), 2, '二次失败后记录仍安全留在待写队列');
      } finally {
        stopLoop = true;
        await loopPromise;
      }
    } finally {
      engine.close();
    }

    // 重开库验证停服 finally 刷盘已将两次失败保留的 pendingTradeWrites 补写进 scalp_trades
    const verifyStore = openVarLighterStore(file);
    try {
      assert.equal(verifyStore.scalpTradesCount(0, clock + 10_000, null), 3, '停服刷盘后待写成交应落盘');
      const nvdaRows = verifyStore.scalpTradesRangeAsc(0, clock + 10_000, 'binance:NVDAUSDT|entropy:NVDA', 10);
      assert.equal(nvdaRows.length, 1);
      assert.equal(nvdaRows[0]!.id, 'pos-profit-fail-1');
    } finally { verifyStore.close(); }

    // 5) 启动回填抛错不阻断引擎启动
    const store2 = openVarLighterStore(file);
    let backfillCalls = 0;
    const brokenBackfill = Object.assign(Object.create(Object.getPrototypeOf(store2)), store2, {
      backfillScalpTrades: () => {
        backfillCalls++;
        throw new Error('simulated trade backfill failure');
      },
    }) as typeof store2;
    const engine2 = createVarLighterEngine({ store: brokenBackfill, liveKeys: keys, now: () => clock, monoNow: () => clock });
    try {
      assert.equal(backfillCalls, 1, '必须真正触发 backfillScalpTrades 异常分支');
      const views2 = varLighterViews({ engine: engine2, error: null });
      const res = await routePage(views2, { method: 'GET', path: 'scalp/profit', query: [], noFetch: true }, () => {});
      assert.equal(res.status, 200);
    } finally { engine2.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
