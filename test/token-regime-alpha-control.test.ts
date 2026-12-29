// Binance Alpha 45–90 天高控盘追踪（alpha-engine）全覆盖离线单元测试（alpha-control-plan.md 第 7.3 节）。
// 全部离线运行，不访问任何真实外网、不读凭据、不触碰实盘。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  ALPHA_CONTROL_KNOWN_GLOBAL_CUSTODY,
  ALPHA_CONTROL_KNOWN_KOREAN_CEX,
  analyzeDailyWashoutAndGraveyard,
  classifyAlphaHolderBuckets,
  compareAlphaControlRecords,
  createEmptyAlphaBuckets,
  createUnknownAlphaSecurity,
  evaluateAlphaControlToken,
  isPriceConsistent,
  normalizeAlphaChain,
  parseAlphaListingTime,
  resolveAlphaListingStatus,
  shouldExcludeAlphaTokenG0,
  type AlphaControlCycle,
  type AlphaControlKrwSummary,
  type AlphaControlPerpSummary,
  type AlphaControlRecord,
  type AlphaControlSecurity,
  type AlphaControlUnlockLinkage,
  type AlphaDailyCandle,
  type AlphaRawHolderInput,
  type EvaluateAlphaControlInput,
} from '../src/token-regime/alpha-control-rules.ts';
import {
  createAlphaControlClients,
  type AlphaControlClients,
} from '../src/token-regime/alpha-control-clients.ts';
import { createAlphaControlScanner } from '../src/token-regime/alpha-control-scanner.ts';
import { TOKEN_REGIME_DB_FILE } from '../src/token-regime/contracts.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const NOW = Date.UTC(2026, 11, 29, 10, 0, 0);
const DAY_MS = 86_400_000;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function cleanSecurity(overrides: Partial<AlphaControlSecurity> = {}): AlphaControlSecurity {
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
    holderCount: 15_000,
    criticalReasons: [],
    cautionReasons: [],
    checkedAt: NOW,
    ...overrides,
  };
}

function defaultPerp(overrides: Partial<AlphaControlPerpSummary> = {}): AlphaControlPerpSummary {
  return {
    windowStage: 'window_b',
    hasBinancePerp: true,
    perpVenues: ['Binance', 'Bybit', 'Gate'],
    totalOiUsd: 8_500_000,
    totalPerpVol24hUsd: 24_000_000,
    oiToMcPct: 35,
    oiToFdvPct: 6.9,
    minFunding8h: -0.0008,
    maxFunding8h: -0.0002,
    compressed1hVenues: [],
    perpCollisionIgnored: false,
    gateInDelisting: false,
    venueQuotes: [
      { venue: 'Binance', symbol: 'BTWUSDT', price: 0.0123, oiUsd: 5_000_000, volume24hUsd: 15_000_000, fundingRate8h: -0.0008, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Bybit', symbol: 'BTWUSDT', price: 0.0123, oiUsd: 2_000_000, volume24hUsd: 5_000_000, fundingRate8h: -0.0004, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Gate', symbol: 'BTW_USDT', price: 0.0123, oiUsd: 1_500_000, volume24hUsd: 4_000_000, fundingRate8h: -0.0002, fundingIntervalHours: 8, compressed1h: false },
    ],
    ...overrides,
  };
}

function defaultKrw(overrides: Partial<AlphaControlKrwSummary> = {}): AlphaControlKrwSummary {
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

function defaultUnlock(overrides: Partial<AlphaControlUnlockLinkage> = {}): AlphaControlUnlockLinkage {
  return {
    watchedTokenId: null,
    externalReal30dPct: null,
    externalReal90dPct: null,
    externalReal90dTokens: 0,
    nominal90dTokens: 0,
    nextRealUnlockAt: null,
    ...overrides,
  };
}

function makeBtwGoldenHolders(): AlphaRawHolderInput[] {
  const clusterTs = Date.UTC(2026, 7, 19, 17, 36, 0);
  return [
    { address: '0x76d7753100000000000000000000000000000001', pct: 80.0, amount: 8_000_000_000, isContract: true, nonce: 1, label: 'ETH Vesting Vault' },
    { address: '0xcd3e5e5c00000000000000000000000000000002', pct: 12.02, amount: 1_202_000_000, isContract: true, nonce: 1, label: 'Gnosis Safe 4/6' },
    { address: '0x7d45571300000000000000000000000000000003', pct: 4.5, amount: 450_000_000, isContract: false, nonce: 191 },
    // 5 个 nonce=0、同步整数余额 3,000 万提币集群（合计 1.50%）
    { address: '0xbd53000000000000000000000000000000000010', pct: 0.30, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs },
    { address: '0x9948000000000000000000000000000000000011', pct: 0.30, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 60_000 },
    { address: '0x8f5f000000000000000000000000000000000012', pct: 0.30, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 120_000 },
    { address: '0x4920000000000000000000000000000000000013', pct: 0.30, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 180_000 },
    { address: '0x452e000000000000000000000000000000000014', pct: 0.30, amount: 30_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 240_000 },
    // 额外静态冷仓 EOA 让 zeroNonceEoaPct >= 2%
    { address: '0xa006000000000000000000000000000000000015', pct: 0.60, amount: 60_000_000, isContract: false, nonce: 0, createTimeMs: clusterTs + 300_000 },
    // 已知高频通用冷托管池 & Alpha Router：必须归桶 3B，绝不计入硬锁
    { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 1.0, amount: 100_000_000, isContract: false, nonce: 60 },
    { address: '0x73d8bd54f7cf5fab43fe4ef40a62d390644946db', pct: 0.20, amount: 20_000_000, isContract: true, nonce: 1 },
    { address: '0xa486129b72bdc5ac27949c3bd5dfc06fb9f32f93', pct: 0.15, amount: 15_000_000, isContract: false, nonce: 0 },
    { address: '0xcd89bdcc2e64dcbc0a3c5ac9a85a8c611dd3e7c3', pct: 0.15, amount: 15_000_000, isContract: false, nonce: 0 },
    // DEX LP
    { address: '0x1111111111111111111111111111111111111111', pct: 0.06, amount: 6_000_000, isContract: true, nonce: 1, label: 'PancakeSwap Pool' },
  ];
}

function makeBaseEvalInput(overrides: Partial<EvaluateAlphaControlInput> = {}): EvaluateAlphaControlInput {
  const classified = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: makeBtwGoldenHolders(),
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 44_865,
    fdvUsd: 123_000_000,
    krwSpotSharePct: 0,
    krwSpotVol24hUsd: 0,
  });

  const washoutCycle: AlphaControlCycle = {
    source: 'Binance-Perp',
    days: 70,
    firstDate: '2026-10-20',
    ath: 0.032,
    athDate: '2026-10-25',
    atl: 0.011,
    atlDate: '2026-12-20',
    rawMaxPumpX: 2.9,
    cleanMaxPumpX: 2.4,
    closeMaxPumpX: 2.1,
    closeLowDate: '2026-10-21',
    closeHighDate: '2026-10-25',
    runupFrom180dLowX: 1.12,
    athDrawdownPct: -61.56,
    pricePos30dPct: 12.5,
    volRatio7dToPeakPct: 8.4,
    isGraveyard: false,
    isExtended180d: false,
    isSuffocatedWashout: true,
  };

  return {
    now: NOW,
    alphaKey: 'bsc:0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa',
    alphaId: 'ALPHA_778',
    symbol: 'BTW',
    name: 'Bitway',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa',
    decimals: 18,
    listingTime: NOW - 65 * DAY_MS,
    onlineTge: true,
    onlineAirdrop: true,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.0123,
    marketCapUsd: 24_000_000,
    fdvUsd: 123_000_000,
    circulatingSupply: 2_000_000_000,
    totalSupply: 10_000_000_000,
    alphaLiquidityUsd: 420_000,
    alphaVolume24hUsd: 800_000,
    dexLiquidityUsd: 150_000,
    dexVolume24hUsd: 200_000,
    dexTurnoverToLiq24h: 1.33,
    totalSpotVol24hUsd: 1_000_000,
    totalVol24hUsd: 25_000_000,
    holdersCount: 44_865,
    buckets: classified.buckets,
    topHoldersPreview: classified.topHoldersPreview,
    security: cleanSecurity(),
    perp: defaultPerp(),
    krw: defaultKrw(),
    cycle: washoutCycle,
    unlockLinkage: defaultUnlock(),
    discoveredAt: NOW,
    deepScannedAt: NOW,
    ...overrides,
  };
}

test('G0 前置过滤与字段兼容：剔除股票/RWA/Robinhood 4663/彻底下架/稳定币，保留 offline/offsell，校验 listingTime 边界', () => {
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'NVDA', stockState: true, chainIdRaw: '56' }), true);
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'ONDOX', rwaInfo: { issuer: 'x' }, chainIdRaw: '1' }), true);
  // 实盘避坑：chainId=4663 的 Robinhood 映射币 stockState 常为 false，必须剔除
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'UP', name: 'UP Token', chainIdRaw: '4663', chainName: 'Robinhood', stockState: false }), true);
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'DEAD', fullyDelisted: true, chainIdRaw: '56' }), true);
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'USDT', chainIdRaw: '56' }), true);
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'WBTC', chainIdRaw: '1' }), true);

  // 正常新币及非彻底下架的 offline/offsell 币（如 NES）放行进 G0，由 C3 进 rejected
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'BTW', chainIdRaw: '56', stockState: false, fullyDelisted: false }), false);
  assert.equal(shouldExcludeAlphaTokenG0({ symbol: 'NES', chainIdRaw: '56', stockState: false, fullyDelisted: false }), false);

  assert.equal(resolveAlphaListingStatus({ offline: true, offsell: true, listingCex: false }), 'OFFLINE_AND_OFFSELL');
  assert.equal(resolveAlphaListingStatus({ offline: true, offsell: true, listingCex: true, cexCoinName: 'MYX' }), 'GRADUATED_TO_BN_SPOT');

  // listingTime 未来时钟 / 0 / 脏字段返回 null
  assert.equal(parseAlphaListingTime(NOW + 120_000, NOW), null);
  assert.equal(parseAlphaListingTime(0, NOW), null);
  assert.equal(parseAlphaListingTime('invalid', NOW), null);
  assert.equal(parseAlphaListingTime(String(NOW - 60 * DAY_MS), NOW), NOW - 60 * DAY_MS);

  assert.deepEqual(normalizeAlphaChain('CT_501', 'Solana'), { chainNorm: 'solana', evmChainId: null });
  assert.deepEqual(normalizeAlphaChain('8453', 'Base'), { chainNorm: 'base', evmChainId: 8453 });
});

test('BTW 黄金样本：四桶分类剔除 4 个通用冷托管池、识别 nonce=0 同步整数集群，裁决 candidate(btw_micro) 并输出支持证据', () => {
  const input = makeBaseEvalInput();
  const res = evaluateAlphaControlToken(input);

  assert.equal(res.verdict, 'candidate');
  assert.equal(res.tier, 'btw_micro');
  assert.equal(res.inDefaultWindow, true);
  assert.equal(res.vetoCodes.length, 0);
  assert.equal(res.failedGates.length, 0);

  // 4 个通用冷托管池归桶 3B，合计 1.50%，绝不计入 hardLock/controlledEoa
  assert.equal(Object.keys(ALPHA_CONTROL_KNOWN_GLOBAL_CUSTODY).length, 4);
  assert.equal(res.buckets.globalCexCustodyPct, 1.5);
  assert.equal(res.buckets.hardLockContractPct, 92.02);
  assert.equal(res.buckets.controlledEoaPct, 6.6);
  assert.equal(res.buckets.zeroNonceEoaPct, 2.1);
  assert.equal(res.buckets.syncRoundZeroNonceClusterCount, 6);
  assert.equal(res.buckets.syncRoundZeroNonceClusterPct, 2.1);
  assert.equal(res.effectiveControlMinPct, 98.62);
  assert.ok(res.trueFloatMaxUsd !== null && res.trueFloatMaxUsd <= 3_000_000);

  assert.ok(res.evidences.some(e => e.id === 'ctrl-zero-nonce-cluster' && e.summary.includes('同步整数余额集群')));
  assert.ok(res.evidences.some(e => e.id === 'cycle-suffocated-washout' && e.summary.includes('窒息洗盘')));
  assert.ok(res.evidences.some(e => e.id === 'disc-pre-tge' && e.summary.includes('Pre-TGE')));
  assert.ok(res.evidences.some(e => e.id === 'unlock-manual-reminder' && e.stance === 'neutral'));

  // 强控波段（$3M < trueFloatMaxUsd <= $15M）+ GoPlus CAUTION(Proxy) 仍入 candidate 但保留冲突提醒
  const swingBuckets = classifyAlphaHolderBuckets({
    chainNorm: 'base',
    evmChainId: 8453,
    holders: [
      { address: '0x1000000000000000000000000000000000000001', pct: 87.56, isContract: true, nonce: 1 },
      { address: '0x2000000000000000000000000000000000000002', pct: 6.32, isContract: false, nonce: 0 },
      { address: '0x3000000000000000000000000000000000000003', pct: 4.29, label: 'OKX Cold', isContract: false, nonce: 12 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 113_000_000,
    krwSpotSharePct: 12.5,
    krwSpotVol24hUsd: 800_000,
  });
  const swing = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'XDP',
    fdvUsd: 113_000_000,
    buckets: swingBuckets.buckets,
    topHoldersPreview: swingBuckets.topHoldersPreview,
    security: cleanSecurity({ verdict: 'CAUTION', isProxy: true, cautionReasons: ['可升级代理合约(Proxy)'] }),
  }));
  assert.equal(swing.verdict, 'candidate');
  assert.equal(swing.tier, 'strong_swing');
  assert.ok(swing.evidences.some(e => e.id === 'sec-caution-note' && e.stance === 'conflicting'));
});

