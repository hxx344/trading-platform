// 跨所资金费套利监控（fundingArb）无 DOM 纯函数、表单校验、原生跳转资格与历史曲线投影单元测试。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FUNDING_ARB_ALERT_CONFIG } from '../../src/funding-arb/alerts.ts';
import { DEFAULT_FUNDING_ARB_QUERY, FUNDING_ARB_STEP_MS } from '../../src/funding-arb/types.ts';
import {
  accountSlotCapitalUsd,
  accountUsedCapitalUsd,
  alertConfigDraftDirty,
  applyFundingArbPreset,
  backfillHasErrors,
  buildFundingArbDetailPath,
  buildFundingArbPlotData,
  buildFundingArbStatePath,
  CURATED_FUNDING_ARB_QUERY,
  draftFromAlertConfig,
  draftFromOpportunity,
  draftFromWatchlistRecord,
  fmtAnnPct,
  fmtBps,
  fmtCompactUsd,
  fmtCountdown,
  fmtDays,
  fmtInterval,
  fmtPrice,
  fundingArbDetailHash,
  fundingArbNativeHref,
  fundingArbXTick,
  FUNDING_ARB_LEGACY_PREFS_KEY,
  FUNDING_ARB_PREFS_KEY,
  FUNDING_ARB_SECTION_KEY,
  isCuratedFundingArbPreset,
  loadFundingArbPrefs,
  loadFundingArbSection,
  parseAlertConfigDraft,
  parseFundingArbPrefs,
  parseWatchlistDraft,
  saveFundingArbPrefs,
  saveFundingArbSection,
  stabilityGradeLabel,
  stabilityGradeTone,
} from '../src/funding-arb/funding-arb-form.ts';

test('查询 URL 构造与详情哈希规范化', () => {
  assert.equal(fundingArbDetailHash('crypto:cap'), '#/funding-arb/crypto/CAP');
  assert.equal(fundingArbDetailHash('equity:aapl'), '#/funding-arb/equity/AAPL');
  assert.equal(fundingArbDetailHash('invalid'), '#/funding-arb');

  const stateUrl = buildFundingArbStatePath({
    viewMode: 'allPairs',
    window: '7d',
    execMode: 'maker',
    varTier: '100k',
    paybackBasis: 'current',
    category: 'crypto',
    venue: 'binance',
    stability: 'high',
    minGapAnnPct: 30,
    maxPaybackDays: 2.5,
    search: ' CAP ',
    sort: 'paybackAsc',
    page: 2,
    pageSize: 25,
  });
  const parsed = new URL(`http://127.0.0.1${stateUrl}`);
  assert.equal(parsed.pathname, '/api/funding-arb/state');
  assert.equal(parsed.searchParams.get('viewMode'), 'allPairs');
  assert.equal(parsed.searchParams.get('window'), '7d');
  assert.equal(parsed.searchParams.get('execMode'), 'maker');
  assert.equal(parsed.searchParams.get('varTier'), '100k');
  assert.equal(parsed.searchParams.get('paybackBasis'), 'current');
  assert.equal(parsed.searchParams.get('category'), 'crypto');
  assert.equal(parsed.searchParams.get('venue'), 'binance');
  assert.equal(parsed.searchParams.get('stability'), 'high');
  assert.equal(parsed.searchParams.get('minGap'), '30');
  assert.equal(parsed.searchParams.get('maxPaybackDays'), '2.5');
  assert.equal(parsed.searchParams.get('search'), 'CAP');
  assert.equal(parsed.searchParams.get('sort'), 'paybackAsc');
  assert.equal(parsed.searchParams.get('page'), '2');
  assert.equal(parsed.searchParams.get('pageSize'), '25');

  const detailUrl = buildFundingArbDetailPath({
    assetKey: 'crypto:CAP',
    longVenue: 'variational',
    shortVenue: 'binance',
    hours: 168,
    execMode: 'maker',
    varTier: 'base',
    paybackBasis: 'current',
  });
  const dParsed = new URL(`http://127.0.0.1${detailUrl}`);
  assert.equal(dParsed.pathname, '/api/funding-arb/detail');
  assert.equal(dParsed.searchParams.get('assetKey'), 'crypto:CAP');
  assert.equal(dParsed.searchParams.get('longVenue'), 'variational');
  assert.equal(dParsed.searchParams.get('shortVenue'), 'binance');
  assert.equal(dParsed.searchParams.get('hours'), '168');
});

