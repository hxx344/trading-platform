// 币种阶段与见顶见底研判前端无 DOM 纯函数单测（web/src/token-regime-form.ts）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alertConfigToDraft,
  alertDraftDirty,
  alertDraftToConfig,
  buildTokenRegimeOverlayData,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  EMPTY_ADDRESS_TAG_DRAFT,
  EMPTY_UNLOCK_DRAFT,
  EMPTY_WATCHLIST_DRAFT,
  filterAndSortRadar,
  parseAddressTagDraft,
  parseUnlockDraft,
  parseWatchlistDraft,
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

  // 告警草稿转换与脏检查
  const draft = alertConfigToDraft(DEFAULT_TOKEN_REGIME_ALERT_CONFIG);
  assert.equal(alertDraftDirty(draft, DEFAULT_TOKEN_REGIME_ALERT_CONFIG), false);
  const edited = { ...draft, enabled: true, oiDrop1hPct: '12.5' };
  assert.equal(alertDraftDirty(edited, DEFAULT_TOKEN_REGIME_ALERT_CONFIG), true);
  const parsedCfg = alertDraftToConfig(edited);
  assert.ok('config' in parsedCfg);
  if ('config' in parsedCfg) {
    assert.equal(parsedCfg.config.enabled, true);
    assert.equal(parsedCfg.config.oiDrop1hPct, 12.5);
  }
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