test('O / AXIS 隐藏韩所冷仓：已知种子与供资父地址前缀实锤淘汰（T3），未打标隐身韩所冷仓触发红灯降级 watch', () => {
  assert.ok(Object.keys(ALPHA_CONTROL_KNOWN_KOREAN_CEX).length >= 7);

  // Case A：O (Base) 未打标 #4 (Upbit冷) + #7 (Bithumb冷) 合计 13.71% -> T3 淘汰
  const oClassified = classifyAlphaHolderBuckets({
    chainNorm: 'base',
    evmChainId: 8453,
    holders: [
      { address: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', pct: 83.56, isContract: true, nonce: 1 },
      { address: '0xe1ccd4e89cd4f838c7f79853a25197ec8b78dd76', pct: 12.27, isContract: false, nonce: 105, fundingSourceAddress: '0x26ef8a5911111111111111111111111111111111' },
      { address: '0x45085c845841b79854935f52c7b3c40a5822cb11', pct: 1.44, isContract: false, nonce: 342 },
      { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 1.78, isContract: false, nonce: 60 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 155_000_000,
    krwSpotSharePct: 89.1,
    krwSpotVol24hUsd: 8_500_000,
  });
  assert.equal(oClassified.buckets.koreanCexPct, 13.71);
  assert.equal(oClassified.buckets.effectiveControlMinPct, 83.56);
  const oRes = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'O',
    buckets: oClassified.buckets,
    topHoldersPreview: oClassified.topHoldersPreview,
    krw: defaultKrw({ krwSpotVol24hUsd: 8_500_000, krwSpotSharePct: 89.1, krwTotalVolSharePct: 42 }),
  }));
  assert.equal(oRes.verdict, 'rejected');
  assert.ok(oRes.vetoCodes.includes('T3_CEX_KRW_TRAP'));

  // Case B：仅凭 fundingSource 供资前缀识别新韩所冷仓（即使地址不在固定种子中）
  const axisByFunding = classifyAlphaHolderBuckets({
    chainNorm: 'base',
    evmChainId: 8453,
    holders: [
      { address: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', pct: 84.0, isContract: true, nonce: 1 },
      { address: '0x9999999999999999999999999999999999999991', pct: 10.5, isContract: false, nonce: 12, fundingSourceAddress: '0x970dd2301234567890abcdef1234567890abcdef' },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 75_000_000,
  });
  assert.equal(axisByFunding.buckets.koreanCexPct, 10.5);

  // Case C：全新未打标且无供资线索的隐藏韩所冷仓（韩所占比 42% + $320K，链上 Top20 韩所 <1%）-> 降级 watch
  const hiddenClassified = classifyAlphaHolderBuckets({
    chainNorm: 'base',
    evmChainId: 8453,
    holders: [
      { address: '0xcccccccccccccccccccccccccccccccccccccccc', pct: 86.0, isContract: true, nonce: 1 },
      { address: '0xdddddddddddddddddddddddddddddddddddddddd', pct: 9.0, isContract: false, nonce: 15 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 50_000_000,
    krwSpotSharePct: 42,
    krwSpotVol24hUsd: 320_000,
  });
  assert.equal(hiddenClassified.buckets.hiddenKoreanColdWalletSuspected, true);
  const hiddenRes = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'AXIS_NEW',
    fdvUsd: 50_000_000,
    buckets: hiddenClassified.buckets,
    topHoldersPreview: hiddenClassified.topHoldersPreview,
    krw: defaultKrw({ krwSpotVol24hUsd: 320_000, krwSpotSharePct: 42, krwTotalVolSharePct: 8 }),
  }));
  assert.equal(hiddenRes.verdict, 'watch');
  assert.ok(hiddenRes.failedGates.includes('H5_KRW_CLEAN'));
  assert.ok(hiddenRes.evidences.some(e => e.id === 'gate-h5-krw' && e.summary.includes('隐藏韩所冷钱包')));
});

test('CROSS 跨链桥假象淘汰（BRIDGE_FAKE_CONTROL）与 STRN 裸 EOA T2 降级（watch）', () => {
  // CROSS: 91.87% 在跨链桥合约，严禁计入硬锁
  const crossClassified = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: [
      { address: '0x1111000000000000000000000000000000000001', pct: 91.87, isContract: true, nonce: 1, label: 'Cross LayerZero Bridge Lockbox' },
      { address: '0x1111000000000000000000000000000000000002', pct: 4.10, isContract: true, nonce: 1 },
      { address: '0x1111000000000000000000000000000000000003', pct: 2.00, label: 'Bitget Cold', isContract: false, nonce: 20 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 80_000_000,
  });
  assert.equal(crossClassified.buckets.bridgeSuspectedPct, 91.87);
  assert.equal(crossClassified.buckets.hardLockContractPct, 4.1);
  assert.equal(crossClassified.buckets.effectiveControlMinPct, 4.1);
  const crossRes = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'CROSS',
    buckets: crossClassified.buckets,
    topHoldersPreview: crossClassified.topHoldersPreview,
  }));
  assert.equal(crossRes.verdict, 'rejected');
  assert.ok(crossRes.vetoCodes.includes('BRIDGE_FAKE_CONTROL'));

  // STRN: 硬合约锁仅 0.06% (<10%)，裸 EOA 高达 87.05% (>=50%) -> T2 强制降级 watch
  const strnClassified = classifyAlphaHolderBuckets({
    chainNorm: 'ethereum',
    evmChainId: 1,
    holders: [
      { address: '0x2222000000000000000000000000000000000001', pct: 45.00, isContract: false, nonce: 0 },
      { address: '0x2222000000000000000000000000000000000002', pct: 42.05, isContract: false, nonce: 0 },
      { address: '0x2222000000000000000000000000000000000003', pct: 0.06, isContract: true, nonce: 1 },
      { address: '0x2222000000000000000000000000000000000004', pct: 4.00, label: 'OKX Hot', isContract: false, nonce: 99 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 44_000_000,
  });
  assert.equal(strnClassified.buckets.t2BareEoaRisk, true);
  const strnRes = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'STRN',
    fdvUsd: 44_000_000,
    buckets: strnClassified.buckets,
    topHoldersPreview: strnClassified.topHoldersPreview,
  }));
  assert.equal(strnRes.verdict, 'watch');
  assert.ok(strnRes.failedGates.includes('H3_EFFECTIVE_CONTROL'));
  assert.ok(strnRes.evidences.some(e => e.id === 'gate-h3-t2-bare-eoa' && e.summary.includes('裸 EOA')));
});

test('NES 下线、COAI/PIPPIN 百倍墓地、G1 币安现货、T4 后门、T1 死水与刷量假池全部精准淘汰', () => {
  // NES: Alpha offline + offsell
  const nes = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'NES',
    alphaStatus: 'OFFLINE_AND_OFFSELL',
  }));
  assert.equal(nes.verdict, 'rejected');
  assert.ok(nes.vetoCodes.includes('C3_EXCHANGE_RISK'));

  // COAI / PIPPIN: 500d 日线收盘最大涨幅 110x 后回撤 -99.6%（免疫首日插针与 10/10 闪崩插针）
  const coaiCandles: AlphaDailyCandle[] = [];
  const start = NOW - 120 * DAY_MS;
  // Day 0 开盘插针（应被 clean/close 忽略）
  coaiCandles.push({ tsMs: start, open: 0.5, high: 5.0, low: 0.001, close: 0.2, quoteVolume: 50_000_000 });
  for (let i = 1; i <= 119; i++) {
    let close = 0.05;
    if (i >= 10 && i <= 50) close = 0.05 + ((5.5 - 0.05) * (i - 10)) / 40; // 收盘涨 110x 到 5.5
    else if (i > 50) close = Math.max(0.02, 5.5 * Math.exp(-(i - 50) / 10)); // 崩回 0.02 (-99.6%)
    coaiCandles.push({
      tsMs: start + i * DAY_MS,
      open: close,
      high: close * 1.05,
      low: close * 0.95,
      close,
      quoteVolume: i > 80 ? 400_000 : 12_000_000,
    });
  }
  const coaiCycle = analyzeDailyWashoutAndGraveyard(coaiCandles, 'Binance-Perp');
  assert.ok(coaiCycle !== null);
  assert.ok(coaiCycle.closeMaxPumpX !== null && coaiCycle.closeMaxPumpX >= 100);
  assert.ok(coaiCycle.athDrawdownPct !== null && coaiCycle.athDrawdownPct <= -95);
  assert.equal(coaiCycle.isGraveyard, true);

  const coai = evaluateAlphaControlToken(makeBaseEvalInput({ symbol: 'COAI', cycle: coaiCycle }));
  assert.equal(coai.verdict, 'rejected');
  assert.ok(coai.vetoCodes.includes('T6_100X_GRAVEYARD'));

  // PIPPIN: 即使 OI/MC 高达 70.4%，仍被 T6 墓地淘汰
  const pippin = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'PIPPIN',
    perp: defaultPerp({ oiToMcPct: 70.4 }),
    cycle: { ...coaiCycle, closeMaxPumpX: 81.2, athDrawdownPct: -98.9, isGraveyard: true },
  }));
  assert.equal(pippin.verdict, 'rejected');
  assert.ok(pippin.vetoCodes.includes('T6_100X_GRAVEYARD'));

  // G1: 已上币安现货
  const graduated = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'MYX',
    listingCex: true,
    cexCoinName: 'MYX',
    alphaStatus: 'GRADUATED_TO_BN_SPOT',
  }));
  assert.equal(graduated.verdict, 'rejected');
  assert.ok(graduated.vetoCodes.includes('G1_BN_SPOT'));

  // T4 + C3 Monitoring + T1 无永续
  const ftt = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'FTT',
    bnTags: ['Monitoring'],
    security: cleanSecurity({ verdict: 'CRITICAL_TRAP', isMintable: true, criticalReasons: ['Mint 增发权限未放弃'] }),
    perp: defaultPerp({ windowStage: 'window_a_alpha_only', hasBinancePerp: false, perpVenues: [], totalOiUsd: 0, totalPerpVol24hUsd: 0 }),
    totalVol24hUsd: 80_000,
    dexLiquidityUsd: 3_500,
    alphaLiquidityUsd: 10_000,
  }));
  assert.equal(ftt.verdict, 'rejected');
  assert.ok(ftt.vetoCodes.includes('C3_EXCHANGE_RISK'));
  assert.ok(ftt.vetoCodes.includes('T4_CONTRACT_BACKDOOR'));
  assert.ok(ftt.vetoCodes.includes('T1_NO_EXIT_OR_DEAD'));

  // T1 刷量假池（无永续且 DEX 换手/深度 >= 30x）
  const washDex = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'ZKJ_FAKE',
    perp: defaultPerp({ windowStage: 'window_a_alpha_only', hasBinancePerp: false, perpVenues: [], totalOiUsd: 0, totalPerpVol24hUsd: 0 }),
    totalVol24hUsd: 9_000_000,
    dexLiquidityUsd: 200_000,
    alphaLiquidityUsd: 300_000,
    dexTurnoverToLiq24h: 45,
  }));
  assert.equal(washDex.verdict, 'rejected');
  assert.ok(washDex.vetoCodes.includes('T1_NO_EXIT_OR_DEAD'));

  // C3 高位 1h 极负费率压迫（现时 BTW 2026-12-29）
  const btwLate = evaluateAlphaControlToken(makeBaseEvalInput({
    perp: defaultPerp({ compressed1hVenues: ['Binance(1h)', 'Bybit(1h)'], minFunding8h: -0.1077 }),
  }));
  assert.equal(btwLate.verdict, 'rejected');
  assert.ok(btwLate.vetoCodes.includes('C3_EXCHANGE_RISK'));
});

