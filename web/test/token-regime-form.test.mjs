// 币种阶段与见顶见底研判前端无 DOM 纯函数单测（web/src/token-regime-form.ts）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alertConfigToDraft,
  alertDraftDirty,
  alertDraftToConfig,
  alertKindLabel,
  alphaPenetrationBadge,
  alphaRowToWatchlistDraft,
  buildAlphaControlRefreshBody,
  buildTokenRegimeOverlayData,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  EMPTY_ADDRESS_TAG_DRAFT,
  EMPTY_UNLOCK_DRAFT,
  EMPTY_WATCHLIST_DRAFT,
  filterAlphaControlItems,
  filterAndSortRadar,
  fmtAlphaControlRange,
  fmtAlphaFloatRangeUsd,
  isAlphaControlReadOnlyProjection,
  parseAddressTagDraft,
  parseAlphaControlState,
  parseUnlockDraft,
  parseWatchlistDraft,
  readAlphaCandidate45_90Count,
} from '../src/token-regime/token-regime-form.ts';

test('初筛雷达筛选与排序：支持资产口径、标签、交易所与搜索过滤', () => {
  const rows = [
    {
      symbol: 'CAP', assetClass: 'crypto', price: 0.039, change5mPct: 0.5, change15mPct: 1, change1hPct: 2, change4hPct: 3, change24hPct: 4,
      fundingRate8h: -0.0007, fundingAnnualizedPct: -76.6, fundingSpreadAnnPct: 45, fundingVenueCount: 3,
      oiCoin: 50_000_000, oiUsd: 1_950_000, oiPrimaryVenue: 'binance', oiChange15mPct: 9, oiChange1hPct: 16, oiChange4hPct: 22,
      volume24hUsd: 12_000_000, oiToVolume24h: 0.16, venues: ['binance', 'okx'], tags: ['extreme_neg_funding', 'oi_surge'], intensity: 72, watchedTokenId: null, updatedAt: 1000,
    },
    {
      symbol: 'AAPL', assetClass: 'equity', price: 220, change5mPct: 0, change15mPct: 0, change1hPct: 0, change4hPct: 0, change24hPct: 1,
      fundingRate8h: 0.0001, fundingAnnualizedPct: 10, fundingSpreadAnnPct: 2, fundingVenueCount: 2,
      oiCoin: 1000, oiUsd: 220_000, oiPrimaryVenue: 'hyperliquid', oiChange15mPct: 0, oiChange1hPct: 0, oiChange4hPct: 0,
      volume24hUsd: 500_000, oiToVolume24h: 0.44, venues: ['hyperliquid'], tags: [], intensity: 0, watchedTokenId: null, updatedAt: 1000,
    },
  ];

  const cryptoOnly = filterAndSortRadar(rows, { tag: 'all', venue: 'all', query: '', assetScope: 'crypto', sortBy: 'intensity' });
  assert.deepEqual(cryptoOnly.map(r => r.symbol), ['CAP']);

  const allScope = filterAndSortRadar(rows, { tag: 'all', venue: 'all', query: '', assetScope: 'all', sortBy: 'intensity' });
  assert.equal(allScope.length, 2);

  const negTag = filterAndSortRadar(rows, { tag: 'extreme_neg_funding', venue: 'okx', query: 'ca', assetScope: 'crypto', sortBy: 'funding8h' });
  assert.deepEqual(negTag.map(r => r.symbol), ['CAP']);
});

