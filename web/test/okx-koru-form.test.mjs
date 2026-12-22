import assert from 'node:assert/strict';
import test from 'node:test';
import { EXDIV_TABS } from '../src/exdiv-arb/exdiv-arb-form.ts';
import {
  calcFeeSummary,
  formatOkxKoruErrorHint,
  validateOkxDedicatedAccountInput,
  validateOkxKoruCloseInput,
  validateOkxKoruConfigDraft,
  validateOkxKoruOpenInput,
} from '../src/exdiv-arb/okx-koru-form.ts';
import { parseRoute } from '../src/route-parse.ts';
import { breadcrumbOf, navEntries } from '../src/workspace-nav.ts';

test('OKX 原生 1:3 路由与页签注册解析正确', () => {
  assert.deepEqual(parseRoute('#/exdiv-arb/okx-koru'), { page: 'exdiv-arb', tab: 'okx-koru' });
  assert.equal(navEntries['exdiv-arb'].workspace, 'trading');
  assert.deepEqual(breadcrumbOf({ page: 'exdiv-arb', tab: 'okx-koru' }), { workspace: '交易中心', page: '除息套利' });
  assert.ok(EXDIV_TABS.some(t => t.id === 'okx-koru'), 'EXDIV_TABS 须包含 okx-koru 页签');
});

test('calcFeeSummary 按 groupId=4 默认 2bp/5bp 与自定义 VIP 费率准确计算 KORU 1× 与总名义往返成本', () => {
  const def = calcFeeSummary(2, 5);
  // KORU 1× 口径：2 * (3 * 2 + 5) = 22 bp；总名义口径：2 * (0.75 * 2 + 0.25 * 5) = 5.5 bp
  assert.equal(Number(def.roundTripFeeKoruBp.toFixed(6)), 22);
  assert.equal(Number(def.roundTripFeeTotalBp.toFixed(6)), 5.5);

  const vip = calcFeeSummary(0, 3);
  assert.equal(Number(vip.roundTripFeeKoruBp.toFixed(6)), 6);
  assert.equal(Number(vip.roundTripFeeTotalBp.toFixed(6)), 1.5);

  const rebate = calcFeeSummary(-0.5, 4);
  assert.equal(Number(rebate.roundTripFeeKoruBp.toFixed(6)), 5);
  assert.equal(Number(rebate.roundTripFeeTotalBp.toFixed(6)), 1.25);
});

test('validateOkxDedicatedAccountInput 拦截空字段、空白与超短/非法 Passphrase', () => {
  assert.equal(
    validateOkxDedicatedAccountInput({
      apiKey: 'okx-live-key-001',
      apiSecret: 'okx-live-secret-001',
      passphrase: 'my-valid-passphrase',
    }),
    null,
  );

  for (const bad of [
    { apiKey: '', apiSecret: 'sec', passphrase: 'valid-passphrase' },
    { apiKey: '   ', apiSecret: 'sec', passphrase: 'valid-passphrase' },
    { apiKey: 'key', apiSecret: '', passphrase: 'valid-passphrase' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: '' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: '   ' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: 'bad\npass' },
    { apiKey: 'key with space', apiSecret: 'sec', passphrase: 'valid-passphrase' },
  ]) {
    const err = validateOkxDedicatedAccountInput(bad);
    assert.equal(typeof err, 'string', `非法凭据输入应被拦截：${JSON.stringify(bad)}`);
    assert.ok(err && err.length > 0);
  }
});

test('validateOkxKoruConfigDraft 校验费率、滑点、窗口与调仓护栏边界', () => {
  assert.equal(
    validateOkxKoruConfigDraft({
      accountSource: 'dedicated',
      makerFeeBp: 2,
      takerFeeBp: 5,
      defaultTotalNotionalUsd: 20_000,
      defaultSliceEwyNotionalUsd: 5_000,
      maxTotalNotionalUsd: 200_000,
      slippageBp: 35,
      maxQuoteAgeMs: 15_000,
      maxPairSkewMs: 8_000,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 8,
      makerOrderTimeoutMs: 15_000,
      sliceIntervalSec: 2,
      rebalanceWindowStartBeforeCloseMin: 35,
      rebalanceWindowEndBeforeCloseMin: 5,
      rebalanceMinDriftPct: 1.5,
      rebalanceMinDeltaUsd: 500,
      rebalanceForceDeltaUsd: 3_000,
      rebalanceMaxOrderNotionalUsd: 25_000,
      rebalanceMaxSlicesPerRound: 6,
      rebalanceMaxEwyNotionalUsd: 250_000,
      rebalanceMaxEwyMultiplierOfBase: 1.6,
      rebalanceMinAvailableMarginUsd: 1_000,
      rebalancePauseAddAboveDiscountRealizedPct: 80,
      rebalancePauseAddAboveDailyFundingBp: 35,
      rebalanceMismatchTolerancePct: 3,
    }),
    null,
  );

  // 非法草稿必须拦截
  assert.ok(validateOkxKoruConfigDraft({ slippageBp: -1 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ slippageBp: Number.NaN }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ maxTotalNotionalUsd: 0 }) !== null);
  assert.ok(
    validateOkxKoruConfigDraft({
      rebalanceWindowStartBeforeCloseMin: 10,
      rebalanceWindowEndBeforeCloseMin: 10,
    }) !== null,
    '调仓开始分钟必须大于结束分钟',
  );
  assert.ok(
    validateOkxKoruConfigDraft({
      rebalanceWindowStartBeforeCloseMin: 5,
      rebalanceWindowEndBeforeCloseMin: 20,
    }) !== null,
  );
  assert.ok(validateOkxKoruConfigDraft({ maxChaseTicks: -1 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ maxRepostsPerSlice: -1 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ maxRepostsPerSlice: 51 }) !== null);
});

