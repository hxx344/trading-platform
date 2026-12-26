// 原生跨所 4/6/8 腿资金费率套利求解器无 DOM 表单转换、参数校验、偏好记忆、四维评分拆解、磨损不完整提示与原生跳转链接单元测试。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MULTI_LEG_QUERY,
  MULTI_LEG_SCORE_WEIGHTS,
  parseMultiLegSearchParams,
} from '../../src/funding-arb/multi-leg-types.ts';
import {
  buildFundingArbMultiLegPath,
  buildMultiLegNativeLinks,
  buildMultiLegScorePillars,
  clampMeterValue,
  draftFromMultiLegQuery,
  fmtCorr,
  fmtLeverage,
  fmtScore,
  fmtSigma,
  fmtUsd,
  formatCompactSubScores,
  formatMultiLegCandidateSummary,
  formatMultiLegScoreBreakdown,
  formatVenueHedgeSummary,
  formatWearStatusNote,
  FUNDING_ARB_MULTI_LEG_PREFS_KEY,
  isMultiLegViewStale,
  loadMultiLegPrefs,
  MULTI_LEG_NATIVE_VENUES,
  multiLegBasisLabel,
  multiLegPairNativeHref,
  multiLegStabilitySourceLabel,
  multiLegTopologyBadge,
  pairRoleLabel,
  pairRoleTone,
  parseMultiLegPrefs,
  resolveMultiLegCategoryChange,
  saveMultiLegPrefs,
  scoreTone,
  validateMultiLegAnchorInput,
  validateMultiLegParamsDraft,
} from '../src/funding-arb/funding-arb-multi-leg-form.ts';

test('buildFundingArbMultiLegPath 与后端 parseMultiLegSearchParams(rejectUnknownKeys=true) 严格同源往返', () => {
  const defaultUrl = buildFundingArbMultiLegPath();
  const parsedDefault = new URL(`http://127.0.0.1${defaultUrl}`);
  assert.equal(parsedDefault.pathname, '/api/funding-arb/multi-leg');
  const roundTripDefault = parseMultiLegSearchParams(parsedDefault.searchParams, { rejectUnknownKeys: true });
  assert.equal(roundTripDefault.ok, true);
  if (roundTripDefault.ok) {
    assert.deepEqual(roundTripDefault.value, DEFAULT_MULTI_LEG_QUERY);
  }

  const customQuery = {
    legCount: 6,
    topology: 'multi_venue',
    category: 'equity',
    venue: 'variational',
    anchorSymbol: 'equity:koru',
    window: '7d',
    capitalUsd: 25_000,
    maxLeverage: 15,
    safetySigma: 3.5,
    bufferPct: 20,
    minVolReductionPct: 35,
    holdingHours: 168,
    execMode: 'maker',
    varTier: '100k',
    paybackBasis: 'current',
    slippageBps: 1.5,
    minLegUsd: 500,
    sort: 'utilizationDesc',
    page: 2,
    pageSize: 50,
  };
  const customUrl = buildFundingArbMultiLegPath(customQuery);
  const parsedCustom = new URL(`http://127.0.0.1${customUrl}`);
  assert.equal(parsedCustom.searchParams.get('legCount'), '6');
  assert.equal(parsedCustom.searchParams.get('topology'), 'multi_venue');
  assert.equal(parsedCustom.searchParams.get('category'), 'equity');
  assert.equal(parsedCustom.searchParams.get('venue'), 'variational');
  assert.equal(parsedCustom.searchParams.get('anchorSymbol'), 'equity:KORU');
  assert.equal(parsedCustom.searchParams.get('sort'), 'utilizationDesc');

  const roundTripCustom = parseMultiLegSearchParams(parsedCustom.searchParams, { rejectUnknownKeys: true });
  assert.equal(roundTripCustom.ok, true);
  if (roundTripCustom.ok) {
    assert.equal(roundTripCustom.value.legCount, 6);
    assert.equal(roundTripCustom.value.topology, 'multi_venue');
    assert.equal(roundTripCustom.value.anchorSymbol, 'equity:KORU');
    assert.equal(roundTripCustom.value.capitalUsd, 25_000);
    assert.equal(roundTripCustom.value.maxLeverage, 15);
    assert.equal(roundTripCustom.value.safetySigma, 3.5);
    assert.equal(roundTripCustom.value.minVolReductionPct, 35);
    assert.equal(roundTripCustom.value.holdingHours, 168);
    assert.equal(roundTripCustom.value.execMode, 'maker');
    assert.equal(roundTripCustom.value.paybackBasis, 'current');
    assert.equal(roundTripCustom.value.sort, 'utilizationDesc');
    assert.equal(roundTripCustom.value.page, 2);
  }

  // 合成现货场所（hl-spot / hl-staked）不得出现在多腿原生永续场所下拉并自动回落 all
  assert.equal(MULTI_LEG_NATIVE_VENUES.some(v => v.id === 'hl-spot' || v.id === 'hl-staked'), false);
  const spotFallbackUrl = buildFundingArbMultiLegPath({ venue: 'hl-spot' });
  assert.equal(new URL(`http://127.0.0.1${spotFallbackUrl}`).searchParams.get('venue'), null);
});

