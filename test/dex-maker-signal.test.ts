import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BASIS_FAST_HALF_LIFE_MS,
  BASIS_STRUCTURAL_HALF_LIFE_MS,
  BASIS_STRUCTURAL_WARMUP_MS,
  BasisDecompositionTracker,
  BinanceLeadTracker,
  alignMakerQty,
  checkHedgeEdgeCancelForOrder,
  checkToxicCancelForOrder,
  closeTargetPnlBps,
  computeEntropyLagMs,
  computeHedgeEdgeBufferBps,
  computeMicroprice,
  computeOpenVenueScoreBps,
  computeToxicFairBufferBps,
  effectiveFreshAt,
  effectiveOpenBasisBps,
  evaluateMakerSignal,
  hyperliquidTickAt,
  roundEntropyPostOnlyPrice,
  shouldRequote,
  vwapByQty,
} from '../src/varlighter/maker-signal.ts';
import {
  MAKER_ADAPTIVE_MIN_SAMPLES,
  MAKER_ADAPTIVE_REFRESH_MS,
  MakerAdaptiveTracker,
  computeMakerAdaptiveTargets,
} from '../src/varlighter/maker-adaptive.ts';
import { DEFAULT_MAKER_PAIR, MAKER_PAIR_RANGES, loadMakerConfig } from '../src/varlighter/maker-types.ts';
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

test('跨所结构基差 basisEL 开平对称核算、5 样本预热限幅且不污染 hedgeExpectedPx', () => {
  const basis = new BasisDecompositionTracker(60_000);
  // 前 4 笔更新未满预热门槛，effectiveBasisElBps 返回 0 防止冷启动毛刺
  for (let i = 0; i < 4; i++) {
    basis.updateEntropy(1_000 + i * 100, 100.07, 100.0); // +7 bps
    basis.updateLighter(1_000 + i * 100, 100.00, 100.0); // 0 bps
  }
  assert.equal(basis.effectiveBasisElBps(), 0);
  // 第 5 笔起生效（+7 bps）
  basis.updateEntropy(1_500, 100.07, 100.0);
  basis.updateLighter(1_500, 100.00, 100.0);
  assert.ok(Math.abs(basis.effectiveBasisElBps() - 7) < 0.2);

  const t = 20_000;
  const binance = { at: t, src: t - 10, bid: 99.99, ask: 100.01, microB: 100.0, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 };
  const params = { ...DEFAULT_MAKER_PAIR, notionalUsd: 300, minEdgeBps: 2.0, exitEdgeBps: 0, safetySkewBps: 0.5, minQuoteOffsetBps: 0.2 };
  // Entropy 比 Lighter 结构性高 +7 bps：midE=100.07 (bid 100.06, ask 100.08), midL=100.00 (bid 99.99, ask 100.01)
  const withoutEl = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 100.06, 100.08, 10, t - 50),
    entropySrcMs: t - 50,
    lighterDepth: makeBook(t, 99.99, 100.01, 20),
    basisEbBps: 7,
    basisElBps: 0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  const withEl = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 100.06, 100.08, 10, t - 50),
    entropySrcMs: t - 50,
    lighterDepth: makeBook(t, 99.99, 100.01, 20),
    basisEbBps: 7,
    basisElBps: 7,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.ok(withoutEl.buyQuote && withEl.buyQuote);
  assert.ok(withoutEl.sellQuote && withEl.sellQuote);
  // 计入 basisEL 后买单不再被压到远低于买一 9 bps，且卖单不再虚报 +7 bps 幽灵边际
  assert.ok(withEl.buyQuote.quotePrice > withoutEl.buyQuote.quotePrice + 0.05);
  assert.ok(withEl.buyQuote.offsetFromSameBps < 3.5, `买单距买一应收敛到合理区间，实得 ${withEl.buyQuote.offsetFromSameBps}`);
  assert.ok(withEl.sellQuote.expectedEdgeBps < withoutEl.sellQuote.expectedEdgeBps - 5, '卖单不应把结构基差当成净边际');
  // 真实对冲预期价 hedgeExpectedPx 保持未调整的 Lighter L2 VWAP
  assert.ok(Math.abs(withEl.buyQuote.hedgeExpectedPx - 99.99) < 1e-9);
  assert.ok(Math.abs(withEl.sellQuote.hedgeExpectedPx - 100.01) < 1e-9);

  // 减仓方向（openPosition !== null）同样对称应用 basisEL，避免开平仓静默单边让利
  const closeWithEl = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 100.06, 100.08, 10, t - 50),
    entropySrcMs: t - 50,
    lighterDepth: makeBook(t, 99.99, 100.01, 20),
    basisEbBps: 7,
    basisElBps: 7,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: { side: 'buy', qty: 3 },
  });
  assert.equal(closeWithEl.buyQuote, null);
  assert.ok(closeWithEl.sellQuote && closeWithEl.sellQuote.role === 'close');
  assert.ok(closeWithEl.sellQuote.quotePrice >= 100.08, `减仓卖单计入 +7 bps basisEL 后不应被压低到 100.01 附近，实得 ${closeWithEl.sellQuote.quotePrice}`);
  assert.ok(Math.abs(closeWithEl.sellQuote.hedgeExpectedPx - 100.01) < 1e-9);

  // 极端结构基差须限幅在 ±30 bps
  const extremeBasis = new BasisDecompositionTracker(60_000);
  for (let i = 0; i < 6; i++) {
    extremeBasis.updateEntropy(1_000 + i * 100, 100.80, 100.0); // +80 bps
    extremeBasis.updateLighter(1_000 + i * 100, 100.00, 100.0); // 0 bps
  }
  assert.equal(extremeBasis.effectiveBasisElBps(), 30, '正向极端结构基差须限幅至 +30 bps');
  const extremeNeg = new BasisDecompositionTracker(60_000);
  for (let i = 0; i < 6; i++) {
    extremeNeg.updateEntropy(1_000 + i * 100, 99.20, 100.0); // -80 bps
    extremeNeg.updateLighter(1_000 + i * 100, 100.00, 100.0);
  }
  assert.equal(extremeNeg.effectiveBasisElBps(), -30, '负向极端结构基差须限幅至 -30 bps');
});

