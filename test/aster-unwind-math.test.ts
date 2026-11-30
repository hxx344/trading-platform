import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmp, sub, units } from '../src/decimal.ts';
import {
  computeQuotes, parseUnwindConfig, parseUnwindPreviewRequest, shouldCancelOpenOrder, stripOwnBook,
  type UnwindConfig,
} from '../src/aster/unwind-contracts.ts';

const baseConfig: UnwindConfig = {
  mode: 'flatten',
  timeInForce: 'GTX',
  targetQty: null,
  clipQty: '300',
  maxImbalanceQty: '500',
  improveTicks: 1,
  skewTicks: 2,
  minGapTicks: 1,
  intervalMs: 3_000,
};

const xagRule = {
  tickSize: '0.01',
  minPrice: '0.01',
  maxPrice: '2000',
  quantityStep: '0.01',
  minQuantity: '0.01',
  maxQuantity: '100000',
  minNotional: '5',
};

test('参数校验：严格校验模式、挂单方式、数量步长、最大净敞口与防自成交间距', () => {
  const valid = parseUnwindConfig(baseConfig, xagRule);
  assert.equal(valid.mode, 'flatten');
  assert.equal(valid.timeInForce, 'GTX');
  assert.equal(valid.markGuard, true);

  const { timeInForce: _omitted, ...withoutTif } = baseConfig;
  assert.equal(parseUnwindConfig(withoutTif, xagRule).timeInForce, 'GTX');
  assert.equal(parseUnwindConfig(withoutTif, xagRule).markGuard, true);
  assert.equal(parseUnwindConfig({ ...baseConfig, timeInForce: 'HIDDEN', markGuard: false }, xagRule).timeInForce, 'HIDDEN');
  assert.equal(parseUnwindConfig({ ...baseConfig, markGuard: false }, xagRule).markGuard, false);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, markGuard: 'yes' }, xagRule), /标记价防毒流/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, markGuard: 1 }, xagRule), /标记价防毒流/);

  const parsedReq = parseUnwindPreviewRequest({ pairId: 'xau', symbol: 'XAGUSD1', ...baseConfig, timeInForce: 'HIDDEN', markGuard: false });
  assert.equal(parsedReq.pairId, 'xau');
  assert.equal(parsedReq.symbol, 'XAGUSD1');
  assert.equal(parsedReq.config.timeInForce, 'HIDDEN');
  assert.equal(parsedReq.config.markGuard, false);

  assert.throws(() => parseUnwindConfig({ ...baseConfig, timeInForce: 'GTC' }, xagRule), /挂单方式/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, timeInForce: 'IOC' }, xagRule), /挂单方式/);

  assert.throws(() => parseUnwindConfig({ ...baseConfig, targetQty: '100' }, xagRule), /目标平仓量须为空/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, maxImbalanceQty: '200' }, xagRule), /最大净敞口不能小于单笔挂单量/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, minGapTicks: 0 }, xagRule), /最小防自成交间距/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, improveTicks: 6 }, xagRule), /内缩档数/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, skewTicks: 11 }, xagRule), /追平档数/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, intervalMs: 1000 }, xagRule), /轮询间隔/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, clipQty: '10.005' }, xagRule), /数量步长/);
  assert.throws(() => parseUnwindConfig({ ...baseConfig, extra: 1 } as never, xagRule), /不支持的字段/);

  const sym = parseUnwindConfig({ ...baseConfig, mode: 'symmetric', targetQty: '5000' }, xagRule);
  assert.equal(sym.targetQty, '5000');
});

