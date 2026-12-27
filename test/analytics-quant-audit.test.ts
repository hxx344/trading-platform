// 绩效归因与外部套利校准核算修复单测（含独立手算真值断言）：
// - P1-6：剔除 partial/missingValues 残缺资产快照参与期初期末、累计收益、最大回撤与日收益统计
// - P1-7：跨多日采样间隔按跨越天数做时间加权残差方差估计，消除 √k 倍夏普/索提诺虚增
// - P1-8：Hyperliquid spotMetaAndAssetCtxs 按 ctx.coin 匹配 canonical USDC 现货价，且 unifiedAccount / portfolioMargin 剔除重复回显现货抵押品
// - P1-9：Lighter 全历史校准固定 start_timestamp='0' 防止短窗洗白爆仓子号藏亏；Variational 多 SettlementPool 先按 walletHash 汇总再加一次 HL + Lighter
// - P2-22：归因底栏主合计行仅聚合 netPnlUsd !== null 同集合模块，保证 Gross + Funding - Fees === Net 会计恒等式闭合
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildExternalArbReport } from '../src/service/analytics/external-arb/attribution.ts';
import { parseSpotPricesFromMetaCtxs, syncHyperliquidAddress } from '../src/service/analytics/external-arb/hyperliquid-sync.ts';
import { syncLighterAddress } from '../src/service/analytics/external-arb/lighter-sync.ts';
import { ExternalArbStore, addressHash } from '../src/service/analytics/external-arb/store.ts';
import { maskEvmAddress, type ExternalArbDedupKeys } from '../src/service/analytics/external-arb/types.ts';
import { collectPnlAttribution } from '../src/service/analytics/pnl-attribution.ts';
import { annualizedIntervalStats, computePortfolioMetrics } from '../src/service/analytics/portfolio-metrics.ts';
import { DAY_MS } from '../src/service/analytics/types.ts';

