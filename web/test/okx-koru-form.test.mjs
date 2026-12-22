import assert from 'node:assert/strict';
import test from 'node:test';
import { EXDIV_TABS } from '../src/exdiv-arb/exdiv-arb-form.ts';
import {
  calcAccountRebalanceAdvice,
  calcEwyTierMeta,
  calcFeeSummary,
  calcPoolEffectiveLeverage,
  configToOkxKoruDraft,
  formatMarginBuffer,
  formatOkxKoruErrorHint,
  isOkxKoruConfigDraftDirty,
  okxKoruConfigToDraft,
  parseOkxKoruConfigDraft,
  parseOkxKoruFeeDraft,
  POOL_ACCOUNT_KIND_LABELS,
  POOL_ACCOUNT_STATUS_LABELS,
  POOL_FAULT_POLICY_LABELS,
  resolveCloseScopeQty,
  TIER_STATUS_LABELS,
  validateOkxDedicatedAccountInput,
  validateOkxKoruCloseInput,
  validateOkxKoruConfigDraft,
  validateOkxKoruOpenInput,
  validateOkxPoolAccountInput,
  validateOkxPoolAccountPatchInput,
  validateOkxPoolDefaultsDraft,
} from '../src/exdiv-arb/okx-koru-form.ts';
import { domainOperationLabel } from '../src/shared/pending-trade-labels.ts';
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

test('二期账户池标签常量与 pending-trade-labels 覆盖完整', () => {
  assert.deepEqual(Object.keys(POOL_FAULT_POLICY_LABELS).sort(), ['isolate_faulty', 'pause_all']);
  assert.deepEqual(
    Object.keys(POOL_ACCOUNT_STATUS_LABELS).sort(),
    ['active_token', 'attention', 'capped', 'disabled', 'healthy', 'unavailable'],
  );
  assert.deepEqual(Object.keys(TIER_STATUS_LABELS).sort(), ['buffer_zone', 'crossed_20x', 'sweet_40x']);
  assert.deepEqual(Object.keys(POOL_ACCOUNT_KIND_LABELS).sort(), ['dedicated', 'native', 'oil']);

  for (const map of [
    POOL_FAULT_POLICY_LABELS,
    POOL_ACCOUNT_STATUS_LABELS,
    TIER_STATUS_LABELS,
    POOL_ACCOUNT_KIND_LABELS,
  ]) {
    for (const [k, v] of Object.entries(map)) {
      assert.ok(typeof v === 'string' && v.trim().length > 0, `标签 ${k} 须为非空中文`);
      assert.match(v, /[\u4e00-\u9fa5]/);
    }
  }

  assert.equal(domainOperationLabel('exdiv-arb', 'okx-account-update'), '更新 OKX 账户池配置');
  assert.equal(domainOperationLabel('exdiv-arb', 'okx-account-remove'), '移除 OKX 池账户');
});

