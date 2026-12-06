import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNWIND_ORDER_STATE_LABELS, UNWIND_PREFS_STORAGE_KEY, UNWIND_STATUS_LABELS, clearSymbolUnwindPrefs,
  defaultUnwindDraft, draftFromTaskConfig, formatSpreadSummary, mergePairUnwindPrefs, parseStoredUnwindPrefs,
  parseUnwindPreviewBody, resolveDefaultUnwindSymbol, resolveUnwindDraft, saveLastUnwindSymbol,
  saveSymbolUnwindPrefs, serializeStoredUnwindPrefs, unwindConfirmText, unwindDraftEquals,
} from '../src/unwind-form.ts';

test('默认表单按持仓规模计算单笔量并填充初始参数', () => {
  const big = defaultUnwindDraft({
    symbol: 'XAGUSD1', longPairSide: 'long', shortPairSide: 'short', longQty: '13147', longPositionSide: 'LONG',
    shortQty: '13463.57', shortPositionSide: 'SHORT', markPrice: '44.05', initialGap: '31.65',
  });
  assert.equal(big.symbol, 'XAGUSD1');
  assert.equal(big.mode, 'flatten');
  assert.equal(big.timeInForce, 'GTX');
  assert.equal(big.markGuard, true);
  assert.equal(big.clipQty, '300');
  assert.equal(big.maxImbalanceQty, '600');
  assert.equal(big.minGapTicks, '1');
  assert.equal(big.intervalSec, '3');

  const tiny = defaultUnwindDraft({
    symbol: 'BTCUSD1', longPairSide: 'long', shortPairSide: 'short', longQty: '0.5', longPositionSide: 'LONG',
    shortQty: '0.5', shortPositionSide: 'SHORT', markPrice: '90000', initialGap: '0',
  });
  assert.equal(tiny.clipQty, '0.1');
  assert.equal(tiny.maxImbalanceQty, '0.2');

  const micro = defaultUnwindDraft({
    symbol: 'BTCUSD1', longPairSide: 'long', shortPairSide: 'short', longQty: '0.0002', longPositionSide: 'LONG',
    shortQty: '0.0002', shortPositionSide: 'SHORT', markPrice: '90000', initialGap: '0',
  });
  assert.equal(micro.clipQty, '0.00004');
  assert.equal(micro.maxImbalanceQty, '0.00008');
});

test('表单校验拒绝无效数值与非法边界并生成后端兼容请求体', () => {
  const draft = {
    symbol: 'XAGUSD1',
    mode: 'symmetric',
    timeInForce: 'GTX',
    markGuard: true,
    targetQty: '5000',
    clipQty: '300',
    maxImbalanceQty: '500',
    improveTicks: '1',
    skewTicks: '2',
    minGapTicks: '1',
    intervalSec: '3',
  };
  const ok = parseUnwindPreviewBody('xau', draft);
  assert.deepEqual(ok, {
    pairId: 'xau',
    symbol: 'XAGUSD1',
    mode: 'symmetric',
    timeInForce: 'GTX',
    markGuard: true,
    targetQty: '5000',
    clipQty: '300',
    maxImbalanceQty: '500',
    improveTicks: 1,
    skewTicks: 2,
    minGapTicks: 1,
    intervalMs: 3_000,
  });

  const hiddenReq = parseUnwindPreviewBody('xau', { ...draft, timeInForce: 'HIDDEN', markGuard: false });
  assert.equal(hiddenReq.timeInForce, 'HIDDEN');
  assert.equal(hiddenReq.markGuard, false);

  assert.deepEqual(parseUnwindPreviewBody('xau', { ...draft, symbol: '' }), { error: '请选择要平仓的合约' });
  assert.deepEqual(parseUnwindPreviewBody('xau', { ...draft, maxImbalanceQty: '200' }), { error: '最大净敞口不能小于单笔挂单量' });
  assert.deepEqual(parseUnwindPreviewBody('xau', { ...draft, minGapTicks: '0' }), { error: '最小防自成交间距须为 1 至 50 的整数' });
  assert.deepEqual(parseUnwindPreviewBody('xau', { ...draft, improveTicks: '6' }), { error: '内缩跳动点须为 0 至 5 的整数' });
  assert.deepEqual(parseUnwindPreviewBody('xau', { ...draft, intervalSec: '1' }), { error: '轮询间隔须为 1.5 至 30 秒' });
  assert.deepEqual(parseUnwindPreviewBody('xau', { ...draft, targetQty: '-1' }), { error: '目标平仓量须为正数' });
});