test('fundingArbNativeHref 严格复用原生跨所资格校验（覆盖正常/Kraken/倍率/Entropy/排除表/股票）', () => {
  // 1) Binance + Variational 正常加密标的
  assert.equal(
    fundingArbNativeHref({
      symbol: 'CAP',
      category: 'crypto',
      longVenue: 'variational',
      shortVenue: 'binance',
      longSymbol: 'CAP',
      shortSymbol: 'CAPUSDT',
      longQuoteCurrency: 'USDC',
      shortQuoteCurrency: 'USDT',
      longScaled: false,
      shortScaled: false,
    }),
    '#/native-spread/CAPUSDT/variational/binance',
  );

  // 2) Kraken 不在原生 11 所 -> null
  assert.equal(
    fundingArbNativeHref({
      symbol: 'BTC',
      category: 'crypto',
      longVenue: 'kraken',
      shortVenue: 'binance',
      longSymbol: 'PF_XBTUSD',
      shortSymbol: 'BTCUSDT',
      longQuoteCurrency: 'USD',
      shortQuoteCurrency: 'USDT',
      longScaled: false,
      shortScaled: false,
    }),
    null,
  );

  // 3) 倍率合约（1000PEPE 等）禁止原生跳转
  assert.equal(
    fundingArbNativeHref({
      symbol: 'PEPE',
      category: 'crypto',
      longVenue: 'bybit',
      shortVenue: 'binance',
      longSymbol: 'PEPEUSDT',
      shortSymbol: 'PEPEUSDT',
      longQuoteCurrency: 'USDT',
      shortQuoteCurrency: 'USDT',
      longScaled: true,
      shortScaled: false,
    }),
    null,
  );

  // 4) Entropy 加密合约不支持原生跳转
  assert.equal(
    fundingArbNativeHref({
      symbol: 'BTC',
      category: 'crypto',
      longVenue: 'entropy',
      shortVenue: 'binance',
      longSymbol: 'BTC',
      shortSymbol: 'BTCUSDT',
      longQuoteCurrency: 'USDC',
      shortQuoteCurrency: 'USDT',
      longScaled: false,
      shortScaled: false,
    }),
    null,
  );

  // 5) 排除列表标的（gate EDGE / aster MEME）禁止跳转
  assert.equal(
    fundingArbNativeHref({
      symbol: 'EDGE',
      category: 'crypto',
      longVenue: 'gate',
      shortVenue: 'binance',
      longSymbol: 'EDGE_USDT',
      shortSymbol: 'EDGEUSDT',
      longQuoteCurrency: 'USDT',
      shortQuoteCurrency: 'USDT',
      longScaled: false,
      shortScaled: false,
    }),
    null,
  );

  // 6) Hyperliquid 主盘 USDT/USDC 兼容
  assert.equal(
    fundingArbNativeHref({
      symbol: 'BTC',
      category: 'crypto',
      longVenue: 'hyperliquid',
      shortVenue: 'binance',
      longSymbol: 'BTC',
      shortSymbol: 'BTCUSDT',
      longQuoteCurrency: 'USDT',
      shortQuoteCurrency: 'USDT',
      longScaled: false,
      shortScaled: false,
    }),
    '#/native-spread/BTCUSDT/hyperliquid/binance',
  );

  // 7) 股票：Variational + 已核实对手所（如 AAPL on rh-lighter，USDG 结算）允许原生跳转，未核实股票禁止跳转
  assert.equal(
    fundingArbNativeHref({
      symbol: 'AAPL',
      category: 'equity',
      longVenue: 'variational',
      shortVenue: 'rh-lighter',
      longSymbol: 'AAPL',
      shortSymbol: 'AAPL',
      longQuoteCurrency: 'USDC',
      shortQuoteCurrency: 'USDG',
      longScaled: false,
      shortScaled: false,
    }),
    '#/native-spread/AAPLUSDT/variational/rh-lighter',
  );
  assert.equal(
    fundingArbNativeHref({
      symbol: 'FAKEEQ',
      category: 'equity',
      longVenue: 'rh-lighter',
      shortVenue: 'variational',
      longSymbol: 'FAKEEQ',
      shortSymbol: 'FAKEEQ',
      longQuoteCurrency: 'USDG',
      shortQuoteCurrency: 'USDC',
      longScaled: false,
      shortScaled: false,
    }),
    null,
  );
});