test('OFI 短窗少样本防脉冲、predFairE 缓冲容忍与 shouldRequote 点差/跳动防抖', () => {
  // 1. 单个 1-tick 跳变不应把 OFI 打满到 ±1.0（上限 ±0.25）
  const tracker = new BinanceLeadTracker();
  tracker.push({ bid: 100.0, ask: 100.1, bidQty: 1, askQty: 1, at: 1_000 });
  const oneTick = tracker.push({ bid: 100.2, ask: 100.3, bidQty: 10, askQty: 1, at: 1_050 });
  assert.ok(oneTick && Math.abs(oneTick.ofiScore) <= 0.25 + 1e-9, `1-tick OFI 应被少样本平滑压低，实得 ${oneTick?.ofiScore}`);
  // 连续 4 次同向跳变后可满幅触发
  tracker.push({ bid: 100.3, ask: 100.4, bidQty: 10, askQty: 1, at: 1_100 });
  tracker.push({ bid: 100.4, ask: 100.5, bidQty: 10, askQty: 1, at: 1_150 });
  const fourTicks = tracker.push({ bid: 100.5, ask: 100.6, bidQty: 10, askQty: 1, at: 1_200 });
  assert.ok(fourTicks && fourTicks.ofiScore >= 0.65, `持续 4-tick 买压应正常触发高 OFI，实得 ${fourTicks?.ofiScore}`);

  // 2. predFairE 微幅跌破买挂（如 0.1 bps）在缓冲容忍内不秒撤，跌破超过缓冲才撤
  const bQuiet = { at: 5_000, src: 4_990, bid: 100.0, ask: 100.02, microB: 100.01, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 };
  const p = { ...DEFAULT_MAKER_PAIR, safetySkewBps: 1.0 };
  const buf = computeToxicFairBufferBps(p, 1.0); // max(0.5, 0.5, 0.5) = 0.5 bps
  assert.equal(buf, 0.5);
  const tinyDip = checkToxicCancelForOrder('buy', 100.00, 99.998, bQuiet, p, buf); // -0.2 bps
  assert.equal(tinyDip.toxic, false, '0.2 bps 微幅抖动不应触发零容忍撤单');
  const realDip = checkToxicCancelForOrder('buy', 100.00, 99.990, bQuiet, p, buf); // -1.0 bps > 0.5 bps
  assert.equal(realDip.toxic, true, '跌破缓冲带应立即触发毒流撤单');

  // 3. shouldRequote 按 max(requoteDriftBps, 1.5*tickBps, 0.35*spreadBps) 防抖
  // 价格 92（tick=0.01 => 1.09 bps），1.5*tickBps=1.63 bps；移动 1 tick（1.09 bps）不应改挂，移动 2 tick（2.17 bps）才改挂
  const pRequote = { ...DEFAULT_MAKER_PAIR, requoteDriftBps: 1.0, minQuoteLifeMs: 800 };
  assert.equal(shouldRequote(92.00, 92.01, 1_000, 2_000, pRequote, 3, { bidE: 92.00, askE: 92.04 }), false);
  assert.equal(shouldRequote(92.00, 92.02, 1_000, 2_000, pRequote, 3, { bidE: 92.00, askE: 92.04 }), true);
});