test('确认文案与状态标签、价差摘要正确渲染', () => {
  const text = unwindConfirmText({
    previewId: 'p1',
    pairId: 'xau',
    symbol: 'XAGUSD1',
    quoteAsset: 'USD1',
    expiresAt: 0,
    config: { mode: 'flatten', targetQty: null, clipQty: '300', maxImbalanceQty: '500', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3000 },
    rule: { symbol: 'XAGUSD1', tickSize: '0.01', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '100000', minNotional: '5', quoteAsset: 'USD1' },
    longPairSide: 'long',
    shortPairSide: 'short',
    longQty: '13147',
    longPositionSide: 'LONG',
    shortQty: '13463.57',
    shortPositionSide: 'SHORT',
    sellTargetQty: '13147',
    buyTargetQty: '13463.57',
    initialGap: '316.57',
    extBid: '44.02',
    extBidQty: '1000',
    extAsk: '44.10',
    extAskQty: '2000',
    markPrice: '44.05',
    spread: '0.08',
    initialQuotes: { sellPrice: '44.09', sellQty: '183.43', buyPrice: '44.05', buyQty: '300', pauseReason: { buy: null, sell: null } },
    notes: [],
  });
  assert.ok(text.includes('XAGUSD1'));
  assert.ok(text.includes('A 多侧 13147 / B 空侧 13463.57'));
  assert.ok(text.includes('44.09 × 183.43'));
  assert.ok(text.includes('44.05 × 300'));
  assert.ok(text.includes('Post-Only (GTX)'));
  assert.ok(text.includes('挂单方式：GTX（Post-Only 仅挂单）'));
  assert.ok(text.includes('标记价防毒流：开启（按标记价防毒流）'));
  assert.ok(text.includes('标记价 44.05'));

  const hiddenText = unwindConfirmText({
    previewId: 'p1h',
    pairId: 'xau',
    symbol: 'XAGUSD1',
    quoteAsset: 'USD1',
    expiresAt: 0,
    config: { mode: 'flatten', timeInForce: 'HIDDEN', markGuard: false, targetQty: null, clipQty: '300', maxImbalanceQty: '500', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3000 },
    rule: { symbol: 'XAGUSD1', tickSize: '0.01', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '100000', minNotional: '5', quoteAsset: 'USD1' },
    longPairSide: 'long',
    shortPairSide: 'short',
    longQty: '13147',
    longPositionSide: 'LONG',
    shortQty: '13463.57',
    shortPositionSide: 'SHORT',
    sellTargetQty: '13147',
    buyTargetQty: '13463.57',
    initialGap: '316.57',
    extBid: '44.02',
    extBidQty: '1000',
    extAsk: '44.10',
    extAskQty: '2000',
    spread: '0.08',
    initialQuotes: { sellPrice: '44.09', sellQty: '183.43', buyPrice: '44.05', buyQty: '300', pauseReason: { buy: null, sell: null } },
    notes: [],
  });
  assert.ok(hiddenText.includes('HIDDEN（隐藏单，盘口不可见）'));
  assert.ok(hiddenText.includes('无交易所级 Post-Only 保护'));
  assert.ok(hiddenText.includes('标记价防毒流：关闭（仅按外部盘口）'));

  const reversedText = unwindConfirmText({
    previewId: 'p2',
    pairId: 'xau',
    symbol: 'XAUUSD1',
    quoteAsset: 'USD1',
    expiresAt: 0,
    config: { mode: 'flatten', targetQty: null, clipQty: '10', maxImbalanceQty: '20', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3000 },
    rule: { symbol: 'XAUUSD1', tickSize: '0.1', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '1000', minNotional: '5', quoteAsset: 'USD1' },
    longPairSide: 'short',
    shortPairSide: 'long',
    longQty: '12',
    longPositionSide: 'LONG',
    shortQty: '12.5',
    shortPositionSide: 'SHORT',
    sellTargetQty: '12',
    buyTargetQty: '12.5',
    initialGap: '0.5',
    extBid: '2700',
    extBidQty: '5',
    extAsk: '2701',
    extAskQty: '5',
    spread: '1',
    initialQuotes: { sellPrice: '2700.9', sellQty: '10', buyPrice: '2700.3', buyQty: '10', pauseReason: { buy: null, sell: null } },
    notes: [],
  });
  assert.ok(reversedText.includes('B 多侧 12 / A 空侧 12.5'));
  assert.ok(reversedText.includes('B 平多卖单'));
  assert.ok(reversedText.includes('A 平空买单'));

  assert.deepEqual(formatSpreadSummary({ realizedSpread: '0.04', realizedMatchedQty: '600', realizedPnlEstimate: '24', quoteAsset: 'USD1' }), {
    text: '实现价差 +0.04 USD1（约 +24.00 USD1）',
    tone: 'mint',
  });
  assert.deepEqual(formatSpreadSummary({ realizedSpread: '-0.01', realizedMatchedQty: '300', realizedPnlEstimate: '-3', quoteAsset: 'USD1' }), {
    text: '实现价差 -0.01 USD1（约 -3.00 USD1）',
    tone: 'amber',
  });
  assert.equal(formatSpreadSummary({ realizedSpread: null, realizedMatchedQty: '0', realizedPnlEstimate: null, quoteAsset: 'USD1' }).tone, 'muted');

  for (const k of ['running', 'pausing', 'paused', 'stopping', 'halted', 'completed', 'canceled']) assert.ok(UNWIND_STATUS_LABELS[k]);
  for (const k of ['prepared', 'sending', 'open', 'canceling', 'unknown', 'filled', 'canceled', 'expired', 'rejected', 'not-sent', 'not-created']) assert.ok(UNWIND_ORDER_STATE_LABELS[k]);
});

