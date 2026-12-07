import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder } from 'ethers';
import { encodeAddress } from '../src/apyx/abi.ts';
import {
  aggregateCurveDumpsByTx,
  APYX_ALERT_HISTORY_MAX,
  APYX_SOURCE_STALE_ALERT_MS,
  createApyxAlertEngine,
  DEFAULT_APYX_ALERT_CONFIG,
  parseApyxAlertConfig,
  type ApyxAlertConfig,
} from '../src/apyx/alerts.ts';
import { APYX_CONTRACTS, APYX_REFERENCE, CURVE_TOKEN_EXCHANGE_TOPIC, MORPHO_CORE_MARKETS } from '../src/apyx/contracts.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { apyxHttp } from '../src/apyx/http.ts';
import { computeApyxRatios, type ApyxSnapshotView } from '../src/apyx/model.ts';
import { createApyxRpcClient, type CurveSwapScanGapInfo, type CurveSwapScanResult, type OnchainSnapshotResult } from '../src/apyx/rpc.ts';
import { APYX_DB_FILE, createApyxStore } from '../src/apyx/store.ts';
import { ContractError } from '../src/contracts.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { READ_CACHE, READ_VERSION } from '../src/read-view.ts';
import { openApyx } from '../src/service/apyx.ts';
import { createNotifier, MONITOR_OUTBOX_FILE } from '../src/service/feishu.ts';
import { isValidFeishuCard, MAX_ALERT_CARD_BYTES, type FeishuCard } from '../src/service/feishu-card.ts';
import { shouldOpenMonitorOutbox } from '../src/service/main.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import {
  apyxAlertConfigToDraft,
  apyxAlertDraftDirty,
  apyxAlertDraftToConfig,
  apyxAlertKindLabel,
} from '../web/src/apyx-alerts-form.ts';
import { createHarness } from './harness.ts';

function makeSnapshot(overrides: {
  at?: number;
  blockNumber?: number;
  stale?: boolean;
  rpcOk?: boolean;
  rpcError?: string | null;
  coinsVerified?: boolean;
  apyCoinsVerified?: boolean;
  apxMid?: number;
  cappedCr?: number;
  cappedCrRoundId?: string;
  cappedCrUpdatedAt?: number;
  estimatedLiveCr?: number | null;
  strcOk?: boolean;
  strcMark?: number | null;
  apyVaultRate?: number;
  apyInApx?: number;
  curveUsdcSharePct?: number;
  curveUsdcBalance?: number;
  morphoOk?: boolean;
  morphoError?: string | null;
  morphoMarketsEmpty?: boolean;
  morphoUsdcUtil?: number;
  morphoApxUtil?: number;
  morphoUsdcBorrowApy?: number;
  morphoUsdcOracleDevPct?: number;
  extraHighTvlMarket?: { marketId: string; label: string; supplyUsd: number; utilization: number; borrowApy: number; oracleVsSpotPct?: number | null };
  strcError?: string | null;
  strcFundingAnnualized?: number | null;
  apxTotalSupply?: number;
  apyVaultRatePeak?: number | null;
  apyVaultRateDrawdownBps?: number | null;
  apxSupplyBaseline?: number | null;
  apxSupplyBaselineAt?: number | null;
  apxSupplyChangePct?: number | null;
} = {}): ApyxSnapshotView {
  const at = overrides.at ?? 1_775_400_000_000;
  const apxMid = overrides.apxMid ?? 0.94;
  const cappedCr = overrides.cappedCr ?? 0.96;
  const estimatedLiveCr = overrides.estimatedLiveCr === undefined ? 0.95 : overrides.estimatedLiveCr;
  const apyVaultRate = overrides.apyVaultRate ?? 1.47;
  const apyInApx = overrides.apyInApx ?? 1.455;
  const strcMark = overrides.strcMark === undefined ? 95.0 : overrides.strcMark;
  const ratios = computeApyxRatios({
    apxSpotMid: apxMid,
    apyInApxMid: apyInApx,
    cappedCr,
    estimatedLiveCr,
    apyVaultRate,
    strcPerpUsd: strcMark,
  });
  return {
    generatedAt: at,
    blockNumber: overrides.blockNumber ?? 24_811_600,
    blockTimestamp: at - 5_000,
    staleAfterMs: 180_000,
    stale: overrides.stale ?? false,
    pollIntervalMs: 30_000,
    activeViewer: true,
    sources: {
      rpc: { ok: overrides.rpcOk ?? true, at, error: overrides.rpcError ?? null, detail: 'mock-rpc' },
      morpho: { ok: overrides.morphoOk ?? true, at, error: overrides.morphoError ?? null, detail: 'mock-morpho' },
      strc: { ok: overrides.strcOk ?? true, at, error: overrides.strcError ?? null, detail: 'mock-strc' },
    },
    storage: {
      persisted: true,
      degraded: false,
      error: null,
      oracleRounds: 10,
      sampleCount: 10,
      backfillState: 'done',
      oldestOracleAt: at - 86_400_000,
      latestOracleAt: at - 60_000,
      oldestSampleAt: at - 86_400_000,
      latestSampleAt: at - 60_000,
    },
    protocol: {
      apxTotalSupply: overrides.apxTotalSupply ?? 70_000_000,
      apyTotalSupply: 40_000_000,
      apyTotalAssetsInApx: 58_800_000,
      apyVaultRate,
      stakedSharePct: 84,
      cappedCr,
      cappedCrRoundId: overrides.cappedCrRoundId ?? '18446744073709552407',
      cappedCrUpdatedAt: overrides.cappedCrUpdatedAt ?? at - 120_000,
      cappedCrOffHours: false,
      strcOracleUsd: 96,
      strcOracleUpdatedAt: at - 120_000,
      strcRefUsd: 96, strcRefAt: at - 120_000, strcRefSource: 'chainlink', strcVsRefPct: null,
      apyOfficialNavUsd: cappedCr * apyVaultRate,
      cappedCrAtCap: cappedCr >= 0.9999,
      estimatedLiveCr,
      estimatedLiveBeta: 0.8,
      ...(overrides.apyVaultRatePeak !== undefined ? { apyVaultRatePeak: overrides.apyVaultRatePeak } : {}),
      ...(overrides.apyVaultRateDrawdownBps !== undefined ? { apyVaultRateDrawdownBps: overrides.apyVaultRateDrawdownBps } : {}),
      ...(overrides.apxSupplyBaseline !== undefined ? { apxSupplyBaseline: overrides.apxSupplyBaseline } : {}),
      ...(overrides.apxSupplyBaselineAt !== undefined ? { apxSupplyBaselineAt: overrides.apxSupplyBaselineAt } : {}),
      ...(overrides.apxSupplyChangePct !== undefined ? { apxSupplyChangePct: overrides.apxSupplyChangePct } : {}),
    },
    ratios,
    reference: APYX_REFERENCE,
    curves: {
      apxUsdc: {
        id: 'apx_usdc',
        name: 'Curve apxUSD / USDC',
        address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD',
        quoteSymbol: 'USDC',
        coinsVerified: overrides.coinsVerified ?? true,
        baseBalance: 2_500_000,
        quoteBalance: overrides.curveUsdcBalance ?? 1_000_000,
        quoteSharePct: overrides.curveUsdcSharePct ?? 30,
        tvlUsd: 3_350_000,
        spotBuyPrice: apxMid + 0.001,
        spotSellPrice: apxMid - 0.001,
        spotMidPrice: apxMid,
        spotSpreadBps: 20,
        tiers: [],
      },
      apyApx: {
        id: 'apy_apx',
        name: 'Curve apyUSD / apxUSD',
        address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD',
        quoteSymbol: 'apxUSD',
        coinsVerified: overrides.apyCoinsVerified ?? true,
        baseBalance: 1_100_000,
        quoteBalance: 1_400_000,
        quoteSharePct: 45,
        tvlUsd: 2_800_000,
        spotBuyPrice: apyInApx + 0.001,
        spotSellPrice: apyInApx - 0.001,
        spotMidPrice: apyInApx,
        spotSpreadBps: 14,
        tiers: [],
      },
    },
    morpho: {
      flashLoanCaps: { apyUsd: 27_000_000, apxUsd: 1_800_000, usdc: 150_000_000, apyUsdValueUsd: 37_000_000 },
      markets: overrides.morphoMarketsEmpty ? [] : [
        {
          marketId: MORPHO_CORE_MARKETS[0].marketId.toLowerCase(),
          label: MORPHO_CORE_MARKETS[0].label,
          source: 'onchain_irm',
          listed: true,
          collateralSymbol: 'apyUSD',
          collateralAddress: APYX_CONTRACTS.apyUsd,
          loanSymbol: 'USDC',
          loanAddress: APYX_CONTRACTS.usdc,
          lltv: 0.86,
          oraclePrice: 1.4,
          oracleVsSpotPct: overrides.morphoUsdcOracleDevPct ?? 1,
          supplyAssets: 25_000_000,
          borrowAssets: 22_000_000,
          liquidityAssets: 3_000_000,
          supplyUsd: 25_000_000,
          borrowUsd: 22_000_000,
          liquidityUsd: 3_000_000,
          utilization: overrides.morphoUsdcUtil ?? 0.88,
          borrowApy: overrides.morphoUsdcBorrowApy ?? 0.15,
          borrowApySource: 'onchain_irm',
          supplyApy: 0.13,
        },
        {
          marketId: MORPHO_CORE_MARKETS[1].marketId.toLowerCase(),
          label: MORPHO_CORE_MARKETS[1].label,
          source: 'onchain_irm',
          listed: true,
          collateralSymbol: 'apyUSD',
          collateralAddress: APYX_CONTRACTS.apyUsd,
          loanSymbol: 'apxUSD',
          loanAddress: APYX_CONTRACTS.apxUsd,
          lltv: 0.86,
          oraclePrice: 1.47,
          oracleVsSpotPct: 0.5,
          supplyAssets: 3_000_000,
          borrowAssets: 2_400_000,
          liquidityAssets: 600_000,
          supplyUsd: 2_800_000,
          borrowUsd: 2_250_000,
          liquidityUsd: 550_000,
          utilization: overrides.morphoApxUtil ?? 0.80,
          borrowApy: 0.11,
          borrowApySource: 'onchain_irm',
          supplyApy: 0.09,
        },
        ...(overrides.extraHighTvlMarket ? [{
          marketId: overrides.extraHighTvlMarket.marketId,
          label: overrides.extraHighTvlMarket.label,
          source: 'graphql' as const,
          listed: true,
          collateralSymbol: 'apxUSD',
          collateralAddress: APYX_CONTRACTS.apxUsd,
          loanSymbol: 'USDC',
          loanAddress: APYX_CONTRACTS.usdc,
          lltv: 0.86,
          oraclePrice: 0.99,
          oracleVsSpotPct: overrides.extraHighTvlMarket.oracleVsSpotPct ?? 0.5,
          supplyAssets: overrides.extraHighTvlMarket.supplyUsd,
          borrowAssets: overrides.extraHighTvlMarket.supplyUsd * overrides.extraHighTvlMarket.utilization,
          liquidityAssets: overrides.extraHighTvlMarket.supplyUsd * (1 - overrides.extraHighTvlMarket.utilization),
          supplyUsd: overrides.extraHighTvlMarket.supplyUsd,
          borrowUsd: overrides.extraHighTvlMarket.supplyUsd * overrides.extraHighTvlMarket.utilization,
          liquidityUsd: overrides.extraHighTvlMarket.supplyUsd * (1 - overrides.extraHighTvlMarket.utilization),
          utilization: overrides.extraHighTvlMarket.utilization,
          borrowApy: overrides.extraHighTvlMarket.borrowApy,
          borrowApySource: 'graphql' as const,
          supplyApy: overrides.extraHighTvlMarket.borrowApy * overrides.extraHighTvlMarket.utilization,
        }] : []),
      ],
    },
    strc: {
      source: overrides.strcOk === false ? 'none' : 'monitor',
      primaryVenue: overrides.strcOk === false ? null : 'binance',
      markPrice: strcMark,
      fundingAnnualized: overrides.strcFundingAnnualized === undefined ? -0.2 : overrides.strcFundingAnnualized,
      oraclePrice: 96,
      perpVsOraclePct: strcMark !== null ? Math.round(((strcMark - 96) / 96) * 10_000) / 100 : null,
      venues: [],
    },
  };
}

