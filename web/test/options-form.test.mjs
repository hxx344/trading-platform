import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractError } from '../../src/contracts.ts';
import { optionsViews } from '../../src/service/options.ts';
import { api } from '../src/api.ts';
import {
  customPreviewBody,
  deskCloseBlocker,
  deskOpenBlocker,
  fallbackStrategyExpiry,
  hedgePlanLines,
  hedgeTaskLine,
  legWord,
  parseCustomHedge,
  parseCustomStrategyJson,
  parseOptionSymbolMeta,
  payoffCurve,
  planBody,
  resolveChainRequestExpiry,
  rfqCancelProblem,
  rfqCreateProblem,
  rfqStrategyLabel,
  strategyName,
  sumCustomOptionQty,
  validateCustomDraft,
} from '../src/options/options-form.ts';
import {
  aiPlanAccess,
  aiProposalPlanBlocker,
  aiRefreshBlocker,
  aiSettingsSaveBlocker,
} from '../src/options/options-ai-form.ts';

function capturedViews() {
  const calls = [];
  const engine = {
    createPlan: async request => {
      calls.push({ kind: 'plan', request });
      return { planId: 'a'.repeat(32) };
    },
    startTask: async request => {
      calls.push({ kind: 'start', request });
      return {};
    },
    customPreview: async request => {
      calls.push({ kind: 'preview', request });
      return { preview: null, warnings: [] };
    },
  };
  return { calls, views: optionsViews(engine) };
}

test('parseOptionSymbolMeta 解析期权合约代码与到期时间戳', () => {
  const putUsdt = parseOptionSymbolMeta('BTC-25DEC26-47000-P-USDT');
  assert.deepEqual(putUsdt, {
    expiryTag: '25DEC26',
    expiryMs: Date.UTC(2026, 11, 25, 8, 0, 0),
    strike: 47_000,
    optionType: 'Put',
  });

  const bareCall = parseOptionSymbolMeta(' btc-15nov26-102000-c ');
  assert.deepEqual(bareCall, {
    expiryTag: '15NOV26',
    expiryMs: Date.UTC(2026, 10, 15, 8, 0, 0),
    strike: 102_000,
    optionType: 'Call',
  });

  const usdcPut = parseOptionSymbolMeta('BTC-01JAN27-50000-P-USDC');
  assert.deepEqual(usdcPut, {
    expiryTag: '01JAN27',
    expiryMs: Date.UTC(2027, 0, 1, 8, 0, 0),
    strike: 50_000,
    optionType: 'Put',
  });

  for (const bad of ['', 'ETH-25DEC26-4000-P-USDT', 'BTC-25DEC26-45000-X', 'BTC-25DEC26-0-P', 'BTC-25DEC26-45000-P-EUR']) {
    assert.equal(parseOptionSymbolMeta(bad), null, `应拒绝 ${bad}`);
  }
});

test('sumCustomOptionQty 与 parseCustomHedge 校验总数量与固定目标永续边界', () => {
  assert.equal(sumCustomOptionQty([{ qty: '1' }, { qty: '0.5' }]), '1.5');
  assert.equal(sumCustomOptionQty([]), null);
  assert.equal(sumCustomOptionQty([{ qty: '0' }]), null);

  assert.deepEqual(parseCustomHedge('off', '0.5', '1'), { hedge: null, error: null });
  assert.deepEqual(parseCustomHedge('Sell', ' 0.7300 ', '2'), { hedge: { side: 'Sell', qty: '0.73' }, error: null });
  assert.deepEqual(parseCustomHedge('Buy', '1', '1'), { hedge: { side: 'Buy', qty: '1' }, error: null });

  const neg = parseCustomHedge('Sell', '-0.73', '2');
  assert.equal(neg.hedge, null);
  assert.match(neg.error, /正数/);

  const over = parseCustomHedge('Sell', '2.01', '2');
  assert.equal(over.hedge, null);
  assert.match(over.error, /不能超过期权各腿计划数量之和/);

  const beforeLegs = parseCustomHedge('Sell', '0.5', null);
  assert.deepEqual(beforeLegs, { hedge: { side: 'Sell', qty: '0.5' }, error: null });
  const missingLegsDraft = validateCustomDraft([], 'Sell', '0.5');
  assert.match(missingLegsDraft.error, /请添加 1 到 4 条合约腿/);
});

