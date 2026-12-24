// Bitget 50× 跨所四腿纯函数单元测试（无 DOM 依赖）。
// 覆盖：1:1 契约字段、两步派息条款确认与 SHA-256 哈希一致、preview→execute 参数绑定、OKX source/override 键名、
// -5% 滞后缓冲、L205 外部仓过滤、负 Maker 返佣与动态扫描后端全部 BitgetKoruError 错误码覆盖。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  accountExternalPositionCount,
  accountKoruTotalShares,
  accountMaxContractNotionalUsd,
  buildConfirmTermsPayload,
  buildExecutePayload,
  buildSaveTermsPayload,
  computeDividendTermsHash,
  configToDraft,
  DEFAULT_FEES,
  DEFAULT_SWEET_SPOT_CAPS,
  DIRECTION_GUARD_BANNER,
  dividendTermsGateStatus,
  executionPolicy,
  executionSummary,
  externalPositionsForVenue,
  formatBitgetKoruErrorHint,
  isConfigDraftDirty,
  isDividendTermsContentChanged,
  lagGuardView,
  legBookAgeMs,
  legTopTier,
  normalizeFundingTrap,
  parseConfigDraft,
  parseUtc8TimestampStrict,
  previewContextKey,
  previewMismatch,
  REFUSAL_HINTS,
  routeDirty,
  tradingAccountText,
  tradingImportPayload,
  validateBinanceAccountInput,
  validateBitgetAccountInput,
  validateCloseInput,
  validateConfigPayload,
  validateHandoffInput,
  validateOkxAddInput,
  validateOkxUpdateInput,
  validateOpenInput,
  validateRepairInput,
} from '../src/exdiv-arb/bitget-koru-form.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function makeTerms(overrides = {}) {
  const base = {
    confirmed: true,
    inSettlementQueue: true,
    snapshotTimeUtc8: '2026-12-29 05:00',
    basis: 'announced',
    expectedDividendPct: 2.8,
    reduceOnlyWindowStartUtc8: '',
    reduceOnlyWindowEndUtc8: '',
    termsRevision: 1,
    confirmedAt: 1_766_900_000_000,
    confirmedTermsHash: null,
    ...overrides,
  };
  if (base.confirmed && base.confirmedTermsHash === null) {
    base.confirmedTermsHash = computeDividendTermsHash(base);
  }
  return base;
}

function makeConfig(overrides = {}) {
  return {
    revision: 3,
    updatedAt: 1_766_900_000_000,
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    lagDropPct: 5.0,
    minBitgetLagBufferPct: 7.5,
    poolFaultPolicy: 'pause_all',
    totalCapitalUsd: 60_000,
    defaultSliceUsd: 5_000,
    maxSlippageBps: 25,
    maxChaseAttempts: 3,
    chaseWaitMs: 1_500,
    sliceIntervalSec: 1,
    maxSpreadBps: 80,
    maxBookAgeMs: 10_000,
    fees: { ...DEFAULT_FEES },
    caps: { ...DEFAULT_SWEET_SPOT_CAPS },
    dividendTerms: makeTerms(),
    fundingTrapThresholdBps: 25,
    warnCounterDivergencePct: 10,
    ...overrides,
  };
}

function makeLeg(overrides = {}) {
  return {
    venue: 'bitget',
    symbol: 'KORUUSDT',
    venueSymbol: 'KORUUSDT',
    bids: [{ price: '49.80', size: '1000' }],
    asks: [{ price: '49.82', size: '1000' }],
    bestBid: '49.80',
    bestAsk: '49.82',
    mid: '49.81',
    spreadBps: 4.0,
    markPrice: '49.81',
    indexPrice: '49.85',
    fundingRate: 0.0002,
    fundingIntervalHours: 8,
    nextFundingTime: 1_766_908_800_000,
    spec: null,
    tiers: [{ maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 75, imr: 1 / 75, mmr: 0.00667 }],
    tierSource: 'fallback',
    bookSourceTs: 1_766_900_000_000,
    bookReceivedAt: 1_766_900_000_120,
    effectiveBookAt: 1_766_899_999_950,
    error: null,
    ...overrides,
  };
}

test('方向硬约束文案明确禁止在 Bitget 做空 KORU', () => {
  assert.match(DIRECTION_GUARD_BANNER, /多 KORUUSDT/);
  assert.match(DIRECTION_GUARD_BANNER, /严禁在 Bitget 做空 KORUUSDT/);
});

