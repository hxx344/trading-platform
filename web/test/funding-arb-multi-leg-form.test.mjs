// 原生跨所 4/6/8 腿资金费率套利求解器无 DOM 表单转换、参数校验、偏好记忆、四维评分拆解、磨损不完整提示与原生跳转链接单元测试。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MULTI_LEG_QUERY,
  MULTI_LEG_SCORE_WEIGHTS,
  parseMultiLegSearchParams,
} from '../../src/funding-arb/multi-leg-types.ts';
import {
  adlRiskLabel,
  adlRiskTone,
  applyMultiLegPreset,
  assetTierLabel,
  buildFundingArbMultiLegPath,
  buildMultiLegNativeLinks,
  buildMultiLegScorePillars,
  clampMeterValue,
  CURATED_MULTI_LEG_QUERY,
  draftFromMultiLegQuery,
  fmtCompactUsd,
  fmtCorr,
  fmtLeverage,
  fmtScore,
  fmtSigma,
  fmtUsd,
  formatCompactSubScores,
  formatCrossExComparison,
  formatMultiLegCandidateSummary,
  formatMultiLegScoreBreakdown,
  formatQualitySummary,
  formatVenueHedgeSummary,
  formatWearStatusNote,
  FUNDING_ARB_MULTI_LEG_LEGACY_PREFS_KEY,
  FUNDING_ARB_MULTI_LEG_PREFS_KEY,
  isCuratedMultiLegPreset,
  isMultiLegAutoRefreshPaused,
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
  reconcileMultiLegIncomingSnapshot,
  requestMultiLegManualRefresh,
  resolveMultiLegCategoryChange,
  resolveMultiLegDisplayView,
  saveMultiLegPrefs,
  scoreTone,
  toggleMultiLegExpandedRow,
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
    screen: 'qualified',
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
    assert.equal(roundTripCustom.value.screen, 'qualified');
    assert.equal(roundTripCustom.value.page, 2);
  }

  // 合成现货场所（hl-spot / hl-staked）不得出现在多腿原生永续场所下拉并自动回落 all
  assert.equal(MULTI_LEG_NATIVE_VENUES.some(v => v.id === 'hl-spot' || v.id === 'hl-staked'), false);
  const spotFallbackUrl = buildFundingArbMultiLegPath({ venue: 'hl-spot' });
  assert.equal(new URL(`http://127.0.0.1${spotFallbackUrl}`).searchParams.get('venue'), null);
  assert.equal(parseMultiLegPrefs({ screen: 'positive' }).screen, 'positive');
  assert.equal(parseMultiLegPrefs({ screen: 'legacy' }).screen, 'all');
  assert.equal(parseMultiLegPrefs({}).screen, 'all');

  // 新增 capacityDesc 排序键前后端同源往返
  const capSortUrl = buildFundingArbMultiLegPath({ sort: 'capacityDesc' });
  const parsedCapSort = parseMultiLegSearchParams(new URL(`http://127.0.0.1${capSortUrl}`).searchParams, { rejectUnknownKeys: true });
  assert.equal(parsedCapSort.ok, true);
  if (parsedCapSort.ok) {
    assert.equal(parsedCapSort.value.sort, 'capacityDesc');
  }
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