test('calcEwyTierMeta 精确划分 40× 甜点档 / 缓冲带 / 20× 跨档，支持自定义硬帽并防御 NaN/负值', () => {
  const zero = calcEwyTierMeta('0', 935);
  assert.deepEqual(zero, {
    shares: 0,
    effectiveCap: 935,
    tierLine: 950,
    tierStatus: 'sweet_40x',
    tierShortLabel: '40× 档',
    summaryLabel: '0/950 股 · 40× 档',
    progressValue: 0,
    progressMax: 950,
    tone: 'ok',
  });

  const capExact = calcEwyTierMeta('935', 935);
  assert.equal(capExact.tierStatus, 'sweet_40x');
  assert.equal(capExact.summaryLabel, '935/950 股 · 40× 档');
  assert.equal(capExact.progressValue, 935);
  assert.equal(capExact.tone, 'ok');

  const buf = calcEwyTierMeta(945, 935);
  assert.equal(buf.tierStatus, 'buffer_zone');
  assert.equal(buf.tierShortLabel, '缓冲带');
  assert.equal(buf.summaryLabel, '945/950 股 · 缓冲带');
  assert.equal(buf.progressValue, 945);
  assert.equal(buf.tone, 'warn');

  const atLine = calcEwyTierMeta('950', 935);
  assert.equal(atLine.tierStatus, 'buffer_zone');
  assert.equal(atLine.summaryLabel, '950/950 股 · 缓冲带');
  assert.equal(atLine.progressValue, 950);
  assert.equal(atLine.tone, 'warn');

  const crossed = calcEwyTierMeta('960', 935);
  assert.equal(crossed.tierStatus, 'crossed_20x');
  assert.equal(crossed.tierShortLabel, '20× 档');
  assert.equal(crossed.summaryLabel, '960/950 股 · 20× 档');
  assert.equal(crossed.progressValue, 950);
  assert.equal(crossed.progressMax, 950);
  assert.equal(crossed.tone, 'danger');

  // 单账户自定义硬帽 800 股
  assert.equal(calcEwyTierMeta('800', 800).tierStatus, 'sweet_40x');
  const customBuf = calcEwyTierMeta('820.5', 800);
  assert.equal(customBuf.tierStatus, 'buffer_zone');
  assert.equal(customBuf.effectiveCap, 800);
  assert.equal(customBuf.summaryLabel, '820.5/950 股 · 缓冲带');
  assert.equal(customBuf.tone, 'warn');
  assert.equal(calcEwyTierMeta('951', 800).tierStatus, 'crossed_20x');

  // 单账户显式超 950 股覆写时，<=950 仍在 40×，>950 必标 crossed_20x
  assert.equal(calcEwyTierMeta('945', 1200).tierStatus, 'sweet_40x');
  assert.equal(calcEwyTierMeta('951', 1200).tierStatus, 'crossed_20x');

  // 防御 NaN / 负值 / 空串 / 非法硬帽
  for (const [qty, cap] of [
    ['', 935],
    ['abc', 935],
    [Number.NaN, Number.NaN],
    [-25, 0],
    [Number.POSITIVE_INFINITY, -100],
  ]) {
    const safe = calcEwyTierMeta(qty, cap);
    assert.equal(safe.shares, 0);
    assert.equal(safe.effectiveCap, 935);
    assert.equal(safe.tierStatus, 'sweet_40x');
    assert.equal(safe.progressValue, 0);
    assert.equal(safe.progressMax, 950);
    assert.equal(safe.tone, 'ok');
  }
});

test('calcPoolEffectiveLeverage 与 formatMarginBuffer 准确计算并防御 0/负值/NaN/Infinity', () => {
  assert.equal(calcPoolEffectiveLeverage(100_000, 20_000), 5);
  assert.equal(calcPoolEffectiveLeverage(50_000, 20_000), 2.5);
  assert.equal(calcPoolEffectiveLeverage(0, 15_000), 0);
  assert.equal(calcPoolEffectiveLeverage(100_000, 30_000), 3.3333);

  for (const [notional, equity] of [
    [100_000, 0],
    [100_000, -1],
    [-10, 10_000],
    [Number.NaN, 10_000],
    [10_000, Number.NaN],
    [Number.POSITIVE_INFINITY, 10_000],
    [10_000, Number.POSITIVE_INFINITY],
    [null, 10_000],
    [10_000, null],
    [undefined, undefined],
  ]) {
    assert.equal(calcPoolEffectiveLeverage(notional, equity), null, `异常输入 (${notional}, ${equity}) 须返回 null`);
  }

  assert.equal(formatMarginBuffer(87.5), '87.5%');
  assert.equal(formatMarginBuffer(100), '100.0%');
  assert.equal(formatMarginBuffer(0), '0.0%');
  assert.equal(formatMarginBuffer(-0), '0.0%');
  assert.equal(formatMarginBuffer(-5.26), '-5.3%');
  assert.equal(formatMarginBuffer(null), '—');
  assert.equal(formatMarginBuffer(undefined), '—');
  assert.equal(formatMarginBuffer(Number.NaN), '—');
  assert.equal(formatMarginBuffer(Number.POSITIVE_INFINITY), '—');
  assert.equal(formatMarginBuffer(Number.NEGATIVE_INFINITY), '—');
});