function makeSwapLog(params: {
  blockNumber: number;
  logIndex: number;
  txHash: string;
  buyer?: string;
  soldId: number;
  soldUnits: bigint;
  boughtId: number;
  boughtUnits: bigint;
  removed?: boolean;
}) {
  const coder = AbiCoder.defaultAbiCoder();
  const buyer = params.buyer ?? '0x1111111111111111111111111111111111111111';
  return {
    address: APYX_CONTRACTS.curveApxUsdc,
    blockNumber: `0x${params.blockNumber.toString(16)}`,
    logIndex: `0x${params.logIndex.toString(16)}`,
    transactionHash: params.txHash,
    topics: [CURVE_TOKEN_EXCHANGE_TOPIC, `0x${encodeAddress(buyer)}`],
    data: coder.encode(['int128', 'uint256', 'int128', 'uint256'], [BigInt(params.soldId), params.soldUnits, BigInt(params.boughtId), params.boughtUnits]),
    ...(params.removed ? { removed: true } : {}),
  };
}

test('配置校验与前端表单 1:1 边界对齐、关系约束与 dirty 判定', () => {
  const draft = apyxAlertConfigToDraft(DEFAULT_APYX_ALERT_CONFIG);
  assert.equal(apyxAlertDraftDirty(draft, DEFAULT_APYX_ALERT_CONFIG), false);
  const parsed = apyxAlertDraftToConfig(draft);
  assert.ok('config' in parsed);
  assert.deepEqual(parseApyxAlertConfig(parsed.config), DEFAULT_APYX_ALERT_CONFIG);

  // 允许把各可选阈值留空关闭
  const allOffDraft = {
    ...draft,
    enabled: true,
    dumpTxApxUsd: '',
    dump5mApxUsd: '',
    liveCrDiscountPct: '',
    liveCrPremiumPct: '',
    cappedCrDiscountPct: '',
    cappedCrFloor: '',
    crRoundDropPct: '',
    apyVaultDiscountPct: '',
    curveUsdcShareMinPct: '',
    morphoUtilMaxPct: '',
  };
  const allOff = apyxAlertDraftToConfig(allOffDraft);
  assert.ok('config' in allOff);
  assert.equal(parseApyxAlertConfig(allOff.config).dumpTxApxUsd, null);
  assert.equal(apyxAlertDraftDirty(allOffDraft, DEFAULT_APYX_ALERT_CONFIG), true);

  // 5 分钟累计阈值不能小于单笔砸盘阈值（前后端一致拒绝）
  const badWindow = { ...draft, dumpTxApxUsd: '200000', dump5mApxUsd: '150000' };
  assert.ok('error' in apyxAlertDraftToConfig(badWindow));
  assert.throws(
    () => parseApyxAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, dumpTxApxUsd: 200_000, dump5mApxUsd: 150_000 }),
    (err: unknown) => err instanceof ContractError && err.status === 400,
  );

  // 越界、非整数冷却、未知字段拦截
  assert.ok('error' in apyxAlertDraftToConfig({ ...draft, cooldownMinutes: '1.5' }));
  assert.ok('error' in apyxAlertDraftToConfig({ ...draft, cappedCrFloor: '1.0' }));
  assert.ok('error' in apyxAlertDraftToConfig({ ...draft, liveCrDiscountPct: '0.1' }));
  assert.throws(
    () => parseApyxAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, extraKey: 1 }),
    (err: unknown) => err instanceof ContractError && err.status === 400,
  );
  assert.equal(apyxAlertKindLabel('apx_dump_tx'), 'apxUSD 单笔砸盘');
});

test('RPC eth_getLogs 分片扫描：40 块切分、超 120 块截断、忽略 removed/买盘、独立冷却切换节点', async () => {
  const requests: { url: string; method: string; from: number; to: number }[] = [];
  const tx1 = '0x' + 'a1'.repeat(32);
  const tx2 = '0x' + 'b2'.repeat(32);
  const txBuy = '0x' + 'c3'.repeat(32);
  const txRemoved = '0x' + 'd4'.repeat(32);

  const client = createApyxRpcClient({
    urls: ['https://rpc-a.example', 'https://rpc-b.example'],
    fetchImpl: async (url, init) => {
      const req = JSON.parse(String(init.body)) as { method: string; params: [{ fromBlock: string; toBlock: string }] };
      const from = Number(BigInt(req.params[0].fromBlock));
      const to = Number(BigInt(req.params[0].toBlock));
      requests.push({ url, method: req.method, from, to });

      // rpc-a 对 eth_getLogs 返回 JSON-RPC 限流错误，触发切换至 rpc-b
      if (url === 'https://rpc-a.example') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'limit' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const logs = [];
      if (from <= 1050 && to >= 1050) {
        logs.push(
          // 有效砸盘：sold_id=0 (apxUSD) -> bought_id=1 (USDC)
          makeSwapLog({ blockNumber: 1050, logIndex: 2, txHash: tx1, soldId: 0, soldUnits: 120_000n * 10n ** 18n, boughtId: 1, boughtUnits: 100_800n * 10n ** 6n }),
          // 反向买盘（USDC -> apxUSD）：应忽略
          makeSwapLog({ blockNumber: 1050, logIndex: 3, txHash: txBuy, soldId: 1, soldUnits: 200_000n * 10n ** 6n, boughtId: 0, boughtUnits: 230_000n * 10n ** 18n }),
          // 重组撤销日志：应忽略
          makeSwapLog({ blockNumber: 1050, logIndex: 4, txHash: txRemoved, soldId: 0, soldUnits: 500_000n * 10n ** 18n, boughtId: 1, boughtUnits: 400_000n * 10n ** 6n, removed: true }),
        );
      }
      if (from <= 1110 && to >= 1110) {
        logs.push(
          makeSwapLog({ blockNumber: 1110, logIndex: 1, txHash: tx2, soldId: 0, soldUnits: 80_000n * 10n ** 18n, boughtId: 1, boughtUnits: 66_400n * 10n ** 6n }),
        );
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: logs }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  // 请求跨度 200 块（921..1120），应截断为最近 120 块（1001..1120）并按 40 块分 3 片
  const res = await client.fetchCurveApxUsdcSwaps!(921, 1120);
  assert.equal(res.truncated, true);
  assert.equal(res.scannedFromBlock, 1001);
  assert.equal(res.scannedToBlock, 1120);
  assert.equal(res.endpointLabel, 'rpc-b.example');
  assert.equal(res.events.length, 2);
  assert.equal(res.events[0]!.txHash, tx1);
  assert.equal(res.events[0]!.soldApxUsd, 120_000);
  assert.equal(res.events[0]!.boughtUsdc, 100_800);
  assert.equal(res.events[0]!.avgPrice, 0.84);
  assert.equal(res.events[1]!.txHash, tx2);

  // rpc-a 失败冷却后，后两片应直接走 rpc-b，不再重复尝试 rpc-a
  const rpcBReqs = requests.filter(r => r.url === 'https://rpc-b.example');
  assert.deepEqual(rpcBReqs.map(r => [r.from, r.to]), [[1001, 1040], [1041, 1080], [1081, 1120]]);
  assert.equal(requests.filter(r => r.url === 'https://rpc-a.example').length, 1);
});

test('单笔与 5 分钟大额砸盘：同 tx 拆单合并、冷启动不补报、跨重启去重、超 3 笔防刷屏与滑窗重武装', t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-alerts-dump-'));
  let clock = 1_775_400_000_000;
  const sent: string[] = [];
  const store1 = createApyxStore({ dir, now: () => clock, log: () => {} });
  let store2: ReturnType<typeof createApyxStore> | null = null;
  t.after(() => {
    store1.close();
    store2?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const engine1 = createApyxAlertEngine({
    store: store1,
    robotName: '行情告警机器人',
    notify: text => { sent.push(text); return true; },
    now: () => clock,
    log: () => {},
  });

  const cfg: ApyxAlertConfig = {
    ...DEFAULT_APYX_ALERT_CONFIG,
    enabled: true,
    dumpTxApxUsd: 100_000,
    dump5mApxUsd: 250_000,
    cooldownMinutes: 10,
  };
  engine1.save({ expectedRevision: 0, config: cfg });

  // 冷启动首轮：建立游标基线，返回 null，不补报历史砸盘
  assert.equal(engine1.nextSwapScanRange(24_811_600, clock), null);
  assert.equal(engine1.view().swapScan.lastScannedBlock, 24_811_600);

  // 同笔 tx 拆成两笔 60k + 55k = 115k >= 100k 合并告警
  clock += 30_000;
  const snap1 = makeSnapshot({ at: clock, blockNumber: 24_811_602 });
  assert.deepEqual(engine1.nextSwapScanRange(24_811_602, clock), { fromBlock: 24_811_601, toBlock: 24_811_602, epoch: 1 });
  const txSplit = '0x' + '11'.repeat(32);
  const aggregated = aggregateCurveDumpsByTx([
    { blockNumber: 24_811_601, logIndex: 1, txHash: txSplit, buyer: '0x1', soldApxUsd: 60_000, boughtUsdc: 54_000, avgPrice: 0.9 },
    { blockNumber: 24_811_601, logIndex: 2, txHash: txSplit, buyer: '0x1', soldApxUsd: 55_000, boughtUsdc: 49_500, avgPrice: 0.9 },
  ]);
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0]!.soldApxUsd, 115_000);
  assert.equal(aggregated[0]!.swapCount, 2);

  const scan1: CurveSwapScanResult = {
    events: [
      { blockNumber: 24_811_601, logIndex: 1, txHash: txSplit, buyer: '0x1', soldApxUsd: 60_000, boughtUsdc: 54_000, avgPrice: 0.9 },
      { blockNumber: 24_811_601, logIndex: 2, txHash: txSplit, buyer: '0x1', soldApxUsd: 55_000, boughtUsdc: 49_500, avgPrice: 0.9 },
    ],
    scannedFromBlock: 24_811_601,
    scannedToBlock: 24_811_602,
    truncated: false,
    endpointLabel: 'mock',
  };
  engine1.recordSwapScanResult(scan1, snap1, clock);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /同笔交易拆 2 次换币/);
  assert.match(sent[0]!, /115,000 apxUSD/);

  // 2 分钟后再来 4 笔大额砸盘（总计进入 5m 滑窗 > 250k）：历史分别落盘 4 条（前 2 笔 + 尾部汇总 + 5m 累计），飞书合并为 1 张卡片防刷屏
  clock += 120_000;
  const snap2 = makeSnapshot({ at: clock, blockNumber: 24_811_612 });
  const scan2: CurveSwapScanResult = {
    events: [
      { blockNumber: 24_811_605, logIndex: 1, txHash: '0x' + '22'.repeat(32), buyer: '0x2', soldApxUsd: 105_000, boughtUsdc: 94_000, avgPrice: 0.89524 },
      { blockNumber: 24_811_607, logIndex: 1, txHash: '0x' + '33'.repeat(32), buyer: '0x2', soldApxUsd: 110_000, boughtUsdc: 98_000, avgPrice: 0.89091 },
      { blockNumber: 24_811_609, logIndex: 1, txHash: '0x' + '44'.repeat(32), buyer: '0x2', soldApxUsd: 120_000, boughtUsdc: 106_000, avgPrice: 0.88333 },
      { blockNumber: 24_811_611, logIndex: 1, txHash: '0x' + '55'.repeat(32), buyer: '0x2', soldApxUsd: 130_000, boughtUsdc: 114_000, avgPrice: 0.87692 },
    ],
    scannedFromBlock: 24_811_603,
    scannedToBlock: 24_811_612,
    truncated: false,
    endpointLabel: 'mock',
  };
  engine1.recordSwapScanResult(scan2, snap2, clock);
  assert.equal(sent.length, 2, '同轮多笔砸盘与 5m 累计应合并为单张卡片');
  assert.match(sent[1]!, /连续大额砸盘汇总/);
  assert.match(sent[1]!, /5 分钟累计大额砸盘/);
  assert.equal(engine1.view().history.length, 5);
  store1.close();

  // 模拟进程重启：重开同一 apyx.sqlite，同一 txHash 不再重复告警，游标接着上一块继续
  store2 = createApyxStore({ dir, now: () => clock, log: () => {} });
  const sent2: string[] = [];
  const engine2 = createApyxAlertEngine({
    store: store2,
    robotName: '行情告警机器人',
    notify: text => { sent2.push(text); return true; },
    now: () => clock,
    log: () => {},
  });
  assert.equal(engine2.view().revision, 1);
  assert.equal(engine2.view().swapScan.lastScannedBlock, 24_811_612);
  assert.equal(engine2.view().history.length, 5);

  clock += 30_000;
  engine2.recordSwapScanResult(scan1, makeSnapshot({ at: clock, blockNumber: 24_811_614 }), clock);
  assert.equal(sent2.length, 0);
});

test('实时 CR 折溢价、官方 CR 脱锚/下限/单轮骤降、apyUSD 金库、Curve 失衡、Morpho 与数据源过期规则', () => {
  let clock = 1_775_400_000_000;
  const sent: string[] = [];
  const cards: FeishuCard[] = [];
  const store = createApyxStore({ now: () => clock, log: () => {} });
  const engine = createApyxAlertEngine({
    store,
    robotName: '主告警机器人',
    notify: (text, card) => { sent.push(text); if (card) cards.push(card); return true; },
    now: () => clock,
    log: () => {},
  });

  engine.save({
    expectedRevision: 0,
    config: {
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      dumpTxApxUsd: null,
      dump5mApxUsd: null,
      liveCrDiscountPct: 4,
      liveCrPremiumPct: 2,
      cappedCrDiscountPct: 6,
      cappedCrFloor: 0.99,
      crRoundDropPct: 1,
      apyVaultDiscountPct: 3,
      curveUsdcShareMinPct: 15,
      morphoUtilMaxPct: 95,
      sourceStaleEnabled: true,
      cooldownMinutes: 10,
      hysteresisPct: 1,
      notifyRecovery: true,
    },
  });

  // 1) 基线正常快照：不触发任何告警
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.985,
    cappedCr: 0.995,
    cappedCrRoundId: '100',
    estimatedLiveCr: 0.99,
    apyVaultRate: 1.47,
    apyInApx: 1.455,
    curveUsdcSharePct: 30,
    morphoUsdcUtil: 0.88,
    morphoApxUtil: 0.80,
  }), clock);
  assert.equal(sent.length, 0);

  // 2) 多项同时突破阈值（实时 CR 折价 -6.2%、官方 CR 脱锚 -6.7%、CR 跌破 0.99 且单轮骤降 2.5%、金库折价 -4.1%、Curve 12%、Morpho USDC 97%）
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.905,
    cappedCr: 0.97,
    cappedCrRoundId: '101',
    estimatedLiveCr: 0.965,
    apyVaultRate: 1.47,
    apyInApx: 1.41,
    curveUsdcSharePct: 12,
    morphoUsdcUtil: 0.97,
    morphoApxUtil: 0.82,
  }), clock);
  const kinds1 = engine.view().history.map(h => h.kind);
  assert.ok(kinds1.includes('live_cr_discount'));
  assert.ok(kinds1.includes('capped_cr_discount'));
  assert.ok(kinds1.includes('cr_floor'));
  assert.ok(kinds1.includes('cr_round_drop'));
  assert.ok(kinds1.includes('apy_vault_discount'));
  assert.ok(kinds1.includes('curve_usdc_low'));
  assert.ok(kinds1.includes('morpho_util_high'));
  assert.equal(engine.view().history.length, 7);
  assert.equal(sent.length, 1, '同轮 7 项告警应合并为 1 张飞书卡片');
  assert.equal((cards[0]!.header as { template: string }).template, 'red');

  // 3) 持续异常：状态型规则处于非武装态、单轮骤降 roundId 相同，不重复刷屏
  clock += 60_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.90,
    cappedCr: 0.97,
    cappedCrRoundId: '101',
    estimatedLiveCr: 0.965,
    apyVaultRate: 1.47,
    apyInApx: 1.40,
    curveUsdcSharePct: 11,
    morphoUsdcUtil: 0.98,
    morphoApxUtil: 0.82,
  }), clock);
  assert.equal(sent.length, 1);

  // 4) STRC 过期时，不应误触实时 CR 溢价/折价；回升至回差外（包括封顶 CR=1.00 时 cr_floor 须能重武装）应发单张绿色恢复卡
  clock += 60_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.995,
    cappedCr: 1.0,
    cappedCrRoundId: '102',
    estimatedLiveCr: 0.998,
    apyVaultRate: 1.47,
    apyInApx: 1.46,
    curveUsdcSharePct: 22,
    morphoUsdcUtil: 0.85,
    morphoApxUtil: 0.80,
  }), clock);
  const recoveryRows = engine.view().history.filter(h => h.severity === 'recovery');
  assert.equal(recoveryRows.length, 6); // 除 cr_round_drop 外 6 条状态规则全部恢复并重武装
  assert.equal(sent.length, 2, '同轮 6 项恢复应合并为 1 张绿色恢复卡');
  assert.equal((cards[1]!.header as { template: string }).template, 'green');

  // 5) 溢价测试：STRC 异常/过期抑制 live_cr_premium；STRC 正常则触发
  const beforePrem = sent.length;
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.99,
    cappedCr: 1.0,
    cappedCrRoundId: '102',
    estimatedLiveCr: 0.95,
    strcOk: false,
    strcMark: null,
  }), clock);
  assert.equal(sent.length, beforePrem);

  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.99,
    cappedCr: 1.0,
    cappedCrRoundId: '102',
    estimatedLiveCr: 0.95,
    strcOk: true,
    strcMark: 90,
  }), clock);
  assert.equal(sent.length, beforePrem + 1);
  assert.equal(engine.view().history[0]!.kind, 'live_cr_premium');

  // 6) ETH RPC 连续异常 >= 5 分钟触发 source_stale，恢复后发恢复通知
  const beforeStale = sent.length;
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, rpcOk: false, stale: true, rpcError: '超时' }), clock);
  assert.equal(sent.length, beforeStale);
  clock += APYX_SOURCE_STALE_ALERT_MS;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, rpcOk: false, stale: true, rpcError: '超时' }), clock);
  assert.equal(sent.length, beforeStale + 1);
  assert.equal(engine.view().history[0]!.kind, 'source_stale');
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, rpcOk: true, stale: false, apxMid: 0.995, cappedCr: 1.0, cappedCrRoundId: '102', estimatedLiveCr: 0.995 }), clock);
  const lastTwo = engine.view().history.slice(0, 2);
  assert.ok(lastTwo.some(row => row.kind === 'source_stale' && row.severity === 'recovery'));
  assert.ok(lastTwo.some(row => row.kind === 'live_cr_premium' && row.severity === 'recovery'));
});