const XAG_CANDIDATE = {
  symbol: 'XAGUSD1', longPairSide: 'long', shortPairSide: 'short', longQty: '12730', longPositionSide: 'LONG',
  shortQty: '12730', shortPositionSide: 'SHORT', markPrice: '43.20', initialGap: '0',
};

const XAU_CANDIDATE = {
  symbol: 'XAUUSD1', longPairSide: 'short', shortPairSide: 'long', longQty: '12', longPositionSide: 'LONG',
  shortQty: '12', shortPositionSide: 'SHORT', markPrice: '2700', initialGap: '0',
};

function makeTask(id, symbol, config, createdAt = 1000) {
  return {
    id,
    pairId: 'xau',
    symbol,
    quoteAsset: 'USD1',
    tickSize: '0.01',
    quantityStep: '0.01',
    minQuantity: '0.01',
    status: 'completed',
    config,
    sellLong: { account: '***b408', pairSide: 'long', positionSide: 'LONG', initialQty: '200', targetQty: '200', actualQty: '200', filledQty: '200', remainingQty: '0', avgPrice: '43.2', filledNotional: '8640', pauseReason: null },
    buyShort: { account: '***efa1', pairSide: 'short', positionSide: 'SHORT', initialQty: '200', targetQty: '200', actualQty: '200', filledQty: '200', remainingQty: '0', avgPrice: '43.203', filledNotional: '8640.6', pauseReason: null },
    netFilledGap: '0',
    realizedSpread: '-0.003',
    realizedMatchedQty: '200',
    realizedPnlEstimate: '-0.6',
    market: null,
    reason: null,
    consecutiveGtxMisses: 0,
    createdAt,
    updatedAt: createdAt + 1000,
    closedAt: createdAt + 1000,
  };
}