test('validateOkxKoruOpenInput 校验开仓总名义、单批上限、滑点与重挂参数', () => {
  const valid = validateOkxKoruOpenInput({
    totalNotionalUsd: '20000',
    sliceEwyNotionalUsd: '5000',
    slippageBp: '35',
    maxChaseTicks: '5',
    maxRepostsPerSlice: '8',
    sliceIntervalSec: '2',
  });
  assert.ok('payload' in valid, '合法开仓输入应返回 payload');
  if ('payload' in valid) {
    assert.deepEqual(valid.payload, {
      totalNotionalUsd: 20_000,
      sliceEwyNotionalUsd: 5_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 8,
      sliceIntervalSec: 2,
    });
  }

  for (const patch of [
    { totalNotionalUsd: '' },
    { totalNotionalUsd: '0' },
    { totalNotionalUsd: '-100' },
    { totalNotionalUsd: '20000usd' },
    { sliceEwyNotionalUsd: '0' },
    { slippageBp: '-5' },
    { slippageBp: '5000' },
    { maxChaseTicks: '1.5' },
    { maxRepostsPerSlice: '-1' },
    { maxRepostsPerSlice: '51' },
    { sliceIntervalSec: '-1' },
  ]) {
    const res = validateOkxKoruOpenInput({
      totalNotionalUsd: '20000',
      sliceEwyNotionalUsd: '5000',
      slippageBp: '35',
      maxChaseTicks: '5',
      maxRepostsPerSlice: '8',
      sliceIntervalSec: '2',
      ...patch,
    });
    assert.ok('error' in res, `非法开仓字段应拦截：${JSON.stringify(patch)}`);
  }
});

test('validateOkxKoruCloseInput 覆盖一键全平、按比例与按股数退出及越界拦截', () => {
  const base = {
    mode: 'full',
    closeRatioPct: '50',
    ewyCloseQty: '25',
    sliceEwyNotionalUsd: '5000',
    slippageBp: '35',
    maxChaseTicks: '5',
    maxRepostsPerSlice: '8',
    sliceIntervalSec: '2',
  };

  const fullRes = validateOkxKoruCloseInput(base, '100');
  assert.ok('payload' in fullRes);
  if ('payload' in fullRes) {
    assert.equal(fullRes.payload.fullClose, true);
  }

  const ratioRes = validateOkxKoruCloseInput({ ...base, mode: 'ratio', closeRatioPct: '40' }, '100');
  assert.ok('payload' in ratioRes);
  if ('payload' in ratioRes) {
    assert.equal(ratioRes.payload.fullClose, false);
    assert.equal(Number((ratioRes.payload.closeRatio ?? 0).toFixed(4)), 0.4);
  }

  const qtyRes = validateOkxKoruCloseInput({ ...base, mode: 'qty', ewyCloseQty: '30.5' }, '100');
  assert.ok('payload' in qtyRes);
  if ('payload' in qtyRes) {
    assert.equal(qtyRes.payload.fullClose, false);
    assert.equal(qtyRes.payload.ewyCloseQty, '30.5');
  }

  // 无持仓或超额/非正比例/股数均拦截
  assert.ok('error' in validateOkxKoruCloseInput(base, '0'), '无持仓禁止提交平仓');
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'ratio', closeRatioPct: '0' }, '100'));
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'ratio', closeRatioPct: '105' }, '100'));
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'qty', ewyCloseQty: '0' }, '100'));
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'qty', ewyCloseQty: '120' }, '100'), '超当前持仓股数须拦截');
});

test('formatOkxKoruErrorHint 按 L233 针对全部关键 409 与风控错误码输出清晰中文处理指引', () => {
  const cases = [
    { status: 409, code: 'l205_conflict', message: 'L205 冲突' },
    { status: 409, code: 'foreign_open_order', message: '存在外来挂单' },
    { status: 409, code: 'remote_position_exists', message: '远端已有持仓' },
    { status: 409, code: 'account_busy', message: '账户占用中' },
    { status: 409, code: 'handoff_open_orders', message: '交接前存在挂单' },
    { status: 409, code: 'index_stale', message: '指数价不可用或陈旧' },
    { status: 409, code: 'ledger_blocked', message: '账本落盘故障阻断' },
    { status: 409, code: 'uid_lock_busy', message: '同 UID 锁被占用' },
  ];

  for (const err of cases) {
    const hint = formatOkxKoruErrorHint(err);
    assert.equal(typeof hint, 'string');
    assert.ok(hint.trim().length >= 8, `错误码 ${err.code} 须返回明确中文指引，实得：${hint}`);
    assert.match(hint, /[\u4e00-\u9fa5]/, `错误码 ${err.code} 指引须包含中文说明`);
  }

  // 通用 Error / 未知异常兜底
  const generic = formatOkxKoruErrorHint(new Error('HTTP 409 conflict'));
  assert.equal(typeof generic, 'string');
  assert.ok(generic.length > 0);
});