test('apyx.sqlite 乐观锁 409、100 条历史裁剪与库损坏 503 降级', t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-alerts-db-'));
  const corruptDir = mkdtempSync(join(tmpdir(), 'apyx-alerts-corrupt-'));
  const store = createApyxStore({ dir, log: () => {} });
  let badStore: ReturnType<typeof createApyxStore> | null = null;
  t.after(() => {
    store.close();
    badStore?.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(corruptDir, { recursive: true, force: true });
  });
  const saved = store.saveAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, enabled: true }, 0, 1_000);
  assert.equal(saved.revision, 1);

  assert.throws(
    () => store.saveAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, enabled: false }, 0, 2_000),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'stale_revision',
  );

  for (let i = 0; i < APYX_ALERT_HISTORY_MAX + 25; i++) {
    store.appendAlertHistory({
      at: 1_000 + i,
      kind: 'live_cr_discount',
      severity: 'warning',
      message: `msg-${i}`,
      value: 5,
      threshold: 4,
      delivered: 'queued',
    });
  }
  const hist = store.listAlertHistory(APYX_ALERT_HISTORY_MAX);
  assert.equal(hist.length, APYX_ALERT_HISTORY_MAX);
  assert.equal(hist[0]!.message, `msg-${APYX_ALERT_HISTORY_MAX + 24}`);

  // 损坏的 apyx.sqlite 自动降级，返回 storageAvailable=false 且保存抛 503
  writeFileSync(join(corruptDir, APYX_DB_FILE), 'not-a-valid-sqlite-database');
  badStore = createApyxStore({ dir: corruptDir, log: () => {} });
  assert.equal(badStore.alertStorageAvailable(), false);
  const badEngine = createApyxAlertEngine({ store: badStore, log: () => {} });
  assert.equal(badEngine.view().storageAvailable, false);
  assert.throws(
    () => badEngine.save({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true } }),
    (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'storage_unavailable',
  );
});

test('createApyxFeed 集成：开启告警维持 30s 轮询、getLogs 失败局部降级、测试推送限频与失败重置', async () => {
  let clock = 1_775_400_000_000;
  let block = 24_811_600;
  let failSwaps = false;
  let failTest = false;
  const testTexts: string[] = [];

  const mockOnchain = (): OnchainSnapshotResult => ({
    endpointLabel: 'mock-rpc',
    blockNumber: block,
    blockTimestamp: clock - 4_000,
    apxTotalSupply: 70_000_000,
    apyTotalSupply: 40_000_000,
    apyTotalAssetsInApx: 58_800_000,
    apyVaultRate: 1.47,
    stakedSharePct: 84,
    cappedCr: 0.96,
    cappedCrRoundId: '500',
    cappedCrUpdatedAt: clock - 60_000,
    strcOracleUsd: 96,
    strcOracleUpdatedAt: clock - 60_000,
    flashLoanCaps: { apyUsd: 10_000_000, apxUsd: 1_000_000, usdc: 100_000_000 },
    curves: {
      apxUsdc: {
        id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
        baseBalance: 2_000_000, quoteBalance: 1_000_000, quoteSharePct: 33, tvlUsd: 3_000_000,
        spotBuyPrice: 0.951, spotSellPrice: 0.949, spotMidPrice: 0.95, spotSpreadBps: 20, tiers: [],
      },
      apyApx: {
        id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
        baseBalance: 1_000_000, quoteBalance: 1_450_000, quoteSharePct: 49, tvlUsd: 2_800_000,
        spotBuyPrice: 1.461, spotSellPrice: 1.459, spotMidPrice: 1.46, spotSpreadBps: 14, tiers: [],
      },
    },
    morphoCoreMarkets: new Map(),
  });

  const feed = createApyxFeed({
    now: () => clock,
    enableBackfill: false,
    log: () => {},
    alertRobotName: '行情告警机器人',
    alertNotify: () => true,
    alertSendTest: async text => {
      if (failTest) throw new Error('feishu timeout');
      testTexts.push(text);
    },
    rpc: {
      async fetchOnchainSnapshot() { return mockOnchain(); },
      async fetchOracleRoundsBatch() { return []; },
      async fetchCurveApxUsdcSwaps(fromBlock, toBlock) {
        if (failSwaps) throw new Error('eth_getLogs 限流');
        return { events: [], scannedFromBlock: fromBlock, scannedToBlock: toBlock, truncated: false, endpointLabel: 'mock' };
      },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: {
      async fetchComparison(oraclePrice) {
        return {
          ok: true,
          comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95.5, fundingAnnualized: -0.1, oraclePrice, perpVsOraclePct: -0.52, venues: [] },
          error: null,
          detail: 'mock',
        };
      },
    },
  });

  // 告警关闭且无人查看：退回 5 分钟低频轮询
  const s0 = await feed.pollOnce();
  assert.equal(s0.pollIntervalMs, 300_000);
  assert.equal(s0.alertsSummary?.enabled, false);

  // 开启告警：自动维持 30s 高频轮询
  feed.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true } });
  const s1 = await feed.pollOnce();
  assert.equal(s1.pollIntervalMs, 30_000);
  assert.equal(s1.alertsSummary?.enabled, true);

  // 下一块 eth_getLogs 失败：仅局部降级 swapScanOk=false，主快照仍正常返回
  block += 3;
  clock += 30_000;
  failSwaps = true;
  const s2 = await feed.pollOnce();
  assert.equal(s2.sources.rpc.ok, true);
  assert.equal(s2.alertsSummary?.swapScanOk, false);
  assert.match(feed.alertsView().swapScan.error ?? '', /限流/);

  // 测试推送：失败 502 重置冷却 -> 再次发送 200 成功 -> 冷却内 429 拦截
  failTest = true;
  await assert.rejects(() => feed.testAlert(), (err: unknown) => err instanceof ContractError && err.status === 502);
  failTest = false;
  const okRes = await feed.testAlert();
  assert.equal(okRes.robot, '行情告警机器人');
  assert.equal(testTexts.length, 1);
  await assert.rejects(() => feed.testAlert(), (err: unknown) => err instanceof ContractError && err.status === 429);

  // 未配置机器人返回 400 no_robot
  const noRobotFeed = createApyxFeed({ enableBackfill: false, log: () => {} });
  await assert.rejects(() => noRobotFeed.testAlert(), (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'no_robot');
  feed.close();
  noRobotFeed.close();
});