test('价格一致性防同名撞车（UP/EDGE/ON）、不可穿透链 unpenetrated 诚实降级、观察池 T5 联动与确定性排序', () => {
  // UP / EDGE 韩所同名撞车（±45%）与 ON 股票永续撞车（0.35..2.8）
  assert.equal(isPriceConsistent(1.20, 0.05, 'krw_spot'), false);
  assert.equal(isPriceConsistent(0.055, 0.05, 'krw_spot'), true);
  assert.equal(isPriceConsistent(69.0, 0.067, 'perp'), false);
  assert.equal(isPriceConsistent(0.08, 0.067, 'perp'), true);

  // 不可穿透链（如 Citrea L2 / 无数据）诚实标 unpenetrated，严禁编造控盘率且不得入 candidate
  const unpenBuckets = createEmptyAlphaBuckets('unpenetrated', 'none', null);
  const unpen = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'CTR_L2',
    chainNorm: 'citrea',
    evmChainId: null,
    buckets: unpenBuckets,
    topHoldersPreview: [],
  }));
  assert.equal(unpen.verdict, 'watch');
  assert.equal(unpen.penetrationStatus, 'unpenetrated');
  assert.equal(unpen.effectiveControlMinPct, null);
  assert.equal(unpen.trueFloatMaxUsd, null);
  assert.ok(unpen.failedGates.includes('H1_FULL_PENETRATION'));
  assert.ok(unpen.evidences.some(e => e.id === 'gate-h1-penetration' && e.summary.includes('未穿透')));

  // 销毁占比异常 (>= 99.5%) 同样诚实标 unpenetrated 且 dataAnomalous=true
  const burnAnom = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: [
      { address: '0x000000000000000000000000000000000000dead', pct: 99.7 },
      { address: '0x3333000000000000000000000000000000000001', pct: 0.3, isContract: true, nonce: 1 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    fdvUsd: 10_000_000,
  });
  assert.equal(burnAnom.buckets.dataAnomalous, true);
  assert.equal(burnAnom.buckets.penetrationStatus, 'unpenetrated');
  assert.equal(burnAnom.buckets.effectiveControlMinPct, null);

  // 观察池 T5 解锁联动：90d >= 10% 降级 watch；30d >= 15% 升级 rejected；假内部解锁不影响 candidate
  const watchUnlock = evaluateAlphaControlToken(makeBaseEvalInput({
    unlockLinkage: defaultUnlock({ watchedTokenId: 'btw', externalReal90dPct: 12.5, externalReal90dTokens: 250_000_000 }),
  }));
  assert.equal(watchUnlock.verdict, 'watch');
  assert.ok(watchUnlock.failedGates.includes('T5_UNLOCK_LINKAGE'));

  const rejectUnlock = evaluateAlphaControlToken(makeBaseEvalInput({
    unlockLinkage: defaultUnlock({ watchedTokenId: 'btw', externalReal30dPct: 18, externalReal90dPct: 18, externalReal90dTokens: 360_000_000 }),
  }));
  assert.equal(rejectUnlock.verdict, 'rejected');
  assert.ok(rejectUnlock.vetoCodes.includes('T5_IMMINENT_EXTERNAL_UNLOCK'));

  const nominalOnly = evaluateAlphaControlToken(makeBaseEvalInput({
    unlockLinkage: defaultUnlock({ watchedTokenId: 'btw', nominal90dTokens: 500_000_000 }),
  }));
  assert.equal(nominalOnly.verdict, 'candidate');

  // 确定性排序：candidate(btw_micro > strong_swing) -> watch(45-90d > 外窗) -> rejected(最新上线置顶)
  const candMicro = evaluateAlphaControlToken(makeBaseEvalInput({ alphaKey: 'bsc:0x01', symbol: 'MICRO' }));
  const candSwing = evaluateAlphaControlToken(makeBaseEvalInput({
    alphaKey: 'bsc:0x02',
    symbol: 'SWING',
    fdvUsd: 350_000_000,
    buckets: { ...makeBaseEvalInput().buckets, trueFloatMaxUsd: 6_000_000 },
  }));
  const watchInWin = evaluateAlphaControlToken(makeBaseEvalInput({
    alphaKey: 'bsc:0x03',
    symbol: 'WINW',
    buckets: createEmptyAlphaBuckets('unpenetrated'),
    topHoldersPreview: [],
  }));
  const watchOutWin = evaluateAlphaControlToken(makeBaseEvalInput({
    alphaKey: 'bsc:0x04',
    symbol: 'OUTW',
    listingTime: NOW - 20 * DAY_MS,
    buckets: createEmptyAlphaBuckets('unpenetrated'),
    topHoldersPreview: [],
  }));
  const rejOld = evaluateAlphaControlToken(makeBaseEvalInput({
    alphaKey: 'bsc:0x05',
    symbol: 'REJ_OLD',
    listingTime: NOW - 80 * DAY_MS,
    alphaStatus: 'OFFLINE',
  }));
  const rejNew = evaluateAlphaControlToken(makeBaseEvalInput({
    alphaKey: 'bsc:0x06',
    symbol: 'REJ_NEW',
    listingTime: NOW - 50 * DAY_MS,
    alphaStatus: 'OFFLINE',
  }));
  const sorted = [rejOld, watchOutWin, candSwing, rejNew, watchInWin, candMicro].sort(compareAlphaControlRecords);
  assert.deepEqual(sorted.map(r => r.symbol), ['MICRO', 'SWING', 'WINW', 'OUTW', 'REJ_NEW', 'REJ_OLD']);
});

test('客户端离线验证：429/451 独立冷却、批量 RPC 拆包（<=2 POST）与节点故障切换、400 无合约不误冷却日线源', async () => {
  let clock = NOW;
  const calls: Array<{ url: string; method: string; batchLen?: number }> = [];
  let failAlphaWith451 = true;
  let failGoPlusWith429 = true;
  let rpcNode1Fail = true;

  const mockFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    const parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, method, batchLen: Array.isArray(parsedBody) ? parsedBody.length : undefined });

    if (url.includes('/alpha/all/token/list')) {
      if (failAlphaWith451) return jsonResponse({ msg: 'restricted' }, 451);
      return jsonResponse({ data: [] });
    }
    if (url.includes('api.binance.com/api/v3/ticker/24hr')) {
      return jsonResponse([{ symbol: 'MYXUSDT', lastPrice: '1.5', quoteVolume: '10000000' }]);
    }
    if (url.includes('get-products')) {
      return jsonResponse({ data: [{ b: 'FTT', tags: ['Monitoring'] }] });
    }
    if (url.includes('api.bitget.com/api/v2/mix/market/tickers')) {
      return jsonResponse({ data: [{ symbol: 'BTWUSDT', markPrice: '0.0123', holdingAmount: '100000000', usdtVolume: '2000000' }] });
    }
    if (url.includes('api.bitget.com/api/v2/mix/market/current-fund-rate')) {
      return jsonResponse({ data: [{ symbol: 'BTWUSDT', fundingRate: '-0.0005', fundingRateInterval: '8' }] });
    }
    if (url.includes('api.bithumb.com/public/ticker/ALL_KRW')) {
      return jsonResponse({ status: '0000', data: { USDT: { closing_price: '1400' }, UP: { closing_price: '1680', acc_trade_value_24H: '7000000000' } } });
    }
    if (url.includes('api.upbit.com/v1/market/all')) {
      return jsonResponse([{ market: 'KRW-UP', market_event: { warning: false } }]);
    }
    if (url.includes('api.gopluslabs.io/api/v1/token_security/56')) {
      if (failGoPlusWith429) return jsonResponse({ msg: 'rate limit' }, 429, { 'retry-after': '120' });
      return jsonResponse({
        result: {
          '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa': {
            is_mintable: '0', is_honeypot: '0', can_take_back_ownership: '0',
            transfer_pausable: '0', is_blacklisted: '0', is_proxy: '0', is_open_source: '1',
            buy_tax: '0', sell_tax: '0', holder_count: '44865',
          },
        },
      });
    }
    if (url.startsWith('https://rpc-bad.example')) {
      if (rpcNode1Fail) return jsonResponse({ error: 'down' }, 503);
    }
    if (url.startsWith('https://rpc-ok.example') && Array.isArray(parsedBody)) {
      const resp = parsedBody.map((item: { id: number; method: string; params: string[] }) => ({
        jsonrpc: '2.0',
        id: item.id,
        result: item.method === 'eth_getCode'
          ? (item.params[0].endsWith('0') ? '0x60806040' : '0x')
          : '0x0',
      }));
      return jsonResponse(resp);
    }
    if (url.includes('api.bitget.com/api/v2/spot/market/candles')) {
      // 模拟 Bitget 现货无该币返回 400 -> 不应误冷却 bitget_spot
      return jsonResponse({ code: '40001', msg: 'invalid symbol' }, 400);
    }
    if (url.includes('api.gateio.ws/api/v4/spot/candlesticks')) {
      return jsonResponse([
        [String(Math.floor((NOW - 3 * DAY_MS) / 1000)), '100000', '0.02', '0.022', '0.018', '0.019'],
        [String(Math.floor((NOW - 2 * DAY_MS) / 1000)), '120000', '0.021', '0.023', '0.019', '0.02'],
        [String(Math.floor((NOW - 1 * DAY_MS) / 1000)), '90000', '0.020', '0.022', '0.019', '0.021'],
      ]);
    }
    return jsonResponse({}, 404);
  };

  const clients = createAlphaControlClients({
    fetchImpl: mockFetch,
    now: () => clock,
    goplusMinIntervalMs: 0,
    rpcUrls: { 56: ['https://rpc-bad.example', 'https://rpc-ok.example'] },
  });

  // 1. Alpha 列表 451 冷却，但不影响 Binance Spot / Bitget / Bithumb / Upbit 正常拉取
  const disc1 = await clients.fetchDiscoveryBulk();
  assert.equal(disc1.alphaListOk, false);
  assert.equal(disc1.bnSpotOk, true);
  assert.equal(disc1.bitgetPerpsByBase.get('BTW')?.oiUsd, 1_230_000);
  assert.equal(disc1.bnMonitoringAssets.has('FTT'), true);
  assert.ok((clients.getCooldownSnapshot().alpha_list ?? 0) > clock);

  // 冷却期内不再重复请求 alpha/all/token/list
  const alphaCallsBefore = calls.filter(c => c.url.includes('/alpha/all/token/list')).length;
  await clients.fetchDiscoveryBulk();
  assert.equal(calls.filter(c => c.url.includes('/alpha/all/token/list')).length, alphaCallsBefore);

  // 2. GoPlus 429 遵循 Retry-After=120s 独立冷却，冷却过后恢复正常
  const gp1 = await clients.fetchGoPlusSecurity('bsc', '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa');
  assert.equal(gp1.ok, false);
  assert.equal(clients.getCooldownSnapshot().goplus, clock + 120_000);
  failGoPlusWith429 = false;
  clock += 121_000;
  const gp2 = await clients.fetchGoPlusSecurity('bsc', '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa');
  assert.equal(gp2.ok, true);
  assert.equal(gp2.security.verdict, 'CLEAN');

  // 3. 15 个 EVM 地址拆为 2 次批量 RPC POST，主节点 503 自动故障切换到次节点并解析合约/EOA/nonce
  const addrs = Array.from({ length: 15 }, (_, i) => `0x${String(i + 10).padStart(40, '0')}`);
  const rpcRes = await clients.fetchEvmAddressProfiles(56, addrs);
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.profiles.size, 15);
  assert.equal(rpcRes.profiles.get(addrs[0]!)?.isContract, true); // endsWith('0')
  assert.equal(rpcRes.profiles.get(addrs[1]!)?.isContract, false);
  assert.equal(rpcRes.profiles.get(addrs[1]!)?.nonce, 0);
  const okRpcPosts = calls.filter(c => c.url.startsWith('https://rpc-ok.example'));
  assert.equal(okRpcPosts.length, 2, '15 地址应拆分为 <= 2 次批量 HTTP POST');
  assert.equal(okRpcPosts[0]!.batchLen, 16);
  assert.equal(okRpcPosts[1]!.batchLen, 14);

  // 4. Bitget 现货返回 400 无此交易对时自动切 Gate 现货，且不给 kline:bitget_spot 加冷却
  const cycle = await clients.fetchDailyKlines({ symbol: 'BTW', hasBinancePerp: false });
  assert.ok(cycle !== null);
  assert.equal(cycle.source, 'Gate-Spot');
  assert.equal(clients.getCooldownSnapshot()['kline:bitget_spot'], undefined);

  await clients.close();
});

