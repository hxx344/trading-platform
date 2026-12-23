// 除息套利页（#/exdiv-arb，docs/exdiv-arb.md）本地替身预览：零外网、零真实密钥，预置路径 A/B/C 实时行情与双腿模拟执行。
//   pnpm build:web; node scripts/dev-exdiv-arb.ts [--port 4742]
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import type { BitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/types.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import { runExecutor } from '../src/runtime.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4742' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-exdiv-arb-'));

const BN_PRICES: Record<string, { mid: number; indexPrice?: number; funding: number; vol: number; step: string; tick: string }> = {
  SOXSUSDT: { mid: 52.08, funding: 0.0001, vol: 1_850_000_000, step: '0.1', tick: '0.01' },
  SOXLUSDT: { mid: 32.9, funding: 0.0001, vol: 6_180_000_000, step: '0.1', tick: '0.01' },
  SQQQUSDT: { mid: 47.82, funding: -0.00015, vol: 146_000_000, step: '0.01', tick: '0.01' },
  TQQQUSDT: { mid: 45.98, funding: 0.0001, vol: 319_000_000, step: '0.01', tick: '0.01' },
  TMFUSDT: { mid: 29.83, funding: 0.00005, vol: 22_000_000, step: '0.01', tick: '0.01' },
  TBTUSDT: { mid: 38.15, funding: -0.0001, vol: 18_000_000, step: '0.01', tick: '0.01' },
  NVDUSDT: { mid: 6.21, funding: -0.00054, vol: 95_000_000, step: '0.1', tick: '0.001' },
  NVDLUSDT: { mid: 9.63, funding: 0, vol: 210_000_000, step: '0.1', tick: '0.01' },
  KORUUSDT: { mid: 5.80, indexPrice: 5.84, funding: 0.00003, vol: 42_000_000, step: '0.1', tick: '0.001' },
  TSLLUSDT: { mid: 14.20, funding: 0.0001, vol: 48_000_000, step: '0.01', tick: '0.01' },
  TSLAUSDT: { mid: 370, funding: 0.0001, vol: 350_000_000, step: '0.01', tick: '0.01' },
  BITOUSDT: { mid: 10.24, funding: 0.0001, vol: 10_000_000, step: '0.01', tick: '0.01' },
  BTCUSDT: { mid: 80_000, funding: 0.0001, vol: 2_000_000_000, step: '0.001', tick: '0.1' },
  URNMUSDT: { mid: 36.76, funding: 0.0001, vol: 12_000_000, step: '0.01', tick: '0.01' },
  EWZUSDT: { mid: 30.43, funding: 0.0001, vol: 45_000_000, step: '0.1', tick: '0.01' },
  EWYUSDT: { mid: 120.80, indexPrice: 120.78, funding: 0, vol: 225_000_000, step: '0.01', tick: '0.01' },
  EWJUSDT: { mid: 88.13, funding: 0.0001, vol: 38_000_000, step: '0.01', tick: '0.01' },
  EWTUSDT: { mid: 84.07, funding: 0.0001, vol: 29_000_000, step: '0.01', tick: '0.01' },
  XLEUSDT: { mid: 62.3, funding: 0.0001, vol: 84_000_000, step: '0.01', tick: '0.01' },
  TZAUSDT: { mid: 52.22, funding: 0.00005, vol: 32_000_000, step: '0.1', tick: '0.01' },
  IWMUSDT: { mid: 266.61, funding: 0.0001, vol: 180_000_000, step: '0.01', tick: '0.01' },
  MUUUSDT: { mid: 13.2, funding: -0.0008, vol: 65_000_000, step: '0.01', tick: '0.01' },
  MUUSDT: { mid: 739.96, funding: 0.0001, vol: 420_000_000, step: '0.01', tick: '0.01' },
};

const HL_XYZ_COINS = [
  { coin: 'xyz:URNM', mid: 36.72, funding: 0.000012, vol: 6_500_000, oi: 2_800_000, szDecimals: 2 },
  { coin: 'xyz:EWZ', mid: 30.4, funding: 0.00001, vol: 9_200_000, oi: 4_100_000, szDecimals: 2 },
  { coin: 'xyz:EWY', mid: 120.76, funding: 0.000012, vol: 38_000_000, oi: 21_200_000, szDecimals: 2 },
  { coin: 'xyz:EWJ', mid: 88.08, funding: 0.00001, vol: 8_400_000, oi: 5_400_000, szDecimals: 2 },
  { coin: 'xyz:EWT', mid: 84.02, funding: 0.00001, vol: 4_200_000, oi: 2_100_000, szDecimals: 2 },
  { coin: 'xyz:XLE', mid: 62.26, funding: 0.000012, vol: 14_000_000, oi: 6_900_000, szDecimals: 2 },
];

const SAMPLE_KORU_CSV = [
  'Account,KORU',
  'Fund Name,Direxion Daily South Korea Bull 3X Shares',
  'Shares Outstanding:119148482',
  '',
  'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
  '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,4820000,120.80,582256000.00,,85.08',
  '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,2410000,120.80,291128000.00,,42.54',
  '12/16/2026,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,3122750,120.80,377228200.00,464286772,55.12',
  '12/16/2026,KORU,CASH,US DOLLAR,307100000,1.00,307100000.00,,44.88',
].join('\n');

function makeDepth(mid: number) {
  const bids: [string, string][] = [];
  const asks: [string, string][] = [];
  for (let i = 0; i < 8; i++) {
    const bp = mid * (1 - 0.0002 * (i + 1));
    const ap = mid * (1 + 0.0002 * (i + 1));
    bids.push([bp.toFixed(4), (50_000 / bp).toFixed(2)]);
    asks.push([ap.toFixed(4), (50_000 / ap).toFixed(2)]);
  }
  return { bids, asks };
}

// 离线替身模拟的 Binance 实盘持仓与可用保证金（与下方预置 live KORU/EWY 样本持仓一致）
const mockPositions = new Map<string, number>([
  ['KORUUSDT', -1000],
  ['EWYUSDT', 135],
]);
let mockAvailableBalance = 25_000;
let mockOrderSeq = 10_000;
const mockOrders = new Map<string, Record<string, unknown>>();

// Bitget 50× 四腿 + 海力士保证金护盾离线替身状态（供浏览器 1280/390 验收）
function createDevBitgetKoruEngine(): BitgetKoruEngine {
  let updatedAt = Date.now();
  let config: Record<string, unknown> = {
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    lagDropPct: 5.0,
    minBitgetLagBufferPct: 7.5,
    poolFaultPolicy: 'pause_all',
    totalCapitalUsd: 60_000,
    defaultSliceUsd: 10_000,
    maxSlippageBps: 25,
    maxChaseAttempts: 3,
    chaseWaitMs: 3_000,
    sliceIntervalSec: 5,
    maxSpreadBps: 25,
    maxBookAgeMs: 5_000,
    fees: {
      bitgetMakerBps: 2,
      bitgetTakerBps: 6,
      binanceMakerBps: 0,
      binanceTakerBps: 5,
      okxMakerBps: 2,
      okxTakerBps: 5,
    },
    caps: {
      bitgetPerContractUsd: 200_000,
      binanceHynixPerContractUsd: 200_000,
      binanceKoruUsd: 250_000,
      okxHynixPerContractUsd: 200_000,
      okxKoruMaxShares: 50_000,
    },
    dividendTerms: {
      confirmed: false,
      termsRevision: 1,
      termsHash: 'bgk-terms-dev-r1',
      snapshotAt: '2026-12-28 05:00 UTC+8',
      basis: 'estimated',
      expectedDividendPct: 9.85,
      inQueue: true,
      reduceOnlyWindow: false,
      note: '请核实 Bitget 公告队列与结算时间后勾选确认',
    },
    fundingTrapThresholdBps: -15,
    warnCounterDivergencePct: 3.0,
  };
  let accounts: {
    bitget: Record<string, unknown> | null;
    binance: Record<string, unknown> | null;
    okx: Record<string, unknown>[];
  } = {
    bitget: {
      accountId: 'bg-main',
      source: 'dedicated',
      label: 'Bitget 经典主号',
      uidMasked: '7710…4421',
      apiKeyMasked: 'bgk_…9a2f',
      enabled: true,
      posMode: 'one_way_mode',
      marginMode: 'cross',
      equityUsd: 24_000,
      availableUsd: 19_200,
      status: 'ready',
      attention: false,
    },
    binance: {
      accountId: 'bn-oil',
      source: 'oil',
      label: '主服务托管 Binance',
      uidMasked: '3308…8812',
      apiKeyMasked: 'bnk_…4c10',
      accountType: 'standard',
      enabled: true,
      equityUsd: 36_000,
      availableUsd: 28_500,
      status: 'ready',
      attention: false,
      externalPositions: [{ symbol: 'KORUUSDT', side: 'short', qty: '1000', source: 'CrossEx/exdiv-arb' }],
    },
    okx: [
      {
        accountId: 'okx-sub-1',
        source: 'dedicated',
        label: 'OKX 子号 A（甜点档）',
        uidMasked: '9001…0201',
        apiKeyMasked: 'okx_…7d11',
        enabled: true,
        posMode: 'net_mode',
        marginMode: 'cross',
        equityUsd: 20_000,
        availableUsd: 17_100,
        koruUsedShares: 0,
        koruCapShares: 50_000,
        hynixUsedUsd: 0,
        hynixCapUsd: 200_000,
        status: 'ready',
        attention: false,
      },
      {
        accountId: 'okx-sub-2',
        source: 'dedicated',
        label: 'OKX 子号 B（备用）',
        uidMasked: '9001…0202',
        apiKeyMasked: 'okx_…8e22',
        enabled: true,
        posMode: 'net_mode',
        marginMode: 'cross',
        equityUsd: 16_000,
        availableUsd: 16_000,
        koruUsedShares: 0,
        koruCapShares: 50_000,
        hynixUsedUsd: 0,
        hynixCapUsd: 200_000,
        status: 'ready',
        attention: false,
      },
    ],
  };
  const recentJobs: Record<string, unknown>[] = [];
  const receipts = new Map<string, Record<string, unknown>>();
  const logRoute = (action: string, detail = '') => {
    process.stdout.write(`[dev-bitget-koru] ${action}${detail ? ` ${detail}` : ''}\n`);
  };

  const buildLegs = () => [
    { venue: 'bitget', symbol: 'KORUUSDT', bid: '5.801', ask: '5.804', markPrice: '5.803', indexPrice: '5.840', spreadBps: 5.17, fundingRateBps: -22.5, fundingIntervalHours: 8, maxLeverage: 50, imrPct: 2.0, mmrPct: 1.0, tierSource: 'fallback', bookAgeMs: 240 },
    { venue: 'bitget', symbol: 'SKHYNIXUSDT', bid: '142.10', ask: '142.18', markPrice: '142.14', indexPrice: '142.15', spreadBps: 5.63, fundingRateBps: 1.0, fundingIntervalHours: 8, maxLeverage: 75, imrPct: 1.333, mmrPct: 0.667, tierSource: 'fallback', bookAgeMs: 260 },
    { venue: 'bitget', symbol: 'SKHYUSDT', bid: '142.08', ask: '142.16', markPrice: '142.12', indexPrice: '142.15', spreadBps: 5.63, fundingRateBps: 1.0, fundingIntervalHours: 8, maxLeverage: 75, imrPct: 1.333, mmrPct: 0.667, tierSource: 'fallback', bookAgeMs: 280 },
    { venue: 'binance', symbol: 'KORUUSDT', bid: '5.798', ask: '5.802', markPrice: '5.800', indexPrice: '5.840', spreadBps: 6.90, fundingRateBps: -18.0, fundingIntervalHours: 8, maxLeverage: 25, imrPct: 4.0, mmrPct: 2.0, tierSource: 'fallback', bookAgeMs: 190 },
    { venue: 'binance', symbol: 'SKHYNIXUSDT', bid: '142.11', ask: '142.19', markPrice: '142.15', indexPrice: '142.15', spreadBps: 5.63, fundingRateBps: 1.0, fundingIntervalHours: 8, maxLeverage: 40, imrPct: 2.5, mmrPct: 1.25, tierSource: 'fallback', bookAgeMs: 210 },
    { venue: 'binance', symbol: 'SKHYUSDT', bid: '142.09', ask: '142.17', markPrice: '142.13', indexPrice: '142.15', spreadBps: 5.63, fundingRateBps: 1.0, fundingIntervalHours: 8, maxLeverage: 40, imrPct: 2.5, mmrPct: 1.25, tierSource: 'fallback', bookAgeMs: 220 },
    { venue: 'okx', symbol: 'KORU-USDT-SWAP', bid: '5.799', ask: '5.803', markPrice: '5.801', indexPrice: '5.840', spreadBps: 6.89, fundingRateBps: -16.5, fundingIntervalHours: 8, maxLeverage: 20, imrPct: 5.0, mmrPct: 2.5, tierSource: 'fallback', bookAgeMs: 230 },
    { venue: 'okx', symbol: 'SKHYNIX-USDT-SWAP', bid: '142.12', ask: '142.20', markPrice: '142.16', indexPrice: '142.15', spreadBps: 5.63, fundingRateBps: 1.0, fundingIntervalHours: 8, maxLeverage: 40, imrPct: 2.5, mmrPct: 1.25, tierSource: 'fallback', bookAgeMs: 250 },
    { venue: 'okx', symbol: 'SKHY-USDT-SWAP', bid: '142.10', ask: '142.18', markPrice: '142.14', indexPrice: '142.15', spreadBps: 5.63, fundingRateBps: 1.0, fundingIntervalHours: 8, maxLeverage: 40, imrPct: 2.5, mmrPct: 1.25, tierSource: 'fallback', bookAgeMs: 255 },
  ];

  const buildCapitalPlan = () => {
    const total = Number(config.totalCapitalUsd) || 60_000;
    const counterVenue = String(config.counterVenue) as 'binance' | 'okx';
    const hynixRatio = Number(config.hynixRatio) || 1.5;
    const recommendedBitgetPct = 40;
    const recommendedCounterPct = 60;
    const recommendedBitgetUsd = Number((total * 0.4).toFixed(2));
    const recommendedCounterUsd = Number((total * 0.6).toFixed(2));
    const safeMaxKoruUsd = Number((recommendedBitgetUsd * 5.2).toFixed(2));
    const safeMaxKoruShares = Number((safeMaxKoruUsd / 5.802).toFixed(2));
    return {
      totalCapitalUsd: total,
      counterVenue,
      hynixRatio,
      hynixSplitMode: config.hynixSplitMode,
      recommendedBitgetUsd,
      recommendedCounterUsd,
      recommendedBitgetPct,
      recommendedCounterPct,
      safeMaxKoruUsd,
      safeMaxKoruShares,
      bindingConstraint: 'bitget_lag_buffer_7.5%',
      legsBreakdown: [
        { venue: 'bitget', symbol: 'KORUUSDT', side: 'long', notionalUsd: safeMaxKoruUsd, shares: safeMaxKoruShares, imUsd: Number((safeMaxKoruUsd * 0.02).toFixed(2)), mmUsd: Number((safeMaxKoruUsd * 0.01).toFixed(2)), leverage: 50 },
        { venue: 'bitget', symbol: 'SKHYNIXUSDT', side: 'short', notionalUsd: Number((safeMaxKoruUsd * hynixRatio * 0.5).toFixed(2)), shares: Number(((safeMaxKoruUsd * hynixRatio * 0.5) / 142.14).toFixed(2)), imUsd: Number((safeMaxKoruUsd * hynixRatio * 0.5 * 0.01333).toFixed(2)), mmUsd: Number((safeMaxKoruUsd * hynixRatio * 0.5 * 0.00667).toFixed(2)), leverage: 75 },
        { venue: 'bitget', symbol: 'SKHYUSDT', side: 'short', notionalUsd: Number((safeMaxKoruUsd * hynixRatio * 0.5).toFixed(2)), shares: Number(((safeMaxKoruUsd * hynixRatio * 0.5) / 142.12).toFixed(2)), imUsd: Number((safeMaxKoruUsd * hynixRatio * 0.5 * 0.01333).toFixed(2)), mmUsd: Number((safeMaxKoruUsd * hynixRatio * 0.5 * 0.00667).toFixed(2)), leverage: 75 },
        { venue: counterVenue, symbol: counterVenue === 'okx' ? 'KORU-USDT-SWAP' : 'KORUUSDT', side: 'short', notionalUsd: safeMaxKoruUsd, shares: safeMaxKoruShares, imUsd: Number((safeMaxKoruUsd * (counterVenue === 'okx' ? 0.05 : 0.04)).toFixed(2)), mmUsd: Number((safeMaxKoruUsd * (counterVenue === 'okx' ? 0.025 : 0.02)).toFixed(2)), leverage: counterVenue === 'okx' ? 20 : 25 },
      ],
      roundTripMakerFeeUsd: Number((safeMaxKoruUsd * 0.0018).toFixed(2)),
      roundTripMakerTakerFeeUsd: Number((safeMaxKoruUsd * 0.0036).toFixed(2)),
      roundTripTakerFeeUsd: Number((safeMaxKoruUsd * 0.0065).toFixed(2)),
      expectedGrossDividendUsd: Number((safeMaxKoruUsd * 0.0985).toFixed(2)),
      expectedFundingDragUsd: Number((safeMaxKoruUsd * 0.0042).toFixed(2)),
      expectedBasisCostUsd: Number((safeMaxKoruUsd * 0.0011).toFixed(2)),
      expectedNetPnlUsd: Number((safeMaxKoruUsd * 0.0914).toFixed(2)),
      expectedNetRoiPct: 9.14,
      expectedNetRoiOnCapitalPct: Number(((safeMaxKoruUsd * 0.0914 / total) * 100).toFixed(2)),
    };
  };

  const buildRisk = () => {
    const terms = config.dividendTerms as { confirmed?: boolean; reduceOnlyWindow?: boolean };
    const gateBlockers: string[] = [];
    if (!terms.confirmed) gateBlockers.push('Bitget 派息队列与结算条款尚未确认');
    if (terms.reduceOnlyWindow) gateBlockers.push('当前处于 reduce-only 窗口，禁止新开仓');
    return {
      bitgetEquityUsd: 24_000,
      bitgetImUsd: 6_200,
      bitgetMmUsd: 3_100,
      bitgetKoruNotionalUsd: 124_800,
      bitgetLagDropPct: Number(config.lagDropPct) || 5.0,
      preShockBufferPct: 16.75,
      postShockBufferPct: 11.75,
      minBitgetLagBufferPct: Number(config.minBitgetLagBufferPct) || 7.5,
      lagGuardStatus: 'ok',
      lagGuardReason: '扣减 -5% 滞后切价冲击后剩余缓冲 11.75%，高于护栏下限',
      counterEquityUsd: 36_000,
      counterImUsd: 9_680,
      counterMmUsd: 4_840,
      counterKoruNotionalUsd: 124_800,
      tolerableBitgetDivergencePct: 16.75,
      tolerableCounterDivergencePct: 24.97,
      externalPositionsDetected: [
        { venue: 'binance', uidMasked: '3308…8812', symbol: 'KORUUSDT', side: 'short', qty: '1000', notionalUsd: 5_800, source: 'CrossEx/exdiv-arb（外部存量，计入档位但不误平）' },
      ],
      gateBlockers,
    };
  };

  const stateView = () => ({
    version: 1 as const,
    updatedAt,
    degradedReason: null,
    config,
    market: {
      refreshedAt: updatedAt,
      stale: false,
      koruDiscountRealizedPct: 1.42,
      fundingTrap: {
        active: true,
        severity: 'warn',
        message: '除息前冬令时 08:00 UTC+8 检测到 KORU 负资金费（-22.5 bps/8h），请注意持仓过结算窗拖累',
        worstFundingRateBps: -22.5,
      },
      legs: buildLegs(),
      errors: [],
    },
    accounts,
    risk: buildRisk(),
    exposure: {
      koruBitgetLongShares: '0',
      koruCounterShortShares: '0',
      koruNetShares: '0',
      skhynixBitgetShortShares: '0',
      skhynixCounterLongShares: '0',
      skhynixNetShares: '0',
      skhyBitgetShortShares: '0',
      skhyCounterLongShares: '0',
      skhyNetShares: '0',
      totalNotionalDriftUsd: 0,
      balanced: true,
    },
    capitalPlan: buildCapitalPlan(),
    activeJob: null,
    recentJobs,
    ledgerBlocked: false,
    ledgerBlockedReason: null,
    blockedUids: [],
    attentionAccounts: [],
    tokenHolderUid: null,
  });

  const makePreview = (action: 'open' | 'close' | 'rebalance' | 'repair', input: Record<string, unknown>) => {
    logRoute(`preview/${action}`, JSON.stringify(input).slice(0, 120));
    const terms = config.dividendTerms as { confirmed?: boolean; termsHash?: string };
    const totalKoruUsd = Number(input.koruNotionalUsd ?? input.notionalUsd ?? 10_000) || 10_000;
    const totalKoruShares = Number((totalKoruUsd / 5.802).toFixed(2));
    const blockers = action === 'open' && !terms.confirmed ? ['请先确认 Bitget 派息队列与结算条款'] : [];
    return {
      ok: blockers.length === 0,
      action,
      requestDigest: `dev-${action}-${Date.now().toString(16)}`,
      legs: [
        { venue: 'bitget', symbol: 'KORUUSDT', side: action === 'close' ? 'sell' : 'buy', orderType: 'post_only', reduceOnly: action === 'close', notionalUsd: totalKoruUsd, qty: String(totalKoruShares) },
        { venue: String(config.counterVenue), symbol: config.counterVenue === 'okx' ? 'KORU-USDT-SWAP' : 'KORUUSDT', side: action === 'close' ? 'buy' : 'sell', orderType: 'post_only', reduceOnly: action === 'close', notionalUsd: totalKoruUsd, qty: String(totalKoruShares) },
      ],
      totalKoruUsd,
      totalKoruShares,
      totalHynixUsd: Number((totalKoruUsd * Number(config.hynixRatio || 1.5)).toFixed(2)),
      estimatedFeeUsd: Number((totalKoruUsd * 0.0018).toFixed(2)),
      projectedRisk: buildRisk(),
      warnings: action === 'open' ? ['离线替身预览，未连接真实交易所'] : [],
      blockers,
      l084Exempt: action === 'close' || action === 'repair',
      requiresTermsHash: terms.termsHash ?? 'bgk-terms-dev-r1',
      generatedAt: Date.now(),
    };
  };

  const recordMutation = (op: string, input: Record<string, unknown>, context?: { requestId?: string }) => {
    const requestId = context?.requestId ?? String(input.requestId ?? `dev-${Date.now()}`);
    logRoute(op, `requestId=${requestId}`);
    updatedAt = Date.now();
    const result = { ok: true, operation: op, requestId, state: stateView() };
    receipts.set(`${op}:${requestId}`, {
      operation: op,
      state: 'accepted',
      acceptedAt: updatedAt,
      referenceKind: 'dev-bitget-koru',
      referenceId: requestId,
      responseJson: JSON.stringify({ ok: true, operation: op, requestId }),
    });
    return result;
  };

  return {
    stateView: () => {
      logRoute('state');
      return stateView();
    },
    refreshMarket: async (opts?: { force?: boolean; signal?: AbortSignal }) => {
      logRoute('refresh', `force=${Boolean(opts?.force)}`);
      updatedAt = Date.now();
      return stateView();
    },
    tickAuto: async () => undefined,
    saveConfig: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      const next = (input.config && typeof input.config === 'object' ? input.config : input) as Record<string, unknown>;
      const prevTerms = config.dividendTerms as Record<string, unknown>;
      const nextTerms = next.dividendTerms && typeof next.dividendTerms === 'object'
        ? { ...prevTerms, ...(next.dividendTerms as Record<string, unknown>) }
        : prevTerms;
      config = { ...config, ...next, dividendTerms: nextTerms };
      return recordMutation('bg-config', input, ctx);
    },
    configureBitgetAccount: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      accounts = {
        ...accounts,
        bitget: { ...(accounts.bitget ?? {}), label: input.label ?? 'Bitget 经典主号', enabled: input.enabled ?? true },
      };
      return recordMutation('bg-account-bitget', input, ctx);
    },
    configureBinanceAccount: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      accounts = {
        ...accounts,
        binance: { ...(accounts.binance ?? {}), label: input.label ?? 'Binance 对手号', enabled: input.enabled ?? true },
      };
      return recordMutation('bg-account-binance', input, ctx);
    },
    addOkxAccount: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      const id = `okx-sub-${accounts.okx.length + 1}`;
      accounts = {
        ...accounts,
        okx: [...accounts.okx, { accountId: id, source: 'dedicated', label: input.label ?? id, uidMasked: '9001…9999', apiKeyMasked: 'okx_…new1', enabled: true, posMode: 'net_mode', marginMode: 'cross', equityUsd: 10_000, availableUsd: 10_000, koruUsedShares: 0, koruCapShares: 50_000, hynixUsedUsd: 0, hynixCapUsd: 200_000, status: 'ready', attention: false }],
      };
      return recordMutation('bg-okx-add', input, ctx);
    },
    rotateOkxAccountCredentials: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-okx-cred', input, ctx),
    updateOkxAccount: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-okx-update', input, ctx),
    removeOkxAccount: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      const id = String(input.accountId ?? '');
      accounts = { ...accounts, okx: accounts.okx.filter(a => a.accountId !== id) };
      return recordMutation('bg-okx-remove', input, ctx);
    },
    previewOpen: async (input: Record<string, unknown>) => makePreview('open', input),
    previewClose: async (input: Record<string, unknown>) => makePreview('close', input),
    previewRebalance: async (input: Record<string, unknown>) => makePreview('rebalance', input),
    previewRepair: async (input: Record<string, unknown>) => makePreview('repair', input),
    executeOpen: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      recentJobs.unshift({ id: `bgj-${Date.now().toString(16)}`, action: 'open', status: 'completed', createdAt: Date.now() });
      return recordMutation('bg-open', input, ctx);
    },
    executeClose: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => {
      recentJobs.unshift({ id: `bgj-${Date.now().toString(16)}`, action: 'close', status: 'completed', createdAt: Date.now() });
      return recordMutation('bg-close', input, ctx);
    },
    executeRebalance: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-rebalance', input, ctx),
    executeRepair: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-repair', input, ctx),
    stopJob: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-stop', input, ctx),
    reconcile: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-reconcile', input, ctx),
    handoff: async (input: Record<string, unknown>, ctx?: { requestId?: string }) => recordMutation('bg-handoff', input, ctx),
    tradeRequest: async (op: string, requestId: string) => receipts.get(`${op}:${requestId}`) ?? null,
    l205Claims: () => [],
    usesOilBinance: () => true,
    usesOilOkx: () => false,
    beginStop: () => undefined,
    settled: async () => undefined,
    close: () => undefined,
  } as unknown as BitgetKoruEngine;
}