test('盘口剥离：精准减去己方挂单，避免自己顶自己或误读同档外部深度', () => {
  const book = {
    bids: [['44.03', '300'], ['44.02', '1308.51']] as [string, string][],
    asks: [['44.12', '500'], ['44.13', '4461.05']] as [string, string][],
  };
  // Solo resting orders at 44.03 and 44.12 are fully stripped, revealing external 44.02 / 44.13.
  const stripped = stripOwnBook(book, {
    buy: { price: '44.03', remainingQty: '300' },
    sell: { price: '44.12', remainingQty: '500' },
  });
  assert.deepEqual(stripped, { extBid: '44.02', extBidQty: '1308.51', extAsk: '44.13', extAskQty: '4461.05' });

  // Shared level: 500 resting ask at 44.12 with only 300 ours leaves 200 external ask at 44.12.
  const shared = stripOwnBook(book, {
    buy: { price: '44.03', remainingQty: '150' },
    sell: { price: '44.12', remainingQty: '300' },
  });
  assert.deepEqual(shared, { extBid: '44.03', extBidQty: '150', extAsk: '44.12', extAskQty: '200' });

  // Entire visible depth belongs to us -> returns null on that side.
  const empty = stripOwnBook({ bids: [['44.03', '300']], asks: [['44.12', '300']] }, {
    buy: { price: '44.03', remainingQty: '300' },
    sell: { price: '44.12', remainingQty: '300' },
  });
  assert.deepEqual(empty, { extBid: null, extBidQty: null, extAsk: null, extAskQty: null });
});

test('双边错价报价：宽点差对称内缩、库存偏移追平、净敞口封顶与防自成交硬间距', () => {
  // Balanced inventory on wide spread (44.02 / 44.10): improve 1 tick -> 44.03 / 44.09.
  const balanced = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: baseConfig,
  });
  assert.deepEqual(balanced.buy, { price: '44.03', quantity: '300' });
  assert.deepEqual(balanced.sell, { price: '44.09', quantity: '300' });

  // Buy lagging by 316.57 (e.g. initial short excess): buy advances +3 ticks, sell stays passive, sell qty capped by room (500 - 316.57 = 183.43).
  const skewed = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '13147',
    buyRemaining: '13463.57',
    config: baseConfig,
  });
  assert.equal(skewed.buy?.quantity, '300');
  assert.equal(skewed.sell?.quantity, '183.43');
  assert.ok(cmp(skewed.buy!.price, '44.03') > 0 && cmp(skewed.buy!.price, '44.10') < 0);
  assert.ok(cmp(skewed.sell!.price, '44.09') >= 0);

  // Net imbalance reached maxImbalanceQty (500): leading side (sell) MUST pause, lagging side (buy) aggressively improves within safe bound.
  const capped = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '1000',
    buyRemaining: '1500',
    config: baseConfig,
  });
  assert.equal(capped.sell, null);
  assert.match(capped.pauseReason.sell ?? '', /净敞口达上限/);
  assert.deepEqual(capped.buy, { price: '44.05', quantity: '300' });

  // Tight 1-tick spread (44.05 / 44.06): with minGapTicks = 1 -> 44.05 / 44.06; with minGapTicks = 2 -> steps out to 44.04 / 44.06!
  const tight1 = computeQuotes({
    ...xagRule,
    extBid: '44.05',
    extAsk: '44.06',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: { ...baseConfig, minGapTicks: 1 },
  });
  assert.deepEqual(tight1.buy, { price: '44.05', quantity: '300' });
  assert.deepEqual(tight1.sell, { price: '44.06', quantity: '300' });

  const tight2 = computeQuotes({
    ...xagRule,
    extBid: '44.05',
    extAsk: '44.06',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: { ...baseConfig, minGapTicks: 2 },
  });
  assert.ok(tight2.buy && tight2.sell);
  assert.ok(units(tight2.sell.price) - units(tight2.buy.price) >= 2n * units(xagRule.tickSize));
  assert.ok(cmp(tight2.buy.price, '44.06') < 0 && cmp(tight2.sell.price, '44.05') > 0);

  // Crossed book -> quotes nothing.
  const crossed = computeQuotes({
    ...xagRule,
    extBid: '44.10',
    extAsk: '44.09',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: baseConfig,
  });
  assert.equal(crossed.buy, null);
  assert.equal(crossed.sell, null);

  // Dust tail merge: remaining 300.05 at 44 -> leftover 0.05 * 44 = 2.2 < minNotional (5), merges cleanly into 300.05.
  const merged = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '300.05',
    buyRemaining: '300.05',
    config: baseConfig,
  });
  assert.equal(merged.buy?.quantity, '300.05');
  assert.equal(merged.sell?.quantity, '300.05');
  assert.equal(sub('300.05', merged.buy!.quantity), '0');

  // Room clamped below minNotional while total remaining >= minNotional: hold leading side instead of sending -4164.
  const lowRoom = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '100',
    buyRemaining: '149.95',
    config: { ...baseConfig, maxImbalanceQty: '50', clipQty: '10' },
  });
  // netShift = 49.95 => sell room = 50 - 49.95 = 0.05 (0.05 * 44.1 = 2.205 < 5) => sell pauses!
  assert.equal(lowRoom.sell, null);
  assert.match(lowRoom.pauseReason.sell ?? '', /最小名义金额/);
  assert.equal(lowRoom.buy?.quantity, '10');

  // Final quoted buy price below extBid (due to mid-run price drop or backoff/gap) making qty * limitPrice < minNotional -> pause buy instead of sending -4164.
  const priceBelowMin = computeQuotes({
    ...xagRule,
    extBid: '5.01',
    extAsk: '5.05',
    sellRemaining: '10',
    buyRemaining: '10',
    config: { ...baseConfig, clipQty: '1', maxImbalanceQty: '2', improveTicks: 0, minGapTicks: 10 },
  });
  // Balanced step-out pushes buy to 4.98 (1 * 4.98 = 4.98 < 5) while 10 * 5.01 >= 5 -> buy pauses!
  assert.equal(priceBelowMin.buy, null);
  assert.match(priceBelowMin.pauseReason.buy ?? '', /最小要求/);
});

