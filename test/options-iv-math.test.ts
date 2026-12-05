import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCurrencyMetrics, buildHistorySeries, computeWindowStats, estimateBlack76Delta,
  evaluateRegime, parseDeribitOptionName,
  type IvBookRow, type IvDvolCandle, type IvInstrumentMeta, type IvRvPoint,
} from '../src/options/iv-math.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

test('Black-76 Δ 估算满足 ATM / OTM 方向与 Call−Put=1 恒等式，非法输入返回 null', () => {
  const callAtm = estimateBlack76Delta(100_000, 100_000, 90, 60, 'call')!;
  const putAtm = estimateBlack76Delta(100_000, 100_000, 90, 60, 'put')!;
  assert.ok(callAtm > 0.5 && callAtm < 0.65, `ATM call delta=${callAtm}`);
  assert.ok(Math.abs((callAtm - putAtm) - 1) < 1e-6);

  const otmCall = estimateBlack76Delta(100_000, 130_000, 120, 60, 'call')!;
  const otmPut = estimateBlack76Delta(100_000, 75_000, 120, 60, 'put')!;
  assert.ok(otmCall > 0.15 && otmCall < 0.40, `OTM call delta=${otmCall}`);
  assert.ok(otmPut < -0.15 && otmPut > -0.40, `OTM put delta=${otmPut}`);

  assert.equal(estimateBlack76Delta(0, 100_000, 90, 60, 'call'), null);
  assert.equal(estimateBlack76Delta(100_000, -1, 90, 60, 'call'), null);
  assert.equal(estimateBlack76Delta(100_000, 100_000, 0, 60, 'call'), null);
  assert.equal(estimateBlack76Delta(100_000, 100_000, 90, 0, 'call'), null);
});

test('parseDeribitOptionName 正确解析合法 BTC/ETH 合约并拒绝非法日期与币种', () => {
  const parsed = parseDeribitOptionName('BTC-25DEC26-100000-C');
  assert.deepEqual(parsed, {
    currency: 'BTC',
    expirationTimestamp: Date.UTC(2026, 11, 25, 8, 0, 0, 0),
    strike: 100_000,
    optionType: 'call',
  });
  const ethPut = parseDeribitOptionName('ETH-26MAR27-2500.5-P');
  assert.equal(ethPut?.currency, 'ETH');
  assert.equal(ethPut?.strike, 2500.5);
  assert.equal(ethPut?.optionType, 'put');

  assert.equal(parseDeribitOptionName('SOL-25DEC26-200-C'), null);
  assert.equal(parseDeribitOptionName('BTC-31FEB26-100000-C'), null);
  assert.equal(parseDeribitOptionName('BTC-PERPETUAL'), null);
});

test('computeWindowStats 正确计算经验分位、OHLC IV Rank 与样本完整度', () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const candles: IvDvolCandle[] = Array.from({ length: 30 }, (_, i) => {
    const close = 40 + i; // 40..69
    return { time: now - (29 - i) * DAY_MS, open: close, high: close + 5, low: close - 2, close };
  });
  // low = 38, high = 74
  const lowStats = computeWindowStats(candles, 42, now, 30, true);
  assert.equal(lowStats.sampleDays, 30);
  assert.equal(lowStats.complete, true);
  assert.equal(lowStats.low, 38);
  assert.equal(lowStats.high, 74);
  assert.equal(lowStats.median, 54.5);
  assert.equal(lowStats.percentile, 8.3); // (2 + 0.5)/30 * 100
  assert.equal(lowStats.ivRank, 11.1); // (42 - 38)/(74 - 38) * 100

  // Incomplete source pagination marks complete=false even if sample count looks sufficient.
  const incomplete = computeWindowStats(candles, 42, now, 30, false);
  assert.equal(incomplete.complete, false);

  // Insufficient history for 365D marks complete=false.
  const sparse365 = computeWindowStats(candles, 42, now, 365, true);
  assert.equal(sparse365.complete, false);

  // Spike above past high clamps IV Rank to 100.
  const spikeStats = computeWindowStats(candles, 130, now, 30, true);
  assert.equal(spikeStats.percentile, 100);
  assert.equal(spikeStats.ivRank, 100);

  // Flat high===low avoids divide-by-zero (returns null ivRank).
  const flat = computeWindowStats([{ time: now - DAY_MS, open: 50, high: 50, low: 50, close: 50 }], 50, now, 30, true);
  assert.equal(flat.ivRank, null);
  assert.equal(flat.percentile, 50);
});