test('观察币表单、地址标签与解锁日历校验与前后端边界对齐', () => {
  // 纯衍生品模式（无合约地址）合法
  const perpOnly = parseWatchlistDraft({ ...EMPTY_WATCHLIST_DRAFT, symbol: 'ondo' });
  assert.equal(perpOnly.ok, true);
  if (perpOnly.ok) {
    assert.equal(perpOnly.body.symbol, 'ONDO');
    assert.ok(!Object.hasOwn(perpOnly.body, 'enabled'), '同名观察币可能已暂停，普通保存不应替用户切换采样');
    assert.deepEqual(perpOnly.body.chains, []);
  }

  // 非法 EVM 地址拒绝
  const badAddr = parseWatchlistDraft({ ...EMPTY_WATCHLIST_DRAFT, symbol: 'ONDO', tokenAddress: '0x1234' });
  assert.equal(badAddr.ok, false);

  // 合法 EVM 合约绑定
  const validContract = parseWatchlistDraft({
    ...EMPTY_WATCHLIST_DRAFT,
    symbol: 'ONDO',
    chainId: '8453',
    tokenAddress: '0xFABA6f8E4a5E8Ab82F62fe7C39859FA577269BE3',
    decimals: '18',
    llamaSlug: 'ondo-finance',
    totalSupply: '10000000000',
  });
  assert.equal(validContract.ok, true);
  if (validContract.ok) {
    assert.equal((validContract.body.chains)[0].chainId, 8453);
    assert.equal((validContract.body.chains)[0].tokenAddress, '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3');
  }

  // 地址标签校验
  const tagOk = parseAddressTagDraft({
    ...EMPTY_ADDRESS_TAG_DRAFT,
    chainId: '1',
    address: '0x1111111111111111111111111111111111111111',
    tagType: 'market_maker',
    label: '做市商 A',
  }, 'ondo');
  assert.equal(tagOk.ok, true);

  // 解锁日历校验
  const unlockOk = parseUnlockDraft({
    ...EMPTY_UNLOCK_DRAFT,
    unlockDate: '2026-12-25T08:00',
    amountTokens: '10000000',
    pctCirculating: '2.5',
    category: 'airdrop',
    note: '第二期空投',
  }, 'ondo');
  assert.equal(unlockOk.ok, true);

  // 告警草稿转换与脏检查（含 alphaControlCandidateEnabled / alphaControlOldWashoutEnabled 缺省默认 false）
  const draft = alertConfigToDraft(DEFAULT_TOKEN_REGIME_ALERT_CONFIG);
  assert.equal(draft.alphaControlCandidateEnabled, false);
  assert.equal(draft.alphaControlOldWashoutEnabled, false);
  assert.equal(alertDraftDirty(draft, DEFAULT_TOKEN_REGIME_ALERT_CONFIG), false);

  const legacyMissingAlpha = { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG };
  delete legacyMissingAlpha.alphaControlCandidateEnabled;
  delete legacyMissingAlpha.alphaControlOldWashoutEnabled;
  const legacyDraft = alertConfigToDraft(legacyMissingAlpha);
  assert.equal(legacyDraft.alphaControlCandidateEnabled, false);
  assert.equal(legacyDraft.alphaControlOldWashoutEnabled, false);

  const edited = { ...draft, enabled: true, oiDrop1hPct: '12.5', alphaControlCandidateEnabled: true, alphaControlOldWashoutEnabled: true };
  assert.equal(alertDraftDirty(edited, DEFAULT_TOKEN_REGIME_ALERT_CONFIG), true);
  assert.equal(alertDraftDirty({ ...draft, alphaControlCandidateEnabled: true }, DEFAULT_TOKEN_REGIME_ALERT_CONFIG), true);
  assert.equal(alertDraftDirty({ ...draft, alphaControlOldWashoutEnabled: true }, DEFAULT_TOKEN_REGIME_ALERT_CONFIG), true);
  const parsedCfg = alertDraftToConfig(edited);
  assert.ok('config' in parsedCfg);
  if ('config' in parsedCfg) {
    assert.equal(parsedCfg.config.enabled, true);
    assert.equal(parsedCfg.config.oiDrop1hPct, 12.5);
    assert.equal(parsedCfg.config.alphaControlCandidateEnabled, true);
    assert.equal(parsedCfg.config.alphaControlOldWashoutEnabled, true);
  }
  assert.equal(alertKindLabel('alpha_control_candidate'), 'Alpha 高控盘候选');
  assert.equal(alertKindLabel('alpha_control_old_washout'), '老币二次洗盘候选');
});

