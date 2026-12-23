// Bitget 50× 跨所四腿纯函数单元测试（无 DOM 依赖）。
// 覆盖：参数校验、派息条款强门禁与变更失效、禁止反向、-5% 滞后缓冲阈值、配资试算、L205 外部仓过滤与 409/L233 拒绝提示。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  configToDraft,
  DEFAULT_SWEET_SPOT_CAPS,
  DIRECTION_GUARD_BANNER,
  dividendTermsGateStatus,
  estimateCapitalPlan,
  externalPositionsForVenue,
  formatBitgetKoruErrorHint,
  isConfigDraftDirty,
  isDividendTermsContentChanged,
  lagGuardView,
  normalizeFundingTrap,
  parseConfigDraft,
  validateBinanceAccountInput,
  validateBitgetAccountInput,
  validateCloseInput,
  validateConfigPayload,
  validateHandoffInput,
  validateOkxAddInput,
  validateOpenInput,
} from '../src/exdiv-arb/bitget-koru-form.ts';

function makeConfig(overrides = {}) {
  return {
    revision: 1,
    updatedAt: 1_766_900_000_000,
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    lagDropPct: 5.0,
    minBitgetLagBufferPct: 7.5,
    poolFaultPolicy: 'pause_all',
    totalCapitalUsd: 60_000,
    defaultSliceUsd: 5_000,
    maxSlippageBps: 35,
    maxChaseAttempts: 5,
    chaseWaitMs: 1_500,
    sliceIntervalSec: 2,
    maxSpreadBps: 40,
    maxBookAgeMs: 5_000,
    fees: {
      bitgetMakerBps: 2,
      bitgetTakerBps: 6,
      binanceMakerBps: 0,
      binanceTakerBps: 5,
      okxMakerBps: 2,
      okxTakerBps: 5,
    },
    caps: { ...DEFAULT_SWEET_SPOT_CAPS },
    dividendTerms: {
      inQueue: true,
      snapshotAt: '2026-12-29 05:00 UTC+8',
      basis: 'announced',
      expectedDividendRatePct: 2.8,
      expectedDividendUsdPerShare: 1.4,
      reduceOnlyWindowActive: false,
      reduceOnlyStartAt: '',
      reduceOnlyEndAt: '',
      note: '已核对公告',
      confirmed: true,
      confirmedAt: 1_766_900_000_000,
      termsRevision: 1,
      termsHash: 'abc123def456',
    },
    fundingTrapThresholdBps: 25,
    warnCounterDivergencePct: 8,
    ...overrides,
  };
}

test('方向硬约束文案明确禁止在 Bitget 做空 KORU', () => {
  assert.match(DIRECTION_GUARD_BANNER, /多 KORUUSDT/);
  assert.match(DIRECTION_GUARD_BANNER, /严禁在 Bitget 做空 KORUUSDT/);
});

test('派息队列条款强门禁：已确认 / 待确认 / 条款变更需重确认 / 只减窗口中', () => {
  const cfg = makeConfig();
  const confirmed = dividendTermsGateStatus(cfg.dividendTerms);
  assert.equal(confirmed.code, 'confirmed');
  assert.equal(confirmed.canOpen, true);
  assert.equal(confirmed.label, '已确认');

  const draft = configToDraft(cfg);
  assert.equal(isConfigDraftDirty(draft, cfg), false);

  // 编辑快照时间必须判定条款内容变更并要求重新确认
  const editedTerms = { ...draft.dividendTerms, snapshotAt: '2026-12-29 09:00 UTC+8' };
  assert.equal(isDividendTermsContentChanged(editedTerms, cfg.dividendTerms), true);
  const reconfirm = dividendTermsGateStatus(cfg.dividendTerms, editedTerms);
  assert.equal(reconfirm.code, 'reconfirm_needed');
  assert.equal(reconfirm.canOpen, false);
  assert.equal(reconfirm.label, '条款变更需重确认');

  // 取消勾选确认 -> 待确认
  const unconfirmed = dividendTermsGateStatus(cfg.dividendTerms, { ...draft.dividendTerms, confirmed: false });
  assert.equal(unconfirmed.code, 'pending');
  assert.equal(unconfirmed.canOpen, false);

  // 只减窗口中 -> 阻断新开仓
  const reduceOnly = dividendTermsGateStatus({ ...cfg.dividendTerms, reduceOnlyWindowActive: true });
  assert.equal(reduceOnly.code, 'reduce_only_window');
  assert.equal(reduceOnly.canOpen, false);
  assert.equal(reduceOnly.tone, 'danger');
  assert.equal(reduceOnly.label, '只减窗口中');
});

