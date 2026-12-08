import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BasisDecompositionTracker,
  BinanceLeadTracker,
  alignMakerQty,
  checkToxicCancelForOrder,
  computeEntropyLagMs,
  computeMicroprice,
  computeToxicFairBufferBps,
  effectiveFreshAt,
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
