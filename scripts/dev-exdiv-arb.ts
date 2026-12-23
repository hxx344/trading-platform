// 除息套利页（#/exdiv-arb，docs/exdiv-arb.md）本地替身预览：零外网、零真实密钥，预置路径 A/B/C 实时行情与双腿模拟执行。
//   pnpm build:web; node scripts/dev-exdiv-arb.ts [--port 4742]
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { stressPlan } from '../src/exdiv-arb/bitget-koru/stress.ts';
import { portfolio } from '../src/exdiv-arb/bitget-koru/portfolio.ts';
import { evaluateDividendTermsGate, parseUtc8TimestampMs } from '../src/exdiv-arb/bitget-koru/pricing.ts';
import {
  BitgetKoruError,
  OKX_INST_ID_BY_SYMBOL,
  VERIFIED_FALLBACK_TIERS,
  defaultBitgetKoruConfig,
  formatBitgetKoruClOrdId,
  type BitgetKoruAccountSource,
  type BitgetKoruAccountView,
  type BitgetKoruCapitalPlan,
  type BitgetKoruConfig,
  type BitgetKoruEngine,
  type BitgetKoruJob,
  type BitgetKoruLegQuote,
  type BitgetKoruOpName,
  type BitgetKoruOrderRecord,
  type BitgetKoruPreview,
  type BitgetKoruPreviewLeg,
  type BitgetKoruRiskView,
  type BitgetKoruStateView,
  type BitgetKoruSymbol,
  type BitgetKoruTradeRequestRecord,
  type BitgetKoruVenue,
  type BitgetKoruWriteContext,
  type CounterVenue,
  type DividendTermsConfig,
} from '../src/exdiv-arb/bitget-koru/types.ts';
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

// Bitget 50× 四腿 + 海力士保证金护盾离线替身状态（字段与 src/exdiv-arb/bitget-koru/types.ts 1:1 对齐，供浏览器 1280/390 验收）
type DevBitgetKoruRiskView = BitgetKoruRiskView & { reduceOnlyWindowActive: boolean };
type DevBitgetKoruPreview = BitgetKoruPreview & {
  previewId: string;
  expectedTermsRevision: number;
  expiresAt: number;
  projectedRisk: DevBitgetKoruRiskView;
};
type DevBitgetKoruStateView = Omit<BitgetKoruStateView, 'risk'> & { risk: DevBitgetKoruRiskView };

const DEV_QTY_ZERO = (): Record<BitgetKoruSymbol, string> => ({
  KORUUSDT: '0',
  SKHYNIXUSDT: '0',
  SKHYUSDT: '0',
});