test('参数校验严守滞后缓冲安全下限与条款确认一致性', () => {
  const cfg = makeConfig();
  assert.equal(validateConfigPayload(cfg), null);
  assert.match(validateConfigPayload({ ...cfg, lagDropPct: 4.9 }) ?? '', /不得低于 5\.0%/);
  assert.match(validateConfigPayload({ ...cfg, minBitgetLagBufferPct: 5.9 }) ?? '', /不得低于 6\.0%/);
  assert.match(validateConfigPayload({ ...cfg, minBitgetLagBufferPct: 6.0, lagDropPct: 6.0 }) ?? '', /必须大于冲击跌幅/);
  assert.match(
    validateConfigPayload({ ...cfg, dividendTerms: { ...cfg.dividendTerms, inQueue: false, confirmed: true } }) ?? '',
    /现金股息结算队列/,
  );

  const draft = configToDraft(cfg);
  const okParsed = parseConfigDraft(draft);
  assert.ok('payload' in okParsed);
  assert.equal(okParsed.payload.counterVenue, 'binance');

  const badParsed = parseConfigDraft({ ...draft, minBitgetLagBufferPct: '5.0' });
  assert.ok('error' in badParsed);
});

test('-5% 滞后防爆仓护栏视图与资金费陷阱归一化', () => {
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
    externalPositionsDetected: [],
    gateBlockers: ['lag_buffer_insufficient'],
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.toneClass, 'is-blocked');
  assert.equal(blocked.meterClass, 'is-danger');

  const trapBool = normalizeFundingTrap(true);
  assert.equal(trapBool.active, true);
  assert.match(trapBool.message, /08:00 UTC\+8/);

  const trapObj = normalizeFundingTrap({ active: true, fundingRateBps: -38.5, windowLabel: '08:00 UTC+8' });
  assert.equal(trapObj.active, true);
  assert.equal(trapObj.fundingRateBps, -38.5);
});

test('总本金配比与 ROI 试算器：60,000 USD 输出推荐比例、安全上限与三档费用', () => {
  const plan = estimateCapitalPlan({
    totalCapitalUsd: 60_000,
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    minBitgetLagBufferPct: 7.5,
    lagDropPct: 5.0,
    expectedDividendRatePct: 2.8,
    koruPriceUsd: 50,
    fees: makeConfig().fees,
    caps: { ...DEFAULT_SWEET_SPOT_CAPS },
  });
  assert.ok(plan.recommendedBitgetUsd > 0 && plan.recommendedCounterUsd > 0);
  assert.equal(Math.round(plan.recommendedBitgetPct + plan.recommendedCounterPct), 100);
  assert.ok(plan.safeMaxKoruUsd > 0 && plan.safeMaxKoruUsd <= DEFAULT_SWEET_SPOT_CAPS.bitgetPerContractUsd);
  assert.equal(plan.legsBreakdown.length, 6);
  assert.ok(plan.roundTripMakerFeeUsd < plan.roundTripMakerTakerFeeUsd);
  assert.ok(plan.roundTripMakerTakerFeeUsd < plan.roundTripTakerFeeUsd);
});

test('L205 外部存量仓位按交易所精确过滤区分', () => {
  const risk = {
    externalPositionsDetected: [
      { venue: 'binance', symbol: 'KORUUSDT', side: 'short', totalRemoteShares: 500, moduleOwnedShares: 100, externalShares: 400, source: 'CrossEx' },
      { venue: 'okx', symbol: 'KORU-USDT-SWAP', side: 'short', totalRemoteShares: 200, moduleOwnedShares: 0, externalShares: 200, source: 'manual' },
    ],
  };
  assert.equal(externalPositionsForVenue(risk, 'binance').length, 1);
  assert.equal(externalPositionsForVenue(risk, 'binance')[0].externalShares, 400);
  assert.equal(externalPositionsForVenue(risk, 'okx').length, 1);
  assert.equal(externalPositionsForVenue(risk, 'bitget').length, 0);
});

