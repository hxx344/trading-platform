import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pageCursor } from '../src/contracts.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { openStore } from '../src/store.ts';
import {
  ANALYTICS_EXPORT_MAX_BYTES,
  ANALYTICS_EXPORT_MAX_ROWS,
  formatAnalyticsExport,
  sanitizeAnalyticsCsvCell,
  serializeAnalyticsCsv,
  serializeAnalyticsJson,
} from '../src/service/analytics/export.ts';
import { collectExecutionQuality } from '../src/service/analytics/execution-quality.ts';
import { collectPnlAttribution, type PnlAttributionCollectors } from '../src/service/analytics/pnl-attribution.ts';
import { computePortfolioMetrics } from '../src/service/analytics/portfolio-metrics.ts';
import { openAnalytics } from '../src/service/analytics/wiring.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-18T08:00:00+08:00');

function seedExecutorLegsDb(file: string) {
  const store = openStore(file);
  const insertJob = store.db.prepare(
    'INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, ?, 1, ?, ?, ?)',
  );
  const insertOp = store.db.prepare(
    'INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
  );

  // 1. Oil completed job (BUY CLUSDT filled with +10 bps slippage vs ask 70.00)
  const oilJob = {
    id: 'job-oil-1',
    status: 'completed',
    createdAt: NOW_MS - 2 * DAY_MS,
    legs: [
      { index: 0, venue: 'binance', symbol: 'CLUSDT', orderSide: 'buy', quantity: '10', quote: { bid: '69.95', ask: '70.00' } },
      { index: 1, venue: 'bybit', symbol: 'BZUSDT', orderSide: 'sell', quantity: '10', quote: { bid: '74.00', ask: '74.05' } },
    ],
  };
  insertJob.run('job-oil-1', 'completed', 1, oilJob.createdAt, oilJob.createdAt, JSON.stringify(oilJob));
  insertOp.run('op-oil-0', 'job-oil-1', 0, 'binance', 'coid-oil-0', 'filled', 1, JSON.stringify({
    id: 'op-oil-0', jobId: 'job-oil-1', leg: 0, state: 'filled',
    request: { quantity: '10' }, filledQuantity: '10', averagePrice: '70.07',
    preparedAt: oilJob.createdAt, sentAt: oilJob.createdAt + 10, lastCheckedAt: oilJob.createdAt + 50,
  }));
  insertOp.run('op-oil-1', 'job-oil-1', 1, 'bybit', 'coid-oil-1', 'filled', 1, JSON.stringify({
    id: 'op-oil-1', jobId: 'job-oil-1', leg: 1, state: 'filled',
    request: { quantity: '10' }, filledQuantity: '10', averagePrice: '74.00',
    preparedAt: oilJob.createdAt, sentAt: oilJob.createdAt + 15, lastCheckedAt: oilJob.createdAt + 60,
  }));

  // 2. Hynix job (SKHYUSDT / SKHYNIXUSDT) with partial fill + attention residual
  const hynixJob = {
    id: 'job-hynix-1',
    status: 'attention',
    createdAt: NOW_MS - DAY_MS,
    legs: [
      { index: 0, venue: 'binance', symbol: 'SKHYUSDT', orderSide: 'buy', quantity: '20', quote: { bid: '100.0', ask: '100.2' } },
      { index: 1, venue: 'okx', symbol: 'SKHYNIXUSDT', orderSide: 'sell', quantity: '2', quote: { bid: '1001.0', ask: '1002.0' } },
    ],
  };
  insertJob.run('job-hynix-1', 'attention', 1, hynixJob.createdAt, hynixJob.createdAt, JSON.stringify(hynixJob));
  insertOp.run('op-hynix-0', 'job-hynix-1', 0, 'binance', 'coid-hynix-0', 'filled', 1, JSON.stringify({
    id: 'op-hynix-0', jobId: 'job-hynix-1', leg: 0, state: 'filled',
    request: { quantity: '20' }, filledQuantity: '12', averagePrice: '100.2',
    preparedAt: hynixJob.createdAt, sentAt: hynixJob.createdAt + 10, lastCheckedAt: hynixJob.createdAt + 50,
  }));
  insertOp.run('op-hynix-1', 'job-hynix-1', 1, 'okx', 'coid-hynix-1', 'unknown', 0, JSON.stringify({
    id: 'op-hynix-1', jobId: 'job-hynix-1', leg: 1, state: 'unknown',
    request: { quantity: '2' }, filledQuantity: '0', averagePrice: null,
    preparedAt: hynixJob.createdAt, sentAt: hynixJob.createdAt + 20, lastCheckedAt: hynixJob.createdAt + 80,
  }));

  // 3. Native spread completed job
  const nativeJob = {
    id: 'job-native-1',
    market: 'native',
    status: 'completed',
    createdAt: NOW_MS - 3 * DAY_MS,
    legs: [
      { index: 0, venue: 'binance', symbol: 'BTCUSDT', orderSide: 'buy', quantity: '0.1', quote: { bid: '90000', ask: '90010' } },
      { index: 1, venue: 'okx', symbol: 'BTCUSDT', orderSide: 'sell', quantity: '0.1', quote: { bid: '90050', ask: '90060' } },
    ],
  };
  insertJob.run('job-native-1', 'completed', 1, nativeJob.createdAt, nativeJob.createdAt, JSON.stringify(nativeJob));
  insertOp.run('op-native-0', 'job-native-1', 0, 'binance', 'coid-native-0', 'filled', 1, JSON.stringify({
    id: 'op-native-0', jobId: 'job-native-1', leg: 0, state: 'filled',
    request: { quantity: '0.1' }, filledQuantity: '0.1', averagePrice: '90010',
    preparedAt: nativeJob.createdAt, sentAt: nativeJob.createdAt + 5, lastCheckedAt: nativeJob.createdAt + 30,
  }));

  return store;
}