test('本机偏好记忆：保留风控参数与排序筛选，记住有效锚定标的且回到第一页，异常存储零崩溃', () => {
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
  assert.equal('page' in rawSaved, false);
  assert.equal(rawSaved.anchorSymbol, 'KORU');

  const loaded = loadMultiLegPrefs(storage);
  assert.equal(loaded.legCount, 8);
  assert.equal(loaded.topology, 'dual_venue');
  assert.equal(loaded.capitalUsd, 30_000);
  assert.equal(loaded.maxLeverage, 12);
  assert.equal(loaded.safetySigma, 4);
  assert.equal(loaded.minVolReductionPct, 25);
  assert.equal(loaded.sort, 'netRoeDesc');
  assert.equal(loaded.anchorSymbol, 'KORU');
  assert.equal(parseMultiLegPrefs({ category: 'equity', anchorSymbol: ' equity:koru ' }).anchorSymbol, 'equity:KORU');
  for (const anchorSymbol of ['crypto:BTC', '???', 123, ['KORU']]) {
    assert.equal(parseMultiLegPrefs({ category: 'equity', anchorSymbol }).anchorSymbol, '');
  }
  saveMultiLegPrefs({ ...loaded, anchorSymbol: '' }, storage);
  assert.equal(loadMultiLegPrefs(storage).anchorSymbol, '');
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
  assert.deepEqual(parseMultiLegPrefs([1, 2, 3]), CURATED_MULTI_LEG_QUERY);

  data.set(FUNDING_ARB_MULTI_LEG_PREFS_KEY, '{corrupted');
  assert.deepEqual(loadMultiLegPrefs(storage), CURATED_MULTI_LEG_QUERY);

  const brokenStorage = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  assert.deepEqual(loadMultiLegPrefs(brokenStorage), CURATED_MULTI_LEG_QUERY);
  assert.doesNotThrow(() => saveMultiLegPrefs(query, brokenStorage));
  assert.deepEqual(loadMultiLegPrefs(null), CURATED_MULTI_LEG_QUERY);
});