test('buildCurrencyMetrics 正确聚合期限结构、25D 偏度、币本位折算 USD 成本、空盘口保留 null 及远期跨式与候选', () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const dayFloor = Math.floor(now / DAY_MS) * DAY_MS;
  const dailyDvol: IvDvolCandle[] = Array.from({ length: 365 }, (_, i) => {
    // 365D history ranging 45..85; anchored at 00:00 UTC as on Deribit; live hourly DVOL = 46 -> very low percentile.
    const close = i === 364 ? 46 : 45 + (i % 41);
    return { time: dayFloor - (364 - i) * DAY_MS, open: close, high: close + 2, low: close - 2, close };
  });
  const hourlyDvol: IvDvolCandle[] = [
    { time: now - 24 * HOUR_MS, open: 47, high: 47.5, low: 46.5, close: 47 },
    { time: now - HOUR_MS, open: 46.2, high: 46.5, low: 45.8, close: 46 },
  ];
  const rvPoints: IvRvPoint[] = [
    { time: now - 2 * HOUR_MS, value: 41.5 },
    { time: now - HOUR_MS, value: 42 },
  ];

  const frontExpiry = now + 10 * DAY_MS;
  const farExpiry = now + 120 * DAY_MS;
  const instruments = new Map<string, IvInstrumentMeta>();
  const bookRows: IvBookRow[] = [];

  const addOption = (
    name: string,
    expiry: number,
    strike: number,
    optionType: 'call' | 'put',
    markIv: number,
    bid: number | null,
    ask: number | null,
    mark: number,
    forward: number,
    oi = 100,
  ) => {
    instruments.set(name, {
      instrumentName: name, strike, optionType, expirationTimestamp: expiry, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1,
    });
    bookRows.push({
      instrumentName: name, markIv, bidPrice: bid, askPrice: ask,
      midPrice: bid !== null && ask !== null ? (bid + ask) / 2 : null,
      markPrice: mark, underlyingPrice: forward, underlyingIndex: 'SYN.BTC',
      openInterest: oi, volume: 10, volumeUsd: 25_000, creationTimestamp: now - 1000,
    });
  };

  // Front expiry (10D, forward 100,000, ATM IV = 44%)
  addOption('BTC-15DEC26-100000-C', frontExpiry, 100_000, 'call', 44, 0.025, 0.026, 0.0255, 100_000);
  addOption('BTC-15DEC26-100000-P', frontExpiry, 100_000, 'put', 44, 0.025, 0.026, 0.0255, 100_000);

  // Far expiry (120D, forward 102,000, ATM IV = 50% -> contango slope +6 pt)
  addOption('BTC-4APR27-102000-C', farExpiry, 102_000, 'call', 50, 0.10, 0.105, 0.1025, 102_000, 320);
  addOption('BTC-4APR27-102000-P', farExpiry, 102_000, 'put', 50, 0.10, 0.105, 0.1025, 102_000, 280);
  // ~25D Call (strike 130,000) & ~25D Put (strike 80,000), plus one-sided bid=null tail call (~12D, strike 160,000)
  addOption('BTC-4APR27-130000-C', farExpiry, 130_000, 'call', 52, 0.030, 0.032, 0.031, 102_000, 500);
  addOption('BTC-4APR27-80000-P', farExpiry, 80_000, 'put', 56, 0.040, 0.042, 0.041, 102_000, 450);
  addOption('BTC-4APR27-160000-C', farExpiry, 160_000, 'call', 55, null, 0.015, 0.014, 102_000, 50);

  const metrics = buildCurrencyMetrics({
    currency: 'BTC', nowMs: now, dailyDvol, dailyComplete: true, hourlyDvol, rvPoints, bookRows, instruments,
  });

  assert.equal(metrics.dvol, 46);
  assert.equal(metrics.dvolChange24h, -1);
  assert.equal(metrics.rv, 42);
  assert.equal(metrics.ivMinusRv, 4);
  assert.equal(metrics.termSummary.front?.atmIv, 44);
  assert.equal(metrics.termSummary.far?.atmIv, 50);
  assert.equal(metrics.termSummary.slopeFarMinusFront, 6);
  assert.equal(metrics.termSummary.shape, 'contango');
  assert.equal(metrics.regime.regime, 'low_vol_window');

  // 25D skew on far expiry: rr25 = 52 - 56 = -4, bf25 = 0.5*(52+56) - 50 = +4
  const farPoint = metrics.termStructure.find(p => p.expiry === farExpiry)!;
  assert.equal(farPoint.call25Iv, 52);
  assert.equal(farPoint.put25Iv, 56);
  assert.equal(farPoint.rr25, -4);
  assert.equal(farPoint.bf25, 4);

  // ATM straddle coin->USD conversion: (0.105 + 0.105) * 102000 = 21420 USD
  assert.equal(metrics.straddles.length, 1);
  assert.equal(metrics.straddles[0]!.askUsd, 21420);
  assert.equal(metrics.straddles[0]!.breakevenMovePct, 21);
  assert.equal(metrics.straddles[0]!.totalOi, 600);

  // One-sided quote preserves null bidUsd and null spreadPct (never coerced to 0).
  const oneSided = metrics.candidates.find(c => c.instrumentName === 'BTC-4APR27-160000-C')!;
  assert.equal(oneSided.bidCoin, null);
  assert.equal(oneSided.bidUsd, null);
  assert.equal(oneSided.spreadPct, null);
  assert.equal(oneSided.askUsd, 1530); // 0.015 * 102000

  // Two-sided OTM call calculates USD cost and spread properly.
  const otmCall = metrics.candidates.find(c => c.instrumentName === 'BTC-4APR27-130000-C')!;
  assert.equal(otmCall.askUsd, 3264); // 0.032 * 102000
  assert.equal(otmCall.ivVsAtm, 2); // 52 - 50
  assert.ok(otmCall.spreadPct !== null && otmCall.spreadPct > 6 && otmCall.spreadPct < 7);
});

