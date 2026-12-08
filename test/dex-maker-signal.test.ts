import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BasisDecompositionTracker,
  BinanceLeadTracker,
  alignMakerQty,
  checkToxicCancelForOrder,
  computeEntropyLagMs,
  computeMicroprice,
  effectiveFreshAt,
  evaluateMakerSignal,
  hyperliquidTickAt,
  roundEntropyPostOnlyPrice,
  shouldRequote,
  vwapByQty,
} from '../src/varlighter/maker-signal.ts';
import { DEFAULT_MAKER_PAIR } from '../src/varlighter/maker-types.ts';
import type { DepthSnapshot } from '../src/varlighter/feeds.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';

const ENT_SPEC: MarketSpec = {
  venue: 'entropy',
  symbol: 'NVDA',
  name: 'NVIDIA',
  id: 2,
  coin: 'io:NVDA',
  mark: 182,
  index: 182,
  fundingHourly: 0,
  sizeDecimals: 2,
  priceDecimals: 3,
  minBase: 0.1,
  minQuote: 10,
  takerFeeBps: 0.9,
  deployerFeeScale: 1,
  growthMode: 'enabled',
};

const LIGHTER_SPEC: MarketSpec = {
  venue: 'lighter',
  symbol: 'NVDA',
  name: 'NVIDIA',
  id: 110,
  coin: 'NVDA',
  mark: 182,
  index: 182,
  fundingHourly: 0,
  sizeDecimals: 1,
  priceDecimals: 2,
  minBase: 0.1,
  minQuote: 10,
  takerFeeBps: 0,
};

function makeBook(at: number, bid: number, ask: number, sz = 10, src?: number | null): DepthSnapshot {
  return {
    at,
    ...(src !== undefined ? { src } : {}),
    bid,
    ask,
    bid1k: null,
    ask1k: null,
    bid100k: null,
    ask100k: null,
    bids: [[bid, sz], [bid - 0.1, sz * 2]],
    asks: [[ask, sz], [ask + 0.1, sz * 2]],
  };
}

test('BinanceLeadTracker：Microprice 计算与仅挂单量变化推进 OFI', () => {
  assert.ok(Math.abs(computeMicroprice(100, 102, 3, 1) - 101.5) < 1e-9);
  const tracker = new BinanceLeadTracker();
  const s1 = tracker.push({ bid: 100, ask: 100.2, bidQty: 5, askQty: 5, at: 1_000 });
  assert.ok(s1);
  // 买卖价不变、买一挂单量大幅增加 -> 正向 OFI，即使 priceChanged 为 false
  const s2 = tracker.push({ bid: 100, ask: 100.2, bidQty: 25, askQty: 5, at: 1_100 });
  assert.ok(s2);
  assert.ok(s2.ofiScore > 0, `仅挂单量变化应推高 OFI，实得 ${s2.ofiScore}`);
  assert.ok(s2.microB > s1.microB, '买盘挂单量变大应抬升 microprice');
});

test('BasisDecompositionTracker 独立维护真假基差并随时间指数衰减', () => {
  const basis = new BasisDecompositionTracker(10_000);
  basis.updateEntropy(1_000, 100.10, 100.0); // +10 bps
  basis.updateLighter(1_000, 99.95, 100.0);  // -5 bps
  assert.ok(Math.abs(basis.basisEbBps - 10) < 0.01);
  assert.ok(Math.abs(basis.basisLbBps - (-5)) < 0.01);

  basis.updateEntropy(11_000, 100.0, 100.0); // +1 个半衰期，EWMA 约减 ~63.2% 到 ~3.68 bps
  assert.ok(basis.basisEbBps > 3.0 && basis.basisEbBps < 4.2, `basisEbBps=${basis.basisEbBps}`);
  assert.ok(Math.abs(basis.basisLbBps - (-5)) < 0.01, 'Lighter 未更新时保持原基差');
});