const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const parsedUrl = new URL(url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  if (parsedUrl.pathname.startsWith('/api/v5/')) {
    return json({ code: '50000', msg: `Offline stub does not proxy OKX path: ${parsedUrl.pathname}`, data: [] }, 404);
  }

  if (parsedUrl.pathname === '/api/v3/account') {
    return json({ uid: 1000001 });
  }
  if (parsedUrl.pathname === '/fapi/v1/time') {
    return json({ serverTime: Date.now() });
  }
  if (parsedUrl.pathname === '/fapi/v1/accountConfig') {
    return json({ dualSidePosition: false });
  }
  if (parsedUrl.pathname === '/fapi/v3/account') {
    return json({
      totalMarginBalance: '50000',
      availableBalance: String(mockAvailableBalance),
      totalWalletBalance: '50000',
      totalUnrealizedProfit: '0',
      totalInitialMargin: '2500',
      totalMaintMargin: '250',
      multiAssetsMargin: false,
      assets: [],
    });
  }
  if (parsedUrl.pathname === '/fapi/v1/openOrders' || parsedUrl.pathname === '/fapi/v1/openAlgoOrders') {
    return json([]);
  }
  if (parsedUrl.pathname === '/fapi/v3/positionRisk') {
    const reqSym = parsedUrl.searchParams.get('symbol');
    const symbols = reqSym ? [reqSym] : [...mockPositions.keys()];
    return json(symbols.map(sym => {
      const qty = mockPositions.get(sym) ?? 0;
      const mid = BN_PRICES[sym]?.mid ?? 10;
      return {
        symbol: sym,
        marginAsset: 'USDT',
        positionSide: 'BOTH',
        positionAmt: String(qty),
        entryPrice: String(mid),
        markPrice: String(mid),
        unRealizedProfit: '0',
        leverage: '5',
        liquidationPrice: '0',
        updateTime: Date.now(),
      };
    }));
  }
  if (parsedUrl.pathname === '/fapi/v1/order') {
    if (method === 'POST') {
      const sym = parsedUrl.searchParams.get('symbol') ?? 'EWYUSDT';
      const side = parsedUrl.searchParams.get('side') ?? 'BUY';
      const qty = parsedUrl.searchParams.get('quantity') ?? '0';
      const price = parsedUrl.searchParams.get('price') ?? String(BN_PRICES[sym]?.mid ?? 10);
      const clientOrderId = parsedUrl.searchParams.get('newClientOrderId') ?? `dev-${++mockOrderSeq}`;
      const reduceOnly = parsedUrl.searchParams.get('reduceOnly') === 'true';
      const fillPrice = String(BN_PRICES[sym]?.mid ?? Number(price));
      const delta = side === 'BUY' ? Number(qty) : -Number(qty);
      mockPositions.set(sym, Number(((mockPositions.get(sym) ?? 0) + delta).toFixed(4)));
      const report = {
        orderId: ++mockOrderSeq,
        clientOrderId,
        symbol: sym,
        side,
        type: 'LIMIT',
        timeInForce: parsedUrl.searchParams.get('timeInForce') ?? 'IOC',
        price,
        origQty: qty,
        executedQty: qty,
        avgPrice: fillPrice,
        positionSide: 'BOTH',
        reduceOnly,
        status: 'FILLED',
        updateTime: Date.now(),
      };
      mockOrders.set(`${sym}:${clientOrderId}`, report);
      return json(report);
    }
    const sym = parsedUrl.searchParams.get('symbol') ?? '';
    const cid = parsedUrl.searchParams.get('origClientOrderId') ?? '';
    const found = mockOrders.get(`${sym}:${cid}`);
    return found ? json(found) : json({ code: -2013, msg: 'Order does not exist.' }, 400);
  }
  if (url.includes('/fapi/v1/exchangeInfo')) {
    return json({
      symbols: Object.entries(BN_PRICES).map(([symbol, info]) => ({
        symbol,
        baseAsset: symbol.slice(0, -4),
        status: 'TRADING',
        contractType: 'TRADIFI_PERPETUAL',
        underlyingType: 'EQUITY',
        underlyingSubType: ['ETF'],
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        deliveryDate: 4133404800000,
        orderTypes: ['LIMIT', 'MARKET'],
        timeInForce: ['GTC', 'IOC', 'GTX'],
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: info.tick },
          { filterType: 'LOT_SIZE', stepSize: info.step, minQty: info.step, maxQty: '1000000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: info.step, minQty: info.step, maxQty: '1000000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })),
    });
  }
  if (url.includes('/fapi/v1/fundingInfo')) return json([]);
  if (url.includes('/fapi/v1/depth')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10 };
    return json(makeDepth(info.mid));
  }
  if (url.includes('/fapi/v1/premiumIndex')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10, funding: 0.0001 };
    return json({
      symbol: sym,
      markPrice: String(info.mid),
      indexPrice: String(info.indexPrice ?? info.mid),
      lastFundingRate: String(info.funding),
      nextFundingTime: Date.now() + 3_600_000,
    });
  }
  if (url.includes('direxion.com/holdings/KORU.csv')) {
    return new Response(SAMPLE_KORU_CSV, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
  }
  if (url.includes('/fapi/v1/ticker/24hr')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10, vol: 20_000_000 };
    return json({ symbol: sym, lastPrice: String(info.mid), quoteVolume: String(info.vol) });
  }
  if (url.includes('api.hyperliquid.xyz/info')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; coin?: string };
    if (body.type === 'perpDexs') return json([null, { name: 'xyz' }]);
    if (body.type === 'metaAndAssetCtxs') {
      return json([
        { universe: HL_XYZ_COINS.map(c => ({ name: c.coin, szDecimals: c.szDecimals })) },
        HL_XYZ_COINS.map(c => ({
          markPx: String(c.mid),
          midPx: String(c.mid),
          funding: String(c.funding),
          dayNtlVlm: String(c.vol),
          openInterest: String(c.oi / c.mid),
        })),
      ]);
    }
    if (body.type === 'l2Book') {
      const found = HL_XYZ_COINS.find(c => c.coin === body.coin) ?? HL_XYZ_COINS[0]!;
      const d = makeDepth(found.mid);
      return json({
        levels: [
          d.bids.map(([px, sz]) => ({ px, sz })),
          d.asks.map(([px, sz]) => ({ px, sz })),
        ],
      });
    }
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
// 预置一笔 live KORU/EWY 样例持仓（与 mockPositions 及 demo-oil-bn 账户键保持一致），方便离线浏览器直接验收 EWY 单腿调仓预览与配置
{
  const seedStore = openExDivStore(dir);
  const now = Date.now();
  const demoBnKey = createHash('sha256')
    .update(JSON.stringify(['oil', 'demo-oil-bn', 'standard', 'mainnet', 'demo-oil-api-key-123456']))
    .digest('hex')
    .slice(0, 32);
  seedStore.saveAccountKey('binance', demoBnKey);
  seedStore.upsertPosition({
    id: 'exp-deadbeef0001',
    revision: 1,
    eventId: 'seed-a-koru-ewy-2026-12-29',
    eventName: 'KORU 3x 多韩国 / EWY 对冲',
    path: 'A',
    mode: 'live',
    status: 'open',
    leg1Venue: 'binance',
    leg1Symbol: 'KORUUSDT',
    leg1Side: 'short',
    leg1Qty: '1000',
    leg1EntryPrice: 5.8,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Side: 'long',
    leg2Qty: '135',
    leg2EntryPrice: 120.8,
    leg2ClosePrice: null,
    notionalLeg1Usd: 5840,
    initialLeg2NotionalUsd: 17520,
    mergedSlices: 1,
    estimatedPnlUsd: 320,
    realizedPnlUsd: null,
    attentionReason: null,
    openedAt: now - 3_600_000,
    closedAt: null,
    updatedAt: now - 3_600_000,
  });
  seedStore.close();
}