test('HTTP 宿主集成：/api/apyx/alerts* 登录/CSRF/只读令牌 403、乐观锁 409 与 ReadViewCache 隔离', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-alerts-http-'));
  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'apyx-public', scopes: ['public'] });
  const testSent: string[] = [];

  const feed = createApyxFeed({
    dir,
    enableBackfill: false,
    log: () => {},
    alertRobotName: '行情告警机器人',
    alertNotify: () => true,
    alertSendTest: async text => { testSent.push(text); },
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock', blockNumber: 100, blockTimestamp: Date.now(),
          apxTotalSupply: 1, apyTotalSupply: 1, apyTotalAssetsInApx: 1, apyVaultRate: 1.47, stakedSharePct: 80,
          cappedCr: 0.96, cappedCrRoundId: '1', cappedCrUpdatedAt: Date.now(), strcOracleUsd: 95, strcOracleUpdatedAt: Date.now(),
          flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1 },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.95, spotSellPrice: 0.95, spotMidPrice: 0.95, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.46, spotSellPrice: 1.46, spotMidPrice: 1.46, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice, perpVsOraclePct: null, venues: [] }, error: null, detail: 'mock' }; } },
  });
  await feed.pollOnce();

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-alerts-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: opts => feed.view(opts),
      history: r => feed.history(r),
      refresh: s => feed.refreshNow(s),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    })]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    feed.close();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 未登录 401
  assert.equal((await fetch(`${base}/api/apyx/alerts`)).status, 401);
  assert.equal((await fetch(`${base}/api/apyx/alerts/test`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);

  // 只读令牌一律 403（不影响 /api/apyx 200）
  assert.equal((await fetch(`${base}/api/apyx`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await fetch(`${base}/api/apyx/alerts`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/alerts`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/alerts/test`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);

  // 登录会话读写与 CSRF 校验
  const login = await fetch(`${base}/login?token=apyx-alerts-login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  // /api/apyx/alerts 不进 ReadViewCache（即使带 READ_CACHE 仍始终返回 200）
  const g1 = await fetch(`${base}/api/apyx/alerts`, { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(g1.status, 200);
  assert.equal(g1.headers.get(READ_VERSION), null);
  const body1 = await g1.json() as { revision: number; config: ApyxAlertConfig };
  assert.equal(body1.revision, 0);
  assert.equal(body1.config.enabled, false);

  // POST 缺 x-pa-executor 返回 403
  assert.equal((await fetch(`${base}/api/apyx/alerts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true } }),
  })).status, 403);

  // 带头保存 200，重复旧版本 409
  const p1 = await fetch(`${base}/api/apyx/alerts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, liveCrDiscountPct: 3.5 } }),
  });
  assert.equal(p1.status, 200);
  const saved = await p1.json() as { revision: number; config: ApyxAlertConfig };
  assert.equal(saved.revision, 1);
  assert.equal(saved.config.liveCrDiscountPct, 3.5);

  const pConflict = await fetch(`${base}/api/apyx/alerts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: false } }),
  });
  assert.equal(pConflict.status, 409);

  // POST /api/apyx/alerts/test 成功
  const pTest = await fetch(`${base}/api/apyx/alerts/test`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  });
  assert.equal(pTest.status, 200);
  assert.equal(testSent.length, 1);

  // GET /api/apyx 携带 alertsSummary：同态命中 ReadViewCache 204，切换告警开关后缓存失效返 200
  const s1 = await fetch(`${base}/api/apyx`, { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(s1.status, 200);
  const v1 = s1.headers.get(READ_VERSION);
  assert.ok(v1);
  const s2 = await fetch(`${base}/api/apyx`, { headers: { cookie, [READ_CACHE]: v1! } });
  assert.equal(s2.status, 204);

  const pOff = await fetch(`${base}/api/apyx/alerts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ expectedRevision: 1, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: false } }),
  });
  assert.equal(pOff.status, 200);
  const s3 = await fetch(`${base}/api/apyx`, { headers: { cookie, [READ_CACHE]: v1! } });
  assert.equal(s3.status, 200);
  assert.notEqual(s3.headers.get(READ_VERSION), v1);
  const s3Full = await fetch(`${base}/api/apyx`, { headers: { cookie } });
  assert.equal(s3Full.status, 200);
  const s3Body = await s3Full.json() as { alertsSummary?: { enabled: boolean } };
  assert.equal(s3Body.alertsSummary?.enabled, false);
});

test('P1/P2 回归：2 块回看重叠补捕滞后备节点砸盘、多分片中途失败不推进、在途扫描代次淘汰与重组处理', async () => {
  // 1) 多分片中途失败（第 1 片成功、第 2 片全节点失败）：抛错，不静默返回部分结果（L093）
  const partialFailRpc = createApyxRpcClient({
    urls: ['https://rpc-only.example'],
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init.body)) as { params: [{ fromBlock: string }] };
      const from = Number(BigInt(req.params[0].fromBlock));
      if (from === 1001) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }), { status: 200 });
      }
      return new Response('rate limited', { status: 429 });
    },
  });
  await assert.rejects(() => partialFailRpc.fetchCurveApxUsdcSwaps!(1001, 1080), /所有以太坊 RPC 均失败/);

  // 2) 跨节点滞后 1 块场景：首轮推进到 24_811_605 时备节点仅同步到 604 返回空；下轮在 607 以 2 块回看（604..607）补捕 605 砸盘且不重复告警
  let clock = 1_775_400_000_000;
  const sent: string[] = [];
  const store = createApyxStore({ now: () => clock, log: () => {} });
  const engine = createApyxAlertEngine({
    store,
    robotName: '行情告警机器人',
    notify: text => { sent.push(text); return true; },
    now: () => clock,
    log: () => {},
  });
  engine.save({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, dumpTxApxUsd: 100_000, dump5mApxUsd: 500_000 } });

  // 冷启动建基线 600（minScanBlock = 601）：备节点滞后至 598 不得跌破基线，推进至 599/600 均不穿透 minScanBlock
  assert.equal(engine.nextSwapScanRange(24_811_600, clock), null);
  assert.equal(engine.nextSwapScanRange(24_811_598, clock), null);
  assert.equal(engine.view().swapScan.lastScannedBlock, 24_811_600);
  assert.equal(engine.nextSwapScanRange(24_811_599, clock), null);
  assert.equal(engine.nextSwapScanRange(24_811_600, clock), null);
  clock += 30_000;
  const r1 = engine.nextSwapScanRange(24_811_605, clock)!;
  assert.deepEqual({ from: r1.fromBlock, to: r1.toBlock }, { from: 24_811_601, to: 24_811_605 });
  // 模拟备节点滞后至 604，对 601..605 返回空日志，但游标推进到 605
  engine.recordSwapScanResult({ events: [], scannedFromBlock: 24_811_601, scannedToBlock: 24_811_605, truncated: false, endpointLabel: 'lag-node' }, makeSnapshot({ at: clock, blockNumber: 24_811_605 }), clock, r1.epoch);
  assert.equal(sent.length, 0);

  // 下轮块高 607：回看 2 块 -> fromBlock = 604（覆盖 605），补捕发生在 605 的大额砸盘
  clock += 30_000;
  const r2 = engine.nextSwapScanRange(24_811_607, clock)!;
  assert.deepEqual({ from: r2.fromBlock, to: r2.toBlock }, { from: 24_811_604, to: 24_811_607 });
  const laggedTx = '0x' + 'ee'.repeat(32);
  const dumpEv = { blockNumber: 24_811_605, logIndex: 0, txHash: laggedTx, buyer: '0x9', soldApxUsd: 150_000, boughtUsdc: 130_000, avgPrice: 0.86667 };
  engine.recordSwapScanResult({ events: [dumpEv], scannedFromBlock: 24_811_604, scannedToBlock: 24_811_607, truncated: false, endpointLabel: 'sync-node' }, makeSnapshot({ at: clock, blockNumber: 24_811_607 }), clock, r2.epoch);
  assert.equal(sent.length, 1);

  // 再下轮块高 608：回看 606..608（即便重扫到同 txHash 也不重复告警）
  clock += 30_000;
  const r3 = engine.nextSwapScanRange(24_811_608, clock)!;
  assert.deepEqual({ from: r3.fromBlock, to: r3.toBlock }, { from: 24_811_606, to: 24_811_608 });
  engine.recordSwapScanResult({ events: [dumpEv], scannedFromBlock: 24_811_606, scannedToBlock: 24_811_608, truncated: false, endpointLabel: 'sync-node' }, makeSnapshot({ at: clock, blockNumber: 24_811_608 }), clock, r3.epoch);
  assert.equal(sent.length, 1);

  // 3) 轻度重组回退（<=10 块）同步回退游标；大幅落后（>10 块）忽略不倒退
  clock += 10_000;
  assert.equal(engine.nextSwapScanRange(24_811_605, clock), null);
  assert.equal(engine.view().swapScan.lastScannedBlock, 24_811_605);
  assert.equal(engine.nextSwapScanRange(24_811_500, clock), null);
  assert.equal(engine.view().swapScan.lastScannedBlock, 24_811_605);

  // 4) 在途扫描期间关闭再重开（L089 代次淘汰）：迟到的旧 epoch 响应与错误均被丢弃
  clock += 20_000;
  const inflight = engine.nextSwapScanRange(24_811_610, clock)!;
  engine.save({ expectedRevision: 1, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: false } });
  engine.save({ expectedRevision: 2, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, dumpTxApxUsd: 100_000, dump5mApxUsd: 500_000 } });
  assert.equal(engine.view().swapScan.lastScannedBlock, null);
  const lateTx = '0x' + 'ff'.repeat(32);
  engine.recordSwapScanResult({
    events: [{ blockNumber: 24_811_609, logIndex: 0, txHash: lateTx, buyer: '0x9', soldApxUsd: 200_000, boughtUsdc: 170_000, avgPrice: 0.85 }],
    scannedFromBlock: inflight.fromBlock,
    scannedToBlock: inflight.toBlock,
    truncated: false,
    endpointLabel: 'late-node',
  }, makeSnapshot({ at: clock, blockNumber: 24_811_610 }), clock, inflight.epoch);
  engine.recordSwapScanFailure('late timeout', clock, inflight.epoch);
  assert.equal(sent.length, 1);
  assert.equal(engine.view().swapScan.lastScannedBlock, null);
  assert.equal(engine.view().swapScan.ok, true);
  assert.equal(engine.view().swapScan.error, null);
});

test('P2/P3 回归：停用重开不发陈旧恢复、coinsVerified=false 抑制、降级历史 ID 递增、过期测试提示与 monitorOutbox 接线', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-alerts-reg-'));
  let clock = 1_775_400_000_000;
  const sent: string[] = [];
  const store = createApyxStore({ dir, now: () => clock, log: () => {} });
  const outbox = createNotifier({
    file: join(dir, MONITOR_OUTBOX_FILE),
    feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-apyx', secret: null },
    fetchImpl: async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }),
    events: () => [],
    latestSeq: () => 0,
    pairs: () => [],
    incidentPair: () => null,
  });
  t.after(() => {
    outbox.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) 无 config.monitor 仅启 apyx + feishuMonitor 时应打开 monitorOutbox，并验证 openApyx -> monitorNotify 真实入队 notify-monitor.sqlite
  assert.equal(shouldOpenMonitorOutbox({ hasMonitor: false, hasOptionsIv: false, hasApyx: true, hasFeishuMonitor: true, outboxExists: false }), true);
  assert.equal(shouldOpenMonitorOutbox({ hasMonitor: false, hasOptionsIv: false, hasApyx: true, hasFeishuMonitor: false, outboxExists: false }), false);
  const apyxDir = mkdtempSync(join(tmpdir(), 'apyx-open-outbox-'));
  let queuedId: number | null = null;
  const mgr = openApyx(apyxDir, {
    enableExec: false,
    enableBackfill: false,
    now: () => clock,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock', blockNumber: 200, blockTimestamp: clock - 2_000,
          apxTotalSupply: 1, apyTotalSupply: 1, apyTotalAssetsInApx: 1, apyVaultRate: 1.47, stakedSharePct: 80,
          cappedCr: 0.96, cappedCrRoundId: '2', cappedCrUpdatedAt: clock - 10_000, strcOracleUsd: 96, strcOracleUpdatedAt: clock - 10_000,
          flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1 },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.85, spotMidPrice: 0.85, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.46, spotSellPrice: 1.46, spotMidPrice: 1.46, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 96, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'mock' }; } },
  }, {
    log: () => {},
    monitorRobotName: '行情告警机器人',
    monitorNotify: text => { queuedId = outbox.notify(text); return queuedId !== null; },
  });
  t.after(() => {
    mgr.close();
    rmSync(apyxDir, { recursive: true, force: true });
  });
  mgr.views.saveAlerts!({
    expectedRevision: 0,
    config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, dumpTxApxUsd: null, dump5mApxUsd: null, cappedCrDiscountPct: 6, liveCrDiscountPct: null },
  });
  await mgr.views.refresh();
  assert.notEqual(queuedId, null);
  assert.equal(outbox.delivery([queuedId!]).size, 1);
  assert.equal(outbox.delivery([queuedId!]).get(queuedId!)?.sentAt, null);

  const engine = createApyxAlertEngine({
    store,
    robotName: '行情告警机器人',
    notify: text => { sent.push(text); return true; },
    sendTest: async text => { sent.push(text); },
    now: () => clock,
    log: () => {},
  });
  const baseRegCfg: ApyxAlertConfig = {
    ...DEFAULT_APYX_ALERT_CONFIG,
    enabled: true,
    dumpTxApxUsd: null,
    dump5mApxUsd: null,
    cappedCrDiscountPct: null,
    liveCrDiscountPct: 4,
    notifyRecovery: true,
    cooldownMinutes: 10,
  };
  engine.save({ expectedRevision: 0, config: baseRegCfg });

  // coinsVerified=false 时抑制折价/曲线告警
  engine.evaluateSnapshot(makeSnapshot({ at: clock, coinsVerified: false, apxMid: 0.85, estimatedLiveCr: 0.95, cappedCr: 0.96, curveUsdcSharePct: 5 }), clock);
  assert.equal(sent.length, 0);

  // 正常触发 live_cr_discount
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, apxMid: 0.89, estimatedLiveCr: 0.95, cappedCr: 0.96 }), clock);
  assert.equal(sent.length, 1);

  // 关闭总开关后再重开，行情已回归平价：静默重武装，不应补发陈旧恢复通知
  engine.save({ expectedRevision: 1, config: { ...baseRegCfg, enabled: false } });
  engine.save({ expectedRevision: 2, config: baseRegCfg });
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, apxMid: 0.96, estimatedLiveCr: 0.95, cappedCr: 0.96 }), clock);
  assert.equal(sent.length, 1);

  // 再次触发并转溢价恢复时，恢复文案应为「已回归平价/溢价」而非「收窄至负百分比」
  clock += 11 * 60_000;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, apxMid: 0.89, estimatedLiveCr: 0.95, cappedCr: 0.96 }), clock);
  assert.equal(sent.length, 2);
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({ at: clock, apxMid: 0.965, estimatedLiveCr: 0.95, cappedCr: 0.96 }), clock);
  assert.equal(sent.length, 3);
  assert.match(sent[2]!, /已回归平价\/溢价/);

  // 过期快照（含首轮无任何读数）下测试飞书应附清晰提示
  await engine.testAlert(makeSnapshot({ at: clock, stale: true, rpcOk: false }));
  assert.match(sent[3]!, /当前链上快照已过期\/异常/);
  clock += 65_000;
  const emptyStaleSnap = makeSnapshot({ at: clock, stale: true, rpcOk: false });
  emptyStaleSnap.curves.apxUsdc.spotMidPrice = null;
  emptyStaleSnap.curves.apxUsdc.quoteBalance = null;
  emptyStaleSnap.protocol.estimatedLiveCr = null;
  emptyStaleSnap.protocol.cappedCr = null;
  await engine.testAlert(emptyStaleSnap);
  assert.match(sent[4]!, /当前尚无可用链上读数（ETH RPC 异常）/);

  // SQLite 写入历史后关闭库模拟降级，再追加内存历史 ID 须严格单调递增不碰撞
  const beforeMaxId = store.listAlertHistory(10)[0]!.id;
  assert.ok(beforeMaxId >= 2);
  store.close();
  const memRow = store.appendAlertHistory({
    at: clock + 1_000,
    kind: 'source_stale',
    severity: 'warning',
    message: 'degraded-row',
    value: 5,
    threshold: 5,
    delivered: 'log_only',
  });
  assert.equal(memRow.id, beforeMaxId + 1);
});

test('P2：旧版 15 键 apyx.sqlite 告警配置向后兼容升级 + 6 类新增前兆告警触发、动态高 TVL 池与恢复闭环', t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-alerts-p2-'));
  let clock = 1_775_500_000_000;
  const sent: string[] = [];

  // 1) 向 apyx.sqlite 直接写入旧版 15 键配置 JSON（不含 6 类新字段），验证重启无损保留原设置并补齐新默认值
  const initStore = createApyxStore({ dir, now: () => clock, log: () => {} });
  initStore.saveAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, liveCrDiscountPct: 3.25 }, 0, clock);
  initStore.close();

  const legacy15 = {
    enabled: true,
    dumpTxApxUsd: 120_000,
    dump5mApxUsd: 350_000,
    liveCrDiscountPct: 3.25,
    liveCrPremiumPct: 2,
    cappedCrDiscountPct: 6,
    cappedCrFloor: 0.9,
    crRoundDropPct: 1,
    apyVaultDiscountPct: 3,
    curveUsdcShareMinPct: 15,
    morphoUtilMaxPct: 95,
    sourceStaleEnabled: true,
    cooldownMinutes: 10,
    hysteresisPct: 1,
    notifyRecovery: true,
  };
  const rawDb = new DatabaseSync(join(dir, APYX_DB_FILE));
  rawDb.prepare('UPDATE apyx_alert_config SET json = ? WHERE id = 1').run(JSON.stringify(legacy15));
  rawDb.close();

  const store = createApyxStore({ dir, now: () => clock, log: () => {} });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const loaded = store.getAlertConfig();
  assert.equal(loaded.revision, 1);
  assert.equal(loaded.config.enabled, true);
  assert.equal(loaded.config.dumpTxApxUsd, 120_000);
  assert.equal(loaded.config.liveCrDiscountPct, 3.25);
  assert.equal(loaded.config.subSourceStaleEnabled, DEFAULT_APYX_ALERT_CONFIG.subSourceStaleEnabled);
  assert.equal(loaded.config.morphoBorrowApyMaxPct, DEFAULT_APYX_ALERT_CONFIG.morphoBorrowApyMaxPct);
  assert.equal(loaded.config.morphoOracleDevMaxPct, DEFAULT_APYX_ALERT_CONFIG.morphoOracleDevMaxPct);
  assert.equal(loaded.config.strcNegFundingMaxPct, DEFAULT_APYX_ALERT_CONFIG.strcNegFundingMaxPct);
  assert.equal(loaded.config.apyVaultRateDrawdownBps, DEFAULT_APYX_ALERT_CONFIG.apyVaultRateDrawdownBps);
  assert.equal(loaded.config.apxSupplySpikePct, DEFAULT_APYX_ALERT_CONFIG.apxSupplySpikePct);

  // 新字段越界仍严格 400 拦截
  assert.throws(
    () => parseApyxAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, morphoBorrowApyMaxPct: 2 }),
    (err: unknown) => err instanceof ContractError && err.status === 400,
  );
  assert.throws(
    () => parseApyxAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, apyVaultRateDrawdownBps: 0.1 }),
    (err: unknown) => err instanceof ContractError && err.status === 400,
  );

  const engine = createApyxAlertEngine({
    store,
    robotName: '行情告警机器人',
    notify: text => { sent.push(text); return true; },
    now: () => clock,
    log: () => {},
  });

  // 2) 建立正常基线快照（apyVaultRate=1.48, apxTotalSupply=70M），无误报
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: 0.958,
    apyVaultRate: 1.48,
    apyInApx: 1.47,
    apxTotalSupply: 70_000_000,
    strcFundingAnnualized: -0.15,
    morphoUsdcBorrowApy: 0.18,
    morphoUsdcOracleDevPct: 1.2,
  }), clock);
  assert.equal(sent.length, 0);

  // 3) 同时触发 5 项数值前兆告警 + GraphQL 高 TVL 新池高利率（低 TVL 新池忽略）
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: 0.958,
    apyVaultRate: 1.478, // 回撤 ~13.5 bps >= 1 bps
    apyInApx: 1.47,
    apxTotalSupply: 79_000_000, // +12.86% >= 10%
    strcFundingAnnualized: -0.55, // -55% <= -40%
    morphoUsdcBorrowApy: 0.62, // 62% >= 40%
    morphoUsdcOracleDevPct: 7.5, // +7.5% >= 5%
    extraHighTvlMarket: {
      marketId: '0x' + 'aa'.repeat(32),
      label: 'apxUSD / USDC (New)',
      supplyUsd: 1_200_000,
      utilization: 0.85,
      borrowApy: 0.55,
      oracleVsSpotPct: 0.4,
    },
  }), clock);

  const triggeredKinds = engine.view().history.map(h => h.kind);
  assert.ok(triggeredKinds.includes('morpho_borrow_apy_high'));
  assert.ok(triggeredKinds.includes('morpho_oracle_deviation'));
  assert.ok(triggeredKinds.includes('strc_funding_extreme'));
  assert.ok(triggeredKinds.includes('apy_vault_rate_drawdown'));
  assert.ok(triggeredKinds.includes('apx_supply_spike'));
  assert.equal(
    engine.view().history.filter(h => h.kind === 'morpho_borrow_apy_high').length,
    2,
    '应同时覆盖核心池与 GraphQL 高 TVL 新池',
  );
  assert.equal(
    engine.view().history.find(h => h.kind === 'apy_vault_rate_drawdown')?.severity,
    'critical',
  );

  // 4) 回归正常区间 -> 推送恢复通知并重武装
  const beforeRec = sent.length;
  clock += 60_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: 0.958,
    apyVaultRate: 1.481,
    apyInApx: 1.475,
    apxTotalSupply: 71_000_000,
    strcFundingAnnualized: -0.10,
    morphoUsdcBorrowApy: 0.15,
    morphoUsdcOracleDevPct: 0.8,
    extraHighTvlMarket: {
      marketId: '0x' + 'aa'.repeat(32),
      label: 'apxUSD / USDC (New)',
      supplyUsd: 1_200_000,
      utilization: 0.70,
      borrowApy: 0.12,
      oracleVsSpotPct: 0.4,
    },
  }), clock);
  assert.equal(sent.length - beforeRec, 1, '同轮 6 项前兆恢复应合并为 1 张恢复卡');
  assert.equal(engine.view().history.filter(h => h.severity === 'recovery').length, 6);

  // 5) 前兆告警(1)：STRC 与 Morpho 子数据源连续断源 >= 5 分钟触发 sub_source_stale，恢复后发恢复卡
  const beforeSub = sent.length;
  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: null,
    apyVaultRate: 1.481,
    apyInApx: 1.475,
    apxTotalSupply: 71_000_000,
    strcOk: false,
    strcMark: null,
    strcError: 'HTTP 451',
    morphoOk: false,
    morphoMarketsEmpty: true,
    morphoError: '所有 Morpho 数据源失败',
  }), clock);
  assert.equal(sent.length, beforeSub, '断源不足 5 分钟不得误报');

  clock += APYX_SOURCE_STALE_ALERT_MS;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: null,
    apyVaultRate: 1.481,
    apyInApx: 1.475,
    apxTotalSupply: 71_000_000,
    strcOk: false,
    strcMark: null,
    strcError: 'HTTP 451',
    morphoOk: false,
    morphoMarketsEmpty: true,
    morphoError: '所有 Morpho 数据源失败',
  }), clock);
  assert.equal(sent.length, beforeSub + 1, 'STRC 与 Morpho 同轮断源应合并为 1 张告警卡');
  const subRows = engine.view().history.slice(0, 2);
  assert.ok(subRows.every(r => r.kind === 'sub_source_stale'));

  clock += 30_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: clock,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: 0.958,
    apyVaultRate: 1.481,
    apyInApx: 1.475,
    apxTotalSupply: 71_000_000,
    strcOk: true,
    strcMark: 95,
    morphoOk: true,
  }), clock);
  assert.equal(sent.length, beforeSub + 2, 'STRC 与 Morpho 同轮恢复应合并为 1 张恢复卡');
  const subRecRows = engine.view().history.slice(0, 2);
  assert.ok(subRecRows.every(r => r.kind === 'sub_source_stale' && r.severity === 'recovery'));

  // 6) P2-5 回归：feed 滚动推进 apxSupplyBaselineAt >= 1h 时应持久化更新 meta:apx_supply_baseline，避免运行 >24h 重启退回过期首日基线
  const rolledAt = clock + 25 * 3_600_000;
  const rolledBaselineAt = rolledAt - 24 * 3_600_000;
  engine.evaluateSnapshot(makeSnapshot({
    at: rolledAt,
    apxMid: 0.955,
    cappedCr: 0.96,
    estimatedLiveCr: 0.958,
    apyVaultRate: 1.482,
    apyInApx: 1.476,
    apxTotalSupply: 75_000_000,
    apxSupplyBaseline: 74_000_000,
    apxSupplyBaselineAt: rolledBaselineAt,
    apxSupplyChangePct: 1.35,
  }), rolledAt);
  const savedBaselineRaw = store.getAlertStates().get('meta:apx_supply_baseline')?.meta;
  assert.ok(savedBaselineRaw);
  const savedBaseline = JSON.parse(savedBaselineRaw) as { supply: number; at: number };
  assert.equal(savedBaseline.supply, 74_000_000);
  assert.equal(savedBaseline.at, rolledBaselineAt);
});

test('P2 rpc.ts:796：砸盘扫描跨度超 120 块时必须记录告警日志、触发 onSwapScanGap 回调并由告警引擎推送运维告警', async () => {
  const rpcLogs: string[] = [];
  const gapEvents: CurveSwapScanGapInfo[] = [];
  const rpc = createApyxRpcClient({
    urls: ['https://rpc-gap.example'],
    log: line => rpcLogs.push(line),
    onSwapScanGap: info => gapEvents.push(info),
    fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });

  const scan = await rpc.fetchCurveApxUsdcSwaps!(901, 1120);
  assert.equal(scan.truncated, true);
  assert.equal(scan.requestedFromBlock, 901);
  assert.equal(scan.scannedFromBlock, 1001);
  assert.equal(scan.scannedToBlock, 1120);
  assert.equal(scan.droppedBlocks, 100);
  assert.equal(gapEvents.length, 1);
  assert.deepEqual(gapEvents[0], {
    requestedFromBlock: 901,
    effectiveFromBlock: 1001,
    toBlock: 1120,
    droppedBlocks: 100,
    maxSpan: 120,
  });
  assert.ok(rpcLogs.some(l => l.includes('跳过 100 个旧区块')));

  // 告警引擎收到 truncated 扫描结果后须向飞书与告警历史发出运维告警，不得静默丢块
  let clock = 1_775_900_000_000;
  const sent: string[] = [];
  const alertLogs: string[] = [];
  const store = createApyxStore({ now: () => clock, log: () => {} });
  const engine = createApyxAlertEngine({
    store,
    robotName: '行情告警机器人',
    notify: text => { sent.push(text); return true; },
    now: () => clock,
    log: line => alertLogs.push(line),
  });
  engine.save({
    expectedRevision: 0,
    config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, dumpTxApxUsd: 100_000, dump5mApxUsd: null },
  });
  engine.nextSwapScanRange(900, clock);
  clock += 30_000;
  engine.recordSwapScanResult(scan, makeSnapshot({ at: clock, blockNumber: 1120 }), clock);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /砸盘扫描跨度截断/);
  assert.match(sent[0]!, /跳过 100 个旧区块/);
  assert.ok(alertLogs.some(l => l.includes('区块截断')));
});

test('P2 alerts.ts:719：飞书入队失败（抛错或返回 false）时保持规则武装不解除，恢复后自动补发并解除武装', () => {
  let clock = 1_775_910_000_000;
  let mode: 'throw' | 'false' | 'ok' = 'throw';
  const sent: string[] = [];
  const store = createApyxStore({ now: () => clock, log: () => {} });
  const engine = createApyxAlertEngine({
    store,
    robotName: '行情告警机器人',
    notify: text => {
      if (mode === 'throw') throw new Error('outbox disk full');
      if (mode === 'false') return false;
      sent.push(text);
      return true;
    },
    now: () => clock,
    log: () => {},
  });
  engine.save({
    expectedRevision: 0,
    config: {
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      dumpTxApxUsd: null,
      dump5mApxUsd: null,
      liveCrDiscountPct: null,
      cappedCrDiscountPct: 5,
      cooldownMinutes: 30,
    },
  });

  // 第 1 次触发：notify 抛错 -> 历史记录 failed，规则保持 armed=true 且 lastTriggeredAt=null
  const triggerSnap = () => makeSnapshot({ at: clock, apxMid: 0.88, cappedCr: 0.96 });
  engine.evaluateSnapshot(triggerSnap(), clock);
  assert.equal(sent.length, 0);
  assert.equal(engine.view().history[0]?.delivered, 'failed');
  assert.equal(store.getAlertStates().get('capped_cr_discount')?.armed, true);
  assert.equal(store.getAlertStates().get('capped_cr_discount')?.lastTriggeredAt, null);

  // 第 2 次触发：notify 返回 false -> 仍为 failed，继续保持 armed=true，并进入 15s 有界退避
  clock += 1_000;
  mode = 'false';
  engine.evaluateSnapshot(triggerSnap(), clock);
  assert.equal(sent.length, 0);
  assert.equal(engine.view().history[0]?.delivered, 'failed');
  assert.equal(store.getAlertStates().get('capped_cr_discount')?.armed, true);

  // 退避期内（+5s）不刷屏重试
  clock += 5_000;
  mode = 'ok';
  engine.evaluateSnapshot(triggerSnap(), clock);
  assert.equal(sent.length, 0);

  // 退避期满后（+15s）恢复正常：补发关键告警成功并解除武装
  clock += 11_000;
  engine.evaluateSnapshot(triggerSnap(), clock);
  assert.equal(sent.length, 1);
  assert.equal(engine.view().history[0]?.delivered, 'queued');
  assert.equal(store.getAlertStates().get('capped_cr_discount')?.armed, false);
  assert.equal(store.getAlertStates().get('capped_cr_discount')?.lastTriggeredAt, clock);
});

test('P1 #5 & P1 #6：store 读库忽略未知告警字段且保留飞书开关，HTTP 写入严拒未知键，且新增重置端点严格鉴权与 CSRF 防护', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-alerts-p1-http-'));
  const clock = 1_775_920_000_000;
  const storeLogs: string[] = [];

  // 1) 在 SQLite 中写入含未知未来字段的告警配置（模拟新版回滚后读库），验证不回落默认值且保留 enabled=true
  const initStore = createApyxStore({ dir, now: () => clock, log: () => {} });
  initStore.saveAlertConfig({ ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, liveCrDiscountPct: 3.75 }, 0, clock);
  initStore.close();
  const rawDb = new DatabaseSync(join(dir, APYX_DB_FILE));
  const row = rawDb.prepare('SELECT json FROM apyx_alert_config WHERE id = 1').get() as { json: string };
  const mutated = { ...(JSON.parse(row.json) as Record<string, unknown>), futureAlertFieldV207: 42, anotherUnknown: 'x' };
  rawDb.prepare('UPDATE apyx_alert_config SET json = ? WHERE id = 1').run(JSON.stringify(mutated));
  rawDb.close();

  const store = createApyxStore({ dir, now: () => clock, log: line => storeLogs.push(line) });
  const loaded = store.getAlertConfig();
  assert.equal(loaded.config.enabled, true, '含未知键的持久化配置不得静默回落默认值关闭飞书告警');
  assert.equal(loaded.config.liveCrDiscountPct, 3.75);
  assert.ok(storeLogs.some(l => l.includes('futureAlertFieldV207')));
  store.close();

  // 2) HTTP 端点测试：未知告警键 400 + POST /api/apyx/reset-vault-rate-peak + POST /api/apyx/exec/reset-supply-baseline
  const feed = createApyxFeed({
    dir,
    now: () => clock,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock',
          blockNumber: 24_900_001,
          blockTimestamp: clock,
          apxTotalSupply: 70_000_000,
          apyTotalSupply: 40_000_000,
          apyTotalAssetsInApx: 59_200_000,
          apyVaultRate: 1.48,
          stakedSharePct: 84,
          cappedCr: 0.96,
          cappedCrRoundId: '1',
          cappedCrUpdatedAt: clock - 60_000,
          strcOracleUsd: 95,
          strcOracleUpdatedAt: clock - 60_000,
          flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1 },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.96, spotSellPrice: 0.96, spotMidPrice: 0.96, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.48, spotSellPrice: 1.48, spotMidPrice: 1.48, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'ok' }; } },
  });
  await feed.pollOnce();

  let execSupplyResets = 0;
  let execPeakResets = 0;
  let flPeakResets = 0;
  const mockExec = {
    async resetSupplyBaseline() {
      execSupplyResets++;
      return { previousSupply: 60_000_000, previousAt: clock - 86_400_000, baselineSupply: 70_000_000, baselineAt: clock, state: { status: 'stopped' } };
    },
    async resetVaultRatePeak() {
      execPeakResets++;
      return { previousPeak: 1.9, peak: 1.48, state: { status: 'stopped' } };
    },
  };
  const mockFlashLoop = {
    resetVaultRatePeak() {
      flPeakResets++;
      return { previousPeak: 1.9, peak: 1.48 };
    },
  };

  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'apyx-reset-test', scopes: ['public'] });
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-reset-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: opts => feed.view(opts),
      history: r => feed.history(r),
      refresh: s => feed.refreshNow(s),
      resetVaultShareRatePeak: () => feed.resetVaultShareRatePeak(),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
      exec: mockExec as never,
      flashLoop: mockFlashLoop as never,
    })]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    feed.close();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 未登录 -> 401
  assert.equal((await fetch(`${base}/api/apyx/reset-vault-rate-peak`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);

  // 只读令牌 -> 403
  assert.equal((await fetch(`${base}/api/apyx/reset-vault-rate-peak`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);

  const login = await fetch(`${base}/login?token=apyx-reset-login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  // 缺 CSRF 头 -> 403
  assert.equal((await fetch(`${base}/api/apyx/reset-vault-rate-peak`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);

  // HTTP POST /api/apyx/alerts 带未知字段严格 400
  const badAlertPost = await fetch(`${base}/api/apyx/alerts`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ expectedRevision: 1, config: { ...DEFAULT_APYX_ALERT_CONFIG, unknownKeyFromClient: 1 } }),
  });
  assert.equal(badAlertPost.status, 400);

  // 重置端点带多余字段 400
  assert.equal((await fetch(`${base}/api/apyx/reset-vault-rate-peak`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ extra: 1 }),
  })).status, 400);

  // 合法会话 + CSRF 成功重置峰值（同步 feed + exec + flashLoop）
  const rPeak = await fetch(`${base}/api/apyx/reset-vault-rate-peak`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  });
  assert.equal(rPeak.status, 200);
  const peakBody = await rPeak.json() as { previousPeak: number | null; peak: number | null; exec?: { peak: number | null }; flashLoop?: { peak: number | null } };
  assert.equal(peakBody.peak, 1.48);
  assert.equal(peakBody.exec?.peak, 1.48);
  assert.equal(peakBody.flashLoop?.peak, 1.48);
  assert.equal(execPeakResets, 1);
  assert.equal(flPeakResets, 1);

  // 合法会话 + CSRF 成功重置 CoW 供应量基线
  const rSupply = await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  });
  assert.equal(rSupply.status, 200);
  const supplyBody = await rSupply.json() as { previousSupply: number | null; baselineSupply: number | null };
  assert.equal(supplyBody.previousSupply, 60_000_000);
  assert.equal(supplyBody.baselineSupply, 70_000_000);
  assert.equal(execSupplyResets, 1);
});