test('三联叠图投影：生成阶段背景色带、OI 归一化曲线，且大额锚点剔除 internal_cex_rebalance', () => {
  const t0 = 1_700_000_000_000;
  const detail = {
    generatedAt: t0 + 7_200_000,
    token: { id: 'ondo', symbol: 'ONDO' },
    range: '7d',
    interval: '1h',
    oiVenues: ['binance', 'okx'],
    series: [
      { time: t0, price: 1.2, oiCoinSameSet: 100, oiByVenue: { binance: 60, okx: 40 }, fundingRate8h: 0.0002, fundingByVenue: { binance: 0.0002, okx: 0.0002 }, regime: 'controlled_markup' },
      { time: t0 + 3_600_000, price: 1.5, oiCoinSameSet: 120, oiByVenue: { binance: 72, okx: 48 }, fundingRate8h: 0.0005, fundingByVenue: { binance: 0.0005, okx: 0.0005 }, regime: 'controlled_markup' },
      { time: t0 + 7_200_000, price: 1.45, oiCoinSameSet: 90, oiByVenue: { binance: 54, okx: 36 }, fundingRate8h: -0.0001, fundingByVenue: { binance: -0.0001, okx: -0.0001 }, regime: 'distribution_warning' },
    ],
    regimeHistory: [],
    perpQuotes: [],
    perpVenueCoverage: [],
    onchain: {
      holders: [],
      transfers: [
        { chainId: 1, tokenId: 'ondo', tokenAddress: '0x1', txHash: '0xaa', logIndex: 0, blockNumber: 1, timestamp: t0 + 3_600_000, fromAddress: '0x2', toAddress: '0x3', amountTokens: 1000, usdValue: 150_000, flowType: 'cex_inflow', fromTagType: 'market_maker', fromLabel: '做市商', toTagType: 'cex_hot', toLabel: 'Binance', exchangeName: 'Binance' },
        { chainId: 1, tokenId: 'ondo', tokenAddress: '0x1', txHash: '0xbb', logIndex: 1, blockNumber: 2, timestamp: t0 + 5_000_000, fromAddress: '0x3', toAddress: '0x4', amountTokens: 5000, usdValue: 750_000, flowType: 'internal_cex_rebalance', fromTagType: 'cex_hot', fromLabel: 'Binance 1', toTagType: 'cex_cold', toLabel: 'Binance 2', exchangeName: 'Binance' },
      ],
      internalRebalanceCount24h: 1,
      cexInflow1hUsd: 150_000,
      cexNetInflow24hUsd: 150_000,
      tags: [],
      cursors: [],
    },
    dex: null,
    valuation: { latest: null, unlocks: [], realUnlock7dTokens: 0, realUnlock30dTokens: 0, realUnlock7dPct: null, realUnlock30dPct: null, nominalUnlock7dTokens: 0, nominalUnlock30dTokens: 0 },
  };

  const proj = buildTokenRegimeOverlayData(detail, 'same_set');
  assert.ok(proj);
  assert.equal(proj.rows.length, 3);
  assert.equal(proj.regimeBands.length, 2);
  assert.equal(proj.regimeBands[0].regime, 'controlled_markup');
  assert.equal(proj.regimeBands[1].regime, 'distribution_warning');
  assert.equal(proj.transferMarkers.length, 1, 'internal_cex_rebalance 不得作为充所锚点绘制');
  assert.equal(proj.transferMarkers[0].isMmOrTreasury, true);
  assert.ok(proj.rows[0].oiNormOnPrice !== null);
  detail.series[0].fundingByVenue.bybit = 0.0006;
  const fundingOnly = buildTokenRegimeOverlayData(detail, 'same_set');
  assert.ok(fundingOnly.fundingVenueKeys.includes('bybit'), '费率图保留缺 OI 的来源');
  assert.equal(fundingOnly.rows[1].fr_bybit, null, '费率缺失处断线');
});