const NOW_MS = Date.parse('2026-12-20T12:00:00Z');
const SYNTH_WALLET = `0x${'a7'.repeat(20)}`;
const SYNTH_POOL_1 = `0x${'b1'.repeat(20)}`;
const SYNTH_POOL_2 = `0x${'b2'.repeat(20)}`;
const EMPTY_DEDUP: ExternalArbDedupKeys = {
  walletAddresses: new Set(),
  txHashes: new Set(),
  binanceOrderIds: new Set(),
};

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeTmpStore(t: TestContext): ExternalArbStore {
  const dir = mkdtempSync(join(tmpdir(), 'tp-analytics-quant-audit-'));
  const store = new ExternalArbStore(join(dir, 'analytics-external-arb.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test('P1-6：剔除 partial/missingValues>0 残缺快照参与收益、回撤与日收益，消除假 -49.9% 暴跌', () => {
  const baseTime = Date.parse('2026-12-10T00:00:00+08:00');
  // 4 日稳定净值 [100000, 50100(missingValues=1), 100200, 100300]，真实每日赚 +$100，0 回撤
  // 完整点：Day 0 (100000) -> Day 2 (100200, stepDays=2, R=+0.002) -> Day 3 (100300, stepDays=1, R=+100/100200)
  const trend4 = [
    { id: 1, date: '2026-12-10', time: baseTime, total: 100_000, withdrawn: 0, held: 100_000, adjusted: 100_000, missingValues: 0 },
    { id: 2, date: '2026-12-11', time: baseTime + DAY_MS, total: 50_100, withdrawn: 0, held: 50_100, adjusted: 50_100, missingValues: 1 },
    { id: 3, date: '2026-12-12', time: baseTime + 2 * DAY_MS, total: 100_200, withdrawn: 0, held: 100_200, adjusted: 100_200, missingValues: 0 },
    { id: 4, date: '2026-12-13', time: baseTime + 3 * DAY_MS, total: 100_300, withdrawn: 0, held: 100_300, adjusted: 100_300, missingValues: 0 },
  ];

  const report4 = computePortfolioMetrics({
    history: { imported: true, dataKind: 'personal', today: '2026-12-13', trend: trend4 },
    strategyRealizedNetPnlUsd: 300,
    strategyRealizedPartial: false,
    range: '30d',
    nowMs: baseTime + 3 * DAY_MS,
  });

  // 手算真值：起点 100000，终点 100300，累计 +$300 (+0.30%)，回撤 0（绝非 -49900 / -49.9%），有效完整区间 2 段（< 3 故夏普/索提诺为 null）
  assert.equal(report4.startEquityUsd, 100_000);
  assert.equal(report4.endEquityUsd, 100_300);
  assert.equal(report4.cumulativeReturnUsd, 300);
  assert.equal(report4.cumulativeReturnPct, 0.3);
  assert.equal(report4.maxDrawdownUsd, 0);
  assert.equal(report4.maxDrawdownPct, 0);
  assert.equal(report4.validDailyReturnCount, 2);
  assert.equal(report4.sharpeRatio, null);
  assert.equal(report4.sortinoRatio, null);
  assert.equal(report4.dataQuality.partial, true);
  // 明细保留 4 个点并给第 2 个点标 partial=true，且不给残缺点编造假回撤
  assert.equal(report4.series.length, 4);
  assert.equal(report4.series[1]!.partial, true);
  assert.equal(report4.series[1]!.drawdownUsd, null);
  assert.equal(report4.series[1]!.drawdownPct, null);

  // 截取前 2 日（仅 1 个完整点 + 1 个残缺点）：与 #/asset 对齐，累计收益与最大回撤均须为 null（绝不能输出 -49900 / -49.9%）
  const report2 = computePortfolioMetrics({
    history: { imported: true, dataKind: 'personal', today: '2026-12-11', trend: trend4.slice(0, 2) },
    strategyRealizedNetPnlUsd: null,
    strategyRealizedPartial: true,
    range: '30d',
    nowMs: baseTime + DAY_MS,
  });
  assert.equal(report2.startEquityUsd, 100_000);
  assert.equal(report2.endEquityUsd, 100_000);
  assert.equal(report2.cumulativeReturnUsd, null);
  assert.equal(report2.cumulativeReturnPct, null);
  assert.equal(report2.maxDrawdownUsd, null);
  assert.equal(report2.maxDrawdownPct, null);
});

test('P1-7：跨 30 日采样区间按时间加权残差方差估计，消除 √30 倍年化夏普/索提诺虚增', () => {
  // 独立手算真值（4 段 30 日区间收益率 [+6%, -3%, +9%, +6%]，每段 k=30 天，总天数 120 天）：
  // μ_1 = (0.06 - 0.03 + 0.09 + 0.06) / 120 = 0.18 / 120 = 0.0015 / day
  // k*μ_1 = 0.045；残差 = [+0.015, -0.075, +0.045, +0.015]
  // Σ(diff^2 / 30) = (0.000225 + 0.005625 + 0.002025 + 0.000225) / 30 = 0.0081 / 30 = 0.00027
  // σ_1 = sqrt(0.00027 / (4 - 1)) = sqrt(0.00009) = 0.00948683298...
  // 年化 Sharpe = (0.0015 / 0.00948683298) * sqrt(365) = 3.02059... -> round2 = 3.02
  // 下行日偏差 = sqrt(((-0.03)^2 / 30) / 4) = sqrt(0.0000075) = 0.00273861278...
  // 年化 Sortino = (0.0015 / 0.00273861278) * sqrt(365) = 10.46380... -> round2 = 10.46
  const direct = annualizedIntervalStats([
    { ret: 0.06, days: 30 },
    { ret: -0.03, days: 30 },
    { ret: 0.09, days: 30 },
    { ret: 0.06, days: 30 },
  ]);
  assert.equal(direct.sharpeRatio, 3.02);
  assert.equal(direct.sortinoRatio, 10.46);

  // 通过 computePortfolioMetrics 端到端验证 5 个相隔 30 天的净值快照
  const t0 = Date.parse('2026-08-01T00:00:00+08:00');
  const eq0 = 100_000;
  const eq1 = eq0 * 1.06;
  const eq2 = eq1 * 0.97;
  const eq3 = eq2 * 1.09;
  const eq4 = eq3 * 1.06;
  const values = [eq0, eq1, eq2, eq3, eq4];
  const trend = values.map((adjusted, idx) => {
    const time = t0 + idx * 30 * DAY_MS;
    const date = new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
    return { id: idx + 1, date, time, total: adjusted, withdrawn: 0, held: adjusted, adjusted };
  });

  const report = computePortfolioMetrics({
    history: { imported: true, dataKind: 'personal', today: '2026-12-01', trend },
    strategyRealizedNetPnlUsd: null,
    strategyRealizedPartial: true,
    range: 'all',
    nowMs: t0 + 120 * DAY_MS,
  });
  assert.equal(report.validDailyReturnCount, 4);
  assert.equal(report.sharpeRatio, 3.02, '不得按几何日均单点将夏普虚增 √30 倍至 16.22');
  assert.equal(report.sortinoRatio, 10.46, '不得按几何日均单点将索提诺虚增至 54.13');
});

test('P1-8：HL spotMetaAndAssetCtxs 按 ctx.coin 匹配现货价，unifiedAccount 剔除多子盘镜像抵押品还原 3.60x critical 马丁风险', async t => {
  const store = makeTmpStore(t);

  // 1) 单测 parseSpotPricesFromMetaCtxs：ctxs 顺序与 universe 下标完全错位，且含非 canonical 低成交量同名对干扰
  const metaCtxs = [
    {
      tokens: [
        { index: 0, name: 'USDC' },
        { index: 150, name: 'HYPE' },
        { index: 151, name: 'PURR' },
      ],
      universe: [
        { name: 'PURR/USDC', tokens: [151, 0], isCanonical: true },
        { name: '@999', tokens: [150, 0], isCanonical: false },
        { name: '@107', tokens: [150, 0], isCanonical: true },
      ],
    },
    [
      { coin: '@107', midPx: '25.0', dayNtlVlm: '5000000' },
      { coin: 'PURR/USDC', midPx: '0.5', dayNtlVlm: '100000' },
      { coin: '@999', midPx: '0.5', dayNtlVlm: '10' },
    ],
  ];
  const pxMap = parseSpotPricesFromMetaCtxs(metaCtxs);
  assert.equal(pxMap.get('HYPE'), 25);
  assert.equal(pxMap.get('PURR'), 0.5);

  // 2) 统一账户端到端：真实净值 = 100k USDC + 1k HYPE @ $25 = $125,000；
  // 主站 / xyz / io / para 的 marginSummary.accountValue 均镜像回显 $100,000 USDC 共享抵押品（合计镜像 $400,000）；
  // 逆势未成交挂单 $450,000 -> 真实潜在总杠杆 = 450,000 / 125,000 = 3.60x -> critical
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; user?: string; dex?: string };
    if (body.type === 'userFillsByTime' || body.type === 'userTwapSliceFills' || body.type === 'userFunding') {
      return jsonResp([]);
    }
    if (body.type === 'userAbstraction') {
      return jsonResp('unifiedAccount');
    }
    if (body.type === 'portfolio') {
      return jsonResp([
        ['day', { accountValueHistory: [[NOW_MS, '125000.0']] }],
        ['allTime', { pnlHistory: [[NOW_MS, '15000.0']] }],
        ['perpAllTime', { pnlHistory: [[NOW_MS, '15000.0']] }],
      ]);
    }
    if (body.type === 'subAccounts') return jsonResp([]);
    if (body.type === 'clearinghouseState') {
      return jsonResp({ marginSummary: { accountValue: '100000.0' }, assetPositions: [] });
    }
    if (body.type === 'spotClearinghouseState') {
      return jsonResp({
        balances: [
          { coin: 'USDC', total: '100000.0' },
          { coin: 'HYPE', total: '1000.0' },
        ],
      });
    }
    if (body.type === 'spotMetaAndAssetCtxs') {
      return jsonResp([
        {
          tokens: [
            { index: 0, name: 'USDC' },
            { index: 150, name: 'HYPE' },
            { index: 151, name: 'PURR' },
          ],
          universe: [
            { name: 'PURR/USDC', tokens: [151, 0], isCanonical: true },
            { name: '@107', tokens: [150, 0], isCanonical: true },
          ],
        },
        // 故意与 universe 反向排列：ctxs[1] 为 $0.50 的 PURR，检验不会误配给 universe[1] 的 HYPE
        [
          { coin: '@107', midPx: '25.0', dayNtlVlm: '5000000' },
          { coin: 'PURR/USDC', midPx: '0.5', dayNtlVlm: '100000' },
        ],
      ]);
    }
    if (body.type === 'allMids') return jsonResp({});
    if (body.type === 'frontendOpenOrders') {
      if (!body.dex) {
        return jsonResp([
          { coin: 'BTC', side: 'B', limitPx: '90000.0', sz: '5.0', reduceOnly: false },
        ]);
      }
      return jsonResp([]);
    }
    return jsonResp([]);
  };

  await syncHyperliquidAddress({
    store,
    address: SYNTH_WALLET,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });

  const rows = store.listHlCalibrations();
  assert.equal(rows.length, 1);
  const hl = rows[0]!;
  assert.equal(hl.completeness, 'complete');
  assert.equal(hl.spotStableUsd, 100_000);
  assert.equal(hl.spotNonStableUsd, 25_000);
  assert.equal(hl.mainPerpEquityUsd, 0);
  assert.equal(hl.hip3EquityUsd, 0);
  assert.equal(hl.equityUsd, 125_000);
  assert.equal(hl.restingOpenOrdersUsd, 450_000);
  assert.equal(hl.restingOrderMultiple, 3.6);
  assert.equal(hl.potentialLeverage, 3.6);
  assert.equal(hl.martingaleRisk, 'critical');
});