test('分层调度引擎：有界队列优先 45–90d、UP 撞名平反、Window B 补查 BN OI、30s 手动冷却、停机/暂停即刻丢弃未提交结果与静默零外网', async () => {
  await withTempDir('alpha-scanner', async (dir) => {
    let clock = NOW;
    const store = createTokenRegimeStore({ dir });
    const candidateCallbacks: string[] = [];

    // 构造 Discovery 列表：BTW(65d, 候选) + UP(70d, 韩所同名撞车平反) + NES(55d, offline+offsell 跳过深扫) + 95 枚窗口外新币(测试 <=80 截断与 P1 优先)
    const extraOutsideTokens = Array.from({ length: 95 }, (_, idx) => ({
      alphaId: `ALPHA_OUT_${idx}`,
      symbol: `OUT${idx}`,
      name: `Out Token ${idx}`,
      chainId: '56',
      chainName: 'BSC',
      contractAddress: `0x900000000000000000000000000000000000${String(idx + 1000)}`,
      decimals: 18,
      listingTime: NOW - (10 + (idx % 25)) * DAY_MS,
      onlineTge: idx < 5,
      onlineAirdrop: false,
      listingCex: false,
      cexCoinName: '',
      offline: false,
      offsell: false,
      fullyDelisted: false,
      stockState: false,
      price: '0.5',
      marketCap: '10000000',
      fdv: '50000000',
      liquidity: '200000',
      volume24h: String(500_000 + idx * 1000),
      holders: '3000',
      totalSupply: '100000000',
      circulatingSupply: '20000000',
    }));

    const alphaPayload = {
      data: [
        {
          alphaId: 'ALPHA_778',
          symbol: 'BTW',
          name: 'Bitway',
          chainId: '56',
          chainName: 'BSC',
          contractAddress: '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa',
          decimals: 18,
          listingTime: NOW - 65 * DAY_MS,
          onlineTge: true,
          onlineAirdrop: true,
          listingCex: false,
          cexCoinName: '',
          offline: false,
          offsell: false,
          fullyDelisted: false,
          stockState: false,
          price: '0.0123',
          marketCap: '24000000',
          fdv: '123000000',
          liquidity: '420000',
          volume24h: '800000',
          holders: '44865',
          totalSupply: '10000000000',
          circulatingSupply: '2000000000',
        },
        {
          alphaId: 'ALPHA_801',
          symbol: 'UP',
          name: 'Unit Protocol BSC',
          chainId: '56',
          chainName: 'BSC',
          contractAddress: '0x555045b0ee1ee319a660a5e3d604ca0ffa35bbbb',
          decimals: 18,
          listingTime: NOW - 70 * DAY_MS,
          onlineTge: true,
          onlineAirdrop: false,
          listingCex: false,
          cexCoinName: '',
          offline: false,
          offsell: false,
          fullyDelisted: false,
          stockState: false,
          price: '0.05',
          marketCap: '10000000',
          fdv: '50000000',
          liquidity: '300000',
          volume24h: '900000',
          holders: '8000',
          totalSupply: '1000000000',
          circulatingSupply: '200000000',
        },
        {
          alphaId: 'ALPHA_802',
          symbol: 'NES',
          name: 'Nesa',
          chainId: '56',
          chainName: 'BSC',
          contractAddress: '0x666045b0ee1ee319a660a5e3d604ca0ffa35cccc',
          decimals: 18,
          listingTime: NOW - 55 * DAY_MS,
          onlineTge: false,
          onlineAirdrop: false,
          listingCex: false,
          cexCoinName: '',
          offline: true,
          offsell: true,
          fullyDelisted: false,
          stockState: false,
          price: '0.1',
          marketCap: '5000000',
          fdv: '20000000',
          liquidity: '100000',
          volume24h: '300000',
          holders: '2000',
        },
        ...extraOutsideTokens,
      ],
    };

    const deepScannedAddrs: string[] = [];
    const mockFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
      if (url.includes('/alpha/all/token/list')) return jsonResponse(alphaPayload);
      if (url.includes('api.binance.com/api/v3/ticker/24hr')) return jsonResponse([]);
      if (url.includes('get-products')) return jsonResponse({ data: [] });
      if (url.includes('api.bitget.com/api/v2/mix/market/tickers')) {
        return jsonResponse({
          data: [
            { symbol: 'BTWUSDT', markPrice: '0.0123', holdingAmount: '200000000', usdtVolume: '4000000' },
            { symbol: 'UPUSDT', markPrice: '0.051', holdingAmount: '30000000', usdtVolume: '2500000' },
          ],
        });
      }
      if (url.includes('api.bitget.com/api/v2/mix/market/current-fund-rate')) {
        return jsonResponse({
          data: [
            { symbol: 'BTWUSDT', fundingRate: '-0.0006', fundingRateInterval: '8' },
            { symbol: 'UPUSDT', fundingRate: '-0.0002', fundingRateInterval: '8' },
          ],
        });
      }
      if (url.includes('api.bithumb.com/public/ticker/ALL_KRW')) {
        // Bithumb KRW-UP 价格 $1.20（与 BSC Alpha UP $0.05 撞名！应被防撞名护栏忽略）
        return jsonResponse({
          status: '0000',
          data: {
            USDT: { closing_price: '1400' },
            UP: { closing_price: '1680', acc_trade_value_24H: '42000000000' },
          },
        });
      }
      if (url.includes('api.upbit.com/v1/market/all')) {
        return jsonResponse([{ market: 'KRW-UP', market_event: { warning: true } }]);
      }
      if (url.includes('api.upbit.com/v1/ticker')) {
        return jsonResponse([
          { market: 'KRW-USDT', trade_price: 1400, acc_trade_price_24h: 10_000_000_000 },
          // Upbit KRW-UP $1.25（同名撞车：即使有 DAXA warning 也绝不能误杀 BSC UP）
          { market: 'KRW-UP', trade_price: 1750, acc_trade_price_24h: 56_000_000_000 },
        ]);
      }
      if (url.includes('fapi.binance.com/fapi/v1/openInterest?symbol=BTWUSDT')) {
        return jsonResponse({ symbol: 'BTWUSDT', openInterest: '400000000', time: clock });
      }
      if (url.includes('api.gopluslabs.io/api/v1/token_security/56')) {
        const match = /contract_addresses=([^&]+)/.exec(url);
        const addr = decodeURIComponent(match?.[1] ?? '').toLowerCase();
        deepScannedAddrs.push(addr);
        return jsonResponse({
          result: {
            [addr]: {
              is_mintable: '0', is_honeypot: '0', can_take_back_ownership: '0',
              transfer_pausable: '0', is_blacklisted: '0', is_proxy: '0', is_open_source: '1',
              buy_tax: '0', sell_tax: '0', holder_count: '20000',
            },
          },
        });
      }
      if (url.includes('web3.okx.com/priapi/v1/dx/market/v2/holders/ranking-list')) {
        return jsonResponse({
          code: 0,
          data: {
            summaryVO: { totalHolderAmount: 44865 },
            holderRankingList: [
              { holderWalletAddress: '0x76d7753100000000000000000000000000000001', holdAmountPercentage: '92.02', holdAmount: '9202000000' },
              { holderWalletAddress: '0x7d45571300000000000000000000000000000003', holdAmountPercentage: '6.20', holdAmount: '620000000' },
              { holderWalletAddress: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', holdAmountPercentage: '1.20', holdAmount: '120000000' },
            ],
          },
        });
      }
      if (url.startsWith('https://rpc-bsc.example') && typeof init.body === 'string') {
        const batch = JSON.parse(init.body) as Array<{ id: number; method: string; params: string[] }>;
        return jsonResponse(batch.map(item => ({
          jsonrpc: '2.0',
          id: item.id,
          result: item.method === 'eth_getCode'
            ? (item.params[0].endsWith('1') ? '0x60806040' : '0x')
            : '0x0',
        })));
      }
      if (url.includes('fapi.binance.com/fapi/v1/klines') || url.includes('api.bitget.com/api/v2/spot/market/candles')) {
        return jsonResponse([
          [NOW - 20 * DAY_MS, '0.025', '0.030', '0.020', '0.028', '100', NOW - 19 * DAY_MS, '5000000'],
          [NOW - 10 * DAY_MS, '0.015', '0.016', '0.012', '0.014', '50', NOW - 9 * DAY_MS, '1000000'],
          [NOW - 1 * DAY_MS, '0.012', '0.013', '0.012', '0.0123', '30', NOW, '600000'],
        ]);
      }
      return jsonResponse({}, 404);
    };

    const clients = createAlphaControlClients({
      fetchImpl: mockFetch,
      now: () => clock,
      goplusMinIntervalMs: 0,
      rpcUrls: { 56: ['https://rpc-bsc.example'] },
    });

    const scanner = createAlphaControlScanner({
      store,
      clients,
      now: () => clock,
      deepScanBatchSize: 2,
      getPerpSnapshot: () => ({
        bulkRowsByBase: new Map([
          ['BTW', [{
            exchange: 'binance',
            symbol: 'BTWUSDT',
            base: 'BTW',
            price: 0.0123,
            change24hPct: 1.5,
            fundingRate8h: -0.0007,
            fundingAnnualizedPct: -76.6,
            oiCoin: null,
            oiUsd: null, // 触发深扫单飞补查 Binance OI
            volume24hUsd: 12_000_000,
            updatedAt: clock,
          }]],
        ]),
      }),
      onCandidateDiscovered: (rec) => {
        candidateCallbacks.push(rec.symbol);
      },
    });

    const tick1 = await scanner.tick();
    assert.equal(tick1.ranDiscovery, true);
    assert.equal(tick1.deepScannedKeys.length, 2, '每批深扫 2 枚（BTW + UP），跳过 NES 早期下线淘汰');
    assert.ok(!deepScannedAddrs.includes('0x666045b0ee1ee319a660a5e3d604ca0ffa35cccc'), '不应浪费深扫配额给 Alpha 下线币 NES');

    const view = scanner.stateView();
    assert.equal(view.items.length, 80, '有界追踪队列上限 80 枚');
    assert.equal(view.meta.inWindow45_90Count, 3, '45–90d 黄金窗全量纳入');

    const btw = view.items.find(i => i.symbol === 'BTW')!;
    assert.equal(btw.verdict, 'candidate');
    assert.equal(btw.tier, 'btw_micro');
    assert.equal(btw.windowStage, 'window_b');
    // Binance OI 400M * 0.0123 = $4.92M + Bitget OI 200M * 0.0123 = $2.46M => $7.38M
    assert.ok(btw.perp.totalOiUsd >= 7_300_000, `6 所单边 OI 应含补查 BN OI + Bitget OI，实际 ${btw.perp.totalOiUsd}`);

    // UP 韩所同名撞车平反：Upbit($1.25)/Bithumb($1.20) 均因价格偏离 >45% 被屏蔽，不触发 T3/C3，晋升 candidate！
    const up = view.items.find(i => i.symbol === 'UP')!;
    assert.equal(up.verdict, 'candidate');
    assert.equal(up.krw.krwCollisionIgnored, true);
    assert.equal(up.krw.krwSpotVol24hUsd, 0);
    assert.equal(up.krw.upbitWarning, false);

    // NES 直接归入 rejected
    const nes = view.items.find(i => i.symbol === 'NES')!;
    assert.equal(nes.verdict, 'rejected');
    assert.ok(nes.vetoCodes.includes('C3_EXCHANGE_RISK'));
    assert.deepEqual(candidateCallbacks.sort(), ['BTW', 'UP']);

    // 手动刷新 30s 冷却验证
    const r1 = await scanner.refreshNow();
    assert.equal(r1.refreshed, true);
    const r2 = await scanner.refreshNow();
    assert.equal(r2.refreshed, false);
    assert.ok(r2.cooldownRemainingMs > 0 && r2.cooldownRemainingMs <= 30_000);

    // L089：暂停采样立即中止在途扫描并丢弃未提交结果
    const slowGate: { release: (() => void) | null } = { release: null };
    let slowAborted = false;
    const slowClients: AlphaControlClients = {
      ...clients,
      async fetchDiscoveryBulk(sig) {
        return await new Promise((resolve) => {
          sig?.addEventListener('abort', () => { slowAborted = true; }, { once: true });
          slowGate.release = () => resolve({
            alphaTokens: [{
              alphaKey: 'bsc:0x9999000000000000000000000000000000000099',
              alphaId: 'ALPHA_GHOST',
              tokenId: null,
              symbol: 'GHOST',
              name: 'Ghost After Pause',
              chainIdRaw: '56',
              chainName: 'BSC',
              chainNorm: 'bsc',
              evmChainId: 56,
              contractAddress: '0x9999000000000000000000000000000000000099',
              decimals: 18,
              listingTime: NOW - 60 * DAY_MS,
              onlineTge: false,
              onlineAirdrop: false,
              listingCex: false,
              cexCoinName: null,
              offline: false,
              offsell: false,
              fullyDelisted: false,
              stockState: false,
              rwaInfo: null,
              alphaStatus: 'ACTIVE',
              priceUsd: 1,
              marketCapUsd: 10_000_000,
              fdvUsd: 20_000_000,
              liquidityUsd: 200_000,
              volume24hUsd: 500_000,
              holdersCount: 1000,
              totalSupply: 20_000_000,
              circulatingSupply: 10_000_000,
            }],
            bnSpotPriceByBase: new Map(),
            bnMonitoringAssets: new Set(),
            bnTagsByBase: new Map(),
            bitgetPerpsByBase: new Map(),
            bithumbKrwByBase: new Map(),
            bithumbUsdtKrw: null,
            upbitKrwMetaByBase: new Map(),
            alphaListOk: true,
            bnSpotOk: true,
            sources: [],
          });
        });
      },
    };
    const pauseScanner = createAlphaControlScanner({ store, clients: slowClients, now: () => clock });
    const inFlight = pauseScanner.runDiscovery();
    // 暂停采样并通知扫描器
    store.saveSampling({ samplingEnabled: false }, clock);
    pauseScanner.notifySamplingChanged(false);
    assert.equal(slowAborted, true, '暂停采样应立即中止在途 AbortSignal');
    slowGate.release?.();
    const committed = await inFlight;
    assert.equal(committed, false);
    assert.equal(store.getAlphaControlSnapshot('bsc:0x9999000000000000000000000000000000000099'), null, '暂停后未提交结果必须丢弃');

    // 恢复采样后验证 shutdown 同样丢弃未提交结果
    store.saveSampling({ samplingEnabled: true }, clock);
    pauseScanner.notifySamplingChanged(true);
    slowAborted = false;
    const inFlight2 = pauseScanner.runDiscovery();
    pauseScanner.shutdown();
    assert.equal(slowAborted, true, 'shutdown 应立即中止在途 AbortSignal');
    slowGate.release?.();
    assert.equal(await inFlight2, false);
    assert.equal(store.getAlphaControlSnapshot('bsc:0x9999000000000000000000000000000000000099'), null);

    // 静默替身态：零外网请求
    const silentScanner = createAlphaControlScanner({ store, silent: true, now: () => clock });
    assert.equal(silentScanner.isSilent(), true);
    const silentTick = await silentScanner.tick();
    assert.deepEqual(silentTick, { ranDiscovery: false, deepScannedKeys: [] });
    const silentRefresh = await silentScanner.refreshNow();
    assert.equal(silentRefresh.refreshed, false);

    await scanner.close();
    await pauseScanner.close();
    await silentScanner.close();
    await clients.close();
    store.close();
  });
});