test('MakerAdaptiveTracker 预热回退、5s 缓存平滑、安全上下限与 loadMakerConfig 安全向后兼容', () => {
  const tracker = new MakerAdaptiveTracker();
  const manualCfg = { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, notionalUsd: 450, minEdgeBps: 2.5, minQuoteLifeMs: 800 };

  // 预热不足 5 样本时回退手动参数
  for (let i = 0; i < MAKER_ADAPTIVE_MIN_SAMPLES - 1; i++) {
    tracker.observe({
      nowMs: 1_000 + i * 200,
      tickBps: 1.08,
      spreadEBps: 3.5,
      spreadLBps: 2.0,
      velShortBps: 1.8,
      basisElBps: -3.0,
      rawBasisElBps: -2.2,
      entropyLagMs: 260,
      netCostBps: -0.09,
      cycleMs: 1_050,
    });
  }
  const warming = tracker.resolve(manualCfg, 2_000);
  assert.equal(warming.ready, false);
  assert.equal(warming.effective.minQuoteLifeMs, 800);

  // 达到 5 样本后生效，且保留手动风控项（notionalUsd 等）
  tracker.observe({
    nowMs: 2_200,
    tickBps: 1.08,
    spreadEBps: 3.5,
    spreadLBps: 2.0,
    velShortBps: 1.8,
    basisElBps: -3.0,
    rawBasisElBps: -2.5,
    entropyLagMs: 260,
    netCostBps: -0.09,
    cycleMs: 1_050,
  });
  const readySnap = tracker.resolve(manualCfg, 2_200);
  assert.equal(readySnap.ready, true);
  assert.equal(readySnap.effective.notionalUsd, 450, '手动风控项不得被自适应覆盖');
  assert.ok(readySnap.effective.minQuoteLifeMs >= 1_800, '自适应最小挂单留存应高于往返周期防自撤');
  assert.ok(readySnap.effective.requoteDriftBps >= 1.5, '自适应改价阈值应覆盖 tick 与点差');
  assert.ok(readySnap.effective.exitEdgeBps <= readySnap.effective.minEdgeBps);
  assert.ok(readySnap.effective.minQuoteOffsetBps <= readySnap.effective.maxQuoteOffsetBps);

  // 5s 缓存期内返回同一快照引用（零重计算）；但修改手动风控项（notionalUsd/stopLossBps）须立即失效缓存
  const cached = tracker.resolve(manualCfg, 2_200 + MAKER_ADAPTIVE_REFRESH_MS - 100);
  assert.equal(cached, readySnap);
  const hotUpdated = tracker.resolve({ ...manualCfg, notionalUsd: 600, stopLossBps: 40 }, 2_200 + 1_000);
  assert.notEqual(hotUpdated, readySnap);
  assert.equal(hotUpdated.effective.notionalUsd, 600);
  assert.equal(hotUpdated.effective.stopLossBps, 40);

  // 推进超过 5s 并注入高波动/宽点差观测：验证 EMA + MAX_STEP 限速生效（不一步跳满）
  const beforeMove = hotUpdated.effective.toxicMoveBps;
  const beforeLife = hotUpdated.effective.minQuoteLifeMs;
  for (let i = 0; i < 10; i++) {
    tracker.observe({
      nowMs: 3_500 + i * 500,
      tickBps: 1.08,
      spreadEBps: 18,
      spreadLBps: 12,
      velShortBps: 15,
      basisElBps: -3.0,
      rawBasisElBps: -8.0,
      entropyLagMs: 1_200,
      netCostBps: -0.09,
      cycleMs: 1_050,
    });
  }
  const nextSnap = tracker.resolve(manualCfg, 3_200 + MAKER_ADAPTIVE_REFRESH_MS + 500);
  assert.ok(nextSnap.effective.toxicMoveBps > beforeMove, '高波动后 toxicMoveBps 应上调');
  assert.ok(nextSnap.effective.toxicMoveBps - beforeMove <= 1.5 + 1e-9, `单步增幅不得超过 MAX_STEP(1.5)，实得 ${nextSnap.effective.toxicMoveBps - beforeMove}`);
  assert.ok(Math.abs(nextSnap.effective.minQuoteLifeMs - beforeLife) <= 400, 'minQuoteLifeMs 单步变动不得超过 MAX_STEP(400)');

  // Binance 断流（velShortBps: null）时不得把波动率 EWMA 衰减归零
  const volBeforeNull = nextSnap.inputs!.binanceVolBps;
  for (let i = 0; i < 8; i++) {
    tracker.observe({
      nowMs: 9_000 + i * 1_000,
      tickBps: 1.08,
      spreadEBps: 18,
      spreadLBps: 12,
      velShortBps: null,
      basisElBps: -3.0,
      rawBasisElBps: null,
      entropyLagMs: 1_200,
      netCostBps: -0.09,
      cycleMs: 1_050,
    });
  }
  assert.equal(tracker.currentInputs()!.binanceVolBps, volBeforeNull, 'Binance 断流期间不得向 0 衰减波动率 EWMA');

  // 极端输入也全部落在 MAKER_PAIR_RANGES 内
  const extreme = computeMakerAdaptiveTargets({
    tickBps: 50,
    spreadEBps: 200,
    spreadLBps: 200,
    binanceVolBps: 500,
    basisElBps: 80,
    basisElVolBps: 100,
    entropyLagMs: 9_000,
    netCostBps: 50,
    cycleMs: 20_000,
  });
  for (const [k, val] of Object.entries(extreme)) {
    const [min, max, integer] = MAKER_PAIR_RANGES[k as keyof typeof extreme];
    assert.ok(val >= min && val <= max, `${k}=${val} 越界 [${min}, ${max}]`);
    if (integer) assert.equal(Number.isInteger(val), true, `${k} 须为整数`);
  }

  // 切回手动立即恢复原手动参数
  const manualBack = tracker.resolve({ ...manualCfg, adaptive: false }, 3_000);
  assert.equal(manualBack.enabled, false);
  assert.equal(manualBack.effective.minQuoteLifeMs, 800);

  // loadMakerConfig 兼容旧库（缺少 adaptive）与未来未知字段（不整对清零）
  const loaded = loadMakerConfig({
    on: true,
    mode: 'observe',
    pairs: {
      'lighter:NVDA|entropy:NVDA': { enabled: true, notionalUsd: 555, futureField: 123 },
    },
  });
  assert.equal(loaded.config.pairs['lighter:NVDA|entropy:NVDA']?.enabled, true);
  assert.equal(loaded.config.pairs['lighter:NVDA|entropy:NVDA']?.adaptive, false);
  assert.equal(loaded.config.pairs['lighter:NVDA|entropy:NVDA']?.notionalUsd, 555);
});

test('双时间尺度 BasisDecompositionTracker：60s 短窗偏离仅推快基差，30min 慢结构基差稳定且支持冷启动预热', () => {
  const basis = new BasisDecompositionTracker(BASIS_FAST_HALF_LIFE_MS, BASIS_STRUCTURAL_HALF_LIFE_MS);
  // 模拟冷启动线性预热（warmupMs = 300s）：恒定 +10 bps 基差在 150s 时缩放 0.5，满 300s 满幅
  for (let s = 0; s <= 150; s += 30) {
    const at = 10_000 + s * 1_000;
    basis.updateEntropy(at, 100.10, 100.0);
    basis.updateLighter(at, 100.00, 100.0);
  }
  const midWarm = basis.effectiveBasisElBps(5, 30, BASIS_STRUCTURAL_WARMUP_MS);
  assert.ok(Math.abs(midWarm - 5.0) < 0.3, `150s/300s 线性预热应接近 +5 bps，实得 ${midWarm}`);

  // 稳定运行 30 分钟至 0 bps 稳态
  const steady = new BasisDecompositionTracker(BASIS_FAST_HALF_LIFE_MS, BASIS_STRUCTURAL_HALF_LIFE_MS);
  for (let m = 0; m <= 30; m++) {
    const at = 1_000 + m * 60_000;
    steady.updateEntropy(at, 100.0, 100.0);
    steady.updateLighter(at, 100.0, 100.0);
  }
  assert.ok(Math.abs(steady.effectiveBasisElBps(5, 30, BASIS_STRUCTURAL_WARMUP_MS)) < 0.05);

  // 突然注入 60s 的 -6 bps 短期价差波动：快窗 basisEbBps 迅速响应，慢窗 basisEL 仅微动
  const shockAt = 1_000 + 31 * 60_000;
  steady.updateEntropy(shockAt, 99.94, 100.0);
  steady.updateLighter(shockAt, 100.0, 100.0);
  assert.ok(steady.basisEbBps < -3.0, `60s 快窗应快速跟随 -6 bps 波动，实得 ${steady.basisEbBps}`);
  const slowAfterShock = steady.effectiveBasisElBps(5, 30, BASIS_STRUCTURAL_WARMUP_MS);
  assert.ok(Math.abs(slowAfterShock) < 0.5, `30min 慢窗不得把 60s 短期偏离当结构基差，实得 ${slowAfterShock}`);
});