test('computeDividendTermsHash 与后端 node:crypto SHA-256 逐位一致', () => {
  const terms = makeTerms({ expectedDividendPct: 2.81234, reduceOnlyWindowStartUtc8: '2026-12-29 04:30', reduceOnlyWindowEndUtc8: '2026-12-29 06:00' });
  const expected = createHash('sha256').update(JSON.stringify({
    inSettlementQueue: true,
    snapshotTimeUtc8: '2026-12-29 05:00',
    basis: 'announced',
    expectedDividendPct: Math.round(2.81234 * 10_000) / 10_000,
    reduceOnlyWindowStartUtc8: '2026-12-29 04:30',
    reduceOnlyWindowEndUtc8: '2026-12-29 06:00',
  })).digest('hex').slice(0, 16);
  assert.equal(computeDividendTermsHash(terms), expected);
});

test('两步派息条款门禁：字段 1:1 对齐、risk.reduceOnlyWindowActive、先保存 confirmed:false 再携带 expectedTermsHash 确认', () => {
  const cfg = makeConfig();
  const confirmed = dividendTermsGateStatus(cfg.dividendTerms, null, false, cfg.updatedAt);
  assert.equal(confirmed.code, 'confirmed');
  assert.equal(confirmed.canOpen, true);

  const draft = configToDraft(cfg);
  assert.equal(isConfigDraftDirty(draft, cfg), false);
  assert.equal('inSettlementQueue' in draft.dividendTerms, true);
  assert.equal('snapshotTimeUtc8' in draft.dividendTerms, true);
  assert.equal('expectedDividendPct' in draft.dividendTerms, true);
  assert.equal('reduceOnlyWindowStartUtc8' in draft.dividendTerms, true);
  assert.equal('reduceOnlyWindowEndUtc8' in draft.dividendTerms, true);
  assert.equal('inQueue' in draft.dividendTerms, false);
  assert.equal('reduceOnlyWindowActive' in draft.dividendTerms, false);

  // 编辑快照时间 -> 须先保存
  const editedTerms = { ...draft.dividendTerms, snapshotTimeUtc8: '2026-12-29 09:00' };
  assert.equal(isDividendTermsContentChanged(editedTerms, cfg.dividendTerms), true);
  const reconfirm = dividendTermsGateStatus(cfg.dividendTerms, editedTerms, false);
  assert.equal(reconfirm.code, 'reconfirm_needed');
  assert.equal(reconfirm.canOpen, false);
  assert.match(reconfirm.detail, /保存条款/);

  // 第 1 步保存 payload 强制 confirmed: false + expectedRevision
  const step1 = buildSaveTermsPayload('req-step-1', cfg.revision, editedTerms);
  assert.ok('payload' in step1);
  assert.equal(step1.payload.expectedRevision, 3);
  assert.equal(step1.payload.dividendTerms.confirmed, false);
  assert.equal(step1.payload.dividendTerms.snapshotTimeUtc8, '2026-12-29 09:00');
  assert.equal(step1.payload.dividendTerms.inSettlementQueue, true);

  // 第 2 步确认 payload 携带 expectedRevision、不变条款、confirmed: true 与 expectedTermsHash
  const savedUnconfirmed = makeTerms({ snapshotTimeUtc8: '2026-12-29 09:00', confirmed: false, confirmedAt: null, confirmedTermsHash: null, termsRevision: 2 });
  const step2 = buildConfirmTermsPayload('req-step-2', 4, savedUnconfirmed, cfg.updatedAt);
  assert.ok('payload' in step2);
  assert.equal(step2.payload.expectedRevision, 4);
  assert.equal(step2.payload.dividendTerms.confirmed, true);
  assert.equal(step2.payload.dividendTerms.expectedTermsHash, computeDividendTermsHash(savedUnconfirmed));
  assert.equal(step2.payload.dividendTerms.expectedTermsHash, step2.expectedTermsHash);

  // 只减窗口来自 risk.reduceOnlyWindowActive
  const reduceOnly = dividendTermsGateStatus(cfg.dividendTerms, draft.dividendTerms, true);
  assert.equal(reduceOnly.code, 'reduce_only_window');
  assert.equal(reduceOnly.canOpen, false);
  assert.equal(reduceOnly.tone, 'danger');
});