function computeDevTermsHash(terms: DividendTermsConfig): string {
  const payload = JSON.stringify({
    inSettlementQueue: Boolean(terms.inSettlementQueue),
    snapshotTimeUtc8: terms.snapshotTimeUtc8.trim(),
    basis: terms.basis,
    expectedDividendPct: Math.round((Number(terms.expectedDividendPct) || 0) * 10_000) / 10_000,
    reduceOnlyWindowStartUtc8: terms.reduceOnlyWindowStartUtc8.trim(),
    reduceOnlyWindowEndUtc8: terms.reduceOnlyWindowEndUtc8.trim(),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function createDevBitgetKoruEngine(): BitgetKoruEngine {
  let updatedAt = Date.now();
  let config: BitgetKoruConfig = {
    ...defaultBitgetKoruConfig(updatedAt),
    revision: 1,
    defaultSliceUsd: 10_000,
    chaseWaitMs: 3_000,
    sliceIntervalSec: 5,
    maxSpreadBps: 25,
    maxBookAgeMs: 5_000,
    warnCounterDivergencePct: 3.0,
    dividendTerms: {
      confirmed: false,
      inSettlementQueue: true,
      snapshotTimeUtc8: new Date(updatedAt + 86_400_000).toISOString(),
      basis: 'estimated',
      expectedDividendPct: 9.85,
      reduceOnlyWindowStartUtc8: '',
      reduceOnlyWindowEndUtc8: '',
      termsRevision: 1,
      confirmedAt: null,
      confirmedTermsHash: null,
    },
  };
  let accounts: {
    bitget: BitgetKoruAccountView;
    binance: BitgetKoruAccountView;
    okx: BitgetKoruAccountView[];
  } = {
    bitget: {
      accountId: 'bg-main',
      venue: 'bitget',
      source: 'dedicated',
      label: 'Bitget 经典主号',
      enabled: true,
      configured: true,
      uidMasked: '7710…4421',
      apiKeyMasked: 'bgk_…9a2f',
      accountMode: 'cross',
      posMode: 'one-way',
      status: 'ready',
      attentionReason: null,
      equityUsd: 24_000,
      availableUsd: 19_200,
      imUsd: 0,
      mmUsd: 0,
      maxKoruSharesOverride: null,
      maxHynixUsdOverride: null,
      ownedQtyBySymbol: DEV_QTY_ZERO(),
      externalQtyBySymbol: DEV_QTY_ZERO(),
      sharedMainUidGroup: null,
      warnings: [],
      error: null,
      updatedAt,
    },
    binance: {
      accountId: 'bn-oil',
      venue: 'binance',
      source: 'oil',
      label: '主服务托管 Binance',
      enabled: true,
      configured: true,
      uidMasked: '3308…8812',
      apiKeyMasked: 'bnk_…4c10',
      accountMode: 'standard',
      posMode: 'one-way',
      status: 'ready',
      attentionReason: null,
      equityUsd: 36_000,
      availableUsd: 28_500,
      imUsd: 0,
      mmUsd: 0,
      maxKoruSharesOverride: null,
      maxHynixUsdOverride: null,
      ownedQtyBySymbol: DEV_QTY_ZERO(),
      externalQtyBySymbol: { KORUUSDT: '1000', SKHYNIXUSDT: '0', SKHYUSDT: '0' },
      sharedMainUidGroup: null,
      warnings: ['检测到外部存量 KORUUSDT 仓位（CrossEx/exdiv-arb），仅计入档位而不误平'],
      error: null,
      updatedAt,
    },
    okx: [
      {
        accountId: 'okx-sub-1',
        venue: 'okx',
        source: 'dedicated',
        label: 'OKX 子号 A（甜点档）',
        enabled: true,
        configured: true,
        uidMasked: '9001…0201',
        apiKeyMasked: 'okx_…7d11',
        accountMode: 'cross',
        posMode: 'one-way',
        status: 'ready',
        attentionReason: null,
        equityUsd: 20_000,
        availableUsd: 17_100,
        imUsd: 0,
        mmUsd: 0,
        maxKoruSharesOverride: 50_000,
        maxHynixUsdOverride: 200_000,
        ownedQtyBySymbol: DEV_QTY_ZERO(),
        externalQtyBySymbol: DEV_QTY_ZERO(),
        sharedMainUidGroup: '9001…0000',
        warnings: [],
        error: null,
        updatedAt,
      },
      {
        accountId: 'okx-sub-2',
        venue: 'okx',
        source: 'dedicated',
        label: 'OKX 子号 B（备用）',
        enabled: true,
        configured: true,
        uidMasked: '9001…0202',
        apiKeyMasked: 'okx_…8e22',
        accountMode: 'cross',
        posMode: 'one-way',
        status: 'ready',
        attentionReason: null,
        equityUsd: 16_000,
        availableUsd: 16_000,
        imUsd: 0,
        mmUsd: 0,
        maxKoruSharesOverride: 50_000,
        maxHynixUsdOverride: 200_000,
        ownedQtyBySymbol: DEV_QTY_ZERO(),
        externalQtyBySymbol: DEV_QTY_ZERO(),
        sharedMainUidGroup: '9001…0000',
        warnings: [],
        error: null,
        updatedAt,
      },
    ],
  };
  const recentJobs: BitgetKoruJob[] = [];
  const receipts = new Map<string, BitgetKoruTradeRequestRecord>();
  const previewCache = new Map<string, DevBitgetKoruPreview>();
  let previewSeq = 0;
  const logRoute = (action: string, detail = '') => {
    process.stdout.write(`[dev-bitget-koru] ${action}${detail ? ` ${detail}` : ''}\n`);
  };

  const makeLegQuote = (
    venue: BitgetKoruVenue,
    symbol: BitgetKoruSymbol,
    bestBid: string,
    bestAsk: string,
    markPrice: string,
    indexPrice: string,
    fundingRate: number,
    bookAgeMs: number,
  ): BitgetKoruLegQuote => {
    const venueSymbol = venue === 'okx' ? OKX_INST_ID_BY_SYMBOL[symbol] : symbol;
    const bidNum = Number(bestBid);
    const askNum = Number(bestAsk);
    const midNum = (bidNum + askNum) / 2;
    const spreadBps = Number((((askNum - bidNum) / midNum) * 10_000).toFixed(2));
    const ts = updatedAt - bookAgeMs;
    const isKoru = symbol === 'KORUUSDT';
    const qtyStep = isKoru ? '0.1' : '0.01';
    const tickSize = isKoru ? '0.001' : '0.01';
    return {
      venue,
      symbol,
      venueSymbol,
      bids: [{ price: bestBid, size: (50_000 / bidNum).toFixed(2) }],
      asks: [{ price: bestAsk, size: (50_000 / askNum).toFixed(2) }],
      bestBid,
      bestAsk,
      mid: midNum.toFixed(isKoru ? 4 : 2),
      spreadBps,
      markPrice,
      indexPrice,
      fundingRate,
      fundingIntervalHours: 8,
      nextFundingTime: updatedAt + 3_600_000,
      spec: {
        venue,
        symbol,
        venueSymbol,
        tickSize,
        quantityStep: qtyStep,
        minQuantity: qtyStep,
        maxQuantity: '1000000',
        contractMultiplier: '1',
        minNotionalUsd: '5',
      },
      tiers: VERIFIED_FALLBACK_TIERS[venue][symbol].map(tier => ({ ...tier })),
      tierSource: 'fallback',
      bookSourceTs: ts,
      bookReceivedAt: updatedAt,
      tradingState: { bitget: 'normal', binance: 'TRADING', okx: 'live' }[venue],
      effectiveBookAt: ts,
      error: null,
    };
  };

  const buildLegs = (): BitgetKoruLegQuote[] => [
    makeLegQuote('bitget', 'KORUUSDT', '5.801', '5.804', '5.803', '5.840', -0.00225, 240),
    makeLegQuote('bitget', 'SKHYNIXUSDT', '142.10', '142.18', '142.14', '142.15', 0.0001, 260),
    makeLegQuote('bitget', 'SKHYUSDT', '142.08', '142.16', '142.12', '142.15', 0.0001, 280),
    makeLegQuote('binance', 'KORUUSDT', '5.798', '5.802', '5.800', '5.840', -0.0018, 190),
    makeLegQuote('binance', 'SKHYNIXUSDT', '142.11', '142.19', '142.15', '142.15', 0.0001, 210),
    makeLegQuote('binance', 'SKHYUSDT', '142.09', '142.17', '142.13', '142.15', 0.0001, 220),
    makeLegQuote('okx', 'KORUUSDT', '5.799', '5.803', '5.801', '5.840', -0.00165, 230),
    makeLegQuote('okx', 'SKHYNIXUSDT', '142.12', '142.20', '142.16', '142.15', 0.0001, 250),
    makeLegQuote('okx', 'SKHYUSDT', '142.10', '142.18', '142.14', '142.15', 0.0001, 255),
  ];

  const buildCapitalPlan = (): BitgetKoruCapitalPlan => {
    const total = Number(config.totalCapitalUsd) || 60_000;
    const counterVenue: CounterVenue = config.counterVenue;
    const hynixRatio = Number(config.hynixRatio) || 1.5;
    const recommendedBitgetPct = 40;
    const recommendedCounterPct = 60;
    const recommendedBitgetUsd = Number((total * 0.4).toFixed(2));
    const recommendedCounterUsd = Number((total * 0.6).toFixed(2));
    const safeMaxKoruUsd = Number((recommendedBitgetUsd * 5.2).toFixed(2));
    const safeMaxKoruShares = (safeMaxKoruUsd / 5.802).toFixed(2);
    const halfHynixUsd = Number((safeMaxKoruUsd * hynixRatio * 0.5).toFixed(2));
    const counterMaker = counterVenue === 'okx' ? config.fees.okxMakerBps : config.fees.binanceMakerBps;
    const counterTaker = counterVenue === 'okx' ? config.fees.okxTakerBps : config.fees.binanceTakerBps;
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
        {
          venue: 'bitget',
          symbol: 'KORUUSDT',
          side: 'buy',
          notionalUsd: safeMaxKoruUsd,
          shares: safeMaxKoruShares,
          imUsd: Number((safeMaxKoruUsd * 0.02).toFixed(2)),
          mmUsd: Number((safeMaxKoruUsd * 0.01).toFixed(2)),
          maxLeverage: 50,
          tierSource: 'fallback',
          makerFeeBps: config.fees.bitgetMakerBps,
          takerFeeBps: config.fees.bitgetTakerBps,
        },
        {
          venue: 'bitget',
          symbol: 'SKHYNIXUSDT',
          side: 'sell',
          notionalUsd: halfHynixUsd,
          shares: (halfHynixUsd / 142.14).toFixed(2),
          imUsd: Number((halfHynixUsd * (1 / 75)).toFixed(2)),
          mmUsd: Number((halfHynixUsd * 0.00667).toFixed(2)),
          maxLeverage: 75,
          tierSource: 'fallback',
          makerFeeBps: config.fees.bitgetMakerBps,
          takerFeeBps: config.fees.bitgetTakerBps,
        },
        {
          venue: 'bitget',
          symbol: 'SKHYUSDT',
          side: 'sell',
          notionalUsd: halfHynixUsd,
          shares: (halfHynixUsd / 142.12).toFixed(2),
          imUsd: Number((halfHynixUsd * (1 / 75)).toFixed(2)),
          mmUsd: Number((halfHynixUsd * 0.00667).toFixed(2)),
          maxLeverage: 75,
          tierSource: 'fallback',
          makerFeeBps: config.fees.bitgetMakerBps,
          takerFeeBps: config.fees.bitgetTakerBps,
        },
        {
          venue: counterVenue,
          symbol: 'KORUUSDT',
          side: 'sell',
          notionalUsd: safeMaxKoruUsd,
          shares: safeMaxKoruShares,
          imUsd: Number((safeMaxKoruUsd * (counterVenue === 'okx' ? 0.05 : 0.04)).toFixed(2)),
          mmUsd: Number((safeMaxKoruUsd * (counterVenue === 'okx' ? 0.025 : 0.02)).toFixed(2)),
          maxLeverage: counterVenue === 'okx' ? 20 : 25,
          tierSource: 'fallback',
          makerFeeBps: counterMaker,
          takerFeeBps: counterTaker,
        },
      ],
      roundTripMakerFeeUsd: Number((safeMaxKoruUsd * 0.0018).toFixed(2)),
      roundTripMakerTakerFeeUsd: Number((safeMaxKoruUsd * 0.0036).toFixed(2)),
      roundTripTakerFeeUsd: Number((safeMaxKoruUsd * 0.0065).toFixed(2)),
      expectedGrossDividendUsd: Number((safeMaxKoruUsd * (config.dividendTerms.expectedDividendPct / 100)).toFixed(2)),
    };
  };

  const buildRisk = (): DevBitgetKoruRiskView => {
    const terms = config.dividendTerms;
    const { inReduceOnlyWindow: reduceOnlyWindowActive, blockers: gateBlockers } = evaluateDividendTermsGate(terms, Date.now());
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
        {
          venue: 'binance',
          uidMasked: '3308…8812',
          symbol: 'KORUUSDT',
          side: 'short',
          remoteQty: '1000',
          moduleOwnedQty: '0',
          externalQty: '1000',
          notionalUsd: 5_800,
          note: 'CrossEx/exdiv-arb（外部存量，计入档位但不误平）',
        },
      ],
      gateBlockers,
      reduceOnlyWindowActive,
    };
  };

  const baseView = (): DevBitgetKoruStateView => ({
    version: 1,
    updatedAt: Date.now(),
    degradedReason: null,
    config,
    market: {
      refreshedAt: updatedAt,
      stale: false,
      koruDiscountRealizedPct: 1.42,
      fundingTrap: {
        active: true,
        severity: 'warn',
        reason: '除息前冬令时 08:00 UTC+8 检测到 KORU 负资金费（-22.5 bps/8h），请注意持仓过结算窗拖累',
        nextSettlementUtc8: '2026-12-28 08:00 UTC+8',
        netCycleBps: -22.5,
        netDailyBps: -67.5,
        trappedSymbols: ['KORUUSDT'],
      },
      legs: buildLegs(),
      errors: [],
    },
    accounts: {
      ...accounts,
      trading: [
        { venue: 'bitget', source: 'native', uidMasked: '7710…4421', accountMode: 'cross', importId: 'dev-bitget', bound: accounts.bitget.source === 'native' },
        { venue: 'binance', source: 'oil', uidMasked: '3308…8812', accountMode: 'standard', importId: 'dev-binance', bound: accounts.binance.source === 'oil' },
      ],
    },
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

  const previewPlan = (input: Record<string, unknown>) => {
    const { market, capitalPlan } = baseView();
    const cfg = { ...config,
      ...(input.counterVenue === 'binance' || input.counterVenue === 'okx' ? { counterVenue: input.counterVenue } : {}),
      ...(typeof input.totalCapitalUsd === 'number' ? { totalCapitalUsd: input.totalCapitalUsd } : {}),
      ...(typeof input.hynixRatio === 'number' ? { hynixRatio: input.hynixRatio } : {}) } as BitgetKoruConfig;
    const sample = { label: '离线演示', at: Date.now(), equity: 30000, available: 28000, mm: 500,
      cap: { KORUUSDT: 150000, SKHYNIXUSDT: 100000, SKHYUSDT: 100000 } };
    const account = { ...sample, qty: { KORUUSDT: 0, SKHYNIXUSDT: 0, SKHYUSDT: 0 } };
    return { capitalPlan, plan: stressPlan(cfg, market, Date.now(), Number(input.targetUsd) || cfg.defaultSliceUsd,
      Number(input.hours) || null, capitalPlan.safeMaxKoruUsd, { ...account, venue: 'bitget' }, { ...account, venue: cfg.counterVenue }) };
  };
  const stateView = (): DevBitgetKoruStateView => {
    const state = baseView();
    return { ...state, desk: { plan: previewPlan({}).plan, events: [], statement: null, history: [],
      portfolio: portfolio(config, state.market, [], Date.now(), false) } };
  };

  const makePreview = (action: 'open' | 'close' | 'rebalance' | 'repair', rawInput: unknown): DevBitgetKoruPreview => {
    const input = (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {}) as Record<string, unknown>;
    logRoute(`preview/${action}`, JSON.stringify(input).slice(0, 120));
    if (action === 'close') {
      const hasParam = input.fullClose === true
        || (typeof input.ratio === 'number' && input.ratio > 0)
        || (typeof input.closeKoruUsd === 'number' && input.closeKoruUsd > 0)
        || (typeof input.ratio === 'string' && Number(input.ratio) > 0)
        || (typeof input.closeKoruUsd === 'string' && Number(input.closeKoruUsd) > 0);
      if (!hasParam) {
        throw new BitgetKoruError(400, 'invalid_close_params', '平仓须显式指定 fullClose、ratio 或 closeKoruUsd');
      }
    }
    const terms = config.dividendTerms;
    const totalKoruUsd = action === 'open' ? Number(input.targetKoruUsd ?? 10_000) : 0;
    const sliceUsd = Number(input.sliceUsd ?? config.defaultSliceUsd);
    const totalKoruShares = (totalKoruUsd / 5.802).toFixed(2);
    const oneSideHynixUsd = Number((totalKoruUsd * config.hynixRatio).toFixed(2));
    const halfHynixUsd = Number((oneSideHynixUsd * (config.hynixSplitMode === 'split_50_50' ? 0.5 : 1)).toFixed(2));
    const counterVenue: CounterVenue = config.counterVenue;
    const counterAcc = counterVenue === 'okx'
      ? accounts.okx.find(a => a.enabled && (!input.accountId || input.accountId === a.accountId))
      : accounts.binance;
    const counterAccountId = counterAcc?.accountId ?? (counterVenue === 'okx' ? 'okx-sub-1' : 'bn-oil');
    const counterUidMasked = counterAcc?.uidMasked ?? null;
    const projectedRisk = buildRisk();
    // 此替身没有模块归属仓位，不能把空仓的调仓、修复或平仓请求显示成新开仓。
    const blockers = action === 'open' ? [...projectedRisk.gateBlockers]
      : [action === 'close' ? '没有本模块可平持仓' : '当前四腿净敞口已平衡，无需调仓或修复'];
    if (action === 'open' && !counterAcc) blockers.push('没有可用的对手账户');
    const l084Exempt = action === 'close' || action === 'rebalance' || (action === 'repair' && input.mode === 'reduce_residual');
    const isClose = action === 'close';
    const legs: BitgetKoruPreviewLeg[] = [
      {
        venue: 'bitget',
        accountId: accounts.bitget.accountId,
        uidMasked: accounts.bitget.uidMasked,
        symbol: 'KORUUSDT',
        side: isClose ? 'sell' : 'buy',
        reduceOnly: isClose,
        orderType: 'post_only',
        shares: totalKoruShares,
        limitPrice: isClose ? '5.804' : '5.801',
        notionalUsd: totalKoruUsd,
        estimatedFeeUsd: Number((totalKoruUsd * (config.fees.bitgetMakerBps / 10_000)).toFixed(2)),
        role: isClose ? 'ok' : 'bk',
      },
      {
        venue: 'bitget',
        accountId: accounts.bitget.accountId,
        uidMasked: accounts.bitget.uidMasked,
        symbol: 'SKHYNIXUSDT',
        side: isClose ? 'buy' : 'sell',
        reduceOnly: isClose,
        orderType: 'post_only',
        shares: (halfHynixUsd / 142.14).toFixed(2),
        limitPrice: isClose ? '142.10' : '142.18',
        notionalUsd: halfHynixUsd,
        estimatedFeeUsd: Number((halfHynixUsd * (config.fees.bitgetMakerBps / 10_000)).toFixed(2)),
        role: isClose ? 'os' : 'bs',
      },
      {
        venue: 'bitget',
        accountId: accounts.bitget.accountId,
        uidMasked: accounts.bitget.uidMasked,
        symbol: 'SKHYUSDT',
        side: isClose ? 'buy' : 'sell',
        reduceOnly: isClose,
        orderType: 'post_only',
        shares: (halfHynixUsd / 142.12).toFixed(2),
        limitPrice: isClose ? '142.08' : '142.16',
        notionalUsd: halfHynixUsd,
        estimatedFeeUsd: Number((halfHynixUsd * (config.fees.bitgetMakerBps / 10_000)).toFixed(2)),
        role: isClose ? 'oa' : 'ba',
      },
      {
        venue: counterVenue,
        accountId: counterAccountId,
        uidMasked: counterUidMasked,
        symbol: 'KORUUSDT',
        side: isClose ? 'buy' : 'sell',
        reduceOnly: isClose,
        orderType: 'post_only',
        shares: totalKoruShares,
        limitPrice: isClose ? '5.798' : '5.802',
        notionalUsd: totalKoruUsd,
        estimatedFeeUsd: Number((totalKoruUsd * ((counterVenue === 'okx' ? config.fees.okxMakerBps : config.fees.binanceMakerBps) / 10_000)).toFixed(2)),
        role: isClose ? 'xk' : 'ck',
      },
    ];
    if (action !== 'open') legs.length = 0;
    else {
      for (const leg of legs.slice(1, 3)) {
        if (!oneSideHynixUsd || (config.hynixSplitMode === 'skhy_only' && leg.symbol === 'SKHYNIXUSDT')
          || (config.hynixSplitMode === 'skhynix_only' && leg.symbol === 'SKHYUSDT')) {
          legs.splice(legs.indexOf(leg), 1);
          continue;
        }
        legs.push({
          ...leg, accountId: counterAccountId, uidMasked: counterUidMasked, venue: counterVenue,
          side: 'buy', role: leg.symbol === 'SKHYNIXUSDT' ? 'cs' : 'ca',
          estimatedFeeUsd: Number((leg.notionalUsd * (counterVenue === 'okx' ? config.fees.okxMakerBps : config.fees.binanceMakerBps) / 10_000).toFixed(2)),
        });
      }
    }
    const nowMs = Date.now();
    const previewId = `bgp-${(++previewSeq).toString(16).padStart(8, '0')}`;
    const termsHash = terms.confirmedTermsHash ?? computeDevTermsHash(terms);
    const requestDigest = createHash('sha256')
      .update(JSON.stringify({ action, counterVenue, legs, totalKoruUsd, sliceUsd, termsRevision: terms.termsRevision }))
      .digest('hex')
      .slice(0, 24);
    const preview: DevBitgetKoruPreview = {
      previewId,
      expectedTermsRevision: terms.termsRevision,
      expiresAt: nowMs + 5 * 60_000,
      ok: blockers.length === 0,
      action,
      requestDigest,
      legs,
      ...(action === 'open' || action === 'close' ? { sliceUsd, sliceCount: Math.ceil(totalKoruUsd / sliceUsd) } : {}),
      totalKoruUsd,
      totalKoruShares,
      totalHynixUsd: Number(legs.filter(l => l.symbol !== 'KORUUSDT').reduce((sum, leg) => sum + leg.notionalUsd, 0).toFixed(2)),
      estimatedFeeUsd: Number(legs.reduce((sum, leg) => sum + leg.estimatedFeeUsd, 0).toFixed(2)),
      projectedRisk,
      warnings: action === 'open' ? ['离线替身预览，未连接真实交易所'] : [],
      blockers,
      l084Exempt,
      requiresTermsHash: l084Exempt ? null : termsHash,
      generatedAt: nowMs,
    };
    previewCache.set(previewId, preview);
    return preview;
  };

  const recordReceipt = (
    op: BitgetKoruOpName,
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    referenceKind: string,
    referenceId: string,
    value: unknown,
  ): void => {
    const requestId = context?.requestId ?? String(input.requestId ?? `dev-${Date.now()}`);
    const subject = context?.sessionId ?? 'dev-session';
    logRoute(op, `requestId=${requestId}`);
    updatedAt = Date.now();
    receipts.set(`${op}:${requestId}`, {
      requestId,
      operation: op,
      subject,
      payloadHash: createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16),
      state: 'accepted',
      rejectionCode: null,
      responseJson: JSON.stringify(value),
      referenceKind,
      referenceId,
      acceptedAt: updatedAt,
    });
  };

  const makeCompletedJob = (
    action: BitgetKoruJob['action'],
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    preview?: DevBitgetKoruPreview,
  ): BitgetKoruJob => {
    const nowMs = Date.now();
    const jobHex12 = createHash('sha256').update(`${action}:${nowMs}:${recentJobs.length}`).digest('hex').slice(0, 12);
    const id = `bgj-${jobHex12}`;
    const requestId = context?.requestId ?? String(input.requestId ?? `dev-${nowMs}`);
    const orders: BitgetKoruOrderRecord[] = (preview?.legs ?? []).map((leg, idx) => ({
      clOrdId: formatBitgetKoruClOrdId(jobHex12, leg.role, idx, 0),
      jobId: id,
      venue: leg.venue,
      accountId: leg.accountId,
      uidMasked: leg.uidMasked ?? undefined,
      role: leg.role,
      symbol: leg.symbol,
      side: leg.side,
      orderType: leg.orderType,
      reduceOnly: leg.reduceOnly,
      price: leg.limitPrice,
      qty: leg.shares,
      remoteOrdId: `dev-ord-${idx + 1}`,
      status: 'filled',
      filledQty: leg.shares,
      avgPx: leg.limitPrice,
      fee: String(leg.estimatedFeeUsd),
      bookedFilledQty: leg.shares,
      bookedFee: String(leg.estimatedFeeUsd),
      fillsByTradeId: {},
      lastPossibleSendAt: nowMs,
      consecutiveMisses: 0,
      lastError: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    }));
    const job: BitgetKoruJob = {
      id,
      requestId,
      action,
      status: 'completed',
      message: '离线替身已完成模拟执行',
      targetKoruUsd: preview?.totalKoruUsd ?? null,
      targetKoruShares: preview?.totalKoruShares ?? null,
      counterVenue: config.counterVenue,
      l084Exempt: preview?.l084Exempt ?? (action === 'close'),
      stopRequested: false,
      orders,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    recentJobs.unshift(job);
    return job;
  };

  const resolvePreviewForExecute = (action: 'open' | 'close' | 'rebalance' | 'repair', input: Record<string, unknown>): DevBitgetKoruPreview => {
    const previewId = typeof input.previewId === 'string' ? input.previewId.trim() : '';
    const cached = previewId ? previewCache.get(previewId) : undefined;
    if (!cached || cached.action !== action || cached.expiresAt < Date.now()) {
      throw new BitgetKoruError(409, 'preview_stale', '预览已过期、已使用或不存在，请重新生成预览');
    }
    if (typeof input.requestDigest !== 'string' || input.requestDigest !== cached.requestDigest) {
      throw new BitgetKoruError(409, 'preview_stale', '执行参数与预览摘要不一致，请重新预览');
    }
    if (!cached.ok || !cached.legs.length) throw new BitgetKoruError(409, 'gate_blocked', cached.blockers.join('；'));
    if (!cached.l084Exempt) {
      const gate = evaluateDividendTermsGate(config.dividendTerms, Date.now());
      if (!gate.ok) throw new BitgetKoruError(409, 'gate_blocked', gate.blockers.join('；'));
      if (typeof input.expectedTermsRevision === 'number' && input.expectedTermsRevision !== config.dividendTerms.termsRevision) {
        throw new BitgetKoruError(409, 'dividend_terms_changed', '派息条款已变更，请重新预览');
      }
      const curHash = computeDevTermsHash(config.dividendTerms);
      if (typeof input.expectedTermsHash === 'string' && input.expectedTermsHash !== curHash) {
        throw new BitgetKoruError(409, 'dividend_terms_changed', '派息条款确认哈希不匹配，请重新预览');
      }
    }
    return cached;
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
    saveConfig: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      if (typeof input.expectedRevision === 'number' && input.expectedRevision !== config.revision) {
        throw new BitgetKoruError(409, 'config_revision_conflict', `配置版本冲突：期望 ${input.expectedRevision}，当前 ${config.revision}`);
      }
      const next = (input.config && typeof input.config === 'object' ? input.config : input) as Partial<BitgetKoruConfig>;
      const prevTerms = config.dividendTerms;
      const incomingTerms = next.dividendTerms;
      let nextTerms: DividendTermsConfig = prevTerms;
      if (incomingTerms && typeof incomingTerms === 'object') {
        const mergedContent: DividendTermsConfig = {
          ...prevTerms,
          ...(incomingTerms.inSettlementQueue !== undefined ? { inSettlementQueue: Boolean(incomingTerms.inSettlementQueue) } : {}),
          ...(incomingTerms.snapshotTimeUtc8 !== undefined ? { snapshotTimeUtc8: String(incomingTerms.snapshotTimeUtc8) } : {}),
          ...(incomingTerms.basis !== undefined ? { basis: incomingTerms.basis } : {}),
          ...(incomingTerms.expectedDividendPct !== undefined ? { expectedDividendPct: Number(incomingTerms.expectedDividendPct) } : {}),
          ...(incomingTerms.reduceOnlyWindowStartUtc8 !== undefined ? { reduceOnlyWindowStartUtc8: String(incomingTerms.reduceOnlyWindowStartUtc8) } : {}),
          ...(incomingTerms.reduceOnlyWindowEndUtc8 !== undefined ? { reduceOnlyWindowEndUtc8: String(incomingTerms.reduceOnlyWindowEndUtc8) } : {}),
        };
        const contentChanged = computeDevTermsHash(mergedContent) !== computeDevTermsHash(prevTerms);
        if (contentChanged && incomingTerms.confirmed === true) {
          throw new BitgetKoruError(400, 'invalid_config', '编辑派息条款字段时禁止同笔确认，请先保存后再二次确认');
        }
        if (contentChanged) {
          nextTerms = {
            ...mergedContent,
            confirmed: false,
            termsRevision: prevTerms.termsRevision + 1,
            confirmedAt: null,
            confirmedTermsHash: null,
          };
        } else if (incomingTerms.confirmed === true) {
          if ((parseUtc8TimestampMs(mergedContent.snapshotTimeUtc8) ?? 0) <= Date.now()) {
            throw new BitgetKoruError(409, 'dividend_terms_incomplete', '快照已失效，请更新后确认');
          }
          const nextHash = computeDevTermsHash(mergedContent);
          const expHash = 'expectedTermsHash' in incomingTerms ? incomingTerms.expectedTermsHash : undefined;
          if (typeof expHash === 'string' && expHash !== nextHash) {
            throw new BitgetKoruError(409, 'dividend_terms_changed', '派息条款确认哈希不匹配，请刷新后重新确认');
          }
          nextTerms = {
            ...mergedContent,
            confirmed: true,
            confirmedAt: Date.now(),
            confirmedTermsHash: nextHash,
          };
        } else if (incomingTerms.confirmed === false) {
          nextTerms = {
            ...mergedContent,
            confirmed: false,
            confirmedAt: null,
            confirmedTermsHash: null,
          };
        }
      }
      const { requestId: _rid, expectedRevision: _er, config: _cfg, ...cleanNext } = next as Record<string, unknown>;
      void _rid; void _er; void _cfg;
      config = {
        ...config,
        ...(cleanNext as Partial<BitgetKoruConfig>),
        revision: config.revision + 1,
        fees: next.fees ? { ...config.fees, ...next.fees } : config.fees,
        caps: next.caps ? { ...config.caps, ...next.caps } : config.caps,
        dividendTerms: nextTerms,
        updatedAt: Date.now(),
      };
      const state = stateView();
      recordReceipt('bg-config', input, ctx, 'bitget-koru-config', String(config.revision), state);
      return state;
    },
    configureBitgetAccount: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      accounts = {
        ...accounts,
        bitget: {
          ...accounts.bitget,
          source: input.source === 'native' ? 'native' : 'dedicated',
          label: typeof input.label === 'string' && input.label.trim() ? input.label.trim() : accounts.bitget.label,
          enabled: typeof input.enabled === 'boolean' ? input.enabled : accounts.bitget.enabled,
          updatedAt: Date.now(),
        },
      };
      const state = stateView();
      recordReceipt('bg-account-bitget', input, ctx, 'bitget-koru-account', accounts.bitget.accountId, state);
      return state;
    },
    configureBinanceAccount: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      accounts = {
        ...accounts,
        binance: {
          ...accounts.binance,
          source: input.source === 'oil' ? 'oil' : 'dedicated',
          label: typeof input.label === 'string' && input.label.trim() ? input.label.trim() : accounts.binance.label,
          enabled: typeof input.enabled === 'boolean' ? input.enabled : accounts.binance.enabled,
          updatedAt: Date.now(),
        },
      };
      const state = stateView();
      recordReceipt('bg-account-binance', input, ctx, 'bitget-koru-account', accounts.binance.accountId, state);
      return state;
    },
    addOkxAccount: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const id = `okx-sub-${accounts.okx.length + 1}`;
      const source: BitgetKoruAccountSource = input.source === 'native' || input.source === 'oil' ? input.source : 'dedicated';
      const maxKoruSharesOverride = typeof input.maxKoruSharesOverride === 'number' ? input.maxKoruSharesOverride : 50_000;
      const maxHynixUsdOverride = typeof input.maxHynixUsdOverride === 'number' ? input.maxHynixUsdOverride : 200_000;
      accounts = {
        ...accounts,
        okx: [
          ...accounts.okx,
          {
            accountId: id,
            venue: 'okx',
            source,
            label: typeof input.label === 'string' && input.label.trim() ? input.label.trim() : id,
            enabled: true,
            configured: true,
            uidMasked: '9001…9999',
            apiKeyMasked: 'okx_…new1',
            accountMode: 'cross',
            posMode: 'one-way',
            status: 'ready',
            attentionReason: null,
            equityUsd: 10_000,
            availableUsd: 10_000,
            imUsd: 0,
            mmUsd: 0,
            maxKoruSharesOverride,
            maxHynixUsdOverride,
            ownedQtyBySymbol: DEV_QTY_ZERO(),
            externalQtyBySymbol: DEV_QTY_ZERO(),
            sharedMainUidGroup: '9001…0000',
            warnings: [],
            error: null,
            updatedAt: Date.now(),
          },
        ],
      };
      const state = stateView();
      recordReceipt('bg-okx-add', input, ctx, 'bitget-koru-account', id, state);
      return state;
    },
    rotateOkxAccountCredentials: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const state = stateView();
      recordReceipt('bg-okx-cred', input, ctx, 'bitget-koru-account', String(input.accountId ?? ''), state);
      return state;
    },
    updateOkxAccount: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const id = String(input.accountId ?? '');
      accounts = {
        ...accounts,
        okx: accounts.okx.map(acc => acc.accountId !== id ? acc : {
          ...acc,
          label: typeof input.label === 'string' && input.label.trim() ? input.label.trim() : acc.label,
          enabled: typeof input.enabled === 'boolean' ? input.enabled : acc.enabled,
          maxKoruSharesOverride: input.maxKoruSharesOverride === null || typeof input.maxKoruSharesOverride === 'number'
            ? input.maxKoruSharesOverride
            : acc.maxKoruSharesOverride,
          maxHynixUsdOverride: input.maxHynixUsdOverride === null || typeof input.maxHynixUsdOverride === 'number'
            ? input.maxHynixUsdOverride
            : acc.maxHynixUsdOverride,
          updatedAt: Date.now(),
        }),
      };
      const state = stateView();
      recordReceipt('bg-okx-update', input, ctx, 'bitget-koru-account', id, state);
      return state;
    },
    removeOkxAccount: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const id = String(input.accountId ?? '');
      accounts = { ...accounts, okx: accounts.okx.filter(a => a.accountId !== id) };
      const state = stateView();
      recordReceipt('bg-okx-remove', input, ctx, 'bitget-koru-account', id, state);
      return state;
    },
    previewPlan,
    previewOpen: async (input: unknown) => makePreview('open', input),
    previewClose: async (input: unknown) => makePreview('close', input),
    previewRebalance: async (input: unknown) => makePreview('rebalance', input),
    previewRepair: async (input: unknown) => makePreview('repair', input),
    executeOpen: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const preview = resolvePreviewForExecute('open', input);
      if (!preview.ok) throw new BitgetKoruError(409, 'gate_blocked', preview.blockers.join('；'), { blockers: preview.blockers });
      const job = makeCompletedJob('open', input, ctx, preview);
      const out = { job, state: stateView() };
      recordReceipt('bg-open', input, ctx, 'bitget-koru-job', job.id, out);
      return out;
    },
    executeClose: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const preview = resolvePreviewForExecute('close', input);
      const job = makeCompletedJob('close', input, ctx, preview);
      const out = { job, state: stateView() };
      recordReceipt('bg-close', input, ctx, 'bitget-koru-job', job.id, out);
      return out;
    },
    executeRebalance: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const preview = resolvePreviewForExecute('rebalance', input);
      const job = makeCompletedJob('rebalance', input, ctx, preview);
      const out = { job, state: stateView() };
      recordReceipt('bg-rebalance', input, ctx, 'bitget-koru-job', job.id, out);
      return out;
    },
    executeRepair: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const preview = resolvePreviewForExecute('repair', input);
      const job = makeCompletedJob('repair', input, ctx, preview);
      const out = { job, state: stateView() };
      recordReceipt('bg-repair', input, ctx, 'bitget-koru-job', job.id, out);
      return out;
    },
    stopJob: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const out = { job: null, state: stateView() };
      recordReceipt('bg-stop', input, ctx, 'bitget-koru-stop', String(input.requestId ?? 'stop'), out);
      return out;
    },
    reconcile: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      const job = makeCompletedJob('reconcile', input, ctx);
      const out = { job, state: stateView() };
      recordReceipt('bg-reconcile', input, ctx, 'bitget-koru-job', job.id, out);
      return out;
    },
    handoff: async (input: Record<string, unknown>, ctx?: BitgetKoruWriteContext) => {
      if (input.mode === 'sync_remote' && (input.confirmed !== true
        || ![accounts.bitget, accounts.binance, ...accounts.okx].some(a => a.accountId === input.accountId))) {
        throw new BitgetKoruError(400, 'invalid_config', '下修归属时须选择并确认单个账户');
      }
      const job = makeCompletedJob('handoff', input, ctx);
      const out = { job, state: stateView() };
      recordReceipt('bg-handoff', input, ctx, 'bitget-koru-job', job.id, out);
      return out;
    },
    tradeRequest: async (op: string, requestId: string, subject?: string) => {
      const rec = receipts.get(`${op}:${requestId}`) ?? null;
      if (!rec) return null;
      if (!subject || rec.subject !== subject) return null;
      return rec;
    },
    l205Claims: () => [],
    usesOilBinance: () => true,
    usesOilOkx: () => false,
    beginStop: () => undefined,
    settled: async () => undefined,
    close: () => undefined,
  };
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
