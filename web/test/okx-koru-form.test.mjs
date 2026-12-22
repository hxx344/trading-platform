import assert from 'node:assert/strict';
import test from 'node:test';
import { EXDIV_TABS } from '../src/exdiv-arb/exdiv-arb-form.ts';
import {
  calcFeeSummary,
  formatOkxKoruErrorHint,
  isOkxKoruConfigDraftDirty,
  okxKoruConfigToDraft,
  parseOkxKoruFeeDraft,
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

test('validateOkxDedicatedAccountInput 拦截空字段、空白与超短/非法 Passphrase（8–128 位）', () => {
  for (const goodPass of ['12345678', 'my-valid-passphrase', 'p'.repeat(128)]) {
    assert.equal(
      validateOkxDedicatedAccountInput({
        apiKey: 'okx-live-key-001',
        apiSecret: 'okx-live-secret-001',
        passphrase: goodPass,
      }),
      null,
      `合法 Passphrase（长度 ${goodPass.length}）应放行`,
    );
  }

  for (const bad of [
    { apiKey: '', apiSecret: 'sec', passphrase: 'valid-passphrase' },
    { apiKey: '   ', apiSecret: 'sec', passphrase: 'valid-passphrase' },
    { apiKey: 'key', apiSecret: '', passphrase: 'valid-passphrase' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: '' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: '   ' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: '1234567' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: 'short' },
    { apiKey: 'key', apiSecret: 'sec', passphrase: 'p'.repeat(129) },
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

  // VIP 负返佣 Maker 费率（-5 bp）与相等强制阈值应放行
  assert.equal(
    validateOkxKoruConfigDraft({ makerFeeBp: -5, takerFeeBp: 5 }),
    null,
    'VIP 负返佣 makerFeeBp=-5 须放行',
  );
  assert.equal(
    validateOkxKoruConfigDraft({ rebalanceMinDeltaUsd: 500, rebalanceForceDeltaUsd: 500 }),
    null,
    'rebalanceForceDeltaUsd === rebalanceMinDeltaUsd 须放行',
  );

  // 非法草稿必须拦截
  assert.ok(validateOkxKoruConfigDraft({ makerFeeBp: -5.1 }) !== null, 'makerFeeBp < -5 须拦截');
  assert.ok(
    validateOkxKoruConfigDraft({ rebalanceMinDeltaUsd: 500, rebalanceForceDeltaUsd: 400 }) !== null,
    'rebalanceForceDeltaUsd < rebalanceMinDeltaUsd 须拦截',
  );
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
  assert.ok('error' in validateOkxKoruCloseInput(base, '0', '0'), '双腿均为 0 禁止提交平仓');
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'ratio', closeRatioPct: '0' }, '100'));
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'ratio', closeRatioPct: '105' }, '100'));
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'qty', ewyCloseQty: '0' }, '100'));
  assert.ok('error' in validateOkxKoruCloseInput({ ...base, mode: 'qty', ewyCloseQty: '120' }, '100'), '超当前持仓股数须拦截');

  // F-P1-4：EWY 已归零但 KORU 仍有残余空仓（ewyQty='0', koruQty='10'）-> full 与 ratio 放行，qty 拦截
  const koruOnlyFull = validateOkxKoruCloseInput({ ...base, mode: 'full' }, '0', '10');
  assert.ok('payload' in koruOnlyFull, 'ewyQty=0 且 koruQty=10 时 full 一键全平须放行');
  if ('payload' in koruOnlyFull) {
    assert.equal(koruOnlyFull.payload.fullClose, true);
  }
  const koruOnlyRatio = validateOkxKoruCloseInput({ ...base, mode: 'ratio', closeRatioPct: '50' }, '0', '10');
  assert.ok('payload' in koruOnlyRatio, 'ewyQty=0 且 koruQty=10 时 ratio 按比例退出须放行');
  if ('payload' in koruOnlyRatio) {
    assert.equal(koruOnlyRatio.payload.fullClose, false);
    assert.equal(Number((koruOnlyRatio.payload.closeRatio ?? 0).toFixed(4)), 0.5);
  }
  const koruOnlyQty = validateOkxKoruCloseInput({ ...base, mode: 'qty', ewyCloseQty: '1' }, '0', '10');
  assert.ok('error' in koruOnlyQty, 'ewyQty=0 且 koruQty=10 时按 EWY 股数退出（qty）须拦截');
});