test('开仓非对称基差补贴下界：高基差抖动时取消逆向补贴防负价差开仓，惩罚侧仍全额去幽灵边际', () => {
  const t = 50_000;
  const binance = { at: t, src: t - 10, bid: 99.99, ask: 100.01, microB: 100.0, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 };
  const params = { ...DEFAULT_MAKER_PAIR, notionalUsd: 300, minEdgeBps: 2.0, safetySkewBps: 0.5, minQuoteOffsetBps: 0.2 };
  // 场景 1：basisEL = -5 bps（E 低于 L）但基差抖动 basisElVolBps = 4 bps（1.5*4 = 6 > 5）
  // 卖单（补贴侧）不得拿 -5 bps 补贴把卖价压到 vwapBuyL=100.01 下方逆向做空，必须 >= 100.01 + minEdgeBps
  const sellNoSubsidy = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 99.94, 99.96, 10, t - 40),
    entropySrcMs: t - 40,
    lighterDepth: makeBook(t, 99.99, 100.01, 20),
    basisEbBps: -5,
    basisElBps: -5,
    basisElVolBps: 4.0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.ok(sellNoSubsidy.sellQuote, '应仍能生成保守卖单');
  assert.ok(sellNoSubsidy.sellQuote.quotePrice >= 100.025, `高抖动下卖单补贴归零，卖价应高于 Lighter 卖一 100.01 + 边际，实得 ${sellNoSubsidy.sellQuote.quotePrice}`);

  // 场景 2：basisEL = +7 bps 且 basisElVolBps = 4 bps -> 卖单处于惩罚侧，仍全额计入 +7 bps 去除幽灵边际；买单补贴收缩为 max(0, 7 - 6) = +1 bps
  const asym = evaluateMakerSignal({
    now: t,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance,
    entropyDepth: makeBook(t, 100.06, 100.08, 10, t - 40),
    entropySrcMs: t - 40,
    lighterDepth: makeBook(t, 99.99, 100.01, 20),
    basisEbBps: 7,
    basisElBps: 7,
    basisElVolBps: 4.0,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.ok(asym.buyQuote && asym.sellQuote);
  assert.ok(asym.sellQuote.quotePrice >= 100.095, `卖单惩罚侧须全额计入 +7 bps，实得 ${asym.sellQuote.quotePrice}`);
  assert.ok(asym.buyQuote.quotePrice <= 99.99, `买单补贴收缩至 +1 bps 后不得高价逆向买进，实得 ${asym.buyQuote.quotePrice}`);
});

test('持仓成本锚定平仓、hedgePending 拦截、三阶段时间衰减与减仓防自撤松绑', () => {
  const openedAt = 100_000;
  const params = {
    ...DEFAULT_MAKER_PAIR,
    notionalUsd: 300,
    minEdgeBps: 2.5,
    exitEdgeBps: 1.0,
    safetySkewBps: 1.0,
    minQuoteOffsetBps: 0.9, // 故意高于 1-tick (0.76 bps)，验证减仓豁免偏移拦截
    maxQuoteOffsetBps: 25,
    maxHoldSec: 120,
    toxicMoveBps: 3.0,
  };
  const makeCloseInput = (now: number, overrides?: Partial<Parameters<typeof evaluateMakerSignal>[0]>) => ({
    now,
    params,
    maxQuoteAgeMs: 5_000,
    maxEntropyLagMs: 800,
    binance: { at: now, src: now - 10, bid: 130.99, ask: 131.01, microB: 131.0, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 },
    entropyDepth: makeBook(now, 130.99, 131.00, 10, now - 40), // 1-tick 盘口（0.76 bps）
    entropySrcMs: now - 40,
    lighterDepth: makeBook(now, 130.99, 131.00, 20),
    basisEbBps: 0,
    basisElBps: -8, // 故意注入大幅不利漂移基差，验证成本锚不被基差带着平亏
    basisElVolBps: 2,
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09,
    lighterTakerFeeBps: 0,
    openPosition: {
      side: 'buy' as const,
      qty: 2.2,
      entryPriceE: 131.00,
      entryPriceL: 131.00,
      openedAt,
      hedgePending: false,
    },
    ...overrides,
  });

  // 1. hedgePending=true 必须拒绝生成减仓报价
  const pending = evaluateMakerSignal(makeCloseInput(openedAt + 1_000, {
    openPosition: { side: 'buy', qty: 2.2, entryPriceE: 131.00, entryPriceL: 131.00, openedAt, hedgePending: true },
  }));
  assert.equal(pending.sellQuote, null);
  assert.match(pending.sellRejectReason ?? '', /对冲尚未结算/);

  // 2. 阶段 1（holdRatio = 0）：平仓卖价严格守在成本锚（breakeven=131.00 + target=1.0 bps => >=131.02），不会被 -8 bps basisEL 拉到 130.90 主动平亏
  const stage1 = evaluateMakerSignal(makeCloseInput(openedAt + 1_000));
  assert.ok(stage1.sellQuote, '阶段 1 应挂出保盈利减仓卖单');
  assert.ok(stage1.sellQuote.quotePrice >= 131.02, `阶段 1 减仓价不得低于成本+目标盈利，实得 ${stage1.sellQuote.quotePrice}`);

  // 3. 阶段 2a（holdRatio = 0.6，线性衰减中段）：仍保留正盈利目标（0.30 bps），不会提前归零交出全部利润
  const stage2Mid = evaluateMakerSignal(makeCloseInput(openedAt + 72_000, {
    binance: { at: openedAt + 72_000, src: openedAt + 71_990, bid: 130.98, ask: 130.99, microB: 130.985, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 },
  }));
  assert.ok(stage2Mid.sellQuote, '阶段 2a（holdRatio=0.6）应挂出保盈利减仓卖单');
  assert.ok(stage2Mid.sellQuote.quotePrice >= 131.01, `阶段 2a 仍应留正盈利目标，实得 ${stage2Mid.sellQuote.quotePrice}`);

  // 3b. 阶段 2b（holdRatio = 0.8，>= 0.75 保本窗）：目标降为精确毛保本，且 1-tick 盘口（0.76 bps < minQuoteOffsetBps 0.9）豁免偏移限制，可合法挂在卖一 131.00
  const stage2 = evaluateMakerSignal(makeCloseInput(openedAt + 96_000, {
    binance: { at: openedAt + 96_000, src: openedAt + 95_990, bid: 130.98, ask: 130.99, microB: 130.985, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 },
  }));
  assert.ok(stage2.sellQuote, '阶段 2b 1-tick 盘口减仓应豁免 minQuoteOffsetBps 拦截');
  assert.equal(stage2.sellQuote.quotePrice, 131.00, '阶段 2b 应贴至保本价 131.00 挂一档追平');

  // 4. 阶段 3（holdRatio = 1.9 / 5.0）：允许有限让利（<= maxConcession 1.0 bps，折合 130.99）压至贴盘口追平，且极端超时仍严守让利上限不无底线砸亏
  const stage3 = evaluateMakerSignal(makeCloseInput(openedAt + 228_000, {
    entropyDepth: makeBook(openedAt + 228_000, 130.97, 130.98, 10, openedAt + 227_960),
    binance: { at: openedAt + 228_000, src: openedAt + 227_990, bid: 130.97, ask: 130.98, microB: 130.975, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 },
  }));
  assert.ok(stage3.sellQuote, '阶段 3 应允许有限让利挂出减仓单');
  assert.ok(stage3.sellQuote.quotePrice < 131.00 && stage3.sellQuote.quotePrice >= 130.98, `阶段 3 让利应在有界范围内贴盘，实得 ${stage3.sellQuote.quotePrice}`);
  const stage3Capped = evaluateMakerSignal(makeCloseInput(openedAt + 600_000, {
    entropyDepth: makeBook(openedAt + 600_000, 130.90, 130.91, 10, openedAt + 599_960),
    binance: { at: openedAt + 600_000, src: openedAt + 599_990, bid: 130.90, ask: 130.91, microB: 130.905, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 },
  }));
  assert.ok(stage3Capped.sellQuote && stage3Capped.sellQuote.quotePrice >= 130.98, `阶段 3 极端超时让利须封顶，实得 ${stage3Capped.sellQuote?.quotePrice}`);

  // 5. 空仓（openPosition.side = 'sell'）对称成本锚验证：breakevenExitE = vwapSellL + (entryE - entryL)，不受 +8 bps basisEL 干扰
  const shortStage1 = evaluateMakerSignal(makeCloseInput(openedAt + 1_000, {
    basisElBps: 8,
    openPosition: {
      side: 'sell',
      qty: 2.2,
      entryPriceE: 131.00,
      entryPriceL: 131.00,
      openedAt,
      hedgePending: false,
    },
  }));
  assert.ok(shortStage1.buyQuote, '空仓阶段 1 应挂出保盈利减仓买单');
  assert.ok(shortStage1.buyQuote.quotePrice <= 130.98, `空仓阶段 1 买平价不得高于成本-目标盈利，实得 ${shortStage1.buyQuote.quotePrice}`);

  // 6. 减仓毒流放宽与非对称改价防抖
  const mildMove = { at: 5_000, src: 4_990, bid: 130.99, ask: 131.01, microB: 131.00, imbB: 0, velShortBps: 3.5, velLongBps: 0, ofiScore: 0 };
  assert.equal(checkToxicCancelForOrder('sell', 131.00, 131.015, mildMove, params, 0.5, { role: 'open', tickBps: 0.76 }).toxic, true);
  assert.equal(checkToxicCancelForOrder('sell', 131.00, 131.015, mildMove, params, 0.5, { role: 'close', holdRatio: 0.6, tickBps: 0.76 }).toxic, false, '减仓单应对温和急动与微幅公允价抖动放宽容忍');
  // 减仓卖单：从 131.00 改到 131.03（更被动，2.29 bps < 1.5*2 = 3 bps）不撤；改到 130.97（更激进贴盘，2.29 bps >= 2 bps）立刻改挂
  const rqParams = { ...params, requoteDriftBps: 2.0, minQuoteLifeMs: 800 };
  assert.equal(shouldRequote(131.00, 131.03, 1_000, 3_000, rqParams, 3, { bidE: 130.96, askE: 131.00 }, { role: 'close', side: 'sell' }), false);
  assert.equal(shouldRequote(131.00, 130.97, 1_000, 3_000, rqParams, 3, { bidE: 130.96, askE: 131.00 }, { role: 'close', side: 'sell' }), true);
});

test('自适应新公式：1-tick 盘口合法贴一档、exitEdgeBps 恒正且高基差波动自动抬升 minEdgeBps', () => {
  // 1. NVDA 典型 1-tick 盘口（tick=0.763, spreadE=0.839）：minQuoteOffsetBps 必须严格低于 tickBps，避免挂一档自撤
  const nvda = computeMakerAdaptiveTargets({
    tickBps: 0.763,
    spreadEBps: 0.839,
    spreadLBps: 0.59,
    binanceVolBps: 0.52,
    basisElBps: -5.77,
    basisElVolBps: 2.82,
    entropyLagMs: 281,
    netCostBps: -0.086,
    cycleMs: 1_050,
  });
  assert.ok(nvda.minQuoteOffsetBps < 0.763, `NVDA minQuoteOffsetBps 须 < 1 tick (0.763)，实得 ${nvda.minQuoteOffsetBps}`);
  assert.ok(nvda.exitEdgeBps >= 1.2, `NVDA exitEdgeBps 应随开仓门槛抬升留利（>= 1.2 bps），实得 ${nvda.exitEdgeBps}`);
  assert.ok(nvda.minEdgeBps >= 2.5, `NVDA 高基差抖动下 minEdgeBps 应抬升覆盖风险，实得 ${nvda.minEdgeBps}`);
  assert.ok(nvda.requoteDriftBps >= 2.0, `requoteDriftBps 下限应为 2.0 bps，实得 ${nvda.requoteDriftBps}`);
  assert.ok(nvda.minQuoteLifeMs >= 2_200, `minQuoteLifeMs 下限应为 2200 ms，实得 ${nvda.minQuoteLifeMs}`);

  // 2. SNDK 极高基差抖动（basisElVolBps=6.11, spreadE=2.9, spreadL=2.03）：minEdgeBps 显著抬升且 exitEdgeBps 正向留利并封顶 6 bps
  const sndk = computeMakerAdaptiveTargets({
    tickBps: 1.125,
    spreadEBps: 2.9,
    spreadLBps: 2.03,
    binanceVolBps: 1.94,
    basisElBps: -3.36,
    basisElVolBps: 6.11,
    entropyLagMs: 282,
    netCostBps: -0.086,
    cycleMs: 1_050,
  });
  assert.ok(sndk.minQuoteOffsetBps < 1.125, `SNDK minQuoteOffsetBps 须 < 1 tick (1.125)，实得 ${sndk.minQuoteOffsetBps}`);
  assert.ok(sndk.minEdgeBps >= 8.0, `SNDK 6.1 bps 基差抖动下 minEdgeBps 应 >= 8 bps 过滤噪声，实得 ${sndk.minEdgeBps}`);
  assert.ok(sndk.exitEdgeBps >= 3.0 && sndk.exitEdgeBps <= 6.0, `SNDK exitEdgeBps 应抬升并封顶 6 bps，实得 ${sndk.exitEdgeBps}`);

  // 3. 极高波动下 exitEdgeBps 依然落在 [0.5, min(6.0, minEdgeBps - 0.5)]
  const hiVol = computeMakerAdaptiveTargets({
    tickBps: 0.5,
    spreadEBps: 2.0,
    spreadLBps: 1.0,
    binanceVolBps: 20,
    basisElBps: 0,
    basisElVolBps: 1.0,
    entropyLagMs: 300,
    netCostBps: 0,
    cycleMs: 1_050,
  });
  assert.ok(hiVol.exitEdgeBps >= 0.5 && hiVol.exitEdgeBps <= Math.min(6.0, hiVol.minEdgeBps - 0.5));
});

test('对冲腿实时边际失效即时撤单：开仓/平仓成本锚同源口径、缓冲边界与深度缺失必撤', () => {
  assert.equal(computeHedgeEdgeBufferBps(0), 0.25);
  assert.equal(computeHedgeEdgeBufferBps(1.0), 0.35);
  assert.equal(computeHedgeEdgeBufferBps(10), 1.0);
  assert.equal(effectiveOpenBasisBps('buy', -4, 1), -4);
  assert.equal(effectiveOpenBasisBps('buy', 4, 2), 1);
  assert.equal(closeTargetPnlBps(0, 1.0, 2.0), 1.0);
  assert.equal(closeTargetPnlBps(0.25, 1.0, 2.0), 1.0);
  assert.ok(Math.abs(closeTargetPnlBps(0.5, 1.0, 2.0) - 0.5) < 1e-9);
  assert.equal(closeTargetPnlBps(0.75, 1.0, 2.0), 0);
  assert.equal(closeTargetPnlBps(0.9, 1.0, 2.0), 0);
  assert.equal(closeTargetPnlBps(1.5, 1.0, 2.0), -0.5);
  assert.equal(closeTargetPnlBps(5.0, 1.0, 2.0), -1.0);

  // 1. 深度缺失直接触发撤单
  const noDepth = checkHedgeEdgeCancelForOrder({
    side: 'buy',
    role: 'open',
    quotePrice: 182.0,
    vwapL: null,
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 0.5 },
  });
  assert.equal(noDepth.cancel, true);

  // 2. 开仓买单：minEdgeBps=3.0 => openFloorBps=1.5，tickBps=1.0 => buffer=0.35，触发阈值为 1.15 bps
  const openSafe = checkHedgeEdgeCancelForOrder({
    side: 'buy',
    role: 'open',
    quotePrice: 100.0,
    vwapL: 100.017, // liveEdge = 1.7 - 0.5 = 1.2 bps >= 1.15
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 0.5 },
    tickBps: 1.0,
  });
  assert.equal(openSafe.cancel, false);

  const openBreached = checkHedgeEdgeCancelForOrder({
    side: 'buy',
    role: 'open',
    quotePrice: 100.0,
    vwapL: 100.012, // liveEdge = 1.2 - 0.5 = 0.7 bps < 1.15
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 0.5 },
    tickBps: 1.0,
  });
  assert.equal(openBreached.cancel, true);
  assert.match(openBreached.reason ?? '', /开仓实时边际/);

  // 3. 平仓卖单（持仓成本锚）：entryE=100, entryL=100, netCost=0.5 => roundTrip=1.0 bps
  // holdRatio=0.3 时 targetPnl=0.45，closeFloorBps=max(0, 0.45 - max(0.5, 0.4*0.45))=0，buffer=0.35 => 触发阈值 -0.35 bps
  const closeOk = checkHedgeEdgeCancelForOrder({
    side: 'sell',
    role: 'close',
    quotePrice: 100.01,
    vwapL: 100.002, // breakeven=100.002, liveNet=(100.01-100.002)/100*10000 - 1.0 = -0.20 bps >= -0.35
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 0.5 },
    tickBps: 1.0,
    spreadEBps: 2.0,
    openPosition: { entryPriceE: 100, entryPriceL: 100, holdRatio: 0.3, hedgePending: false },
  });
  assert.equal(closeOk.cancel, false);

  const closeBreached = checkHedgeEdgeCancelForOrder({
    side: 'sell',
    role: 'close',
    quotePrice: 100.01,
    vwapL: 100.012, // liveNet = -0.2 - 1.0 = -1.2 bps < -0.35
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 0.5 },
    tickBps: 1.0,
    spreadEBps: 2.0,
    openPosition: { entryPriceE: 100, entryPriceL: 100, holdRatio: 0.3, hedgePending: false },
  });
  assert.equal(closeBreached.cancel, true);
  assert.match(closeBreached.reason ?? '', /平仓实时净利/);

  // 4. 软超时后（holdRatio=2.0，spreadEBps=2.0 => maxConcession=1.0 => closeFloorBps=-1.0，阈值=-1.35）：-1.2 bps 允许继续挂单
  const closeConcessionAllowed = checkHedgeEdgeCancelForOrder({
    side: 'sell',
    role: 'close',
    quotePrice: 100.01,
    vwapL: 100.012,
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 0.5 },
    tickBps: 1.0,
    spreadEBps: 2.0,
    openPosition: { entryPriceE: 100, entryPriceL: 100, holdRatio: 2.0, hedgePending: false },
  });
  assert.equal(closeConcessionAllowed.cancel, false);

  // 5. 高目标盈利守成期（exitEdgeBps=2.0, holdRatio=0.1 => targetPnl=2.0 => closeFloorBps=1.2，tickBps=1.0 => buffer=0.35，触发阈值=+0.85 bps）
  // 即使实时净利仍为正（+0.50 bps），击穿正收益护栏后必须立即撤单重挂；轻微抖动（+1.10 bps）不误撤
  const closeProfitSafe = checkHedgeEdgeCancelForOrder({
    side: 'sell',
    role: 'close',
    quotePrice: 100.03,
    vwapL: 100.009, // liveNet = (100.03 - 100.009)/100*10000 - 1.0 = +1.10 bps >= +0.85
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 2.0 },
    tickBps: 1.0,
    spreadEBps: 2.0,
    openPosition: { entryPriceE: 100, entryPriceL: 100, holdRatio: 0.1, hedgePending: false },
  });
  assert.equal(closeProfitSafe.cancel, false);
  assert.equal(closeProfitSafe.floorBps, 1.2);

  const closeProfitEroded = checkHedgeEdgeCancelForOrder({
    side: 'sell',
    role: 'close',
    quotePrice: 100.03,
    vwapL: 100.015, // liveNet = (100.03 - 100.015)/100*10000 - 1.0 = +0.50 bps < +0.85
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 2.0 },
    tickBps: 1.0,
    spreadEBps: 2.0,
    openPosition: { entryPriceE: 100, entryPriceL: 100, holdRatio: 0.1, hedgePending: false },
  });
  assert.equal(closeProfitEroded.cancel, true);
  assert.equal(closeProfitEroded.floorBps, 1.2);
  assert.match(closeProfitEroded.reason ?? '', /平仓实时净利/);

  // 无成本锚回退分支同构保护正收益底线
  const fallbackEroded = checkHedgeEdgeCancelForOrder({
    side: 'sell',
    role: 'close',
    quotePrice: 100.01,
    vwapL: 100.0, // liveEdge = 1.0 - 0.5 = 0.5 bps < 1.2 - 0.35 = 0.85
    netCostBps: 0.5,
    basisElBps: 0,
    basisElVolBps: 0,
    params: { minEdgeBps: 3.0, exitEdgeBps: 2.0 },
    tickBps: 1.0,
  });
  assert.equal(fallbackEroded.cancel, true);
  assert.equal(fallbackEroded.floorBps, 1.2);

  // closeTargetPnlBps 非正/非有限异常边界不产生 NaN，盈利目标保底 0.2 bps、超时让利下限 1.0 bps
  assert.equal(closeTargetPnlBps(-1, -2, 2), 0.2);
  assert.equal(closeTargetPnlBps(Number.NaN, 2, 2), 2);
  assert.equal(closeTargetPnlBps(0.1, Number.NaN, Number.NaN), 0.2);
  assert.equal(closeTargetPnlBps(1.5, 2, Number.NaN), -0.5);
});