test('参数表单校验与锚定标的类别冲突拦截', () => {
  const draft = draftFromMultiLegQuery(DEFAULT_MULTI_LEG_QUERY);
  const okRes = validateMultiLegParamsDraft({
    ...draft,
    capitalUsd: '50000',
    maxLeverage: '20',
    safetySigma: '4',
    minVolReductionPct: '30',
    holdingHours: '96',
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.value.capitalUsd, 50_000);
    assert.equal(okRes.value.maxLeverage, 20);
    assert.equal(okRes.value.safetySigma, 4);
    assert.equal(okRes.value.minVolReductionPct, 30);
    assert.equal(okRes.value.holdingHours, 96);
  }

  // 越界杠杆拦截
  const badLev = validateMultiLegParamsDraft({ ...draft, maxLeverage: '100' });
  assert.equal(badLev.ok, false);
  if (!badLev.ok) {
    assert.equal(badLev.advancedError, false);
    assert.match(badLev.error, /1–50/);
  }

  // 非整数持有期拦截
  const floatHold = validateMultiLegParamsDraft({ ...draft, holdingHours: '24.5' });
  assert.equal(floatHold.ok, false);

  // 进阶参数越界时标记 advancedError=true，以便前端自动展开进阶折叠区提示用户
  const badSlip = validateMultiLegParamsDraft({ ...draft, slippageBps: '999' });
  assert.equal(badSlip.ok, false);
  if (!badSlip.ok) {
    assert.equal(badSlip.advancedError, true);
  }

  // 锚定标的规范化与类别冲突检查
  assert.deepEqual(validateMultiLegAnchorInput('  ', 'all'), { ok: true, anchorSymbol: '' });
  assert.deepEqual(validateMultiLegAnchorInput(' koru ', 'equity'), { ok: true, anchorSymbol: 'KORU' });
  assert.deepEqual(validateMultiLegAnchorInput('equity:koru', 'equity'), { ok: true, anchorSymbol: 'equity:KORU' });
  assert.equal(validateMultiLegAnchorInput('crypto:BTC', 'equity').ok, false);
  assert.equal(validateMultiLegAnchorInput('bad symbol spaces', 'all').ok, false);

  // 切换类别时重验当前锚定标的输入：解除冲突立即清除错误并激活，产生冲突则置空查询 anchorSymbol 并返回提示
  assert.deepEqual(
    resolveMultiLegCategoryChange('equity:koru', 'crypto'),
    {
      anchorSymbol: '',
      anchorError: '锚定标的类别 (股票ETF) 与当前类别筛选 (加密) 冲突',
    },
  );
  assert.deepEqual(
    resolveMultiLegCategoryChange('equity:koru', 'equity'),
    { anchorSymbol: 'equity:KORU', anchorError: null },
  );
  assert.deepEqual(
    resolveMultiLegCategoryChange('equity:koru', 'all'),
    { anchorSymbol: 'equity:KORU', anchorError: null },
  );
});

test('本机偏好记忆：保留风控参数与排序筛选，不记页码与临时锚定标的，异常存储零崩溃', () => {
  const data = new Map();
  const storage = {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
  };
  const query = {
    ...DEFAULT_MULTI_LEG_QUERY,
    legCount: 8,
    topology: 'dual_venue',
    capitalUsd: 30_000,
    maxLeverage: 12,
    safetySigma: 4,
    minVolReductionPct: 25,
    sort: 'netRoeDesc',
    anchorSymbol: 'KORU',
    page: 4,
  };
  saveMultiLegPrefs(query, storage);
  const rawSaved = JSON.parse(data.get(FUNDING_ARB_MULTI_LEG_PREFS_KEY));
  assert.equal('anchorSymbol' in rawSaved || 'page' in rawSaved, false);

  const loaded = loadMultiLegPrefs(storage);
  assert.equal(loaded.legCount, 8);
  assert.equal(loaded.topology, 'dual_venue');
  assert.equal(loaded.capitalUsd, 30_000);
  assert.equal(loaded.maxLeverage, 12);
  assert.equal(loaded.safetySigma, 4);
  assert.equal(loaded.minVolReductionPct, 25);
  assert.equal(loaded.sort, 'netRoeDesc');
  assert.equal(loaded.anchorSymbol, '');
  assert.equal(loaded.page, 1);

  // 非法字段自动回退默认
  const bad = parseMultiLegPrefs({
    legCount: 5,
    topology: 'triangle',
    venue: 'hl-staked',
    capitalUsd: -50,
    holdingHours: 12.3,
    sort: 'sqlInjection',
  });
  assert.deepEqual(bad, DEFAULT_MULTI_LEG_QUERY);
  assert.deepEqual(parseMultiLegPrefs([1, 2, 3]), DEFAULT_MULTI_LEG_QUERY);

  data.set(FUNDING_ARB_MULTI_LEG_PREFS_KEY, '{corrupted');
  assert.deepEqual(loadMultiLegPrefs(storage), DEFAULT_MULTI_LEG_QUERY);

  const brokenStorage = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  assert.deepEqual(loadMultiLegPrefs(brokenStorage), DEFAULT_MULTI_LEG_QUERY);
  assert.doesNotThrow(() => saveMultiLegPrefs(query, brokenStorage));
  assert.deepEqual(loadMultiLegPrefs(null), DEFAULT_MULTI_LEG_QUERY);
});