function makeAlphaItem(overrides = {}) {
  const base = {
    alphaKey: 'bsc:0x1111111111111111111111111111111111111111',
    alphaId: 'ALPHA_778',
    symbol: 'BTW',
    name: 'Bitway',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: '0x1111111111111111111111111111111111111111',
    contractShort: '0x1111…1111',
    decimals: 18,
    listingTime: 1_772_438_400_000,
    ageDays: 62,
    inDefaultWindow: true,
    onlineTge: true,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.05,
    marketCapUsd: 12_000_000,
    fdvUsd: 50_000_000,
    circulatingSupply: 240_000_000,
    totalSupply: 1_000_000_000,
    alphaLiquidityUsd: 1_200_000,
    alphaVolume24hUsd: 2_500_000,
    dexLiquidityUsd: 1_100_000,
    dexVolume24hUsd: 2_000_000,
    dexTurnoverToLiq24h: 1.8,
    totalSpotVol24hUsd: 4_500_000,
    totalVol24hUsd: 18_000_000,
    holdersCount: 18_500,
    verdict: 'candidate',
    tier: 'btw_micro',
    windowStage: 'window_b',
    penetrationStatus: 'full',
    vetoCodes: [],
    failedGates: [],
    effectiveControlMinPct: 92.4,
    effectiveControlMaxPct: 95.8,
    trueFloatMinUsd: 2_100_000,
    trueFloatMaxUsd: 3_800_000,
    buckets: {
      penetrationStatus: 'full',
      source: 'okx_web3_rpc',
      holderCount: 18_500,
      rowsAnalyzed: 100,
      rpcVerifiedCount: 15,
      burnPct: 0,
      dataAnomalous: false,
      top10LivePct: 86.2,
      top20LivePct: 93.1,
      top50LivePct: 96.4,
      top100LivePct: 97.9,
      hardLockContractPct: 72.1,
      controlledEoaPct: 20.3,
      zeroNonceEoaPct: 8.5,
      syncRoundZeroNonceClusterPct: 4.2,
      syncRoundZeroNonceClusterCount: 4,
      koreanCexPct: 0,
      bridgeSuspectedPct: 0,
      globalCexCustodyPct: 3.1,
      retailGlobalCexPct: 0,
      nonRetailGlobalCexPct: 3.1,
      dexLpPct: 0.9,
      tailOutsideTop50Pct: 3.6,
      retailOnchainAndDexPct: 4.5,
      unclassifiedTop50Pct: 0,
      effectiveControlMinPct: 92.4,
      effectiveControlMaxPct: 95.8,
      trueFloatMinPct: 4.2,
      trueFloatMaxPct: 7.6,
      trueFloatMinUsd: 2_100_000,
      trueFloatMaxUsd: 2_800_000,
      hiddenKoreanColdWalletSuspected: false,
      t2BareEoaRisk: false,
    },
    security: {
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
      checkedAt: 1_777_800_000_000,
    },
    perp: {
      windowStage: 'window_b',
      hasBinancePerp: true,
      perpVenues: ['binance', 'bybit', 'bitget'],
      totalOiUsd: 6_400_000,
      totalPerpVol24hUsd: 13_500_000,
      oiToMcPct: 53.3,
      oiToFdvPct: 12.8,
      minFunding8h: -0.00062,
      maxFunding8h: 0.00005,
      compressed1hVenues: [],
      perpCollisionIgnored: false,
      gateInDelisting: false,
      venueQuotes: [],
    },
    krw: {
      krwSpotVol24hUsd: 0,
      krwSpotSharePct: 0,
      krwTotalVolSharePct: 0,
      krwPremiumPct: null,
      upbitWarning: false,
      krwCollisionIgnored: false,
      venues: [],
    },
    cycle: {
      source: 'binance_perp',
      days: 60,
      firstDate: '2026-10-30',
      ath: 0.12,
      athDate: '2026-11-12',
      atl: 0.04,
      atlDate: '2026-12-20',
      rawMaxPumpX: 3.1,
      cleanMaxPumpX: 2.8,
      closeMaxPumpX: 2.6,
      closeLowDate: '2026-11-01',
      closeHighDate: '2026-11-12',
      runupFrom180dLowX: 1.25,
      athDrawdownPct: -58.3,
      pricePos30dPct: 18.2,
      volRatio7dToPeakPct: 14.5,
      isGraveyard: false,
      isExtended180d: false,
      isSuffocatedWashout: true,
    },
    unlockLinkage: {
      watchedTokenId: null,
      externalReal30dPct: null,
      externalReal90dPct: null,
      externalReal90dTokens: 0,
      nominal90dTokens: 0,
      nextRealUnlockAt: null,
    },
    topHoldersPreview: [
      {
        address: '0x2222222222222222222222222222222222222222',
        shortAddress: '0x2222…2222',
        pct: 48.2,
        rawPct: 48.2,
        bucket: 'hard_lock_contract',
        isContract: true,
        nonce: null,
        label: 'Vesting Vault',
        fundingSource: null,
      },
    ],
    primaryEvidence: '[控盘·支持] 真实有效控盘区间 92.4%–95.8%',
    evidences: [
      { id: 'ev-1', dimension: 'control', stance: 'supporting', summary: '[控盘·支持] 真实有效控盘区间 92.4%–95.8%', measuredAt: 1_777_800_000_000 },
    ],
    watchedTokenId: null,
    discoveredAt: 1_777_700_000_000,
    deepScannedAt: 1_777_800_000_000,
    updatedAt: 1_777_800_000_000,
  };
  return { ...base, ...overrides };
}