test('computeOpenVenueScoreBps：剥离退远虚高边际、扣除平仓摩擦与基差抖动，修复宽点差场所反向占坑', () => {
  // 1. 复现线上 NVDA 倒挂场景：RH 因点差更宽算出更高 minEdgeBps 导致挂单更远、expectedEdgeBps 虚高，但综合评分必须严格低于窄点差 Lighter
  const lighterScore = computeOpenVenueScoreBps({
    expectedEdgeBps: 3.60,
    offsetFromSameBps: 2.20,
    spreadLBps: 1.32,
    basisElVolBps: 1.50,
    lighterTakerFeeBps: 0,
  });
  const rhScore = computeOpenVenueScoreBps({
    expectedEdgeBps: 4.46,
    offsetFromSameBps: 3.64,
    spreadLBps: 2.48,
    basisElVolBps: 1.50,
    lighterTakerFeeBps: 0,
  });
  assert.ok(lighterScore - rhScore > 1.0, `窄点差 Lighter 评分 (${lighterScore.toFixed(2)}) 须显著高于宽点差 RH (${rhScore.toFixed(2)})`);

  // 2. 点差内侧积极挂单（offset < 0）不得截断 offset，还原至一档真实边际后与一档挂单同口径可比
  const insideScore = computeOpenVenueScoreBps({
    expectedEdgeBps: 1.5,
    offsetFromSameBps: -0.5,
    spreadLBps: 1.0,
    basisElVolBps: 1.0,
    lighterTakerFeeBps: 0,
  });
  const touchScore = computeOpenVenueScoreBps({
    expectedEdgeBps: 2.0,
    offsetFromSameBps: 0,
    spreadLBps: 1.0,
    basisElVolBps: 1.0,
    lighterTakerFeeBps: 0,
  });
  assert.ok(Math.abs(insideScore - touchScore) < 1e-9, `点差内侧还原后应与一档一致：inside=${insideScore}, touch=${touchScore}`);

  // 3. 退远挂单（offset > 0）不仅剥离虚高边际，还叠加 0.25x 后排成交率惩罚
  const passiveScore = computeOpenVenueScoreBps({
    expectedEdgeBps: 4.0,
    offsetFromSameBps: 2.0,
    spreadLBps: 1.0,
    basisElVolBps: 1.0,
    lighterTakerFeeBps: 0,
  });
  assert.ok(Math.abs(touchScore - passiveScore - 0.5) < 1e-9, `退远 2 bps 应额外扣除 0.5 bps 成交率惩罚`);

  // 4. 非有限与极端异常输入安全清洗，永不返回 NaN
  const bad = computeOpenVenueScoreBps({
    expectedEdgeBps: Number.NaN,
    offsetFromSameBps: Number.POSITIVE_INFINITY,
    spreadLBps: 999,
    basisElVolBps: -5,
    lighterTakerFeeBps: 500,
  });
  assert.ok(Number.isFinite(bad), `异常输入须返回有限数值，实得 ${bad}`);
});