test('4/6/8 腿格式化、四维评分拆解与磨损不完整显式提示（严禁静默当 0）', () => {
  assert.equal(fmtUsd(10_000), '$10,000');
  assert.equal(fmtUsd(42.35, true), '+$42.35');
  assert.equal(fmtUsd(-18.5, true), '-$18.50');
  assert.equal(fmtUsd(null), '—');
  assert.equal(fmtLeverage(4.756), '4.76×');
  assert.equal(fmtLeverage(12.34), '12.3×');
  assert.equal(fmtLeverage(0), '—');
  assert.equal(fmtSigma(3.24), '3.2σ');
  assert.equal(fmtSigma(120), '>99σ');
  assert.equal(fmtCorr(0.842), '+0.84');
  assert.equal(fmtCorr(-0.25), '-0.25');
  assert.equal(fmtScore(81.26), '81.3');
  assert.equal(clampMeterValue(128.4), 100);
  assert.equal(clampMeterValue(-5), 0);
  assert.equal(clampMeterValue(null), 0);
  assert.equal(scoreTone(80), 'ok');
  assert.equal(scoreTone(60), 'accent');
  assert.equal(scoreTone(40), 'warn');
  assert.equal(scoreTone(20), 'err');
  assert.equal(pairRoleTone('dual_positive'), 'ok');
  assert.equal(pairRoleTone('margin_shield'), 'info');
  assert.equal(pairRoleLabel({ role: 'margin_shield', roleLabel: '' }), '保证金护盾');
  assert.equal(multiLegBasisLabel('settled'), '已结算均值');
  assert.equal(multiLegStabilitySourceLabel({ sufficient: true, source: 'settled' }), '已结算');
  assert.equal(multiLegStabilitySourceLabel({ sufficient: false, source: null }), '样本不足');

  assert.equal(
    multiLegTopologyBadge({ legCount: 6, venueCount: 3, topology: 'multi_venue', topologyLabel: '' }),
    '6腿·3所环路',
  );
  assert.equal(
    formatVenueHedgeSummary({
      venueName: 'Binance',
      longLegs: [{ symbol: 'BTC', pairWeightPct: 55 }],
      shortLegs: [{ symbol: 'ETH', pairWeightPct: 45 }],
      volReductionPct: 63.4,
    }),
    'Binance：多 BTC 55% / 空 ETH 45%（减震 63.4%）',
  );

  const score = {
    total: 80.5,
    utilization: 88,
    yield: 82,
    wear: 75,
    stability: 72.5,
    weights: MULTI_LEG_SCORE_WEIGHTS,
  };
  const pillars = buildMultiLegScorePillars(score);
  assert.equal(pillars.length, 4);
  assert.equal(pillars[0].weightPct, 30);
  assert.equal(pillars[0].meterValue, 88);
  assert.equal(formatCompactSubScores(score), '用 88 · 益 82 · 磨 75 · 稳 73');
  assert.match(formatMultiLegScoreBreakdown(score, true), /综合 80\.5 = 资金利用率\(30%\) 88\.0/);
  assert.match(formatMultiLegScoreBreakdown(score, false), /磨损缺项已折价限幅/);

  // 磨损缺项提示：costComplete === false 时必须显式输出缺项原因，不能返回 null
  assert.equal(
    formatWearStatusNote({ costComplete: false, missingCostNote: 'Kraken PF_XBTUSD 缺少公开 Taker 费率', execMode: 'taker' }),
    'Kraken PF_XBTUSD 缺少公开 Taker 费率',
  );
  assert.match(
    formatWearStatusNote({ costComplete: false, missingCostNote: null, execMode: 'taker' }) ?? '',
    /缺少新鲜盘口点差或手续费率/,
  );
  assert.match(
    formatWearStatusNote({ costComplete: true, missingCostNote: null, execMode: 'maker' }) ?? '',
    /Maker 挂单零摩擦参考/,
  );
  assert.equal(
    formatWearStatusNote({ costComplete: true, missingCostNote: null, execMode: 'taker' }),
    null,
  );

  const summary = formatMultiLegCandidateSummary({
    legCount: 4,
    venueCount: 2,
    topology: 'dual_venue',
    topologyLabel: '4腿·双所对冲',
    symbols: ['BTC', 'ETH'],
    utilization: { effectiveSingleSideLeverage: 5.2, worstVenueVolReductionPct: 61.5 },
    yield: { netRoeAnn: null, grossRoeAnn: 0.48 },
    wear: { costComplete: false, missingCostNote: 'Kraken 缺费率', execMode: 'taker', totalWearBps: null, paybackDays: null },
  });
  assert.match(summary, /4腿·双所对冲 \[BTC \+ ETH\][\s\S]*5\.20×[\s\S]*磨损未齐（Kraken 缺费率）/);
});