test('validateOkxPoolAccountInput 校验 dedicated/native/oil、标签、硬帽覆写及 >950 非阻塞警示', () => {
  const dedOk = validateOkxPoolAccountInput({
    kind: 'dedicated',
    label: '  子户-A  ',
    apiKey: 'okx-key-01',
    apiSecret: 'okx-sec-01',
    passphrase: 'valid-passphrase',
    maxEwySharesOverride: '',
    maxKoruSharesOverride: '',
  });
  assert.ok('payload' in dedOk);
  if ('payload' in dedOk) {
    assert.deepEqual(dedOk.payload, {
      kind: 'dedicated',
      label: '子户-A',
      apiKey: 'okx-key-01',
      apiSecret: 'okx-sec-01',
      passphrase: 'valid-passphrase',
      maxEwySharesOverride: null,
      maxKoruSharesOverride: null,
      enabled: true,
    });
    assert.deepEqual(dedOk.warnings, []);
  }

  const dedWarn = validateOkxPoolAccountInput({
    kind: 'dedicated',
    label: '子户-高帽',
    apiKey: 'okx-key-02',
    apiSecret: 'okx-sec-02',
    passphrase: 'valid-passphrase',
    maxEwySharesOverride: '1200',
    maxKoruSharesOverride: '40000',
    enabled: false,
  });
  assert.ok('payload' in dedWarn);
  if ('payload' in dedWarn) {
    assert.equal(dedWarn.payload.maxEwySharesOverride, 1200);
    assert.equal(dedWarn.payload.maxKoruSharesOverride, 40_000);
    assert.equal(dedWarn.payload.enabled, false);
    assert.equal(dedWarn.warnings.length, 1);
    assert.match(dedWarn.warnings[0], /950.*20×/);
  }

  for (const kind of ['native', 'oil']) {
    const platOk = validateOkxPoolAccountInput({
      kind,
      label: `平台-${kind}`,
      maxEwySharesOverride: '900',
      maxKoruSharesOverride: '50000',
    });
    assert.ok('payload' in platOk, `${kind} 账户无需填写专户密钥应放行`);
    if ('payload' in platOk) {
      assert.equal(platOk.payload.kind, kind);
      assert.equal('apiKey' in platOk.payload, false);
      assert.equal(platOk.payload.maxEwySharesOverride, 900);
      assert.deepEqual(platOk.warnings, []);
    }
  }

  // 非法输入均须拦截
  for (const bad of [
    { kind: 'invalid', label: 'A' },
    { kind: 'native', label: '' },
    { kind: 'native', label: '   ' },
    { kind: 'native', label: 'a'.repeat(33) },
    { kind: 'native', label: 'bad\nlabel' },
    { kind: 'native', label: 'bad\tlabel' },
    { kind: 'native', label: 'bad\x00label' },
    { kind: 'dedicated', label: '缺密钥', apiKey: '', apiSecret: 'sec', passphrase: 'valid-passphrase' },
    { kind: 'dedicated', label: '短密码', apiKey: 'k', apiSecret: 's', passphrase: 'short' },
    { kind: 'native', label: '零帽', maxEwySharesOverride: '0' },
    { kind: 'native', label: '负帽', maxEwySharesOverride: '-5' },
    { kind: 'native', label: '超帽', maxEwySharesOverride: '50001' },
    { kind: 'native', label: '非数帽', maxEwySharesOverride: '935股' },
    { kind: 'native', label: 'KORU超帽', maxKoruSharesOverride: '500001' },
    { kind: 'native', label: 'KORU零帽', maxKoruSharesOverride: '0' },
  ]) {
    const res = validateOkxPoolAccountInput(bad);
    assert.ok('error' in res, `非法池账户输入应拦截：${JSON.stringify(bad)}`);
  }
});

