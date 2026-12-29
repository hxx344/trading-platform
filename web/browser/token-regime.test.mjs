// 币种阶段与见顶见底研判页真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP）。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import {
  classifyAlphaHolderBuckets,
  createEmptyAlphaBuckets,
  evaluateAlphaControlToken,
} from '../../src/token-regime/alpha-control-rules.ts';
import { BUILTIN_CEX_SEEDS } from '../../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../../src/token-regime/feed.ts';
import { tokenRegimeHttp } from '../../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../../src/token-regime/store.ts';
import { hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

const ONDO_ADDR = '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3';
const BTW_ADDR = '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa';
const MM_ADDR = '0x111111111111111111111111111111111111abcd';
const BN_HOT = BUILTIN_CEX_SEEDS[0].address;
const BN_HOT2 = BUILTIN_CEX_SEEDS[1].address;

function seedAlphaControlFixtures(store, clock) {
  const DAY_MS = 86_400_000;
  const clusterTs = clock - 35 * DAY_MS;
  const emptyUnlock = {
    watchedTokenId: null,
    externalReal30dPct: null,
    externalReal90dPct: null,
    externalReal90dTokens: 0,
    nominal90dTokens: 0,
    nextRealUnlockAt: null,
  };
  const cleanSec = (overrides = {}) => ({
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
    checkedAt: clock - 300_000,
    ...overrides,
  });
  const basePerp = (overrides = {}) => ({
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
    venueQuotes: [],
    ...overrides,
  });
  const baseKrw = (overrides = {}) => ({
    krwSpotVol24hUsd: 0,
    krwSpotSharePct: 0,
    krwTotalVolSharePct: 0,
    krwPremiumPct: null,
    upbitWarning: false,
    krwCollisionIgnored: false,
    venues: [],
    ...overrides,
  });
  const baseCycle = (overrides = {}) => ({
    source: 'Binance-Perp',
    days: 62,
    firstDate: '2026-10-10',
    ath: 0.032,
    athDate: '2026-10-18',
    atl: 0.011,
    atlDate: '2026-12-01',
    rawMaxPumpX: 2.9,
    cleanMaxPumpX: 2.4,
    closeMaxPumpX: 2.1,
    closeLowDate: '2026-10-11',
    closeHighDate: '2026-10-18',
    runupFrom180dLowX: 1.12,
    athDrawdownPct: -61.5,
    pricePos30dPct: 14.2,
    volRatio7dToPeakPct: 8.4,
    isGraveyard: false,
    isExtended180d: false,
    isSuffocatedWashout: true,
    ...overrides,
  });

  const btwBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: [
      { address: '0x76d7753100000000000000000000000000000001', pct: 80.0, amount: 8_000_000_000, isContract: true, nonce: 1, label: 'BSC Vesting Vault' },
      { address: '0xcd3e5e5c00000000000000000000000000000002', pct: 12.1, amount: 1_210_000_000, isContract: true, nonce: 1, label: 'Gnosis Safe 4/6' },
      { address: '0xbd53000000000000000000000000000000000010', pct: 3.1, amount: 310_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs },
      { address: '0x9948000000000000000000000000000000000011', pct: 2.9, amount: 290_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 120_000 },
      { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 1.0, amount: 100_000_000, isContract: false, nonce: 60 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 44_865,
    fdvUsd: 120_000_000,
    krwSpotSharePct: 0,
    krwSpotVol24hUsd: 0,
  });
  const recBtw = evaluateAlphaControlToken({
    now: clock,
    alphaKey: `bsc:${BTW_ADDR}`,
    alphaId: 'ALPHA_778',
    symbol: 'BTW',
    name: 'Bitway',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: BTW_ADDR,
    decimals: 18,
    listingTime: clock - 62 * DAY_MS,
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
    security: cleanSec({ holderCount: 44_865 }),
    perp: basePerp(),
    krw: baseKrw(),
    cycle: baseCycle(),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const naorisBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'base',
    evmChainId: 8453,
    holders: [
      { address: '0x2222000000000000000000000000000000000001', pct: 74.5, amount: 745_000_000, isContract: true, nonce: 1, label: 'Treasury Timelock' },
      { address: '0x2222000000000000000000000000000000000002', pct: 15.0, amount: 150_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs },
      { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 6.2, amount: 62_000_000, isContract: false, nonce: 80 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 19_200,
    fdvUsd: 95_000_000,
  });
  const recNaoris = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'base:0x222245b0ee1ee319a660a5e3d604ca0ffa352222',
    alphaId: 'ALPHA_785',
    symbol: 'NAORIS',
    name: 'Naoris Protocol',
    chainNorm: 'base',
    chainIdRaw: '8453',
    evmChainId: 8453,
    contractAddress: '0x222245b0ee1ee319a660a5e3d604ca0ffa352222',
    decimals: 18,
    listingTime: clock - 74 * DAY_MS,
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
    security: cleanSec({ verdict: 'CAUTION', isProxy: true, cautionReasons: ['可升级代理合约(Proxy)'] }),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit', 'OKX'] }),
    krw: baseKrw(),
    cycle: baseCycle({ days: 74 }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const bareBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: [
      { address: '0x3333000000000000000000000000000000000001', pct: 1.8, amount: 18_000_000, isContract: true, nonce: 1 },
      { address: '0x3333000000000000000000000000000000000002', pct: 55.0, amount: 550_000_000, isContract: false, nonce: 14 },
      { address: '0x3333000000000000000000000000000000000003', pct: 34.0, amount: 340_000_000, isContract: false, nonce: 9 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 11_400,
    fdvUsd: 68_000_000,
  });
  const recBare = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'bsc:0x333345b0ee1ee319a660a5e3d604ca0ffa353333',
    alphaId: 'ALPHA_791',
    symbol: 'BARE',
    name: 'Bare EOA Labs',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x333345b0ee1ee319a660a5e3d604ca0ffa353333',
    decimals: 18,
    listingTime: clock - 58 * DAY_MS,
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
    security: cleanSec(),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit'] }),
    krw: baseKrw(),
    cycle: baseCycle({ days: 58, isSuffocatedWashout: false }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const recUnpen = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'citrea:0x555545b0ee1ee319a660a5e3d604ca0ffa355555',
    alphaId: 'ALPHA_809',
    symbol: 'CITRX',
    name: 'Citrea L2 Token',
    chainNorm: 'citrea',
    chainIdRaw: '5115',
    evmChainId: null,
    contractAddress: '0x555545b0ee1ee319a660a5e3d604ca0ffa355555',
    decimals: 18,
    listingTime: clock - 66 * DAY_MS,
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
    security: cleanSec({ verdict: 'UNKNOWN', supported: false, source: 'none', checkedAt: null }),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit'] }),
    krw: baseKrw(),
    cycle: baseCycle({ days: 66, isSuffocatedWashout: false }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const recSol = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'solana:So11111111111111111111111111111111111111112',
    alphaId: 'ALPHA_810',
    symbol: 'SOLX',
    name: 'Solana Alpha Coin',
    chainNorm: 'solana',
    chainIdRaw: 'CT_501',
    evmChainId: null,
    contractAddress: 'So11111111111111111111111111111111111111112',
    decimals: 9,
    listingTime: clock - 60 * DAY_MS,
    onlineTge: false,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.15,
    marketCapUsd: 18_000_000,
    fdvUsd: 75_000_000,
    circulatingSupply: 120_000_000,
    totalSupply: 500_000_000,
    alphaLiquidityUsd: 350_000,
    alphaVolume24hUsd: 620_000,
    dexLiquidityUsd: 240_000,
    dexVolume24hUsd: 400_000,
    dexTurnoverToLiq24h: 1.67,
    totalSpotVol24hUsd: 1_020_000,
    totalVol24hUsd: 7_200_000,
    holdersCount: 15_000,
    buckets: createEmptyAlphaBuckets('partial', 'okx_web3', 15_000),
    topHoldersPreview: [],
    security: cleanSec({ source: 'goplus_solana' }),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit'] }),
    krw: baseKrw(),
    cycle: baseCycle({ days: 60, isSuffocatedWashout: false }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const axisBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'ethereum',
    evmChainId: 1,
    holders: [
      { address: '0x6666000000000000000000000000000000000001', pct: 65.0, amount: 650_000_000, isContract: true, nonce: 1, label: 'Foundation Lock' },
      { address: '0x6666000000000000000000000000000000000002', pct: 28.0, amount: 280_000_000, isContract: false, nonce: 12 },
      { address: '0xe1ccd4e89cd4f838c7f79853a25197ec8b78dd76', pct: 0.4, amount: 4_000_000, isContract: false, nonce: 42 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 14_300,
    fdvUsd: 140_000_000,
    krwSpotSharePct: 58.6,
    krwSpotVol24hUsd: 1_240_000,
  });
  const recAxis = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'ethereum:0x666645b0ee1ee319a660a5e3d604ca0ffa356666',
    alphaId: 'ALPHA_811',
    symbol: 'AXIS',
    name: 'Axis KRW Sample',
    chainNorm: 'ethereum',
    chainIdRaw: '1',
    evmChainId: 1,
    contractAddress: '0x666645b0ee1ee319a660a5e3d604ca0ffa356666',
    decimals: 18,
    listingTime: clock - 68 * DAY_MS,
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
    security: cleanSec(),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit'] }),
    krw: baseKrw({ krwSpotVol24hUsd: 1_240_000, krwSpotSharePct: 58.6, krwTotalVolSharePct: 21.0 }),
    cycle: baseCycle({ days: 68, isSuffocatedWashout: false }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const crossBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: [
      { address: '0x7777000000000000000000000000000000000001', pct: 91.5, amount: 915_000_000, isContract: true, nonce: 1, label: 'LayerZero OFT Bridge Escrow' },
      { address: '0x7777000000000000000000000000000000000002', pct: 4.5, amount: 45_000_000, isContract: true, nonce: 1, label: 'Ecosystem Lock' },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 9_800,
    fdvUsd: 80_000_000,
  });
  const recCross = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'bsc:0x777745b0ee1ee319a660a5e3d604ca0ffa357777',
    alphaId: 'ALPHA_814',
    symbol: 'CROSS',
    name: 'Cross Bridge L1',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x777745b0ee1ee319a660a5e3d604ca0ffa357777',
    decimals: 18,
    listingTime: clock - 55 * DAY_MS,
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
    security: cleanSec(),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit'] }),
    krw: baseKrw(),
    cycle: baseCycle({ days: 55, isSuffocatedWashout: false }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const recNew30 = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'base:0xaaaa45b0ee1ee319a660a5e3d604ca0ffa35aaaa',
    alphaId: 'ALPHA_850',
    symbol: 'NEW30',
    name: 'Fresh 30d Alpha',
    chainNorm: 'base',
    chainIdRaw: '8453',
    evmChainId: 8453,
    contractAddress: '0xaaaa45b0ee1ee319a660a5e3d604ca0ffa35aaaa',
    decimals: 18,
    listingTime: clock - 30 * DAY_MS,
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
    security: cleanSec(),
    perp: basePerp({ windowStage: 'window_a_perp', hasBinancePerp: false, perpVenues: ['Bybit'] }),
    krw: baseKrw(),
    cycle: baseCycle({ days: 30 }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const recOld120 = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'ethereum:0xbbbb45b0ee1ee319a660a5e3d604ca0ffa35bbbb',
    alphaId: 'ALPHA_710',
    symbol: 'OLD120',
    name: 'Mature 120d Alpha',
    chainNorm: 'ethereum',
    chainIdRaw: '1',
    evmChainId: 1,
    contractAddress: '0xbbbb45b0ee1ee319a660a5e3d604ca0ffa35bbbb',
    decimals: 18,
    listingTime: clock - 120 * DAY_MS,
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
    security: cleanSec(),
    perp: basePerp(),
    krw: baseKrw(),
    cycle: baseCycle({ days: 120 }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const magmaHolders = [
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
  const recMagma = evaluateAlphaControlToken({
    now: clock,
    alphaKey: 'sui:0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA',
    alphaId: 'ALPHA_498',
    symbol: 'MAGMA',
    name: 'Magma Finance',
    chainNorm: 'sui',
    chainIdRaw: 'CT_784',
    evmChainId: null,
    contractAddress: '0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA',
    decimals: 9,
    listingTime: clock - 295 * DAY_MS,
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
    security: cleanSec({ source: 'goplus_sui', isMintable: false, isBlacklisted: false }),
    perp: basePerp({
      windowStage: 'window_b',
      hasBinancePerp: true,
      perpVenues: ['Binance', 'Bybit', 'Bitget', 'Gate'],
      totalOiUsd: 6_200_000,
      totalPerpVol24hUsd: 2_100_000,
    }),
    krw: baseKrw(),
    cycle: baseCycle({ source: 'Bitget-Spot', days: 295, closeMaxPumpX: 9.64, athDrawdownPct: -76.0, volRatio7dToPeakPct: 13.5, isGraveyard: false, isSuffocatedWashout: true }),
    unlockLinkage: emptyUnlock,
    discoveredAt: clock - 600_000,
    deepScannedAt: clock - 300_000,
  });

  const records = [recBtw, recNaoris, recBare, recUnpen, recSol, recAxis, recCross, recNew30, recOld120, recMagma];
  store.upsertAlphaControlSnapshots(records);
  store.saveAlphaControlMeta({
    lastDiscoveryAt: clock - 600_000,
    lastDeepScanAt: clock - 300_000,
    universeTotal: 420,
    inWindow45_90Count: records.filter(r => r.inDefaultWindow).length,
    sources: [
      { key: 'alpha_list', label: 'Binance Alpha 列表', ok: true, degraded: false, at: clock - 600_000, cooldownUntil: null, detail: '浏览器验收样本', error: null },
    ],
    updatedAt: clock - 300_000,
  });
}

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close().catch(() => {});
});

async function startTokenRegimePage(t, size, { alertOutboxAvailable = true } = {}) {
  const clock = Date.UTC(2026, 11, 11, 10, 0, 0);
  const sentTests = [];
  const samples = { radar: 0, history: 0 };

  const site = await serve(t, async h => {
    const store = createTokenRegimeStore({ dir: h.dir, log: () => {} });
    store.saveWatchedToken({
      id: 'ondo',
      symbol: 'ONDO',
      displayName: 'Ondo Finance',
      llamaSlug: 'ondo-finance',
      totalSupply: 10_000_000_000,
      notes: '浏览器验收样本',
      chains: [{ chainId: 1, tokenAddress: ONDO_ADDR, decimals: 18, blockscoutBaseUrl: null }],
    }, clock - 86_400_000);

    store.saveAddressTag({
      chainId: 1,
      address: MM_ADDR,
      tokenId: 'ondo',
      tagType: 'market_maker',
      label: '做市商 A',
      exchangeName: null,
    }, clock - 3_600_000);

    store.saveUnlockEvent({
      tokenId: 'ondo',
      unlockAt: clock + 3 * 86_400_000,
      amountTokens: 15_000_000,
      pctCirculating: 1.85,
      category: 'vc_investor',
      recipientAddress: MM_ADDR,
      note: '早期私募解锁',
    }, clock - 3_600_000);

    store.saveUnlockEvent({
      tokenId: 'ondo',
      unlockAt: clock + 5 * 86_400_000,
      amountTokens: 40_000_000,
      pctCirculating: 4.5,
      category: 'ecosystem',
      recipientAddress: null,
      note: '生态多签留存',
    }, clock - 3_600_000);

    seedAlphaControlFixtures(store, clock);

    const hour = 3_600_000;
    const baseTs = Math.floor(clock / hour) * hour;
    const bars = [];
    for (let i = 36; i >= 0; i--) {
      const ts = baseTs - i * hour;
      const progress = (36 - i) / 36;
      const price = i > 4 ? 1.1 + progress * 0.72 : 1.8 - (4 - i) * 0.015;
      const oiBn = i > 4 ? 120_000_000 + progress * 20_000_000 : 138_000_000 * (1 - (5 - i) * 0.045);
      const oiOkx = oiBn * 0.55;
      const fr = i > 4 ? 0.00065 : -0.00005;
      for (const [ex, oi] of [['binance', oiBn], ['okx', oiOkx]]) {
        bars.push({
          tokenId: 'ondo',
          exchange: ex,
          interval: '1h',
          bucketTs: ts,
          closePrice: Number(price.toFixed(4)),
          oiCoin: Math.round(oi),
          oiUsd: Math.round(oi * price),
          fundingRate8h: fr,
          volumeUsd: 8_000_000,
        });
      }
    }

    const feed = createTokenRegimeFeed({
      dir: h.dir,
      store,
      now: () => clock,
      refreshCooldownMs: 0,
      alertRobotName: '测试飞书机器人',
      alertOutboxAvailable,
      alertNotify: () => alertOutboxAvailable,
      alertSendTest: async text => { sentTests.push(text); },
      clients: {
        async fetchBulkPerpMarkets() {
          samples.radar++;
          return {
            rows: [
              { exchange: 'binance', symbol: 'ONDOUSDT', base: 'ONDO', price: 1.74, change24hPct: -1.4, fundingRate8h: -0.00005, fundingAnnualizedPct: -5.5, oiCoin: 108_000_000, oiUsd: 187_920_000, volume24hUsd: 240_000_000, updatedAt: clock },
              { exchange: 'okx', symbol: 'ONDO-USDT-SWAP', base: 'ONDO', price: 1.742, change24hPct: -1.3, fundingRate8h: -0.00004, fundingAnnualizedPct: -4.4, oiCoin: 59_000_000, oiUsd: 102_778_000, volume24hUsd: 110_000_000, updatedAt: clock },
              { exchange: 'bybit', symbol: 'STRNUSDT', base: 'STRN', price: 0.84, change24hPct: 12.5, fundingRate8h: -0.00072, fundingAnnualizedPct: -78.8, oiCoin: 42_000_000, oiUsd: 35_280_000, volume24hUsd: 88_000_000, updatedAt: clock },
              { exchange: 'gate', symbol: 'STRN_USDT', base: 'STRN', price: 0.842, change24hPct: 12.8, fundingRate8h: -0.00012, fundingAnnualizedPct: -13.1, oiCoin: 11_000_000, oiUsd: 9_262_000, volume24hUsd: 19_000_000, updatedAt: clock },
            ],
            venueStatus: {
              okx: { ok: true, at: clock, cooldownUntil: null, error: null },
              bybit: { ok: true, at: clock, cooldownUntil: null, error: null },
              gate: { ok: true, at: clock, cooldownUntil: null, error: null },
              binance: { ok: true, at: clock, cooldownUntil: null, error: null },
            },
          };
        },
        async fetchBinanceOpenInterestBatch() {
          return new Map([['ONDO', 108_000_000]]);
        },
        async fetchTokenPerpHistory(tokenId) {
          samples.history++;
          if (tokenId !== 'ondo') return [];
          return [
            { exchange: 'binance', ok: true, bars: bars.filter(b => b.exchange === 'binance'), latestOiCoin: 108_000_000, latestFunding8h: -0.00005, error: null },
            { exchange: 'okx', ok: true, bars: bars.filter(b => b.exchange === 'okx'), latestOiCoin: 59_000_000, latestFunding8h: -0.00004, error: null },
            { exchange: 'bybit', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: '未收录' },
          ];
        },
        async scanErc20Transfers() {
          return {
            ok: true,
            events: [
              { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'aa'.repeat(32)}`, logIndex: 1, blockNumber: 22_000_100, timestamp: clock - 1_800_000, fromAddress: MM_ADDR, toAddress: BN_HOT, amountTokens: 280_000 },
              { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'bb'.repeat(32)}`, logIndex: 2, blockNumber: 22_000_105, timestamp: clock - 900_000, fromAddress: BN_HOT, toAddress: BN_HOT2, amountTokens: 600_000 },
            ],
            lastBlock: 22_000_110,
            firstBlock: 21_992_910,
            firstBlockAt: clock - 86_400_000,
            lastBlockAt: clock,
            lastBlockHash: `0x${'cc'.repeat(32)}`,
            reorgDetected: false,
            truncated: false,
            endpointLabel: 'mock-rpc',
            error: null,
          };
        },
        async fetchHolders() {
          return {
            ok: true,
            sourceMode: 'blockscout_v2',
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
          byAddress.set(`1:${ONDO_ADDR}`, {
            pools: [{
              dexId: 'uniswap',
              pairAddress: '0x9999999999999999999999999999999999991111',
              chainId: 1,
              tokenAddress: ONDO_ADDR,
              quoteSymbol: 'WETH',
              priceUsd: 1.74,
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
              fdvUsd: 17_400_000_000,
            }],
          });
          return { byAddress, error: null };
        },
        async fetchLlamaValuation() {
          return { ok: true, tvlUsd: 620_000_000, fdvUsd: 17_400_000_000, mcapUsd: 2_500_000_000, source: 'DefiLlama', error: null };
        },
        async searchCandidates(query) {
          const sym = query.trim().toUpperCase();
          return {
            query,
            contracts: [{
              chainId: 8453,
              chainName: 'Base',
              tokenAddress: '0x5555555555555555555555555555555555556666',
              symbol: sym,
              name: `${sym} Token`,
              liquidityUsd: 3_400_000,
              priceUsd: 0.84,
              dexId: 'aerodrome',
              pairAddress: '0x7777777777777777777777777777777777778888',
              fdvUsd: 840_000_000,
            }],
            protocols: [{ slug: sym.toLowerCase(), name: `${sym} Protocol`, symbol: sym, tvlUsd: 45_000_000, category: 'DeFi' }],
            errors: [],
          };
        },
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });

    await feed.refreshNow();
    t.after(() => feed.close());

    return {
      moduleHttp: registerModuleHttp([tokenRegimeHttp({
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
      })]),
    };
  });

  const page = await openPage(t, browser, site, size);
  const consoleErrors = [];
  const failedUrls = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('response', res => { if (res.status() >= 400) failedUrls.push(`${res.status()} ${new URL(res.url()).pathname}`); });
  await page.goto(site.origin + '/#/token-regime');
  await page.getByRole('heading', { name: '币种阶段与见顶见底研判' }).waitFor();
  await page.getByRole('heading', { name: '区域三 · ONDO 四维研判与叠图复盘' }).waitFor();
  return { page, consoleErrors, failedUrls, sentTests, samples };
}

describe('token-regime browser', { concurrency: 2 }, () => {
  for (const size of [viewport, mobile]) test(`雷达记住标签、口径、排序和币种 ${size.width}`, async t => {
    const { page } = await startTokenRegimePage(t, size);
    const search = page.getByLabel('搜索雷达币种');
    const toolbar = page.locator('.token-regime-toolbar').filter({ has: search });
    const tag = toolbar.getByRole('button', { name: '跨所费差' });
    await tag.click();
    await toolbar.getByLabel('口径').selectOption('all');
    await toolbar.getByLabel('排序').selectOption('oiUsd');
    await search.fill('ONDO');
    await page.reload();
    assert.equal(await search.inputValue(), 'ONDO');
    assert.equal(await tag.getAttribute('aria-pressed'), 'true');
    assert.equal(await toolbar.getByLabel('口径').inputValue(), 'all');
    assert.equal(await toolbar.getByLabel('排序').inputValue(), 'oiUsd');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: join(process.env.TP_FILTER_SHOTS, `radar-${size.width}.png`), caret: 'initial' });
  });

  for (const size of [viewport, mobile]) test(`#278 行情队列不可用时保留机器人名称并禁用测试卡片 ${size.width}`, async t => {
    const { page, sentTests } = await startTokenRegimePage(t, size, { alertOutboxAvailable: false });
    await page.locator('.token-regime-alerts-summary').click();
    const panel = page.locator('.token-regime-alerts-panel');
    await panel.getByText(/已配置「测试飞书机器人」，告警队列不可用/).waitFor();
    const button = panel.getByRole('button', { name: '发送测试卡片' });
    await button.waitFor();
    assert.ok(await button.isDisabled());
    assert.doesNotMatch(await panel.innerText(), /未配置飞书监控机器人|推送到 测试飞书机器人/);
    assert.equal(sentTests.length, 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    if (process.env.TP_ALERT_PANEL_SHOTS) {
      await panel.screenshot({ path: join(process.env.TP_ALERT_PANEL_SHOTS, `token-regime-${size.width}.png`) });
    }
  });

  test('总览与详情分别标记 503、断网时的缓存快照，重读成功才恢复开关与覆盖结论', async t => {
    const { page } = await startTokenRegimePage(t, viewport);
    const button = name => page.getByRole('button', { name, exact: true });
    const lostState = page.getByRole('alert').filter({ hasText: /总览失联.*上次总览快照 \d\d-\d\d \d\d:\d\d/ });
    const lostDetail = page.getByRole('alert').filter({ hasText: /详情失联.*上次详情快照 \d\d-\d\d \d\d:\d\d/ });
    const complete = page.getByText(/1h、24h 均完整/);
    await complete.waitFor();
    await hidden(page, true);
    const stateResume = await nextRequest(page, '**/api/token-regime/state');
    const detailResume = await nextRequest(page, '**/api/token-regime/detail?*');
    await hidden(page, false);
    const [stateRead, detailRead] = await Promise.all([stateResume.taken, detailResume.taken]);
    assert.ok(await button('立即刷新').isDisabled());
    assert.equal(await page.getByText(/正在核对总览|正在核对详情/).count(), 0);
    await Promise.all([stateRead.fallback(), detailRead.fallback()]);
    await complete.waitFor();
    await page.route('**/api/token-regime/state', route => json(route, { message: '总览请求失败' }, 503), { times: 1 });
    await page.route('**/api/token-regime/detail?*', route => json(route, { message: '详情请求失败' }, 503), { times: 1 });
    await hidden(page, true);
    await hidden(page, false);
    await lostState.waitFor();
    await lostDetail.waitFor();
    assert.ok(await button('后台采样状态未知').isDisabled());
    assert.ok(await button('ONDO 采样状态未知').isDisabled());
    assert.ok(await button('立即刷新').isDisabled());
    assert.equal(await page.getByText('数据源正常').count(), 0);
    assert.equal(await complete.count(), 0);
    await page.getByText(/当前资金流窗口覆盖待核实/).waitFor();
    await button('重读总览').click();
    await button('暂停后台采样').waitFor();
    assert.ok(await lostDetail.isVisible());
    await button('重读详情').click();
    await complete.waitFor();

    await page.context().setOffline(true);
    await lostState.filter({ hasText: '网络离线' }).waitFor();
    await lostDetail.filter({ hasText: '网络离线' }).waitFor();
    assert.equal(await complete.count(), 0);
    await page.context().setOffline(false);
    await button('暂停后台采样').waitFor();
    await complete.waitFor();
  });

  test('采样开关：全局暂停与刷新页面保留单币偏好，恢复后先采雷达再启单币', async t => {
    const { page, samples } = await startTokenRegimePage(t, viewport);
    const button = name => page.getByRole('button', { name, exact: true });
    const before = { ...samples };
    const candidate = await nextRequest(page, '**/api/token-regime/search?*');
    await page.locator('tr', { hasText: 'STRN' }).first().getByRole('button', { name: '+ 加入观察池' }).click();
    await button('检索中…').waitFor();
    await button('暂停 ONDO 采样').click();
    await button('恢复 ONDO 采样').waitFor();
    await page.getByText(/若有采样正在进行，本轮会中断/).waitFor();
    await (await candidate.taken).continue();
    await page.getByRole('button', { name: /Base · STRN/ }).waitFor();
    await button('暂停后台采样').click();
    await button('恢复后台采样').waitFor();
    await page.reload();
    await button('恢复后台采样').waitFor();
    assert.ok(await button('立即刷新').isDisabled());
    assert.ok(await button('恢复 ONDO 采样').isDisabled());
    await page.getByRole('heading', { name: /区域三 · ONDO/ }).waitFor();
    assert.deepEqual(samples, before);

    await button('恢复后台采样').click();
    await button('立即刷新').click();
    await page.getByText('已刷新全市场雷达与已启用的观察币').waitFor();
    assert.deepEqual(samples, { radar: before.radar + 1, history: before.history });
    await button('恢复 ONDO 采样').click();
    await button('暂停 ONDO 采样').waitFor();
    await button('立即刷新').click();
    await page.getByText('已刷新全市场雷达与已启用的观察币').waitFor();
    assert.equal(samples.radar, before.radar + 2);
    assert.ok(samples.history > before.history);
  });

  test('桌面 1280×800：初筛雷达一键入池、三联同步叠图、打标签、真假解锁区分、飞书告警与零 CSP/溢出', async t => {
    const { page, consoleErrors, failedUrls, sentTests } = await startTokenRegimePage(t, viewport);

    // 校验四大区块与核心内容（高位派发预警、做市商充所、CEX 内部归集已剔除、真外部抛压 vs 假内部解锁）
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(bodyText.includes('区域一 · 全市场初筛雷达'));
    assert.ok(bodyText.includes('区域二 · 深度观察池总览'));
    assert.ok(bodyText.includes('区域三 · ONDO 四维研判与叠图复盘'));
    assert.ok(bodyText.includes('高位派发预警'));
    assert.ok(bodyText.includes('做市商充所'));
    assert.ok(bodyText.includes('CEX 内部归集(已剔除)'));
    assert.ok(bodyText.includes('1h、24h 均完整'));
    assert.ok(bodyText.includes('最近 150 笔'));
    assert.match(bodyText, /持仓快照 \d\d-\d\d \d\d:\d\d/);
    assert.match(bodyText, /估值采样于 \d\d-\d\d \d\d:\d\d/);
    const oiTable = page.locator('table', { hasText: '最新 1h OI 桶起点' });
    assert.match(await oiTable.locator('tr', { hasText: 'binance' }).locator('td').nth(2).innerText(), /\d\d-\d\d \d\d:\d\d/);
    assert.ok(bodyText.includes('真外部抛压'));
    assert.ok(bodyText.includes('假内部解锁'));

    // 校验三联同步 SvgPlot 渲染并测试指针悬停三层联动
    const svgs = page.locator('.token-regime-chart-box svg');
    assert.equal(await svgs.count(), 3, '三联同步叠图应包含 3 个 SVG');
    await svgs.first().scrollIntoViewIfNeeded();
    await svgs.first().hover();
    await page.locator('.token-regime-tip').first().waitFor();
    assert.equal(await page.locator('.token-regime-tip').count(), 3, '共享 HoverStore 应联动显示三层图表提示');

    // 零横向溢出、零非 tooltip 内联 style
    const layout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.token-regime-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(layout.overflow <= 1, `桌面端横向溢出 ${layout.overflow}px`);
    assert.equal(layout.inlineStyles, 0, '业务组件不允许内联 style');

    // 初筛雷达一键加入观察池（STRN）：弹出表单并加载 DexScreener 候选，点击候选人工核验后提交
    const strnRow = page.locator('tr', { hasText: 'STRN' }).first();
    await strnRow.getByRole('button', { name: '+ 加入观察池' }).click();
    await page.getByRole('button', { name: /Base · STRN/ }).click();
    await page.getByRole('button', { name: '确认加入观察池' }).click();
    await page.getByText('已将 STRN 加入深度观察池').waitFor();

    // 切回 ONDO 详情，给持仓榜地址手动打标签
    await page.locator('button.token-regime-link-btn', { hasText: 'ONDO' }).click();
    await page.getByRole('heading', { name: /区域三 · ONDO/ }).waitFor();
    await page.getByRole('button', { name: '打标签' }).nth(2).click();
    await page.locator('.token-regime-mini-form').first().getByLabel('备注名称').fill('观察大户 C');
    await page.getByRole('button', { name: '保存地址标签' }).click();
    await page.getByText('地址标签已保存并即时重算').waitFor();

    // 展开飞书告警面板 -> 启用、保存、发测试卡片
    await page.locator('.token-regime-alerts-summary').click();
    const alertsPanel = page.locator('.token-regime-alerts-panel');
    await alertsPanel.getByLabel(/启用飞书告警/).check();
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertsPanel.getByText(/已保存并启用币种阶段飞书告警/).waitFor();
    await alertsPanel.getByRole('button', { name: '发送测试卡片' }).click();
    await alertsPanel.getByText(/已发送测试卡片到「测试飞书机器人」/).waitFor();
    assert.equal(sentTests.length, 1);

    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `非外壳可选接口零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });

  test('移动端 390×844：四大区块与告警面板零横向溢出、零内联样式、零报错', async t => {
    const { page, consoleErrors, failedUrls } = await startTokenRegimePage(t, mobile);
    await page.locator('.token-regime-alerts-summary').click();
    await page.locator('.token-regime-alerts-panel').getByRole('button', { name: '发送测试卡片' }).waitFor();

    const layout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.token-regime-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(layout.overflow <= 1, `移动端横向溢出 ${layout.overflow}px`);
    assert.equal(layout.inlineStyles, 0, '移动端不允许内联 style');
    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `移动端零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `移动端零控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });

  for (const size of [viewport, mobile]) test(`Alpha 高控盘猎手 ${size.width}：默认 45–90d、窗口记忆、三栏与四桶展开、安全核验入池、告警开关与零溢出/CSP`, async t => {
    const { page, consoleErrors, failedUrls } = await startTokenRegimePage(t, size);
    const alphaPanel = page.locator('.token-regime-alpha-panel');
    await alphaPanel.getByText('Alpha 高控盘猎手（45–90 天新币 + 老币洗盘补充池）').waitFor();

    // 页头 KPI 展示 Alpha 45–90d 高控盘计数（不含 >180d 老币洗盘候选）
    const kpis = page.locator('.token-regime-kpis');
    await kpis.getByText('Alpha 45–90d 高控盘').waitFor();
    await kpis.getByText(/另有老币洗盘候选 1/).waitFor();

    // 默认 45–90 天窗口 + 高控盘候选页签（BTW 与 NAORIS，不含 30d NEW30 / 120d OLD120）
    const defaultAgeBtn = alphaPanel.getByRole('button', { name: '45–90天 (默认)' });
    assert.equal(await defaultAgeBtn.getAttribute('aria-pressed'), 'true');
    const candTab = alphaPanel.getByRole('button', { name: '高控盘候选 (2)' });
    assert.equal(await candTab.getAttribute('aria-pressed'), 'true');
    await alphaPanel.locator('tbody tr', { hasText: 'BTW' }).first().waitFor();
    await alphaPanel.locator('tbody tr', { hasText: 'NAORIS' }).first().waitFor();
    assert.equal(await alphaPanel.locator('tbody tr', { hasText: 'NEW30' }).count(), 0);
    assert.equal(await alphaPanel.locator('tbody tr', { hasText: 'OLD120' }).count(), 0);

    // 展开 BTW 明细：展示完整支持人话证据与 Top 持有者四桶短地址
    const btwRow = alphaPanel.locator('tbody tr', { hasText: 'BTW' }).first();
    await btwRow.getByRole('button', { name: /明细/ }).click();
    await alphaPanel.getByText('完整确定性人话证据').waitFor();
    await alphaPanel.getByText('Top 持有者四桶短地址预览').waitFor();
    await alphaPanel.getByText('BSC Vesting Vault').waitFor();

    // 切换至「观察待过考 (3)」：核验 T2 裸 EOA 风险、不可穿透链诚实标「未穿透」、Solana 非 EVM
    await alphaPanel.getByRole('button', { name: '观察待过考 (3)' }).click();
    await alphaPanel.locator('tbody tr', { hasText: 'BARE' }).first().waitFor();
    const unpenRow = alphaPanel.locator('tbody tr', { hasText: 'CITRX' }).first();
    await unpenRow.waitFor();
    assert.match(await unpenRow.innerText(), /未穿透/);

    // 非 EVM 链（SOLX / Solana）点击「+ 核验加入观察池」：清空 EVM 合约并明示纯衍生品模式
    let searchCalls = 0;
    page.on('request', req => {
      if (req.url().includes('/api/token-regime/search')) searchCalls++;
    });
    const solRow = alphaPanel.locator('tbody tr', { hasText: 'SOLX' }).first();
    await solRow.getByRole('button', { name: '+ 核验加入观察池' }).click();
    const watchForm = page.locator('form.token-regime-form-box');
    await watchForm.getByText(/已清空 EVM 合约字段，暂以纯衍生品模式加入深度观察池/).waitFor();
    assert.equal(await watchForm.getByPlaceholder('0x...').inputValue(), '');
    assert.equal(searchCalls, 0, 'Alpha 非 EVM 核验入池不得发起 DexScreener 模糊搜索');

    // 切换至「排雷淘汰 (2)」：展开 AXIS 核验隐藏韩所冷仓警示与 CROSS 跨链桥假象
    await alphaPanel.getByRole('button', { name: '排雷淘汰 (2)' }).click();
    await alphaPanel.locator('tbody tr', { hasText: 'CROSS' }).first().waitFor();
    const axisRow = alphaPanel.locator('tbody tr', { hasText: 'AXIS' }).first();
    await axisRow.getByRole('button', { name: /明细/ }).click();
    await alphaPanel.getByText(/隐藏韩所冷钱包预警/).waitFor();

    // 切换至「老币洗盘 (>180天)」：核验 MAGMA（Sui 295d）非 EVM 轻穿透、人工复核徽章/提示与零伪造硬锁
    await alphaPanel.getByRole('button', { name: '老币洗盘 (>180天)' }).click();
    await alphaPanel.getByRole('button', { name: '高控盘候选 (1)' }).click();
    const magmaRow = alphaPanel.locator('tbody tr', { hasText: 'MAGMA' }).first();
    await magmaRow.waitFor();
    const magmaText = await magmaRow.innerText();
    assert.match(magmaText, /老币洗盘/);
    assert.match(magmaText, /非 EVM 轻穿透/);
    assert.match(magmaText, /非 EVM 需人工复核/);
    assert.match(magmaText, /Top50/);
    assert.match(magmaText, /估算 ≤/);
    await magmaRow.getByRole('button', { name: /明细/ }).click();
    await alphaPanel.getByText(/未执行 EVM RPC 合约\/EOA 精确拆分/).first().waitFor();
    await alphaPanel.getByText(/老币二次窒息洗盘补充池（上线 295天）/).waitFor();

    // 切换至「30–120天」并重载页面：验证窗口与页签筛选记忆生效
    await alphaPanel.getByRole('button', { name: '30–120天' }).click();
    await alphaPanel.getByRole('button', { name: '高控盘候选 (4)' }).click();
    await alphaPanel.locator('tbody tr', { hasText: 'NEW30' }).first().waitFor();
    await alphaPanel.locator('tbody tr', { hasText: 'OLD120' }).first().waitFor();
    await page.reload();
    await alphaPanel.getByText('Alpha 高控盘猎手（45–90 天新币 + 老币洗盘补充池）').waitFor();
    assert.equal(await alphaPanel.getByRole('button', { name: '30–120天' }).getAttribute('aria-pressed'), 'true');
    assert.equal(await alphaPanel.getByRole('button', { name: '高控盘候选 (4)' }).getAttribute('aria-pressed'), 'true');

    // 切回 45–90 天默认窗并点击 BTW「+ 核验加入观察池」：跳过模糊搜、绿色校验条、安全预填 BSC 合约、人工确认入池
    await alphaPanel.getByRole('button', { name: '45–90天 (默认)' }).click();
    const btwRow2 = alphaPanel.locator('tbody tr', { hasText: 'BTW' }).first();
    await btwRow2.getByRole('button', { name: '+ 核验加入观察池' }).click();
    await watchForm.getByText(/合约来自 Binance Alpha 官方列表并已完成 GoPlus\/价格校验/).waitFor();
    assert.equal(await watchForm.getByPlaceholder('0x...').inputValue(), BTW_ADDR);
    assert.equal(searchCalls, 0, 'Alpha 已核验 EVM 合约入池须跳过 DexScreener 模糊搜索');
    await watchForm.getByRole('button', { name: '确认加入观察池' }).click();
    await page.getByText('已将 BTW 加入深度观察池').waitFor();
    await alphaPanel.locator('tbody tr', { hasText: 'BTW' }).first().getByRole('button', { name: '查看详情' }).waitFor();

    // 区域四飞书告警面板：验证 Alpha 新币与老币洗盘提醒开关默认关闭并可保存持久化
    await page.locator('.token-regime-alerts-summary').click();
    const alertsPanel = page.locator('.token-regime-alerts-panel');
    const alphaAlertCheck = alertsPanel.getByLabel(/Alpha 新币（45–90d）首次入高控盘候选提醒/);
    const oldWashoutAlertCheck = alertsPanel.getByLabel(/Alpha 老币（>180d）二次窒息洗盘入池提醒/);
    assert.equal(await alphaAlertCheck.isChecked(), false);
    assert.equal(await oldWashoutAlertCheck.isChecked(), false);
    await alphaAlertCheck.check();
    await oldWashoutAlertCheck.check();
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertsPanel.getByText(/已保存告警配置/).waitFor();

    // 零横向溢出、零非图表内联 [style]、零 CSP/控制台错误
    const layout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.token-regime-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(layout.overflow <= 1, `${size.width}px 横向溢出 ${layout.overflow}px`);
    assert.equal(layout.inlineStyles, 0, `${size.width}px 不允许业务内联 style`);
    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `Alpha 场景零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `Alpha 场景零控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });

  test('Alpha 失败路径与交互：503/断网/resuming 保留筛选与展开行、非法自定义区间、429/403 与刷新同步页头 KPI', async t => {
    const { page } = await startTokenRegimePage(t, viewport);
    const alphaPanel = page.locator('.token-regime-alpha-panel');
    const alphaKpiVal = page.locator('.token-regime-kpi', { hasText: 'Alpha 45–90d 高控盘' }).locator('.token-regime-kpi-val');
    const refreshBtn = alphaPanel.locator('button.token-regime-alpha-refresh-btn');
    const lostAlpha = alphaPanel.getByRole('alert').filter({ hasText: /Alpha 追踪失联.*上次快照 \d\d-\d\d \d\d:\d\d/ });

    await alphaPanel.locator('tbody tr', { hasText: 'BTW' }).first().waitFor();
    assert.equal((await alphaKpiVal.innerText()).trim(), '2');

    // (a) 选定筛选 + 展开行明细：验证 resuming、503、断网与恢复全过程保留快照、筛选与已展开行
    const watchTab = alphaPanel.getByRole('button', { name: /观察待过考/ });
    const searchInput = alphaPanel.getByLabel('搜索 Alpha 币种');
    await watchTab.click();
    await searchInput.fill('BARE');
    const bareRow = alphaPanel.locator('tbody tr', { hasText: 'BARE' }).first();
    await bareRow.waitFor();
    await bareRow.getByRole('button', { name: /明细/ }).click();
    const drawerWarning = alphaPanel.getByText(/T2 纯裸 EOA 假锁警示/);
    await drawerWarning.waitFor();

    // visibilitychange resuming 静默核对：不弹错、不折叠已展开行、核对期间禁用刷新
    await hidden(page, true);
    const alphaResume = await nextRequest(page, '**/api/token-regime/alpha-control');
    await hidden(page, false);
    const alphaRead = await alphaResume.taken;
    assert.ok(await refreshBtn.isDisabled());
    assert.equal(await lostAlpha.count(), 0);
    assert.equal(await alphaPanel.getByText(/正在核对 Alpha 快照/).count(), 0);
    assert.ok(await drawerWarning.isVisible());
    assert.equal(await watchTab.getAttribute('aria-pressed'), 'true');
    assert.equal(await searchInput.inputValue(), 'BARE');
    await alphaRead.fallback();
    await alphaPanel.locator('button.token-regime-alpha-refresh-btn:not([disabled])').waitFor();
    assert.ok(await drawerWarning.isVisible());

    // 503 降级：保留缓存快照、当前筛选与已展开行，展示重试 Callout 并禁用刷新；点击重读恢复
    await page.route('**/api/token-regime/alpha-control', route => json(route, { message: 'Alpha 快照服务暂时不可用' }, 503), { times: 1 });
    await hidden(page, true);
    await hidden(page, false);
    await lostAlpha.waitFor();
    assert.ok(await refreshBtn.isDisabled());
    assert.ok(await bareRow.isVisible());
    assert.ok(await drawerWarning.isVisible());
    assert.equal(await watchTab.getAttribute('aria-pressed'), 'true');
    assert.equal(await searchInput.inputValue(), 'BARE');
    await alphaPanel.getByRole('button', { name: '重读 Alpha 快照' }).click();
    await lostAlpha.waitFor({ state: 'hidden' });
    await alphaPanel.locator('button.token-regime-alpha-refresh-btn:not([disabled])').waitFor();
    assert.ok(await drawerWarning.isVisible());

    // 断网降级：展示网络离线提示、保留缓存快照与展开行，联网后自动恢复不折叠
    await page.context().setOffline(true);
    await lostAlpha.filter({ hasText: '网络离线' }).waitFor();
    assert.ok(await refreshBtn.isDisabled());
    assert.ok(await drawerWarning.isVisible());
    assert.equal(await searchInput.inputValue(), 'BARE');
    await page.context().setOffline(false);
    await lostAlpha.waitFor({ state: 'hidden' });
    await alphaPanel.locator('button.token-regime-alpha-refresh-btn:not([disabled])').waitFor();
    assert.ok(await drawerWarning.isVisible());

    // (b) 自定义天数 min > max 展示非法区间提示，恢复预设后清除提示
    await searchInput.fill('');
    await alphaPanel.getByRole('button', { name: /高控盘候选/ }).click();
    await alphaPanel.getByLabel('自定义最小上线天数').fill('100');
    await alphaPanel.getByLabel('自定义最大上线天数').fill('40');
    const rangeErr = alphaPanel.getByText(/自定义上线天数范围无效/);
    await rangeErr.waitFor();
    await alphaPanel.getByRole('button', { name: '高控盘候选 (0)' }).waitFor();
    await alphaPanel.getByRole('button', { name: '45–90天 (默认)' }).click();
    await rangeErr.waitFor({ state: 'hidden' });
    await alphaPanel.getByRole('button', { name: '高控盘候选 (2)' }).waitFor();

    // (c1) POST /api/token-regime/alpha-control/refresh 返回 429 冷却提示
    await page.route(
      '**/api/token-regime/alpha-control/refresh',
      route => json(route, { code: 'cooldown', message: 'Alpha 刷新冷却中，请 24 秒后再试' }, 429),
      { times: 1 },
    );
    await refreshBtn.click();
    await alphaPanel.getByText(/Alpha 刷新冷却中，请 24 秒后再试/).waitFor();

    // (c2) 手动刷新成功返回新候选计数（3）：页头 KPI 立即同步且触发 state 重读
    const baselineAlpha = await page.evaluate(async () => {
      const res = await fetch('/api/token-regime/alpha-control', { credentials: 'same-origin' });
      return res.json();
    });
    const extraCandidate = {
      ...baselineAlpha.items.find(item => item.symbol === 'BTW'),
      alphaKey: 'bsc:0xcccc45b0ee1ee319a660a5e3d604ca0ffa35cccc',
      alphaId: 'ALPHA_999',
      symbol: 'NEWCAND',
      name: 'New Candidate Alpha',
      contractAddress: '0xcccc45b0ee1ee319a660a5e3d604ca0ffa35cccc',
      contractShort: '0xcccc…cccc',
    };
    const refreshedAlphaState = {
      ...baselineAlpha,
      generatedAt: baselineAlpha.generatedAt + 60_000,
      counts: {
        ...baselineAlpha.counts,
        total: baselineAlpha.counts.total + 1,
        inDefaultWindow: baselineAlpha.counts.inDefaultWindow + 1,
        candidate: baselineAlpha.counts.candidate + 1,
        candidateInDefaultWindow: baselineAlpha.counts.candidateInDefaultWindow + 1,
      },
      items: [extraCandidate, ...baselineAlpha.items],
    };
    const stateReloadPromise = page.waitForResponse(
      res => new URL(res.url()).pathname === '/api/token-regime/state',
    );
    await page.route(
      '**/api/token-regime/alpha-control/refresh',
      route => json(route, {
        refreshed: true,
        cooldownRemainingMs: 0,
        targetAlphaKey: null,
        state: refreshedAlphaState,
      }, 200),
      { times: 1 },
    );
    await refreshBtn.click();
    await alphaPanel.getByText('已触发 Alpha 发现与深扫批次刷新。').waitFor();
    await alphaPanel.getByRole('button', { name: '高控盘候选 (3)' }).waitFor();
    await stateReloadPromise;
    assert.equal((await alphaKpiVal.innerText()).trim(), '3', '刷新返回新候选数后页头 KPI 须立即同步为 3');

    // (c3) POST /api/token-regime/alpha-control/refresh 返回 403 read_only：展示提示并切入只读禁用态
    await page.route(
      '**/api/token-regime/alpha-control/refresh',
      route => json(route, { code: 'read_only', message: '币种阶段研判接口暂不对只读令牌开放' }, 403),
      { times: 1 },
    );
    await refreshBtn.click();
    await alphaPanel.getByText(/当前为只读令牌访问，Alpha 手动刷新与写操作已禁用/).waitFor();
    await alphaPanel.getByText('只读投影').waitFor();
    assert.equal(await refreshBtn.count(), 0);
  });
});