test('派息快照到期需重新填写并确认，不允许沿用过期或已变化的条款', () => {
  const terms = makeTerms();
  const expiry = Date.parse('2026-12-29T05:00:00+08:00');
  assert.equal(dividendTermsGateStatus(terms, null, false, expiry - 1).canOpen, true);
  assert.equal(dividendTermsGateStatus(terms, null, false, expiry).code, 'expired');
  assert.equal(dividendTermsGateStatus(terms, null, false, expiry + 1).canOpen, false);
  assert.equal(dividendTermsGateStatus({ ...terms, expectedDividendPct: 3 }, null, false, expiry - 1).canOpen, false);
  assert.match(buildConfirmTermsPayload('req-expired', 1, terms, expiry).error, /快照已失效/);
  assert.equal(parseUtc8TimestampStrict('2026-12-29T24:00:00+08:00'), null);
  assert.equal(parseUtc8TimestampStrict('2026-12-29T05:00:00+08:00'), expiry);
  const bad = { ...configToDraft(makeConfig()).dividendTerms, snapshotTimeUtc8: '2026-02-31 05:00' };
  assert.match(buildSaveTermsPayload('req-invalid', 1, bad).error, /快照时间格式无效/);
});

test('单户下修归属须选定账户和确认，不向引擎传递额外认领数量', () => {
  const form = { mode: 'sync_remote', targetAccountId: 'bn-1', confirmed: true, note: '已核对' };
  assert.match(validateHandoffInput({ ...form, targetAccountId: ' ' }).error, /选择一个/);
  assert.match(validateHandoffInput({ ...form, confirmed: false }).error, /勾选/);
  assert.deepEqual(validateHandoffInput(form).payload, {
    mode: 'sync_remote', accountId: 'bn-1', confirmed: true, note: '已核对',
  });
});

test('拒绝预览错户、错误增仓、单批超额或空计划，绑定配置、持仓和任务', () => {
  const leg = { venue: 'okx', accountId: 'okx-a', reduceOnly: true };
  const preview = { action: 'rebalance', ok: true, blockers: [], legs: [leg] };
  const params = { accountId: 'okx-a' };
  assert.equal(previewMismatch('rebalance', params, preview), null);
  assert.match(previewMismatch('rebalance', params, { ...preview, legs: [] }), /没有可执行/);
  assert.match(previewMismatch('rebalance', params, { ...preview, legs: [{ ...leg, reduceOnly: false }] }), /只减/);
  assert.match(previewMismatch('rebalance', { accountId: 'okx-b' }, preview), /账户/);
  const open = { ...preview, action: 'open', sliceUsd: 5000, legs: [{ ...leg, reduceOnly: false }] };
  assert.match(previewMismatch('open', { counterVenue: 'binance' }, open), /对手所/);
  assert.match(previewMismatch('open', { counterVenue: 'okx', sliceUsd: 2000 }, open), /单批/);
  const state = {
    config: makeConfig(), accounts: { bitget: {}, binance: {}, okx: [{ accountId: 'okx-a' }] },
    activeJob: null, recentJobs: [], updatedAt: 1,
  };
  const key = previewContextKey(state);
  assert.equal(previewContextKey({ ...state, updatedAt: 2 }), key);
  assert.notEqual(previewContextKey({ ...state, config: makeConfig({ revision: 4 }) }), key);
  assert.notEqual(previewContextKey({ ...state, activeJob: { id: 'job-1' } }), key);
  assert.notEqual(previewContextKey({ ...state, accounts: {
    ...state.accounts, bitget: { ownedQtyBySymbol: { KORUUSDT: '99' } },
  } }), key);
});