test('SQLite 持久化：旧库无损升级、revision() 语义、7 天过期清理与损坏库自动降级内存只读态', async () => {
  // 1. 模拟 v0.411.0 旧库（不含 alpha_control_snapshots / alpha_control_meta 表）
  await withTempDir('alpha-store-upgrade', async (dir) => {
    const dbPath = join(dir, TOKEN_REGIME_DB_FILE);
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE watched_tokens (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, display_name TEXT NOT NULL,
        llama_slug TEXT, total_supply REAL, notes TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO watched_tokens VALUES ('btw', 'BTW', 'Bitway', 'bitway', 10000000000, 'golden', 1, 1000, 1000);
    `);
    legacy.close();

    const store = createTokenRegimeStore({ dir });
    assert.equal(store.status().degraded, false);
    assert.equal(store.listWatchedTokens().length, 1, '旧观察池数据应 100% 无损保留');

    const revBefore = store.revision();
    const freshRec = evaluateAlphaControlToken(makeBaseEvalInput({
      alphaKey: 'bsc:0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa',
      discoveredAt: NOW,
    }));
    const activeOldDiscoveredRec = evaluateAlphaControlToken(makeBaseEvalInput({
      alphaKey: 'bsc:0x444045b0ee1ee319a660a5e3d604ca0ffa35acbb',
      symbol: 'ACTV',
      discoveredAt: NOW - 8 * DAY_MS,
    }));
    const expiredRec = {
      ...evaluateAlphaControlToken(makeBaseEvalInput({
        alphaKey: 'bsc:0x0000000000000000000000000000000000009999',
        symbol: 'OLD',
        discoveredAt: NOW - 8 * DAY_MS,
      })),
      updatedAt: NOW - 8 * DAY_MS,
    };
    store.upsertAlphaControlSnapshots([freshRec, activeOldDiscoveredRec, expiredRec]);
    store.saveAlphaControlMeta({
      lastDiscoveryAt: NOW,
      lastDeepScanAt: NOW,
      universeTotal: 120,
      inWindow45_90Count: 42,
      sources: [],
      updatedAt: NOW,
    });
    assert.ok(store.revision() > revBefore, '写入新表应正常推进 revision()');
    assert.equal(store.listAlphaControlSnapshots().length, 3);
    assert.equal(store.getAlphaControlSnapshot(freshRec.alphaKey)?.verdict, 'candidate');
    assert.equal(store.getAlphaControlMeta()?.inWindow45_90Count, 42);

    // 7 天过期清理仅清理 discoveredAt 与 updatedAt 均超过 7 天的停更快照，保留活跃刷新快照
    store.pruneAndCheckpoint(NOW);
    assert.equal(store.listAlphaControlSnapshots().length, 2);
    assert.equal(store.getAlphaControlSnapshot(expiredRec.alphaKey), null);
    assert.ok(store.getAlphaControlSnapshot(activeOldDiscoveredRec.alphaKey) !== null);
    assert.ok(store.getAlphaControlSnapshot(freshRec.alphaKey) !== null);
    store.close();
  });

  // 2. 损坏的 SQLite 文件自动降级内存只读态，读写新表绝不抛未捕获异常
  await withTempDir('alpha-store-corrupt', async (dir) => {
    writeFileSync(join(dir, TOKEN_REGIME_DB_FILE), 'not-a-valid-sqlite-database-header!!!', 'utf8');
    const store = createTokenRegimeStore({ dir });
    assert.equal(store.status().degraded, true);
    assert.equal(store.revision(), -1);
    assert.deepEqual(store.listAlphaControlSnapshots(), []);
    assert.equal(store.getAlphaControlSnapshot('bsc:0x1'), null);
    assert.equal(store.getAlphaControlMeta(), null);
    assert.doesNotThrow(() => {
      store.upsertAlphaControlSnapshots([evaluateAlphaControlToken(makeBaseEvalInput())]);
      store.saveAlphaControlMeta({
        lastDiscoveryAt: NOW,
        lastDeepScanAt: NOW,
        universeTotal: 1,
        inWindow45_90Count: 1,
        sources: [],
        updatedAt: NOW,
      });
    });
    store.close();
  });
});

test('回归 [P2]：首日低点插针不误杀 45–90 天洗盘新币为 T6，且无 DEX 换手时 Alpha 24h 换手/流动性>=30x 兜底触发 T1', () => {
  // 1. 首日开盘下插针（low=0.0005）但第 2 日起在 0.02..0.045 平稳洗盘，收于 0.025（若未排除首日低点会被误算 50x 触发 T6）
  const launchWickCandles: AlphaDailyCandle[] = [
    { tsMs: NOW - 60 * DAY_MS, open: 0.04, high: 0.08, low: 0.0005, close: 0.04, quoteVolume: 20_000_000 },
  ];
  for (let i = 1; i <= 59; i++) {
    const close = i < 20 ? 0.04 - (i * 0.0008) : 0.025;
    launchWickCandles.push({
      tsMs: NOW - (60 - i) * DAY_MS,
      open: close,
      high: close * 1.08,
      low: Math.max(0.02, close * 0.92),
      close,
      quoteVolume: i > 45 ? 1_000_000 : 8_000_000,
    });
  }
  const cycle = analyzeDailyWashoutAndGraveyard(launchWickCandles, 'Binance-Perp');
  assert.ok(cycle !== null);
  assert.ok(cycle.runupFrom180dLowX !== null && cycle.runupFrom180dLowX <= 1.3, `预期 <=1.3x，实际 ${cycle.runupFrom180dLowX}`);
  assert.equal(cycle.isExtended180d, false);
  assert.equal(cycle.isGraveyard, false);

  const safeNewCoin = evaluateAlphaControlToken(makeBaseEvalInput({ symbol: 'NEWWASH', cycle }));
  assert.equal(safeNewCoin.verdict, 'candidate');
  assert.ok(!safeNewCoin.vetoCodes.includes('T6_100X_GRAVEYARD'));

  // 2. T1 刷量假池在线兜底：无主流永续、dexTurnoverToLiq24h=null，Alpha 24h 换手/流动性 = 5.4M / 150K = 36.0x >= 30x
  const alphaWash = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'ALPHAWASH',
    perp: defaultPerp({ windowStage: 'window_a_alpha_only', hasBinancePerp: false, perpVenues: [], totalOiUsd: 0, totalPerpVol24hUsd: 0 }),
    dexLiquidityUsd: null,
    dexVolume24hUsd: null,
    dexTurnoverToLiq24h: null,
    alphaLiquidityUsd: 150_000,
    alphaVolume24hUsd: 5_400_000,
    totalSpotVol24hUsd: 5_400_000,
    totalVol24hUsd: 5_400_000,
  }));
  assert.equal(alphaWash.verdict, 'rejected');
  assert.ok(alphaWash.vetoCodes.includes('T1_NO_EXIT_OR_DEAD'));
  assert.ok(alphaWash.evidences.some(e => e.id === 'veto-t1-dead' && e.summary.includes('Alpha 24h 换手/流动性高达 36.0x')));

  // 正常 Alpha 换手（<30x）不被 T1 误杀，仅因缺永续留在 watch
  const alphaNormal = evaluateAlphaControlToken(makeBaseEvalInput({
    symbol: 'ALPHANORM',
    perp: defaultPerp({ windowStage: 'window_a_alpha_only', hasBinancePerp: false, perpVenues: [], totalOiUsd: 0, totalPerpVol24hUsd: 0 }),
    dexLiquidityUsd: null,
    dexVolume24hUsd: null,
    dexTurnoverToLiq24h: null,
    alphaLiquidityUsd: 400_000,
    alphaVolume24hUsd: 800_000,
    totalSpotVol24hUsd: 800_000,
    totalVol24hUsd: 800_000,
  }));
  assert.equal(alphaNormal.verdict, 'watch');
  assert.ok(!alphaNormal.vetoCodes.includes('T1_NO_EXIT_OR_DEAD'));
});

test('回归 [P1 & P3]：重启未跑 Discovery 直接深扫/单币刷新与单源冷却保留既有 KRW/Bitget 结论；轮替超 80 枚保持 discoveredAt 与 trackedCount<=80', async () => {
  await withTempDir('alpha-p1-p3-regression', async (dir) => {
    let clock = NOW;
    const store = createTokenRegimeStore({ dir });

    let failBitget = false;
    let failBithumb = false;
    let failUpbit = false;
    let includeRotatedNewWave = false;

    const krwWarnAddr = '0x111100000000000000000000000000000000aa01';
    const bgOnlyAddr = '0x222200000000000000000000000000000000bb02';
    const krwWarnKey = `bsc:${krwWarnAddr}`;
    const bgOnlyKey = `bsc:${bgOnlyAddr}`;

    const buildAlphaList = () => {
      const base = [
        {
          alphaId: 'ALPHA_KRW',
          symbol: 'KRWWARN',
          name: 'Krw Warn Token',
          chainId: '56',
          chainName: 'BSC',
          contractAddress: krwWarnAddr,
          decimals: 18,
          listingTime: NOW - 60 * DAY_MS,
          onlineTge: true,
          onlineAirdrop: false,
          listingCex: false,
          cexCoinName: '',
          offline: false,
          offsell: false,
          fullyDelisted: false,
          stockState: false,
          price: '0.1',
          marketCap: '15000000',
          fdv: '60000000',
          liquidity: '400000',
          volume24h: '500000',
          holders: '12000',
          totalSupply: '600000000',
          circulatingSupply: '150000000',
        },
        {
          alphaId: 'ALPHA_BG',
          symbol: 'BGFUT',
          name: 'Bitget Only Perp Token',
          chainId: '56',
          chainName: 'BSC',
          contractAddress: bgOnlyAddr,
          decimals: 18,
          listingTime: NOW - 62 * DAY_MS,
          onlineTge: true,
          onlineAirdrop: false,
          listingCex: false,
          cexCoinName: '',
          offline: false,
          offsell: false,
          fullyDelisted: false,
          stockState: false,
          price: '0.05',
          marketCap: '12000000',
          fdv: '50000000',
          liquidity: '350000',
          volume24h: '600000',
          holders: '18000',
          totalSupply: '1000000000',
          circulatingSupply: '240000000',
        },
      ];
      const wave1 = Array.from({ length: 85 }, (_, idx) => ({
        alphaId: `ALPHA_W1_${idx}`,
        symbol: `W1T${idx}`,
        name: `Wave1 Token ${idx}`,
        chainId: '56',
        chainName: 'BSC',
        contractAddress: `0x300000000000000000000000000000000000${String(idx + 1000)}`,
        decimals: 18,
        listingTime: NOW - (10 + (idx % 20)) * DAY_MS,
        onlineTge: false,
        onlineAirdrop: false,
        listingCex: false,
        cexCoinName: '',
        offline: false,
        offsell: false,
        fullyDelisted: false,
        stockState: false,
        price: '0.2',
        marketCap: '8000000',
        fdv: '30000000',
        liquidity: '200000',
        volume24h: String(300_000 + idx * 100),
        holders: '2000',
      }));
      const wave2 = includeRotatedNewWave
        ? Array.from({ length: 15 }, (_, idx) => ({
            alphaId: `ALPHA_W2_${idx}`,
            symbol: `W2T${idx}`,
            name: `Wave2 Hot Token ${idx}`,
            chainId: '56',
            chainName: 'BSC',
            contractAddress: `0x400000000000000000000000000000000000${String(idx + 2000)}`,
            decimals: 18,
            listingTime: NOW - 15 * DAY_MS,
            onlineTge: true,
            onlineAirdrop: false,
            listingCex: false,
            cexCoinName: '',
            offline: false,
            offsell: false,
            fullyDelisted: false,
            stockState: false,
            price: '0.3',
            marketCap: '10000000',
            fdv: '40000000',
            liquidity: '300000',
            volume24h: String(5_000_000 + idx * 10_000),
            holders: '4000',
          }))
        : [];
      return { data: [...base, ...wave1, ...wave2] };
    };

    const mockFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
      if (url.includes('/alpha/all/token/list')) return jsonResponse(buildAlphaList());
      if (url.includes('api.binance.com/api/v3/ticker/24hr')) return jsonResponse([]);
      if (url.includes('get-products')) return jsonResponse({ data: [] });
      if (url.includes('api.bitget.com/api/v2/mix/market/tickers')) {
        if (failBitget) return jsonResponse({ msg: 'rate limit' }, 429);
        return jsonResponse({
          code: '00000',
          data: [
            { symbol: 'BGFUTUSDT', markPrice: '0.05', holdingAmount: '60000000', usdtVolume: '8000000' },
            { symbol: 'KRWWARNUSDT', markPrice: '0.1', holdingAmount: '20000000', usdtVolume: '3000000' },
          ],
        });
      }
      if (url.includes('api.bitget.com/api/v2/mix/market/current-fund-rate')) {
        if (failBitget) return jsonResponse({ msg: 'rate limit' }, 429);
        return jsonResponse({
          code: '00000',
          data: [
            { symbol: 'BGFUTUSDT', fundingRate: '-0.0005', fundingRateInterval: '8' },
            { symbol: 'KRWWARNUSDT', fundingRate: '-0.0002', fundingRateInterval: '8' },
          ],
        });
      }
      if (url.includes('api.bithumb.com/public/ticker/ALL_KRW')) {
        if (failBithumb) return jsonResponse({ msg: 'service unavailable' }, 503);
        return jsonResponse({
          status: '0000',
          data: {
            USDT: { closing_price: '1400' },
            // KRWWARN 价格 $0.10（与 Alpha 价一致），Bithumb 24h 量 = $2.5M（占现货 >80%）
            KRWWARN: { closing_price: '140', acc_trade_value_24H: '3500000000' },
          },
        });
      }
      if (url.includes('api.upbit.com/v1/market/all')) {
        if (failUpbit) return jsonResponse({ msg: 'rate limit' }, 429);
        return jsonResponse([{ market: 'KRW-KRWWARN', market_event: { warning: true } }]);
      }
      if (url.includes('api.upbit.com/v1/ticker')) {
        if (failUpbit) return jsonResponse({ msg: 'rate limit' }, 429);
        return jsonResponse([
          { market: 'KRW-USDT', trade_price: 1400, acc_trade_price_24h: 10_000_000_000 },
          { market: 'KRW-KRWWARN', trade_price: 141, acc_trade_price_24h: 980_000_000 },
        ]);
      }
      if (url.includes('api.gopluslabs.io/api/v1/token_security/56')) {
        const match = /contract_addresses=([^&]+)/.exec(url);
        const addr = decodeURIComponent(match?.[1] ?? '').toLowerCase();
        return jsonResponse({
          result: {
            [addr]: {
              is_mintable: '0', is_honeypot: '0', can_take_back_ownership: '0',
              transfer_pausable: '0', is_blacklisted: '0', is_proxy: '0', is_open_source: '1',
              buy_tax: '0', sell_tax: '0', holder_count: '15000',
            },
          },
        });
      }
      if (url.includes('web3.okx.com/priapi/v1/dx/market/v2/holders/ranking-list')) {
        return jsonResponse({
          code: 0,
          data: {
            summaryVO: { totalHolderAmount: 15000 },
            holderRankingList: [
              { holderWalletAddress: '0x76d7753100000000000000000000000000000001', holdAmountPercentage: '92.0', holdAmount: '920000000' },
              { holderWalletAddress: '0x7d45571300000000000000000000000000000003', holdAmountPercentage: '6.5', holdAmount: '65000000' },
            ],
          },
        });
      }
      if (url.startsWith('https://rpc-bsc.example') && typeof init.body === 'string') {
        const batch = JSON.parse(init.body) as Array<{ id: number; method: string; params: string[] }>;
        return jsonResponse(batch.map(item => ({
          jsonrpc: '2.0',
          id: item.id,
          result: item.method === 'eth_getCode'
            ? (item.params[0].endsWith('1') ? '0x60806040' : '0x')
            : '0x0',
        })));
      }
      if (url.includes('api.bitget.com/api/v2/spot/market/candles')) {
        return jsonResponse({
          data: [
            [NOW - 20 * DAY_MS, '0.1', '0.12', '0.09', '0.11', '100', '1000000', '1000000'],
            [NOW - 1 * DAY_MS, '0.05', '0.055', '0.048', '0.05', '50', '500000', '500000'],
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const clients1 = createAlphaControlClients({
      fetchImpl: mockFetch,
      now: () => clock,
      goplusMinIntervalMs: 0,
      rpcUrls: { 56: ['https://rpc-bsc.example'] },
    });
    const scanner1 = createAlphaControlScanner({ store, clients: clients1, now: () => clock, deepScanBatchSize: 2 });

    // Round 1：正常 Discovery + 深扫 KRWWARN 与 BGFUT
    await scanner1.tick();
    const discTime1 = clock;
    const krwBefore = store.getAlphaControlSnapshot(krwWarnKey)!;
    const bgBefore = store.getAlphaControlSnapshot(bgOnlyKey)!;
    assert.equal(krwBefore.verdict, 'rejected');
    assert.equal(krwBefore.krw.upbitWarning, true);
    assert.ok(krwBefore.krw.krwSpotVol24hUsd >= 3_000_000);
    assert.ok(krwBefore.vetoCodes.includes('C3_EXCHANGE_RISK'));
    assert.ok(krwBefore.vetoCodes.includes('T3_CEX_KRW_TRAP'));
    assert.equal(bgBefore.verdict, 'candidate');
    assert.equal(bgBefore.windowStage, 'window_a_perp');
    assert.deepEqual(bgBefore.perp.perpVenues, ['Bitget']);
    assert.equal(bgBefore.discoveredAt, discTime1);
    await scanner1.close();
    await clients1.close();

    // (a) 模拟服务重启：新 scanner 实例（cachedDiscovery=null），仅过 5 分钟（<15m Discovery 周期）
    // 直接执行单币 refreshNow(alphaKey) 与 runDeepScanBatch -> 绝不清空既有 KRW 警示/成交与 Bitget 永续腿！
    clock += 5 * 60_000;
    const restartedAlerts: string[] = [];
    const clients2 = createAlphaControlClients({
      fetchImpl: mockFetch,
      now: () => clock,
      goplusMinIntervalMs: 0,
      rpcUrls: { 56: ['https://rpc-bsc.example'] },
    });
    const scanner2 = createAlphaControlScanner({
      store,
      clients: clients2,
      now: () => clock,
      deepScanBatchSize: 2,
      onCandidateDiscovered: rec => restartedAlerts.push(rec.symbol),
    });

    const singleKrw = await scanner2.refreshNow({ alphaKey: krwWarnKey });
    assert.equal(singleKrw.refreshed, true);
    const krwAfterRestart = store.getAlphaControlSnapshot(krwWarnKey)!;
    assert.equal(krwAfterRestart.verdict, 'rejected', '重启未跑 Discovery 直接单币深扫绝不可误升 candidate');
    assert.equal(krwAfterRestart.krw.upbitWarning, true);
    assert.ok(krwAfterRestart.krw.krwSpotVol24hUsd >= 3_000_000);
    assert.ok(krwAfterRestart.vetoCodes.includes('C3_EXCHANGE_RISK'));
    assert.ok(krwAfterRestart.vetoCodes.includes('T3_CEX_KRW_TRAP'));
    assert.ok(!restartedAlerts.includes('KRWWARN'));

    // 越过 30s 手动刷新冷却，直接对仅 Bitget 永续币做单币深扫（cachedDiscovery 仍为 null）
    clock += 35_000;
    const singleBg = await scanner2.refreshNow({ alphaKey: bgOnlyKey });
    assert.equal(singleBg.refreshed, true);
    const bgAfterRestart = store.getAlphaControlSnapshot(bgOnlyKey)!;
    assert.equal(bgAfterRestart.verdict, 'candidate', '重启未跑 Discovery 直接深扫必须保留 Bitget 永续腿，绝不误触 T1/H6');
    assert.equal(bgAfterRestart.windowStage, 'window_a_perp');
    assert.deepEqual(bgAfterRestart.perp.perpVenues, ['Bitget']);

    // (b) Discovery 期间 Bitget / Bithumb / Upbit 三源全部失败冷却，同时新增 15 枚高优先级币轮替挤出旧币（SQLite 总行将 > 80）
    clock += 20 * 60_000;
    failBitget = true;
    failBithumb = true;
    failUpbit = true;
    includeRotatedNewWave = true;

    const discOk = await scanner2.runDiscovery();
    assert.equal(discOk, true);
    const discTime2 = clock;

    const krwAfterOutage = store.getAlphaControlSnapshot(krwWarnKey)!;
    assert.equal(krwAfterOutage.verdict, 'rejected', 'Upbit/Bithumb 冷却失败期间必须保留旧韩所警示与成交占比');
    assert.equal(krwAfterOutage.krw.upbitWarning, true);
    assert.ok(krwAfterOutage.krw.krwSpotVol24hUsd >= 3_000_000);
    assert.equal(krwAfterOutage.discoveredAt, discTime1, '重复 Discovery 应保留原 discoveredAt');
    assert.equal(krwAfterOutage.updatedAt, discTime2, '重复 Discovery 应刷新 updatedAt');

    const bgAfterOutage = store.getAlphaControlSnapshot(bgOnlyKey)!;
    assert.equal(bgAfterOutage.verdict, 'candidate', 'Bitget 冷却失败期间必须保留旧 Bitget 永续腿');
    assert.equal(bgAfterOutage.windowStage, 'window_a_perp');
    assert.deepEqual(bgAfterOutage.perp.perpVenues, ['Bitget']);
    assert.equal(bgAfterOutage.discoveredAt, discTime1);
    assert.equal(bgAfterOutage.updatedAt, discTime2);

    // 验证 SQLite 已超过 80 行（轮替残留），但活跃视图与 trackedCount 严格 <= 80（进程内 + 重启后均一致）
    assert.ok(store.listAlphaControlSnapshots().length > 80, '底层库应含轮替前的残留行');
    const viewInProc = scanner2.stateView();
    assert.equal(viewInProc.items.length, 80);
    assert.equal(viewInProc.meta.trackedCount, 80);
    assert.ok(viewInProc.items.some(i => i.symbol === 'W2T0'), '新进入前 80 的高优先级标的应在活跃视图中');

    await scanner2.close();
    await clients2.close();

    // 重启后不跑 Discovery，直接读 stateView 也严格以最新活跃追踪集为界（<=80）
    const scanner3 = createAlphaControlScanner({ store, silent: true, now: () => clock });
    const viewAfterRestart = scanner3.stateView();
    assert.equal(viewAfterRestart.items.length, 80);
    assert.equal(viewAfterRestart.meta.trackedCount, 80);
    await scanner3.close();
    store.close();
  });
});

function makeNonEvmTop100Holders(opts: {
  count?: number;
  top50TotalPct?: number;
  koreanPct?: number;
  globalCexPct?: number;
  bridgePct?: number;
  dexPct?: number;
  dexLabel?: string;
  injectIsContract?: boolean;
  chain?: 'sui' | 'solana';
} = {}): AlphaRawHolderInput[] {
  const count = opts.count ?? 100;
  const top50Total = opts.top50TotalPct ?? 97.2;
  const koreanPct = opts.koreanPct ?? 0;
  const globalCexPct = opts.globalCexPct ?? 2.2;
  const bridgePct = opts.bridgePct ?? 0;
  const dexPct = opts.dexPct ?? 1.8;
  const dexLabel = opts.dexLabel ?? 'Cetus LP Pool';
  const chain = opts.chain ?? 'sui';
  const mkAddr = (i: number) => (chain === 'sui'
    ? `0x${String(i).padStart(64, 'a')}`
    : `SoHolder${String(i).padStart(36, 'X')}`);

  const out: AlphaRawHolderInput[] = [];
  let idx = 1;
  let used = 0;
  if (koreanPct > 0) {
    out.push({ address: mkAddr(idx++), pct: koreanPct, label: 'Upbit Cold Wallet' });
    used += koreanPct;
  }
  if (globalCexPct > 0) {
    out.push({ address: mkAddr(idx++), pct: globalCexPct, label: 'Binance Custody' });
    used += globalCexPct;
  }
  if (bridgePct > 0) {
    out.push({ address: mkAddr(idx++), pct: bridgePct, label: 'Wormhole Bridge Escrow' });
    used += bridgePct;
  }
  if (dexPct > 0) {
    out.push({ address: mkAddr(idx++), pct: dexPct, label: dexLabel });
    used += dexPct;
  }
  const restTop50Slots = Math.max(1, 50 - out.length);
  const restTop50Total = Math.max(0, top50Total - used);
  const eachTop50 = restTop50Total / restTop50Slots;
  for (let i = 0; i < restTop50Slots; i++) {
    out.push({
      address: mkAddr(idx++),
      pct: eachTop50,
      ...(opts.injectIsContract ? { isContract: i % 2 === 0, nonce: 0 } : {}),
    });
  }
  const tailSlots = Math.max(0, count - out.length);
  if (tailSlots > 0) {
    const eachTail = (100 - top50Total) / tailSlots;
    for (let i = 0; i < tailSlots; i++) {
      out.push({ address: mkAddr(idx++), pct: eachTail });
    }
  }
  return out;
}

function makeMagmaWashoutCycle(overrides: Partial<AlphaControlCycle> = {}): AlphaControlCycle {
  return {
    source: 'Bitget-Spot',
    days: 295,
    firstDate: '2026-03-06',
    ath: 0.90,
    athDate: '2026-08-15',
    atl: 0.09,
    atlDate: '2026-04-01',
    rawMaxPumpX: 10.2,
    cleanMaxPumpX: 9.8,
    closeMaxPumpX: 9.64,
    closeLowDate: '2026-04-03',
    closeHighDate: '2026-08-15',
    runupFrom180dLowX: 1.15,
    athDrawdownPct: -76.0,
    pricePos30dPct: 18.0,
    volRatio7dToPeakPct: 13.5,
    isGraveyard: false,
    isExtended180d: false,
    isSuffocatedWashout: true,
    ...overrides,
  };
}

function makeNonEvmEval(params: {
  chain?: 'sui' | 'solana' | 'arbitrum' | 'tron';
  ageDays?: number;
  holders?: AlphaRawHolderInput[];
  penetrationSource?: 'okx_web3' | 'goplus_fallback' | 'none';
  holderCount?: number | null;
  fdvUsd?: number;
  security?: AlphaControlSecurity;
  cycle?: AlphaControlCycle | null;
  krw?: AlphaControlKrwSummary;
  perp?: AlphaControlPerpSummary;
  listingCex?: boolean;
  unlockLinkage?: AlphaControlUnlockLinkage;
} = {}) {
  const chain = params.chain ?? 'sui';
  const ageDays = params.ageDays ?? 295;
  const fdvUsd = params.fdvUsd ?? 100_000_000;
  const krw = params.krw ?? defaultKrw();
  const classified = classifyAlphaHolderBuckets({
    chainNorm: chain,
    evmChainId: null,
    holders: params.holders ?? makeNonEvmTop100Holders({ chain: chain === 'solana' ? 'solana' : 'sui', injectIsContract: true }),
    penetrationSource: params.penetrationSource ?? 'okx_web3',
    rpcAttempted: false,
    rpcSucceeded: false,
    holderCount: params.holderCount !== undefined ? params.holderCount : 18_500,
    fdvUsd,
    krwSpotSharePct: krw.krwSpotSharePct,
    krwSpotVol24hUsd: krw.krwSpotVol24hUsd,
  });
  const security = params.security ?? cleanSecurity({
    source: chain === 'solana' ? 'goplus_solana' : 'goplus_sui',
    isMintable: false,
    isBlacklisted: false,
    transferPausable: false,
    canTakeBackOwnership: false,
    isHoneypot: false,
  });
  const perp = params.perp ?? defaultPerp({
    windowStage: 'window_b',
    hasBinancePerp: true,
    perpVenues: ['Binance', 'Bybit', 'Bitget', 'Gate'],
    totalOiUsd: 6_200_000,
    totalPerpVol24hUsd: 2_100_000,
    venueQuotes: [
      { venue: 'Binance', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 2_800_000, volume24hUsd: 1_500_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Bybit', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 1_200_000, volume24hUsd: 300_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Bitget', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 1_200_000, volume24hUsd: 200_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
      { venue: 'Gate', symbol: 'MAGMAUSDT', price: 0.20, oiUsd: 1_000_000, volume24hUsd: 100_000, fundingRate8h: 0.0001, fundingIntervalHours: 8, compressed1h: false },
    ],
  });
  const rec = evaluateAlphaControlToken(makeBaseEvalInput({
    alphaKey: chain === 'sui'
      ? 'sui:0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA'
      : chain === 'solana'
        ? 'solana:So11111111111111111111111111111111111111112'
        : `${chain}:0x7777000000000000000000000000000000000001`,
    alphaId: 'ALPHA_498',
    symbol: chain === 'sui' ? 'MAGMA' : 'SOLMAG',
    name: chain === 'sui' ? 'Magma Finance' : 'Solana Magma',
    chainNorm: chain,
    chainIdRaw: chain === 'sui' ? 'CT_784' : chain === 'solana' ? 'CT_501' : '42161',
    evmChainId: null,
    contractAddress: chain === 'sui'
      ? '0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA'
      : 'So11111111111111111111111111111111111111112',
    listingTime: NOW - ageDays * DAY_MS,
    fdvUsd,
    listingCex: params.listingCex ?? false,
    totalSpotVol24hUsd: 400_000,
    totalVol24hUsd: 2_500_000,
    buckets: classified.buckets,
    topHoldersPreview: classified.topHoldersPreview,
    security,
    perp,
    krw,
    cycle: params.cycle !== undefined ? params.cycle : makeMagmaWashoutCycle(),
    unlockLinkage: params.unlockLinkage ?? defaultUnlock(),
  }));
  return { rec, classified };
}

test('升级 2：MAGMA（Sui 295d）与 Solana 轻量晋级，严禁伪造 EVM 拆分，并拦截全部反例护栏', async () => {
  // 1. MAGMA（Sui 295d 二次窒息洗盘 + OKX Top100 完整 + GoPlus Sui CLEAN + 4 家永续无 BN 现货）
  const { rec: magma } = makeNonEvmEval({ chain: 'sui', ageDays: 295 });
  assert.equal(magma.trackPool, 'old_washout');
  assert.equal(magma.inDefaultWindow, false);
  assert.equal(magma.verdict, 'candidate');
  assert.equal(magma.penetrationStatus, 'non_evm_light');
  assert.equal(magma.nonEvmManualReview, true);
  assert.equal(magma.buckets.hardLockContractPct, null, '严禁伪造 EVM 硬锁合约百分比');
  assert.equal(magma.buckets.controlledEoaPct, null, '严禁伪造 EVM 裸 EOA 百分比');
  assert.equal(magma.buckets.zeroNonceEoaPct, null);
  assert.equal(magma.effectiveControlMinPct, null);
  assert.equal(magma.effectiveControlMaxPct, null);
  assert.equal(magma.trueFloatMinUsd, null);
  assert.equal(magma.trueFloatMaxUsd, null);
  assert.ok(magma.buckets.estimatedExternalFloatMaxPct !== null && magma.buckets.estimatedExternalFloatMaxPct! <= 15);
  assert.ok(magma.buckets.estimatedExternalFloatMaxUsd !== null && magma.buckets.estimatedExternalFloatMaxUsd! <= 15_000_000);
  assert.ok(magma.evidences.some(e => e.id === 'non-evm-manual-review' && e.summary.includes('非 EVM 需人工复核')));
  assert.equal(magma.topHoldersPreview.every(h => h.isContract === null && h.nonce === null), true);

  // 2. Solana 45–90d 同样满足全部条件时允许轻量晋级（含 Pump.fun DEX 识别）
  const { rec: solOk } = makeNonEvmEval({
    chain: 'solana',
    ageDays: 60,
    holders: makeNonEvmTop100Holders({ chain: 'solana', dexLabel: 'Pump.fun Pool', dexPct: 1.8, injectIsContract: true }),
  });
  assert.equal(solOk.verdict, 'candidate');
  assert.equal(solOk.penetrationStatus, 'non_evm_light');
  assert.equal(solOk.nonEvmManualReview, true);
  assert.equal(solOk.buckets.dexLpPct, 1.8, 'Pump.fun 须正确归入 dex_lp 桶');
  assert.equal(makeNonEvmEval({ ageDays: 180 }).rec.trackPool, 'core_0_180', 'ageDays=180 严格归核心池而非 old_washout');
  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ count: 79 }) }).rec.verdict, 'watch', '79 行未达 Top100 完整阈值');
  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ count: 80 }) }).rec.verdict, 'candidate', '80 行达 Top100 完整阈值');
  assert.equal(
    makeNonEvmEval({ holders: makeNonEvmTop100Holders({ count: 100 }).map(h => ({ ...h, pct: h.pct * 1.0499 })) }).rec.buckets.dataAnomalous,
    false,
    '活仓总和 <=105% 允许通过',
  );
  assert.equal(
    makeNonEvmEval({ holders: makeNonEvmTop100Holders({ count: 100 }).map(h => ({ ...h, pct: h.pct * 1.051 })) }).rec.buckets.dataAnomalous,
    true,
    '活仓总和 >105% 判异常',
  );

  // 3. 反例护栏（任意单一条件失效均禁止晋级 candidate）
  const partialRows = makeNonEvmEval({ holders: makeNonEvmTop100Holders({ count: 20 }) }).rec;
  assert.equal(partialRows.verdict, 'watch');
  assert.equal(partialRows.penetrationStatus, 'partial');

  const anomalousSum = makeNonEvmEval({
    holders: makeNonEvmTop100Holders({ count: 100 }).map(h => ({ ...h, pct: h.pct * 1.2 })),
  }).rec;
  assert.equal(anomalousSum.verdict, 'watch');
  assert.equal(anomalousSum.penetrationStatus, 'unpenetrated');
  assert.equal(anomalousSum.buckets.dataAnomalous, true);

  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ top50TotalPct: 94.9 }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ koreanPct: 1.2 }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ globalCexPct: 5.5 }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ bridgePct: 5.2 }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ holders: makeNonEvmTop100Holders({ dexPct: 5.2, dexLabel: 'Turbos Pool' }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ fdvUsd: 300_000_000 }).rec.verdict, 'watch', '保守估算游离 >$15M 不得晋级');
  assert.equal(makeNonEvmEval({ cycle: makeMagmaWashoutCycle({ isSuffocatedWashout: false, volRatio7dToPeakPct: 45 }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ cycle: null }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ security: cleanSecurity({ source: 'goplus_sui', verdict: 'CAUTION', isMintable: false, isBlacklisted: false }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ security: cleanSecurity({ source: 'goplus_sui', verdict: 'UNKNOWN', isMintable: null, isBlacklisted: false }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ cycle: makeMagmaWashoutCycle({ closeMaxPumpX: 16, athDrawdownPct: -86, isGraveyard: true }) }).rec.verdict, 'rejected');
  assert.equal(makeNonEvmEval({ cycle: makeMagmaWashoutCycle({ runupFrom180dLowX: 12, isExtended180d: true }) }).rec.verdict, 'rejected');
  assert.equal(makeNonEvmEval({ listingCex: true }).rec.verdict, 'rejected');
  assert.equal(makeNonEvmEval({ krw: defaultKrw({ krwSpotSharePct: 40, krwSpotVol24hUsd: 300_000 }) }).rec.verdict, 'watch');
  assert.equal(makeNonEvmEval({ chain: 'arbitrum' }).rec.verdict, 'watch', '无 RPC 的 EVM L2 不走非 EVM 轻量晋级');
  assert.equal(makeNonEvmEval({ chain: 'tron' }).rec.verdict, 'watch', 'tron 不走非 EVM 轻量晋级');

  // 4. 客户端 GoPlus Sui/Solana 缺关键字段不得默认为 CLEAN
  const clients = createAlphaControlClients({
    now: () => NOW,
    goplusMinIntervalMs: 0,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('/sui/token_security')) {
        return jsonResponse({ code: 1, result: { '0xabc::m::M': { mintable: { value: false } } } });
      }
      if (url.includes('/solana/token_security')) {
        return jsonResponse({ code: 1, result: { SoMint: { mintable: { status: '0' }, freezable: { status: '0' } } } });
      }
      return jsonResponse({}, 404);
    },
  });
  const suiMissing = await clients.fetchGoPlusSecurity('sui', '0xabc::m::M');
  assert.equal(suiMissing.security.verdict, 'UNKNOWN', 'Sui GoPlus 缺 blacklist 字段不得判 CLEAN');
  const solMissing = await clients.fetchGoPlusSecurity('solana', 'SoMint');
  assert.equal(solMissing.security.verdict, 'UNKNOWN', 'Solana GoPlus 缺 closable/non_transferable 不得判 CLEAN');
  await clients.close();

  // 5. 老币日线第 1 槽优先现货覆盖早期首浪，第 2 槽优先 BN 永续兜底避免两槽耗在无现货对（<=2 GET）
  const klineCalls: string[] = [];
  const klineClients = createAlphaControlClients({
    now: () => NOW,
    fetchImpl: async (input) => {
      const url = String(input);
      klineCalls.push(url);
      if (url.includes('bitget.com/api/v2/spot/market/candles')) {
        return jsonResponse({
          data: Array.from({ length: 120 }, (_, i) => [NOW - (120 - i) * DAY_MS, '0.2', '0.25', '0.18', '0.2', '100', '1000000', '1000000']),
        });
      }
      if (url.includes('fapi.binance.com/fapi/v1/klines')) {
        return jsonResponse(
          Array.from({ length: 295 }, (_, i) => [NOW - (295 - i) * DAY_MS, '0.2', '0.25', '0.18', '0.2', '100', NOW, '1000000']),
        );
      }
      return jsonResponse([], 200);
    },
  });
  const bestCycle = await klineClients.fetchDailyKlines({
    symbol: 'MAGMA',
    hasBinancePerp: true,
    hasBitget: true,
    hasGate: true,
    preferFullHistory: true,
    minExpectedDays: 295,
  });
  assert.equal(klineCalls.length, 2);
  assert.ok(klineCalls[0]!.includes('bitget.com'), 'old_washout 第 1 槽应优先现货源覆盖首浪');
  assert.ok(klineCalls[1]!.includes('fapi.binance.com'), 'old_washout 第 2 槽应优先 BN 永续兜底避免无现货连撞');
  assert.equal(bestCycle?.days, 295, '首个源覆盖不足时应择优取天数更长的源');
  await klineClients.close();
});

test('升级 1：老币二次窒息洗盘补充池不挤占 80 槽核心池、K 线先行短路与 45–90d 优先调度', async () => {
  await withTempDir('alpha-old-washout-pool', async (dir) => {
    const store = createTokenRegimeStore({ dir, log: () => {} });
    let clock = NOW;
    const goplusCalled: string[] = [];
    const okxCalled: string[] = [];
    const rpcCalled: string[] = [];
    const klineCalled: string[] = [];
    const newAlerts: string[] = [];
    const oldAlerts: string[] = [];

    const mkToken = (sym: string, ageDays: number, chain: 'bsc' | 'sui', contract: string, overrides: Partial<AlphaControlRecord> = {}) => ({
      alphaKey: `${chain}:${contract}`,
      alphaId: `ALPHA_${sym}`,
      tokenId: null,
      symbol: sym,
      name: `${sym} Token`,
      chainIdRaw: chain === 'sui' ? 'CT_784' : '56',
      chainName: chain === 'sui' ? 'Sui' : 'BSC',
      chainNorm: chain,
      evmChainId: (chain === 'sui' ? null : 56) as 56 | null,
      contractAddress: contract,
      decimals: 18,
      listingTime: clock - ageDays * DAY_MS,
      onlineTge: false,
      onlineAirdrop: false,
      listingCex: Boolean(overrides.listingCex),
      cexCoinName: null,
      offline: false,
      offsell: false,
      fullyDelisted: false,
      stockState: false,
      rwaInfo: null,
      alphaStatus: 'ACTIVE' as const,
      priceUsd: 0.2,
      marketCapUsd: 20_000_000,
      fdvUsd: 100_000_000,
      liquidityUsd: 400_000,
      volume24hUsd: 600_000,
      holdersCount: 15_000,
      totalSupply: 500_000_000,
      circulatingSupply: 100_000_000,
    });

    const coreNew = mkToken('CORE60', 60, 'bsc', '0x1111000000000000000000000000000000000001');
    const coreFillers = Array.from({ length: 82 }, (_, i) =>
      mkToken(`FILL${i}`, 100 + (i % 50), 'bsc', `0x2222${String(i).padStart(36, '0')}`),
    );
    const magmaOld = mkToken('MAGMA', 295, 'sui', '0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA');
    const graveOld = mkToken('GRAVE', 260, 'sui', '0x8888000000000000000000000000000000000000000000000000000000000260::grave::GRAVE');
    const spotOld = mkToken('BNSPOT', 300, 'bsc', '0x3333000000000000000000000000000000000003', { listingCex: true });
    const singlePerpOld = mkToken('ONEPERP', 240, 'bsc', '0x4444000000000000000000000000000000000004');
    const monOld = mkToken('MONOLD', 250, 'bsc', '0x5555000000000000000000000000000000000005');

    const clients: AlphaControlClients = {
      async fetchDiscoveryBulk() {
        return {
          alphaTokens: [coreNew, ...coreFillers, magmaOld, graveOld, spotOld, singlePerpOld, monOld],
          bnSpotPriceByBase: new Map(),
          bnMonitoringAssets: new Set(['MONOLD']),
          bnTagsByBase: new Map(),
          bitgetPerpsByBase: new Map([
            ['MAGMA', { symbol: 'MAGMAUSDT', base: 'MAGMA', priceUsd: 0.2, oiCoin: 10_000_000, oiUsd: 2_000_000, volume24hUsd: 1_500_000, fundingRateRaw: 0.0001, fundingIntervalHours: 8, fundingRate8h: 0.0001 }],
            ['GRAVE', { symbol: 'GRAVEUSDT', base: 'GRAVE', priceUsd: 0.2, oiCoin: 10_000_000, oiUsd: 2_000_000, volume24hUsd: 1_500_000, fundingRateRaw: 0.0001, fundingIntervalHours: 8, fundingRate8h: 0.0001 }],
            ['ONEPERP', { symbol: 'ONEPERPUSDT', base: 'ONEPERP', priceUsd: 0.2, oiCoin: 5_000_000, oiUsd: 1_000_000, volume24hUsd: 800_000, fundingRateRaw: 0.0001, fundingIntervalHours: 8, fundingRate8h: 0.0001 }],
            ['MONOLD', { symbol: 'MONOLDUSDT', base: 'MONOLD', priceUsd: 0.2, oiCoin: 5_000_000, oiUsd: 1_000_000, volume24hUsd: 800_000, fundingRateRaw: 0.0001, fundingIntervalHours: 8, fundingRate8h: 0.0001 }],
          ]),
          bithumbKrwByBase: new Map(),
          bithumbUsdtKrw: 1400,
          upbitKrwMetaByBase: new Map(),
          alphaListOk: true,
          bnSpotOk: true,
          bitgetOk: true,
          bithumbOk: true,
          upbitOk: true,
          sources: [],
        };
      },
      async fetchUpbitTickers() { return new Map(); },
      async fetchBinanceOpenInterest() { return null; },
      async fetchGoPlusSecurity(chainNorm, addr) {
        goplusCalled.push(`${chainNorm}:${addr}`);
        if (chainNorm === 'sui') {
          return { ok: true, security: cleanSecurity({ source: 'goplus_sui', isMintable: false, isBlacklisted: false }), fallbackHolders: [], error: null };
        }
        return { ok: true, security: cleanSecurity({ source: 'goplus_evm' }), fallbackHolders: [], error: null };
      },
      async fetchOkxWeb3Holders(chainNorm, addr) {
        okxCalled.push(`${chainNorm}:${addr}`);
        if (chainNorm === 'sui') {
          return { ok: true, supported: true, holderCount: 15_000, holders: makeNonEvmTop100Holders({ chain: 'sui' }), error: null };
        }
        return { ok: true, supported: true, holderCount: 15_000, holders: [], error: null };
      },
      async fetchEvmAddressProfiles(_cid, addrs) {
        rpcCalled.push(...addrs);
        return { ok: true, profiles: new Map(), endpointLabel: 'mock', error: null };
      },
      async fetchDailyKlines(params) {
        klineCalled.push(`${params.symbol}:${params.preferFullHistory ? 'full' : 'std'}`);
        if (params.symbol === 'GRAVE') {
          return makeMagmaWashoutCycle({ closeMaxPumpX: 25, athDrawdownPct: -88, isGraveyard: true, isSuffocatedWashout: true });
        }
        return makeMagmaWashoutCycle();
      },
      getSourceStatuses() { return []; },
      getCooldownSnapshot() { return {}; },
      async close() { /* noop */ },
    };

    const scanner = createAlphaControlScanner({
      store,
      clients,
      now: () => clock,
      deepScanBatchSize: 3,
      getPerpSnapshot: () => ({
        bulkRowsByBase: new Map([
          ['MAGMA', [{ exchange: 'binance', symbol: 'MAGMAUSDT', base: 'MAGMA', price: 0.2, change24hPct: 0, fundingRate8h: 0.0001, fundingAnnualizedPct: 10.95, oiCoin: 15_000_000, oiUsd: 3_000_000, volume24hUsd: 2_000_000, updatedAt: clock }]],
          ['GRAVE', [{ exchange: 'binance', symbol: 'GRAVEUSDT', base: 'GRAVE', price: 0.2, change24hPct: 0, fundingRate8h: 0.0001, fundingAnnualizedPct: 10.95, oiCoin: 15_000_000, oiUsd: 3_000_000, volume24hUsd: 2_000_000, updatedAt: clock }]],
          ['MONOLD', [{ exchange: 'binance', symbol: 'MONOLDUSDT', base: 'MONOLD', price: 0.2, change24hPct: 0, fundingRate8h: 0.0001, fundingAnnualizedPct: 10.95, oiCoin: 15_000_000, oiUsd: 3_000_000, volume24hUsd: 2_000_000, updatedAt: clock }]],
        ]),
      }),
      onCandidateDiscovered: rec => newAlerts.push(rec.symbol),
      onOldWashoutDiscovered: rec => oldAlerts.push(rec.symbol),
    });

    let restarted: ReturnType<typeof createAlphaControlScanner> | null = null;
    try {
      // Round 1：核心 80 槽全满 + 老币补充池仅纳入合格的 MAGMA 与 GRAVE（排除 BNSPOT/ONEPERP/MONOLD）
      await scanner.runDiscovery();
      const afterDisc = scanner.stateView();
      assert.equal(afterDisc.items.filter(i => i.trackPool !== 'old_washout').length, 80);
      assert.equal(afterDisc.counts.oldWashoutTotal, 2);
      assert.ok(afterDisc.items.some(i => i.symbol === 'MAGMA' && i.trackPool === 'old_washout'));
      assert.ok(afterDisc.items.some(i => i.symbol === 'GRAVE' && i.trackPool === 'old_washout'));
      assert.ok(!afterDisc.items.some(i => i.symbol === 'BNSPOT'));
      assert.ok(!afterDisc.items.some(i => i.symbol === 'ONEPERP'));
      assert.ok(!afterDisc.items.some(i => i.symbol === 'MONOLD'));

      // Round 1 深扫：因 45–90d CORE60 待扫，old_washout 本批得 0 槽！
      const batch1 = await scanner.runDeepScanBatch();
      assert.ok(batch1.includes(coreNew.alphaKey));
      assert.ok(!batch1.includes(magmaOld.alphaKey) && !batch1.includes(graveOld.alphaKey), '45–90d 待扫时 old_washout 必须得 0 槽');

      // Round 2 深扫：45–90d 已扫完，old_washout 每批最多占 1 槽
      klineCalled.length = 0; goplusCalled.length = 0; okxCalled.length = 0; rpcCalled.length = 0;
      const batch2 = await scanner.runDeepScanBatch();
      assert.equal(batch2.filter(k => k === magmaOld.alphaKey || k === graveOld.alphaKey).length, 1, 'old_washout 每批上限 1 槽');
      const batch3 = await scanner.runDeepScanBatch();
      assert.equal(batch3.filter(k => k === magmaOld.alphaKey || k === graveOld.alphaKey).length, 1);

      // 验证 GRAVE 命中 K 线先行短路：0 次 GoPlus、0 次 OKX Web3、0 次 EVM RPC
      assert.ok(!goplusCalled.some(k => k.includes('grave')), 'GRAVE 必须走 K 线短路跳过 GoPlus');
      assert.ok(!okxCalled.some(k => k.includes('grave')), 'GRAVE 必须走 K 线短路跳过 OKX Web3');
      // 验证 MAGMA 晋级 non_evm_light + candidate，且触发 onOldWashoutDiscovered 而非 onCandidateDiscovered
      assert.ok(klineCalled.some(k => k === 'MAGMA:full'));
      assert.equal(rpcCalled.length, 0, 'Sui 非 EVM 不得调用 EVM RPC');
      const magmaSnap = store.getAlphaControlSnapshot(magmaOld.alphaKey)!;
      assert.equal(magmaSnap.verdict, 'candidate');
      assert.equal(magmaSnap.penetrationStatus, 'non_evm_light');
      assert.equal(magmaSnap.nonEvmManualReview, true);
      const graveSnap = store.getAlphaControlSnapshot(graveOld.alphaKey)!;
      assert.equal(graveSnap.verdict, 'rejected');
      assert.ok(graveSnap.vetoCodes.includes('T6_100X_GRAVEYARD'));
      assert.deepEqual(oldAlerts, ['MAGMA']);
      assert.deepEqual(newAlerts, []);
      assert.equal(scanner.stateView().counts.candidateInDefaultWindow, 0, '老币候选绝不得混入 45–90d KPI');
      assert.equal(scanner.stateView().counts.candidateInOldWashout, 1);

      // 重启后不跑 Discovery，两池独立裁剪依然 <=80 / <=20
      restarted = createAlphaControlScanner({ store, silent: true, now: () => clock });
      const rv = restarted.stateView();
      assert.equal(rv.items.filter(i => i.trackPool !== 'old_washout').length, 80);
      assert.equal(rv.counts.oldWashoutTotal, 2);

      // 验证 P2-2：old_washout 已有旧深扫且日线瞬时返回 null 时，保留原 deepScannedAt（不虚标刚刷新）并进入 30m 重试退避
      const magmaDeepAtBefore = magmaSnap.deepScannedAt!;
      clock += 4 * 60 * 60_000 + 60_000;
      const nullKlineScanner = createAlphaControlScanner({
        store,
        now: () => clock,
        deepScanBatchSize: 3,
        clients: {
          ...clients,
          async fetchDailyKlines() { return null; },
        },
        getPerpSnapshot: () => ({
          bulkRowsByBase: new Map([
            ['MAGMA', [{ exchange: 'binance', symbol: 'MAGMAUSDT', base: 'MAGMA', price: 0.2, change24hPct: 0, fundingRate8h: 0.0001, fundingAnnualizedPct: 10.95, oiCoin: 15_000_000, oiUsd: 3_000_000, volume24hUsd: 2_000_000, updatedAt: clock }]],
          ]),
        }),
      });
      await nullKlineScanner.refreshNow({ alphaKey: magmaOld.alphaKey });
      const magmaAfterNullKline = store.getAlphaControlSnapshot(magmaOld.alphaKey)!;
      assert.equal(magmaAfterNullKline.deepScannedAt, magmaDeepAtBefore, '日线瞬时失败复用旧快照时不得推进 deepScannedAt');
      assert.equal(magmaAfterNullKline.verdict, 'candidate', '瞬时日线断网不得抹除既有候选');
      // 同一实例 30m 退避期内不得立刻重打 magmaOld；推进 >30m 后重新纳入待扫
      const withinBackoff = await nullKlineScanner.runDeepScanBatch();
      assert.equal(withinBackoff.includes(magmaOld.alphaKey), false, '30m 退避期内应跳过 magmaOld');
      clock += 31 * 60_000;
      const afterBackoff = await nullKlineScanner.runDeepScanBatch();
      assert.equal(afterBackoff.includes(magmaOld.alphaKey), true, '超过 30m 退避后应恢复重扫 magmaOld');
      // 验证 deepScanBatchSize=1 且核心池有待扫时 old_washout 得 0 槽
      const oneSlotScanner = createAlphaControlScanner({
        store,
        now: () => clock,
        deepScanBatchSize: 1,
        clients,
      });
      const oneBatch = await oneSlotScanner.runDeepScanBatch();
      assert.equal(oneBatch.includes(magmaOld.alphaKey), false);
      assert.equal(oneBatch.includes(graveOld.alphaKey), false);
      await nullKlineScanner.close();
      await oneSlotScanner.close();
    } finally {
      await restarted?.close();
      await scanner.close();
      store.close();
    }
  });
});