test('历史任务配置转换与小数轮询间隔格式化', () => {
  const sym = draftFromTaskConfig('XAGUSD1', {
    mode: 'symmetric',
    timeInForce: 'HIDDEN',
    markGuard: false,
    targetQty: '200',
    clipQty: '20',
    maxImbalanceQty: '60',
    improveTicks: 2,
    skewTicks: 3,
    minGapTicks: 2,
    intervalMs: 2250,
  });
  assert.deepEqual(sym, {
    symbol: 'XAGUSD1',
    mode: 'symmetric',
    timeInForce: 'HIDDEN',
    markGuard: false,
    targetQty: '200',
    clipQty: '20',
    maxImbalanceQty: '60',
    improveTicks: '2',
    skewTicks: '3',
    minGapTicks: '2',
    intervalSec: '2.25',
  });

  // 兼容旧任务省略 timeInForce / markGuard，以及 flatten 下保留非空 targetQty 的冗余保护
  const legacyFlatten = draftFromTaskConfig('XAGUSD1', {
    mode: 'flatten',
    targetQty: '999',
    clipQty: '45',
    maxImbalanceQty: '50',
    improveTicks: 1,
    skewTicks: 2,
    minGapTicks: 1,
    intervalMs: 3000,
  });
  assert.equal(legacyFlatten.timeInForce, 'GTX');
  assert.equal(legacyFlatten.markGuard, true);
  assert.equal(legacyFlatten.targetQty, '');
  assert.equal(legacyFlatten.intervalSec, '3');

  const symNoTarget = draftFromTaskConfig('XAUUSD1', {
    mode: 'symmetric',
    targetQty: null,
    clipQty: '2',
    maxImbalanceQty: '4',
    improveTicks: 0,
    skewTicks: 0,
    minGapTicks: 1,
    intervalMs: 10000,
  });
  assert.equal(symNoTarget.targetQty, '');
  assert.equal(symNoTarget.intervalSec, '10');
});

test('localStorage 偏好解析容错并局部丢弃损坏条目', () => {
  assert.deepEqual(parseStoredUnwindPrefs(null), { version: 1, pairs: {} });
  assert.deepEqual(parseStoredUnwindPrefs('{broken'), { version: 1, pairs: {} });
  assert.deepEqual(parseStoredUnwindPrefs('{"version":2,"pairs":{}}'), { version: 1, pairs: {} });

  const mixed = JSON.stringify({
    version: 1,
    pairs: {
      xau: {
        lastSymbol: 'XAGUSD1',
        lastSymbolBaseTaskId: 't-1',
        symbols: {
          XAGUSD1: {
            mode: 'flatten',
            timeInForce: 'GTX',
            markGuard: true,
            targetQty: 'leftover-must-clear',
            clipQty: '20',
            maxImbalanceQty: '60',
            improveTicks: '2',
            skewTicks: '2',
            minGapTicks: '1',
            intervalSec: '3',
            baseTaskId: 't-1',
          },
          BAD_SYM: {
            mode: 'symmetric',
            timeInForce: 'GTX',
            markGuard: true,
            targetQty: '',
            clipQty: '50',
            maxImbalanceQty: '10', // 非法：敞口小于单笔
            improveTicks: '1',
            skewTicks: '2',
            minGapTicks: '1',
            intervalSec: '3',
            baseTaskId: null,
          },
        },
      },
    },
  });
  const parsed = parseStoredUnwindPrefs(mixed);
  assert.equal(Object.keys(parsed.pairs.xau.symbols).length, 1);
  assert.equal(parsed.pairs.xau.symbols.XAGUSD1.targetQty, '');
  assert.equal(parsed.pairs.xau.symbols.XAGUSD1.baseTaskId, 't-1');
  assert.equal(parsed.pairs.xau.symbols.BAD_SYM, undefined);
});