test('飞书卡片样式与同轮跨步骤合并：砸盘 + Morpho 偏离单卡去重底栏、告警与恢复严格分卡、多规则同批失败全量保持武装', async t => {
  let clock = 1_776_000_000_000;
  let block = 26_580_077;
  let oracleDev = 1.0;
  let dumpEvents: CurveSwapScanResult['events'] = [];
  const received: { text: string; card?: FeishuCard }[] = [];

  const feed = createApyxFeed({
    now: () => clock,
    enableBackfill: false,
    log: () => {},
    alertRobotName: '行情告警机器人',
    alertNotify: (text, card) => { received.push({ text, card }); return true; },
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock-rpc',
          blockNumber: block,
          blockTimestamp: clock - 3_000,
          apxTotalSupply: 70_000_000,
          apyTotalSupply: 40_000_000,
          apyTotalAssetsInApx: 58_800_000,
          apyVaultRate: 1.47,
          stakedSharePct: 84,
          cappedCr: 0.92372,
          cappedCrRoundId: '700',
          cappedCrUpdatedAt: clock - 60_000,
          strcOracleUsd: 92.37,
          strcOracleUpdatedAt: clock - 60_000,
          flashLoanCaps: { apyUsd: 10_000_000, apxUsd: 1_000_000, usdc: 100_000_000 },
          curves: {
            apxUsdc: {
              id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
              baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
              baseBalance: 3_350_000, quoteBalance: 414_370, quoteSharePct: 11.0, tvlUsd: 3_400_000,
              spotBuyPrice: 0.893, spotSellPrice: 0.891, spotMidPrice: 0.892, spotSpreadBps: 22, tiers: [],
            },
            apyApx: {
              id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
              baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
              baseBalance: 1_000_000, quoteBalance: 1_450_000, quoteSharePct: 49, tvlUsd: 2_800_000,
              spotBuyPrice: 1.461, spotSellPrice: 1.459, spotMidPrice: 1.46, spotSpreadBps: 14, tiers: [],
            },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
      async fetchCurveApxUsdcSwaps(fromBlock, toBlock) {
        return { events: dumpEvents, scannedFromBlock: fromBlock, scannedToBlock: toBlock, truncated: false, endpointLabel: 'mock' };
      },
    },
    morpho: {
      async fetchMarkets() {
        return {
          ok: true,
          error: null,
          detail: 'mock',
          markets: [{
            marketId: MORPHO_CORE_MARKETS[0].marketId.toLowerCase(),
            label: MORPHO_CORE_MARKETS[0].label,
            source: 'onchain_irm',
            listed: true,
            collateralSymbol: 'apyUSD',
            collateralAddress: APYX_CONTRACTS.apyUsd,
            loanSymbol: 'USDC',
            loanAddress: APYX_CONTRACTS.usdc,
            lltv: 0.86,
            oraclePrice: 1.35887,
            oracleVsSpotPct: oracleDev,
            supplyAssets: 25_000_000,
            borrowAssets: 20_000_000,
            liquidityAssets: 5_000_000,
            supplyUsd: 25_000_000,
            borrowUsd: 20_000_000,
            liquidityUsd: 5_000_000,
            utilization: 0.8,
            borrowApy: 0.12,
            borrowApySource: 'onchain_irm',
            supplyApy: 0.1,
          }],
        };
      },
    },
    strc: {
      async fetchComparison(oraclePrice) {
        return {
          ok: true,
          error: null,
          detail: 'mock',
          comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 92.25, fundingAnnualized: -0.1, oraclePrice, perpVsOraclePct: -0.13, venues: [] },
        };
      },
    },
  });
  t.after(() => feed.close());

  feed.saveAlerts({
    expectedRevision: 0,
    config: {
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      dumpTxApxUsd: 40_000,
      dump5mApxUsd: 300_000,
      liveCrDiscountPct: null,
      cappedCrDiscountPct: null,
      curveUsdcShareMinPct: null,
      morphoOracleDevMaxPct: 5,
      notifyRecovery: true,
    },
  });

  // 首轮建立砸盘区块基线，不触发
  await feed.pollOnce();
  assert.equal(received.length, 0);

  // 同轮同时发生大额砸盘 + Morpho 预言机偏离 +5.74% -> 合并为 1 张橙色卡片，共享底栏仅出现一次
  clock += 30_000;
  block += 1;
  oracleDev = 5.74;
  dumpEvents = [{
    blockNumber: block,
    logIndex: 1,
    txHash: '0x550c3d8c' + 'aa'.repeat(25) + '5be58e',
    buyer: '0x1',
    soldApxUsd: 47_226,
    boughtUsdc: 42_206,
    avgPrice: 0.8937,
  }];
  await feed.pollOnce();
  assert.equal(received.length, 1, '同轮砸盘与预言机偏离须合并为 1 张卡片');
  const combinedCard = received[0]!.card!;
  assert.equal(combinedCard.schema, '2.0');
  assert.equal((combinedCard.header as { template: string; title: { content: string } }).template, 'orange');
  assert.equal((combinedCard.header as { title: { content: string } }).title.content, 'Apyx 监控 · 2 项告警');
  const serialized = JSON.stringify(combinedCard);
  assert.match(serialized, /apxUSD 大额砸盘/);
  assert.match(serialized, /Morpho 预言机偏离/);
  assert.equal((serialized.match(/apxUSD 现货/g) ?? []).length, 1, '共享行情底栏在整卡中仅出现一次');

  // 下一轮 Morpho 偏离收窄至 +3.84% 且同时发生新一笔大额砸盘 -> 告警卡与恢复卡严格分离为 2 张卡
  clock += 60_000;
  block += 2;
  oracleDev = 3.84;
  dumpEvents = [{
    blockNumber: block,
    logIndex: 1,
    txHash: '0x660c3d8c' + 'bb'.repeat(25) + '112233',
    buyer: '0x1',
    soldApxUsd: 45_000,
    boughtUsdc: 40_000,
    avgPrice: 0.8889,
  }];
  await feed.pollOnce();
  assert.equal(received.length, 3, '同轮混合告警与恢复须拆为告警卡 + 绿色恢复卡');
  assert.equal((received[1]!.card!.header as { template: string }).template, 'orange');
  assert.equal((received[2]!.card!.header as { template: string }).template, 'green');
  assert.match(JSON.stringify(received[2]!.card), /Morpho 预言机偏离已恢复/);

  // 多规则同批入队失败时，所有状态规则均保持 armed=true 并在退避后一并补发解除武装
  const retryStore = createApyxStore({ now: () => clock, log: () => {} });
  let allowQueue = false;
  const retryCards: FeishuCard[] = [];
  const retryEngine = createApyxAlertEngine({
    store: retryStore,
    robotName: '行情告警机器人',
    notify: (_text, card) => {
      if (!allowQueue) return false;
      if (card) retryCards.push(card);
      return true;
    },
    now: () => clock,
    log: () => {},
  });
  retryEngine.save({
    expectedRevision: 0,
    config: {
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      dumpTxApxUsd: null,
      dump5mApxUsd: null,
      liveCrDiscountPct: null,
      cappedCrDiscountPct: 5,
      curveUsdcShareMinPct: 15,
      cooldownMinutes: 30,
    },
  });
  const badSnap = () => makeSnapshot({ at: clock, apxMid: 0.88, cappedCr: 0.96, curveUsdcSharePct: 10 });
  retryEngine.evaluateSnapshot(badSnap(), clock);
  assert.equal(retryCards.length, 0);
  assert.equal(retryStore.getAlertStates().get('capped_cr_discount')?.armed, true);
  assert.equal(retryStore.getAlertStates().get('curve_usdc_low')?.armed, true);
  allowQueue = true;
  clock += 1_000;
  retryEngine.evaluateSnapshot(badSnap(), clock);
  assert.equal(retryCards.length, 1);
  assert.equal(retryStore.getAlertStates().get('capped_cr_discount')?.armed, false);
  assert.equal(retryStore.getAlertStates().get('curve_usdc_low')?.armed, false);

  // P2 回归：同轮大量 Morpho 池同时触发超 16 KB 省略时，最终卡片仍严格 <= MAX_ALERT_CARD_BYTES 且通过 isValidFeishuCard
  const bigStore = createApyxStore({ now: () => clock, log: () => {} });
  const bigCards: FeishuCard[] = [];
  const bigEngine = createApyxAlertEngine({
    store: bigStore,
    robotName: '行情告警机器人',
    notify: (_text, card) => { if (card) bigCards.push(card); return true; },
    now: () => clock,
    log: () => {},
  });
  bigEngine.save({
    expectedRevision: 0,
    config: {
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      morphoUtilMaxPct: 90,
      morphoBorrowApyMaxPct: 30,
      morphoOracleDevMaxPct: 4,
    },
  });
  const bigSnap = makeSnapshot({ at: clock, apxMid: 0.955, cappedCr: 0.96, estimatedLiveCr: 0.958 });
  bigSnap.morpho.markets = Array.from({ length: 24 }, (_, idx) => ({
    marketId: `0x${String(idx + 1).padStart(64, '0')}`,
    label: `apyUSD / USDC 高 TVL 扩展测试市场 #${idx + 1}`,
    source: 'graphql' as const,
    listed: true,
    collateralSymbol: 'apyUSD',
    collateralAddress: APYX_CONTRACTS.apyUsd,
    loanSymbol: 'USDC',
    loanAddress: APYX_CONTRACTS.usdc,
    lltv: 0.86,
    oraclePrice: 1.5,
    oracleVsSpotPct: 8.5,
    supplyAssets: 2_000_000,
    borrowAssets: 1_960_000,
    liquidityAssets: 40_000,
    supplyUsd: 2_000_000,
    borrowUsd: 1_960_000,
    liquidityUsd: 40_000,
    utilization: 0.985,
    borrowApy: 0.95,
    borrowApySource: 'graphql' as const,
    supplyApy: 0.9,
  }));
  bigEngine.evaluateSnapshot(bigSnap, clock);
  assert.equal(bigCards.length, 1);
  assert.equal(isValidFeishuCard(bigCards[0], MAX_ALERT_CARD_BYTES), true);
  assert.match(JSON.stringify(bigCards[0]), /另有 \d+ 项未展开，请在 Apyx 页面查看。/);
  assert.equal(bigEngine.view().history.length, 72);
});