test('改单迟滞判断：不利移动、踩线或间距冲突立即撤单；有利追价满最小挂单时长才撤', () => {
  const now = 1_800_000_010_000;
  // Same price & safe gap -> keep resting.
  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 500, now, minRestMs: 3_000,
    want: { price: '44.03', quantity: '300' }, extBid: '44.02', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }), null);

  // Favorable jump (want improved to 44.04) before minRestMs -> hold steady.
  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 1_000, now, minRestMs: 3_000,
    want: { price: '44.04', quantity: '300' }, extBid: '44.03', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }), null);

  // After minRestMs -> re-quote closer.
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 3_500, now, minRestMs: 3_000,
    want: { price: '44.04', quantity: '300' }, extBid: '44.03', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }) ?? '', /追近/);

  // 1-tick adverse move without crossing opposite BBO or violating anti-STP -> hold within minRestMs, re-quote after minRestMs.
  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 1_000, now, minRestMs: 3_000,
    want: { price: '44.02', quantity: '300' }, extBid: '44.01', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }), null);
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 3_100, now, minRestMs: 3_000,
    want: { price: '44.02', quantity: '300' }, extBid: '44.01', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }) ?? '', /外移且已满最小挂单时长/);

  // 1-tick move that crosses opposite BBO (buy >= extAsk or sell <= extBid) -> cancel immediately regardless of age.
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.02', quantity: '300' }, extBid: '44.01', extAsk: '44.03',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }) ?? '', /立即撤单/);
  assert.match(shouldCancelOpenOrder({
    side: 'sell', orderPrice: '44.03', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.04', quantity: '300' }, extBid: '44.03', extAsk: '44.10',
    oppositeOrderPrice: '44.01', oppositeWantPrice: '44.01', minGapTicks: 1, tickSize: '0.01',
  }) ?? '', /立即撤单/);

  // >= 2-tick adverse drop (resting 44.05 while want fell to 44.03) -> cancel immediately regardless of age.
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.05', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.03', quantity: '300' }, extBid: '44.02', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
  }) ?? '', /立即撤单/);

  // Anti-STP gap conflict with opposite want price -> cancel immediately.
  assert.match(shouldCancelOpenOrder({
    side: 'sell', orderPrice: '44.05', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.12', quantity: '300' }, extBid: '44.04', extAsk: '44.13',
    oppositeOrderPrice: null, oppositeWantPrice: '44.05', minGapTicks: 1, tickSize: '0.01',
  }) ?? '', /防自成交/);
});