test('动作与凭据表单校验', () => {
  assert.ok('error' in validateOpenInput({
    targetKoruUsd: '1000',
    sliceUsd: '2000',
    counterVenue: 'binance',
    hynixRatio: '1.5',
    hynixSplitMode: 'split_50_50',
    targetOkxAccountId: '',
  }));
  const validOpen = validateOpenInput({
    targetKoruUsd: '20000',
    sliceUsd: '5000',
    counterVenue: 'okx',
    hynixRatio: '1.5',
    hynixSplitMode: 'split_50_50',
    targetOkxAccountId: 'okx-1',
  });
  assert.ok('payload' in validOpen);
  assert.equal(validOpen.payload.accountId, 'okx-1');

  const validClose = validateCloseInput({
    mode: 'ratio',
    ratioPct: '50',
    closeKoruUsd: '',
    sliceUsd: '5000',
    targetAccountId: 'okx-1',
  });
  assert.ok('payload' in validClose);
  assert.equal(validClose.payload.closeRatio, 0.5);
  assert.equal(validClose.payload.fullClose, false);

  assert.ok('error' in validateHandoffInput({ mode: 'flat_confirm', targetAccountId: '', note: '', confirmed: false }));
  assert.ok('payload' in validateHandoffInput({ mode: 'flat_confirm', targetAccountId: 'okx-1', note: '已核对', confirmed: true }));

  assert.ok(validateBitgetAccountInput({ label: 'bg', apiKey: '', apiSecret: 's', passphrase: 'p' }) !== null);
  assert.equal(validateBitgetAccountInput({ label: 'bg', apiKey: 'k', apiSecret: 's', passphrase: 'p' }), null);
  assert.equal(validateBinanceAccountInput({ label: 'bn', accountMode: 'portfolio-margin', apiKey: 'k', apiSecret: 's' }), null);
  assert.ok('error' in validateOkxAddInput({ kind: 'dedicated', label: 'o1', apiKey: '', apiSecret: 's', passphrase: 'p', maxKoruShares: '', maxHynixUsd: '' }));
  assert.ok('payload' in validateOkxAddInput({ kind: 'native', label: '原生', apiKey: '', apiSecret: '', passphrase: '', maxKoruShares: '40000', maxHynixUsd: '180000' }));
});

test('409/503 拒绝提示完整覆盖关键风控码与 L233 人工交接引导', () => {
  const codes = [
    ['dividend_terms_unconfirmed', /派息队列条款尚未核实/],
    ['dividend_terms_changed', /termsHash/],
    ['reduce_only_window_active', /L084/],
    ['reverse_direction_forbidden', /严禁在 Bitget 做空 KORUUSDT/],
    ['lag_buffer_insufficient', /-5%/],
    ['l205_external_conflict', /L205/],
    ['order_conflict_requires_handoff', /L233/],
    ['handoff_min_gap_not_met', /3 秒/],
    ['handoff_open_orders_remaining', /挂单/],
    ['read_only_key_rejected', /只读/],
    ['pool_paused_by_fault', /保守暂停全池/],
    ['exdiv_bitget_koru_degraded', /503/],
  ];
  for (const [code, pattern] of codes) {
    const hint = formatBitgetKoruErrorHint({ status: code === 'exdiv_bitget_koru_degraded' ? 503 : 409, code, message: `reject:${code}` });
    assert.match(hint, pattern, `${code} 提示文案未命中预期模式`);
  }
  const unknown409 = formatBitgetKoruErrorHint({ status: 409, message: 'some_new_conflict' });
  assert.match(unknown409, /L233/);
  assert.match(formatBitgetKoruErrorHint({ status: 401, message: 'expired' }), /重新登录/);
});