test('策略级 PnL 归因：按真实账本字段聚合，未记录分项诚实返回 null，纯模拟盘不混入实盘合计', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-analytics-attr-'));
  const store = seedExecutorLegsDb(join(dir, 'executor-live.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const collectors: PnlAttributionCollectors = {
    now: () => NOW_MS,
    storeDb: store.db,
    oilEnabled: true,
    oilPnl: range => ({
      currency: 'USDT',
      range,
      status: 'ready',
      totals: { realized: '120.50', funding: '18.25', fee: '-14.75' },
    }),
    hynixEnabled: true,
    goldoilEnabled: false,
    nativeEnabled: () => true,
    crossExState: () => ({
      configured: true,
      job: {
        id: 'cx-1',
        status: 'completed',
        done: '20',
        batches: 4,
        createdAt: NOW_MS - DAY_MS,
        updatedAt: NOW_MS - DAY_MS,
        lastOrders: [
          { venue: 'GATE', qty: '10', filled: '10', terminal: true, at: NOW_MS - DAY_MS, fee: '1.20', feeCoin: 'USDT' },
          { venue: 'BINANCE', qty: '10', filled: '10', terminal: true, at: NOW_MS - DAY_MS, fee: '0.80', feeCoin: 'USDT' },
        ],
      },
    }),
    exdivArb: {
      state: () => ({
        positions: [
          { id: 'ex-1', mode: 'live', status: 'closed', openedAt: NOW_MS - 3 * DAY_MS, closedAt: NOW_MS - 2 * DAY_MS, realizedPnlUsd: 86.0 },
          { id: 'ex-s1', mode: 'shadow', status: 'closed', openedAt: NOW_MS - 3 * DAY_MS, closedAt: NOW_MS - 2 * DAY_MS, realizedPnlUsd: 95.0 },
        ],
        recentJobs: [
          {
            id: 'exj-1', positionId: 'ex-1', status: 'completed', createdAt: NOW_MS - 2 * DAY_MS,
            legs: [
              { filledQty: '10', feeUsd: 3.5, status: 'filled' },
              { filledQty: '10', feeUsd: 2.5, status: 'filled' },
            ],
          },
        ],
      }),
    },
    apyxExec: {
      state: () => ({ status: 'running', activePositions: [], recentHedges: [] }),
      history: () => ({
        items: [
          { id: 'apx-1', mode: 'live', status: 'closed', openedAt: NOW_MS - 4 * DAY_MS, closedAt: NOW_MS - DAY_MS, hedgeFeeUsd: 5.0, realizedPnlUsd: 45.0 },
          { id: 'apx-obs', mode: 'observe', status: 'closed', openedAt: NOW_MS - 4 * DAY_MS, closedAt: NOW_MS - DAY_MS, hedgeFeeUsd: 4.0, realizedPnlUsd: 50.0 },
        ],
        next: null,
      }),
    },
    apyxFlashLoop: {
      state: () => ({ status: 'running', activePositions: [], recentTxs: [] }),
      history: () => ({
        items: [
          { id: 'fl-1', mode: 'live', status: 'closed', createdAt: NOW_MS - 4 * DAY_MS, closedAt: NOW_MS - DAY_MS, hedgeFeeUsdc: 2.0, realizedPnlUsdc: 28.0 },
        ],
        next: null,
      }),
    },
    options: {
      running: () => true,
      performance: () => ({
        groups: [
          { id: 'opt-1', status: 'closed', openedAt: NOW_MS - 5 * DAY_MS, closedAt: NOW_MS - DAY_MS, openFee: 4.0, closeFee: 3.0, deliveryFee: 1.0, closureKind: 'early', netPnl: 112.0 },
        ],
      }),
    },
    fundingbookState: () => ({
      running: true,
      rounds: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, at: NOW_MS - i * 3_600_000 })),
      book: { startedAt: NOW_MS - 10 * DAY_MS, initialCapital: 10_000, realized: 20, funding: 150, fees: 15 },
    }),
    mevState: () => ({
      mode: 'live',
      setup: { stage: 'ready', remote: false, error: null },
      tokens: [{ symbol: 'WETH', priceUsd: 3000 }],
      transactions: [
        { createdAt: NOW_MS - DAY_MS, settledAt: NOW_MS - DAY_MS, status: 'success', profitUsd: 25.0, feeEth: 0.001, bribeEth: 0.002 },
      ],
      opportunities: [
        { at: NOW_MS - DAY_MS, netUsd: 40.0, outcome: 'observed' },
      ],
    }),
    dex: {
      readLive: async () => ({
        totals: { trades: 2, netUsd: 33.0, wins: 2 },
        trades: [
          { id: 'dl-0', state: 'not_filled', openedAt: NOW_MS - DAY_MS, closedAt: NOW_MS - DAY_MS, netUsd: null, a: { qty: 0, feesUsd: 0 }, b: { qty: 0, feesUsd: 0 } },
          { id: 'dl-1', state: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - DAY_MS, netUsd: 20.0, a: { qty: 1, feesUsd: 1.0 }, b: { qty: 1, feesUsd: 1.0 } },
        ],
        tradedMore: [
          { id: 'dl-1', state: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - DAY_MS, netUsd: 20.0, a: { qty: 1, feesUsd: 1.0 }, b: { qty: 1, feesUsd: 1.0 } },
          { id: 'dl-2', state: 'closed', openedAt: NOW_MS - 3 * DAY_MS, closedAt: NOW_MS - 2 * DAY_MS, netUsd: 13.0, a: { qty: 1, feesUsd: 0.5 }, b: { qty: 1, feesUsd: 0.5 } },
        ],
      }),
      readScalpProfit: async () => ({
        summary: { trades: 10, wins: 7, losses: 3, winRate: 0.7, grossUsd: 55.0, feesUsd: 5.0, netUsd: 50.0 },
      }),
      readMaker: async () => ({
        mode: 'observe',
        trades: [
          { mode: 'observe', openedAt: NOW_MS - DAY_MS, closedAt: NOW_MS - DAY_MS + 1000, grossUsd: 12.0, feesUsd: 1.0, netUsd: 11.0 },
        ],
      }),
    },
  };

  const report = await collectPnlAttribution(collectors, '30d');
  const byMod = new Map(report.modules.map(m => [m.module, m]));

  // Oil: fee 在 oil-pnl.sqlite 中为负值支出，归因表转为正成本 14.75，net = 120.5 + 18.25 - 14.75 = 124
  const oil = byMod.get('oil')!;
  assert.equal(oil.grossPnlUsd, 120.5);
  assert.equal(oil.feesUsd, 14.75);
  assert.equal(oil.fundingUsd, 18.25);
  assert.equal(oil.netPnlUsd, 124);
  assert.equal(oil.slippageUsd, null);
  assert.equal(oil.tradeCount, null);

  // Hynix / Native Spread：执行库不含已实现盈亏账本，诚实返回 null
  const hynix = byMod.get('hynix')!;
  assert.equal(hynix.grossPnlUsd, null);
  assert.equal(hynix.netPnlUsd, null);
  assert.equal(hynix.feesUsd, null);
  assert.equal(hynix.tradeCount, 0);

  const native = byMod.get('native-spread')!;
  assert.equal(native.tradeCount, 1);
  assert.equal(native.netPnlUsd, null);

  // CrossEx：feesUsd 从 USDT 回执汇总 2.0，netPnlUsd 诚实 null
  const cx = byMod.get('crossex')!;
  assert.equal(cx.feesUsd, 2);
  assert.equal(cx.netPnlUsd, null);
  assert.equal(cx.tradeCount, 4);

  // ExDiv Arb：realizedPnlUsd=86 为未扣手续费毛盈亏，扣逐腿 feeUsd(6) 得 net=80，paperVsLive delta = 80 - 95 = -15
  const exdiv = byMod.get('exdiv-arb')!;
  assert.equal(exdiv.feesUsd, 6);
  assert.equal(exdiv.grossPnlUsd, 86);
  assert.equal(exdiv.netPnlUsd, 80);
  assert.equal(exdiv.winCount, 1);
  assert.equal(exdiv.winRate, 1);
  assert.equal(exdiv.paperVsLive?.deltaUsd, -15);

  // Apyx Exec & Flash-Loop
  assert.equal(byMod.get('apyx-exec')!.grossPnlUsd, 50);
  assert.equal(byMod.get('apyx-exec')!.feesUsd, 5);
  assert.equal(byMod.get('apyx-exec')!.netPnlUsd, 45);
  assert.equal(byMod.get('apyx-flash-loop')!.netPnlUsd, 28);

  // Options
  const opt = byMod.get('options')!;
  assert.equal(opt.feesUsd, 8);
  assert.equal(opt.grossPnlUsd, 120);
  assert.equal(opt.netPnlUsd, 112);

  // MEV: profitUsd=25 已扣 bribe($6)，还原 gross=25+6=31，fees=gas($3)+bribe($6)=9，net=25-3=22（gross-fees===net）
  const mev = byMod.get('mev')!;
  assert.equal(mev.grossPnlUsd, 31);
  assert.equal(mev.feesUsd, 9);
  assert.equal(mev.netPnlUsd, 22);
  assert.equal(mev.grossPnlUsd! - mev.feesUsd!, mev.netPnlUsd);
  assert.equal(mev.paperVsLive?.paperNetPnlUsd, 40);
  assert.equal(mev.paperVsLive?.deltaUsd, -18);

  // FundingBook：rounds 数组长度为 12；纯模拟盘（net = 20 + 150 - 15 = 155），严禁混入实盘 totals
  const fb = byMod.get('fundingbook')!;
  assert.equal(fb.paperOnly, true);
  assert.equal(fb.tradeCount, 12);
  assert.equal(fb.paperVsLive?.paperTradeCount, 12);
  assert.equal(fb.netPnlUsd, 155);
  assert.deepEqual(report.totals.excludedPaperModules, ['fundingbook']);

  // DEX Live：合并去重 trades 与 tradedMore，剔除零成交 not_filled（计 2 笔而非 3 笔）
  const dexLive = byMod.get('dex-live')!;
  assert.equal(dexLive.tradeCount, 2);
  assert.equal(dexLive.grossPnlUsd, 36);
  assert.equal(dexLive.feesUsd, 3);
  assert.equal(dexLive.netPnlUsd, 33);
  assert.equal(dexLive.dataQuality, 'complete');

  // DEX Maker 只有观察盘：live net 诚实为 null，paperVsLive 保留观察盘 11
  const maker = byMod.get('dex-maker')!;
  assert.equal(maker.netPnlUsd, null);
  assert.equal(maker.paperVsLive?.paperNetPnlUsd, 11);

  // 实盘净盈亏合计 = oil(124) + exdiv(80) + apyxExec(45) + apyxFl(28) + opt(112) + mev(22) + dexLive(33) + dexScalp(50) = 494
  assert.equal(report.totals.netPnlUsd, 494);
  // 所有模块均无美元滑点账本 -> totals.slippageUsd 必须为 null，绝不能填 0
  assert.equal(report.totals.slippageUsd, null);
});