test('旧配置默认 Binance 挂单，角色及偏离参数须保存并撤下旧预览，OKX 不改道', () => {
  const config = makeConfig();
  const draft = configToDraft(config);
  assert.equal(draft.makerVenue, 'binance');
  assert.equal(draft.maxDeviationUsd, '5000');
  assert.equal(draft.resumeDeviationUsd, '2000');
  assert.deepEqual(executionPolicy(config), { counterVenue: 'binance', makerVenue: 'binance', maxDeviationUsd: 5000, resumeDeviationUsd: 2000 });
  assert.deepEqual(executionPolicy(makeConfig({ counterVenue: 'okx' })), {});
  const state = { config, accounts: { bitget: {}, binance: {}, okx: [] }, recentJobs: [] };
  for (const [key, value] of [['makerVenue', 'bitget'], ['maxDeviationUsd', '6000'], ['resumeDeviationUsd', '0']]) {
    const change = { ...draft, [key]: value };
    assert.equal(isConfigDraftDirty(change, config), true);
    assert.equal(routeDirty(change, config), true);
    const { payload } = parseConfigDraft(change, { includeDividendTerms: false });
    assert.equal(payload[key], key === 'makerVenue' ? value : Number(value));
    assert.notEqual(previewContextKey(state), previewContextKey({ ...state, config: { ...config, ...payload } }));
  }
  for (const bad of [{ makerVenue: 'okx' }, { maxDeviationUsd: '2000' }, { maxDeviationUsd: '0' },
    { resumeDeviationUsd: '5001' }, { resumeDeviationUsd: '-1' }, { resumeDeviationUsd: '' }, { maxDeviationUsd: 'Infinity' }]) {
    assert.ok('error' in parseConfigDraft({ ...draft, ...bad }));
  }
  assert.equal(parseConfigDraft({ ...draft, counterVenue: 'okx' }).payload.counterVenue, 'okx');
  assert.equal(routeDirty({ ...draft, dividendTerms: { ...draft.dividendTerms, confirmed: false } }, config), false);
});

test('双向开平只接受同合约等股数反向 MARKET 配对，单户与原路径单独提示', () => {
  for (const makerVenue of ['binance', 'bitget']) for (const action of ['open', 'close']) {
    const config = makeConfig({ makerVenue, maxDeviationUsd: 4000, resumeDeviationUsd: 0 });
    const close = action === 'close';
    const params = close ? { fullClose: true } : { counterVenue: 'binance' };
    const parallel = { makerVenue, maxDeviationUsd: 4000, resumeDeviationUsd: 0, effectiveLimitUsd: 3000, koru: { total: 4 }, hynix: { total: 3 } };
    const legs = ['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'].flatMap(symbol => ['binance', 'bitget'].map(venue => ({
      venue, symbol, shares: '3', reduceOnly: close, orderType: venue === makerVenue ? 'post_only' : 'market',
      side: ((symbol === 'KORUUSDT') === (venue === 'bitget')) !== close ? 'buy' : 'sell',
    })));
    const preview = { action, legs, parallel, ok: true, blockers: [] };
    assert.equal(previewMismatch(action, params, preview, config), null);
    assert.match(executionSummary(preview), /市价无成交限价.*KORU 4 批.*海力士 3 批.*恢复阈值 \$0/);
    assert.match(previewMismatch(action, params, { ...preview, parallel: undefined }, config), /缺少/);
    assert.match(previewMismatch(action, params, preview, { ...config, resumeDeviationUsd: 20 }), /阈值/);
    for (const bad of [{ orderType: 'ioc' }, { shares: '4' }, { side: legs[1].side }]) {
      assert.match(previewMismatch(action, params, { ...preview, legs: [{ ...legs[0], ...bad }, ...legs.slice(1)] }, config), /等股数/);
    }
  }
  assert.match(executionSummary({ action: 'close', legs: [{ orderType: 'post_only' }] }), /沿用原分批流程/);
  assert.equal(executionSummary({ action: 'repair' }), '');
});