test('Alpha 高控盘追踪：窗口过滤、自定义范围、三栏计数、辅助过滤与确定性排序', () => {
  const btw = makeAlphaItem({
    alphaKey: 'bsc:0x1111111111111111111111111111111111111111',
    symbol: 'BTW',
    ageDays: 62,
    verdict: 'candidate',
    tier: 'btw_micro',
    windowStage: 'window_b',
    onlineTge: true,
    effectiveControlMinPct: 92.4,
    trueFloatMaxUsd: 2_800_000,
  });
  const swing = makeAlphaItem({
    alphaKey: 'base:0x2222222222222222222222222222222222222222',
    symbol: 'SWING',
    name: 'Swing Protocol',
    chainNorm: 'base',
    evmChainId: 8453,
    contractAddress: '0x2222222222222222222222222222222222222222',
    contractShort: '0x2222…2222',
    ageDays: 55,
    verdict: 'candidate',
    tier: 'strong_swing',
    windowStage: 'window_a_perp',
    onlineTge: false,
    effectiveControlMinPct: 88.5,
    trueFloatMaxUsd: 8_200_000,
  });
  const strn = makeAlphaItem({
    alphaKey: 'bsc:0x3333333333333333333333333333333333333333',
    symbol: 'STRN',
    ageDays: 70,
    verdict: 'watch',
    tier: null,
    penetrationStatus: 'full',
    effectiveControlMinPct: 89.0,
  });
  const unpen = makeAlphaItem({
    alphaKey: 'sui:0xabc',
    symbol: 'UNPEN',
    chainNorm: 'sui',
    evmChainId: null,
    contractAddress: '0xabc::unpen::UNPEN',
    contractShort: '0xabc…UNPEN',
    ageDays: 65,
    verdict: 'watch',
    tier: null,
    windowStage: 'window_a_alpha_only',
    penetrationStatus: 'unpenetrated',
    effectiveControlMinPct: null,
    trueFloatMaxUsd: null,
  });
  const cross = makeAlphaItem({
    alphaKey: 'ethereum:0x4444444444444444444444444444444444444444',
    symbol: 'CROSS',
    ageDays: 50,
    verdict: 'rejected',
    tier: null,
    listingTime: 1_773_000_000_000,
  });
  const early = makeAlphaItem({
    alphaKey: 'bsc:0x5555555555555555555555555555555555555555',
    symbol: 'EARLY',
    ageDays: 20,
    inDefaultWindow: false,
    verdict: 'candidate',
    tier: 'btw_micro',
  });
  const old = makeAlphaItem({
    alphaKey: 'bsc:0x6666666666666666666666666666666666666666',
    symbol: 'OLD',
    ageDays: 115,
    inDefaultWindow: false,
    verdict: 'watch',
    tier: null,
  });
  const noAge = makeAlphaItem({
    alphaKey: 'alpha:ALPHA_NOAGE',
    symbol: 'NOAGE',
    ageDays: null,
    listingTime: null,
    inDefaultWindow: false,
    verdict: 'watch',
    tier: null,
  });
  const allRows = [swing, btw, unpen, strn, cross, early, old, noAge];

  // 默认 45–90 天窗口 + candidate 页签
  const def = filterAlphaControlItems(allRows, {
    agePreset: '45_90',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'candidate',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.equal(def.rangeInvalid, false);
  assert.deepEqual(def.counts, { candidate: 2, watch: 2, rejected: 1, all: 5 });
  assert.deepEqual(def.items.map(r => r.symbol), ['BTW', 'SWING'], 'btw_micro 应排在 strong_swing 之前');

  // 切到 watch 页签：同窗口计数不变，已穿透优先于未穿透
  const watchRes = filterAlphaControlItems(allRows, {
    agePreset: '45_90',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'watch',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.deepEqual(watchRes.counts, { candidate: 2, watch: 2, rejected: 1, all: 5 });
  assert.deepEqual(watchRes.items.map(r => r.symbol), ['STRN', 'UNPEN']);

  // 切到 30–120 天窗口（包含 OLD）
  const wide = filterAlphaControlItems(allRows, {
    agePreset: '30_120',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'all',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.equal(wide.counts.all, 6);
  assert.ok(wide.items.some(r => r.symbol === 'OLD'));
  assert.ok(!wide.items.some(r => r.symbol === 'EARLY' || r.symbol === 'NOAGE'));

  // 切到 全部追踪（包含无上市日标的）
  const allTracked = filterAlphaControlItems(allRows, {
    agePreset: 'all',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'all',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.equal(allTracked.counts.all, 8);
  assert.ok(allTracked.items.some(r => r.symbol === 'NOAGE'));

  // 自定义区间与非法区间检测
  const custom = filterAlphaControlItems(allRows, {
    agePreset: 'custom',
    minAgeDays: '50',
    maxAgeDays: '62',
    verdict: 'all',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.deepEqual(custom.items.map(r => r.symbol).sort(), ['BTW', 'CROSS', 'SWING']);

  const badCustom = filterAlphaControlItems(allRows, {
    agePreset: 'custom',
    minAgeDays: '100',
    maxAgeDays: '40',
    verdict: 'all',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.equal(badCustom.rangeInvalid, true);
  assert.equal(badCustom.items.length, 0);

  // 辅助过滤：永续窗口 + 仅 Pre-TGE + 搜索（支持短合约与链名）
  const aux = filterAlphaControlItems(allRows, {
    agePreset: '45_90',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'all',
    windowStage: 'window_a_perp',
    preTgeOnly: false,
    query: '0x2222',
  });
  assert.deepEqual(aux.items.map(r => r.symbol), ['SWING']);

  const preTge = filterAlphaControlItems(allRows, {
    agePreset: '45_90',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'candidate',
    windowStage: 'all',
    preTgeOnly: true,
    query: '',
  });
  assert.deepEqual(preTge.items.map(r => r.symbol), ['BTW']);
});

test('Alpha 只读令牌投影容错：缺失 contractAddress 与 holderShort 替代 address 时正常解析并标记只读', () => {
  assert.throws(() => parseAlphaControlState(null));
  assert.throws(() => parseAlphaControlState({ samplingEnabled: true }));

  const projected = parseAlphaControlState({
    generatedAt: 1_777_800_000_000,
    samplingEnabled: true,
    storageAvailable: true,
    items: [
      {
        alphaKey: 'bsc:0x1111…1111',
        symbol: 'BTW',
        name: 'Bitway',
        chainNorm: 'bsc',
        chainIdRaw: '56',
        evmChainId: 56,
        contractShort: '0x1111…1111',
        ageDays: 62,
        verdict: 'candidate',
        tier: 'btw_micro',
        windowStage: 'window_b',
        penetrationStatus: 'full',
        effectiveControlMinPct: 92.4,
        effectiveControlMaxPct: 95.8,
        trueFloatMinUsd: 2_100_000,
        trueFloatMaxUsd: 2_800_000,
        topHoldersPreview: [
          { holderShort: '0x2222…2222', pct: 48.2, bucket: 'hard_lock_contract', isContract: true, label: 'Vault' },
        ],
        primaryEvidence: '[控盘·支持] 已穿透',
      },
    ],
  });

  assert.equal(projected.items.length, 1);
  assert.equal(projected.items[0].contractAddress, null);
  assert.equal(projected.items[0].contractShort, '0x1111…1111');
  assert.equal(projected.items[0].topHoldersPreview[0].shortAddress, '0x2222…2222');
  assert.equal(projected.items[0].topHoldersPreview[0].address, '');
  assert.equal(isAlphaControlReadOnlyProjection(projected), true);
  assert.equal(projected.counts.candidateInDefaultWindow, 1);

  // 未穿透诚实展示「未穿透」，绝不伪造百分比
  assert.equal(fmtAlphaControlRange(null, null, 'unpenetrated'), '未穿透');
  assert.equal(fmtAlphaFloatRangeUsd(null, null, 'unpenetrated'), '未穿透');
  assert.equal(fmtAlphaControlRange(92.4, 95.8, 'full'), '92.4%–95.8%');
  assert.equal(fmtAlphaControlRange(null, null, 'non_evm_light', 97.2), 'Top50 97.2%');
  assert.equal(fmtAlphaFloatRangeUsd(null, null, 'non_evm_light', 6_800_000), '估算 ≤ $6.80M');
  assert.deepEqual(alphaPenetrationBadge('non_evm_light'), { text: '非 EVM 轻穿透', tone: 'warning' });

  // 老币洗盘 (>180天) 筛选页签严格仅命中 old_washout 或 ageDays > 180
  const oldMagma = makeAlphaItem({
    alphaKey: 'sui:0x9999::magma::MAGMA',
    symbol: 'MAGMA',
    chainNorm: 'sui',
    evmChainId: null,
    ageDays: 295,
    inDefaultWindow: false,
    trackPool: 'old_washout',
    verdict: 'candidate',
    penetrationStatus: 'non_evm_light',
    nonEvmManualReview: true,
    effectiveControlMinPct: null,
    effectiveControlMaxPct: null,
    trueFloatMinUsd: null,
    trueFloatMaxUsd: null,
    buckets: {
      ...makeAlphaItem().buckets,
      penetrationStatus: 'non_evm_light',
      top50LivePct: 97.2,
      top100CoverageComplete: true,
      estimatedExternalFloatMaxPct: 6.8,
      estimatedExternalFloatMaxUsd: 6_800_000,
    },
  });
  const edge180 = makeAlphaItem({
    alphaKey: 'bsc:0x8888000000000000000000000000000000000180',
    symbol: 'EDGE180',
    ageDays: 180,
    inDefaultWindow: false,
    trackPool: 'core_0_180',
    verdict: 'candidate',
  });
  const oldFiltered = filterAlphaControlItems([oldMagma, edge180], {
    agePreset: 'old_washout',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'candidate',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.deepEqual(oldFiltered.items.map(r => r.symbol), ['MAGMA']);

  // parseAlphaControlState 兼容新字段并按 full 优先于 non_evm_light 排序
  const parsedLight = parseAlphaControlState({
    generatedAt: 1_777_800_000_000,
    samplingEnabled: true,
    storageAvailable: true,
    counts: { total: 2, inDefaultWindow: 0, candidate: 2, candidateInDefaultWindow: 0, watch: 0, rejected: 0, oldWashoutTotal: 1, oldWashoutCandidate: 1, candidateInOldWashout: 1 },
    items: [
      { ...oldMagma, contractAddress: null, contractShort: '0x9999…AGMA' },
      { ...edge180, contractAddress: null, contractShort: '0x8888…0180' },
    ],
  });
  assert.equal(parsedLight.counts.candidateInOldWashout, 1);
  assert.equal(parsedLight.items[0].nonEvmManualReview, true);
  assert.equal(parsedLight.items[0].buckets.estimatedExternalFloatMaxUsd, 6_800_000);
  const fullVsLight = filterAlphaControlItems([oldMagma, edge180], {
    agePreset: 'all',
    minAgeDays: '',
    maxAgeDays: '',
    verdict: 'candidate',
    windowStage: 'all',
    preTgeOnly: false,
    query: '',
  });
  assert.deepEqual(fullVsLight.items.map(r => r.symbol), ['EDGE180', 'MAGMA']);
  assert.equal(readAlphaCandidate45_90Count({ radarCandidateCount: 1, watchedCount: 1, watchedLimit: 20, highRiskOrSqueezeCount: 0, alerts24hCount: 0 }), null);
  assert.equal(readAlphaCandidate45_90Count({ radarCandidateCount: 1, watchedCount: 1, watchedLimit: 20, highRiskOrSqueezeCount: 0, alerts24hCount: 0, alphaCandidate45_90Count: 3 }), 3);
  assert.deepEqual(buildAlphaControlRefreshBody({ alphaKey: '  bsc:0x1111  ', requestId: 'req-1' }), { alphaKey: 'bsc:0x1111', requestId: 'req-1' });
  assert.deepEqual(buildAlphaControlRefreshBody({ alphaKey: '', requestId: 'req-2' }), { requestId: 'req-2' });
});

test('alphaRowToWatchlistDraft：ETH/BSC/Base 安全预填跳过模糊搜，非 EVM 链清合约并明示纯衍生品模式', () => {
  // 1. BSC 有效 EVM 合约 -> 安全预填 + 跳过 DexScreener 模糊搜索 + 通过 parseWatchlistDraft 校验
  const bscRow = makeAlphaItem({
    symbol: 'btw',
    name: 'Bitway Token',
    chainNorm: 'bsc',
    evmChainId: 56,
    contractAddress: '0xAbCdEf0123456789012345678901234567890123',
    decimals: 18,
    totalSupply: 1_000_000_000,
  });
  const evmRes = alphaRowToWatchlistDraft(bscRow);
  assert.equal(evmRes.mode, 'verified_evm');
  assert.equal(evmRes.skipDexSearch, true);
  assert.equal(evmRes.bannerTone, 'success');
  assert.equal(evmRes.draft.symbol, 'BTW');
  assert.equal(evmRes.draft.chainId, '56');
  assert.equal(evmRes.draft.tokenAddress, '0xabcdef0123456789012345678901234567890123');
  assert.equal(evmRes.draft.decimals, '18');
  assert.match(evmRes.bannerText, /Binance Alpha 官方列表/);
  const validatedEvm = parseWatchlistDraft(evmRes.draft);
  assert.equal(validatedEvm.ok, true);
  if (validatedEvm.ok) {
    assert.equal(validatedEvm.body.chains.length, 1);
    assert.equal(validatedEvm.body.chains[0].chainId, 56);
    assert.equal(validatedEvm.body.chains[0].tokenAddress, '0xabcdef0123456789012345678901234567890123');
  }

  // 2. Solana 非 EVM 链 -> 清空 EVM 合约字段并明示纯衍生品模式
  const solRow = makeAlphaItem({
    alphaKey: 'solana:So11111111111111111111111111111111111111112',
    symbol: 'SOLNEW',
    name: 'Solana Alpha Coin',
    chainNorm: 'solana',
    chainIdRaw: 'CT_501',
    evmChainId: null,
    contractAddress: 'So11111111111111111111111111111111111111112',
    contractShort: 'So1111…1112',
    penetrationStatus: 'partial',
  });
  const solRes = alphaRowToWatchlistDraft(solRow);
  assert.equal(solRes.mode, 'perp_only');
  assert.equal(solRes.skipDexSearch, true);
  assert.equal(solRes.bannerTone, 'info');
  assert.equal(solRes.draft.tokenAddress, '');
  assert.match(solRes.bannerText, /纯衍生品模式/);
  assert.match(solRes.draft.notes, /Solana/);
  const validatedSol = parseWatchlistDraft(solRes.draft);
  assert.equal(validatedSol.ok, true);
  if (validatedSol.ok) {
    assert.deepEqual(validatedSol.body.chains, []);
  }

  // 3. Arbitrum（非观察池支持的 1/56/8453 链）-> 清空 EVM 合约字段并走纯衍生品模式
  const arbRow = makeAlphaItem({
    alphaKey: 'arbitrum:0x9999999999999999999999999999999999999999',
    symbol: 'ARBNEW',
    chainNorm: 'arbitrum',
    chainIdRaw: '42161',
    evmChainId: null,
    contractAddress: '0x9999999999999999999999999999999999999999',
    contractShort: '0x9999…9999',
  });
  const arbRes = alphaRowToWatchlistDraft(arbRow);
  assert.equal(arbRes.mode, 'perp_only');
  assert.equal(arbRes.draft.tokenAddress, '');
  assert.equal(parseWatchlistDraft(arbRes.draft).ok, true);
});