test('evaluateRegime 区分飙升、倒挂、低波、贴水与常规区间', () => {
  assert.equal(evaluateRegime({ dvol: 105, dvolChange24h: 25, percentile365d: 99, ivMinusRv: 15, slopeFarMinusFront: -18, farAtmIv: 65 }).regime, 'vol_spike');
  assert.equal(evaluateRegime({ dvol: 62, dvolChange24h: 2, percentile365d: 55, ivMinusRv: 3, slopeFarMinusFront: -4, farAtmIv: 58 }).regime, 'backwardation');
  assert.equal(evaluateRegime({ dvol: 42, dvolChange24h: -0.5, percentile365d: 15, ivMinusRv: 2, slopeFarMinusFront: 4, farAtmIv: 48 }).regime, 'low_vol_window');
  assert.equal(evaluateRegime({ dvol: 50, dvolChange24h: 0, percentile365d: 45, ivMinusRv: -6, slopeFarMinusFront: 1, farAtmIv: 51 }).regime, 'iv_discount');
  assert.equal(evaluateRegime({ dvol: 55, dvolChange24h: 1, percentile365d: 50, ivMinusRv: 2, slopeFarMinusFront: 3, farAtmIv: 58 }).regime, 'neutral');
});

test('buildHistorySeries 按窗口选择小时/日线并对齐 RV，30D 抽稀上限 365 点', () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const hourly: IvDvolCandle[] = Array.from({ length: 720 }, (_, i) => ({
    time: now - (719 - i) * HOUR_MS, open: 50, high: 52, low: 49, close: 50 + (i % 5),
  }));
  const daily: IvDvolCandle[] = Array.from({ length: 365 }, (_, i) => ({
    time: now - (364 - i) * DAY_MS, open: 50, high: 55, low: 45, close: 50 + (i % 10),
  }));
  const rv: IvRvPoint[] = [
    { time: now - 3 * HOUR_MS, value: 44 },
    { time: now - HOUR_MS, value: 45 },
  ];

  const s30 = buildHistorySeries('30d', daily, hourly, rv, now);
  assert.ok(s30.length > 200 && s30.length <= 365);
  assert.equal(s30.at(-1)!.rv, 45);
  assert.equal(s30[0]!.rv, null);

  const s365 = buildHistorySeries('365d', daily, hourly, rv, now);
  assert.equal(s365.length, 365);
});