test('自选表单校验覆盖合法输入与边界拦截', () => {
  const fromOpp = draftFromOpportunity({
    assetKey: 'crypto:CAP',
    symbol: 'CAP',
    longVenue: 'variational',
    shortVenue: 'binance',
  });
  const ok = parseWatchlistDraft({
    ...fromOpp,
    note: '  核心仓位  ',
    minGapAnnPct: '25.5',
    openSpreadTargetBps: '12',
    closeSpreadTargetBps: '-4.5',
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.body.assetKey, 'crypto:CAP');
    assert.equal(ok.body.note, '核心仓位');
    assert.equal(ok.body.minGapAnnPct, 25.5);
    assert.equal(ok.body.openSpreadTargetBps, 12);
    assert.equal(ok.body.closeSpreadTargetBps, -4.5);
  }

  // 同场所报错
  const sameVenue = parseWatchlistDraft({ ...fromOpp, shortVenue: 'variational' });
  assert.equal(sameVenue.ok, false);

  // 超界报错
  const badGap = parseWatchlistDraft({ ...fromOpp, minGapAnnPct: '250' });
  assert.equal(badGap.ok, false);
  const badSpread = parseWatchlistDraft({ ...fromOpp, openSpreadTargetBps: '9999' });
  assert.equal(badSpread.ok, false);

  // 从记录反序列化草稿
  const recDraft = draftFromWatchlistRecord({
    id: 'wl-1',
    assetKey: 'crypto:CAP',
    symbol: 'CAP',
    category: 'crypto',
    longVenue: 'lighter',
    shortVenue: 'binance',
    note: 'memo',
    alertEnabled: false,
    minGapAnnPct: 20,
    openSpreadTargetBps: null,
    closeSpreadTargetBps: -3,
    createdAt: 1,
    updatedAt: 2,
  });
  assert.equal(recDraft.id, 'wl-1');
  assert.equal(recDraft.openSpreadTargetBps, '');
  assert.equal(recDraft.closeSpreadTargetBps, '-3');
});

test('告警配置表单草稿校验与脏态检测', () => {
  const draft = draftFromAlertConfig(DEFAULT_FUNDING_ARB_ALERT_CONFIG);
  assert.equal(alertConfigDraftDirty(draft, DEFAULT_FUNDING_ARB_ALERT_CONFIG), false);

  const modified = { ...draft, enabled: true, oppMinGapAnnPct: '45', oppMaxPaybackDays: '' };
  assert.equal(alertConfigDraftDirty(modified, DEFAULT_FUNDING_ARB_ALERT_CONFIG), true);

  const parsed = parseAlertConfigDraft(modified);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.config.enabled, true);
    assert.equal(parsed.config.oppMinGapAnnPct, 45);
    assert.equal(parsed.config.oppMaxPaybackDays, null);
  }

  // 空分类拒绝
  const noCat = parseAlertConfigDraft({ ...draft, oppCategories: [] });
  assert.equal(noCat.ok, false);

  // 非整数冷却拒绝
  const floatCooldown = parseAlertConfigDraft({ ...draft, oppCooldownMinutes: '30.5' });
  assert.equal(floatCooldown.ok, false);
});

test('历史三线曲线投影在 >15m 缺口处插入 null 断点，并保留 0% 基准范围', () => {
  const t0 = Date.UTC(2026, 11, 15, 0, 0, 0);
  const points = [
    { at: t0, longAnn: 0.1, shortAnn: 0.8, diffAnn: 0.7 },
    { at: t0 + FUNDING_ARB_STEP_MS, longAnn: 0.12, shortAnn: 0.82, diffAnn: 0.7 },
    // 两点间隔 30 分钟-> 应插入断线点
    { at: t0 + FUNDING_ARB_STEP_MS * 3, longAnn: 0.11, shortAnn: 0.78, diffAnn: 0.67 },
  ];
  const plot = buildFundingArbPlotData(points, 24);
  assert.ok(plot);
  assert.equal(plot.hoverRows.length, 3);
  assert.equal(plot.rows.length, 4);
  assert.equal(plot.rows[2].diffPct, null);
  assert.equal(plot.rows[2].longPct, null);
  assert.equal(plot.rows[2].shortPct, null);
  assert.ok(plot.yDomain[0] <= 0 && plot.yDomain[1] >= 82);
  assert.equal(buildFundingArbPlotData([], 24), null);
  assert.match(fundingArbXTick(24)(t0), /^\d{2}:\d{2}$/);
  assert.match(fundingArbXTick(168)(t0), /^\d{2}\/\d{2} \d{2}h$/);
});

test('展示格式化纯函数边界行为', () => {
  assert.equal(fmtAnnPct(0.825), '+82.5%');
  assert.equal(fmtAnnPct(1.25), '+125%');
  assert.equal(fmtAnnPct(null), '—');
  assert.equal(fmtBps(12.34, true), '+12.3 bp');
  assert.equal(fmtDays(0.5), '12.0 小时');
  assert.equal(fmtDays(3.25), '3.3 天');
  assert.equal(fmtDays(1200), '>999 天');
  assert.equal(fmtInterval(8), '8h');
  assert.equal(fmtPrice(0.4125), '0.41250');
  assert.equal(fmtCompactUsd(4_500_000), '$4.50M');
  assert.equal(fmtCountdown(10_000, 10_000), '即将结算');
  assert.equal(stabilityGradeLabel('high'), '高稳定');
  assert.equal(stabilityGradeTone('high'), 'ok');
});