test('validateOkxPoolAccountPatchInput 与 validateOkxPoolDefaultsDraft 校验单号编辑、默认硬帽及 950 警示', () => {
  const patchClean = validateOkxPoolAccountPatchInput({
    label: '子户-B',
    enabled: true,
    maxEwySharesOverride: '950',
    maxKoruSharesOverride: '',
  });
  assert.ok('payload' in patchClean);
  if ('payload' in patchClean) {
    assert.deepEqual(patchClean.payload, {
      label: '子户-B',
      enabled: true,
      maxEwySharesOverride: 950,
      maxKoruSharesOverride: null,
    });
    assert.deepEqual(patchClean.warnings, []);
  }

  const patchWarn = validateOkxPoolAccountPatchInput({
    label: '子户-B',
    enabled: false,
    maxEwySharesOverride: '951',
    maxKoruSharesOverride: '25000',
  });
  assert.ok('payload' in patchWarn);
  if ('payload' in patchWarn) {
    assert.equal(patchWarn.warnings.length, 1);
    assert.match(patchWarn.warnings[0], /950.*20×/);
  }

  assert.ok('error' in validateOkxPoolAccountPatchInput({
    label: '',
    enabled: true,
    maxEwySharesOverride: '',
    maxKoruSharesOverride: '',
  }));
  assert.ok('error' in validateOkxPoolAccountPatchInput({
    label: '子户-B\r',
    enabled: true,
    maxEwySharesOverride: '',
    maxKoruSharesOverride: '',
  }));
  assert.ok('error' in validateOkxPoolAccountPatchInput({
    label: '子户-B',
    enabled: 'yes',
    maxEwySharesOverride: '',
    maxKoruSharesOverride: '',
  }));
  assert.ok('error' in validateOkxPoolAccountPatchInput({
    label: '子户-B',
    enabled: true,
    maxEwySharesOverride: '50001',
    maxKoruSharesOverride: '',
  }));

  const defOk = validateOkxPoolDefaultsDraft({
    poolFaultPolicy: 'pause_all',
    defaultMaxEwySharesPerAccount: '935',
    defaultMaxKoruSharesPerAccount: '50000',
    rebalanceBlockAboveTierLine: true,
  });
  assert.ok('payload' in defOk);
  if ('payload' in defOk) {
    assert.deepEqual(defOk.payload, {
      poolFaultPolicy: 'pause_all',
      defaultMaxEwySharesPerAccount: 935,
      defaultMaxKoruSharesPerAccount: 50_000,
      rebalanceBlockAboveTierLine: true,
    });
    assert.deepEqual(defOk.warnings, []);
  }

  const defWarn = validateOkxPoolDefaultsDraft({
    poolFaultPolicy: 'isolate_faulty',
    defaultMaxEwySharesPerAccount: '1000',
    defaultMaxKoruSharesPerAccount: '50000',
    rebalanceBlockAboveTierLine: false,
  });
  assert.ok('payload' in defWarn);
  if ('payload' in defWarn) {
    assert.equal(defWarn.warnings.length, 1);
    assert.match(defWarn.warnings[0], /950.*20×/);
  }

  for (const bad of [
    { poolFaultPolicy: 'unknown', defaultMaxEwySharesPerAccount: '935', defaultMaxKoruSharesPerAccount: '50000', rebalanceBlockAboveTierLine: true },
    { poolFaultPolicy: 'pause_all', defaultMaxEwySharesPerAccount: '', defaultMaxKoruSharesPerAccount: '50000', rebalanceBlockAboveTierLine: true },
    { poolFaultPolicy: 'pause_all', defaultMaxEwySharesPerAccount: '0', defaultMaxKoruSharesPerAccount: '50000', rebalanceBlockAboveTierLine: true },
    { poolFaultPolicy: 'pause_all', defaultMaxEwySharesPerAccount: '50001', defaultMaxKoruSharesPerAccount: '50000', rebalanceBlockAboveTierLine: true },
    { poolFaultPolicy: 'pause_all', defaultMaxEwySharesPerAccount: '935', defaultMaxKoruSharesPerAccount: '500001', rebalanceBlockAboveTierLine: true },
    { poolFaultPolicy: 'pause_all', defaultMaxEwySharesPerAccount: '935', defaultMaxKoruSharesPerAccount: '50000', rebalanceBlockAboveTierLine: 'true' },
  ]) {
    assert.ok('error' in validateOkxPoolDefaultsDraft(bad), `非法池默认配置应拦截：${JSON.stringify(bad)}`);
  }
});