const exdivArb = openExDivArb({
  dataDir: dir,
  oilBinanceBinding: { venue: 'binance', environment: 'mainnet', accountId: 'demo-oil-bn', accountMode: 'standard', credentialVersion: 1 },
  oilBinanceCredentials: { apiKey: 'demo-oil-api-key-123456', apiSecret: 'demo-oil-api-secret-123456' },
  assertWriter: executor.assertWriter,
  fetchImpl: fakeFetch,
  checkRemoteBinanceL205: false,
  intervalMs: 60_000,
  bitgetKoruIntervalMs: 15_000,
});
if (!exdivArb.engine) throw new Error(`除息套利本地预览初始化失败：${exdivArb.degradedReason ?? 'unknown'}`);
const engine = exdivArb.engine;
const devBitgetKoru = createDevBitgetKoruEngine();

// 初始化切换到 live 模式并预拉一次离线替身行情与 KORU.csv 快照，方便浏览器直接验收 EWY 实盘调仓与 Bitget 50× 四腿面板
const initCtrl = new AbortController();
await engine.refreshQuotes(initCtrl.signal);
await engine.refreshKoruHoldings(initCtrl.signal);
await devBitgetKoru.refreshMarket({ force: true, signal: initCtrl.signal });
engine.saveSettings({
  expectedRevision: 1,
  settings: { mode: 'live' },
}, 'dev-init-settings-0000-000000000001', 'dev-bootstrap');

const runtime = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: [],
  tradeRequests: { 'exdiv-arb': exdivArbTradeRequests(engine, devBitgetKoru) },
  ...demoHttp(executor, {
    modules: [exdivArbHttp(engine, exdivArb.degradedReason, devBitgetKoru, null)],
    flags: { exdivArb: true },
  }),
  startedMessage: `除息套利本地预览（替身后端）已启动，数据目录 ${dir}`,
  background: ctx => [exdivArb.loop(ctx)],
});

let loginUrl = '';
for (let i = 0; i < 100 && !loginUrl; i++) {
  try { loginUrl = readFileSync(join(dir, 'access-url'), 'utf8').trim().split(/\r?\n/).at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(`除息套利本地预览已启动：\n  登录链接：${loginUrl}\n  页面地址：http://127.0.0.1:${port}/#/exdiv-arb\n  Bitget 50× 四腿：http://127.0.0.1:${port}/#/exdiv-arb/bitget-koru\n`);

const stop = async () => {
  await exdivArb.drain().catch(() => undefined);
  await runtime.shutdown('signal');
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