test('多腿精选预设往返校验、全市场切换与 v1->v2 迁移保留风控参数', () => {
  assert.equal(isCuratedMultiLegPreset(CURATED_MULTI_LEG_QUERY), true);
  assert.equal(isCuratedMultiLegPreset(DEFAULT_MULTI_LEG_QUERY), false);
  const curatedUrl = buildFundingArbMultiLegPath(CURATED_MULTI_LEG_QUERY);
  const parsed = parseMultiLegSearchParams(new URL(`http://127.0.0.1${curatedUrl}`).searchParams, { rejectUnknownKeys: true });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.value.excludeVenues, ['kraken']);
    assert.equal(parsed.value.minFdvUsd, 1_000_000_000);
    assert.equal(parsed.value.maxRank, 100);
    assert.equal(parsed.value.minLegVolume24hUsd, 5_000_000);
    assert.equal(parsed.value.minLegOiUsd, 5_000_000);
    assert.equal(parsed.value.allowUnsupportedOiByVolume, true);
    assert.equal(parsed.value.maxPairStdAnnPct, 10);
  }
  const allMode = applyMultiLegPreset({ ...CURATED_MULTI_LEG_QUERY, capitalUsd: 50_000 }, 'all');
  assert.equal(isCuratedMultiLegPreset(allMode), false);
  assert.equal(allMode.capitalUsd, 50_000);
  assert.equal(allMode.minFdvUsd, undefined);

  const legacyData = new Map([[FUNDING_ARB_MULTI_LEG_LEGACY_PREFS_KEY, JSON.stringify({ capitalUsd: 40_000, maxLeverage: 8, venue: 'kraken' })]]);
  const legacyStorage = { getItem: k => legacyData.get(k) ?? null, setItem: (k, v) => legacyData.set(k, v) };
  const migrated = loadMultiLegPrefs(legacyStorage);
  assert.equal(isCuratedMultiLegPreset(migrated), true);
  assert.equal(migrated.capitalUsd, 40_000);
  assert.equal(migrated.maxLeverage, 8);
  assert.equal(migrated.venue, 'all');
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
    total: 83.2,
    capacity: 94,
    utilization: 88,
    yield: 82,
    wear: 75,
    stability: 72.5,
    weights: MULTI_LEG_SCORE_WEIGHTS,
  };
  const pillars = buildMultiLegScorePillars(score);
  assert.equal(pillars.length, 5);
  assert.equal(pillars[0].key, 'capacity');
  assert.equal(pillars[0].weightPct, 25);
  assert.equal(pillars[0].meterValue, 94);
  assert.equal(pillars[1].key, 'utilization');
  assert.equal(pillars[1].weightPct, 25);
  assert.equal(pillars[2].key, 'stability');
  assert.equal(pillars[2].weightPct, 22);
  assert.equal(pillars[3].key, 'yield');
  assert.equal(pillars[3].weightPct, 16);
  assert.equal(pillars[4].key, 'wear');
  assert.equal(pillars[4].weightPct, 12);
  assert.equal(formatCompactSubScores(score), '容 94 · 用 88 · 稳 73 · 益 82 · 磨 75');
  assert.match(formatMultiLegScoreBreakdown(score, true, false), /综合 83\.2 = 大容量与抗ADL\(25%\) 94\.0 \+ 资金利用率\(25%\) 88\.0/);
  assert.match(formatMultiLegScoreBreakdown(score, true, true), /低于 CrossEx 利用率已封顶后置/);
  assert.match(formatMultiLegScoreBreakdown(score, false, true), /磨损缺项已折价限幅/);

  // 紧凑美元、ADL 风险徽章与 CrossEx 对比文案辅助函数
  assert.equal(fmtCompactUsd(1_850_000_000_000), '$1.85T');
  assert.equal(fmtCompactUsd(350_000_000_000), '$350B');
  assert.equal(fmtCompactUsd(82_500_000), '$82.5M');
  assert.equal(fmtCompactUsd(null), '—');
  assert.equal(adlRiskLabel('low'), '低ADL');
  assert.equal(adlRiskLabel('high'), '高ADL');
  assert.equal(adlRiskTone('low'), 'ok');
  assert.equal(adlRiskTone('high'), 'err');
  assert.equal(assetTierLabel('bluechip'), '蓝筹高容');
  assert.deepEqual(
    formatCrossExComparison({
      effectiveSingleSideLeverage: 5.49,
      crossExMode: 'full',
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 1.28,
      belowCrossEx: false,
    }),
    { text: 'vs CrossEx 4.30× (1.28×)', tone: 'ok' },
  );
  assert.deepEqual(
    formatCrossExComparison({
      effectiveSingleSideLeverage: 1.52,
      crossExMode: 'full',
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 0.35,
      belowCrossEx: true,
    }),
    { text: '低于 CrossEx 4.30×', tone: 'warn' },
  );
  assert.deepEqual(
    formatCrossExComparison({
      effectiveSingleSideLeverage: 2.8,
      crossExMode: 'none',
      crossExEffectiveLeverage: null,
      vsCrossExRatio: null,
      belowCrossEx: false,
    }),
    { text: 'CrossEx 未覆盖双腿', tone: 'muted' },
  );
  // 部分覆盖且比值 < 1 或处于 L210 滞回带内（< 1.0x 但未触发 belowCrossEx）时不得误标绿色 ok，并显式注明部分覆盖
  assert.deepEqual(
    formatCrossExComparison({
      effectiveSingleSideLeverage: 1.8,
      crossExMode: 'partial',
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 0.42,
      belowCrossEx: false,
    }),
    { text: 'vs CrossEx 4.30× (0.42×·部分覆盖)', tone: 'muted' },
  );
  assert.deepEqual(
    formatCrossExComparison({
      effectiveSingleSideLeverage: 4.18,
      crossExMode: 'full',
      crossExEffectiveLeverage: 4.3,
      vsCrossExRatio: 0.97,
      belowCrossEx: false,
    }),
    { text: 'vs CrossEx 4.30× (0.97×)', tone: 'muted' },
  );
  assert.equal(
    formatQualitySummary({
      assetTier: 'bluechip',
      minFdvUsd: 350_000_000_000,
      bottleneckOiUsd: 2_800_000_000,
      minAssetTotalOiUsd: 11_000_000_000,
      antiAdlScore: 93.2,
    }),
    '短板FDV $350B · 短板OI $2.8B · 抗ADL 93',
  );
  assert.equal(
    formatQualitySummary({ minFdvUsd: 350e9, bottleneckOiUsd: null, minAssetTotalOiUsd: 11e9, antiAdlScore: 90 }),
    '短板FDV $350B · 全网OI最低 $11.0B · 抗ADL 90',
  );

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
    utilization: { effectiveSingleSideLeverage: 5.2, crossExEffectiveLeverage: 4.3, worstVenueVolReductionPct: 61.5 },
    yield: { netRoeAnn: null, grossRoeAnn: 0.48 },
    wear: { costComplete: false, missingCostNote: 'Kraken 缺费率', execMode: 'taker', totalWearBps: null, paybackDays: null },
  });
  assert.match(summary, /4腿·双所对冲 \[BTC \+ ETH\][\s\S]*5\.20×（CrossEx 4\.30×）[\s\S]*磨损未齐（Kraken 缺费率）/);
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