test('二期 OkxKoruConfigDraft / parseOkxKoruConfigDraft / isOkxKoruConfigDraftDirty 完整支持池策略、默认硬帽与旧 mock 回退', () => {
  assert.equal(configToOkxKoruDraft, okxKoruConfigToDraft);

  const legacyConfig = {
    revision: 5,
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

  // 旧 mock 缺少二期字段时优雅回退默认值且判定为未脏
  const fromLegacy = configToOkxKoruDraft(legacyConfig);
  assert.equal(fromLegacy.poolFaultPolicy, 'pause_all');
  assert.equal(fromLegacy.defaultMaxEwySharesPerAccount, '935');
  assert.equal(fromLegacy.defaultMaxKoruSharesPerAccount, '50000');
  assert.equal(fromLegacy.rebalanceBlockAboveTierLine, true);
  assert.equal(isOkxKoruConfigDraftDirty(fromLegacy, legacyConfig), false);

  const parsedLegacy = parseOkxKoruConfigDraft(fromLegacy);
  assert.ok('payload' in parsedLegacy);
  if ('payload' in parsedLegacy) {
    assert.equal(parsedLegacy.payload.poolFaultPolicy, 'pause_all');
    assert.equal(parsedLegacy.payload.defaultMaxEwySharesPerAccount, 935);
    assert.equal(parsedLegacy.payload.defaultMaxKoruSharesPerAccount, 50_000);
    assert.equal(parsedLegacy.payload.rebalanceBlockAboveTierLine, true);
    assert.equal(parsedLegacy.payload.minAccountAvailMarginUsd, 0);
    assert.equal(parsedLegacy.payload.minMarginRatioAlarm, 0);
    assert.equal(parsedLegacy.payload.maxEntryBasisKoruBp, null);
    assert.equal(parsedLegacy.payload.maxDailyFundingKoruBp, null);
  }

  // 二期完整配置的脏态识别与还原
  const v2Config = {
    ...legacyConfig,
    poolFaultPolicy: 'pause_all',
    defaultMaxEwySharesPerAccount: 935,
    defaultMaxKoruSharesPerAccount: 50_000,
    rebalanceBlockAboveTierLine: true,
    minAccountAvailMarginUsd: 500,
    minMarginRatioAlarm: 3.5,
    maxEntryBasisKoruBp: 80,
    maxDailyFundingKoruBp: 25,
  };
  const v2Draft = okxKoruConfigToDraft(v2Config);
  assert.equal(isOkxKoruConfigDraftDirty(v2Draft, v2Config), false);

  assert.equal(isOkxKoruConfigDraftDirty({ ...v2Draft, poolFaultPolicy: 'isolate_faulty' }, v2Config), true);
  assert.equal(isOkxKoruConfigDraftDirty({ ...v2Draft, defaultMaxEwySharesPerAccount: '900' }, v2Config), true);
  assert.equal(isOkxKoruConfigDraftDirty({ ...v2Draft, defaultMaxKoruSharesPerAccount: '30000' }, v2Config), true);
  assert.equal(isOkxKoruConfigDraftDirty({ ...v2Draft, rebalanceBlockAboveTierLine: false }, v2Config), true);
  assert.equal(isOkxKoruConfigDraftDirty({ ...v2Draft, maxEntryBasisKoruBp: '' }, v2Config), true);

  const parsedEdited = parseOkxKoruConfigDraft({
    ...v2Draft,
    poolFaultPolicy: 'isolate_faulty',
    defaultMaxEwySharesPerAccount: '880',
    defaultMaxKoruSharesPerAccount: '45000',
    rebalanceBlockAboveTierLine: false,
  });
  assert.ok('payload' in parsedEdited);
  if ('payload' in parsedEdited) {
    assert.equal(parsedEdited.payload.poolFaultPolicy, 'isolate_faulty');
    assert.equal(parsedEdited.payload.defaultMaxEwySharesPerAccount, 880);
    assert.equal(parsedEdited.payload.defaultMaxKoruSharesPerAccount, 45_000);
    assert.equal(parsedEdited.payload.rebalanceBlockAboveTierLine, false);
    assert.equal(parsedEdited.payload.minAccountAvailMarginUsd, 500);
    assert.equal(parsedEdited.payload.minMarginRatioAlarm, 3.5);
    assert.equal(parsedEdited.payload.maxEntryBasisKoruBp, 80);
    assert.equal(parsedEdited.payload.maxDailyFundingKoruBp, 25);
  }

  // 非法二期配置字段须拦截
  assert.ok(validateOkxKoruConfigDraft({ poolFaultPolicy: 'bad_policy' }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ defaultMaxEwySharesPerAccount: 0 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ defaultMaxEwySharesPerAccount: 50_001 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ defaultMaxKoruSharesPerAccount: 0 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ defaultMaxKoruSharesPerAccount: 500_001 }) !== null);
  assert.ok(validateOkxKoruConfigDraft({ rebalanceBlockAboveTierLine: 'no' }) !== null);
  assert.ok('error' in parseOkxKoruConfigDraft({ ...v2Draft, defaultMaxEwySharesPerAccount: '' }));
  assert.ok('error' in parseOkxKoruConfigDraft({ ...v2Draft, defaultMaxKoruSharesPerAccount: '0' }));
});