test('saveSymbolUnwindPrefs 拒绝非法草稿并严格按配对与合约隔离', () => {
  const empty = parseStoredUnwindPrefs(null);
  const badDraft = {
    symbol: 'XAGUSD1',
    mode: 'symmetric',
    timeInForce: 'GTX',
    markGuard: true,
    targetQty: '200',
    clipQty: '100',
    maxImbalanceQty: '50',
    improveTicks: '1',
    skewTicks: '2',
    minGapTicks: '1',
    intervalSec: '3',
  };
  assert.equal(saveSymbolUnwindPrefs(empty, 'xau', badDraft, null, null), empty);

  const validXag = { ...badDraft, clipQty: '20', maxImbalanceQty: '60', improveTicks: '2' };
  const p1 = saveSymbolUnwindPrefs(empty, 'xau', validXag, 't-1', 't-1');
  const p2 = saveSymbolUnwindPrefs(p1, 'otherPair', { ...validXag, symbol: 'XAUUSD1', clipQty: '3', maxImbalanceQty: '6' }, null, null);
  const roundTrip = parseStoredUnwindPrefs(serializeStoredUnwindPrefs(p2));

  assert.equal(roundTrip.pairs.xau.symbols.XAGUSD1.clipQty, '20');
  assert.equal(roundTrip.pairs.xau.symbols.XAUUSD1, undefined);
  assert.equal(roundTrip.pairs.otherPair.symbols.XAUUSD1.clipQty, '3');
  assert.equal(roundTrip.pairs.otherPair.symbols.XAGUSD1, undefined);
});

test('resolveUnwindDraft 与 resolveDefaultUnwindSymbol 全优先级矩阵', () => {
  const basePrefs = parseStoredUnwindPrefs(null);
  const taskXagOld = makeTask('t-1', 'XAGUSD1', {
    mode: 'symmetric', timeInForce: 'GTX', markGuard: true, targetQty: '200',
    clipQty: '20', maxImbalanceQty: '60', improveTicks: 2, skewTicks: 2, minGapTicks: 1, intervalMs: 3000,
  }, 1000);
  const taskXau = makeTask('t-0', 'XAUUSD1', {
    mode: 'flatten', timeInForce: 'GTX', markGuard: true, targetQty: null,
    clipQty: '4', maxImbalanceQty: '8', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3000,
  }, 500);

  // 1. 全新无历史与存储：回退 defaultUnwindDraft 与 candidates[0]
  assert.equal(resolveDefaultUnwindSymbol({ pairId: 'xau', candidates: [XAG_CANDIDATE, XAU_CANDIDATE], recentTasks: [], prefs: basePrefs }), 'XAGUSD1');
  const dDefault = resolveUnwindDraft({ pairId: 'xau', candidate: XAG_CANDIDATE, recentTasks: [], prefs: basePrefs });
  assert.equal(dDefault.source, 'default');
  assert.equal(dDefault.draft.clipQty, '300');

  // 2. 无本地存储但有同合约历史任务（如新升级/跨设备）：自动沿用同合约最近任务配置，不跨合约串用
  const dRecent = resolveUnwindDraft({ pairId: 'xau', candidate: XAG_CANDIDATE, recentTasks: [taskXagOld, taskXau], prefs: basePrefs });
  assert.equal(dRecent.source, 'recent');
  assert.equal(dRecent.draft.mode, 'symmetric');
  assert.equal(dRecent.draft.targetQty, '200');
  assert.equal(dRecent.draft.clipQty, '20');
  assert.equal(dRecent.draft.maxImbalanceQty, '60');
  assert.equal(dRecent.draft.improveTicks, '2');

  // 无历史任务的其它合约仍走自己的 default，不吃 XAG 参数
  const dNewSym = resolveUnwindDraft({ pairId: 'xau', candidate: { ...XAU_CANDIDATE, symbol: 'CRCLUSD1' }, recentTasks: [taskXagOld], prefs: basePrefs });
  assert.equal(dNewSym.source, 'default');
  assert.equal(dNewSym.draft.clipQty, '2');

  // 3. 同一 baseTaskId 下用户修改表单或恢复默认：本地偏好优先于旧历史任务
  const editedDraft = { ...dRecent.draft, clipQty: '25', improveTicks: '3' };
  const editedPrefs = saveSymbolUnwindPrefs(basePrefs, 'xau', editedDraft, 't-1', 't-1');
  const dSaved = resolveUnwindDraft({ pairId: 'xau', candidate: XAG_CANDIDATE, recentTasks: [taskXagOld], prefs: editedPrefs });
  assert.equal(dSaved.source, 'saved');
  assert.equal(dSaved.draft.clipQty, '25');
  assert.equal(dSaved.draft.improveTicks, '3');

  // 4. 服务端出现更新的任务 t-2（新发任务完成或跨设备启动）：新任务覆盖旧 baseTaskId=t-1 的本地编辑
  const taskXagNew = makeTask('t-2', 'XAGUSD1', {
    mode: 'symmetric', timeInForce: 'HIDDEN', markGuard: true, targetQty: '300',
    clipQty: '30', maxImbalanceQty: '90', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 2000,
  }, 2000);
  const dNewerTask = resolveUnwindDraft({ pairId: 'xau', candidate: XAG_CANDIDATE, recentTasks: [taskXagNew, taskXagOld], prefs: editedPrefs });
  assert.equal(dNewerTask.source, 'recent');
  assert.equal(dNewerTask.draft.timeInForce, 'HIDDEN');
  assert.equal(dNewerTask.draft.clipQty, '30');
  assert.equal(dNewerTask.draft.intervalSec, '2');

  // 5. 合约滑出 recentTasks，仍从本地 saved 恢复
  const dAgedOut = resolveUnwindDraft({ pairId: 'xau', candidate: XAG_CANDIDATE, recentTasks: [taskXau], prefs: editedPrefs });
  assert.equal(dAgedOut.source, 'saved');
  assert.equal(dAgedOut.draft.clipQty, '25');

  // 6. 默认选中合约：记住用户切换并在新任务到来时优先显示新任务合约
  const pickedXauPrefs = saveLastUnwindSymbol(editedPrefs, 'xau', 'XAUUSD1', 't-1');
  assert.equal(resolveDefaultUnwindSymbol({ pairId: 'xau', candidates: [XAG_CANDIDATE, XAU_CANDIDATE], recentTasks: [taskXagOld, taskXau], prefs: pickedXauPrefs }), 'XAUUSD1');
  assert.equal(resolveDefaultUnwindSymbol({ pairId: 'xau', candidates: [XAG_CANDIDATE, XAU_CANDIDATE], recentTasks: [taskXagNew, taskXagOld], prefs: pickedXauPrefs }), 'XAGUSD1');
  // 当 XAUUSD1 已不在候选列表中时自动降级
  assert.equal(resolveDefaultUnwindSymbol({ pairId: 'xau', candidates: [XAG_CANDIDATE], recentTasks: [], prefs: pickedXauPrefs }), 'XAGUSD1');

  // 7. unwindDraftEquals 精确判断默认值
  const a = defaultUnwindDraft(XAG_CANDIDATE);
  assert.equal(unwindDraftEquals(a, { ...a }), true);
  assert.equal(unwindDraftEquals(a, { ...a, improveTicks: '2' }), false);
  assert.equal(UNWIND_PREFS_STORAGE_KEY, 'trading-platform.aster-unwind.prefs.v1');
});