test('vwapByQty、alignMakerQty（L208）与 Hyperliquid 5 位有效数字 ALO 边界取整', () => {
  const depth = makeBook(1_000, 100.0, 100.2, 2);
  // L208 共享精度 min(2, 1) = 1
  const sized = alignMakerQty(300, 182, ENT_SPEC, LIGHTER_SPEC);
  assert.equal(sized.ok, true);
  if (sized.ok) assert.equal(sized.qty, 1.6);

  const tooSmall = alignMakerQty(5, 182, ENT_SPEC, LIGHTER_SPEC);
  assert.equal(tooSmall.ok, false);

  // VWAP 跨档按固定 qty 消耗
  const vwap = vwapByQty(depth.asks, 3); // 2@100.2 + 1@100.3 (wait: bid-0.1 / ask+0.1) -> 2*100.2 + 1*100.3
  assert.ok(vwap !== null && Math.abs(vwap - (200.4 + 100.3) / 3) < 1e-9);
  assert.equal(vwapByQty(depth.asks, 100), null, '深度不足须返回 null');

  // 5 位有效数字 & Post-Only 不穿盘
  const tick = hyperliquidTickAt(182.55, 3); // log10(182.55)=2 => effDec=min(3, 4-2)=2 => tick=0.01
  assert.equal(tick, 0.01);
  const safeBuy = roundEntropyPostOnlyPrice(182.50, 'buy', 182.40, 182.50, 3);
  assert.ok(safeBuy !== null && safeBuy < 182.50, `safeBuy=${safeBuy}`);
  const safeSell = roundEntropyPostOnlyPrice(182.40, 'sell', 182.40, 182.50, 3);
  assert.ok(safeSell !== null && safeSell > 182.40, `safeSell=${safeSell}`);
});

test('evaluateMakerSignal 门禁、毒流立即撤单绕过 minQuoteLifeMs 与常规防抖', () => {
  const t = 10_000;
  const binance = {
    at: t,
    src: t - 20,
    bid: 182.05,
    ask: 182.10,
    microB: 182.08,
    imbB: 0.2,
    velShortBps: 0.5,
    velLongBps: 1.0,
    ofiScore: 0.2,
  };
  const params = { ...DEFAULT_MAKER_PAIR, notionalUsd: 300, minEdgeBps: 1.0 };

  // Entropy 滞后超限
  const lagged = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 181.90, 182.05, 5, t - 950),
    entropySrcMs: t - 950,
    lighterDepth: makeBook(t, 182.18, 182.22, 10),
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(lagged.ready, false);
  assert.ok(lagged.globalCancelReason?.includes('滞后'));

  // 正常信号下产生 ALO 报价且减仓锁定 L210 数量
  const openRes = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 181.90, 182.05, 5, t - 100),
    entropySrcMs: t - 100,
    lighterDepth: makeBook(t, 182.20, 182.25, 10),
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(openRes.ready, true);
  assert.ok(openRes.buyQuote && openRes.buyQuote.quotePrice < 182.05);

  const closeRes = evaluateMakerSignal({
    now: t,
    params: { ...params, exitEdgeBps: -1.0 },
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 182.18, 182.30, 5, t - 100),
    entropySrcMs: t - 100,
    lighterDepth: makeBook(t, 182.10, 182.15, 10),
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: { side: 'buy', qty: 1.3 },
  });
  assert.equal(closeRes.sellQuote?.role, 'close');
  assert.equal(closeRes.sellQuote?.qty, 1.3);
  assert.equal(closeRes.buyQuote, null, '持仓期间不应再在同侧加仓挂单');

  // 常规改价受 minQuoteLifeMs 保护
  assert.equal(shouldRequote(181.95, 182.02, t - 200, t, params, 3), false);
  assert.equal(shouldRequote(181.95, 182.02, t - 900, t, params, 3), true);

  // 毒流检测不受 minQuoteLifeMs 节流，急跌直接触发撤买
  const toxic = checkToxicCancelForOrder('buy', 181.98, 181.90, { ...binance, velShortBps: -4.0 }, params);
  assert.equal(toxic.toxic, true);
});