test('P1-9：Lighter 校准固定 start_timestamp=0 保留 60d 前爆仓子号藏亏；双 SettlementPool 按 walletHash 汇总后仅加一次 HL+Lighter', async t => {
  const store = makeTmpStore(t);
  const subShard = 2 ** 48 - 70_001;
  const seenStartTimestamps: string[] = [];

  // 1) 主号近 20d +$20,000；2^48-k 子号 60d 前爆仓 -$500,000（30d 窗口内无新点）；传入 30d lookbackStartMs 仍须拉取 start_timestamp='0'
  const lighterFetcher: typeof fetch = async input => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (url.pathname.endsWith('/account')) {
      return jsonResp({
        code: 200,
        total: 2,
        accounts: [
          { account_index: 101, account_type: 0, l1_address: SYNTH_WALLET, total_asset_value: '25000', positions: [] },
          { account_index: subShard, account_type: 1, l1_address: SYNTH_WALLET, total_asset_value: '0', positions: [] },
        ],
      });
    }
    if (url.pathname.endsWith('/pnl')) {
      const startTs = Number(url.searchParams.get('start_timestamp') ?? '0');
      seenStartTimestamps.push(String(startTs));
      const idx = Number(url.searchParams.get('value'));
      const allSeries = idx === 101
        ? [{ timestamp: NOW_MS - 20 * DAY_MS, trade_pnl: '0', staking_pnl: '0' },
           { timestamp: NOW_MS, trade_pnl: '20000', staking_pnl: '0' }]
        : [{ timestamp: NOW_MS - 70 * DAY_MS, trade_pnl: '0', staking_pnl: '0' },
           { timestamp: NOW_MS - 60 * DAY_MS, trade_pnl: '-500000', staking_pnl: '0' }];
      const filtered = allSeries.filter(p => p.timestamp >= startTs);
      return jsonResp({ code: 200, pnl: filtered });
    }
    return jsonResp({ code: 200 });
  };

  await syncLighterAddress({
    store,
    address: SYNTH_WALLET,
    venues: ['lighter'],
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher: lighterFetcher,
    spacingMs: 0,
  });

  assert.deepEqual(seenStartTimestamps, ['0', '0']);
  const ltRows = store.listLighterCalibrations();
  assert.equal(ltRows.length, 1);
  assert.equal(ltRows[0]!.mainTradePnlUsd, 20_000);
  assert.equal(ltRows[0]!.subaccountTradePnlUsd, -500_000);
  assert.equal(ltRows[0]!.mergedTradePnlUsd, -480_000);
  assert.equal(ltRows[0]!.subaccountLossConcealment, true);

  // 2) 同地址 2 个 Variational SettlementPool（+$120,000 与 +$40,000）+ HL (-$100,000) + Lighter (-$50,000)
  // 真实跨所闭环净额 = (+120,000 + +40,000) + (-100,000) + (-50,000) = +$10,000（绝不在每池重复扣减 -$150,000 输出 -30,000 / -110,000）
  const wHash = addressHash(SYNTH_WALLET);
  store.upsertHlCalibration({
    walletHash: wHash,
    accountRef: maskEvmAddress(SYNTH_WALLET),
    completeness: 'complete',
    incompleteReason: null,
    subaccountCount: 0,
    mergedAccountCount: 1,
    failedSubaccountCount: 0,
    combinedAllTimePnlUsd: -100_000,
    perpAllTimePnlUsd: -100_000,
    calibratedNetPnlUsd: -100_000,
    mtmIllusionDeltaUsd: 0,
    spotPerpIllusion: false,
    matchedSpotPerpPairs: [],
    equityUsd: 200_000,
    spotStableUsd: 200_000,
    spotNonStableUsd: 0,
    mainPerpEquityUsd: 0,
    hip3EquityUsd: 0,
    liveLongUsd: 0,
    liveShortUsd: 100_000,
    liveGrossPositionUsd: 100_000,
    openOrderCount: 0,
    restingOpenOrdersUsd: 0,
    restingOrderMultiple: 0,
    potentialLeverage: 0.5,
    martingaleRisk: 'none',
    observedAt: NOW_MS,
  });
  store.upsertLighterCalibration({
    walletHash: wHash,
    accountRef: maskEvmAddress(SYNTH_WALLET),
    completeness: 'complete',
    incompleteReason: null,
    mainAccountCount: 1,
    subaccountCount: 0,
    publicPoolCount: 0,
    excludedZeroAddressCount: 0,
    failedPnlAccountCount: 0,
    totalEquityUsd: 100_000,
    publicPoolTvlUsd: 0,
    liveLongUsd: 0,
    liveShortUsd: 50_000,
    liveGrossPositionUsd: 50_000,
    mainTradePnlUsd: -50_000,
    subaccountTradePnlUsd: 0,
    mergedTradePnlUsd: -50_000,
    mergedStakingPnlUsd: 0,
    restoredPublicPoolNetPnlUsd: null,
    rawPublicPoolEndTvlUsd: null,
    subaccountLossConcealment: false,
    observedAt: NOW_MS,
  });
  store.upsertVariationalPool({
    walletHash: wHash,
    traderRef: maskEvmAddress(SYNTH_WALLET),
    poolAddress: SYNTH_POOL_1,
    createdBlock: 1_000,
    createdTxHash: `0x${'11'.repeat(32)}`,
    flowCursorBlock: 2_000,
    flowTruncated: false,
    completeness: 'complete',
    incompleteReason: null,
    observedAt: NOW_MS,
  });
  store.upsertVariationalPool({
    walletHash: wHash,
    traderRef: maskEvmAddress(SYNTH_WALLET),
    poolAddress: SYNTH_POOL_2,
    createdBlock: 1_500,
    createdTxHash: `0x${'22'.repeat(32)}`,
    flowCursorBlock: 2_000,
    flowTruncated: false,
    completeness: 'complete',
    incompleteReason: null,
    observedAt: NOW_MS,
  });
  store.upsertVariationalPoolFlows([
    {
      walletHash: wHash,
      poolAddress: SYNTH_POOL_1,
      flowKey: 'p1:in',
      txHash: `0x${'31'.repeat(32)}`,
      blockNumber: 1_100,
      direction: 'olp_settle_in',
      counterparty: `0x${'74'.repeat(20)}`,
      amountUsdc: 120_000,
      amountRaw: '120000000000',
    },
    {
      walletHash: wHash,
      poolAddress: SYNTH_POOL_2,
      flowKey: 'p2:in',
      txHash: `0x${'32'.repeat(32)}`,
      blockNumber: 1_600,
      direction: 'olp_settle_in',
      counterparty: `0x${'74'.repeat(20)}`,
      amountUsdc: 40_000,
      amountRaw: '40000000000',
    },
  ]);

  const { report } = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });

  const pools = report.calibration.variationalPools;
  assert.equal(pools.length, 2);
  assert.equal(pools[0]!.olpNetSettlementUsdc, 120_000);
  assert.equal(pools[1]!.olpNetSettlementUsdc, 40_000);
  assert.equal(pools[0]!.crossVenueClosedLoopNetUsd, 10_000);
  assert.equal(pools[1]!.crossVenueClosedLoopNetUsd, null);
  const summedClosedLoop = pools.reduce((acc, p) => acc + (p.crossVenueClosedLoopNetUsd ?? 0), 0);
  assert.equal(summedClosedLoop, 10_000);
});