test('逐对腿原生跨所跳转链接严格复用 fundingArbNativeHref 过滤规则并校验快照陈旧态', () => {
  const basePair = {
    assetKey: 'crypto:BTC',
    symbol: 'BTC',
    category: 'crypto',
    isAnchor: true,
    role: 'primary_carry',
    roleLabel: '主力收息',
    longVenue: 'hyperliquid',
    longVenueName: 'Hyperliquid',
    shortVenue: 'binance',
    shortVenueName: 'Binance',
    longSymbol: 'BTC',
    shortSymbol: 'BTCUSDT',
    longQuoteCurrency: 'USDC',
    shortQuoteCurrency: 'USDT',
    longScaled: false,
    shortScaled: false,
  };

  const krakenPair = {
    ...basePair,
    assetKey: 'crypto:ETH',
    symbol: 'ETH',
    longVenue: 'kraken',
    longVenueName: 'Kraken',
    longSymbol: 'PF_ETHUSD',
    longQuoteCurrency: 'USD',
  };

  const scaledPair = {
    ...basePair,
    assetKey: 'crypto:PEPE',
    symbol: 'PEPE',
    longVenue: 'bybit',
    longSymbol: 'PEPEUSDT',
    longQuoteCurrency: 'USDT',
    longScaled: true,
  };

  const equityPair = {
    ...basePair,
    assetKey: 'equity:AAPL',
    symbol: 'AAPL',
    category: 'equity',
    longVenue: 'variational',
    longVenueName: 'Variational',
    shortVenue: 'rh-lighter',
    shortVenueName: 'rh-Lighter',
    longSymbol: 'AAPL',
    shortSymbol: 'AAPL',
    longQuoteCurrency: 'USDC',
    shortQuoteCurrency: 'USDG',
  };

  assert.equal(multiLegPairNativeHref(basePair, true), '#/native-spread/BTCUSDT/hyperliquid/binance');
  assert.equal(multiLegPairNativeHref(basePair, false), null);
  assert.equal(multiLegPairNativeHref(krakenPair, true), null);
  assert.equal(multiLegPairNativeHref(scaledPair, true), null);
  assert.equal(multiLegPairNativeHref(equityPair, true), '#/native-spread/AAPLUSDT/variational/rh-lighter');

  const links = buildMultiLegNativeLinks([basePair, krakenPair, equityPair], true);
  assert.equal(links.supportedCount, 2);
  assert.equal(links.allSupported, false);
  assert.deepEqual(
    links.entries.map(e => e.href),
    ['#/native-spread/BTCUSDT/hyperliquid/binance', null, '#/native-spread/AAPLUSDT/variational/rh-lighter'],
  );

  // 快照时效与离线/失败陈旧判定
  const now = 1_700_000_100_000;
  assert.equal(isMultiLegViewStale({ capturedAt: now - 10_000 }, now), false);
  assert.equal(isMultiLegViewStale({ capturedAt: now - 95_000 }, now), true);
  assert.equal(isMultiLegViewStale({ capturedAt: now + 8_000 }, now), true);
  assert.equal(isMultiLegViewStale({ capturedAt: now - 5_000 }, now, { status: 'offline' }), true);
  assert.equal(isMultiLegViewStale({ capturedAt: now - 5_000 }, now, { hasError: true }), true);
  assert.equal(isMultiLegViewStale({ capturedAt: now - 5_000 }, now, { resuming: true }), true);
});