test('静默但健康的盘口不误报 Entropy 滞后或过期，真实高滞后与断流仍严格拦截', () => {
  const t = 1_700_000_050_000;
  const binance = {
    at: t - 50,
    src: t - 70,
    bid: 182.05,
    ask: 182.10,
    microB: 182.08,
    imbB: 0.2,
    velShortBps: 0.4,
    velLongBps: 0.8,
    ofiScore: 0.2,
  };
  const params = { ...DEFAULT_MAKER_PAIR, notionalUsd: 300, minEdgeBps: 1.0 };

  // 场景 1：Entropy 盘口静默 2550 ms（at = t - 2550），但该条推送真实传输滞后仅 260 ms（at - src = 260 ms），
  // 旧逻辑算 now - src = 2810 ms 会误报 > 800 ms；新逻辑应正常放行。
  const quietUnderAge = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    binanceStreamAliveAt: t - 50,
    entropyDepth: makeBook(t - 2_550, 181.90, 182.05, 5, t - 2_810),
    entropySrcMs: t - 2_810,
    entropyMedianLagMs: 266,
    entropyStreamAliveAt: t - 120,
    lighterDepth: makeBook(t - 100, 182.20, 182.25, 10),
    lighterStreamAliveAt: t - 100,
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(quietUnderAge.ready, true, `静默 2.55s 但传输滞后 260ms 不应被误拦：${quietUnderAge.blockReason}`);
  assert.equal(quietUnderAge.globalCancelReason, null);

  // 场景 2：三腿盘口均静默超过 maxQuoteAgeMs（12s > 5s），但三条 WS 连接存活证明均新鲜（< 5s），应正常放行
  const quietOverAge = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance: { ...binance, at: t - 12_000 },
    binanceStreamAliveAt: t - 200,
    entropyDepth: makeBook(t - 12_000, 181.90, 182.05, 5, t - 12_950),
    entropySrcMs: t - 12_950, // 12s 前的一次瞬间 950ms 抖动，在全流中位已恢复 260ms 时不应永久卡死
    entropyMedianLagMs: 260,
    entropyStreamAliveAt: t - 300,
    lighterDepth: makeBook(t - 12_000, 182.20, 182.25, 10),
    lighterStreamAliveAt: t - 150,
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(quietOverAge.ready, true, `连接存活时静默盘口不应误判过期：${quietOverAge.blockReason}`);

  // 场景 3：Entropy 连接假死/断流（streamAliveAt 为 null 或停滞超 5s），仍严格 fail-closed 拦截
  const deadStream = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t - 6_000, 181.90, 182.05, 5, t - 6_250),
    entropySrcMs: t - 6_250,
    entropyMedianLagMs: 250,
    entropyStreamAliveAt: null,
    lighterDepth: makeBook(t - 100, 182.20, 182.25, 10),
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(deadStream.ready, false);
  assert.equal(deadStream.globalCancelReason, 'Entropy L2 盘口未就绪或过期');

  // 场景 4：盘口静默但 Entropy 全流中位滞后飙升至 1150 ms > 800 ms，必须立即撤单拦截
  const congestedStream = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t - 12_000, 181.90, 182.05, 5, t - 12_250),
    entropySrcMs: t - 12_250,
    entropyMedianLagMs: 1_150,
    entropyStreamAliveAt: t - 200,
    lighterDepth: makeBook(t - 100, 182.20, 182.25, 10),
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(congestedStream.ready, false);
  assert.ok(congestedStream.globalCancelReason?.includes('1150 ms'));

  // 工具函数边界校验：streamAliveAt 不得超过 now，且不得早于 quoteAt；静默缺中位回退 snapLag；负滞后时钟偏差不误拦
  assert.equal(effectiveFreshAt(1_000, 5_000, 3_000), 3_000);
  assert.equal(effectiveFreshAt(2_000, 1_000, 3_000), 2_000);
  assert.equal(computeEntropyLagMs(t, t - 2_550, t - 2_810, 250, 5_000), 260);
  assert.equal(computeEntropyLagMs(t, t - 100, t - 1_050, 250, 5_000), 950);
  assert.equal(computeEntropyLagMs(t, t - 12_000, t - 12_950, null, 5_000), 950, '静默超窗且无全流中位时保守回退单快照滞后');
  assert.equal(computeEntropyLagMs(t, t - 100, t - 50, null, 5_000), -50, '轻微时钟超前产生负滞后不应被误拦');
  const clockSkewOk = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t - 100, 181.90, 182.05, 5, t - 50),
    entropySrcMs: t - 50,
    entropyMedianLagMs: null,
    lighterDepth: makeBook(t - 100, 182.20, 182.25, 10),
    basisEbBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(clockSkewOk.ready, true, '轻微负滞后时钟偏差不应触发滞后拦截');
});