test('机会榜参数在本机记忆：记住搜索词且回到第一页，坏值回落默认，存储不可用时不抛错', () => {
  const data = new Map();
  const storage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
  const query = { ...DEFAULT_FUNDING_ARB_QUERY, window: '7d', sort: 'paybackAsc', notional: 5000, holdingHours: 168, minGapAnnPct: 20, search: 'CAP', page: 3 };
  saveFundingArbPrefs(query, storage);
  const saved = JSON.parse(data.get(FUNDING_ARB_PREFS_KEY));
  assert.equal('page' in saved, false);
  assert.equal(saved.search, 'CAP');
  const loaded = loadFundingArbPrefs(storage);
  assert.equal(loaded.window, '7d');
  assert.equal(loaded.notional, 5000);
  assert.equal(loaded.holdingHours, 168);
  assert.equal(loaded.minGapAnnPct, 20);
  assert.equal(loaded.page, 1);
  assert.equal(loaded.search, 'CAP');
  assert.equal(parseFundingArbPrefs({ search: ['bad'] }).search, '');
  assert.equal(parseFundingArbPrefs({ search: '  ' + 'A'.repeat(60) }).search, 'A'.repeat(40));
  saveFundingArbPrefs({ ...loaded, search: '  ' }, storage);
  assert.equal(loadFundingArbPrefs(storage).search, '');

  const bad = parseFundingArbPrefs({ window: '1y', venue: 'nowhere', notional: -1, pageSize: 7.5, minGapAnnPct: 'x', sort: 'drop table' });
  assert.deepEqual(bad, { ...DEFAULT_FUNDING_ARB_QUERY, page: 1, search: '' });
  assert.deepEqual(parseFundingArbPrefs([1, 2]), { ...CURATED_FUNDING_ARB_QUERY });

  data.set(FUNDING_ARB_PREFS_KEY, '{not json');
  assert.deepEqual(loadFundingArbPrefs(storage), { ...CURATED_FUNDING_ARB_QUERY });
  const broken = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('QuotaExceededError'); } };
  assert.deepEqual(loadFundingArbPrefs(broken), { ...CURATED_FUNDING_ARB_QUERY });
  assert.doesNotThrow(() => saveFundingArbPrefs(query, broken));
  assert.deepEqual(loadFundingArbPrefs(null), { ...CURATED_FUNDING_ARB_QUERY });
});

test('跨所资金费精选预设切换、URL 序列化与 v1->v2 迁移保留仓位参数', () => {
  assert.equal(isCuratedFundingArbPreset(CURATED_FUNDING_ARB_QUERY), true);
  assert.equal(isCuratedFundingArbPreset(DEFAULT_FUNDING_ARB_QUERY), false);
  const allMode = applyFundingArbPreset({ ...CURATED_FUNDING_ARB_QUERY, notional: 5000 }, 'all');
  assert.equal(isCuratedFundingArbPreset(allMode), false);
  assert.equal(allMode.notional, 5000);
  assert.equal(allMode.excludeVenues, undefined);
  assert.equal(allMode.minFdvUsd, undefined);
  const backCurated = applyFundingArbPreset(allMode, 'curated');
  assert.equal(isCuratedFundingArbPreset(backCurated), true);
  assert.equal(backCurated.notional, 5000);
  assert.deepEqual(backCurated.excludeVenues, ['kraken']);
  assert.equal(backCurated.window, '30d');
  assert.equal(backCurated.maxStdAnnPct, 10);

  const curatedUrl = new URL(`http://127.0.0.1${buildFundingArbStatePath(CURATED_FUNDING_ARB_QUERY)}`);
  assert.equal(curatedUrl.searchParams.get('window'), '30d');
  assert.equal(curatedUrl.searchParams.get('excludeVenues'), 'kraken');
  assert.equal(curatedUrl.searchParams.get('minFdvUsd'), '1000000000');
  assert.equal(curatedUrl.searchParams.get('maxRank'), '100');
  assert.equal(curatedUrl.searchParams.get('minVolume24h'), '5000000');
  assert.equal(curatedUrl.searchParams.get('minOi'), '5000000');
  assert.equal(curatedUrl.searchParams.get('allowUnsupportedOiByVolume'), '1');
  assert.equal(curatedUrl.searchParams.get('maxStdAnn'), '10');
  assert.equal(curatedUrl.searchParams.get('excludeFlipped'), '1');

  const legacyData = new Map([[FUNDING_ARB_LEGACY_PREFS_KEY, JSON.stringify({ notional: 25_000, holdingHours: 168, window: '24h' })]]);
  const legacyStorage = { getItem: k => legacyData.get(k) ?? null, setItem: (k, v) => legacyData.set(k, v) };
  const migrated = loadFundingArbPrefs(legacyStorage);
  assert.equal(isCuratedFundingArbPreset(migrated), true);
  assert.equal(migrated.notional, 25_000);
  assert.equal(migrated.holdingHours, 168);
});