test('L233 二期全部新增拒绝码（含 engine_stopping / position_revision_conflict / okx_account_changed）均命中专属中文处理指引', () => {
  const phase2Codes = [
    'duplicate_uid',
    'pool_empty',
    'no_enabled_accounts',
    'pool_all_capped',
    'pool_paused_by_fault',
    'pool_token_busy',
    'account_not_found',
    'account_disabled',
    'account_has_position',
    'account_cap_exceeded',
    'tier_950_cross_blocked',
    'tier_950_confirm_required',
    'account_label_duplicate',
    'pool_revision_conflict',
    'smp_same_master_conflict',
    'read_only_key_rejected',
    'account_id_required',
    'pool_full',
    'okx_account_changed',
    'engine_stopping',
    'position_revision_conflict',
  ];

  for (const code of phase2Codes) {
    const byCode = formatOkxKoruErrorHint({ status: 409, code, message: `reject:${code}` });
    assert.equal(typeof byCode, 'string');
    assert.ok(byCode.trim().length >= 12, `错误码 ${code} 须返回明确中文处理指引，实得：${byCode}`);
    assert.match(byCode, /[\u4e00-\u9fa5]/, `错误码 ${code} 指引须包含中文说明`);
    assert.equal(
      byCode.startsWith('状态冲突（409）：'),
      false,
      `错误码 ${code} 应命中专属指引而非通用 409 兜底，实得：${byCode}`,
    );

    // 仅在 message 携带错误码（无显式 code 字段）亦能准确命中专属中文指引
    const byMessage = formatOkxKoruErrorHint({ status: 409, message: `HTTP 409 ${code}` });
    assert.equal(
      byMessage.startsWith('状态冲突（409）：'),
      false,
      `错误码 ${code} 仅通过 message 传入时也应命中专属指引，实得：${byMessage}`,
    );
  }

  // FE-P2-6：okx_account_changed 须同时涵盖轮换 UID 不一致与并发凭据文件变更场景
  const changedHint = formatOkxKoruErrorHint({ status: 409, code: 'okx_account_changed', message: 'okx_account_changed' });
  assert.match(changedHint, /真实 UID 与原账户不一致/, 'okx_account_changed 须涵盖轮换 UID 不一致场景');
  assert.match(changedHint, /凭据文件在并发校验期间发生变更/, 'okx_account_changed 须涵盖并发凭据文件变更场景');

  const stoppingHint = formatOkxKoruErrorHint({ status: 503, code: 'engine_stopping', message: 'engine_stopping' });
  assert.match(stoppingHint, /停机|收敛/, 'engine_stopping 须提示子引擎正在停机或收敛');

  const posRevHint = formatOkxKoruErrorHint({ status: 409, code: 'position_revision_conflict', message: 'position_revision_conflict' });
  assert.match(posRevHint, /positionRevision|持仓|台账版本/, 'position_revision_conflict 须提示持仓版本冲突与刷新重演');
});