test('边界回归：UTC 18:00 日线回退不选今日活线、残缺 365D 样本不误报分位信号、跨式 mark=0 保留 null', () => {
  const now = Date.UTC(2026, 11, 5, 18, 0, 0);
  const dayFloor = Date.UTC(2026, 11, 5, 0, 0, 0);
  // Only 20 daily candles (incomplete 365D); yesterday close=50, today live close=68 -> +18 pt 24h jump.
  const dailyDvol: IvDvolCandle[] = Array.from({ length: 20 }, (_, i) => {
    const close = i === 19 ? 68 : i === 18 ? 50 : 60 + (i % 5);
    return { time: dayFloor - (19 - i) * DAY_MS, open: close, high: close + 1, low: close - 1, close };
  });
  const farExp = now + 120 * DAY_MS;
  const instruments = new Map<string, IvInstrumentMeta>([
    ['BTC-4APR27-100000-C', { instrumentName: 'BTC-4APR27-100000-C', strike: 100_000, optionType: 'call', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
    ['BTC-4APR27-100000-P', { instrumentName: 'BTC-4APR27-100000-P', strike: 100_000, optionType: 'put', expirationTimestamp: farExp, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
  ]);
  const bookRows: IvBookRow[] = [
    { instrumentName: 'BTC-4APR27-100000-C', markIv: 50, bidPrice: null, askPrice: null, midPrice: null, markPrice: 0, underlyingPrice: 100_000, underlyingIndex: 'SYN.BTC', openInterest: 10, volume: 0, volumeUsd: 0, creationTimestamp: now },
    { instrumentName: 'BTC-4APR27-100000-P', markIv: 50, bidPrice: null, askPrice: null, midPrice: null, markPrice: 0.08, underlyingPrice: 100_000, underlyingIndex: 'SYN.BTC', openInterest: 10, volume: 0, volumeUsd: 0, creationTimestamp: now },
  ];

  // Hourly missing: daily fallback at UTC 18:00 must pick yesterday (50), not today (68)!
  const spiked = buildCurrencyMetrics({
    currency: 'BTC', nowMs: now, dailyDvol, dailyComplete: true, hourlyDvol: [], rvPoints: [], bookRows, instruments,
  });
  assert.equal(spiked.dvol, 68);
  assert.equal(spiked.dvolChange24h, 18);
  assert.equal(spiked.straddles[0]!.markUsd, null);
  assert.equal(spiked.straddles[0]!.breakevenMovePct, null);

  // Incomplete 365D history with very low DVOL (30) must NOT claim low_vol_window!
  const sparseLow: IvDvolCandle[] = Array.from({ length: 20 }, (_, i) => {
    const close = i === 19 ? 30 : i === 18 ? 30.5 : 55;
    return { time: dayFloor - (19 - i) * DAY_MS, open: close, high: close + 1, low: close - 1, close };
  });
  const incompleteLow = buildCurrencyMetrics({
    currency: 'BTC', nowMs: now, dailyDvol: sparseLow, dailyComplete: false, hourlyDvol: [], rvPoints: [], bookRows, instruments,
  });
  assert.equal(incompleteLow.stats.d365.complete, false);
  assert.equal(incompleteLow.regime.regime, 'neutral');
  assert.ok(incompleteLow.regime.reasons.some(r => r.includes('样本不足')));
});