test('展开详情快照冻结与刷新状态机：屏蔽后台轮询冲刷、支持手动刷新原地更新与失败恢复、路径切换防串缓存及 401/403 立即撤销', () => {
  const pathA = buildFundingArbMultiLegPath({ capitalUsd: 10_000, anchorSymbol: 'ETH' });
  const pathB = buildFundingArbMultiLegPath({ capitalUsd: 20_000, anchorSymbol: 'ETH' });
  const pathEquity = buildFundingArbMultiLegPath({ category: 'equity' });

  const makeMockView = (ids, tag = 'v0') => ({
    generatedAt: 1_700_000_000_000,
    capturedAt: 1_700_000_000_000,
    tag,
    rows: ids.map(id => ({ id })),
  });

  const view0 = makeMockView(['row-eth-8leg', 'row-btc-4leg'], 'v0');
  const view1Churn = makeMockView(['row-sol-4leg'], 'v1-churn'); // 自动刷新后原 row-eth-8leg 掉出当页

  // 1) 初始未展开：不暂停自动刷新
  let expandedIds = new Set();
  let pinned = null;
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathA), false);

  // 2) 点击展开 row-eth-8leg：立即锁定 view0 并暂停自动轮询
  ({ expandedIds, pinned } = toggleMultiLegExpandedRow({
    id: 'row-eth-8leg',
    expandedIds,
    pinned,
    currentPath: pathA,
    displayView: view0,
    liveData: view0,
    liveReceivedAt: 1000,
    liveError: null,
  }));
  assert.deepEqual([...expandedIds], ['row-eth-8leg']);
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathA), true);

  // 3) 在途后台轮询晚到（view1Churn 不含 row-eth-8leg）：展示视图与展开态纹丝不动
  const afterInflight = reconcileMultiLegIncomingSnapshot({
    expandedIds,
    pinned,
    currentPath: pathA,
    liveData: view1Churn,
    liveReceivedAt: 1200,
    liveStatus: 'ready',
    liveError: null,
    clearableError: false,
  });
  assert.equal(afterInflight.expandedIds, expandedIds);
  assert.equal(afterInflight.pinned, pinned);
  assert.equal(
    resolveMultiLegDisplayView({
      pinned,
      currentPath: pathA,
      liveData: view1Churn,
      liveReceivedAt: 1200,
      lastView: view1Churn,
      clearableError: false,
    }),
    view0,
  );

  // 4) 用户主动点击「刷新求解」，但本次手动刷新网络报错：保留原展开快照并恢复暂停态，不被后续轮询刷掉
  pinned = requestMultiLegManualRefresh(pinned, pathA, view1Churn, 1200, null);
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathA), false);
  const netErr = new Error('HTTP 502');
  ({ expandedIds, pinned } = reconcileMultiLegIncomingSnapshot({
    expandedIds,
    pinned,
    currentPath: pathA,
    liveData: view1Churn,
    liveReceivedAt: 1200,
    liveStatus: 'error',
    liveError: netErr,
    clearableError: false,
  }));
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathA), true);
  assert.equal(pinned.view, view0);

  // 5) 用户再次点击「刷新求解」并成功返回包含 row-eth-8leg 的新快照 view2：原地更新为 view2 且继续保持展开与暂停
  pinned = requestMultiLegManualRefresh(pinned, pathA, view1Churn, 1200, netErr);
  const view2Updated = makeMockView(['row-eth-8leg', 'row-sol-4leg'], 'v2-updated');
  assert.equal(
    resolveMultiLegDisplayView({
      pinned,
      currentPath: pathA,
      liveData: view2Updated,
      liveReceivedAt: 2000,
      lastView: view2Updated,
      clearableError: false,
    }),
    view2Updated,
  );
  ({ expandedIds, pinned } = reconcileMultiLegIncomingSnapshot({
    expandedIds,
    pinned,
    currentPath: pathA,
    liveData: view2Updated,
    liveReceivedAt: 2000,
    liveStatus: 'ready',
    liveError: null,
    clearableError: false,
  }));
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathA), true);
  assert.equal(pinned.view, view2Updated);
  assert.deepEqual([...expandedIds], ['row-eth-8leg']);

  // 6) 用户切换本金参数至 pathB（加载中 liveData=null）：此时展开另一行不会把旧路径快照伪标为 pathB 冻结态
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathB), false);
  const midSwitch = toggleMultiLegExpandedRow({
    id: 'row-sol-4leg',
    expandedIds,
    pinned,
    currentPath: pathB,
    displayView: view2Updated,
    liveData: null,
    liveReceivedAt: null,
    liveError: null,
  });
  assert.equal(isMultiLegAutoRefreshPaused(midSwitch.pinned, pathB), false);
  expandedIds = midSwitch.expandedIds;
  pinned = midSwitch.pinned;

  // pathB 返回新结果（仅 row-eth-8leg 仍存在）：自动清理不存在的 row-sol-4leg 并锁定 pathB 新快照
  const viewB = makeMockView(['row-eth-8leg'], 'vB-20k');
  ({ expandedIds, pinned } = reconcileMultiLegIncomingSnapshot({
    expandedIds,
    pinned,
    currentPath: pathB,
    liveData: viewB,
    liveReceivedAt: 3000,
    liveStatus: 'ready',
    liveError: null,
    clearableError: false,
  }));
  assert.deepEqual([...expandedIds], ['row-eth-8leg']);
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathB), true);
  assert.equal(pinned.view, viewB);

  // 7) 切换到完全不含该行的类别 pathEquity：新结果到达后自动清空展开集并恢复自动轮询
  const viewEq = makeMockView(['row-koru-aapl'], 'v-equity');
  ({ expandedIds, pinned } = reconcileMultiLegIncomingSnapshot({
    expandedIds,
    pinned,
    currentPath: pathEquity,
    liveData: viewEq,
    liveReceivedAt: 4000,
    liveStatus: 'ready',
    liveError: null,
    clearableError: false,
  }));
  assert.equal(expandedIds.size, 0);
  assert.equal(pinned, null);
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathEquity), false);

  // 8) 展开后若遭遇 401/403/404/423 鉴权/停用拒绝（clearableError=true）：立即撤销冻结快照与展开状态
  ({ expandedIds, pinned } = toggleMultiLegExpandedRow({
    id: 'row-koru-aapl',
    expandedIds,
    pinned,
    currentPath: pathEquity,
    displayView: viewEq,
    liveData: viewEq,
    liveReceivedAt: 4000,
    liveError: null,
  }));
  assert.equal(isMultiLegAutoRefreshPaused(pinned, pathEquity), true);
  ({ expandedIds, pinned } = reconcileMultiLegIncomingSnapshot({
    expandedIds,
    pinned,
    currentPath: pathEquity,
    liveData: null,
    liveReceivedAt: 4500,
    liveStatus: 'error',
    liveError: new Error('401'),
    clearableError: true,
  }));
  assert.equal(expandedIds.size, 0);
  assert.equal(pinned, null);
  assert.equal(
    resolveMultiLegDisplayView({
      pinned,
      currentPath: pathEquity,
      liveData: null,
      liveReceivedAt: 4500,
      lastView: viewEq,
      clearableError: true,
    }),
    null,
  );
});
