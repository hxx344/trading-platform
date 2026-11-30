import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNWIND_ORDER_STATE_LABELS, UNWIND_STATUS_LABELS, defaultUnwindDraft, formatSpreadSummary,
  parseUnwindPreviewBody, unwindConfirmText,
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