test('标记价防毒流、领先侧退至外盘后排与成交后加速追平撤单', () => {
  const now = 1_800_000_010_000;
  // 1. Leading leg negative offset & proportional tail skew (no full skewTicks jump when sell is done).
  const leadRetreat = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '1000',
    buyRemaining: '1500', // netShift = 500 -> boost=2, retreat=2 => buyOffset=3, sellOffset=-1 -> sell=44.11
    config: { ...baseConfig, maxImbalanceQty: '600', clipQty: '100' },
  });
  assert.equal(leadRetreat.buy?.price, '44.05');
  assert.equal(leadRetreat.sell?.price, '44.11');

  const tailSkew = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '0',
    buyRemaining: '100', // 100 / 500 -> proportional boost=1 (NOT full skewTicks=2!) -> 44.02 + 2 ticks = 44.04
    config: baseConfig,
  });
  assert.equal(tailSkew.sell, null);
  assert.equal(tailSkew.buy?.price, '44.04');

  // 2. Fallback midpoint cap vs markGuard: false.
  const midCapped = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: { ...baseConfig, improveTicks: 5 },
  });
  assert.equal(midCapped.buy?.price, '44.05');
  assert.equal(midCapped.sell?.price, '44.06'); // balanced step-out lowers buy first from 44.06/44.06 to 44.05/44.06

  const unguardedBuy = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '0',
    buyRemaining: '1000',
    config: { ...baseConfig, improveTicks: 5, skewTicks: 0, markGuard: false },
  });
  const unguardedSell = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    sellRemaining: '1000',
    buyRemaining: '0',
    config: { ...baseConfig, improveTicks: 5, skewTicks: 0, markGuard: false },
  });
  assert.equal(unguardedBuy.buy?.price, '44.07');
  assert.equal(unguardedSell.sell?.price, '44.05');

  // 3. Mark price guard matrix: inside spread, <= extBid, >= extAsk, and 1-tick tight spread.
  const markBalanced = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    markPrice: '44.05',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: { ...baseConfig, improveTicks: 4 },
  });
  assert.equal(markBalanced.buy?.price, '44.04');
  assert.equal(markBalanced.sell?.price, '44.06');

  const markAtBidBalanced = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    markPrice: '44.02',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: baseConfig,
  });
  assert.equal(markAtBidBalanced.buy, null);
  assert.match(markAtBidBalanced.pauseReason.buy ?? '', /标记价不高于外部买一/);
  assert.equal(markAtBidBalanced.sell?.price, '44.09');

  const markAtBidLagging = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    markPrice: '44.01',
    sellRemaining: '1000',
    buyRemaining: '1300', // buy lagging: clamps to extBid 44.02 without deadlocking
    config: baseConfig,
  });
  assert.equal(markAtBidLagging.buy?.price, '44.02');

  const markAtAskBalanced = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    markPrice: '44.10',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: baseConfig,
  });
  assert.equal(markAtAskBalanced.sell, null);
  assert.match(markAtAskBalanced.pauseReason.sell ?? '', /标记价不低于外部卖一/);

  const markAtAskLagging = computeQuotes({
    ...xagRule,
    extBid: '44.02',
    extAsk: '44.10',
    markPrice: '44.12',
    sellRemaining: '1300',
    buyRemaining: '1000',
    config: baseConfig,
  });
  assert.equal(markAtAskLagging.sell?.price, '44.1');

  const tightWithMidMark = computeQuotes({
    ...xagRule,
    extBid: '44.05',
    extAsk: '44.06',
    markPrice: '44.055',
    sellRemaining: '1000',
    buyRemaining: '1000',
    config: baseConfig,
  });
  assert.deepEqual(tightWithMidMark.buy, { price: '44.05', quantity: '300' });
  assert.deepEqual(tightWithMidMark.sell, { price: '44.06', quantity: '300' });

  // 4. shouldCancelOpenOrder: mark crossing 0ms cancel, diff === 0 anti-loop, post-fill 0ms chase/retreat, 500ms fast chase/tight adverse.
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.05', remainingQty: '300', createdAt: now - 50, now, minRestMs: 3_000,
    want: { price: '44.04', quantity: '300' }, extBid: '44.02', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
    markPrice: '44.05', isLagging: false,
  }) ?? '', /标记价/);

  // Lagging buy pegged at 44.02 when mark=44.01 -> want=44.02, diff === 0 MUST NOT self-cancel!
  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.02', remainingQty: '300', createdAt: now - 50, now, minRestMs: 3_000,
    want: { price: '44.02', quantity: '300' }, extBid: '44.02', extAsk: '44.10',
    oppositeOrderPrice: '44.10', oppositeWantPrice: '44.10', minGapTicks: 1, tickSize: '0.01',
    markPrice: '44.01', isLagging: true,
  }), null);

  // Lagging buy in backwardation (mark=44.01 <= extBid=44.02) moving FAVORABLY (+1 tick from 44.02 -> 44.03) MUST respect minRestMs (not false-cancel as adverse mark cross)!
  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.02', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.03', quantity: '300' }, extBid: '44.03', extAsk: '44.10',
    oppositeOrderPrice: '44.10', oppositeWantPrice: '44.10', minGapTicks: 1, tickSize: '0.01',
    markPrice: '44.01', isLagging: true,
  }), null);
  assert.equal(shouldCancelOpenOrder({
    side: 'sell', orderPrice: '44.10', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.09', quantity: '300' }, extBid: '44.02', extAsk: '44.09',
    oppositeOrderPrice: '44.02', oppositeWantPrice: '44.02', minGapTicks: 1, tickSize: '0.01',
    markPrice: '44.11', isLagging: true,
  }), null);

  // Lagging buy 1-tick chase immediately after opposite fill (lastFillAt > createdAt).
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.04', quantity: '300' }, extBid: '44.02', extAsk: '44.10',
    oppositeOrderPrice: null, oppositeWantPrice: null, minGapTicks: 1, tickSize: '0.01',
    isLagging: true, tightAdverse: true, lastFillAt: now - 20, fastRestMs: 500,
  }) ?? '', /对侧刚成交/);

  // 1-tick adverse immediately after fill under tightAdverse -> 0ms retreat.
  assert.match(shouldCancelOpenOrder({
    side: 'sell', orderPrice: '44.09', remainingQty: '300', createdAt: now - 100, now, minRestMs: 3_000,
    want: { price: '44.10', quantity: '300' }, extBid: '44.02', extAsk: '44.10',
    oppositeOrderPrice: '44.04', oppositeWantPrice: '44.04', minGapTicks: 1, tickSize: '0.01',
    isLagging: false, tightAdverse: true, lastFillAt: now - 20, fastRestMs: 500,
  }) ?? '', /成交后盘口逆向偏移/);

  // Lagging >=2-tick chase & tightAdverse 1-tick adverse wait fastRestMs (500ms), while balanced 1-tick stays at minRestMs (3000ms).
  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 300, now, minRestMs: 3_000,
    want: { price: '44.05', quantity: '300' }, extBid: '44.03', extAsk: '44.10',
    oppositeOrderPrice: '44.10', oppositeWantPrice: '44.10', minGapTicks: 1, tickSize: '0.01',
    isLagging: true, fastRestMs: 500,
  }), null);
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 500, now, minRestMs: 3_000,
    want: { price: '44.05', quantity: '300' }, extBid: '44.03', extAsk: '44.10',
    oppositeOrderPrice: '44.10', oppositeWantPrice: '44.10', minGapTicks: 1, tickSize: '0.01',
    isLagging: true, fastRestMs: 500,
  }) ?? '', /快撤追价/);

  assert.equal(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 300, now, minRestMs: 3_000,
    want: { price: '44.02', quantity: '300' }, extBid: '44.01', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
    tightAdverse: true, fastRestMs: 500,
  }), null);
  assert.match(shouldCancelOpenOrder({
    side: 'buy', orderPrice: '44.03', remainingQty: '300', createdAt: now - 500, now, minRestMs: 3_000,
    want: { price: '44.02', quantity: '300' }, extBid: '44.01', extAsk: '44.10',
    oppositeOrderPrice: '44.09', oppositeWantPrice: '44.09', minGapTicks: 1, tickSize: '0.01',
    tightAdverse: true, fastRestMs: 500,
  }) ?? '', /净敞口保护期内/);
});