test('parseUtc8TimestampStrict 与配置校验严守下限、滚月防护与负 Maker 返佣', () => {
  assert.equal(parseUtc8TimestampStrict('2026-02-31 05:00'), null);
  assert.equal(parseUtc8TimestampStrict('2026-12-29 25:00'), null);
  assert.ok(parseUtc8TimestampStrict('2026-12-29 05:00') !== null);

  const cfg = makeConfig();
  assert.equal(validateConfigPayload(cfg), null);
  assert.match(validateConfigPayload({ ...cfg, lagDropPct: 4.9 }) ?? '', /不得低于 5\.0%/);
  assert.match(validateConfigPayload({ ...cfg, minBitgetLagBufferPct: 5.9 }) ?? '', /不得低于 6\.0%/);
  assert.match(validateConfigPayload({ ...cfg, minBitgetLagBufferPct: 6.0, lagDropPct: 6.0 }) ?? '', /必须大于冲击跌幅/);

  const draft = configToDraft(cfg);
  assert.ok('error' in parseConfigDraft({ ...draft, sliceIntervalSec: '0.01' }));
  assert.ok('payload' in parseConfigDraft({ ...draft, sliceIntervalSec: '3600' }));
  const negMaker = parseConfigDraft({ ...draft, binanceMakerBps: '-1.5' });
  assert.ok('payload' in negMaker);
  assert.equal(negMaker.payload.fees.binanceMakerBps, -1.5);
  assert.ok('dividendTerms' in negMaker.payload);
  assert.equal('inSettlementQueue' in negMaker.payload.dividendTerms, true);
  assert.equal('inQueue' in negMaker.payload.dividendTerms, false);

  const badMaker = parseConfigDraft({ ...draft, binanceMakerBps: '-11' });
  assert.ok('error' in badMaker);

  const badWindow = parseConfigDraft({
    ...draft,
    dividendTerms: { ...draft.dividendTerms, reduceOnlyWindowStartUtc8: '2026-12-29 08:00', reduceOnlyWindowEndUtc8: '2026-12-29 06:00' },
  });
  assert.ok('error' in badWindow);

  const rolledDate = parseConfigDraft({
    ...draft,
    dividendTerms: { ...draft.dividendTerms, reduceOnlyWindowStartUtc8: '2026-02-31 05:00' },
  });
  assert.ok('error' in rolledDate);
});

test('preview → execute 全参数绑定：原参数 + previewId + requestDigest + expectedTermsRevision + expectedTermsHash', () => {
  const preview = {
    ok: true,
    action: 'open',
    previewId: 'prv-open-123',
    requestDigest: 'digest-abc',
    expectedTermsRevision: 2,
    expiresAt: 1_766_900_300_000,
    legs: [],
    totalKoruUsd: 20_000,
    totalKoruShares: '400',
    totalHynixUsd: 30_000,
    estimatedFeeUsd: 12.5,
    projectedRisk: {
      bitgetEquityUsd: 32_000,
      bitgetImUsd: 7_500,
      bitgetMmUsd: 3_600,
      bitgetKoruNotionalUsd: 20_000,
      bitgetLagDropPct: 5.0,
      preShockBufferPct: 20,
      postShockBufferPct: 15,
      minBitgetLagBufferPct: 7.5,
      lagGuardStatus: 'ok',
      lagGuardReason: null,
      counterEquityUsd: 28_000,
      counterImUsd: 8_000,
      counterMmUsd: 4_000,
      counterKoruNotionalUsd: 20_000,
      tolerableBitgetDivergencePct: 20,
      tolerableCounterDivergencePct: 18,
      externalPositionsDetected: [],
      gateBlockers: [],
      reduceOnlyWindowActive: false,
    },
    warnings: [],
    blockers: [],
    l084Exempt: false,
    requiresTermsHash: '0123456789abcdef',
    generatedAt: 1_766_900_000_000,
  };
  const body = buildExecutePayload('req-exec-1', preview, { targetKoruUsd: 20_000, sliceUsd: 5_000, accountId: 'okx-sub-1' });
  assert.deepEqual(body, {
    targetKoruUsd: 20_000,
    sliceUsd: 5_000,
    accountId: 'okx-sub-1',
    requestId: 'req-exec-1',
    previewId: 'prv-open-123',
    requestDigest: 'digest-abc',
    expectedTermsRevision: 2,
    expectedTermsHash: '0123456789abcdef',
  });
});