test('accountSlotCapitalUsd 与 accountUsedCapitalUsd：合成现货按 spotUsdcBufferPct、永续按对应杠杆拆分占用', () => {
  const params = {
    notional: 10000,
    leverage: 5,
    bufferPct: 20,
    perpLeverage: 10,
    spotUsdcBufferPct: 12,
  };
  assert.equal(accountSlotCapitalUsd('hl-spot', params), 11200);
  assert.equal(accountSlotCapitalUsd('hl-staked', params), 11200);
  assert.equal(accountSlotCapitalUsd('hyperliquid', params, { spotPerpShort: true }), 1000);
  assert.equal(accountSlotCapitalUsd('hyperliquid', { ...params, strategy: 'spotPerp' }), 1000);
  assert.equal(accountSlotCapitalUsd('binance', params), 2400);

  // leverage=1, bufferPct=50 时，合成现货户仍按 10000*(1+12%) = 11200，绝不误算为 15000
  const lowLevParams = { ...params, leverage: 1, bufferPct: 50 };
  assert.equal(accountSlotCapitalUsd('hl-staked', lowLevParams), 11200);
  assert.equal(accountSlotCapitalUsd('binance', lowLevParams), 15000);
  assert.equal(accountSlotCapitalUsd('hyperliquid', lowLevParams, { spotPerpShort: true }), 1000);

  // 同一永续账户同时承担 1 组期现空腿 + 1 组双永续空腿时按每组实际杠杆求和
  const spotAcc = { id: 'spot-1', venue: 'hl-staked' };
  const perpAcc = { id: 'perp-1', venue: 'binance' };
  const peerAcc = { id: 'perp-2', venue: 'bybit' };
  const allocations = [
    { long: spotAcc, short: perpAcc },
    { long: peerAcc, short: perpAcc },
  ];
  assert.equal(accountUsedCapitalUsd(spotAcc, 1, allocations, params), 11200);
  assert.equal(accountUsedCapitalUsd(perpAcc, 2, allocations, params), 1000 + 2400);
  assert.equal(accountUsedCapitalUsd(peerAcc, 1, allocations, params), 2400);
  assert.equal(accountUsedCapitalUsd(perpAcc, 0, allocations, params), 0);
  assert.equal(accountSlotCapitalUsd('binance', { ...params, notional: 0 }), 0);
});

test('backfillHasErrors 与子工作区 sessionStorage 记忆', () => {
  const healthyVenue = {
    id: 'binance', market: 64, queued: 64, scanned: 64, covered30d: 64,
    scannedWithout30d: 0, failed: 0, unsupported: 0, progress: 1,
    status: 'incremental', etaMs: null, unavailable: 0,
  };
  const unsupportedVenue = {
    ...healthyVenue, id: 'variational', market: 30, unsupported: 30, status: 'unsupported',
  };
  assert.equal(backfillHasErrors({
    available: true,
    venues: [healthyVenue, unsupportedVenue],
    total: healthyVenue,
  }), false);
  assert.equal(backfillHasErrors({
    available: true,
    storageError: 'SQLITE_BUSY',
    venues: [healthyVenue],
  }), true);
  assert.equal(backfillHasErrors({
    available: true,
    catalogs: { received: 1, expected: 2, missing: ['bybit'] },
    venues: [healthyVenue],
  }), true);
  assert.equal(backfillHasErrors({
    available: true,
    venues: [{ ...healthyVenue, failed: 1 }],
  }), true);

  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, v); } };
  assert.equal(loadFundingArbSection(storage), 'market');
  saveFundingArbSection('multileg', storage);
  assert.equal(mem.get(FUNDING_ARB_SECTION_KEY), 'multileg');
  assert.equal(loadFundingArbSection(storage), 'multileg');
  mem.set(FUNDING_ARB_SECTION_KEY, 'unknown');
  assert.equal(loadFundingArbSection(storage), 'market');
});