test('策略级 PnL 归因：MEV 缺少 WETH 现价与 DEX IPC 超时均独立降级且诚实输出 null', async () => {
  const report = await collectPnlAttribution({
    now: () => NOW_MS,
    ipcTimeoutMs: 120,
    mevState: () => ({
      mode: 'live',
      tokens: [],
      transactions: [{ createdAt: NOW_MS - 1_000, status: 'success', profitUsd: 10, feeEth: 0.002, bribeEth: 0 }],
      opportunities: [],
    }),
    dex: {
      readLive: async () => { throw new Error('IPC 断开 /var/lib/trading-platform/dex.sock'); },
      readScalpProfit: async (_hours, signal) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      readMaker: async () => ({ mode: 'observe', trades: [] }),
    },
  }, '7d');

  const mev = report.modules.find(m => m.module === 'mev')!;
  assert.equal(mev.grossPnlUsd, 10);
  assert.equal(mev.feesUsd, null);
  assert.equal(mev.netPnlUsd, null);

  const dexLive = report.modules.find(m => m.module === 'dex-live')!;
  assert.equal(dexLive.dataQuality, 'unavailable');
  assert.ok(!dexLive.notes.join(' ').includes('/var/lib/trading-platform/dex.sock'), '错误摘要须脱敏绝对路径');
  assert.ok(report.dataQuality.missingSources.includes('dex-live'));
  assert.ok(report.dataQuality.missingSources.includes('dex-scalp'));
});

test('组合绩效指标：样本不足 < 3 个有效日收益点严格返回 null，充分样本准确计算回撤/夏普/索提诺', () => {
  const baseTime = Date.parse('2026-12-10T00:00:00+08:00');
  const makeTrend = (values: number[]) => values.map((adjusted, idx) => {
    const time = baseTime + idx * DAY_MS;
    const date = new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
    return { id: idx + 1, date, time, total: adjusted, withdrawn: 0, held: adjusted, adjusted };
  });

  // 仅 3 个快照 -> 仅 2 个日收益点（< 3） -> 夏普与索提诺必须返回 null 并注明样本数
  const small = computePortfolioMetrics({
    history: { imported: true, dataKind: 'personal', today: '2026-12-12', trend: makeTrend([10_000, 10_200, 10_100]) },
    strategyRealizedNetPnlUsd: 100,
    strategyRealizedPartial: false,
    range: '30d',
    nowMs: baseTime + 2 * DAY_MS,
  });
  assert.equal(small.validDailyReturnCount, 2);
  assert.equal(small.sharpeRatio, null);
  assert.equal(small.sortinoRatio, null);
  assert.match(small.annualizedNote ?? '', /2/);
  assert.equal(small.cumulativeReturnUsd, 100);
  assert.equal(small.cumulativeReturnPct, 1);

  // 6 个快照 -> 5 个有效日收益点，包含峰值回撤与修复
  // 10000 -> 11000 (+10%) -> 9900 (-10% from peak 11000, dd=-1100) -> 10450 -> 11000 (recovered) -> 11550
  const full = computePortfolioMetrics({
    history: {
      imported: true,
      dataKind: 'personal',
      today: '2026-12-15',
      trend: makeTrend([10_000, 11_000, 9_900, 10_450, 11_000, 11_550]),
    },
    strategyRealizedNetPnlUsd: 1_200,
    strategyRealizedPartial: true,
    range: '30d',
    nowMs: baseTime + 5 * DAY_MS,
  });
  assert.equal(full.validDailyReturnCount, 5);
  assert.equal(full.cumulativeReturnUsd, 1_550);
  assert.equal(full.cumulativeReturnPct, 15.5);
  assert.equal(full.maxDrawdownUsd, -1_100);
  assert.equal(full.maxDrawdownPct, -10);
  assert.equal(full.maxDrawdownPeakDate, '2026-12-11');
  assert.equal(full.maxDrawdownTroughDate, '2026-12-12');
  assert.equal(full.maxDrawdownRecoveredDate, '2026-12-14');
  assert.ok(full.sharpeRatio !== null && Number.isFinite(full.sharpeRatio));
  assert.ok(full.sortinoRatio !== null && Number.isFinite(full.sortinoRatio));

  // 单调上涨（无负收益日）-> 夏普有限，索提诺必须返回 null（绝不返回 Infinity）
  const rising = computePortfolioMetrics({
    history: {
      imported: true,
      dataKind: 'personal',
      today: '2026-12-15',
      trend: makeTrend([10_000, 10_100, 10_300, 10_450, 10_700]),
    },
    strategyRealizedNetPnlUsd: null,
    strategyRealizedPartial: true,
    range: '30d',
    nowMs: baseTime + 4 * DAY_MS,
  });
  assert.ok(rising.sharpeRatio !== null && rising.sharpeRatio > 0);
  assert.equal(rising.sortinoRatio, null);
  assert.match(rising.annualizedNote ?? '', /下行波动率为 0/);
});

test('执行质量聚合：汇总真实遥测延迟/滑点/成交率/残腿，无遥测维度诚实为 null', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-analytics-exec-'));
  const store = seedExecutorLegsDb(join(dir, 'executor-live.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const execReport = await collectExecutionQuality({
    now: () => NOW_MS,
    storeDb: store.db,
    oilEnabled: true,
    hynixEnabled: true,
    apyxExec: {
      state: () => ({
        activePositions: [],
        recentHedges: [
          { status: 'filled', sentAt: NOW_MS - 2_000, ackAt: NOW_MS - 1_900 },
          { status: 'partial', sentAt: NOW_MS - 1_500, ackAt: NOW_MS - 1_200 },
        ],
      }),
    },
    mevState: () => ({
      mode: 'live',
      setup: { stage: 'ready', remote: false, error: null },
      builders: [{ avgLatencyMs: 58 }],
      transactions: [
        { createdAt: NOW_MS - 2_000, settledAt: NOW_MS - 1_500, status: 'success' },
        { createdAt: NOW_MS - 1_000, settledAt: null, status: 'sent' },
      ],
    }),
    dex: {
      readLive: async () => ({ trades: [], positions: [], outcomes: { total: { traded: 8, notFilled: 2, other: 0, singleLeg: 1 } } }),
      readScalpTelemetry: async hours => {
        assert.ok(hours >= 1 && hours <= 336, `scalp/telemetry hours 须遵守 1..336 上限，实际=${hours}`);
        return {
          summary: { sent: 20, filled: 16, otherZero: 1, totalMs: { p50: 45, p90: 110 }, slippageBps: { mean: 1.25 } },
          orders: [
            { sentAt: NOW_MS - 5_000, confirmAt: NOW_MS - 4_960, totalMs: 40, qty: 1, filledQty: 1, slippageBps: 1.0 },
            { sentAt: NOW_MS - 4_000, confirmAt: NOW_MS - 3_860, totalMs: 140, qty: 1, filledQty: 0.5, slippageBps: 1.5 },
          ],
        };
      },
      readMaker: async () => ({ mode: 'observe', funnel: { submitted: 5, placed: 4, filledNormal: 2, filledDuringCancel: 0 }, recentOrders: [] }),
    },
  }, '30d');

  const byMod = new Map(execReport.modules.map(m => [m.module, m]));
  // Oil: 2 filled ops, 1 buy with +10 bps slippage vs ask, 1 sell with 0 bps -> mean = 5 bps; 延迟诚实 null
  const oil = byMod.get('oil')!;
  assert.equal(oil.orderCount, 2);
  assert.equal(oil.fillRate, 1);
  assert.equal(oil.latencyP50Ms, null);
  assert.equal(oil.latencyP95Ms, null);
  assert.equal(oil.avgSlippageBps, 5);

  // Hynix: 1 partial + 1 unknown + 1 attention job
  const hynix = byMod.get('hynix')!;
  assert.equal(hynix.partialFillRate, 0.5);
  assert.equal(hynix.stuckOrderRate, 0.5);
  assert.equal(hynix.residualLegRate, 1);

  // Apyx Exec: ackAt-sentAt [100, 300]
  const apyx = byMod.get('apyx-exec')!;
  assert.equal(apyx.latencyP50Ms, 100);
  assert.equal(apyx.latencyP95Ms, 300);
  assert.equal(apyx.partialFillRate, 0.5);

  // MEV: real TxStatus 'success' & OPEN_STATUSES 'sent' (with setup.stage === 'ready')
  const mevExec = byMod.get('mev')!;
  assert.equal(mevExec.orderCount, 2);
  assert.equal(mevExec.fillRate, 0.5);
  assert.equal(mevExec.stuckOrderRate, 0.5);

  // Summary 聚合全部真实样本
  assert.ok(execReport.summary.latencyP50Ms !== null);
  assert.ok(execReport.summary.latencyP95Ms !== null);
  assert.ok(execReport.summary.avgSlippageBps !== null);
});