test('market / account / risk / fundingTrap / exposure 辅助函数对齐真实 types.ts', () => {
  const leg = makeLeg();
  assert.equal(legTopTier(leg)?.maxLeverage, 75);
  assert.equal(legBookAgeMs(leg, 1_766_900_000_450), 500);

  const account = {
    accountId: 'bg-1',
    venue: 'bitget',
    source: 'dedicated',
    label: 'BG',
    enabled: true,
    configured: true,
    uidMasked: 'bg***1',
    apiKeyMasked: 'k***1',
    accountMode: 'cross',
    posMode: 'one-way',
    status: 'ready',
    attentionReason: null,
    equityUsd: 30_000,
    availableUsd: 20_000,
    imUsd: 10_000,
    mmUsd: 5_000,
    maxKoruSharesOverride: null,
    maxHynixUsdOverride: null,
    ownedQtyBySymbol: { KORUUSDT: '1000', SKHYNIXUSDT: '200', SKHYUSDT: '0' },
    externalQtyBySymbol: { KORUUSDT: '200', SKHYNIXUSDT: '0', SKHYUSDT: '0' },
    sharedMainUidGroup: null,
    warnings: [],
    error: null,
    updatedAt: 1_766_900_000_000,
  };
  assert.equal(accountKoruTotalShares(account), 1200);
  assert.equal(accountExternalPositionCount(account), 1);
  assert.equal(accountMaxContractNotionalUsd(account, [leg]), 1200 * 49.85);

  const blocked = lagGuardView({
    bitgetEquityUsd: 10_000,
    bitgetImUsd: 4_000,
    bitgetMmUsd: 2_000,
    bitgetKoruNotionalUsd: 150_000,
    bitgetLagDropPct: 5.0,
    preShockBufferPct: 5.33,
    postShockBufferPct: 0.33,
    minBitgetLagBufferPct: 7.5,
    lagGuardStatus: 'blocked',
    lagGuardReason: '缓冲低于 7.5%',
    counterEquityUsd: 15_000,
    counterImUsd: 5_000,
    counterMmUsd: 2_500,
    counterKoruNotionalUsd: 150_000,
    tolerableBitgetDivergencePct: 5.3,
    tolerableCounterDivergencePct: 8.3,
    externalPositionsDetected: [
      { venue: 'binance', uidMasked: 'bn***1', symbol: 'KORUUSDT', side: 'short', remoteQty: '500', moduleOwnedQty: '100', externalQty: '400', notionalUsd: 20_000, note: 'L205' },
    ],
    gateBlockers: ['lag_buffer_insufficient'],
    reduceOnlyWindowActive: false,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.meterClass, 'is-danger');
  assert.equal(externalPositionsForVenue({ externalPositionsDetected: [
    { venue: 'binance', uidMasked: 'bn***1', symbol: 'KORUUSDT', side: 'short', remoteQty: '500', moduleOwnedQty: '100', externalQty: '400', notionalUsd: 20_000, note: 'L205' },
  ] }, 'binance')[0].externalQty, '400');

  const trap = normalizeFundingTrap({
    active: true,
    severity: 'critical',
    reason: '净资金费率超过阈值',
    nextSettlementUtc8: '2026-12-29 08:00 UTC+8',
    netCycleBps: -35.2,
    netDailyBps: -105.6,
    trappedSymbols: ['KORUUSDT'],
  });
  assert.equal(trap.active, true);
  assert.equal(trap.severity, 'critical');
  assert.equal(trap.netCycleBps, -35.2);
});

test('分时开平仓保留秒数并拒绝无效输入', () => {
  const input = { targetKoruUsd: '20000', sliceUsd: '5000', counterVenue: 'binance', hynixRatio: '1.5', hynixSplitMode: 'split_50_50', intervalSec: '75' };
  assert.equal(validateOpenInput(input).payload.intervalSec, 75);
  assert.equal(validateCloseInput({ ...input, mode: 'full' }).payload.intervalSec, 75);
  for (const intervalSec of ['-1', '0.01', 'NaN', '3601']) assert.ok('error' in validateOpenInput({ ...input, intervalSec }));
});

test('动作与账户池表单校验：close 使用 ratio，OKX 使用 source / Override 字段', () => {
  assert.ok('error' in validateOpenInput({
    targetKoruUsd: '1000', sliceUsd: '2000', counterVenue: 'binance', hynixRatio: '1.5', hynixSplitMode: 'split_50_50', targetOkxAccountId: '',
  }));
  const validOpen = validateOpenInput({
    targetKoruUsd: '20000', sliceUsd: '5000', counterVenue: 'okx', hynixRatio: '1.5', hynixSplitMode: 'split_50_50', targetOkxAccountId: 'okx-1',
  });
  assert.ok('payload' in validOpen);
  assert.equal(validOpen.payload.accountId, 'okx-1');

  const validClose = validateCloseInput({
    mode: 'ratio', ratioPct: '50', closeKoruUsd: '', sliceUsd: '5000', targetAccountId: 'okx-1',
  });
  assert.ok('payload' in validClose);
  assert.equal(validClose.payload.ratio, 0.5);
  assert.equal('closeRatio' in validClose.payload, false);
  assert.equal(validClose.payload.fullClose, false);
  assert.equal(validClose.payload.accountId, 'okx-1');

  const validRepair = validateRepairInput('hedge_missing', 'okx-1');
  assert.deepEqual(validRepair.payload, { mode: 'hedge_missing', accountId: 'okx-1' });

  assert.ok('error' in validateHandoffInput({ mode: 'flat_confirm', targetAccountId: '', note: '', confirmed: false }));
  assert.ok('payload' in validateHandoffInput({ mode: 'flat_confirm', targetAccountId: 'okx-1', note: '已核对', confirmed: true }));

  assert.ok(validateBitgetAccountInput({ label: 'bg', apiKey: '', apiSecret: 's', passphrase: 'p' }) !== null);
  assert.equal(validateBitgetAccountInput({ label: 'bg', apiKey: 'k', apiSecret: 's', passphrase: 'p' }), null);
  assert.equal(validateBinanceAccountInput({ label: 'bn', accountMode: 'portfolio-margin', apiKey: 'k', apiSecret: 's' }), null);

  assert.ok('error' in validateOkxAddInput({ source: 'dedicated', label: 'o1', apiKey: '', apiSecret: 's', passphrase: 'p', maxKoruSharesOverride: '', maxHynixUsdOverride: '' }));
  const okxAdd = validateOkxAddInput({ source: 'native', label: '原生', apiKey: '', apiSecret: '', passphrase: '', maxKoruSharesOverride: '40000', maxHynixUsdOverride: '180000' });
  assert.ok('payload' in okxAdd);
  assert.equal(okxAdd.payload.source, 'native');
  assert.equal(okxAdd.payload.maxKoruSharesOverride, 40_000);
  assert.equal(okxAdd.payload.maxHynixUsdOverride, 180_000);
  assert.equal('kind' in okxAdd.payload, false);
  assert.equal('maxKoruShares' in okxAdd.payload, false);
  assert.equal('maxHynixUsd' in okxAdd.payload, false);

  const okxUpd = validateOkxUpdateInput({ accountId: 'okx-1', label: '子户A', enabled: false, maxKoruSharesOverride: '', maxHynixUsdOverride: '150000' });
  assert.ok('payload' in okxUpd);
  assert.equal(okxUpd.payload.maxKoruSharesOverride, null);
  assert.equal(okxUpd.payload.maxHynixUsdOverride, 150_000);
  assert.equal('maxKoruShares' in okxUpd.payload, false);
});

test('导入只提交来源和所选标识，不携带模式、UID 或手填凭据', () => {
  const option = {
    venue: 'binance', accountMode: 'portfolio-margin', source: 'oil', importId: 'selected', uidMasked: '1234…5678',
    apiKey: 'draft', apiSecret: 'draft', passphrase: 'draft',
  };
  assert.deepEqual(tradingImportPayload(option), { source: 'oil', importId: 'selected' });
  assert.equal(tradingAccountText(option), '托管 · UID 1234…5678 · 统一账户');
});

test('REFUSAL_HINTS 动态扫描 src/exdiv-arb/bitget-koru/ 覆盖全部 BitgetKoruError 错误码', () => {
  const dir = path.join(REPO_ROOT, 'src/exdiv-arb/bitget-koru');
  const backendCodes = new Set([
    'gate_blocked',
    'precondition_failed',
    'preview_stale',
    'dividend_terms_changed',
    'config_revision_conflict',
    'invalid_close_params',
    'exdiv_bitget_koru_degraded',
  ]);
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const m of text.matchAll(/new BitgetKoruError\(\s*[^,]+,\s*'([^']+)'/g)) {
      backendCodes.add(m[1]);
    }
  }
  const missing = [...backendCodes].filter(code => !(code in REFUSAL_HINTS)).sort();
  assert.deepEqual(missing, [], `REFUSAL_HINTS 缺少后端错误码：${missing.join(', ')}`);

  for (const code of backendCodes) {
    const hint = formatBitgetKoruErrorHint({ status: code === 'exdiv_bitget_koru_degraded' ? 503 : 409, code, message: `reject:${code}` });
    assert.ok(hint.includes(REFUSAL_HINTS[code]), `${code} 未命中 REFUSAL_HINTS`);
  }
  assert.match(formatBitgetKoruErrorHint({ status: 409, message: 'some_new_conflict' }), /L233/);
  assert.match(formatBitgetKoruErrorHint({ status: 401, message: 'expired' }), /重新登录/);
});