test('parseCustomStrategyJson 支持三个迁移示例且对畸形 JSON 给出清晰中文报错', () => {
  // 迁移示例：B1' / B1 / B2（若实盘使用其他到期日，仅需替换符号中的到期标签）
  const migrations = [
    {
      name: "B1'",
      json: JSON.stringify({
        legs: [
          { symbol: 'BTC-25DEC26-47000-P-USDT', side: 'Sell', qty: '1' },
          { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' },
        ],
        hedge: { side: 'Sell', qty: '0.73' },
      }),
      expectedTotal: '2',
    },
    {
      name: 'B1',
      json: JSON.stringify({
        legs: [
          { symbol: 'BTC-25DEC26-48000-P-USDT', side: 'Sell', qty: '1' },
          { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' },
        ],
        hedge: { side: 'Sell', qty: '0.79' },
      }),
      expectedTotal: '2',
    },
    {
      name: 'B2',
      json: JSON.stringify({
        legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' }],
        hedge: { side: 'Sell', qty: '0.31' },
      }),
      expectedTotal: '1',
    },
  ];

  for (const item of migrations) {
    const parsed = parseCustomStrategyJson(item.json);
    assert.equal(parsed.ok, true, `${item.name} 应通过解析`);
    if (parsed.ok) {
      assert.equal(sumCustomOptionQty(parsed.legs), item.expectedTotal);
      assert.ok(parsed.hedge && parsed.hedge.side === 'Sell');
    }
  }

  const noHedge = parseCustomStrategyJson(JSON.stringify({
    legs: [{ symbol: '  btc-15nov26-102000-c ', side: 'buy', qty: '01.2500' }],
    hedge: null,
  }));
  assert.deepEqual(noHedge, {
    ok: true,
    legs: [{ symbol: 'BTC-15NOV26-102000-C', side: 'Buy', qty: '1.25' }],
    hedge: null,
  });

  const invalidCases = [
    ['', /先粘贴/],
    ['{bad json', /JSON 格式无效/],
    ['[]', /须为对象/],
    ['{}', /缺少 legs/],
    ['{"legs":[]}', /1 到 4 条合约腿/],
    [JSON.stringify({
      legs: Array.from({ length: 5 }, (_, i) => ({ symbol: `BTC-25DEC26-${40000 + i * 1000}-P-USDT`, side: 'Buy', qty: '0.1' })),
    }), /1 到 4 条合约腿/],
    [JSON.stringify({ legs: [{ symbol: 'ETH-25DEC26-3000-P-USDT', side: 'Buy', qty: '1' }] }), /合约格式无效/],
    [JSON.stringify({
      legs: [
        { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Buy', qty: '1' },
        { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' },
      ],
    }), /重复合约/],
    [JSON.stringify({ legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Hold', qty: '1' }] }), /方向无效/],
    [JSON.stringify({ legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '0' }] }), /数量无效/],
    [JSON.stringify({ legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' }], hedge: 'Sell' }), /hedge 字段/],
    [JSON.stringify({
      legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' }],
      hedge: { side: 'Short', qty: '0.5' },
    }), /hedge\.side/],
    [JSON.stringify({
      legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' }],
      hedge: { side: 'Sell', qty: '-0.31' },
    }), /不能填负数/],
    [JSON.stringify({
      legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' }],
      hedge: { side: 'Sell', qty: '1.01' },
    }), /超过期权各腿计划数量之和/],
  ];

  for (const [raw, pattern] of invalidCases) {
    const res = parseCustomStrategyJson(raw);
    assert.equal(res.ok, false, `应拒绝：${raw}`);
    if (!res.ok) assert.match(res.error, pattern, `错误提示不匹配：${res.error}`);
  }
});

test('validateCustomDraft、customPreviewBody 与 planBody 通过服务端 views 契约校验', async () => {
  const draft = validateCustomDraft(
    [
      { symbol: 'btc-25dec26-47000-p-usdt', side: 'Sell', qty: '01' },
      { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1.0' },
    ],
    'Sell',
    '0.730',
  );
  assert.equal(draft.error, null);
  assert.equal(draft.plannedOptionQty, '2');
  assert.deepEqual(draft.legs, [
    { symbol: 'BTC-25DEC26-47000-P-USDT', side: 'Sell', qty: '1' },
    { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' },
  ]);
  assert.deepEqual(draft.hedge, { side: 'Sell', qty: '0.73' });

  const dup = validateCustomDraft(
    [
      { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Buy', qty: '1' },
      { symbol: 'btc-25dec26-45000-p-usdt', side: 'Sell', qty: '1' },
    ],
    'off',
    '',
  );
  assert.match(dup.error, /重复合约/);

  const { calls, views } = capturedViews();
  await views.customPreview(customPreviewBody(draft.legs, draft.hedge));
  await views.plan(planBody('open', '0', 'manual_custom', null, null, draft.legs, draft.hedge));
  await views.plan(planBody('open', '0', 'manual_custom', null, null, draft.legs, null));
  assert.deepEqual(calls, [
    { kind: 'preview', request: { legs: draft.legs, hedge: draft.hedge } },
    { kind: 'plan', request: { operation: 'open', mode: 'manual_custom', customLegs: draft.legs, customHedge: draft.hedge } },
    { kind: 'plan', request: { operation: 'open', mode: 'manual_custom', customLegs: draft.legs } },
  ]);

  await assert.rejects(() => views.customPreview({ legs: [] }), ContractError);
  await assert.rejects(() => views.customPreview({
    legs: [{ symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', qty: '1' }],
    hedge: { side: 'Sell', qty: '1.2' },
  }), ContractError);
  await assert.rejects(() => views.plan({
    operation: 'open',
    mode: 'manual_custom',
    quantity: '1',
    legs: draft.legs,
  }), ContractError);
  await assert.rejects(() => views.plan({
    operation: 'open',
    mode: 'manual_custom',
    proposalId: '1'.repeat(16),
    legs: draft.legs,
  }), ContractError);
});

test('固定目标永续文案、策略标签、RFQ 拦阻与单到期 CustomPreview 盈亏曲线', () => {
  assert.equal(strategyName('manual_custom'), '自定义组合');
  assert.equal(legWord('manual_custom'), '自定义组合');
  assert.equal(rfqStrategyLabel('manual_custom'), '自定义组合 · 请在执行台下单');
  assert.match(rfqCreateProblem(null, '0.1', 'manual_custom'), /自定义组合不走组合询价/);

  const exp1 = Date.UTC(2026, 11, 18, 8);
  const exp2 = Date.UTC(2026, 11, 25, 8);
  const now = Date.UTC(2026, 11, 11, 0);
  assert.equal(fallbackStrategyExpiry('manual_custom', [exp1, exp2], now), exp1);
  assert.equal(resolveChainRequestExpiry(null, exp2, 'manual_custom', [exp1, exp2]), exp2);

  const planLines = hedgePlanLines({
    symbol: 'BTCUSDT',
    side: 'Sell',
    ratioPct: undefined,
    fixedTargetQty: '0.73',
    plannedOptionQty: '2',
    targetQty: '0.73',
    heldQty: '-0.2',
    orderQty: '0.53',
    referencePrice: 90_000,
    notionalUsd: 47_700,
    note: null,
  });
  assert.equal(planLines.order, '卖出开空 0.53 BTC');
  assert.match(planLines.detail, /固定目标 0\.73 BTC，按期权实际成交比例缩放/);
  assert.match(planLines.detail, /现有持仓 空 0\.2/);

  const skippedPlan = hedgePlanLines({
    symbol: 'BTCUSDT',
    side: 'Sell',
    fixedTargetQty: '0.73',
    plannedOptionQty: '2',
    targetQty: '0.73',
    heldQty: '0.5',
    orderQty: '0',
    referencePrice: null,
    notionalUsd: null,
    note: '已有反向持仓',
  });
  assert.equal(skippedPlan.order, '不下单');

  const taskLine = hedgeTaskLine({
    symbol: 'BTCUSDT',
    side: 'Sell',
    fixedTargetQty: '0.73',
    plannedOptionQty: '2',
    optionQty: '1',
    targetQty: '0.365',
    heldQty: '0',
    orderQty: '0.365',
    price: 90_000,
    orderId: 'tph-1',
    status: 'filled',
    filledQty: '0.365',
    avgPrice: 90_100,
    note: null,
    settledAt: 1_000,
  });
  assert.equal(taskLine.label, '已成交');
  assert.equal(taskLine.tone, 'profit');
  assert.match(taskLine.detail, /固定目标 0\.73 BTC（期权成交 1\/2）/);
  assert.match(taskLine.detail, /目标 0\.365/);

  const curve = payoffCurve({
    netCreditUsd: 1_200,
    index: 46_000,
    legs: [
      { symbol: 'BTC-25DEC26-47000-P-USDT', side: 'Sell', optionType: 'Put', strike: 47_000, qty: '1', bid: 700, ask: 750 },
      { symbol: 'BTC-25DEC26-45000-P-USDT', side: 'Sell', optionType: 'Put', strike: 45_000, qty: '1', bid: 490, ask: 520 },
    ],
  });
  assert.ok(curve);
  assert.equal(curve.samples.length, 121);
  assert.ok(curve.breakevens.length === 1);
  // At 45400: 1200 - (47000-45400) - (0) = -400; at 45600: 1200 - 1400 = -200; breakeven at 45800: 1200 - 1200 = 0
  assert.ok(Math.abs(curve.breakevens[0] - 45_800) < 30);
});

test('/api/options/custom-preview 在请求层按只读查询处理（超时提示只读重试，不按写操作报错）', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    await assert.rejects(
      () => api('/api/options/custom-preview', { body: { legs: [{ symbol: 'BTC-25DEC26-47000-P-USDT', side: 'Sell', qty: '1' }] }, timeoutMs: 15 }),
      error => error instanceof Error && /数据读取超时，稍后自动重试/.test(error.message),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('P2-15 期权执行台、组合询价与 AI 提案禁用按钮动态阻断原因与可点态严格一致', () => {
  const readyOpen = {
    preparing: null,
    busy: false,
    marketStale: false,
    stateProblem: null,
    marketReadProblem: null,
    riskChecked: true,
    isManualCustom: false,
    customSyncProblem: null,
    customDraftError: null,
    customMarketIssue: null,
    customPreviewLoading: false,
    customPreviewError: null,
    customRiskProblem: null,
    hasCustomPreview: false,
    hasPreview: true,
    previewReadIssue: null,
    riskProblem: null,
    hasValidQuantity: true,
    trackedGroupCount: 0,
    hedgeWanted: false,
    hasValidHedgeRatio: false,
  };
  assert.equal(deskOpenBlocker(readyOpen), null);
  assert.match(deskOpenBlocker({ ...readyOpen, riskChecked: false }) ?? '', /风险核对确认/);
  assert.match(deskOpenBlocker({ ...readyOpen, riskProblem: '只在周五（UTC）开仓', riskChecked: false }) ?? '', /只在周五.*风险核对确认/);
  assert.match(deskOpenBlocker({ ...readyOpen, trackedGroupCount: 1 }) ?? '', /已有跟踪持仓/);
  assert.match(deskOpenBlocker({ ...readyOpen, hedgeWanted: true, hasValidHedgeRatio: false }) ?? '', /1 到 100 的整数/);
  assert.match(deskOpenBlocker({ ...readyOpen, isManualCustom: true, customDraftError: '请添加 1 到 4 条合约腿' }) ?? '', /1 到 4 条合约腿/);
  assert.equal(deskOpenBlocker({ ...readyOpen, isManualCustom: true, hasCustomPreview: true }), null);

  assert.equal(deskCloseBlocker({ preparing: null, busy: false, trackedGroupCount: 1, stateProblem: null, marketStale: false, marketReadProblem: null }), null);
  assert.match(deskCloseBlocker({ preparing: null, busy: false, trackedGroupCount: 0, stateProblem: null, marketStale: false, marketReadProblem: null }) ?? '', /没有已跟踪的持仓/);
  assert.match(deskCloseBlocker({ preparing: null, busy: true, trackedGroupCount: 1, stateProblem: null, marketStale: false, marketReadProblem: null }) ?? '', /未结束/);
  assert.match(deskCloseBlocker({ preparing: null, busy: false, trackedGroupCount: 1, stateProblem: null, marketStale: true, marketReadProblem: null }) ?? '', /行情已过期/);

  const activeRfq = { rfqId: 'rfq-1', status: 'Active', selectedQuoteId: null };
  assert.equal(rfqCancelProblem({ rfq: activeRfq, canceling: false, sending: false, offline: false }), null);
  assert.match(rfqCancelProblem({ rfq: null, canceling: false, sending: false, offline: false }) ?? '', /没有可取消/);
  assert.match(rfqCancelProblem({ rfq: { ...activeRfq, selectedQuoteId: 'q-1' }, canceling: false, sending: false, offline: false }) ?? '', /不能撤回/);
  assert.match(rfqCancelProblem({ rfq: activeRfq, canceling: false, sending: false, offline: true }) ?? '', /离线/);

  assert.equal(aiRefreshBlocker({ stale: false, staleReason: '', busyAction: null, available: true, storeError: null, marketStale: false }), null);
  assert.match(aiRefreshBlocker({ stale: false, staleReason: '', busyAction: null, available: false, storeError: 'readonly', marketStale: true }) ?? '', /存储不可用.*期权行情已过期/);

  const aiReady = {
    available: true,
    requestedAt: 1_000,
    now: 1_000,
    account: { busy: false },
    latest: {
      proposal: { id: 'p1', status: 'active', expiresAt: 10_000, validationErrors: [] },
      live: { executable: true, blockers: [] },
    },
  };
  assert.equal(aiPlanAccess(aiReady, false, 2_000).canStart, true);
  assert.equal(aiProposalPlanBlocker(aiReady, false, '', 2_000, null), null);
  assert.match(aiProposalPlanBlocker(aiReady, false, '', 12_000, null) ?? '', /已过期/);
  const blockedLive = { ...aiReady, latest: { ...aiReady.latest, live: { executable: false, blockers: ['超出保证金上限'] } } };
  assert.equal(aiPlanAccess(blockedLive, false, 2_000).canStart, false);
  assert.equal(aiProposalPlanBlocker(blockedLive, false, '', 2_000, null), '超出保证金上限');

  assert.equal(aiSettingsSaveBlocker({ stale: false, staleReason: '', dirty: false, busyAction: null, available: true }), '尚未修改设置');
  assert.equal(aiSettingsSaveBlocker({ stale: false, staleReason: '', dirty: true, busyAction: null, available: true }), null);
});