test('formatOkxKoruErrorHint 按 L233 针对全部关键 409 与风控错误码输出清晰中文处理指引', () => {
  const cases = [
    { status: 409, code: 'l205_conflict', message: 'L205 冲突' },
    { status: 409, code: 'l205_quota_exceeded', message: 'L205 配额超限' },
    { status: 409, code: 'l205_degraded', message: 'L205 降级' },
    { status: 503, code: 'l205_store_unavailable', message: 'L205 存储不可用' },
    { status: 409, code: 'foreign_open_order', message: '存在外来挂单' },
    { status: 409, code: 'open_orders_exist', message: '存在未结本模块挂单' },
    { status: 409, code: 'unresolved_orders_exist', message: '存在未决订单' },
    { status: 409, code: 'remote_position_exists', message: '远端已有持仓' },
    { status: 409, code: 'isolated_position_exists', message: '存在逐仓持仓' },
    { status: 409, code: 'remote_position_mismatch', message: '远端存在反向持仓' },
    { status: 409, code: 'position_mismatch', message: '本地与远端持仓不一致' },
    { status: 409, code: 'account_busy', message: '账户占用中' },
    { status: 409, code: 'okx_account_revoked', message: 'OKX 账户凭据已吊销' },
    { status: 409, code: 'okx_not_cross', message: '非全仓模式' },
    { status: 409, code: 'uid_mismatch', message: 'UID 不一致' },
    { status: 409, code: 'handoff_open_orders', message: '交接前存在挂单' },
    { status: 409, code: 'handoff_position_not_flat', message: '全平交接但远端有持仓' },
    { status: 409, code: 'handoff_position_changed', message: '交接两次读取间持仓变化' },
    { status: 409, code: 'index_stale', message: '指数价不可用或陈旧' },
    { status: 409, code: 'quote_stale', message: '盘口陈旧' },
    { status: 409, code: 'ledger_blocked', message: '账本落盘故障阻断' },
    { status: 409, code: 'uid_lock_busy', message: '同 UID 锁被占用' },
    { status: 409, code: 'position_attention', message: '持仓待核对' },
    { status: 409, code: 'preview_expired', message: '预览已过期' },
    { status: 409, code: 'preview_stale', message: '预览已失效' },
    { status: 409, code: 'config_revision_conflict', message: '配置版本冲突' },
    { status: 409, code: 'request_id_conflict', message: '请求号冲突' },
    { status: 409, code: 'past_cutoff', message: '已过切价' },
    { status: 503, code: 'exdiv_okx_degraded', message: '子引擎降级' },
  ];

  for (const err of cases) {
    const hint = formatOkxKoruErrorHint(err);
    assert.equal(typeof hint, 'string');
    assert.ok(hint.trim().length >= 8, `错误码 ${err.code} 须返回明确中文指引，实得：${hint}`);
    assert.match(hint, /[\u4e00-\u9fa5]/, `错误码 ${err.code} 指引须包含中文说明`);
    assert.equal(
      hint.startsWith('状态冲突（409）：'),
      false,
      `错误码 ${err.code} 应命中专属指引而非通用 409 兜底，实得：${hint}`,
    );
  }

  // 通用 Error / 未知异常兜底
  const generic = formatOkxKoruErrorHint(new Error('HTTP 409 conflict'));
  assert.equal(typeof generic, 'string');
  assert.ok(generic.length > 0);
});

test('RF2-P1-2：parseOkxKoruFeeDraft 严格拦截空串/非数值/越界并放行合法 VIP 与普通档费率', () => {
  for (const [maker, taker, expMaker, expTaker] of [
    ['-5', '0', -5, 0],
    ['0', '3', 0, 3],
    ['2', '5', 2, 5],
    [' 50 ', ' 100 ', 50, 100],
  ]) {
    const ok = parseOkxKoruFeeDraft(maker, taker);
    assert.ok('makerFeeBp' in ok, `合法费率 (${maker}, ${taker}) 应放行`);
    if ('makerFeeBp' in ok) {
      assert.equal(ok.makerFeeBp, expMaker);
      assert.equal(ok.takerFeeBp, expTaker);
    }
  }

  for (const [maker, taker] of [
    ['', '5'],
    ['   ', '5'],
    ['abc', '5'],
    ['2', ''],
    ['2', '   '],
    ['2', 'xyz'],
    ['-5.1', '5'],
    ['50.1', '5'],
    ['2', '-0.1'],
    ['2', '100.1'],
  ]) {
    const bad = parseOkxKoruFeeDraft(maker, taker);
    assert.ok('error' in bad, `非法费率 (${maker}, ${taker}) 必须拦截`);
  }
});

test('RF2-P1-2：isOkxKoruConfigDraftDirty 准确识别未改、调仓草稿已改、合入费率后仍脏与还原回净态', () => {
  const baseConfig = {
    revision: 3,
    updatedAt: 1_700_000_000_000,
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
    autoRebalanceEnabled: false,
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
  };

  const cleanDraft = okxKoruConfigToDraft(baseConfig);
  assert.equal(isOkxKoruConfigDraftDirty(cleanDraft, baseConfig), false, '初始草稿应为未修改');

  const editedRebalance = { ...cleanDraft, rebalanceMinDriftPct: '2.5' };
  assert.equal(isOkxKoruConfigDraftDirty(editedRebalance, baseConfig), true, '修改调仓参数后须判定为脏草稿');

  // 仅保存费率后服务端更新为 v4（maker=0, taker=3），合并费率字段到草稿后因 rebalanceMinDriftPct 仍未保存，须维持 dirty=true
  const serverAfterFee = { ...baseConfig, revision: 4, makerFeeBp: 0, takerFeeBp: 3 };
  const mergedDraft = { ...editedRebalance, revision: 4, makerFeeBp: '0', takerFeeBp: '3' };
  assert.equal(isOkxKoruConfigDraftDirty(mergedDraft, serverAfterFee), true, '合并新费率后未保存的调仓修改须保持脏态');

  // 将调仓字段还原为服务端基线值 -> dirty 归 false
  const revertedDraft = { ...mergedDraft, rebalanceMinDriftPct: '1.5' };
  assert.equal(isOkxKoruConfigDraftDirty(revertedDraft, serverAfterFee), false, '还原调仓字段后须恢复干净态');

  // 切换 accountSource 或 autoRebalanceEnabled 同样判定为脏
  assert.equal(isOkxKoruConfigDraftDirty({ ...cleanDraft, accountSource: 'native' }, baseConfig), true);
  assert.equal(isOkxKoruConfigDraftDirty({ ...cleanDraft, autoRebalanceEnabled: true }, baseConfig), true);
});
