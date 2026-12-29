// 币种阶段与见顶见底研判页离线替身预览：仅绑定 127.0.0.1，零外网访问。
//   pnpm build:web; node scripts/dev-token-regime.ts [--port 4743]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { BUILTIN_CEX_SEEDS } from '../src/token-regime/contracts.ts';
import type { TokenRegimeClients } from '../src/token-regime/clients.ts';
import {
  classifyAlphaHolderBuckets,
  createEmptyAlphaBuckets,
  evaluateAlphaControlToken,
  type AlphaControlCycle,
  type AlphaControlKrwSummary,
  type AlphaControlPerpSummary,
  type AlphaControlRecord,
  type AlphaControlSecurity,
  type AlphaRawHolderInput,
} from '../src/token-regime/alpha-control-rules.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { tokenRegimeHttp } from '../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4743' },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-token-regime-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

const now = Date.now();
const trStore = createTokenRegimeStore({ dir, log: () => {} });

const ONDO_ADDR = '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3';
const CAP_ADDR = '0x99991c6aabba5a096f24f250b73580f5179b9999';
const MM_ADDR = '0x111111111111111111111111111111111111abcd';
const BN_HOT = BUILTIN_CEX_SEEDS[0]!.address;
const BN_HOT2 = BUILTIN_CEX_SEEDS[1]!.address;

// 预置多阶段合成样本：ONDO（高位派发预警）、CAP（筑底/轧空温床）
trStore.saveWatchedToken({
  id: 'ondo',
  symbol: 'ONDO',
  displayName: 'Ondo Finance',
  llamaSlug: 'ondo-finance',
  totalSupply: 10_000_000_000,
  notes: '高位大额做市商充所 + OI 骤降样本',
  chains: [{ chainId: 1, tokenAddress: ONDO_ADDR, decimals: 18, blockscoutBaseUrl: null }],
}, now - 86_400_000);

trStore.saveWatchedToken({
  id: 'cap',
  symbol: 'CAP',
  displayName: 'Cap Protocol',
  llamaSlug: 'cap',
  totalSupply: 10_000_000_000,
  notes: '低位深负费率 + 逆势增仓样本',
  chains: [{ chainId: 1, tokenAddress: CAP_ADDR, decimals: 18, blockscoutBaseUrl: null }],
}, now - 86_400_000);

trStore.saveAddressTag({
  chainId: 1,
  address: MM_ADDR,
  tokenId: 'ondo',
  tagType: 'market_maker',
  label: '做市商 A',
  exchangeName: null,
}, now - 3_600_000);

// 预置真外部抛压 vs 假内部解锁事件
trStore.saveUnlockEvent({
  tokenId: 'ondo',
  unlockAt: now + 3 * 86_400_000,
  amountTokens: 15_000_000,
  pctCirculating: 1.85,
  category: 'vc_investor',
  recipientAddress: MM_ADDR,
  note: '早期私募份额释放',
}, now - 3_600_000);

trStore.saveUnlockEvent({
  tokenId: 'ondo',
  unlockAt: now + 5 * 86_400_000,
  amountTokens: 40_000_000,
  pctCirculating: 4.5,
  category: 'ecosystem',
  recipientAddress: null,
  note: '生态基金归属多签（假内部解锁）',
}, now - 3_600_000);

// 预置 Binance Alpha 45–90d 高控盘合成样本（涵盖 candidate 超轻极控/强控波段、watch 裸 EOA/无永续/未穿透、rejected 韩所隐身/桥假象/可增发/百倍墓地，及 30d/120d 跨窗样本）
const DAY_MS = 86_400_000;
const EMPTY_UNLOCK = {
  watchedTokenId: null,
  externalReal30dPct: null,
  externalReal90dPct: null,
  externalReal90dTokens: 0,
  nominal90dTokens: 0,
  nextRealUnlockAt: null,
};

function makeAlphaSecurity(overrides: Partial<AlphaControlSecurity> = {}): AlphaControlSecurity {
  return {
    verdict: 'CLEAN',
    supported: true,
    source: 'goplus_evm',
    isMintable: false,
    isHoneypot: false,
    canTakeBackOwnership: false,
    transferPausable: false,
    isBlacklisted: false,
    selfdestruct: false,
    slippageModifiable: false,
    isProxy: false,
    isOpenSource: true,
    buyTaxPct: 0,
    sellTaxPct: 0,
    transferTaxPct: 0,
    holderCount: 18_500,
    criticalReasons: [],
    cautionReasons: [],
    checkedAt: now - 300_000,
    ...overrides,
  };
}

function makeAlphaPerp(overrides: Partial<AlphaControlPerpSummary> = {}): AlphaControlPerpSummary {
  return {
    windowStage: 'window_b',
    hasBinancePerp: true,
    perpVenues: ['Binance', 'Bybit', 'Gate'],
    totalOiUsd: 8_600_000,
    totalPerpVol24hUsd: 24_500_000,
    oiToMcPct: 35.8,
    oiToFdvPct: 7.0,
    minFunding8h: -0.0008,
    maxFunding8h: -0.0002,
    compressed1hVenues: [],
    perpCollisionIgnored: false,
    gateInDelisting: false,
    venueQuotes: [
      { venue: 'Binance', symbol: 'BTWUSDT', price: 0.0123, oiUsd: 5_100_000, volume24hUsd: 15_000_000, fundingRate8h: -0.0008, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Bybit', symbol: 'BTWUSDT', price: 0.0123, oiUsd: 2_000_000, volume24hUsd: 5_500_000, fundingRate8h: -0.0004, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Gate', symbol: 'BTW_USDT', price: 0.0123, oiUsd: 1_500_000, volume24hUsd: 4_000_000, fundingRate8h: -0.0002, fundingIntervalHours: 8, compressed1h: false },
    ],
    ...overrides,
  };
}

function makeAlphaKrw(overrides: Partial<AlphaControlKrwSummary> = {}): AlphaControlKrwSummary {
  return {
    krwSpotVol24hUsd: 0,
    krwSpotSharePct: 0,
    krwTotalVolSharePct: 0,
    krwPremiumPct: null,
    upbitWarning: false,
    krwCollisionIgnored: false,
    venues: [],
    ...overrides,
  };
}

function makeWashoutCycle(overrides: Partial<AlphaControlCycle> = {}): AlphaControlCycle {
  return {
    source: 'Binance-Perp',
    days: 62,
    firstDate: '2026-10-28',
    ath: 0.032,
    athDate: '2026-11-02',
    atl: 0.011,
    atlDate: '2026-12-20',
    rawMaxPumpX: 2.9,
    cleanMaxPumpX: 2.4,
    closeMaxPumpX: 2.1,
    closeLowDate: '2026-10-29',
    closeHighDate: '2026-11-02',
    runupFrom180dLowX: 1.12,
    athDrawdownPct: -61.5,
    pricePos30dPct: 14.2,
    volRatio7dToPeakPct: 8.4,
    isGraveyard: false,
    isExtended180d: false,
    isSuffocatedWashout: true,
    ...overrides,
  };
}