test('导出安全：CSV 公式注入中和（含前导空白与换行）、2,000 行与 2 MiB 双上限、零敏感信息泄露', () => {
  assert.equal(sanitizeAnalyticsCsvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`);
  assert.equal(sanitizeAnalyticsCsvCell('+cmd|"/C calc"!A0'), `"'` + `+cmd|""/C calc""!A0"`);
  assert.equal(sanitizeAnalyticsCsvCell('-2+3+cmd'), `"'-2+3+cmd"`);
  assert.equal(sanitizeAnalyticsCsvCell('@SUM(1,2)'), `"'@SUM(1,2)"`);
  assert.equal(sanitizeAnalyticsCsvCell('\t123'), `"'123"`);
  assert.equal(sanitizeAnalyticsCsvCell('\r123'), `"'123"`);
  assert.equal(sanitizeAnalyticsCsvCell('   =HYPERLINK("http://x")'), `"'=HYPERLINK(""[URL]"")"`);
  assert.equal(sanitizeAnalyticsCsvCell('\n=1+1'), `"'=1+1"`);
  const multiline = sanitizeAnalyticsCsvCell('normal\n=SUM(A1)');
  assert.ok(!multiline.includes('\n') && !multiline.includes('\r'), '内嵌换行须折平避免伪造新行');

  // 有限数值型负数保持数值字面量便于表格求和
  assert.equal(sanitizeAnalyticsCsvCell(-42.5), '-42.5');

  // 脱敏钱包地址、绝对路径与凭据
  const scrubbed = sanitizeAnalyticsCsvCell('wallet 0x1234567890abcdef1234567890abcdef12345678 at C:\\Users\\Admin\\secrets.json apiSecret=topsecret');
  assert.ok(!scrubbed.includes('0x1234567890abcdef1234567890abcdef12345678'));
  assert.ok(!scrubbed.includes('C:\\Users\\Admin\\secrets.json'));
  assert.ok(!scrubbed.includes('topsecret'));

  // 2,000 行上限校验（CSV 与 JSON）
  const manyRows = Array.from({ length: ANALYTICS_EXPORT_MAX_ROWS + 50 }, (_, i) => ({
    idx: i,
    note: `row-${i}`,
  }));
  const csvRowCap = serializeAnalyticsCsv(['idx', 'note'], manyRows);
  assert.equal(csvRowCap.rowCount, ANALYTICS_EXPORT_MAX_ROWS);
  assert.equal(csvRowCap.truncated, true);

  const jsonRowCap = serializeAnalyticsJson({ exportedAt: NOW_MS, kind: 'daily', range: 'all' }, manyRows);
  assert.equal(jsonRowCap.rowCount, ANALYTICS_EXPORT_MAX_ROWS);
  assert.equal(jsonRowCap.truncated, true);

  // 2 MiB 字节上限校验（CSV 与 JSON）
  const wideText = 'A'.repeat(1_800);
  const heavyRows = Array.from({ length: 1_500 }, (_, i) => ({
    idx: i,
    payload: wideText,
  }));
  const csvByteCap = serializeAnalyticsCsv(['idx', 'payload'], heavyRows);
  assert.equal(csvByteCap.truncated, true);
  assert.ok(Buffer.byteLength(csvByteCap.csv, 'utf8') <= ANALYTICS_EXPORT_MAX_BYTES);

  const jsonByteCap = serializeAnalyticsJson({ exportedAt: NOW_MS, kind: 'attribution', range: '30d' }, heavyRows);
  assert.equal(jsonByteCap.truncated, true);
  assert.ok(Buffer.byteLength(jsonByteCap.json, 'utf8') <= ANALYTICS_EXPORT_MAX_BYTES);
  const parsedJson = JSON.parse(jsonByteCap.json) as { truncated: boolean; rowCount: number; rows: unknown[] };
  assert.equal(parsedJson.truncated, true);
  assert.equal(parsedJson.rowCount, parsedJson.rows.length);
});

test('多页历史翻页与 DEX 窗口上限：兼容 apyx-flash-loop 字符串游标、apyx-exec 对象游标与 scalp/profit all->0', async () => {
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  let apyxCalls = 0;
  let flCalls = 0;
  let seenScalpProfitHours: number | null = null;

  const report = await collectPnlAttribution({
    now: () => NOW_MS,
    apyxExec: {
      state: () => ({ status: 'running', activePositions: [], recentHedges: [] }),
      history: query => {
        apyxCalls += 1;
        if (!query.before) {
          return {
            items: [{ id: id1, mode: 'live', status: 'closed', closedAt: NOW_MS - DAY_MS, hedgeFeeUsd: 1, realizedPnlUsd: 10 }],
            nextCursor: { at: NOW_MS - DAY_MS, id: id1 },
          };
        }
        assert.equal(query.before.id, id1);
        return {
          items: [{ id: id2, mode: 'live', status: 'closed', closedAt: NOW_MS - 2 * DAY_MS, hedgeFeeUsd: 2, realizedPnlUsd: 20 }],
          nextCursor: null,
        };
      },
    },
    apyxFlashLoop: {
      state: () => ({ status: 'running', activePositions: [], recentTxs: [] }),
      history: query => {
        flCalls += 1;
        if (!query.before) {
          return {
            items: [{ id: id1, mode: 'live', status: 'closed', closedAt: NOW_MS - DAY_MS, hedgeFeeUsdc: 1, realizedPnlUsdc: 12 }],
            txs: [],
            nextCursor: pageCursor(NOW_MS - DAY_MS, id1),
          };
        }
        assert.equal(query.before.id, id1);
        return {
          items: [{ id: id2, mode: 'live', status: 'closed', closedAt: NOW_MS - 2 * DAY_MS, hedgeFeeUsdc: 1, realizedPnlUsdc: 8 }],
          txs: [],
          nextCursor: null,
        };
      },
    },
    dex: {
      readLive: async () => ({ trades: [], tradedMore: [] }),
      readScalpProfit: async hours => {
        seenScalpProfitHours = hours;
        return { summary: { trades: 0, wins: 0, losses: 0, winRate: null, grossUsd: 0, feesUsd: 0, netUsd: 0 } };
      },
      readMaker: async () => ({ mode: 'observe', trades: [] }),
    },
  }, 'all');

  assert.equal(apyxCalls, 2);
  assert.equal(flCalls, 2);
  assert.equal(seenScalpProfitHours, 0, 'all 窗口须传 hours=0 避免触发 scalp/profit 2160h 上限 400');
  assert.equal(report.modules.find(m => m.module === 'apyx-exec')!.netPnlUsd, 30);
  assert.equal(report.modules.find(m => m.module === 'apyx-flash-loop')!.netPnlUsd, 20);
});

test('HTTP 权限与零外网请求：401 未登录、全 scope 只读令牌一律 403、参数白名单与导出下载', async t => {
  const harness = createHarness();
  const readTokens = createReadTokens({ dir: harness.dir, log() {} });
  const publicTok = readTokens.generate({ name: 'ro-pub', scopes: ['public'] }).token;
  const systemTok = readTokens.generate({ name: 'ro-sys', scopes: ['system'] }).token;
  const portfolioTok = readTokens.generate({ name: 'ro-port', scopes: ['portfolio'] }).token;
  const allTok = readTokens.generate({ name: 'ro-all', scopes: ['public', 'system', 'portfolio'] }).token;

  const analytics = openAnalytics({
    now: () => NOW_MS,
    asset: {
      history: async () => ({
        imported: true,
        dataKind: 'personal',
        today: '2026-12-18',
        trend: [
          { id: 1, date: '2026-12-14', time: NOW_MS - 4 * DAY_MS, total: 100_000, withdrawn: 0, held: 100_000, adjusted: 100_000 },
          { id: 2, date: '2026-12-15', time: NOW_MS - 3 * DAY_MS, total: 101_000, withdrawn: 0, held: 101_000, adjusted: 101_000 },
          { id: 3, date: '2026-12-16', time: NOW_MS - 2 * DAY_MS, total: 99_500, withdrawn: 0, held: 99_500, adjusted: 99_500 },
          { id: 4, date: '2026-12-17', time: NOW_MS - DAY_MS, total: 102_500, withdrawn: 0, held: 102_500, adjusted: 102_500 },
          { id: 5, date: '2026-12-18', time: NOW_MS, total: 104_000, withdrawn: 0, held: 104_000, adjusted: 104_000 },
        ],
      }),
    },
    storeDb: harness.store.db,
    oilEnabled: true,
    oilPnl: {
      read: () => ({ currency: 'USDT', range: '30d', status: 'ready', totals: { realized: '250', funding: '10', fee: '-20' } }),
    },
  });

  const accessToken = 'analytics-http-test-token';
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken,
    readTokens,
    moduleHttp: registerModuleHttp([analytics.module.http!]),
    log() {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    analytics.close();
    harness.dispose();
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. 未登录一律 401
  for (const path of [
    '/api/analytics/overview',
    '/api/analytics/attribution',
    '/api/analytics/execution',
    '/api/analytics/export?kind=attribution&range=30d&format=csv',
  ]) {
    const res = await fetch(`${baseUrl}${path}`);
    assert.equal(res.status, 401, `${path} 未登录应返回 401`);
  }

  // 2. 任意 scope / 全 scope 只读令牌一律 403
  for (const tok of [publicTok, systemTok, portfolioTok, allTok]) {
    for (const path of [
      '/api/analytics/overview?range=30d',
      '/api/analytics/attribution?range=30d',
      '/api/analytics/execution?range=30d',
      '/api/analytics/export?kind=attribution&range=30d&format=csv',
    ]) {
      const res = await fetch(`${baseUrl}${path}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(res.status, 403, `${path} 只读令牌应返回 403`);
    }
  }

  // 3. 获取真实登录会话 cookie
  const loginRes = await fetch(`${baseUrl}/login?token=${accessToken}`, { redirect: 'manual' });
  assert.ok([302, 303].includes(loginRes.status));
  const setCookie = loginRes.headers.get('set-cookie');
  assert.ok(setCookie, '应签发会话 cookie');
  const cookie = setCookie.split(';')[0]!;

  // 4. 守卫零外网请求：调用 analytics.views 内部聚合期间劫持 globalThis.fetch，确认 0 外网调用
  const originalFetch = globalThis.fetch;
  let outboundCalls = 0;
  globalThis.fetch = (async () => {
    outboundCalls += 1;
    throw new Error('unexpected_outbound_fetch');
  }) as typeof fetch;
  try {
    const ac = new AbortController();
    const overviewDirect = await analytics.views.overview('30d', ac.signal);
    assert.equal(overviewDirect.portfolio.cumulativeReturnUsd, 4_000);
    assert.equal(overviewDirect.attribution.totals.netPnlUsd, 240);
    const exportedDirect = formatAnalyticsExport(overviewDirect, 'attribution', 'csv');
    assert.ok(exportedDirect.body.includes('oil'));
    assert.equal(outboundCalls, 0, '分析聚合与导出严禁发起外网请求');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 5. 正常登录会话访问 4 个路由 + 校验查询参数拦截
  const ovRes = await fetch(`${baseUrl}/api/analytics/overview?range=30d`, { headers: { cookie } });
  assert.equal(ovRes.status, 200);
  const ovBody = await ovRes.json() as { portfolio: { sharpeRatio: number | null }; attribution: { totals: { netPnlUsd: number } } };
  assert.equal(ovBody.attribution.totals.netPnlUsd, 240);
  assert.ok(ovBody.portfolio.sharpeRatio !== null);

  const attrRes = await fetch(`${baseUrl}/api/analytics/attribution?range=30d&module=oil`, { headers: { cookie } });
  assert.equal(attrRes.status, 200);
  const attrBody = await attrRes.json() as { module: string; modules: { module: string; netPnlUsd: number }[] };
  assert.equal(attrBody.module, 'oil');
  assert.equal(attrBody.modules.length, 1);
  assert.equal(attrBody.modules[0]!.netPnlUsd, 240);

  const execRes = await fetch(`${baseUrl}/api/analytics/execution?range=30d`, { headers: { cookie } });
  assert.equal(execRes.status, 200);

  const csvRes = await fetch(`${baseUrl}/api/analytics/export?kind=attribution&range=30d&format=csv`, { headers: { cookie } });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type') ?? '', /^text\/csv/);
  assert.match(csvRes.headers.get('content-disposition') ?? '', /analytics-attribution-30d\.csv/);
  assert.equal(csvRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(csvRes.headers.get('cache-control'), 'no-store');
  const csvText = await csvRes.text();
  assert.ok(csvText.startsWith('module,label,enabled,'));

  const jsonRes = await fetch(`${baseUrl}/api/analytics/export?kind=daily&range=30d&format=json`, { headers: { cookie } });
  assert.equal(jsonRes.status, 200);
  const jsonExport = await jsonRes.json() as { kind: string; range: string; rows: unknown[] };
  assert.equal(jsonExport.kind, 'daily');
  assert.equal(jsonExport.rows.length, 5);

  // 非法参数 -> 400
  for (const bad of [
    '/api/analytics/overview?range=1y',
    '/api/analytics/overview?unknown=1',
    '/api/analytics/attribution?module=not-a-module',
    '/api/analytics/attribution?module=cex-wick',
    '/api/analytics/export?kind=bad&format=csv',
    '/api/analytics/export?kind=daily&format=xlsx',
  ]) {
    const res = await fetch(`${baseUrl}${bad}`, { headers: { cookie } });
    assert.equal(res.status, 400, `${bad} 应返回 400`);
  }
});

test('回归[P1-1/P2-2]：异步 asset.history() 数值型 missingValues 标缺、异常降级，且 overview() 共享源单次去重', async () => {
  let assetCalls = 0;
  let crossExCalls = 0;
  let exdivCalls = 0;
  let mevCalls = 0;
  let dexLiveCalls = 0;
  let dexMakerCalls = 0;

  const runtime = openAnalytics({
    now: () => NOW_MS,
    asset: {
      history: async () => {
        assetCalls += 1;
        return {
          imported: true,
          dataKind: 'personal',
          today: '2026-12-18',
          trend: [
            { id: 1, date: '2026-12-15', time: NOW_MS - 3 * DAY_MS, total: 10_000, withdrawn: 0, held: 10_000, adjusted: 10_000, missingValues: 0 },
            { id: 2, date: '2026-12-16', time: NOW_MS - 2 * DAY_MS, total: 10_100, withdrawn: 0, held: 10_100, adjusted: 10_100, missingValues: 2 },
            { id: 3, date: '2026-12-17', time: NOW_MS - DAY_MS, total: 10_050, withdrawn: 0, held: 10_050, adjusted: 10_050, missingValues: 0 },
            { id: 4, date: '2026-12-18', time: NOW_MS, total: 10_200, withdrawn: 0, held: 10_200, adjusted: 10_200, missingValues: 0 },
          ],
        };
      },
    },
    crossEx: () => ({
      readonlyState: () => {
        crossExCalls += 1;
        return { configured: true, job: null };
      },
    }),
    exdivArb: {
      degradedReason: null,
      engine: {
        stateView: () => {
          exdivCalls += 1;
          return { positions: [], recentJobs: [] };
        },
      },
    },
    mev: {
      views: {
        state: () => {
          mevCalls += 1;
          return { mode: 'live', setup: { stage: 'ready', remote: false, error: null }, tokens: [], transactions: [], opportunities: [] };
        },
      },
    },
    dexForward: {
      async page(req) {
        assert.equal(req.noFetch, true, 'analytics 读 DEX IPC 必须带 noFetch=true');
        if (req.path === 'live') {
          dexLiveCalls += 1;
          return { status: 200, body: { trades: [], tradedMore: [], positions: [], totals: { trades: 0 } } };
        }
        if (req.path === 'maker') {
          dexMakerCalls += 1;
          return { status: 200, body: { mode: 'observe', trades: [], recentOrders: [] } };
        }
        return { status: 200, body: { summary: { trades: 0 }, orders: [] } };
      },
    },
  });

  const ac = new AbortController();
  const ov = await runtime.views.overview('30d', ac.signal);
  assert.equal(assetCalls, 1);
  assert.equal(ov.portfolio.imported, true);
  assert.equal(ov.portfolio.available, true);
  assert.equal(ov.portfolio.dataQuality.partial, true);
  assert.equal(ov.portfolio.series.find(p => p.date === '2026-12-16')?.partial, true);
  assert.equal(ov.portfolio.series.find(p => p.date === '2026-12-15')?.partial, false);
  // 单次 overview() 中归因与执行质量共享底层本地源与 DEX live/maker IPC，各仅读取 1 次
  assert.equal(crossExCalls, 1);
  assert.equal(exdivCalls, 1);
  assert.equal(mevCalls, 1);
  assert.equal(dexLiveCalls, 1);
  assert.equal(dexMakerCalls, 1);

  // 异步 asset.history() 拒绝时须优雅降级，不触发未捕获异常
  const broken = openAnalytics({
    now: () => NOW_MS,
    asset: {
      history: async () => {
        throw new Error('SQLITE_BUSY /var/lib/trading-platform/asset.sqlite');
      },
    },
  });
  const brokenOv = await broken.views.overview('7d', ac.signal);
  assert.equal(brokenOv.portfolio.available, false);
  assert.ok(brokenOv.portfolio.dataQuality.missingSources.includes('asset'));
  assert.ok(!brokenOv.portfolio.dataQuality.notes.join(' ').includes('/var/lib/trading-platform/asset.sqlite'));
});

test('回归[P1-2/P1-6]：除息套利字符串 filledQty 扣费翻转净胜率，且缺费时诚实留空净盈亏', async () => {
  // 1. 毛盈利 4、手续费 6 -> 扣费后净亏损 -2，净胜率必须为 0 而非按毛盈亏误算为 1
  const lossReport = await collectPnlAttribution({
    now: () => NOW_MS,
    exdivArb: {
      state: () => ({
        positions: [
          { id: 'ex-loss', mode: 'live', status: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - DAY_MS, realizedPnlUsd: 4.0 },
        ],
        recentJobs: [
          {
            id: 'exj-loss', positionId: 'ex-loss', status: 'completed', createdAt: NOW_MS - DAY_MS,
            legs: [
              { filledQty: '5', feeUsd: 3.5, status: 'filled' },
              { filledQty: '5', feeUsd: 2.5, status: 'filled' },
            ],
          },
        ],
      }),
    },
  }, '30d');
  const lossRow = lossReport.modules.find(m => m.module === 'exdiv-arb')!;
  assert.equal(lossRow.grossPnlUsd, 4);
  assert.equal(lossRow.feesUsd, 6);
  assert.equal(lossRow.netPnlUsd, -2);
  assert.equal(lossRow.winCount, 0);
  assert.equal(lossRow.winRate, 0);
  assert.equal(lossRow.dataQuality, 'complete');

  // 2. 任一已成交腿缺少 feeUsd -> 仅输出毛盈亏，手续费/净盈亏/净胜率均诚实为 null
  const missingFeeReport = await collectPnlAttribution({
    now: () => NOW_MS,
    exdivArb: {
      state: () => ({
        positions: [
          { id: 'ex-nf', mode: 'live', status: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - DAY_MS, realizedPnlUsd: 10.0 },
        ],
        recentJobs: [
          {
            id: 'exj-nf', positionId: 'ex-nf', status: 'completed', createdAt: NOW_MS - DAY_MS,
            legs: [
              { filledQty: '3', feeUsd: 1.5, status: 'filled' },
              { filledQty: '3', feeUsd: null, status: 'filled' },
            ],
          },
        ],
      }),
    },
  }, '30d');
  const missingRow = missingFeeReport.modules.find(m => m.module === 'exdiv-arb')!;
  assert.equal(missingRow.grossPnlUsd, 10);
  assert.equal(missingRow.feesUsd, null);
  assert.equal(missingRow.netPnlUsd, null);
  assert.equal(missingRow.winCount, null);
  assert.equal(missingRow.winRate, null);
  assert.equal(missingRow.dataQuality, 'partial');
});

test('回归[P1-3]：DEX 实盘 tradedMore 数组截断识别与执行质量残腿分母剔除未成交', async () => {
  const attr = await collectPnlAttribution({
    now: () => NOW_MS,
    dex: {
      readLive: async () => ({
        totals: { trades: 80, netUsd: 250, wins: 50 },
        trades: [
          { id: 'nf-1', state: 'not_filled', openedAt: NOW_MS - DAY_MS, closedAt: NOW_MS - DAY_MS, netUsd: null, a: { qty: 0, feesUsd: 0 }, b: { qty: 0, feesUsd: 0 } },
          { id: 't-1', state: 'closed', openedAt: NOW_MS - DAY_MS, closedAt: NOW_MS - DAY_MS, netUsd: 15, a: { qty: 1, feesUsd: 1 }, b: { qty: 1, feesUsd: 1 } },
        ],
        tradedMore: [
          { id: 't-2', state: 'closed', openedAt: NOW_MS - 2 * DAY_MS, closedAt: NOW_MS - 2 * DAY_MS, netUsd: 10, a: { qty: 1, feesUsd: 0.5 }, b: { qty: 1, feesUsd: 0.5 } },
        ],
      }),
      readScalpProfit: async () => ({ summary: { trades: 0 } }),
      readMaker: async () => ({ mode: 'observe', trades: [] }),
    },
  }, '30d');
  const liveAttr = attr.modules.find(m => m.module === 'dex-live')!;
  assert.equal(liveAttr.tradeCount, 2);
  assert.equal(liveAttr.netPnlUsd, 25);
  assert.equal(liveAttr.dataQuality, 'partial');
  assert.match(liveAttr.notes.join(' '), /80/);

  // 执行质量：合并 trades 与 tradedMore，且 residualLegRate 分母仅计实际成交持仓（排除 zero-fill not_filled）
  const execWithHistory = await collectExecutionQuality({
    now: () => NOW_MS,
    dex: {
      readLive: async () => ({
        trades: [
          { id: 'nf-1', state: 'not_filled', closedAt: NOW_MS - DAY_MS, a: { qty: 0 }, b: { qty: 0 }, singleLeg: false, orders: [] },
          { id: 'nf-2', state: 'not_filled', closedAt: NOW_MS - DAY_MS, a: { qty: 0 }, b: { qty: 0 }, singleLeg: false, orders: [] },
          { id: 't-1', state: 'closed', closedAt: NOW_MS - DAY_MS, netUsd: 10, a: { qty: 1 }, b: { qty: 1 }, singleLeg: false, orders: [] },
        ],
        tradedMore: [
          { id: 't-2', state: 'closed', closedAt: NOW_MS - 2 * DAY_MS, netUsd: -2, a: { qty: 1 }, b: { qty: 0 }, singleLeg: true, orders: [] },
        ],
        positions: [],
        outcomes: { total: { traded: 2, notFilled: 2, other: 0, singleLeg: 1 } },
      }),
      readScalpTelemetry: async () => ({ summary: { sent: 0 }, orders: [] }),
      readMaker: async () => ({ mode: 'observe', funnel: { submitted: 0, placed: 0, filledNormal: 0, filledDuringCancel: 0 }, recentOrders: [] }),
    },
  }, '30d');
  const liveExecHist = execWithHistory.modules.find(m => m.module === 'dex-live')!;
  assert.equal(liveExecHist.residualLegRate, 0.5);

  // 执行质量回退 outcomes.total 时：仅在 all 窗口允许回退，singleLeg 为 traded 子集，不重复计入 outTotal；非 all 窗口严禁回退全历史
  const execOutcomesAll = await collectExecutionQuality({
    now: () => NOW_MS,
    dex: {
      readLive: async () => ({
        trades: [],
        tradedMore: [],
        positions: [],
        outcomes: { total: { traded: 8, notFilled: 2, other: 0, singleLeg: 2 } },
      }),
      readScalpTelemetry: async () => ({ summary: { sent: 0 }, orders: [] }),
      readMaker: async () => ({ mode: 'observe', funnel: { submitted: 0, placed: 0, filledNormal: 0, filledDuringCancel: 0 }, recentOrders: [] }),
    },
  }, 'all');
  const liveExecOut = execOutcomesAll.modules.find(m => m.module === 'dex-live')!;
  assert.equal(liveExecOut.fillRate, 0.8);
  assert.equal(liveExecOut.residualLegRate, 0.25);

  const execOutcomes30d = await collectExecutionQuality({
    now: () => NOW_MS,
    dex: {
      readLive: async () => ({
        trades: [],
        tradedMore: [],
        positions: [],
        outcomes: { total: { traded: 8, notFilled: 2, other: 0, singleLeg: 2 } },
      }),
      readScalpTelemetry: async () => ({ summary: { sent: 0 }, orders: [] }),
      readMaker: async () => ({ mode: 'observe', funnel: { submitted: 0, placed: 0, filledNormal: 0, filledDuringCancel: 0 }, recentOrders: [] }),
    },
  }, '30d');
  const liveExec30d = execOutcomes30d.modules.find(m => m.module === 'dex-live')!;
  assert.equal(liveExec30d.fillRate, null, '非 all 窗口严禁回退全历史 outcomes.total');
  assert.equal(liveExec30d.residualLegRate, null);
});

test('MEV 失联、协议不兼容或完整状态过期时，旧快照不再进入当前归因和执行质量', async () => {
  for (const worker of [
    { status: 'degraded', stale: true },
    { status: 'offline', stale: false },
    { status: 'incompatible', stale: false },
  ]) {
    const collectors = {
      now: () => NOW_MS,
      mevState: () => ({
        setup: { stage: 'ready', remote: true }, worker,
        tokens: [{ symbol: 'WETH', priceUsd: 3_000 }],
        transactions: [{ createdAt: NOW_MS - 1000, status: 'success', profitUsd: 10, feeEth: 0.001, bribeEth: 0 }],
      }),
    };
    const attr = await collectPnlAttribution(collectors, '7d');
    const quality = await collectExecutionQuality(collectors, '7d');
    for (const report of [attr, quality]) {
      assert.ok(report.dataQuality.missingSources.includes('mev'));
      const row = report.modules.find(m => m.module === 'mev')!;
      assert.equal(row.enabled, true);
      assert.equal(row.dataQuality, 'unavailable');
    }
    assert.equal(attr.modules.find(m => m.module === 'mev')!.netPnlUsd, null);
    assert.equal(attr.totals.netPnlUsd, null);
    assert.equal(quality.modules.find(m => m.module === 'mev')!.orderCount, null);
  }
});

test('MEV 降级时仍计入未过期的完整快照', async () => {
  const collectors = {
    now: () => NOW_MS,
    mevState: () => ({
      setup: { stage: 'ready', remote: true }, worker: { status: 'degraded', stale: false },
      tokens: [{ symbol: 'WETH', priceUsd: 3_000 }],
      transactions: [{ createdAt: NOW_MS - 1000, status: 'success', profitUsd: 10, feeEth: 0.001, bribeEth: 0 }],
    }),
  };
  const attr = await collectPnlAttribution(collectors, '7d');
  const quality = await collectExecutionQuality(collectors, '7d');
  assert.equal(attr.modules.find(m => m.module === 'mev')!.netPnlUsd, 7);
  assert.equal(quality.modules.find(m => m.module === 'mev')!.orderCount, 1);
});

test('MEV 账单缺项只撤下相关字段，零金额仍是有效证据', async () => {
  async function report(feeEth: unknown, bribeEth: unknown, status = 'success') {
    const result = await collectPnlAttribution({
      now: () => NOW_MS,
      mevState: () => ({
        worker: { status: 'online', stale: false }, tokens: [{ symbol: 'WETH', priceUsd: 3_000 }],
        transactions: [{ createdAt: NOW_MS - 1000, status, profitUsd: 10, feeEth, bribeEth }],
      }),
    }, '7d');
    const row = result.modules.find(m => m.module === 'mev')!;
    return [row.grossPnlUsd, row.feesUsd, row.netPnlUsd, row.winRate];
  }
  // 已扣贿赂利润 $10。Gas 0.001 ETH = $3，贿赂 0.002 ETH = $6。
  assert.deepEqual(await report(null, 0.002), [16, null, null, null]);
  assert.deepEqual(await report('invalid', 0.002), [16, null, null, null]);
  assert.deepEqual(await report(-0.001, 0.002), [16, null, null, null]);
  assert.deepEqual(await report(0.001, null), [null, null, 7, 1]);
  assert.deepEqual(await report(null, null, 'reverted'), [0, null, null, null]);
  assert.deepEqual(await report(0, 0), [10, 0, 10, 1]);
});

test('回归[P1-7]：MEV 成功含贿赂不重复扣减、回滚扣 Gas 计负收益，且缺 WETH 现价留空', async () => {
  const mixed = await collectPnlAttribution({
    now: () => NOW_MS,
    mevState: () => ({
      mode: 'live',
      setup: { stage: 'ready', remote: false, error: null },
      tokens: [{ symbol: 'WETH', priceUsd: 3000 }],
      transactions: [
        // success: profitUsd=10 已扣 bribe($6) -> gross=16, fees=gas($3)+bribe($6)=9, net=10-3=7
        { createdAt: NOW_MS - 2 * DAY_MS, settledAt: NOW_MS - 2 * DAY_MS, status: 'success', profitUsd: 10, feeEth: 0.001, bribeEth: 0.002 },
        // reverted: gross=0, fees=gas($3)=3, net=-3
        { createdAt: NOW_MS - DAY_MS, settledAt: NOW_MS - DAY_MS, status: 'reverted', profitUsd: null, feeEth: 0.001, bribeEth: 0 },
      ],
      opportunities: [],
    }),
  }, '30d');
  const mevRow = mixed.modules.find(m => m.module === 'mev')!;
  assert.equal(mevRow.grossPnlUsd, 16);
  assert.equal(mevRow.feesUsd, 12);
  assert.equal(mevRow.netPnlUsd, 4);
  assert.equal(mevRow.grossPnlUsd! - mevRow.feesUsd!, mevRow.netPnlUsd);
  assert.equal(mevRow.winCount, 1);
  assert.equal(mevRow.winRate, 0.5);

  // 缺 WETH 现价且有非零 bribeEth -> gross/fees/net 均诚实为 null
  const noPx = await collectPnlAttribution({
    now: () => NOW_MS,
    mevState: () => ({
      mode: 'live',
      setup: { stage: 'ready', remote: false, error: null },
      tokens: [],
      transactions: [
        { createdAt: NOW_MS - DAY_MS, settledAt: NOW_MS - DAY_MS, status: 'success', profitUsd: 10, feeEth: 0.001, bribeEth: 0.002 },
      ],
      opportunities: [],
    }),
  }, '30d');
  const noPxRow = noPx.modules.find(m => m.module === 'mev')!;
  assert.equal(noPxRow.grossPnlUsd, null);
  assert.equal(noPxRow.feesUsd, null);
  assert.equal(noPxRow.netPnlUsd, null);
  assert.equal(noPxRow.winCount, null);
  assert.equal(noPxRow.winRate, null);
});

test('审计回归[#51 P1-8, P2-4 & #77 P1-23..26]：Maker返佣保号、缺feeCoin不当USD、dex-maker标partial、winRate按可定盈亏分母与执行质量窗口/观察隔离', async () => {
  // 1. CrossEx Maker 负手续费返佣保留原符号；Options 负手续费返佣保留原符号不虚增 gross；
  //    dex-maker 缺 grossUsd/feesUsd 标 null + partial；汇总 winRate 分母采用 pricedTradeCount
  const attr = await collectPnlAttribution({
    now: () => NOW_MS,
    crossExState: () => ({
      configured: true,
      job: {
        id: 'cx-rebate',
        updatedAt: NOW_MS - DAY_MS,
        lastOrders: [
          { at: NOW_MS - DAY_MS, status: 'filled', filled: '10', fee: '-1.5', feeCoin: 'USDT' },
          { at: NOW_MS - DAY_MS, status: 'filled', filled: '10', fee: '0.5', feeCoin: 'USDC' },
        ],
      },
    }),
    options: {
      running: () => true,
      performance: () => ({
        groups: [
          // netPnl=24, openFee=-5(返佣), closeFee=1, deliveryFee=0 -> fees=-4, gross=24+(-4)=20 (绝不虚增为30)
          { status: 'closed', closedAt: NOW_MS - DAY_MS, netPnl: 24, openFee: -5, closeFee: 1, deliveryFee: 0 },
          // 第二笔缺 netPnl：不计入 pricedTradeCount，汇总 winRate 仍应按已定盈亏笔数计算
          { status: 'closed', closedAt: NOW_MS - DAY_MS, netPnl: null, openFee: 0, closeFee: 0, deliveryFee: 0 },
        ],
      }),
    },
    dex: {
      readLive: async () => ({ trades: [], tradedMore: [] }),
      readScalpProfit: async () => ({ summary: { trades: 0 } }),
      readMaker: async () => ({
        mode: 'live',
        trades: [
          { mode: 'live', closedAt: NOW_MS - DAY_MS, netUsd: 12 }, // 缺 grossUsd / feesUsd
        ],
      }),
    },
  }, '30d');

  const cxRow = attr.modules.find(m => m.module === 'crossex')!;
  assert.equal(cxRow.feesUsd, -1, 'CrossEx 负返佣须保留原符号（-1.5 + 0.5 = -1）');

  const optRow = attr.modules.find(m => m.module === 'options')!;
  assert.equal(optRow.feesUsd, -4, 'Options 负手续费返佣须保留原符号');
  assert.equal(optRow.grossPnlUsd, 20, 'Options 毛盈亏 = net + signedFees = 20，不得被 Math.abs 虚增为 30');
  assert.equal(optRow.winCount, 1);
  assert.equal(optRow.winRate, 1);

  const mkRow = attr.modules.find(m => m.module === 'dex-maker')!;
  assert.equal(mkRow.netPnlUsd, 12);
  assert.equal(mkRow.grossPnlUsd, null, 'dex-maker 缺 grossUsd 须诚实为 null');
  assert.equal(mkRow.feesUsd, null, 'dex-maker 缺 feesUsd 须诚实为 null');
  assert.equal(mkRow.dataQuality, 'partial', 'dex-maker 缺分项须标 partial');

  // 汇总 winRate：Options 1/1 + dex-maker 1/1 = 2/2 = 1（不被 Options 未定盈亏那 1 笔稀释为 2/3）
  assert.equal(attr.totals.winCount, 2);
  assert.equal(attr.totals.winRate, 1);

  // CrossEx 缺 feeCoin 且 fee !== 0 时不得按 USD 计入
  const cxMissingCoin = await collectPnlAttribution({
    now: () => NOW_MS,
    crossExState: () => ({
      configured: true,
      job: {
        id: 'cx-nocoin',
        updatedAt: NOW_MS - DAY_MS,
        lastOrders: [{ at: NOW_MS - DAY_MS, status: 'filled', filled: '5', fee: '2.5', feeCoin: '' }],
      },
    }),
  }, '30d');
  assert.equal(cxMissingCoin.modules.find(m => m.module === 'crossex')!.feesUsd, null);

  // 2. Execution quality：CrossEx pending/ioc/iocConflict/非运行残腿/窗口过滤 + dex-live active 窗口过滤 + dex-maker 非 all 隔离 observe
  const exec = await collectExecutionQuality({
    now: () => NOW_MS,
    crossExState: () => ({
      configured: true,
      iocConflict: true,
      owned: { GATE: '2', BINANCE: '0', OKX: '0' },
      job: {
        id: 'cx-exec-1',
        status: 'review',
        updatedAt: NOW_MS - DAY_MS,
        pending: { clientOrderId: 'koru-m-1', at: NOW_MS - 10_000 },
        ioc: { clientOrderId: 'koru-i-1', at: NOW_MS - 5_000 },
        lastOrders: [
          { at: NOW_MS - 40 * DAY_MS, status: 'filled', terminal: true, qty: '10', filled: '10' }, // 30d 窗口外，应被过滤
          { at: NOW_MS - DAY_MS, status: 'filled', terminal: true, qty: '10', filled: '10' },
        ],
      },
    }),
    dex: {
      readLive: async () => ({
        trades: [],
        tradedMore: [],
        positions: [{
          id: 'act-1',
          state: 'open',
          openedAt: NOW_MS - 45 * DAY_MS,
          singleLeg: false,
          orders: [
            { sentAt: NOW_MS - 45 * DAY_MS, filledQty: 1, qty: 1, status: 'filled' }, // 窗外
            { sentAt: NOW_MS - DAY_MS, filledQty: 0, qty: 1, status: 'pending' },     // 窗内
          ],
        }],
      }),
      readScalpTelemetry: async () => ({ summary: { sent: 0 }, orders: [] }),
      readMaker: async () => ({
        mode: 'observe',
        funnel: { submitted: 100, placed: 90, filledNormal: 80, filledDuringCancel: 0 },
        hedgeSlipDist: { mean: 9.9 },
        recentOrders: [
          { mode: 'observe', createdAt: NOW_MS - DAY_MS, status: 'filled', filledQty: 1, qty: 1, hedgeSlipBps: 9.9 },
        ],
      }),
    },
  }, '30d');

  const cxExec = exec.modules.find(m => m.module === 'crossex')!;
  assert.equal(cxExec.orderCount, 3, '1 笔窗内 lastOrders + 1 pending + 1 ioc（排除 40 天前窗外订单）');
  assert.equal(cxExec.stuckOrderRate, 0.6667);
  assert.equal(cxExec.residualLegRate, 1, 'iocConflict 与非运行 owned 残腿须计入残腿率');

  const dlExec = exec.modules.find(m => m.module === 'dex-live')!;
  assert.equal(dlExec.orderCount, 1, 'dex-live 活跃仓位订单须按 windowStartMs 过滤');
  assert.equal(dlExec.stuckOrderRate, 1);

  const mkExec = exec.modules.find(m => m.module === 'dex-maker')!;
  assert.equal(mkExec.orderCount, 0, 'observe 模拟盘挂单不得计入实盘执行质量');
  assert.equal(mkExec.fillRate, null);
  assert.equal(mkExec.avgSlippageBps, null);
  assert.equal(exec.summary.avgSlippageBps, null, 'observe 模式 dex-maker 不得污染平台执行质量汇总');

  // dex-maker live 模式在非 all 窗口内仅按窗内 recentOrders 计算，不回退全历史 funnel/hedgeSlipDist
  const execMakerLive = await collectExecutionQuality({
    now: () => NOW_MS,
    dex: {
      readLive: async () => ({ trades: [], tradedMore: [], positions: [] }),
      readScalpTelemetry: async () => ({ summary: { sent: 0 }, orders: [] }),
      readMaker: async () => ({
        mode: 'live',
        funnel: { submitted: 100, placed: 100, filledNormal: 99, filledDuringCancel: 0 },
        hedgeSlipDist: { avgBps: 12.3 },
        recentOrders: [
          { mode: 'live', createdAt: NOW_MS - 40 * DAY_MS, status: 'filled', filledQty: 1, qty: 1, hedgeSlipBps: 50 },
          { mode: 'live', createdAt: NOW_MS - DAY_MS, status: 'filled', filledQty: 1, qty: 1, hedgeSlipBps: 2 },
          { mode: 'live', createdAt: NOW_MS - DAY_MS, status: 'cancelled', filledQty: 0, qty: 1 },
          { mode: 'observe', createdAt: NOW_MS - DAY_MS, status: 'filled', filledQty: 1, qty: 1, hedgeSlipBps: 99 },
        ],
      }),
    },
  }, '30d');
  const mkLive = execMakerLive.modules.find(m => m.module === 'dex-maker')!;
  assert.equal(mkLive.orderCount, 2, '仅统计 30d 窗内实盘 recentOrders');
  assert.equal(mkLive.fillRate, 0.5, '非 all 窗口严禁回退全历史 funnel');
  assert.equal(mkLive.avgSlippageBps, 2, '非 all 窗口严禁回退全历史 hedgeSlipDist 或混入 observe');
});