test('FE-P2-3：resolveCloseScopeQty 全池平仓排除 attention 账户并联动 validateOkxKoruCloseInput 判定上限与 fullClose', () => {
  const pool = {
    accounts: [
      { accountId: 'acc-a', positionStatus: 'open', status: 'capped', ewyQty: '935', koruQty: '623.33' },
      { accountId: 'acc-b', positionStatus: 'attention', status: 'attention', ewyQty: '660', koruQty: '400' },
      { accountId: 'slot-native', positionStatus: 'open', status: 'healthy', ewyQty: '300', koruQty: '200' },
      { accountId: 'acc-flat', positionStatus: 'flat', status: 'healthy', ewyQty: '0', koruQty: '0' },
    ],
  };
  const fallbackPos = { ewyQty: '1895', koruQty: '1223.33' };

  // 全池模式仅汇总 positionStatus === 'open'（935 + 300 = 1235），自动排除 attention 账户并报告跳过数
  const poolScope = resolveCloseScopeQty(pool, '', fallbackPos);
  assert.deepEqual(poolScope, {
    ewyQty: '1235',
    koruQty: '823.33',
    skippedAttentionCount: 1,
  });

  const baseCloseInput = {
    mode: 'qty',
    closeRatioPct: '50',
    ewyCloseQty: '1235',
    sliceEwyNotionalUsd: '5000',
    slippageBp: '35',
    maxChaseTicks: '5',
    maxRepostsPerSlice: '8',
    sliceIntervalSec: '2',
  };

  // 输入刚好等于可平上限 1235 -> 自动切 fullClose: true
  const exactFull = validateOkxKoruCloseInput(baseCloseInput, poolScope.ewyQty, poolScope.koruQty);
  assert.ok('payload' in exactFull, '等于排除 attention 后的可平上限须放行');
  if ('payload' in exactFull) {
    assert.equal(exactFull.payload.fullClose, true, '等于可平上限须自动判定 fullClose=true');
    assert.equal(exactFull.payload.ewyCloseQty, '1235');
  }

  // 输入部分股数 500 -> fullClose: false
  const partial = validateOkxKoruCloseInput({ ...baseCloseInput, ewyCloseQty: '500' }, poolScope.ewyQty, poolScope.koruQty);
  assert.ok('payload' in partial);
  if ('payload' in partial) {
    assert.equal(partial.payload.fullClose, false);
  }

  // 输入超出可平上限（试图覆盖 attention 账户的 660 股）-> 必须拦截
  const overflow = validateOkxKoruCloseInput({ ...baseCloseInput, ewyCloseQty: '1500' }, poolScope.ewyQty, poolScope.koruQty);
  assert.ok('error' in overflow, '超过排除 attention 后的可平股数上限须拦截');
  if ('error' in overflow) {
    assert.match(overflow.error, /1235/);
  }

  // 单号模式仅取选中单号持仓
  const singleScope = resolveCloseScopeQty(pool, 'acc-a', fallbackPos);
  assert.deepEqual(singleScope, { ewyQty: '935', koruQty: '623.33', skippedAttentionCount: 0 });

  // 无 pool（一期兼容回退）取 fallbackPosition
  const legacyScope = resolveCloseScopeQty(undefined, '', fallbackPos);
  assert.deepEqual(legacyScope, { ewyQty: '1895', koruQty: '1223.33', skippedAttentionCount: 0 });
});