test('P2-22：归因底栏主合计行仅聚合 netPnlUsd !== null 同集合模块，保持 Gross + Funding - Fees === Net 闭合', async () => {
  // 完整账本模块 oil：gross=200, funding=-10, fee=-10 (feesUsd=10) -> net = 200 - 10 - 10 = +180
  // 未闭环模块 exdiv-arb（缺逐腿 feeUsd -> gross=-1000, fees=null, net=null）与 crossex（仅局部 fees=130, gross=null, net=null）
  const report = await collectPnlAttribution({
    now: () => NOW_MS,
    oilEnabled: true,
    oilPnl: () => ({
      available: true,
      totals: { realized: '200.00', funding: '-10.00', fee: '-10.00' },
    }),
    exdivArb: {
      degradedReason: () => null,
      state: () => ({
        positions: [
          { id: 'p-1', mode: 'live', status: 'closed', closedAt: NOW_MS - DAY_MS, realizedPnlUsd: -1_000, jobIds: ['j-missing-fee'] },
        ],
        recentJobs: [],
      }),
    },
    crossExState: () => ({
      configured: true,
      job: {
        id: 'cx-partial',
        updatedAt: NOW_MS - DAY_MS,
        batches: 2,
        lastOrders: [{ at: NOW_MS - DAY_MS, status: 'filled', filled: '1', fee: '130', feeCoin: 'USDT' }],
      },
    }),
  }, '30d');

  const exdiv = report.modules.find(m => m.module === 'exdiv-arb')!;
  assert.equal(exdiv.grossPnlUsd, -1_000);
  assert.equal(exdiv.netPnlUsd, null);
  const cx = report.modules.find(m => m.module === 'crossex')!;
  assert.equal(cx.feesUsd, 130);
  assert.equal(cx.netPnlUsd, null);

  // 底栏主合计行仅聚合 netPnlUsd !== null 的 oil（1 项），严禁把 exdiv(-1000) 与 crossex(130) 混入造出 gross=-800 / fees=140 / net=+180
  assert.equal(report.totals.coveredModules, 1);
  assert.equal(report.totals.grossPnlUsd, 200);
  assert.equal(report.totals.fundingUsd, -10);
  assert.equal(report.totals.feesUsd, 10);
  assert.equal(report.totals.netPnlUsd, 180);
  assert.equal(
    (report.totals.grossPnlUsd ?? 0) + (report.totals.fundingUsd ?? 0) - (report.totals.feesUsd ?? 0),
    report.totals.netPnlUsd,
  );
  assert.ok(report.totals.notes.some(n => n.includes('exdiv-arb') && n.includes('crossex')));

  // #105 P3: annualizedIntervalStats 防御过滤 days <= 0 / NaN 区间，绝不产生 NaN / Infinity
  const { annualizedIntervalStats } = await import('../src/service/analytics/portfolio-metrics.ts');
  const guarded = annualizedIntervalStats([
    { ret: 0.02, days: 0 },
    { ret: -0.01, days: -3 },
    { ret: Number.NaN, days: 1 },
    { ret: 0.01, days: 1 },
    { ret: -0.005, days: 1 },
    { ret: 0.015, days: 1 },
  ]);
  assert.ok(guarded.sharpeRatio !== null && Number.isFinite(guarded.sharpeRatio));
  assert.ok(guarded.sortinoRatio !== null && Number.isFinite(guarded.sortinoRatio));
});