test('P1-14 + P3-1：POST /api/apyx/exec/reset-supply-baseline 四方联动与 rpc_stale 409、空体 exactKeys 与双引擎隔离', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-supply-reset-'));
  let clock = 1_776_000_000_000;
  let supply = 70_000_000;
  let rpcFail = false;

  const feed = createApyxFeed({
    dir,
    now: () => clock,
    log: () => {},
    enableBackfill: false,
    alertRobotName: '行情告警机器人',
    alertNotify: () => true,
    rpc: {
      async fetchOnchainSnapshot() {
        if (rpcFail) throw new Error('RPC unavailable');
        return {
          endpointLabel: 'mock',
          blockNumber: 24_910_001,
          blockTimestamp: clock,
          apxTotalSupply: supply,
          apyTotalSupply: 40_000_000,
          apyTotalAssetsInApx: 59_200_000,
          apyVaultRate: 1.48,
          stakedSharePct: 84,
          cappedCr: 0.96,
          cappedCrRoundId: '10',
          cappedCrUpdatedAt: clock - 60_000,
          strcOracleUsd: 95,
          strcOracleUpdatedAt: clock - 60_000,
          flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1 },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.96, spotSellPrice: 0.96, spotMidPrice: 0.96, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.48, spotSellPrice: 1.48, spotMidPrice: 1.48, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'ok' }; } },
  });

  // 启用告警并在首轮 70M -> 次轮 80M（+14.3% >= 10%）触发 apx_supply_spike 解除武装
  feed.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG, enabled: true, apxSupplySpikePct: 10 } });
  await feed.pollOnce();
  clock += 30_000;
  supply = 80_000_000;
  await feed.pollOnce();
  assert.ok(feed.alertsView().history.some(h => h.kind === 'apx_supply_spike'));

  const execSupplyArgs: Array<number | null | undefined> = [];
  const flSupplyArgs: Array<number | null | undefined> = [];
  let failFlSupply = false;
  let failExecPeak = false;
  let flPeakCalls = 0;

  const mockExec = {
    async resetSupplyBaseline(overrideSupply?: number | null) {
      execSupplyArgs.push(overrideSupply);
      return {
        previousSupply: 70_000_000,
        previousAt: clock - 30_000,
        baselineSupply: overrideSupply ?? supply,
        baselineAt: clock,
        state: { status: 'halted' },
      };
    },
    async resetVaultRatePeak(overridePeak?: number | null) {
      if (failExecPeak) throw new Error('exec peak boom');
      return { previousPeak: 1.9, peak: overridePeak ?? null, state: { status: 'halted' } };
    },
  };
  const mockFlashLoop = {
    resetSupplyBaseline(overrideSupply?: number | null) {
      flSupplyArgs.push(overrideSupply);
      if (failFlSupply) throw new Error('flashLoop supply boom');
      return { previousSupply: 70_000_000, baselineSupply: overrideSupply ?? supply, baselineAt: clock };
    },
    resetVaultRatePeak(overridePeak?: number | null) {
      flPeakCalls++;
      return { previousPeak: 1.9, peak: overridePeak ?? null };
    },
  };

  const harness = createHarness();
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-p1-14-token',
    moduleHttp: registerModuleHttp([apyxHttp({
      view: opts => feed.view(opts),
      history: r => feed.history(r),
      refresh: s => feed.refreshNow(s),
      resetVaultShareRatePeak: () => feed.resetVaultShareRatePeak(),
      resetApxSupplyBaseline: () => feed.resetApxSupplyBaseline(),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
      exec: mockExec as never,
      flashLoop: mockFlashLoop as never,
    })]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    feed.close();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/login?token=apyx-p1-14-token`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const postHeaders = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

  // P3-1：空体 POST 端点严格拒绝多余字段
  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: postHeaders, body: JSON.stringify({ extra: 1 }) })).status, 400);
  assert.equal((await fetch(`${base}/api/apyx/alerts/test`, { method: 'POST', headers: postHeaders, body: JSON.stringify({ extra: 1 }) })).status, 400);

  // P3-1：reset-vault-rate-peak 用 Promise.allSettled 隔离，exec 抛错时 flashLoop 仍完成重置
  failExecPeak = true;
  const rPeakIso = await fetch(`${base}/api/apyx/reset-vault-rate-peak`, { method: 'POST', headers: postHeaders, body: '{}' });
  assert.equal(rPeakIso.status, 200);
  const peakIsoBody = await rPeakIso.json() as { execError?: string; flashLoop?: { peak: number | null } };
  assert.match(peakIsoBody.execError ?? '', /exec peak boom/);
  assert.equal(peakIsoBody.flashLoop?.peak, 1.48);
  assert.equal(flPeakCalls, 1);

  // P1-14 (1)：新鲜 RPC 时四方联动重置 feed + alerts + exec + flashLoop
  const rOk = await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, { method: 'POST', headers: postHeaders, body: '{}' });
  assert.equal(rOk.status, 200);
  const okBody = await rOk.json() as {
    previousSupply: number | null;
    baselineSupply: number | null;
    baselineAt: number | null;
    state?: { status: string };
    flashLoop?: { baselineSupply: number | null };
  };
  assert.equal(okBody.previousSupply, 70_000_000);
  assert.equal(okBody.baselineSupply, 80_000_000);
  assert.equal(okBody.baselineAt, clock);
  assert.equal(okBody.state?.status, 'halted');
  assert.equal(okBody.flashLoop?.baselineSupply, 80_000_000);
  assert.deepEqual(execSupplyArgs, [80_000_000]);
  assert.deepEqual(flSupplyArgs, [80_000_000]);
  assert.equal(feed.view({ touch: false }).protocol.apxSupplyBaseline, 80_000_000);
  assert.equal(feed.view({ touch: false }).protocol.apxSupplyChangePct, 0);

  // 验证 SQLite 中 meta:apx_supply_baseline 已更新且 apx_supply_spike 已重武装
  const checkDb = new DatabaseSync(join(dir, APYX_DB_FILE));
  try {
    const baseRow = checkDb.prepare("SELECT meta FROM apyx_alert_state WHERE rule_key = 'meta:apx_supply_baseline'").get() as { meta: string };
    assert.equal((JSON.parse(baseRow.meta) as { supply: number }).supply, 80_000_000);
    const ruleRow = checkDb.prepare("SELECT armed FROM apyx_alert_state WHERE rule_key = 'apx_supply_spike'").get() as { armed: number };
    assert.equal(ruleRow.armed, 1);
  } finally {
    checkDb.close();
  }

  // P1-14 (2)：flashLoop 重置抛错时不阻断 exec/feed 返回，并报告 flashLoopError
  failFlSupply = true;
  const rPartial = await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, { method: 'POST', headers: postHeaders, body: '{}' });
  assert.equal(rPartial.status, 200);
  const partialBody = await rPartial.json() as { baselineSupply: number | null; flashLoopError?: string };
  assert.equal(partialBody.baselineSupply, 80_000_000);
  assert.match(partialBody.flashLoopError ?? '', /flashLoop supply boom/);
  failFlSupply = false;

  // P1-14 (3)：RPC 故障/陈旧时必须拒绝重置并返回 409 rpc_stale，绝不调用 exec/flashLoop 或清空基线
  const execCallsBefore = execSupplyArgs.length;
  const flCallsBefore = flSupplyArgs.length;
  clock += 30_000;
  rpcFail = true;
  await feed.pollOnce();
  const rStale = await fetch(`${base}/api/apyx/exec/reset-supply-baseline`, { method: 'POST', headers: postHeaders, body: '{}' });
  assert.equal(rStale.status, 409);
  const staleBody = await rStale.json() as { code: string };
  assert.equal(staleBody.code, 'rpc_stale');
  assert.equal(execSupplyArgs.length, execCallsBefore);
  assert.equal(flSupplyArgs.length, flCallsBefore);
});

test('P2-6 alerts.ts：砸盘与 CR 骤降入队失败不丢告警且有界重试（含合批不重复）；vaultRatePeak <=100 上界与受控 null 禁原始覆写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-6-alerts-'));
  let clock = 1_776_100_000_000;
  let notifyOk = false;
  const sent: string[] = [];

  try {
    // 1) 预先写入越界污染的 meta:vault_rate_peak（500 > 100），验证 parseVaultRatePeakMeta 忽略越界值
    const store = createApyxStore({ dir, now: () => clock, log: () => {} });
    store.saveAlertState({
      ruleKey: 'meta:vault_rate_peak',
      armed: true,
      lastTriggeredAt: null,
      lastValue: 500,
      meta: JSON.stringify({ peak: 500, observedAt: clock - 1_000 }),
      updatedAt: clock - 1_000,
    });
    store.saveAlertConfig({
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      dumpTxApxUsd: 100_000,
      crRoundDropPct: 2,
      apyVaultRateDrawdownBps: 5,
      cooldownMinutes: 10,
    }, 0, clock);

    const engine = createApyxAlertEngine({
      store,
      robotName: '行情告警机器人',
      notify: text => {
        if (!notifyOk) return false;
        sent.push(text);
        return true;
      },
      now: () => clock,
      log: () => {},
    });

    // 1a) feed 显式传 apyVaultRatePeak: null（例如刚重置或毛刺被拒）时，绝不拿原始 apyVaultRate（1.55 或 250）覆写持久化峰值
    engine.evaluateSnapshot(makeSnapshot({
      at: clock,
      cappedCr: 0.96,
      cappedCrRoundId: '100',
      cappedCrUpdatedAt: clock - 60_000,
      apyVaultRate: 1.55,
      apyVaultRatePeak: null,
    }), clock);
    const peakAfterNull = store.getAlertStates().get('meta:vault_rate_peak');
    // 原越界 500 已被忽略，受控 null 未写入 1.55
    assert.equal(peakAfterNull?.lastValue, 500, 'snapPeak === null 时不得用未确认原始 vaultRate 覆写 meta:vault_rate_peak');

    // 1b) 独立快照省略 apyVaultRatePeak（undefined）但 apyVaultRate=250 (>100) 时同样拒绝写入
    clock += 5_000;
    engine.evaluateSnapshot(makeSnapshot({
      at: clock,
      cappedCr: 0.96,
      cappedCrRoundId: '100',
      cappedCrUpdatedAt: clock - 60_000,
      apyVaultRate: 250,
    }), clock);
    assert.equal(store.getAlertStates().get('meta:vault_rate_peak')?.lastValue, 500);

    // 2) 单笔砸盘入队失败时不提交 reportedTxs；队列恢复后下轮（含显式合批重扫 2 块重叠）自动补发且只发 1 次并提交去重
    const dumpTxHash = '0x' + 'ab'.repeat(32);
    const snapBase = makeSnapshot({ at: clock, blockNumber: 25_000_010, cappedCr: 0.96, cappedCrRoundId: '100', cappedCrUpdatedAt: clock - 60_000 });
    engine.nextSwapScanRange(25_000_005, clock);
    const range = engine.nextSwapScanRange(25_000_010, clock);
    assert.ok(range);
    engine.recordSwapScanResult({
      endpointLabel: 'mock',
      requestedFromBlock: range!.fromBlock,
      scannedFromBlock: range!.fromBlock,
      scannedToBlock: range!.toBlock,
      truncated: false,
      droppedBlocks: 0,
      events: [{
        blockNumber: 25_000_008,
        txHash: dumpTxHash,
        logIndex: 0,
        buyer: '0x1111111111111111111111111111111111111111',
        soldApxUsd: 250_000,
        boughtUsdc: 230_000,
        avgPrice: 0.92,
      }],
    }, snapBase, clock, range!.epoch);

    const cursorAfterFail = JSON.parse(store.getAlertStates().get('meta:swap_cursor')!.meta!) as { reportedTxs: string[] };
    assert.equal(cursorAfterFail.reportedTxs.includes(dumpTxHash), false, '入队失败时严禁将 txHash 写入 reportedTxs');
    assert.equal(sent.length, 0);

    // 第 2 次继续失败进入 15s 退避：+5s 时不刷屏，+17s 恢复后在 beginPollBatch/flushPollBatch 下重扫重叠块仍只发 1 次
    clock += 2_000;
    engine.evaluateSnapshot(makeSnapshot({ at: clock, cappedCr: 0.96, cappedCrRoundId: '100', cappedCrUpdatedAt: clock - 60_000 }), clock);
    const failedCountAfter2nd = engine.view().history.filter(h => h.kind === 'apx_dump_tx' && h.delivered === 'failed').length;
    assert.equal(failedCountAfter2nd, 2);

    notifyOk = true;
    clock += 5_000; // 尚在 15s 退避窗口内
    engine.evaluateSnapshot(makeSnapshot({ at: clock, cappedCr: 0.96, cappedCrRoundId: '100', cappedCrUpdatedAt: clock - 60_000 }), clock);
    assert.equal(sent.length, 0, '退避窗口内不提前重试');

    clock += 12_000; // 超过 15s 退避，测试同轮显式合批（recordSwapScanResult 重扫到同笔 + evaluateSnapshot）不重复入卡
    const snapRetry = makeSnapshot({ at: clock, blockNumber: 25_000_011, cappedCr: 0.96, cappedCrRoundId: '100', cappedCrUpdatedAt: clock - 60_000 });
    engine.beginPollBatch?.();
    engine.recordSwapScanResult({
      endpointLabel: 'mock',
      requestedFromBlock: 25_000_008,
      scannedFromBlock: 25_000_008,
      scannedToBlock: 25_000_011,
      truncated: false,
      droppedBlocks: 0,
      events: [{
        blockNumber: 25_000_008,
        txHash: dumpTxHash,
        logIndex: 0,
        buyer: '0x1111111111111111111111111111111111111111',
        soldApxUsd: 250_000,
        boughtUsdc: 230_000,
        avgPrice: 0.92,
      }],
    }, snapRetry, clock, range!.epoch);
    engine.evaluateSnapshot(snapRetry, clock);
    engine.flushPollBatch?.(snapRetry, clock);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /大额砸盘/);
    assert.equal(engine.view().history.filter(h => h.kind === 'apx_dump_tx' && h.delivered === 'queued').length, 1, '同轮合批重扫重叠块不得重复落历史');
    const cursorAfterOk = JSON.parse(store.getAlertStates().get('meta:swap_cursor')!.meta!) as { reportedTxs: string[] };
    assert.equal(cursorAfterOk.reportedTxs.includes(dumpTxHash), true, '补发成功后必须持久化去重 txHash');

    // 下轮不再重复发
    clock += 30_000;
    engine.evaluateSnapshot(makeSnapshot({ at: clock, cappedCr: 0.96, cappedCrRoundId: '100', cappedCrUpdatedAt: clock - 60_000 }), clock);
    assert.equal(sent.length, 1);

    // 3) 官方 CR 单轮骤降入队失败时不提交 lastCrRound；恢复后补发并提交新 roundId
    notifyOk = false;
    clock += 30_000;
    engine.evaluateSnapshot(makeSnapshot({
      at: clock,
      cappedCr: 0.90, // 0.96 -> 0.90 (-6.25% >= 2%)
      cappedCrRoundId: '101',
      cappedCrUpdatedAt: clock - 5_000,
    }), clock);
    const lastRoundAfterFail = JSON.parse(store.getAlertStates().get('meta:last_cr_round')!.meta!) as { roundId: string; cr: number };
    assert.equal(lastRoundAfterFail.roundId, '100', 'CR 骤降告警入队失败时不得推进 lastCrRound');

    notifyOk = true;
    clock += 5_000;
    engine.evaluateSnapshot(makeSnapshot({
      at: clock,
      cappedCr: 0.90,
      cappedCrRoundId: '101',
      cappedCrUpdatedAt: clock - 5_000,
    }), clock);
    assert.ok(sent.some(m => m.includes('官方 CR 单轮骤降')), '队列恢复后必须补发 CR 单轮骤降告警');
    const lastRoundAfterOk = JSON.parse(store.getAlertStates().get('meta:last_cr_round')!.meta!) as { roundId: string; cr: number };
    assert.equal(lastRoundAfterOk.roundId, '101');
    const sentBeforeDupCheck = sent.length;
    clock += 30_000;
    engine.evaluateSnapshot(makeSnapshot({
      at: clock,
      cappedCr: 0.90,
      cappedCrRoundId: '101',
      cappedCrUpdatedAt: clock - 5_000,
    }), clock);
    assert.equal(sent.length, sentBeforeDupCheck, '提交 lastCrRound 后不得重复告警');

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