test('对称目标量超当前持仓自动置空、清除默认记录与多标签分片合并', () => {
  const shrunk = { ...XAG_CANDIDATE, longQty: '150', shortQty: '120' };
  const taskOver = makeTask('t-over', 'XAGUSD1', {
    mode: 'symmetric', timeInForce: 'GTX', markGuard: true, targetQty: '200',
    clipQty: '20', maxImbalanceQty: '60', improveTicks: 2, skewTicks: 2, minGapTicks: 1, intervalMs: 3000,
  }, 1000);
  const fromRecent = resolveUnwindDraft({ pairId: 'xau', candidate: shrunk, recentTasks: [taskOver], prefs: parseStoredUnwindPrefs(null) });
  assert.equal(fromRecent.source, 'recent');
  assert.equal(fromRecent.draft.mode, 'symmetric');
  assert.equal(fromRecent.draft.targetQty, '');
  assert.equal(fromRecent.draft.clipQty, '20');
  assert.equal('error' in parseUnwindPreviewBody('xau', fromRecent.draft), false);

  const savedOver = saveSymbolUnwindPrefs(parseStoredUnwindPrefs(null), 'xau', {
    ...fromRecent.draft, targetQty: '200',
  }, 't-over', 't-over');
  const fromSaved = resolveUnwindDraft({ pairId: 'xau', candidate: shrunk, recentTasks: [taskOver], prefs: savedOver });
  assert.equal(fromSaved.source, 'saved');
  assert.equal(fromSaved.draft.targetQty, '');

  // clearSymbolUnwindPrefs 仅清理指定合约，保留同配对 lastSymbol 与其它合约偏好
  const withTwo = saveSymbolUnwindPrefs(savedOver, 'xau', {
    ...defaultUnwindDraft(XAU_CANDIDATE), improveTicks: '2',
  }, null, 't-over');
  const cleared = clearSymbolUnwindPrefs(withTwo, 'xau', 'XAUUSD1', 't-over');
  assert.equal(cleared.pairs.xau.symbols.XAUUSD1, undefined);
  assert.equal(cleared.pairs.xau.symbols.XAGUSD1?.clipQty, '20');

  // mergePairUnwindPrefs 仅覆盖当前配对分片，保留磁盘上另一标签页对其它配对的写入
  const diskPrefs = saveSymbolUnwindPrefs(parseStoredUnwindPrefs(null), 'pairB', {
    ...defaultUnwindDraft(XAU_CANDIDATE), clipQty: '5', maxImbalanceQty: '10',
  }, null, null);
  const memPrefs = saveSymbolUnwindPrefs(parseStoredUnwindPrefs(null), 'xau', {
    ...defaultUnwindDraft(XAG_CANDIDATE), clipQty: '25', maxImbalanceQty: '60',
  }, null, null);
  const merged = mergePairUnwindPrefs(diskPrefs, memPrefs, 'xau');
  assert.equal(merged.pairs.pairB.symbols.XAUUSD1.clipQty, '5');
  assert.equal(merged.pairs.xau.symbols.XAGUSD1.clipQty, '25');

  // 原型污染键名与带空格 pairId 处理
  const noisy = '{"version":1,"pairs":{"__proto__":{"lastSymbol":"EVIL","symbols":{}}," xau ":{"lastSymbol":" XAGUSD1 ","symbols":{"constructor":{"mode":"flatten","timeInForce":"GTX","markGuard":true,"targetQty":"","clipQty":"20","maxImbalanceQty":"40","improveTicks":"1","skewTicks":"2","minGapTicks":"1","intervalSec":"3","baseTaskId":null},"XAGUSD1":{"mode":"flatten","timeInForce":"GTX","markGuard":true,"targetQty":"","clipQty":"20","maxImbalanceQty":"40","improveTicks":"1","skewTicks":"2","minGapTicks":"1","intervalSec":"3","baseTaskId":null}}}}}';
  const safeParsed = parseStoredUnwindPrefs(noisy);
  assert.equal(Object.hasOwn(safeParsed.pairs, '__proto__'), false);
  assert.equal(safeParsed.pairs.xau.lastSymbol, 'XAGUSD1');
  assert.equal(Object.hasOwn(safeParsed.pairs.xau.symbols, 'constructor'), false);
  assert.equal(safeParsed.pairs.xau.symbols.XAGUSD1.clipQty, '20');
});

test('逐笔委托对平只比较原值，缺均价显示未知不补零', async () => {
  const { legFillReconcile, orderAveragePriceText, unwindTaskOrdersPath } = await import('../src/unwind-form.ts');
  assert.equal(legFillReconcile('1.50', '1.5'), 'match');
  assert.equal(legFillReconcile('0.5', '0.4'), 'mismatch');
  assert.equal(legFillReconcile('0.5', null), 'unknown');
  assert.equal(orderAveragePriceText({ filledQuantity: '0.3', averagePrice: null }), '未知');
  assert.equal(orderAveragePriceText({ filledQuantity: '0.3', averagePrice: '0' }), '未知');
  assert.equal(orderAveragePriceText({ filledQuantity: '0', averagePrice: null }), '—');
  assert.equal(orderAveragePriceText({ filledQuantity: '1', averagePrice: '44.05' }), '44.05');
  assert.equal(unwindTaskOrdersPath('abc', null), '/api/aster/unwind/abc/orders?limit=50');
  assert.equal(unwindTaskOrdersPath('abc', '1-2-3'), '/api/aster/unwind/abc/orders?limit=50&cursor=1-2-3');
});