test('FE-P2-2：calcAccountRebalanceAdvice 按单号持仓与双腿新鲜指数价实时核算偏离方向、名义与建议股数', () => {
  const cfg = {
    rebalanceMinDeltaUsd: 500,
    rebalanceMinDriftPct: 1.5,
    rebalanceForceDeltaUsd: 3_000,
  };
  const makeMarket = (ewyIdx, koruIdx, indexFresh = true, pastCutoff = false) => ({
    ewy: { indexPrice: ewyIdx, spec: { lotSz: '0.01' } },
    koru: { indexPrice: koruIdx, spec: { lotSz: '0.01' } },
    indexFresh,
    metrics: { pastCutoff },
  });

  // 需加多：target = 3 * 450 * 50 = 67500, current = 600 * 100 = 60000, delta = +7500 (+75 股, +11.11%)
  const addAdvice = calcAccountRebalanceAdvice(
    { label: '子户-B', positionStatus: 'open', ewyQty: '600', koruQty: '450' },
    makeMarket('100.00', '50.000'),
    cfg,
  );
  assert.equal(addAdvice.action, 'add_long_ewy');
  assert.equal(addAdvice.targetEwyIndexNotionalUsd, 67_500);
  assert.equal(addAdvice.currentEwyIndexNotionalUsd, 60_000);
  assert.equal(addAdvice.deltaEwyUsd, 7_500);
  assert.equal(addAdvice.deltaEwyShares, '75');
  assert.equal(addAdvice.driftPct, 11.11);
  assert.match(addAdvice.reason, /子户-B/);

  // 需减多：target = 3 * 500 * 50 = 75000, current = 850 * 100 = 85000, delta = -10000 (-100 股)
  const reduceAdvice = calcAccountRebalanceAdvice(
    { label: '主户-A', positionStatus: 'open', ewyQty: '850', koruQty: '500' },
    makeMarket('100.00', '50.000'),
    cfg,
  );
  assert.equal(reduceAdvice.action, 'reduce_long_ewy');
  assert.equal(reduceAdvice.targetEwyIndexNotionalUsd, 75_000);
  assert.equal(reduceAdvice.currentEwyIndexNotionalUsd, 85_000);
  assert.equal(reduceAdvice.deltaEwyUsd, -10_000);
  assert.equal(reduceAdvice.deltaEwyShares, '-100');

  // 死区内：hold
  const holdAdvice = calcAccountRebalanceAdvice(
    { label: '子户-B', positionStatus: 'open', ewyQty: '599', koruQty: '400' },
    makeMarket('100.00', '50.000'),
    cfg,
  );
  assert.equal(holdAdvice.action, 'hold');

  // 空仓：no_position
  const flatAdvice = calcAccountRebalanceAdvice(
    { label: '子户-B', positionStatus: 'flat', ewyQty: '0', koruQty: '0' },
    makeMarket('100.00', '50.000'),
    cfg,
  );
  assert.equal(flatAdvice.action, 'no_position');
  assert.equal(flatAdvice.targetEwyIndexNotionalUsd, null);

  // 指数过期：index_unavailable
  const staleAdvice = calcAccountRebalanceAdvice(
    { label: '子户-B', positionStatus: 'open', ewyQty: '600', koruQty: '450' },
    makeMarket('100.00', '50.000', false, false),
    cfg,
  );
  assert.equal(staleAdvice.action, 'index_unavailable');

  // 已过切价：加多阻断为 past_cutoff，减多放行 reduce_long_ewy
  const cutoffAdd = calcAccountRebalanceAdvice(
    { label: '子户-B', positionStatus: 'open', ewyQty: '600', koruQty: '450' },
    makeMarket('100.00', '50.000', true, true),
    cfg,
  );
  assert.equal(cutoffAdd.action, 'past_cutoff');

  const cutoffReduce = calcAccountRebalanceAdvice(
    { label: '主户-A', positionStatus: 'open', ewyQty: '850', koruQty: '500' },
    makeMarket('100.00', '50.000', true, true),
    cfg,
  );
  assert.equal(cutoffReduce.action, 'reduce_long_ewy');
});