test('R3 P1-36：稀疏跳空（间隔 > shortWindowMs）按最近前驱点准确算出 velShortBps 并触发毒流撤单', () => {
  const tracker = new BinanceLeadTracker();
  // t=1_000 收到 100.00，静默 350ms（> shortWindowMs=300ms）后 t=1_350 跳涨 +15 bps 到 100.15
  tracker.push({ bid: 99.99, ask: 100.01, bidQty: 10, askQty: 10, at: 1_000 });
  tracker.push({ bid: 100.14, ask: 100.16, bidQty: 10, askQty: 10, at: 1_350 });
  const snap = tracker.snapshot(1_350, 300, 1_500);
  assert.ok(snap !== null);
  assert.ok(snap.velShortBps > 14 && snap.velShortBps < 16, `稀疏跳空 velShortBps 应约为 +15 bps，实得 ${snap.velShortBps}`);
  assert.ok(snap.velLongBps > 14 && snap.velLongBps < 16);

  const toxic = checkToxicCancelForOrder('sell', 100.10, 100.15, snap, { ...DEFAULT_MAKER_PAIR, toxicMoveBps: 3.0 });
  assert.equal(toxic.toxic, true, '卖单面对稀疏跳涨 +15 bps 必须触发毒流撤单');

  // 非有限价格或时间倒退报价不得污染环形缓冲
  tracker.push({ bid: Number.NaN, ask: 100.2, bidQty: 1, askQty: 1, at: 1_400 });
  tracker.push({ bid: 100.5, ask: 100.6, bidQty: 1, askQty: 1, at: 1_200 });
  const afterBad = tracker.snapshot(1_400, 300, 1_500);
  assert.equal(afterBad?.bid, 100.14);
});