function buildSyntheticAlphaSamples(): AlphaControlRecord[] {
  const clusterTs = now - 35 * DAY_MS;

  // 1) 45–90d candidate 超轻极控 btw_micro（BTW 黄金样本）
  const btwHolders: AlphaRawHolderInput[] = [
    { address: '0x76d7753100000000000000000000000000000001', pct: 80.0, amount: 8_000_000_000, isContract: true, nonce: 1, label: 'ETH Vesting Vault' },
    { address: '0xcd3e5e5c00000000000000000000000000000002', pct: 12.1, amount: 1_210_000_000, isContract: true, nonce: 1, label: 'Gnosis Safe 4/6' },
    { address: '0x7d45571300000000000000000000000000000003', pct: 4.3, amount: 430_000_000, isContract: false, nonce: 120 },
    { address: '0xbd53000000000000000000000000000000000010', pct: 0.3, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs },
    { address: '0x9948000000000000000000000000000000000011', pct: 0.3, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 60_000 },
    { address: '0x8f5f000000000000000000000000000000000012', pct: 0.3, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 120_000 },
    { address: '0x4920000000000000000000000000000000000013', pct: 0.3, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 180_000 },
    { address: '0x452e000000000000000000000000000000000014', pct: 0.3, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 240_000 },
    { address: '0xa006000000000000000000000000000000000015', pct: 0.6, amount: 60_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 300_000 },
    { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 1.0, amount: 100_000_000, isContract: false, nonce: 60 },
    { address: '0x1111111111111111111111111111111111111111', pct: 0.08, amount: 8_000_000, isContract: true, nonce: 1, label: 'PancakeSwap Pool' },
  ];
  const btwBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: btwHolders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 44_865,
    fdvUsd: 120_000_000,
    krwSpotSharePct: 0,
    krwSpotVol24hUsd: 0,
  });
  const recBtw = evaluateAlphaControlToken({
    now,
    alphaKey: 'bsc:0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa',
    alphaId: 'ALPHA_778',
    symbol: 'BTW',
    name: 'Bitway',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa',
    decimals: 18,
    listingTime: now - 62 * DAY_MS,
    onlineTge: true,
    onlineAirdrop: true,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.0123,
    marketCapUsd: 24_000_000,
    fdvUsd: 120_000_000,
    circulatingSupply: 2_000_000_000,
    totalSupply: 10_000_000_000,
    alphaLiquidityUsd: 420_000,
    alphaVolume24hUsd: 800_000,
    dexLiquidityUsd: 150_000,
    dexVolume24hUsd: 200_000,
    dexTurnoverToLiq24h: 1.33,
    totalSpotVol24hUsd: 1_000_000,
    totalVol24hUsd: 25_500_000,
    holdersCount: 44_865,
    buckets: btwBuckets.buckets,
    topHoldersPreview: btwBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 44_865 }),
    perp: makeAlphaPerp(),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle(),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 2) 45–90d candidate 强控波段 strong_swing（含 Proxy 冲突保留提示）
  const naorisHolders: AlphaRawHolderInput[] = [
    { address: '0x2222000000000000000000000000000000000001', pct: 74.5, amount: 745_000_000, isContract: true, nonce: 1, label: 'Treasury Timelock' },
    { address: '0x2222000000000000000000000000000000000002', pct: 15.0, amount: 150_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs },
    { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 6.2, amount: 62_000_000, isContract: false, nonce: 80 },
    { address: '0x2222000000000000000000000000000000000003', pct: 1.2, amount: 12_000_000, isContract: true, nonce: 1, label: 'Aerodrome Pool' },
  ];
  const naorisBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'base',
    evmChainId: 8453,
    holders: naorisHolders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 19_200,
    fdvUsd: 95_000_000,
    krwSpotSharePct: 0,
    krwSpotVol24hUsd: 0,
  });
  const recNaoris = evaluateAlphaControlToken({
    now,
    alphaKey: 'base:0x222245b0ee1ee319a660a5e3d604ca0ffa352222',
    alphaId: 'ALPHA_785',
    symbol: 'NAORIS',
    name: 'Naoris Protocol',
    chainNorm: 'base',
    chainIdRaw: '8453',
    evmChainId: 8453,
    contractAddress: '0x222245b0ee1ee319a660a5e3d604ca0ffa352222',
    decimals: 18,
    listingTime: now - 74 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: true,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.095,
    marketCapUsd: 22_000_000,
    fdvUsd: 95_000_000,
    circulatingSupply: 231_500_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 380_000,
    alphaVolume24hUsd: 640_000,
    dexLiquidityUsd: 410_000,
    dexVolume24hUsd: 520_000,
    dexTurnoverToLiq24h: 1.27,
    totalSpotVol24hUsd: 1_160_000,
    totalVol24hUsd: 13_960_000,
    holdersCount: 19_200,
    buckets: naorisBuckets.buckets,
    topHoldersPreview: naorisBuckets.topHoldersPreview,
    security: makeAlphaSecurity({
      verdict: 'CAUTION',
      isProxy: true,
      cautionReasons: ['可升级代理合约(Proxy)'],
      holderCount: 19_200,
    }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Bybit', 'OKX', 'Bitget'],
      totalOiUsd: 5_400_000,
      totalPerpVol24hUsd: 12_800_000,
      oiToMcPct: 24.5,
      oiToFdvPct: 5.7,
      minFunding8h: -0.00035,
      maxFunding8h: 0.00005,
      venueQuotes: [
        { venue: 'Bybit', symbol: 'NAORISUSDT', price: 0.095, oiUsd: 2_600_000, volume24hUsd: 6_200_000, fundingRate8h: -0.00035, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'OKX', symbol: 'NAORIS-USDT-SWAP', price: 0.0951, oiUsd: 1_700_000, volume24hUsd: 4_100_000, fundingRate8h: -0.00018, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Bitget', symbol: 'NAORISUSDT', price: 0.0949, oiUsd: 1_100_000, volume24hUsd: 2_500_000, fundingRate8h: 0.00005, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Bitget-Spot', days: 74, athDrawdownPct: -52.4, volRatio7dToPeakPct: 16.2 }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 3) 45–90d watch 裸 EOA 假锁（T2 降级）
  const bareHolders: AlphaRawHolderInput[] = [
    { address: '0x3333000000000000000000000000000000000001', pct: 1.8, amount: 18_000_000, isContract: true, nonce: 1, label: 'Vesting Contract' },
    { address: '0x3333000000000000000000000000000000000002', pct: 52.0, amount: 520_000_000, isContract: false, nonce: 14 },
    { address: '0x3333000000000000000000000000000000000003', pct: 37.5, amount: 375_000_000, isContract: false, nonce: 9 },
    { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 4.2, amount: 42_000_000, isContract: false, nonce: 60 },
  ];
  const bareBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: bareHolders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 11_400,
    fdvUsd: 68_000_000,
  });
  const recBare = evaluateAlphaControlToken({
    now,
    alphaKey: 'bsc:0x333345b0ee1ee319a660a5e3d604ca0ffa353333',
    alphaId: 'ALPHA_791',
    symbol: 'BARE',
    name: 'Bare EOA Labs',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x333345b0ee1ee319a660a5e3d604ca0ffa353333',
    decimals: 18,
    listingTime: now - 58 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.068,
    marketCapUsd: 16_000_000,
    fdvUsd: 68_000_000,
    circulatingSupply: 235_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 290_000,
    alphaVolume24hUsd: 450_000,
    dexLiquidityUsd: 120_000,
    dexVolume24hUsd: 190_000,
    dexTurnoverToLiq24h: 1.58,
    totalSpotVol24hUsd: 640_000,
    totalVol24hUsd: 5_240_000,
    holdersCount: 11_400,
    buckets: bareBuckets.buckets,
    topHoldersPreview: bareBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 11_400 }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Bybit', 'Gate'],
      totalOiUsd: 3_100_000,
      totalPerpVol24hUsd: 4_600_000,
      oiToMcPct: 19.4,
      oiToFdvPct: 4.6,
      minFunding8h: 0.0001,
      maxFunding8h: 0.0002,
      venueQuotes: [
        { venue: 'Bybit', symbol: 'BAREUSDT', price: 0.068, oiUsd: 2_100_000, volume24hUsd: 3_100_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Gate', symbol: 'BARE_USDT', price: 0.0681, oiUsd: 1_000_000, volume24hUsd: 1_500_000, fundingRate8h: 0.0002, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Gate-Perp', days: 58, athDrawdownPct: -28.0, volRatio7dToPeakPct: 42.0, isSuffocatedWashout: false }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 4) 45–90d watch 待止跌/缺永续放大器样本（仅 Alpha 链上在轨）
  const waitHolders: AlphaRawHolderInput[] = [
    { address: '0x4444000000000000000000000000000000000001', pct: 86.0, amount: 860_000_000, isContract: true, nonce: 1, label: 'MultiSig Lock' },
    { address: '0x4444000000000000000000000000000000000002', pct: 5.5, amount: 55_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs },
    { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 4.0, amount: 40_000_000, isContract: false, nonce: 60 },
  ];
  const waitBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'ethereum',
    evmChainId: 1,
    holders: waitHolders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 7_900,
    fdvUsd: 35_000_000,
  });
  const recWait = evaluateAlphaControlToken({
    now,
    alphaKey: 'ethereum:0x444445b0ee1ee319a660a5e3d604ca0ffa354444',
    alphaId: 'ALPHA_802',
    symbol: 'WAITX',
    name: 'WaitX Alpha',
    chainNorm: 'ethereum',
    chainIdRaw: '1',
    evmChainId: 1,
    contractAddress: '0x444445b0ee1ee319a660a5e3d604ca0ffa354444',
    decimals: 18,
    listingTime: now - 52 * DAY_MS,
    onlineTge: true,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.035,
    marketCapUsd: 8_500_000,
    fdvUsd: 35_000_000,
    circulatingSupply: 242_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 480_000,
    alphaVolume24hUsd: 620_000,
    dexLiquidityUsd: 260_000,
    dexVolume24hUsd: 310_000,
    dexTurnoverToLiq24h: 1.19,
    totalSpotVol24hUsd: 930_000,
    totalVol24hUsd: 930_000,
    holdersCount: 7_900,
    buckets: waitBuckets.buckets,
    topHoldersPreview: waitBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 7_900 }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_alpha_only',
      hasBinancePerp: false,
      perpVenues: [],
      totalOiUsd: 0,
      totalPerpVol24hUsd: 0,
      oiToMcPct: null,
      oiToFdvPct: null,
      minFunding8h: null,
      maxFunding8h: null,
      venueQuotes: [],
    }),
    krw: makeAlphaKrw(),
    cycle: null,
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 5) 45–90d watch 不可穿透链 unpenetrated 样本（诚实标未穿透，严禁编造控盘率）
  const recUnpen = evaluateAlphaControlToken({
    now,
    alphaKey: 'citrea:0x555545b0ee1ee319a660a5e3d604ca0ffa355555',
    alphaId: 'ALPHA_809',
    symbol: 'CITRX',
    name: 'Citrea L2 Token',
    chainNorm: 'citrea',
    chainIdRaw: '5115',
    evmChainId: null,
    contractAddress: '0x555545b0ee1ee319a660a5e3d604ca0ffa355555',
    decimals: 18,
    listingTime: now - 66 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.42,
    marketCapUsd: 32_000_000,
    fdvUsd: 160_000_000,
    circulatingSupply: 76_000_000,
    totalSupply: 380_000_000,
    alphaLiquidityUsd: 350_000,
    alphaVolume24hUsd: 540_000,
    dexLiquidityUsd: null,
    dexVolume24hUsd: null,
    dexTurnoverToLiq24h: null,
    totalSpotVol24hUsd: 540_000,
    totalVol24hUsd: 6_240_000,
    holdersCount: 8_200,
    buckets: createEmptyAlphaBuckets('unpenetrated', 'none', 8_200),
    topHoldersPreview: [],
    security: makeAlphaSecurity({ verdict: 'UNKNOWN', supported: false, source: 'none', checkedAt: null }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Bybit', 'Bitget'],
      totalOiUsd: 4_200_000,
      totalPerpVol24hUsd: 5_700_000,
      oiToMcPct: 13.1,
      oiToFdvPct: 2.6,
      minFunding8h: -0.0001,
      maxFunding8h: 0.0001,
      venueQuotes: [
        { venue: 'Bybit', symbol: 'CITRXUSDT', price: 0.42, oiUsd: 2_800_000, volume24hUsd: 3_700_000, fundingRate8h: -0.0001, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Bitget', symbol: 'CITRXUSDT', price: 0.421, oiUsd: 1_400_000, volume24hUsd: 2_000_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Bybit-Linear', days: 66, athDrawdownPct: -45.0, volRatio7dToPeakPct: 25.0, isSuffocatedWashout: false }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 6) 45–90d rejected 隐藏韩所冷仓 + 韩所成交主导（T3）
  const axisHolders: AlphaRawHolderInput[] = [
    { address: '0x6666000000000000000000000000000000000001', pct: 65.0, amount: 650_000_000, isContract: true, nonce: 1, label: 'Foundation Lock' },
    { address: '0x6666000000000000000000000000000000000002', pct: 28.0, amount: 280_000_000, isContract: false, nonce: 12 },
    { address: '0xe1ccd4e89cd4f838c7f79853a25197ec8b78dd76', pct: 0.4, amount: 4_000_000, isContract: false, nonce: 42 },
  ];
  const axisBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'ethereum',
    evmChainId: 1,
    holders: axisHolders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 14_300,
    fdvUsd: 140_000_000,
    krwSpotSharePct: 58.6,
    krwSpotVol24hUsd: 1_240_000,
  });
  const recAxis = evaluateAlphaControlToken({
    now,
    alphaKey: 'ethereum:0x666645b0ee1ee319a660a5e3d604ca0ffa356666',
    alphaId: 'ALPHA_811',
    symbol: 'AXIS',
    name: 'Axis KRW Sample',
    chainNorm: 'ethereum',
    chainIdRaw: '1',
    evmChainId: 1,
    contractAddress: '0x666645b0ee1ee319a660a5e3d604ca0ffa356666',
    decimals: 18,
    listingTime: now - 68 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.14,
    marketCapUsd: 42_000_000,
    fdvUsd: 140_000_000,
    circulatingSupply: 300_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 320_000,
    alphaVolume24hUsd: 875_000,
    dexLiquidityUsd: 180_000,
    dexVolume24hUsd: 0,
    dexTurnoverToLiq24h: 0,
    totalSpotVol24hUsd: 2_115_000,
    totalVol24hUsd: 5_915_000,
    holdersCount: 14_300,
    buckets: axisBuckets.buckets,
    topHoldersPreview: axisBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 14_300 }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Bybit', 'OKX'],
      totalOiUsd: 3_600_000,
      totalPerpVol24hUsd: 3_800_000,
      oiToMcPct: 8.6,
      oiToFdvPct: 2.6,
      venueQuotes: [
        { venue: 'Bybit', symbol: 'AXISUSDT', price: 0.14, oiUsd: 2_200_000, volume24hUsd: 2_300_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'OKX', symbol: 'AXIS-USDT-SWAP', price: 0.1402, oiUsd: 1_400_000, volume24hUsd: 1_500_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw({
      krwSpotVol24hUsd: 1_240_000,
      krwSpotSharePct: 58.6,
      krwTotalVolSharePct: 21.0,
      krwPremiumPct: 2.4,
      venues: [
        { venue: 'upbit', priceUsd: 0.1434, volume24hUsd: 840_000, warning: false },
        { venue: 'bithumb', priceUsd: 0.1431, volume24hUsd: 400_000, warning: false },
      ],
    }),
    cycle: makeWashoutCycle({ source: 'Gate-Spot', days: 68, athDrawdownPct: -42.0, volRatio7dToPeakPct: 35.0, isSuffocatedWashout: false }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 7) 45–90d rejected 跨链桥假象（BRIDGE_FAKE_CONTROL）
  const crossHolders: AlphaRawHolderInput[] = [
    { address: '0x7777000000000000000000000000000000000001', pct: 91.5, amount: 915_000_000, isContract: true, nonce: 1, label: 'LayerZero OFT Bridge Escrow' },
    { address: '0x7777000000000000000000000000000000000002', pct: 4.5, amount: 45_000_000, isContract: true, nonce: 1, label: 'Ecosystem Lock' },
  ];
  const crossBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: crossHolders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 9_800,
    fdvUsd: 80_000_000,
  });
  const recCross = evaluateAlphaControlToken({
    now,
    alphaKey: 'bsc:0x777745b0ee1ee319a660a5e3d604ca0ffa357777',
    alphaId: 'ALPHA_814',
    symbol: 'CROSS',
    name: 'Cross Bridge L1',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x777745b0ee1ee319a660a5e3d604ca0ffa357777',
    decimals: 18,
    listingTime: now - 55 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.08,
    marketCapUsd: 21_000_000,
    fdvUsd: 80_000_000,
    circulatingSupply: 262_500_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 260_000,
    alphaVolume24hUsd: 480_000,
    dexLiquidityUsd: 160_000,
    dexVolume24hUsd: 240_000,
    dexTurnoverToLiq24h: 1.5,
    totalSpotVol24hUsd: 720_000,
    totalVol24hUsd: 4_120_000,
    holdersCount: 9_800,
    buckets: crossBuckets.buckets,
    topHoldersPreview: crossBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 9_800 }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Bybit', 'Gate'],
      totalOiUsd: 2_400_000,
      totalPerpVol24hUsd: 3_400_000,
      oiToMcPct: 11.4,
      oiToFdvPct: 3.0,
      venueQuotes: [
        { venue: 'Bybit', symbol: 'CROSSUSDT', price: 0.08, oiUsd: 1_600_000, volume24hUsd: 2_300_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Gate', symbol: 'CROSS_USDT', price: 0.0801, oiUsd: 800_000, volume24hUsd: 1_100_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Gate-Spot', days: 55, athDrawdownPct: -39.0, volRatio7dToPeakPct: 28.0, isSuffocatedWashout: false }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 8) 45–90d rejected 可增发合约后门（T4）
  const recMint = evaluateAlphaControlToken({
    now,
    alphaKey: 'bsc:0x888845b0ee1ee319a660a5e3d604ca0ffa358888',
    alphaId: 'ALPHA_819',
    symbol: 'MINTX',
    name: 'Mintable Trap',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x888845b0ee1ee319a660a5e3d604ca0ffa358888',
    decimals: 18,
    listingTime: now - 79 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.025,
    marketCapUsd: 10_000_000,
    fdvUsd: 50_000_000,
    circulatingSupply: 400_000_000,
    totalSupply: 2_000_000_000,
    alphaLiquidityUsd: 240_000,
    alphaVolume24hUsd: 420_000,
    dexLiquidityUsd: 130_000,
    dexVolume24hUsd: 150_000,
    dexTurnoverToLiq24h: 1.15,
    totalSpotVol24hUsd: 570_000,
    totalVol24hUsd: 3_570_000,
    holdersCount: 6_500,
    buckets: btwBuckets.buckets,
    topHoldersPreview: btwBuckets.topHoldersPreview,
    security: makeAlphaSecurity({
      verdict: 'CRITICAL_TRAP',
      isMintable: true,
      transferPausable: true,
      criticalReasons: ['可任意增发', '可暂停转账'],
      holderCount: 6_500,
    }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Gate'],
      totalOiUsd: 1_800_000,
      totalPerpVol24hUsd: 3_000_000,
      oiToMcPct: 18.0,
      oiToFdvPct: 3.6,
      venueQuotes: [
        { venue: 'Gate', symbol: 'MINTX_USDT', price: 0.025, oiUsd: 1_800_000, volume24hUsd: 3_000_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Gate-Spot', days: 79, athDrawdownPct: -48.0, volRatio7dToPeakPct: 19.0 }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 9) 45–90d rejected 百倍墓地（T6）
  const recCoai = evaluateAlphaControlToken({
    now,
    alphaKey: 'bsc:0x999945b0ee1ee319a660a5e3d604ca0ffa359999',
    alphaId: 'ALPHA_824',
    symbol: 'COAI',
    name: 'ChainOpera Graveyard',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x999945b0ee1ee319a660a5e3d604ca0ffa359999',
    decimals: 18,
    listingTime: now - 84 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: true,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.18,
    marketCapUsd: 34_000_000,
    fdvUsd: 180_000_000,
    circulatingSupply: 188_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 310_000,
    alphaVolume24hUsd: 780_000,
    dexLiquidityUsd: 210_000,
    dexVolume24hUsd: 340_000,
    dexTurnoverToLiq24h: 1.62,
    totalSpotVol24hUsd: 1_120_000,
    totalVol24hUsd: 18_120_000,
    holdersCount: 52_000,
    buckets: btwBuckets.buckets,
    topHoldersPreview: btwBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 52_000 }),
    perp: makeAlphaPerp({
      windowStage: 'window_b',
      hasBinancePerp: true,
      perpVenues: ['Binance', 'Bybit'],
      totalOiUsd: 9_200_000,
      totalPerpVol24hUsd: 17_000_000,
      oiToMcPct: 27.1,
      oiToFdvPct: 5.1,
      venueQuotes: [
        { venue: 'Binance', symbol: 'COAIUSDT', price: 0.18, oiUsd: 6_200_000, volume24hUsd: 11_500_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Bybit', symbol: 'COAIUSDT', price: 0.1802, oiUsd: 3_000_000, volume24hUsd: 5_500_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({
      source: 'Binance-Perp',
      days: 84,
      ath: 1.52,
      atl: 0.031,
      rawMaxPumpX: 49.0,
      cleanMaxPumpX: 46.2,
      closeMaxPumpX: 44.5,
      athDrawdownPct: -88.2,
      volRatio7dToPeakPct: 6.2,
      isGraveyard: true,
      isSuffocatedWashout: false,
    }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 10) 30d 跨窗样本（默认 45–90d 隐藏，切 30–120d / 0–45d 可见）
  const recNew30 = evaluateAlphaControlToken({
    now,
    alphaKey: 'base:0xaaaa45b0ee1ee319a660a5e3d604ca0ffa35aaaa',
    alphaId: 'ALPHA_850',
    symbol: 'NEW30',
    name: 'Fresh 30d Alpha',
    chainNorm: 'base',
    chainIdRaw: '8453',
    evmChainId: 8453,
    contractAddress: '0xaaaa45b0ee1ee319a660a5e3d604ca0ffa35aaaa',
    decimals: 18,
    listingTime: now - 30 * DAY_MS,
    onlineTge: true,
    onlineAirdrop: true,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.045,
    marketCapUsd: 12_000_000,
    fdvUsd: 45_000_000,
    circulatingSupply: 266_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 360_000,
    alphaVolume24hUsd: 690_000,
    dexLiquidityUsd: 210_000,
    dexVolume24hUsd: 290_000,
    dexTurnoverToLiq24h: 1.38,
    totalSpotVol24hUsd: 980_000,
    totalVol24hUsd: 9_480_000,
    holdersCount: 16_800,
    buckets: btwBuckets.buckets,
    topHoldersPreview: btwBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 16_800 }),
    perp: makeAlphaPerp({
      windowStage: 'window_a_perp',
      hasBinancePerp: false,
      perpVenues: ['Bybit', 'Bitget'],
      totalOiUsd: 3_800_000,
      totalPerpVol24hUsd: 8_500_000,
      oiToMcPct: 31.7,
      oiToFdvPct: 8.4,
      venueQuotes: [
        { venue: 'Bybit', symbol: 'NEW30USDT', price: 0.045, oiUsd: 2_300_000, volume24hUsd: 5_200_000, fundingRate8h: -0.0005, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Bitget', symbol: 'NEW30USDT', price: 0.0451, oiUsd: 1_500_000, volume24hUsd: 3_300_000, fundingRate8h: -0.0002, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Bitget-Spot', days: 30, athDrawdownPct: -44.0, volRatio7dToPeakPct: 14.5 }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  // 11) 120d 跨窗样本（默认 45–90d 隐藏，切 30–120d / 90–180d 可见）
  const recOld120 = evaluateAlphaControlToken({
    now,
    alphaKey: 'ethereum:0xbbbb45b0ee1ee319a660a5e3d604ca0ffa35bbbb',
    alphaId: 'ALPHA_710',
    symbol: 'OLD120',
    name: 'Mature 120d Alpha',
    chainNorm: 'ethereum',
    chainIdRaw: '1',
    evmChainId: 1,
    contractAddress: '0xbbbb45b0ee1ee319a660a5e3d604ca0ffa35bbbb',
    decimals: 18,
    listingTime: now - 120 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.095,
    marketCapUsd: 28_000_000,
    fdvUsd: 95_000_000,
    circulatingSupply: 294_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 390_000,
    alphaVolume24hUsd: 510_000,
    dexLiquidityUsd: 320_000,
    dexVolume24hUsd: 430_000,
    dexTurnoverToLiq24h: 1.34,
    totalSpotVol24hUsd: 940_000,
    totalVol24hUsd: 11_440_000,
    holdersCount: 27_400,
    buckets: naorisBuckets.buckets,
    topHoldersPreview: naorisBuckets.topHoldersPreview,
    security: makeAlphaSecurity({ holderCount: 27_400 }),
    perp: makeAlphaPerp({
      windowStage: 'window_b',
      hasBinancePerp: true,
      perpVenues: ['Binance', 'OKX'],
      totalOiUsd: 6_800_000,
      totalPerpVol24hUsd: 10_500_000,
      oiToMcPct: 24.3,
      oiToFdvPct: 7.2,
      venueQuotes: [
        { venue: 'Binance', symbol: 'OLD120USDT', price: 0.095, oiUsd: 4_500_000, volume24hUsd: 7_000_000, fundingRate8h: -0.0003, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'OKX', symbol: 'OLD120-USDT-SWAP', price: 0.0951, oiUsd: 2_300_000, volume24hUsd: 3_500_000, fundingRate8h: -0.0001, fundingIntervalHours: 8, compressed1h: false },
      ],
    }),
    krw: makeAlphaKrw(),
    cycle: makeWashoutCycle({ source: 'Binance-Perp', days: 120, athDrawdownPct: -55.0, volRatio7dToPeakPct: 12.1 }),
    unlockLinkage: EMPTY_UNLOCK,
    discoveredAt: now - 600_000,
    deepScannedAt: now - 300_000,
  });

  const recMagma = (() => {
    const magmaHolders: AlphaRawHolderInput[] = [
      { address: `0x${'1'.padStart(64, 'a')}`, pct: 2.2, label: 'Binance Custody' },
      { address: `0x${'2'.padStart(64, 'a')}`, pct: 1.8, label: 'Cetus LP Pool' },
      ...Array.from({ length: 48 }, (_, i) => ({
        address: `0x${String(i + 3).padStart(64, 'a')}`,
        pct: 93.2 / 48,
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        address: `0x${String(i + 51).padStart(64, 'a')}`,
        pct: 2.8 / 50,
      })),
    ];
    const magmaBuckets = classifyAlphaHolderBuckets({
      chainNorm: 'sui',
      evmChainId: null,
      holders: magmaHolders,
      penetrationSource: 'okx_web3',
      rpcAttempted: false,
      rpcSucceeded: false,
      holderCount: 18_500,
      fdvUsd: 100_000_000,
    });
    return evaluateAlphaControlToken({
      now,
      alphaKey: 'sui:0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA',
      alphaId: 'ALPHA_498',
      symbol: 'MAGMA',
      name: 'Magma Finance',
      chainNorm: 'sui',
      chainIdRaw: 'CT_784',
      evmChainId: null,
      contractAddress: '0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA',
      decimals: 9,
      listingTime: now - 295 * DAY_MS,
      trackPool: 'old_washout',
      onlineTge: false,
      onlineAirdrop: false,
      alphaStatus: 'ACTIVE',
      listingCex: false,
      cexCoinName: null,
      hasPriceMatchedBnSpot: false,
      bnTags: [],
      priceUsd: 0.20,
      marketCapUsd: 24_000_000,
      fdvUsd: 100_000_000,
      circulatingSupply: 120_000_000,
      totalSupply: 500_000_000,
      alphaLiquidityUsd: 380_000,
      alphaVolume24hUsd: 420_000,
      dexLiquidityUsd: 260_000,
      dexVolume24hUsd: 280_000,
      dexTurnoverToLiq24h: 1.08,
      totalSpotVol24hUsd: 700_000,
      totalVol24hUsd: 2_800_000,
      holdersCount: 18_500,
      buckets: magmaBuckets.buckets,
      topHoldersPreview: magmaBuckets.topHoldersPreview,
      security: makeAlphaSecurity({ source: 'goplus_sui', isMintable: false, isBlacklisted: false, holderCount: 18_500 }),
      perp: makeAlphaPerp({
        windowStage: 'window_b',
        hasBinancePerp: true,
        perpVenues: ['Binance', 'Bybit', 'Bitget', 'Gate'],
        totalOiUsd: 6_200_000,
        totalPerpVol24hUsd: 2_100_000,
        oiToMcPct: 25.8,
        oiToFdvPct: 6.2,
        venueQuotes: [
          { venue: 'Binance', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 2_800_000, volume24hUsd: 1_500_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
          { venue: 'Bybit', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 1_200_000, volume24hUsd: 300_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
          { venue: 'Bitget', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 1_200_000, volume24hUsd: 200_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
          { venue: 'Gate', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 1_000_000, volume24hUsd: 100_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
        ],
      }),
      krw: makeAlphaKrw(),
      cycle: makeWashoutCycle({ source: 'Bitget-Spot', days: 295, closeMaxPumpX: 9.64, athDrawdownPct: -76.0, volRatio7dToPeakPct: 13.5, isGraveyard: false, isSuffocatedWashout: true }),
      unlockLinkage: EMPTY_UNLOCK,
      discoveredAt: now - 600_000,
      deepScannedAt: now - 300_000,
    });
  })();

  const recSuiWatch = (() => {
    const holders: AlphaRawHolderInput[] = [
      { address: `0x${'1'.padStart(64, 'b')}`, pct: 7.5, label: 'Turbos Pool' },
      ...Array.from({ length: 49 }, (_, i) => ({
        address: `0x${String(i + 2).padStart(64, 'b')}`,
        pct: 89.0 / 49,
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        address: `0x${String(i + 51).padStart(64, 'b')}`,
        pct: 3.5 / 50,
      })),
    ];
    const buckets = classifyAlphaHolderBuckets({
      chainNorm: 'sui',
      evmChainId: null,
      holders,
      penetrationSource: 'okx_web3',
      rpcAttempted: false,
      rpcSucceeded: false,
      holderCount: 12_000,
      fdvUsd: 60_000_000,
    });
    return evaluateAlphaControlToken({
      now,
      alphaKey: 'sui:0x8888000000000000000000000000000000000000000000000000000000000240::suiw::SUIW',
      alphaId: 'ALPHA_510',
      symbol: 'SUIW',
      name: 'Sui Dex Heavy Watch',
      chainNorm: 'sui',
      chainIdRaw: 'CT_784',
      evmChainId: null,
      contractAddress: '0x8888000000000000000000000000000000000000000000000000000000000240::suiw::SUIW',
      decimals: 9,
      listingTime: now - 240 * DAY_MS,
      trackPool: 'old_washout',
      onlineTge: false,
      onlineAirdrop: false,
      alphaStatus: 'ACTIVE',
      listingCex: false,
      cexCoinName: null,
      hasPriceMatchedBnSpot: false,
      bnTags: [],
      priceUsd: 0.08,
      marketCapUsd: 16_000_000,
      fdvUsd: 60_000_000,
      circulatingSupply: 200_000_000,
      totalSupply: 750_000_000,
      alphaLiquidityUsd: 350_000,
      alphaVolume24hUsd: 400_000,
      dexLiquidityUsd: 500_000,
      dexVolume24hUsd: 550_000,
      dexTurnoverToLiq24h: 1.1,
      totalSpotVol24hUsd: 950_000,
      totalVol24hUsd: 3_450_000,
      holdersCount: 12_000,
      buckets: buckets.buckets,
      topHoldersPreview: buckets.topHoldersPreview,
      security: makeAlphaSecurity({ source: 'goplus_sui', isMintable: false, isBlacklisted: false }),
      perp: makeAlphaPerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit', 'Gate'], totalOiUsd: 1_800_000, totalPerpVol24hUsd: 2_500_000 }),
      krw: makeAlphaKrw(),
      cycle: makeWashoutCycle({ source: 'Gate-Spot', days: 240, closeMaxPumpX: 7.2, athDrawdownPct: -68.0, volRatio7dToPeakPct: 16.0, isGraveyard: false, isSuffocatedWashout: true }),
      unlockLinkage: EMPTY_UNLOCK,
      discoveredAt: now - 600_000,
      deepScannedAt: now - 300_000,
    });
  })();

  return [recBtw, recNaoris, recBare, recWait, recUnpen, recAxis, recCross, recMint, recCoai, recNew30, recOld120, recMagma, recSuiWatch];
}

const syntheticAlphaRecords = buildSyntheticAlphaSamples();
trStore.upsertAlphaControlSnapshots(syntheticAlphaRecords);
trStore.saveAlphaControlMeta({
  lastDiscoveryAt: now - 600_000,
  lastDeepScanAt: now - 300_000,
  universeTotal: 420,
  inWindow45_90Count: syntheticAlphaRecords.filter(r => r.inDefaultWindow).length,
  sources: [
    { key: 'alpha_list', label: 'Binance Alpha 列表', ok: true, degraded: false, at: now - 600_000, cooldownUntil: null, detail: '离线合成 11 枚样本（含 45–90d 与 30d/120d）', error: null },
    { key: 'goplus', label: 'GoPlus 合约安全', ok: true, degraded: false, at: now - 300_000, cooldownUntil: null, detail: '离线替身正常', error: null },
    { key: 'okx_web3', label: 'OKX Web3 Top100', ok: true, degraded: false, at: now - 300_000, cooldownUntil: null, detail: '离线替身正常', error: null },
    { key: 'evm_rpc', label: 'EVM 公共 RPC', ok: true, degraded: false, at: now - 300_000, cooldownUntil: null, detail: 'ETH/BSC/Base 离线替身正常', error: null },
    { key: 'daily_klines', label: '500d 日线 K 线', ok: true, degraded: false, at: now - 300_000, cooldownUntil: null, detail: '离线替身正常', error: null },
  ],
  updatedAt: now - 300_000,
});

function makeSyntheticBars(tokenId: string, mode: 'distribution' | 'squeeze') {
  const hour = 3_600_000;
  const baseTs = Math.floor(now / hour) * hour;
  const bars = [];
  for (let i = 48; i >= 0; i--) {
    const ts = baseTs - i * hour;
    const progress = (48 - i) / 48;
    const price = mode === 'distribution'
      ? (i > 6 ? 1.15 + progress * 0.72 : 1.84 - (6 - i) * 0.015)
      : (i > 12 ? 0.055 - progress * 0.016 : 0.039 + Math.sin(i) * 0.0005);
    const oiBn = mode === 'distribution'
      ? (i > 4 ? 120_000_000 + progress * 20_000_000 : 138_000_000 * (1 - (5 - i) * 0.045))
      : 45_000_000 + progress * 14_000_000;
    const oiOkx = oiBn * 0.55;
    const fr = mode === 'distribution'
      ? (i > 4 ? 0.00065 : -0.00005)
      : -0.00068;
    for (const [ex, oi] of [['binance', oiBn], ['okx', oiOkx]] as const) {
      bars.push({
        tokenId,
        exchange: ex,
        interval: '1h' as const,
        bucketTs: ts,
        closePrice: Number(price.toFixed(5)),
        oiCoin: Math.round(oi),
        oiUsd: Math.round(oi * price),
        fundingRate8h: fr,
        volumeUsd: 8_500_000,
      });
    }
  }
  return bars;
}

const clients: TokenRegimeClients = {
  async fetchBulkPerpMarkets() {
    return {
      rows: [
        { exchange: 'binance', symbol: 'ONDOUSDT', base: 'ONDO', price: 1.75, change24hPct: -1.4, fundingRate8h: -0.00005, fundingAnnualizedPct: -5.5, oiCoin: 108_000_000, oiUsd: 189_000_000, volume24hUsd: 260_000_000, updatedAt: now },
        { exchange: 'okx', symbol: 'ONDO-USDT-SWAP', base: 'ONDO', price: 1.752, change24hPct: -1.2, fundingRate8h: -0.00004, fundingAnnualizedPct: -4.4, oiCoin: 59_000_000, oiUsd: 103_000_000, volume24hUsd: 110_000_000, updatedAt: now },
        { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', price: 0.0392, change24hPct: 1.1, fundingRate8h: -0.00068, fundingAnnualizedPct: -74.5, oiCoin: 59_000_000, oiUsd: 2_312_800, volume24hUsd: 14_200_000, updatedAt: now },
        { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', price: 0.0391, change24hPct: 0.9, fundingRate8h: -0.00062, fundingAnnualizedPct: -67.9, oiCoin: 32_500_000, oiUsd: 1_270_750, volume24hUsd: 6_800_000, updatedAt: now },
        { exchange: 'bybit', symbol: 'STRNUSDT', base: 'STRN', price: 0.84, change24hPct: 14.5, fundingRate8h: 0.00072, fundingAnnualizedPct: 78.8, oiCoin: 42_000_000, oiUsd: 35_280_000, volume24hUsd: 88_000_000, updatedAt: now },
        { exchange: 'gate', symbol: 'STRN_USDT', base: 'STRN', price: 0.842, change24hPct: 14.8, fundingRate8h: 0.00025, fundingAnnualizedPct: 27.4, oiCoin: 11_000_000, oiUsd: 9_262_000, volume24hUsd: 19_000_000, updatedAt: now },
      ],
      venueStatus: {
        okx: { ok: true, at: now, cooldownUntil: null, error: null },
        bybit: { ok: true, at: now, cooldownUntil: null, error: null },
        gate: { ok: true, at: now, cooldownUntil: null, error: null },
        hyperliquid: { ok: true, at: now, cooldownUntil: null, error: null },
        binance: { ok: true, at: now, cooldownUntil: null, error: null },
      },
    };
  },
  async fetchBinanceOpenInterestBatch() {
    return new Map([['ONDO', 108_000_000], ['CAP', 59_000_000]]);
  },
  async fetchTokenPerpHistory(tokenId, symbol) {
    const mode = symbol === 'ONDO' ? 'distribution' : 'squeeze';
    const bars = makeSyntheticBars(tokenId, mode);
    return [
      { exchange: 'binance', ok: true, bars: bars.filter(b => b.exchange === 'binance'), latestOiCoin: bars.filter(b => b.exchange === 'binance').at(-1)?.oiCoin ?? null, latestFunding8h: mode === 'distribution' ? -0.00005 : -0.00068, error: null },
      { exchange: 'okx', ok: true, bars: bars.filter(b => b.exchange === 'okx'), latestOiCoin: bars.filter(b => b.exchange === 'okx').at(-1)?.oiCoin ?? null, latestFunding8h: mode === 'distribution' ? -0.00004 : -0.00062, error: null },
      { exchange: 'bybit', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: '离线替身：未收录' },
    ];
  },
  async scanErc20Transfers(params) {
    if (params.tokenAddress === ONDO_ADDR) {
      return {
        ok: true,
        events: [
          // 做市商向 Binance 热钱包充所
          { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'aa'.repeat(32)}`, logIndex: 1, blockNumber: 22_000_100, timestamp: now - 1_800_000, fromAddress: MM_ADDR, toAddress: BN_HOT, amountTokens: 280_000 },
          // Binance 内部热钱包归集（必须剔除）
          { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'bb'.repeat(32)}`, logIndex: 2, blockNumber: 22_000_105, timestamp: now - 900_000, fromAddress: BN_HOT, toAddress: BN_HOT2, amountTokens: 600_000 },
        ],
        lastBlock: 22_000_110,
        lastBlockHash: `0x${'cc'.repeat(32)}`,
        reorgDetected: false,
        truncated: false,
        endpointLabel: 'offline-mock-rpc',
        error: null,
      };
    }
    return {
      ok: true,
      events: [
        { chainId: 1, tokenAddress: CAP_ADDR, txHash: `0x${'dd'.repeat(32)}`, logIndex: 1, blockNumber: 22_000_108, timestamp: now - 2_400_000, fromAddress: BN_HOT, toAddress: '0x2222222222222222222222222222222222223333', amountTokens: 3_500_000 },
      ],
      lastBlock: 22_000_110,
      lastBlockHash: `0x${'cc'.repeat(32)}`,
      reorgDetected: false,
      truncated: false,
      endpointLabel: 'offline-mock-rpc',
      error: null,
    };
  },
  async fetchHolders(params) {
    return {
      ok: true,
      sourceMode: params.tokenAddress === ONDO_ADDR ? 'blockscout_v2' : 'rpc_multicall3',
      totalSupply: 10_000_000_000,
      holders: [
        { address: MM_ADDR, balanceTokens: 480_000_000, sharePct: 4.8 },
        { address: BN_HOT, balanceTokens: 310_000_000, sharePct: 3.1 },
        { address: '0x3333333333333333333333333333333333334444', balanceTokens: 215_000_000, sharePct: 2.15 },
      ],
      error: null,
      blockscoutCooldownUntil: null,
    };
  },
  async fetchDexScreenerBatch() {
    const byAddress = new Map();
    byAddress.set(ONDO_ADDR, {
      liquidityUsd: 6_200_000,
      volumeM5: 185_000,
      volumeH1: 2_450_000,
      volumeH6: 11_800_000,
      volumeH24: 38_400_000,
      buysM5: 18,
      sellsM5: 36,
      buysH1: 112,
      sellsH1: 198,
      buysH24: 1820,
      sellsH24: 2650,
      fdvUsd: 17_500_000_000,
      pools: [{
        dexId: 'uniswap',
        pairAddress: '0x9999999999999999999999999999999999991111',
        chainId: 1,
        quoteSymbol: 'WETH',
        priceUsd: 1.75,
        liquidityUsd: 6_200_000,
        volumeM5: 185_000,
        volumeH1: 2_450_000,
        volumeH6: 11_800_000,
        volumeH24: 38_400_000,
        buysM5: 18,
        sellsM5: 36,
        buysH1: 112,
        sellsH1: 198,
        buysH24: 1820,
        sellsH24: 2650,
        fdvUsd: 17_500_000_000,
      }],
    });
    return { byAddress, error: null };
  },
  async fetchLlamaValuation(slug) {
    if (slug === 'ondo-finance') {
      return { ok: true, tvlUsd: 620_000_000, fdvUsd: 17_500_000_000, mcapUsd: 2_500_000_000, source: 'DefiLlama', error: null };
    }
    return { ok: true, tvlUsd: 18_500_000, fdvUsd: 392_000_000, mcapUsd: 82_000_000, source: 'DefiLlama', error: null };
  },
  async searchCandidates(query) {
    const sym = query.trim().toUpperCase();
    return {
      query,
      contracts: [
        {
          chainId: 1,
          chainName: 'ETH',
          tokenAddress: '0x5555555555555555555555555555555555556666',
          symbol: sym,
          name: `${sym} Token`,
          liquidityUsd: 3_400_000,
          priceUsd: 0.84,
          dexId: 'uniswap',
          pairAddress: '0x7777777777777777777777777777777777778888',
          fdvUsd: 840_000_000,
        },
      ],
      protocols: [
        { slug: sym.toLowerCase(), name: `${sym} Protocol`, symbol: sym, tvlUsd: 45_000_000, category: 'DeFi' },
      ],
      errors: [],
    };
  },
  getCooldownSnapshot: () => ({}),
  close: async () => {},
};

const feed = createTokenRegimeFeed({
  dir,
  store: trStore,
  clients,
  alertRobotName: '离线预览飞书机器人',
  alertNotify: () => true,
  alertSendTest: async () => {},
});

await feed.refreshNow();

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs'],
  ...demoHttp(executor, {
    modules: [tokenRegimeHttp({
      state: opts => feed.stateView(opts),
      detail: (id, r, iv, opts) => feed.detailView(id, r, iv, opts),
      alphaControl: (q, opts) => feed.alphaControlView(q, opts),
      refreshAlphaControl: (inp, sig) => feed.refreshAlphaControl(inp, sig),
      search: (q, sig) => feed.searchCandidates(q, sig),
      refresh: (tid, sig) => feed.refreshNow(tid, sig),
      saveWatchedToken: inp => feed.saveWatchedToken(inp),
      deleteWatchedToken: id => feed.deleteWatchedToken(id),
      saveAddressTag: inp => feed.saveAddressTag(inp),
      deleteAddressTag: (cid, addr, tid) => feed.deleteAddressTag(cid, addr, tid),
      saveUnlockEvent: inp => feed.saveUnlockEvent(inp),
      deleteUnlockEvent: id => feed.deleteUnlockEvent(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    })],
    flags: { tokenRegime: true },
  }),
  startedMessage: `币种阶段研判离线预览已启动，数据目录 ${dir}`,
  background: context => [feed.loop(context)],
  onStopping: () => { feed.shutdown(); },
  onStopped: async () => { feed.close(); },
});

let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim(); } catch { await new Promise(r => setTimeout(r, 50)); }
}
process.stdout.write(`登录并打开币种阶段研判页：${link}#/token-regime\n`);

const stop = () => {
  void run.shutdown('signal').finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