test('R3 P1-34/P2-24：盘口倒挂、500 bps 价格错配、minQuote 实际成交价校验、NaN 防护与单字段配置修复', () => {
  const t = 1_700_000_060_000;
  const binance = {
    at: t - 20, src: t - 30, bid: 182.00, ask: 182.04, microB: 182.02,
    imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0,
  };
  const params = { ...DEFAULT_MAKER_PAIR, notionalUsd: 300, minEdgeBps: 0.5 };
  const baseInput = {
    now: t, params, maxQuoteAgeMs: 5_000, maxEntropyLagMs: 800,
    binance, entropyDepth: makeBook(t - 20, 181.95, 182.05, 5, t - 30), entropySrcMs: t - 30,
    lighterDepth: makeBook(t - 20, 182.10, 182.15, 10), basisEbBps: 0,
    entropySpec: ENT_SPEC, lighterSpec: LIGHTER_SPEC,
    entropyMakerNetFeeBps: -0.09, lighterTakerFeeBps: 0, openPosition: null,
  };

  // 1) Entropy 倒挂与 Lighter 倒挂立即撤单拦截
  const invE = evaluateMakerSignal({ ...baseInput, entropyDepth: makeBook(t - 20, 182.10, 182.05, 5, t - 30) });
  assert.equal(invE.ready, false);
  assert.ok(invE.globalCancelReason?.includes('倒挂'));
  const invL = evaluateMakerSignal({ ...baseInput, lighterDepth: makeBook(t - 20, 182.20, 182.10, 10) });
  assert.equal(invL.ready, false);
  assert.ok(invL.globalCancelReason?.includes('倒挂'));

  // 2) >500 bps 价格错配（如拆股或同名错标）必须立即拦截并撤单
  const mismatch = evaluateMakerSignal({ ...baseInput, lighterDepth: makeBook(t - 20, 200.00, 200.10, 10) });
  assert.equal(mismatch.ready, false);
  assert.equal(mismatch.globalCancelReason, '行情价格偏差过大');

  // 3) 实际 quotePrice / hedgeExpectedPx 低于 minQuote 时拒绝开仓单（midE=182.5 处 qty=0.06 名义 $10.95 >= $10.94，但实际买挂价 181.99 处 $10.9194 < $10.94）
  const tightMin = evaluateMakerSignal({
    ...baseInput,
    params: { ...params, notionalUsd: 11.0, minQuoteOffsetBps: 0, safetySkewBps: 0 },
    entropyDepth: makeBook(t - 20, 180.00, 185.00, 5, t - 30),
    lighterDepth: makeBook(t - 20, 182.00, 182.10, 10),
    entropySpec: { ...ENT_SPEC, sizeDecimals: 2, minBase: 0.01, minQuote: 10.94 },
    lighterSpec: { ...LIGHTER_SPEC, sizeDecimals: 2, minBase: 0.01, minQuote: 10.94 },
  });
  assert.equal(tightMin.buyQuote, null, '实际挂单或对冲名义低于 minQuote 时不得生成开仓单');
  assert.ok(tightMin.buyRejectReason?.includes('最小下单额'), `应提示最小下单额，实际 ${tightMin.buyRejectReason}`);

  // 4) NaN 防护：alignMakerQty、BasisDecompositionTracker、MakerAdaptiveTracker
  assert.equal(alignMakerQty(Number.NaN, 182, ENT_SPEC, LIGHTER_SPEC).ok, false);
  const basis = new BasisDecompositionTracker();
  basis.updateEntropy(t, 182, 182);
  basis.updateEntropy(Number.NaN, 182, 182);
  assert.equal(basis.basisEbBps, 0);
  const adaptive = new MakerAdaptiveTracker();
  adaptive.observe({
    nowMs: Number.NaN, tickBps: 0.5, spreadEBps: 2, spreadLBps: 1.5,
    velShortBps: 0, basisElBps: 0, rawBasisElBps: 0, entropyLagMs: 100, netCostBps: 0, cycleMs: 500,
  });
  assert.equal(adaptive.resolve(params, t).samples, 0);

  // 5) loadMakerConfig 局部单字段损坏仅修复该字段并标 repaired=true，不重置同组有效字段
  const loaded = loadMakerConfig({
    on: false,
    limits: { maxOpen: 5, dailyLossUsd: 'bad-value' },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: -999 },
    pairs: { 'lighter:NVDA|entropy:NVDA': { enabled: true, notionalUsd: 500, minEdgeBps: 'corrupt' } },
  });
  assert.equal(loaded.repaired, true);
  assert.equal(loaded.config.limits.maxOpen, 5, '同组有效 maxOpen 应保留');
  assert.equal(loaded.config.paper.strictness, 'optimistic', '同组有效 strictness 应保留');
  assert.equal(loaded.config.pairs['lighter:NVDA|entropy:NVDA']?.enabled, true);
  assert.equal(loaded.config.pairs['lighter:NVDA|entropy:NVDA']?.notionalUsd, 500, '同配对有效 notionalUsd 应保留');
  assert.equal(loaded.config.pairs['lighter:NVDA|entropy:NVDA']?.minEdgeBps, DEFAULT_MAKER_PAIR.minEdgeBps);
});
