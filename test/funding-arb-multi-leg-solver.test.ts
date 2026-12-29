import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_VENUES,
  round2,
  type FundingArbCategory,
  type FundingArbMarketSnapshot,
  type FundingArbVenueHealth,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type PairSettledLookup,
} from '../src/funding-arb/types.ts';
import {
  DEFAULT_MULTI_LEG_QUERY,
  MULTI_LEG_BOOK_TIME_BIAS,
  MULTI_LEG_SCORE_WEIGHTS,
  MULTI_LEG_SORT_KEYS,
  multiLegPositive,
  multiLegWatchReason,
  normalizeMultiLegQuery,
  parseAnchorSymbolInput,
  parseMultiLegSearchParams,
  type MultiLegCandidateRow,
  type MultiLegSampleSeries,
} from '../src/funding-arb/multi-leg-types.ts';
import {
  buildCategoryReturnUniverse,
  computeTuplePsdCovariance,
  filterEligibleAssetLegs,
  resolveVenueLegMargin,
} from '../src/funding-arb/multi-leg-returns.ts';
import {
  compareMultiLegCandidates,
  solveMultiLegFundingArb,
} from '../src/funding-arb/multi-leg-solver.ts';

/** 确定性 LCG 伪随机数生成器，保证离线单测与性能基准 100% 可复现。 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function nextGaussian(rng: () => number): number {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

interface SyntheticSeriesPoint {
  bucketAt: number;
  annRate: number;
  mid: number | null;
  observedAt?: number;
  bookAt?: number;
}

/** 构造与 store.ts CompactLegSeries 完全同构的零拷贝测试序列。 */
function makeCompactSeries(
  points: readonly SyntheticSeriesPoint[],
  identity: string | null = 'id-v1',
): MultiLegSampleSeries {
  const n = points.length;
  const buckets = new Float64Array(n);
  const rates = new Float64Array(n);
  const mid = new Float64Array(n);
  const observedOffset = new Uint32Array(n);
  const bookOffset = new Uint16Array(n);

  for (let i = 0; i < n; i++) {
    const p = points[i]!;
    buckets[i] = p.bucketAt;
    rates[i] = p.annRate;
    if (p.mid !== null && Number.isFinite(p.mid) && p.mid > 0) {
      const obs = p.observedAt ?? (p.bucketAt + 5_000);
      const bk = p.bookAt ?? (obs - 500);
      mid[i] = p.mid;
      observedOffset[i] = Math.max(0, obs - p.bucketAt);
      bookOffset[i] = Math.max(1, bk - obs + MULTI_LEG_BOOK_TIME_BIAS);
    } else {
      bookOffset[i] = 0;
    }
  }

  return {
    length: n,
    identity,
    books: { mid, observedOffset, bookOffset },
    at(index: number): number {
      return buckets[index]!;
    },
    rate(index: number): number {
      return rates[index]!;
    },
    lastAt(): number {
      return n > 0 ? buckets[n - 1]! : -Infinity;
    },
    lowerBound(targetAt: number): number {
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (buckets[m]! < targetAt) lo = m + 1;
        else hi = m;
      }
      return lo;
    },
    upperBound(targetAt: number): number {
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (buckets[m]! <= targetAt) lo = m + 1;
        else hi = m;
      }
      return lo;
    },
  };
}

function makeLeg(overrides: Partial<FundingArbVenueLeg> & {
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  venue: FundingArbVenueId;
  annualized: number;
  now: number;
  midPrice?: number;
}): FundingArbVenueLeg {
  const { now, midPrice = 100, ...rest } = overrides;
  const spreadBps = rest.spreadBps !== undefined ? rest.spreadBps : 2;
  const halfSpread = spreadBps !== null ? (spreadBps / 20_000) : 0;
  const bid = rest.bid !== undefined ? rest.bid : (midPrice > 0 ? midPrice * (1 - halfSpread) : null);
  const ask = rest.ask !== undefined ? rest.ask : (midPrice > 0 ? midPrice * (1 + halfSpread) : null);
  const isVar = rest.venue === 'variational';
  return {
    assetKey: rest.assetKey,
    symbol: rest.symbol,
    category: rest.category,
    venue: rest.venue,
    contractSymbol: rest.contractSymbol ?? (rest.venue === 'okx' ? `${rest.symbol}-USDT-SWAP` : `${rest.symbol}USDT`),
    quoteCurrency: rest.quoteCurrency ?? (isVar || rest.venue === 'hyperliquid' || rest.venue === 'lighter' ? 'USDC' : 'USDT'),
    historyIdentity: rest.historyIdentity !== undefined ? rest.historyIdentity : `${rest.venue}:${rest.symbol}:v1`,
    listedAt: rest.listedAt ?? (now - 180 * 86_400_000),
    annualized: rest.annualized,
    rate: rest.rate !== undefined ? rest.rate : (rest.annualized * 8) / 8760,
    intervalHours: rest.intervalHours !== undefined ? rest.intervalHours : 8,
    nextFundingAt: rest.nextFundingAt !== undefined ? rest.nextFundingAt : (now + 2 * 3_600_000),
    fundingAt: rest.fundingAt ?? (now - 10_000),
    bid,
    ask,
    mark: rest.mark !== undefined ? rest.mark : midPrice,
    bidAskAt: rest.bidAskAt !== undefined ? rest.bidAskAt : (now - 2_000),
    spreadAt: rest.spreadAt !== undefined ? rest.spreadAt : (now - 2_000),
    markAt: rest.markAt !== undefined ? rest.markAt : (now - 2_000),
    spreadBps,
    spread1kBps: rest.spread1kBps !== undefined ? rest.spread1kBps : (isVar ? spreadBps : null),
    spread100kBps: rest.spread100kBps !== undefined ? rest.spread100kBps : (isVar ? spreadBps : null),
    varQuotes: rest.varQuotes !== undefined
      ? rest.varQuotes
      : (isVar && bid !== null && ask !== null && spreadBps !== null
          ? {
              base: { bid, ask, spreadBps },
              size1k: { bid, ask, spreadBps },
              size100k: { bid, ask, spreadBps },
            }
          : null),
    takerFeeBps: rest.takerFeeBps !== undefined ? rest.takerFeeBps : (isVar || rest.venue === 'lighter' ? 0 : 4.5),
    marketStatus: rest.marketStatus ?? 'open',
    volume24hUsd: rest.volume24hUsd !== undefined ? rest.volume24hUsd : 50_000_000,
    openInterestUsd: rest.openInterestUsd !== undefined ? rest.openInterestUsd : 20_000_000,
    scaled: rest.scaled ?? false,
  };
}

function makeSnapshot(legs: readonly FundingArbVenueLeg[], now: number): FundingArbMarketSnapshot {
  const byAsset = new Map<string, FundingArbVenueLeg[]>();
  const counts = new Map<FundingArbVenueId, number>();
  for (const leg of legs) {
    let list = byAsset.get(leg.assetKey);
    if (!list) {
      list = [];
      byAsset.set(leg.assetKey, list);
    }
    list.push(leg);
    counts.set(leg.venue, (counts.get(leg.venue) ?? 0) + 1);
  }
  const venues: FundingArbVenueHealth[] = FUNDING_ARB_VENUES
    .filter(v => v.corePerp || counts.has(v.id))
    .map(v => ({
      id: v.id,
      name: v.name,
      kind: v.kind,
      ok: (counts.get(v.id) ?? 0) > 0,
      source: 'monitor',
      count: counts.get(v.id) ?? 0,
      updatedAt: (counts.get(v.id) ?? 0) > 0 ? now : null,
      error: null,
    }));
  return {
    capturedAt: now,
    monitorSource: 'monitor',
    varSource: counts.has('variational') ? 'var_directory' : 'none',
    venues,
    byAsset,
  };
}

/** 对任意输出组合执行 D1 全量数学与金融不变量断言。 */
function assertCandidateInvariants(row: MultiLegCandidateRow, minVolReductionPct: number): void {
  assert.ok(row.legCount === 4 || row.legCount === 6 || row.legCount === 8);
  assert.equal(row.pairs.length * 2, row.legCount);
  assert.equal(row.pairCount * 2, row.legCount);
  assert.equal(row.venueBreakdown.length, row.venueCount);
  assert.ok(row.venueCount >= 2 && row.venueCount <= 4);

  // 1) 每个标的跨所多空名义严格相等（全局净敞口 === 0），且严禁跨命名空间混配
  const netByAsset = new Map<string, number>();
  let totalLegsCounted = 0;
  for (const v of row.venueBreakdown) {
    assert.ok(v.longLegs.length >= 1, `场所 ${v.venue} 缺少多头腿（不允许单边裸奔）`);
    assert.ok(v.shortLegs.length >= 1, `场所 ${v.venue} 缺少空头腿（不允许单边裸奔）`);
    assert.ok(v.longGrossUsd > 0 && v.shortGrossUsd > 0);
    // 单所波动严格小于未对冲单腿波动线性之和
    assert.ok(
      v.hedgedDailyVolUsd < v.rawDailyVolUsd,
      `场所 ${v.venue} 对冲后波动 (${v.hedgedDailyVolUsd}) 未严格小于未对冲波动和 (${v.rawDailyVolUsd})`,
    );
    assert.ok(
      v.volReductionPct + 1e-6 >= minVolReductionPct,
      `场所 ${v.venue} 减震率 ${v.volReductionPct}% 低于门槛 ${minVolReductionPct}%`,
    );
    assert.ok(v.minIntraVenueCorr >= 0.10 - 1e-4, `场所 ${v.venue} 所内相关性过低: ${v.minIntraVenueCorr}`);

    for (const l of v.longLegs) {
      assert.ok(l.assetKey.startsWith(`${row.category}:`), `跨命名空间混配: ${l.assetKey} vs ${row.category}`);
      netByAsset.set(l.assetKey, round2((netByAsset.get(l.assetKey) ?? 0) + l.notionalUsd));
      totalLegsCounted++;
    }
    for (const s of v.shortLegs) {
      assert.ok(s.assetKey.startsWith(`${row.category}:`), `跨命名空间混配: ${s.assetKey} vs ${row.category}`);
      netByAsset.set(s.assetKey, round2((netByAsset.get(s.assetKey) ?? 0) - s.notionalUsd));
      totalLegsCounted++;
    }
  }
  assert.equal(totalLegsCounted, row.legCount);
  for (const [ak, net] of netByAsset) {
    assert.equal(net, 0, `标的 ${ak} 全局多空净敞口不为 0: ${net}`);
  }

  // 2) 单边名义与双边总名义 2 倍关系、保证金求和与有效杠杆一致性
  assert.equal(row.utilization.grossNotionalUsd, round2(2 * row.utilization.singleSideNotionalUsd));
  assert.ok(
    Math.abs(row.utilization.effectiveGrossLeverage - 2 * row.utilization.effectiveSingleSideLeverage) <= 0.02,
  );
  const sumVenueReq = row.venueBreakdown.reduce((acc, v) => acc + v.requiredMarginUsd, 0);
  assert.ok(
    Math.abs(sumVenueReq - row.utilization.requiredMarginUsd) <= 0.05,
    `各所保证金之和 ${sumVenueReq} 与总保证金 ${row.utilization.requiredMarginUsd} 不一致`,
  );
  assert.ok(row.utilization.requiredMarginUsd <= row.utilization.baselineMarginUsd + 0.02);

  // 3) 收益、持有期、8760h/365d 与磨损自洽性
  if (row.costComplete) {
    assert.notEqual(row.wear.totalWearBps, null);
    assert.notEqual(row.wear.totalWearUsd, null);
    assert.notEqual(row.yield.expectedNetUsd, null);
    assert.notEqual(row.yield.netRoeAnn, null);
    const expectedNetCheck = round2(row.yield.grossFundingUsd - row.wear.totalWearUsd!);
    assert.ok(Math.abs(row.yield.expectedNetUsd! - expectedNetCheck) <= 0.03);
    if (row.yield.grossHistoryAnn !== null) {
      const conservativeRate = Math.min(row.yield.grossCurrentAnn, row.yield.grossHistoryAnn);
      const conservativeUsd = row.utilization.singleSideNotionalUsd * conservativeRate
        * (row.yield.holdingHours / 8760) - row.wear.totalWearUsd!;
      assert.ok(row.yield.conservativeNetUsd !== null);
      assert.ok(Math.abs(row.yield.conservativeNetUsd - conservativeUsd) <= 0.03);
      assert.ok(row.yield.conservativeNetUsd <= row.yield.expectedNetUsd!);
    } else {
      assert.equal(row.yield.conservativeNetUsd, null);
    }
    const roeCheck = (row.yield.expectedNetUsd! / row.utilization.requiredMarginUsd) * (8760 / row.yield.holdingHours);
    assert.ok(Math.abs(row.yield.netRoeAnn! - roeCheck) <= 1e-3);
    if (row.wear.paybackDays !== null && row.wear.paybackHours !== null) {
      assert.ok(Math.abs(row.wear.paybackHours - 24 * row.wear.paybackDays) <= 0.25);
    }
  } else {
    assert.equal(row.wear.totalWearBps, null);
    assert.equal(row.wear.totalWearUsd, null);
    assert.equal(row.wear.paybackDays, null);
    assert.equal(row.yield.expectedNetUsd, null);
    assert.equal(row.yield.conservativeNetUsd, null);
    assert.equal(row.yield.netRoeAnn, null);
    assert.ok(Boolean(row.wear.missingCostNote));
    assert.ok(row.score.total <= 49.9 + 1e-6, `缺成本组合评分须封顶 49.9，实际 ${row.score.total}`);
  }

  // 4) 五维权重归一化、抗 ADL 指标范围与 CrossEx 劣势封顶不变量
  const w = row.score.weights;
  assert.ok(
    Math.abs(w.capacity + w.utilization + w.stability + w.yield + w.wear - 1) <= 1e-6,
    '五维评分权重之和须严格为 1.0',
  );
  assert.deepEqual(w, MULTI_LEG_SCORE_WEIGHTS);
  assert.ok(row.quality.antiAdlScore >= 0 && row.quality.antiAdlScore <= 100);
  assert.ok(['low', 'medium', 'high'].includes(row.quality.adlRiskLevel));
  assert.ok(['full', 'partial', 'none'].includes(row.utilization.crossExMode));
  if (row.utilization.belowCrossEx) {
    assert.ok(row.score.total <= 54.9 + 1e-6, `低于 CrossEx 利用率的组合评分须封顶 54.9，实际 ${row.score.total}`);
  }
}

test('参数校验契约：支持默认查询、锚定标的规范化，并严格拒绝冲突类别、现货合成场所与越界参数', () => {
  const def = parseMultiLegSearchParams(new URLSearchParams(), { rejectUnknownKeys: true });
  assert.equal(def.ok, true);
  if (def.ok) {
    assert.deepEqual(def.value, DEFAULT_MULTI_LEG_QUERY);
  }

  const custom = parseMultiLegSearchParams(new URLSearchParams({
    legCount: '6',
    topology: 'multi_venue',
    category: 'equity',
    anchorSymbol: 'koru',
    capitalUsd: '25000',
    maxLeverage: '8',
    safetySigma: '3.5',
    minVolReductionPct: '25',
    holdingHours: '120',
    execMode: 'taker',
    sort: 'netRoeDesc',
  }), { rejectUnknownKeys: true });
  assert.equal(custom.ok, true);
  if (custom.ok) {
    assert.equal(custom.value.legCount, 6);
    assert.equal(custom.value.topology, 'multi_venue');
    assert.equal(custom.value.anchorSymbol, 'KORU');
    assert.equal(custom.value.capitalUsd, 25_000);
    assert.equal(custom.value.holdingHours, 120);
  }

  // 分类冲突：category=crypto 但 anchorSymbol=equity:KORU
  const catConflict = parseMultiLegSearchParams(new URLSearchParams({
    category: 'crypto',
    anchorSymbol: 'equity:KORU',
  }));
  assert.equal(catConflict.ok, false);

  // 拒绝合成现货场所 hl-spot
  const spotVenue = parseMultiLegSearchParams(new URLSearchParams({ venue: 'hl-spot' }));
  assert.equal(spotVenue.ok, false);

  // 拒绝非整数 holdingHours 与未知参数键
  const badHours = parseMultiLegSearchParams(new URLSearchParams({ holdingHours: '12.5' }));
  assert.equal(badHours.ok, false);
  const badKey = parseMultiLegSearchParams(new URLSearchParams({ unknownField: '1' }), { rejectUnknownKeys: true });
  assert.equal(badKey.ok, false);

  assert.equal(parseAnchorSymbolInput('  equity:tsla ')?.assetKey, 'equity:TSLA');
  assert.equal(normalizeMultiLegQuery({ legCount: 8, capitalUsd: -5 }).capitalUsd, DEFAULT_MULTI_LEG_QUERY.capitalUsd);
  assert.equal(resolveVenueLegMargin('binance', 'crypto', 'BTC', 12).effectiveMaxLeverage, 12);
  assert.equal(resolveVenueLegMargin('variational', 'equity', 'AAPL', 30).effectiveMaxLeverage, 10);
});

test('4 腿双所对冲与锚定护盾：高相关多空有效压降单所 1d 波动并满足全部收益/磨损/杠杆恒等式', () => {
  const rng = createRng(20261226);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 12, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 120_000;
  const steps = 160; // 40 小时 15m 序列

  // 构造高相关共同市场因子：SOL（波动较高，主收息锚定腿）与 BTC（低成本相关性护盾腿）
  let pBtc = 95_000;
  let pSol = 190;
  const btcBinancePts: SyntheticSeriesPoint[] = [];
  const btcLighterPts: SyntheticSeriesPoint[] = [];
  const solBinancePts: SyntheticSeriesPoint[] = [];
  const solLighterPts: SyntheticSeriesPoint[] = [];

  for (let i = 0; i < steps; i++) {
    const t = refBucket - (steps - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) {
      const marketFactor = nextGaussian(rng) * 0.0045;
      const btcIdio = nextGaussian(rng) * 0.0012;
      const solIdio = nextGaussian(rng) * 0.0018;
      pBtc *= Math.exp(marketFactor + btcIdio);
      pSol *= Math.exp(1.35 * marketFactor + solIdio);
    }
    // SOL 在 Lighter 高正费率 (+46%)、Binance 低费率 (+4%) => Long Binance / Short Lighter 净收 +42%
    // BTC 在 Lighter (+9%)、Binance (+11%) => Long Lighter / Short Binance 护盾方向轻微付息 -2%，但大幅对冲两所单边波动！
    solBinancePts.push({ bucketAt: t, annRate: 0.04, mid: pSol });
    solLighterPts.push({ bucketAt: t, annRate: 0.46, mid: pSol * 1.0002 });
    btcBinancePts.push({ bucketAt: t, annRate: 0.11, mid: pBtc });
    btcLighterPts.push({ bucketAt: t, annRate: 0.09, mid: pBtc * 0.9999 });
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>([
    ['crypto:SOL\0binance', makeCompactSeries(solBinancePts, 'bin:SOL')],
    ['crypto:SOL\0lighter', makeCompactSeries(solLighterPts, 'lt:SOL')],
    ['crypto:BTC\0binance', makeCompactSeries(btcBinancePts, 'bin:BTC')],
    ['crypto:BTC\0lighter', makeCompactSeries(btcLighterPts, 'lt:BTC')],
  ]);

  const snapshot = makeSnapshot([
    makeLeg({ assetKey: 'crypto:SOL', symbol: 'SOL', category: 'crypto', venue: 'binance', annualized: 0.04, now: evalNow, midPrice: pSol, spreadBps: 1.5, takerFeeBps: 4 }),
    makeLeg({ assetKey: 'crypto:SOL', symbol: 'SOL', category: 'crypto', venue: 'lighter', annualized: 0.46, now: evalNow, midPrice: pSol, spreadBps: 2.0, takerFeeBps: 0 }),
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'binance', annualized: 0.11, now: evalNow, midPrice: pBtc, spreadBps: 1.0, takerFeeBps: 4 }),
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'lighter', annualized: 0.09, now: evalNow, midPrice: pBtc, spreadBps: 1.2, takerFeeBps: 0 }),
  ], evalNow);

  const view = solveMultiLegFundingArb(snapshot, {
    legCount: 4,
    anchorSymbol: 'SOL',
    capitalUsd: 10_000,
    maxLeverage: 12,
    safetySigma: 3,
    minVolReductionPct: 30,
    holdingHours: 120,
    window: '3d',
  }, {
    now: evalNow,
    getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
  });

  assert.equal(view.rows.length, 1);
  const row = view.rows[0]!;
  assertCandidateInvariants(row, 30);
  assert.equal(row.hasAnchor, true);
  assert.equal(row.topology, 'dual_venue');
  assert.equal(row.legCount, 4);
  assert.ok(row.utilization.worstVenueVolReductionPct >= 40, `预期显著减震 >=40%，实际 ${row.utilization.worstVenueVolReductionPct}%`);
  assert.ok(row.utilization.marginSavedPct > 15, `预期节约保证金 >15%，实际 ${row.utilization.marginSavedPct}%`);
  assert.ok((row.yield.netRoeAnn ?? 0) > 0.20, `预期高净 ROE >20%，实际 ${row.yield.netRoeAnn}`);

  const solPair = row.pairs.find(p => p.symbol === 'SOL')!;
  const btcPair = row.pairs.find(p => p.symbol === 'BTC')!;
  assert.equal(solPair.isAnchor, true);
  assert.equal(solPair.longVenue, 'binance');
  assert.equal(solPair.shortVenue, 'lighter');
  assert.equal(btcPair.longVenue, 'lighter');
  assert.equal(btcPair.shortVenue, 'binance');
  assert.equal(btcPair.role, 'margin_shield');
});

test('6 腿 3 所环路与 8 腿 4 所环路/双所篮子：多所闭环严格配平且每所均持多空', () => {
  const rng = createRng(8848);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 15, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 60_000;
  const steps = 140;

  const symbols = ['BTC', 'ETH', 'SOL', 'BNB'] as const;
  const venues: readonly FundingArbVenueId[] = ['binance', 'bybit', 'hyperliquid', 'lighter'];
  const basePrices: Record<typeof symbols[number], number> = { BTC: 96_000, ETH: 3_400, SOL: 195, BNB: 690 };
  // 设计环路最优费率矩阵：
  // BTC: Long binance (-0.05) -> Short bybit (+0.28)
  // ETH: Long bybit (-0.04) -> Short hyperliquid (+0.30)
  // SOL: Long hyperliquid (-0.02) -> Short lighter (+0.34) (及 Short binance +0.26 供 3 所环路闭合)
  // BNB: Long lighter (-0.03) -> Short binance (+0.29)
  const rateTable: Record<typeof symbols[number], Record<string, number>> = {
    BTC: { binance: -0.05, bybit: 0.28, hyperliquid: 0.12, lighter: 0.10 },
    ETH: { binance: 0.24, bybit: -0.04, hyperliquid: 0.30, lighter: 0.11 },
    SOL: { binance: 0.26, bybit: 0.10, hyperliquid: -0.02, lighter: 0.34 },
    BNB: { binance: 0.29, bybit: 0.25, hyperliquid: 0.08, lighter: -0.03 },
  };

  const prices = { ...basePrices };
  const seriesPoints = new Map<string, SyntheticSeriesPoint[]>();
  for (const sym of symbols) {
    for (const v of venues) seriesPoints.set(`crypto:${sym}\0${v}`, []);
  }

  for (let i = 0; i < steps; i++) {
    const t = refBucket - (steps - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) {
      const common = nextGaussian(rng) * 0.005;
      prices.BTC *= Math.exp(0.95 * common + nextGaussian(rng) * 0.0012);
      prices.ETH *= Math.exp(1.10 * common + nextGaussian(rng) * 0.0014);
      prices.SOL *= Math.exp(1.25 * common + nextGaussian(rng) * 0.0018);
      prices.BNB *= Math.exp(0.90 * common + nextGaussian(rng) * 0.0013);
    }
    for (const sym of symbols) {
      for (const v of venues) {
        seriesPoints.get(`crypto:${sym}\0${v}`)!.push({
          bucketAt: t,
          annRate: rateTable[sym][v]!,
          mid: prices[sym],
        });
      }
    }
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>();
  const liveLegs: FundingArbVenueLeg[] = [];
  for (const sym of symbols) {
    for (const v of venues) {
      const key = `crypto:${sym}\0${v}`;
      seriesMap.set(key, makeCompactSeries(seriesPoints.get(key)!, `${v}:${sym}`));
      liveLegs.push(makeLeg({
        assetKey: `crypto:${sym}`,
        symbol: sym,
        category: 'crypto',
        venue: v,
        annualized: rateTable[sym][v]!,
        now: evalNow,
        midPrice: prices[sym],
      }));
    }
  }
  const snapshot = makeSnapshot(liveLegs, evalNow);
  const opts = { now: evalNow, getLegSeries: (ak: string, v: FundingArbVenueId) => seriesMap.get(`${ak}\0${v}`) ?? null };

  // 1) 6 腿 3 所环路
  const view6Multi = solveMultiLegFundingArb(snapshot, { legCount: 6, topology: 'multi_venue', minVolReductionPct: 25 }, opts);
  assert.ok(view6Multi.rows.length >= 1, '应找到 6 腿 3 所环路组合');
  for (const r of view6Multi.rows) {
    assert.equal(r.legCount, 6);
    assert.equal(r.topology, 'multi_venue');
    assert.equal(r.venueCount, 3);
    assertCandidateInvariants(r, 25);
  }

  // 2) 8 腿 4 所环路 / 3 所平衡
  const view8Multi = solveMultiLegFundingArb(snapshot, { legCount: 8, topology: 'multi_venue', minVolReductionPct: 25 }, opts);
  assert.ok(view8Multi.rows.length >= 1, '应找到 8 腿多所平衡组合');
  assert.ok(view8Multi.rows.some(r => r.venueCount === 4), '应包含 8 腿 4 所连通环路');
  for (const r of view8Multi.rows) {
    assert.equal(r.legCount, 8);
    assert.equal(r.topology, 'multi_venue');
    assertCandidateInvariants(r, 25);
  }

  // 3) 8 腿双所对冲
  const view8Dual = solveMultiLegFundingArb(snapshot, { legCount: 8, topology: 'dual_venue', minVolReductionPct: 25 }, opts);
  assert.ok(view8Dual.rows.length >= 1, '应找到 8 腿双所对冲组合');
  for (const r of view8Dual.rows) {
    assert.equal(r.legCount, 8);
    assert.equal(r.venueCount, 2);
    assertCandidateInvariants(r, 25);
  }

  // 4) 4 腿 + multi_venue 拓扑明确降级提示
  const view4Multi = solveMultiLegFundingArb(snapshot, { legCount: 4, topology: 'multi_venue' }, opts);
  assert.equal(view4Multi.rows.length, 0);
  assert.ok(view4Multi.diagnostics.degradedReason?.includes('4 腿'));
});

test('风险模型防线：半正定协方差、股票休市平线过滤、零未来函数泄露、crypto/equity 命名空间隔离与 [0.5, 2.0] 中价防护', () => {
  const rng = createRng(424242);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 18, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 30_000;
  const steps = 80;

  // 1) 股票休市平线过滤：equity:FLAT 连续 70 个桶价格完全静止（仅最后 8 个桶波动 < 16 有效样本），必须被拒绝进入波动模型
  const flatPtsA: SyntheticSeriesPoint[] = [];
  const flatPtsB: SyntheticSeriesPoint[] = [];
  const spyPtsA: SyntheticSeriesPoint[] = [];
  const spyPtsB: SyntheticSeriesPoint[] = [];
  const qqqPtsA: SyntheticSeriesPoint[] = [];
  const qqqPtsB: SyntheticSeriesPoint[] = [];
  let pSpy = 600;
  let pQqq = 520;
  let pFlat = 150;

  for (let i = 0; i < steps; i++) {
    const t = refBucket - (steps - 1 - i) * FUNDING_ARB_STEP_MS;
    // 模拟中间有一段休市（i ∈ [25, 35] 休市无盘口 mid = null），其余时段正常开市波动
    const closedGap = i >= 25 && i <= 35;
    if (i > 0 && !closedGap) {
      const m = nextGaussian(rng) * 0.0035;
      pSpy *= Math.exp(m + nextGaussian(rng) * 0.0008);
      pQqq *= Math.exp(1.2 * m + nextGaussian(rng) * 0.0010);
    }
    if (i > steps - 8) {
      pFlat *= Math.exp(nextGaussian(rng) * 0.002);
    }
    spyPtsA.push({ bucketAt: t, annRate: 0.01, mid: closedGap ? null : pSpy });
    spyPtsB.push({ bucketAt: t, annRate: 0.25, mid: closedGap ? null : pSpy });
    qqqPtsA.push({ bucketAt: t, annRate: 0.24, mid: closedGap ? null : pQqq });
    qqqPtsB.push({ bucketAt: t, annRate: 0.01, mid: closedGap ? null : pQqq });
    // FLAT 即使上传了非空 mid，因连续 >1 步零收益冻结平线也须被剥离
    flatPtsA.push({ bucketAt: t, annRate: 0.00, mid: pFlat });
    flatPtsB.push({ bucketAt: t, annRate: 0.50, mid: pFlat });
  }

  // 注入未来桶（t > evalNow）以核验零未来函数泄露
  const futurePoints: SyntheticSeriesPoint[] = [
    { bucketAt: refBucket + FUNDING_ARB_STEP_MS, annRate: -0.99, mid: pSpy * 1.45 },
    { bucketAt: refBucket + 2 * FUNDING_ARB_STEP_MS, annRate: -0.99, mid: pSpy * 0.60 },
  ];

  // 同时注入同名碰撞标的 crypto:COIN 与 equity:COIN
  const coinCryptoA: SyntheticSeriesPoint[] = [];
  const coinCryptoB: SyntheticSeriesPoint[] = [];
  let pCoinCrypto = 2.5;
  for (let i = 0; i < steps; i++) {
    const t = refBucket - (steps - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) pCoinCrypto *= Math.exp(nextGaussian(rng) * 0.008);
    coinCryptoA.push({ bucketAt: t, annRate: 0.02, mid: pCoinCrypto });
    coinCryptoB.push({ bucketAt: t, annRate: 0.35, mid: pCoinCrypto });
  }

  const baseSeries = new Map<string, MultiLegSampleSeries>([
    ['equity:SPY\0hl-xyz', makeCompactSeries(spyPtsA)],
    ['equity:SPY\0variational', makeCompactSeries(spyPtsB)],
    ['equity:QQQ\0hl-xyz', makeCompactSeries(qqqPtsA)],
    ['equity:QQQ\0variational', makeCompactSeries(qqqPtsB)],
    ['equity:FLAT\0hl-xyz', makeCompactSeries(flatPtsA)],
    ['equity:FLAT\0variational', makeCompactSeries(flatPtsB)],
    ['equity:COIN\0hl-xyz', makeCompactSeries(qqqPtsA.map(p => ({ ...p, mid: p.mid ? p.mid * 0.5 : null })))],
    ['equity:COIN\0variational', makeCompactSeries(qqqPtsB.map(p => ({ ...p, mid: p.mid ? p.mid * 0.5 : null })))],
    ['crypto:COIN\0binance', makeCompactSeries(coinCryptoA)],
    ['crypto:COIN\0bybit', makeCompactSeries(coinCryptoB)],
  ]);

  const futureContaminatedSeries = new Map<string, MultiLegSampleSeries>(baseSeries);
  futureContaminatedSeries.set('equity:SPY\0hl-xyz', makeCompactSeries([...spyPtsA, ...futurePoints]));
  futureContaminatedSeries.set('equity:SPY\0variational', makeCompactSeries([...spyPtsB, ...futurePoints]));

  const legs: FundingArbVenueLeg[] = [
    makeLeg({ assetKey: 'equity:SPY', symbol: 'SPY', category: 'equity', venue: 'hl-xyz', annualized: 0.01, now: evalNow, midPrice: pSpy }),
    makeLeg({ assetKey: 'equity:SPY', symbol: 'SPY', category: 'equity', venue: 'variational', annualized: 0.25, now: evalNow, midPrice: pSpy }),
    makeLeg({ assetKey: 'equity:QQQ', symbol: 'QQQ', category: 'equity', venue: 'hl-xyz', annualized: 0.24, now: evalNow, midPrice: pQqq }),
    makeLeg({ assetKey: 'equity:QQQ', symbol: 'QQQ', category: 'equity', venue: 'variational', annualized: 0.01, now: evalNow, midPrice: pQqq }),
    makeLeg({ assetKey: 'equity:FLAT', symbol: 'FLAT', category: 'equity', venue: 'hl-xyz', annualized: 0.0, now: evalNow, midPrice: pFlat }),
    makeLeg({ assetKey: 'equity:FLAT', symbol: 'FLAT', category: 'equity', venue: 'variational', annualized: 0.50, now: evalNow, midPrice: pFlat }),
    // marketStatus === 'closed' 的休市腿必须直接拦截
    makeLeg({ assetKey: 'equity:NVDA', symbol: 'NVDA', category: 'equity', venue: 'hl-xyz', annualized: 0.0, now: evalNow, midPrice: 135, marketStatus: 'closed' }),
    makeLeg({ assetKey: 'equity:NVDA', symbol: 'NVDA', category: 'equity', venue: 'variational', annualized: 0.60, now: evalNow, midPrice: 135, marketStatus: 'closed' }),
    // 同名跨命名空间 crypto:COIN vs equity:COIN
    makeLeg({ assetKey: 'equity:COIN', symbol: 'COIN', category: 'equity', venue: 'hl-xyz', annualized: 0.22, now: evalNow, midPrice: 260 }),
    makeLeg({ assetKey: 'equity:COIN', symbol: 'COIN', category: 'equity', venue: 'variational', annualized: 0.02, now: evalNow, midPrice: 260 }),
    makeLeg({ assetKey: 'crypto:COIN', symbol: 'COIN', category: 'crypto', venue: 'binance', annualized: 0.02, now: evalNow, midPrice: pCoinCrypto }),
    makeLeg({ assetKey: 'crypto:COIN', symbol: 'COIN', category: 'crypto', venue: 'bybit', annualized: 0.35, now: evalNow, midPrice: pCoinCrypto }),
    // [0.5, 2.0] 跨所价格比异常（两腿差 100 倍）
    makeLeg({ assetKey: 'crypto:BADRATIO', symbol: 'BADRATIO', category: 'crypto', venue: 'binance', annualized: 0.01, now: evalNow, midPrice: 10 }),
    makeLeg({ assetKey: 'crypto:BADRATIO', symbol: 'BADRATIO', category: 'crypto', venue: 'bybit', annualized: 0.80, now: evalNow, midPrice: 1000 }),
  ];

  // 验证 [0.5, 2.0] 实时价格比异常整组剔除
  const badRatioFiltered = filterEligibleAssetLegs(
    legs.filter(l => l.assetKey === 'crypto:BADRATIO'),
    evalNow,
    '1k',
  );
  assert.equal(badRatioFiltered.length, 0);

  const snapshot = makeSnapshot(legs, evalNow);
  const eqUniverse = buildCategoryReturnUniverse(snapshot, 'equity', '3d', {
    now: evalNow,
    varTier: '1k',
    getLegSeries: (ak, v) => baseSeries.get(`${ak}\0${v}`) ?? null,
  });

  // FLAT（平线死盘）与 NVDA（closed）与 crypto:COIN 均不得进入 equity 收益模型
  assert.equal(eqUniverse.indexByAssetKey.has('equity:FLAT'), false);
  assert.equal(eqUniverse.indexByAssetKey.has('equity:NVDA'), false);
  assert.equal(eqUniverse.indexByAssetKey.has('crypto:COIN'), false);
  assert.equal(eqUniverse.indexByAssetKey.has('equity:SPY'), true);
  assert.equal(eqUniverse.indexByAssetKey.has('equity:QQQ'), true);
  const lazy = buildCategoryReturnUniverse(snapshot, 'equity', '3d', {
    now: evalNow, varTier: '1k', lazyCorrelations: true,
    getLegSeries: (ak, v) => baseSeries.get(`${ak}\0${v}`) ?? null,
  });
  assert.equal(lazy.pairwiseOverlap[1], -1);
  assert.equal(lazy.pairCorrelation(1, 0), eqUniverse.pairwiseCorr[1]);
  assert.equal(lazy.pairwiseOverlap[1], eqUniverse.pairwiseOverlap[1]);
  assert.equal(lazy.pairCorrelation(0, 1), lazy.pairCorrelation(1, 0));
  const noOverlap = buildCategoryReturnUniverse(snapshot, 'equity', '3d', {
    now: evalNow, varTier: '1k', lazyCorrelations: true,
    getLegSeries: (ak, v) => baseSeries.get(`${ak}\0${v}`) ?? null,
  });
  noOverlap.profiles[0]!.validMask.fill(0);
  assert.ok(Number.isNaN(noOverlap.pairCorrelation(0, 1)));
  assert.equal(noOverlap.pairwiseOverlap[1], 0);
  noOverlap.profiles[0]!.validMask.fill(0xffffffff);
  assert.ok(Number.isNaN(noOverlap.pairCorrelation(1, 0)), '反向也须记住共同样本不足');

  // 验证共同时间点协方差矩阵对 200 组随机持仓向量严格半正定 (x^T Σ x >= 0)
  const indices = eqUniverse.profiles.map((_, idx) => idx);
  const psd = computeTuplePsdCovariance(eqUniverse, indices);
  assert.ok(psd !== null);
  const m = indices.length;
  for (let trial = 0; trial < 200; trial++) {
    const x = new Float64Array(m);
    for (let a = 0; a < m; a++) x[a] = (rng() - 0.5) * 10_000;
    let qForm = 0;
    for (let a = 0; a < m; a++) {
      for (let b = 0; b < m; b++) {
        qForm += x[a]! * x[b]! * psd.cov[a * m + b]!;
      }
    }
    assert.ok(qForm >= -1e-12, `检测到非半正定负方差: ${qForm}`);
  }

  // 验证未来数据注入对当前时刻求解结果零影响（零未来函数泄露）
  const cleanView = solveMultiLegFundingArb(snapshot, { category: 'all', window: '3d' }, {
    now: evalNow,
    getLegSeries: (ak, v) => baseSeries.get(`${ak}\0${v}`) ?? null,
  });
  const futureView = solveMultiLegFundingArb(snapshot, { category: 'all', window: '3d' }, {
    now: evalNow,
    getLegSeries: (ak, v) => futureContaminatedSeries.get(`${ak}\0${v}`) ?? null,
  });
  assert.ok(cleanView.rows.length >= 1);
  assert.deepEqual(
    cleanView.rows.map(r => ({ id: r.id, score: r.score, utilization: r.utilization, yield: r.yield })),
    futureView.rows.map(r => ({ id: r.id, score: r.score, utilization: r.utilization, yield: r.yield })),
  );

  // 验证任何组合绝不混配 crypto:COIN 与 equity:*
  for (const r of cleanView.rows) {
    assertCandidateInvariants(r, DEFAULT_MULTI_LEG_QUERY.minVolReductionPct);
  }
});

test('磨损完整性守卫与 L230 同源历史对齐：缺盘口点差/费率严格置 costComplete=false 且在全部排序下排在完整组合之后', () => {
  const rng = createRng(9901);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 20, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 10_000;
  const steps = 100;

  let p1 = 100;
  let p2 = 200;
  let p3 = 50;
  const pts1: SyntheticSeriesPoint[] = [];
  const pts2: SyntheticSeriesPoint[] = [];
  const pts3: SyntheticSeriesPoint[] = [];
  for (let i = 0; i < steps; i++) {
    const t = refBucket - (steps - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) {
      const f = nextGaussian(rng) * 0.005;
      p1 *= Math.exp(f + nextGaussian(rng) * 0.001);
      p2 *= Math.exp(f + nextGaussian(rng) * 0.001);
      p3 *= Math.exp(f + nextGaussian(rng) * 0.001);
    }
    pts1.push({ bucketAt: t, annRate: 0.05, mid: p1 });
    pts2.push({ bucketAt: t, annRate: 0.05, mid: p2 });
    pts3.push({ bucketAt: t, annRate: 0.05, mid: p3 });
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>();
  const liveAnnByKey: Record<string, number> = {
    'crypto:BTC\0binance': 0.02,
    'crypto:BTC\0okx': 0.27,
    'crypto:BTC\0gate': 0.02,
    'crypto:ETH\0binance': 0.26,
    'crypto:ETH\0okx': 0.01,
    'crypto:ETH\0gate': 0.26,
    'crypto:LINK\0binance': 0.92,
    'crypto:LINK\0okx': 0.15,
    'crypto:LINK\0gate': 0.01,
  };
  for (const [ak, pts] of [['crypto:BTC', pts1], ['crypto:ETH', pts2], ['crypto:LINK', pts3]] as const) {
    for (const v of ['binance', 'okx', 'gate'] as const) {
      const k = `${ak}\0${v}`;
      const ann = liveAnnByKey[k] ?? 0.05;
      seriesMap.set(k, makeCompactSeries(pts.map(p => ({ ...p, annRate: ann }))));
    }
  }

  // BTC + ETH 在 binance <-> okx 具有完整点差与费率（毛费差约 25%）
  // LINK 在 gate 故意缺失实时盘口点差（bid=null, ask=null, spreadBps=null），但毛费差高达 90%！
  const snapshot = makeSnapshot([
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'binance', annualized: 0.02, now: evalNow, midPrice: p1 }),
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'okx', annualized: 0.27, now: evalNow, midPrice: p1 }),
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'gate', annualized: 0.02, now: evalNow, midPrice: p1 }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'binance', annualized: 0.26, now: evalNow, midPrice: p2 }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'okx', annualized: 0.01, now: evalNow, midPrice: p2 }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'gate', annualized: 0.26, now: evalNow, midPrice: p2 }),
    makeLeg({ assetKey: 'crypto:LINK', symbol: 'LINK', category: 'crypto', venue: 'binance', annualized: 0.92, now: evalNow, midPrice: p3 }),
    makeLeg({
      assetKey: 'crypto:LINK',
      symbol: 'LINK',
      category: 'crypto',
      venue: 'gate',
      annualized: 0.01,
      now: evalNow,
      bid: null,
      ask: null,
      bidAskAt: null,
      spreadAt: null,
      spreadBps: null,
      takerFeeBps: null,
      mark: p3,
    }),
  ], evalNow);

  // L230 已结算同源窗口测试：BTC 最新 asOf = evalNow（虚高 0.80），但与 ETH 共同覆盖截止时刻 commonAsOf = evalNow - 3600_000 为 0.22
  const commonAsOf = evalNow - 3_600_000;
  const lookupSettled: PairSettledLookup = (longLeg, shortLeg, _win, through) => {
    if (longLeg.venue === 'gate' || shortLeg.venue === 'gate') return null; // gate 无已结算数据
    if (longLeg.symbol === 'BTC' && longLeg.venue === 'binance' && shortLeg.venue === 'okx') {
      if (through !== undefined && through <= commonAsOf) {
        return { ann: 0.22, asOf: commonAsOf };
      }
      return { ann: 0.80, asOf: evalNow };
    }
    if (longLeg.symbol === 'ETH' && longLeg.venue === 'okx' && shortLeg.venue === 'binance') {
      return { ann: 0.24, asOf: commonAsOf };
    }
    return null;
  };

  for (const sort of MULTI_LEG_SORT_KEYS) {
    const view = solveMultiLegFundingArb(snapshot, { legCount: 4, sort, paybackBasis: 'hist' }, {
      now: evalNow,
      getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
      lookupSettled,
    });
    assert.ok(view.rows.length >= 2);

    // 所有 costComplete=true 的组合必须严格排在 costComplete=false 之前
    let seenIncomplete = false;
    for (const r of view.rows) {
      assertCandidateInvariants(r, DEFAULT_MULTI_LEG_QUERY.minVolReductionPct);
      if (!r.costComplete) seenIncomplete = true;
      if (seenIncomplete) {
        assert.equal(r.costComplete, false, `排序模式 ${sort} 下缺成本组合越过了完整成本组合`);
      }
    }

    const completeRow = view.rows.find(r => r.venues.includes('binance') && r.venues.includes('okx'))!;
    assert.equal(completeRow.costComplete, true);
    // L230 验证：BTC 对必须对齐到 ETH 的 commonAsOf（0.22），绝不能用未对齐的 0.80！
    assert.equal(completeRow.yield.basisUsed, 'settled');
    const btcPair = completeRow.pairs.find(p => p.symbol === 'BTC')!;
    assert.equal(btcPair.historyMeanAnn, 0.22);
    assert.equal(btcPair.historySource, 'settled');

    const incompleteRow = view.rows.find(r => r.symbols.includes('LINK') && r.venues.includes('gate'))!;
    assert.equal(incompleteRow.costComplete, false);
    assert.equal(incompleteRow.wear.totalWearBps, null);
    assert.equal(incompleteRow.wear.paybackDays, null);
    assert.ok(incompleteRow.wear.missingCostNote?.includes('Gate'));
    // Gate 无 settled，故该组合即使另一对有 settled 也必须按 L230 全组合同源回退 sampled！
    assert.notEqual(incompleteRow.yield.basisUsed, 'settled');
    assert.ok(compareMultiLegCandidates(completeRow, incompleteRow, sort) < 0);
  }
});

test('性能基准：12 所 × 32 标的 × 3 天（288 个 15m 桶）全市场 4/6/8 腿联合求解耗时严格 < 60ms', () => {
  const rng = createRng(20260417);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 22, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 15_000;
  const steps = 289; // 完整 3d = 288 个 15m 收益槽位

  const venues: readonly FundingArbVenueId[] = [
    'binance', 'bybit', 'okx', 'bitget', 'gate', 'hyperliquid',
    'lighter', 'aster', 'kraken', 'rh-lighter', 'entropy', 'variational',
  ];
  const symbols = [
    'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX',
    'LINK', 'DOT', 'SUI', 'NEAR', 'APT', 'ARB', 'OP', 'INJ',
    'TIA', 'SEI', 'AAVE', 'UNI', 'LTC', 'BCH', 'ATOM', 'FIL',
    'ETC', 'RENDER', 'FET', 'TAO', 'WLD', 'PENDLE', 'ENA', 'JUP',
  ];

  // 生成 3 个市场行业因子，模拟真实多板块相关性结构
  const f1 = new Float64Array(steps);
  const f2 = new Float64Array(steps);
  for (let s = 1; s < steps; s++) {
    f1[s] = nextGaussian(rng) * 0.0042;
    f2[s] = nextGaussian(rng) * 0.0030;
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>();
  const legs: FundingArbVenueLeg[] = [];

  for (let a = 0; a < symbols.length; a++) {
    const sym = symbols[a]!;
    const assetKey = `crypto:${sym}`;
    const beta1 = 0.7 + (a % 5) * 0.15;
    const beta2 = (a % 3 === 0 ? 0.6 : -0.2);
    const mids = new Float64Array(steps);
    mids[0] = 10 + a * 25;
    for (let s = 1; s < steps; s++) {
      const r = beta1 * f1[s]! + beta2 * f2[s]! + nextGaussian(rng) * 0.0018;
      mids[s] = mids[s - 1]! * Math.exp(r);
    }

    // 每个标的随机上线 6~9 家原生永续场所
    for (let vIdx = 0; vIdx < venues.length; vIdx++) {
      if ((a + vIdx) % 3 === 0 && vIdx >= 4) continue;
      const venue = venues[vIdx]!;
      const baseAnn = ((a * 7 + vIdx * 13) % 45 - 12) / 100; // -12% ~ +32%
      const pts: SyntheticSeriesPoint[] = new Array(steps);
      for (let s = 0; s < steps; s++) {
        pts[s] = {
          bucketAt: refBucket - (steps - 1 - s) * FUNDING_ARB_STEP_MS,
          annRate: baseAnn + Math.sin(s * 0.1 + a) * 0.01,
          mid: mids[s]!,
        };
      }
      seriesMap.set(`${assetKey}\0${venue}`, makeCompactSeries(pts, `${venue}:${sym}`));
      legs.push(makeLeg({
        assetKey,
        symbol: sym,
        category: 'crypto',
        venue,
        annualized: baseAnn,
        now: evalNow,
        midPrice: mids[steps - 1]!,
      }));
    }
  }

  const snapshot = makeSnapshot(legs, evalNow);
  const getLegSeries = (ak: string, v: FundingArbVenueId) => seriesMap.get(`${ak}\0${v}`) ?? null;

  // 线上是长期运行的热进程；CI 多进程抢核时 JIT 编译要到第 5 轮左右才跟上，少于 8 轮会把编译滞后算进求解耗时。
  // 取最佳单轮剔除调度毛刺，每轮都重建中间数据并校验各腿数均有产出
  solveMultiLegFundingArb(snapshot, { legCount: 4 }, { now: evalNow, getLegSeries });

  let bestWallMs = Infinity;
  let bestViewElapsedMs = Infinity;
  let lastView = solveMultiLegFundingArb(snapshot, {
    legCount: 'all',
    topology: 'all',
    window: '3d',
    minVolReductionPct: 20,
    pageSize: 50,
  }, {
    now: evalNow,
    getLegSeries,
  });

  for (let round = 0; round < 8; round++) {
    const t0 = performance.now();
    const view = solveMultiLegFundingArb(snapshot, {
      legCount: 'all',
      topology: 'all',
      window: '3d',
      minVolReductionPct: 20,
      pageSize: 50,
    }, {
      now: evalNow,
      getLegSeries,
    });
    const wallElapsedMs = performance.now() - t0;
    if (wallElapsedMs < bestWallMs) bestWallMs = wallElapsedMs;
    if (view.solveElapsedMs < bestViewElapsedMs) bestViewElapsedMs = view.solveElapsedMs;
    assert.ok(view.kpi.count4Leg > 0, '全市场每轮均应包含 4 腿可行组合');
    assert.ok(view.kpi.count6Leg > 0, '全市场每轮均应包含 6 腿可行组合');
    assert.ok(view.kpi.count8Leg > 0, '全市场每轮均应包含 8 腿可行组合');
    lastView = view;
  }

  assert.ok(
    bestWallMs < 60 && bestViewElapsedMs < 60,
    `全市场 12 所 32 标的求解耗时超标: bestWall=${bestWallMs.toFixed(2)}ms, bestView=${bestViewElapsedMs}ms (上限 60ms)`,
  );

  for (const row of lastView.rows) {
    assertCandidateInvariants(row, 20);
  }

  // 失败路径回归：模拟多进程 CPU 抢占导致首帧后立即超出 45ms 软时间预算，拓扑池轮转保底仍须产出 4/6/8 腿可行组合且有界剪枝
  const realPerfNow = globalThis.performance.now.bind(globalThis.performance);
  let perfCalls = 0;
  let basePerf = 0;
  globalThis.performance.now = () => {
    perfCalls++;
    if (perfCalls === 1) {
      basePerf = realPerfNow();
      return basePerf;
    }
    return basePerf + 120 + perfCalls;
  };
  try {
    const starvedView = solveMultiLegFundingArb(snapshot, {
      legCount: 'all',
      topology: 'all',
      window: '3d',
      minVolReductionPct: 20,
      pageSize: 50,
    }, {
      now: evalNow,
      getLegSeries,
    });
    assert.ok(starvedView.kpi.count4Leg > 0, '软预算触发时仍须保底产出 4 腿组合');
    assert.ok(starvedView.kpi.count6Leg > 0, '软预算触发时仍须保底产出 6 腿组合');
    assert.ok(starvedView.kpi.count8Leg > 0, '软预算触发时仍须保底产出 8 腿组合');
    assert.equal(starvedView.diagnostics.budgetLimited, true);
    assert.ok(
      starvedView.diagnostics.evaluatedTopologies <= 32,
      `软预算触发后应有界剪枝，实际评估 ${starvedView.diagnostics.evaluatedTopologies}`,
    );
    for (const row of starvedView.rows) {
      assertCandidateInvariants(row, 20);
    }
    // 高息但公开手续费缺失的所不得占满首批精算，且同标的换所不能吃掉所有槽位。
    const pulse = makeSnapshot(legs.map(leg => leg.venue === 'kraken'
      ? { ...leg, annualized: leg.symbol.length % 2 ? 30 : -30, takerFeeBps: null } : leg), evalNow);
    perfCalls = 0;
    const scarce = solveMultiLegFundingArb(pulse, {
      maxLeverage: 50, sort: 'capacityDesc', paybackBasis: 'current', pageSize: 50,
    }, { now: evalNow, getLegSeries });
    assert.ok(scarce.diagnostics.evaluatedTopologies <= 32);
    const complete = scarce.rows.filter(r => r.costComplete);
    assert.ok(complete.length >= 12, `预算内仅 ${complete.length} 组合成本完整`);
    assert.ok(complete.some(r => r.quality.assetTier === 'large' || r.quality.isBlueChip));
    assert.ok(new Set(complete.map(r => [...r.symbols].sort().join('/'))).size >= 6);
    assert.ok(scarce.kpi.positiveCount > 0);
    assert.equal(scarce.kpi.positiveCount, complete.filter(multiLegPositive).length);

    // 精算前的生成阶段也必须按已启用的池检查时间，不能一直等未启用的 4 腿池。
    const firstThree = venues.slice(0, 3);
    for (const legCount of [6, 8] as const) {
      perfCalls = 0;
      const dual = solveMultiLegFundingArb(snapshot, {
        legCount, topology: 'dual_venue', category: 'crypto', pageSize: 50,
      }, { now: evalNow, getLegSeries });
      assert.ok(dual.diagnostics.budgetLimited && dual.rows.length > 0);
      assert.ok(dual.rows.every(r => r.venues.some(v => firstThree.includes(v))), `${legCount} 腿双所生成未及时截断`);
    }
    perfCalls = 0;
    const threeVenues = makeSnapshot(legs.filter(leg => firstThree.includes(leg.venue)), evalNow);
    const hubs = solveMultiLegFundingArb(threeVenues, {
      legCount: 8, topology: 'multi_venue', category: 'crypto', pageSize: 50,
    }, { now: evalNow, getLegSeries });
    assert.ok(hubs.diagnostics.budgetLimited && hubs.rows.length > 0);
    assert.ok(hubs.rows.every(r => r.venues[0] === firstThree[0]), '8 腿枢纽池保底后未及时截断');
  } finally {
    globalThis.performance.now = realPerfNow;
  }
});

test('配比搜索保留满足最小单腿名义额的次优解，无可行配比时仍拒绝', () => {
  const end = Date.UTC(2026, 11, 27);
  const now = end + 15_000;
  const legs: FundingArbVenueLeg[] = [];
  const series = new Map<string, MultiLegSampleSeries>();
  const rng = createRng(8346);
  const mids = Array.from({ length: 97 }, () => 100 + nextGaussian(rng) * 0.07);
  for (const [i, symbol] of ['BTC', 'ETH', 'SOL', 'XRP'].entries()) {
    const assetKey = `crypto:${symbol}`;
    for (const venue of ['binance', 'okx'] as const) {
      const short = (i % 2 === 0) === (venue === 'okx');
      const live = i % 2 === 0 ? 0.70 : 0.10;
      legs.push(makeLeg({ assetKey, symbol, venue, category: 'crypto', now, annualized: short ? live : 0,
        spreadBps: 1, takerFeeBps: 4.5 }));
      series.set(`${assetKey}/${venue}`, makeCompactSeries(mids.map((mid, idx) => ({
        bucketAt: end - (96 - idx) * FUNDING_ARB_STEP_MS, mid, annRate: short ? 0.50 : 0,
      }))));
    }
  }
  const options = { now, getLegSeries: (ak: string, venue: FundingArbVenueId) => series.get(`${ak}/${venue}`) };
  for (const [legCount, minLegUsd] of [[4, 160], [6, 130], [8, 100]] as const) {
    const snapshot = makeSnapshot(legs.slice(0, legCount), now);
    const query = { window: '24h', legCount, capitalUsd: 100, minLegUsd } as const;
    const view = solveMultiLegFundingArb(snapshot, query, options);
    assert.ok(view.rows.length > 0, `${legCount} 腿等权可行，不能因收益最优点低于单腿下限整组消失`);
    assert.ok(view.rows.some(row => row.yield.conservativeNetUsd! > 0));
    for (const row of view.rows) {
      assertCandidateInvariants(row, 20);
      assert.ok(row.pairs.every(pair => pair.notionalUsd >= minLegUsd));
    }
    const blocked = solveMultiLegFundingArb(snapshot, { ...query, minLegUsd: 220 }, options);
    assert.equal(blocked.rows.length, 0);
    assert.match(blocked.diagnostics.degradedReason ?? '', /每腿至少 220 U/);
    if (legCount === 4) assert.equal(blocked.diagnostics.prunedByVolReduction, 0);
  }
});

test('错峰收息配比使用同窗历史与实时组合净额，达标筛选和极值先于分页', () => {
  const end = Date.UTC(2026, 11, 27);
  const now = end + 15_000;
  const legs: FundingArbVenueLeg[] = [];
  const series = new Map<string, MultiLegSampleSeries>();
  const rng = createRng(8346);
  const mids = Array.from({ length: 97 }, () => 100 + nextGaussian(rng) * 0.07);
  for (const [i, symbol] of ['BTC', 'ETH', 'XRP', 'SOL', 'SUI', 'AVAX', 'LINK', 'BNB', 'BAD'].entries()) {
    const assetKey = `crypto:${symbol}`;
    for (const venue of ['binance', 'okx'] as const) {
      const short = (i % 2 === 0) === (venue === 'okx');
      const history = i % 2 === 0 ? 0.60 : 0.21;
      const live = i % 2 === 0 ? 0.21 : 0.60;
      legs.push(makeLeg({ assetKey, symbol, venue, category: 'crypto', now, annualized: short ? live : 0,
        spreadBps: 1, takerFeeBps: symbol === 'BAD' ? null : 4.5 }));
      series.set(`${assetKey}/${venue}`, makeCompactSeries(mids.map((mid, idx) => ({
        bucketAt: end - (96 - idx) * FUNDING_ARB_STEP_MS, mid, annRate: short ? history : 0,
      }))));
    }
  }
  const snapshot = makeSnapshot(legs, now);
  const options = { now, getLegSeries: (ak: string, venue: FundingArbVenueId) => series.get(`${ak}/${venue}`) };
  const query = { window: '24h', legCount: 4, pageSize: 5, sort: 'capacityDesc' } as const;
  const first = solveMultiLegFundingArb(snapshot, query, options);
  const { kpi } = first;
  assert.ok(kpi.totalCandidates > kpi.qualifiedCount && kpi.qualifiedCount > query.pageSize);
  assert.ok(first.rows.every(row => !multiLegWatchReason(row)));
  const best = first.rows[0]!;
  assert.equal(best.yield.basisUsed, 'hist');
  assert.ok(best.yield.conservativeNetUsd! > 0);
  // 单对取低值只有 21%，两对等权取组合低值为 40.5%，足以覆盖往返成本。
  assert.equal(best.yield.grossConservativeAnn, 0.405);
  assert.deepEqual(best.pairs.map(p => p.weightSharePct), [50, 50]);
  const filtered = solveMultiLegFundingArb(snapshot, { ...query, screen: 'qualified', page: 100 }, options);
  assert.deepEqual(filtered.kpi, kpi);
  assert.equal(filtered.totalFiltered, kpi.qualifiedCount);
  assert.equal(filtered.query.page, Math.ceil(kpi.qualifiedCount / query.pageSize));
  assert.ok(filtered.rows.length && filtered.rows.every(r => !multiLegWatchReason(r)));
  const tooShort = solveMultiLegFundingArb(snapshot, { ...query, screen: 'positive', holdingHours: 1 }, options);
  assert.equal(tooShort.rows.length, 0);
  assert.ok(tooShort.kpi.totalCandidates > 0);
  assert.equal(tooShort.kpi.qualifiedCount, 0);
  assert.equal(tooShort.kpi.bestEffectiveLeverage, null);
  for (const legCount of [6, 8] as const) {
    const view = solveMultiLegFundingArb(snapshot, { ...query, legCount, screen: 'qualified' }, options);
    assert.ok(view.rows.length > 0);
    for (const row of view.rows) {
      assertCandidateInvariants(row, 20);
      assert.ok(row.yield.grossConservativeAnn > 0.39 && row.yield.conservativeNetUsd! > 0);
    }
  }
});

test('L208 时效守卫：资金费过期单腿自动撤下，仅盘口过期单腿自动剥离点差并降级为 costComplete=false', () => {
  const rng = createRng(77208);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 23, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 10_000;
  const steps = 80;

  let pBtc = 95_000;
  let pEth = 3_400;
  const btcPts: SyntheticSeriesPoint[] = [];
  const ethPts: SyntheticSeriesPoint[] = [];
  for (let i = 0; i < steps; i++) {
    const t = refBucket - (steps - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) {
      const m = nextGaussian(rng) * 0.004;
      pBtc *= Math.exp(m + nextGaussian(rng) * 0.001);
      pEth *= Math.exp(1.1 * m + nextGaussian(rng) * 0.001);
    }
    btcPts.push({ bucketAt: t, annRate: 0.05, mid: pBtc });
    ethPts.push({ bucketAt: t, annRate: 0.05, mid: pEth });
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>([
    ['crypto:BTC\0binance', makeCompactSeries(btcPts.map(p => ({ ...p, annRate: 0.02 })))],
    ['crypto:BTC\0okx', makeCompactSeries(btcPts.map(p => ({ ...p, annRate: 0.32 })))],
    ['crypto:BTC\0bybit', makeCompactSeries(btcPts.map(p => ({ ...p, annRate: 0.35 })))],
    ['crypto:ETH\0binance', makeCompactSeries(ethPts.map(p => ({ ...p, annRate: 0.30 })))],
    ['crypto:ETH\0okx', makeCompactSeries(ethPts.map(p => ({ ...p, annRate: 0.02 })))],
    ['crypto:ETH\0bybit', makeCompactSeries(ethPts.map(p => ({ ...p, annRate: 0.01 })))],
  ]);

  const snapshot = makeSnapshot([
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'binance', annualized: 0.02, now: evalNow, midPrice: pBtc }),
    // bybit 的资金费时间戳已过期 305 秒 (> 300s)，L208 必须整腿剔除
    makeLeg({
      assetKey: 'crypto:BTC',
      symbol: 'BTC',
      category: 'crypto',
      venue: 'bybit',
      annualized: 0.35,
      now: evalNow,
      fundingAt: evalNow - 305_000,
      midPrice: pBtc,
    }),
    // okx 资金费新鲜，但盘口时间戳已过期 65 秒 (> 60s)，L208 必须剥离点差置 costComplete=false
    makeLeg({
      assetKey: 'crypto:BTC',
      symbol: 'BTC',
      category: 'crypto',
      venue: 'okx',
      annualized: 0.32,
      now: evalNow,
      bidAskAt: evalNow - 65_000,
      spreadAt: evalNow - 65_000,
      midPrice: pBtc,
    }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'binance', annualized: 0.30, now: evalNow, midPrice: pEth }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'okx', annualized: 0.02, now: evalNow, midPrice: pEth }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'bybit', annualized: 0.01, now: evalNow, midPrice: pEth }),
  ], evalNow);

  const view = solveMultiLegFundingArb(snapshot, { legCount: 4 }, {
    now: evalNow,
    getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
  });

  // bybit 因 BTC 资金费过期被剔除，不得出现在任何 4 腿组合中
  assert.equal(view.rows.some(r => r.venues.includes('bybit')), false);
  // okx 组合保留但因盘口过期被剥离点差，costComplete 必须为 false
  const okxRow = view.rows.find(r => r.venues.includes('okx'));
  assert.ok(okxRow !== undefined);
  assert.equal(okxRow.costComplete, false);
  assert.equal(okxRow.wear.totalWearBps, null);
  assert.ok(okxRow.wear.missingCostNote?.includes('OKX'));
});

test('P1-1 稳定度同源与失败路径回归：settled 收益口径下不跨源混算夏普、短样本不伪造 medium 评级、双向 ±0.005 反转均准确检出', () => {
  const rng = createRng(20261227);
  const refBucket = Math.floor(Date.UTC(2026, 11, 27, 0, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 10_000;

  // (a) 充足采样（80 个 15m 桶）+ 已结算 lookupSettled 就绪，且 settled 均值 (+0.36) 与 sampled 均值 (~+0.18) 明显不同：
  //     yield 须采用 settled (+0.36)，而 stability.{source,meanNetAnn,stdNetAnn,sharpeRatio} 须 100% 同源来自 sampled！
  const fullSteps = 80;
  let pBtc = 96_000;
  let pEth = 3_450;
  const btcBinFull: SyntheticSeriesPoint[] = [];
  const btcOkxFull: SyntheticSeriesPoint[] = [];
  const ethBinFull: SyntheticSeriesPoint[] = [];
  const ethOkxFull: SyntheticSeriesPoint[] = [];

  for (let i = 0; i < fullSteps; i++) {
    const t = refBucket - (fullSteps - 1 - i) * FUNDING_ARB_STEP_MS;
    if (i > 0) {
      const m = nextGaussian(rng) * 0.0045;
      pBtc *= Math.exp(m + nextGaussian(rng) * 0.001);
      pEth *= Math.exp(1.05 * m + nextGaussian(rng) * 0.001);
    }
    const wave = Math.sin(i * 0.35) * 0.04; // 产生非零 stdNetAnn
    btcBinFull.push({ bucketAt: t, annRate: 0.02, mid: pBtc });
    btcOkxFull.push({ bucketAt: t, annRate: 0.20 + wave, mid: pBtc });
    ethBinFull.push({ bucketAt: t, annRate: 0.20 + wave, mid: pEth });
    ethOkxFull.push({ bucketAt: t, annRate: 0.02, mid: pEth });
  }

  const fullSeries = new Map<string, MultiLegSampleSeries>([
    ['crypto:BTC\0binance', makeCompactSeries(btcBinFull)],
    ['crypto:BTC\0okx', makeCompactSeries(btcOkxFull)],
    ['crypto:ETH\0binance', makeCompactSeries(ethBinFull)],
    ['crypto:ETH\0okx', makeCompactSeries(ethOkxFull)],
  ]);

  const settled36: PairSettledLookup = () => ({ ann: 0.36, asOf: refBucket });

  const normalSnap = makeSnapshot([
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'binance', annualized: 0.02, now: evalNow, midPrice: pBtc }),
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'okx', annualized: 0.22, now: evalNow, midPrice: pBtc }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'binance', annualized: 0.22, now: evalNow, midPrice: pEth }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'okx', annualized: 0.02, now: evalNow, midPrice: pEth }),
  ], evalNow);

  const viewHomogeneous = solveMultiLegFundingArb(normalSnap, { legCount: 4, window: '3d', paybackBasis: 'hist' }, {
    now: evalNow,
    getLegSeries: (ak, v) => fullSeries.get(`${ak}\0${v}`) ?? null,
    lookupSettled: settled36,
  });
  assert.equal(viewHomogeneous.rows.length, 1);
  const rowA = viewHomogeneous.rows[0]!;
  assert.equal(rowA.yield.basisUsed, 'settled');
  assert.ok(rowA.yield.expectedNetUsd! > 0 && rowA.yield.conservativeNetUsd! < 0);
  assert.equal(multiLegWatchReason(rowA), '保守净额非正');
  assert.equal(viewHomogeneous.kpi.positiveCount, 1);
  assert.equal(viewHomogeneous.kpi.qualifiedCount, 0);
  assert.equal(viewHomogeneous.kpi.bestNetRoeAnn, null);
  assert.equal(viewHomogeneous.kpi.bestConservativeNetUsd, null);
  assert.equal(viewHomogeneous.kpi.fastestPaybackDays, null);
  assert.ok(Math.abs((rowA.yield.grossHistoryAnn ?? 0) - 0.36) <= 1e-4);
  assert.equal(rowA.stability.source, 'sampled');
  assert.ok(rowA.stability.meanNetAnn !== null && Math.abs(rowA.stability.meanNetAnn - 0.18) <= 0.02);
  assert.ok(rowA.stability.stdNetAnn !== null && rowA.stability.stdNetAnn > 0);
  const expectedSharpe = round2(Math.max(-20, Math.min(20, rowA.stability.meanNetAnn! / rowA.stability.stdNetAnn!)));
  assert.equal(rowA.stability.sharpeRatio, expectedSharpe);

  // (b) 短样本（仅 20 个 15m 桶：满足协方差 >=16 收益步门槛，但低于 3d 资金费稳定度 minSamples=48）：
  //     即便 settled 高达 +0.36，也严禁伪造 grade='medium' 或 sufficient=true！
  const shortSteps = 21;
  const shortSeries = new Map<string, MultiLegSampleSeries>([
    ['crypto:BTC\0binance', makeCompactSeries(btcBinFull.slice(-shortSteps))],
    ['crypto:BTC\0okx', makeCompactSeries(btcOkxFull.slice(-shortSteps))],
    ['crypto:ETH\0binance', makeCompactSeries(ethBinFull.slice(-shortSteps))],
    ['crypto:ETH\0okx', makeCompactSeries(ethOkxFull.slice(-shortSteps))],
  ]);

  const viewShort = solveMultiLegFundingArb(normalSnap, { legCount: 4, window: '3d', paybackBasis: 'hist' }, {
    now: evalNow,
    getLegSeries: (ak, v) => shortSeries.get(`${ak}\0${v}`) ?? null,
    lookupSettled: settled36,
  });
  assert.equal(viewShort.rows.length, 1);
  const rowB = viewShort.rows[0]!;
  assert.equal(rowB.yield.basisUsed, 'settled');
  assert.equal(rowB.stability.source, 'sampled');
  assert.equal(rowB.stability.sufficient, false);
  assert.equal(rowB.stability.grade, 'insufficient');
  const onlyCurrent = solveMultiLegFundingArb(normalSnap, { window: '3d', holdingHours: 168 }, {
    now: evalNow, getLegSeries: (ak, v) => shortSeries.get(`${ak}\0${v}`) ?? null,
  });
  assert.ok(onlyCurrent.rows[0]!.yield.expectedNetUsd! > 0);
  assert.equal(onlyCurrent.rows[0]!.yield.conservativeNetUsd, null);
  assert.equal(onlyCurrent.kpi.qualifiedCount, 0);

  // (c) 反向方向反转：settled 历史为正 (+0.25 > +0.005)，而当前实时毛费差跌至负值 (-0.015 <= -0.005，仍 > -0.02 观察线)，
  //     即便本地采样处于短样本（sampledStab.meanDiff 近 0 为 flat），也必须通过 settled 双向死区准确标出 directionFlipped = true！
  const flatRateShortSeries = new Map<string, MultiLegSampleSeries>([
    ['crypto:BTC\0binance', makeCompactSeries(btcBinFull.slice(-shortSteps).map(p => ({ ...p, annRate: 0.01 })))],
    ['crypto:BTC\0okx', makeCompactSeries(btcOkxFull.slice(-shortSteps).map(p => ({ ...p, annRate: 0.01 })))],
    ['crypto:ETH\0binance', makeCompactSeries(ethBinFull.slice(-shortSteps).map(p => ({ ...p, annRate: 0.01 })))],
    ['crypto:ETH\0okx', makeCompactSeries(ethOkxFull.slice(-shortSteps).map(p => ({ ...p, annRate: 0.01 })))],
  ]);
  const flippedLiveSnap = makeSnapshot([
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'binance', annualized: 0.035, now: evalNow, midPrice: pBtc }),
    makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'okx', annualized: 0.020, now: evalNow, midPrice: pBtc }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'binance', annualized: 0.020, now: evalNow, midPrice: pEth }),
    makeLeg({ assetKey: 'crypto:ETH', symbol: 'ETH', category: 'crypto', venue: 'okx', annualized: 0.035, now: evalNow, midPrice: pEth }),
  ], evalNow);
  // 注意：为确保 solver 选择与 settled (+0.25) 相同的方向 (BTC: binance->okx, ETH: okx->binance)，仅给该有向对返回 +0.25，反向对返回 -0.25
  const directionalSettled: PairSettledLookup = (longLeg, shortLeg) => {
    if (longLeg.symbol === 'BTC' && longLeg.venue === 'binance' && shortLeg.venue === 'okx') {
      return { ann: 0.25, asOf: refBucket };
    }
    if (longLeg.symbol === 'ETH' && longLeg.venue === 'okx' && shortLeg.venue === 'binance') {
      return { ann: 0.25, asOf: refBucket };
    }
    return { ann: -0.25, asOf: refBucket };
  };

  const viewFlipped = solveMultiLegFundingArb(flippedLiveSnap, { legCount: 4, window: '3d', paybackBasis: 'hist' }, {
    now: evalNow,
    getLegSeries: (ak, v) => flatRateShortSeries.get(`${ak}\0${v}`) ?? null,
    lookupSettled: directionalSettled,
  });
  assert.equal(viewFlipped.rows.length, 1);
  const rowC = viewFlipped.rows[0]!;
  assert.ok(rowC.yield.grossCurrentAnn <= -0.005, `实时毛费差应 <= -0.005，实际 ${rowC.yield.grossCurrentAnn}`);
  assert.equal(rowC.stability.directionFlipped, true);
  assert.equal(viewFlipped.kpi.qualifiedCount, 0);
  assert.ok(rowC.notes.some(n => n.includes('反转')));
});

test('锚定标的抗剪枝回归：当锚定标的（如 ETH）单对费差排在 12+ 个高息小币种之后时，6/8 腿双所与多所拓扑仍稳定保留锚定组合', () => {
  const rng = createRng(20261227);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 16, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 60_000;
  const steps = 128;

  // 构造 ETH（低费差护盾锚定标的：Gate 多 -2% -> Lighter 空 +9%，单对毛费差仅 +11%）
  // 以及 14 个同场高相关高息标的 ALT01..ALT14（单对毛费差 +38% ~ +95%，在 Gate>Lighter 与 Lighter>Gate 均远高于 ETH）
  const venues = ['gate', 'lighter', 'binance', 'hyperliquid'] as const;
  const symbols = ['ETH', ...Array.from({ length: 14 }, (_, idx) => `ALT${String(idx + 1).padStart(2, '0')}`)];
  const prices = symbols.map((_, idx) => (idx === 0 ? 3_400 : 10 + idx * 3));
  const ptsByKey = new Map<string, SyntheticSeriesPoint[]>();
  for (const sym of symbols) {
    for (const v of venues) {
      ptsByKey.set(`crypto:${sym}\0${v}`, []);
    }
  }

  const rateFor = (symIdx: number, venue: typeof venues[number]): number => {
    if (symIdx === 0) {
      // ETH：单对费差较低（约 6%~11%），若无锚定保底会被 14 个高息 ALT 全部挤出 top-10 / top-6 / top-3
      switch (venue) {
        case 'gate': return -0.02;
        case 'lighter': return 0.09;
        case 'binance': return 0.01;
        case 'hyperliquid': return 0.07;
      }
    }
    const boost = 0.35 + symIdx * 0.035;
    if (symIdx % 2 === 1) {
      // 奇数 ALT：Gate / Binance 低费率，Lighter / Hyperliquid 高正费率
      return venue === 'lighter' || venue === 'hyperliquid' ? boost : -0.03;
    }
    // 偶数 ALT：Lighter / Hyperliquid 负费率，Gate / Binance 正费率（形成双向高息边）
    return venue === 'gate' || venue === 'binance' ? boost * 0.55 : -boost * 0.55;
  };

  for (let s = 0; s < steps; s++) {
    const t = refBucket - (steps - 1 - s) * FUNDING_ARB_STEP_MS;
    const marketShock = s > 0 ? nextGaussian(rng) * 0.005 : 0;
    for (let idx = 0; idx < symbols.length; idx++) {
      if (s > 0) {
        const idio = nextGaussian(rng) * 0.0014;
        prices[idx] = prices[idx]! * Math.exp((idx === 0 ? 1.0 : 1.15) * marketShock + idio);
      }
      const sym = symbols[idx]!;
      const p = prices[idx]!;
      for (const v of venues) {
        ptsByKey.get(`crypto:${sym}\0${v}`)!.push({
          bucketAt: t,
          annRate: rateFor(idx, v),
          mid: p,
        });
      }
    }
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>();
  for (const [k, pts] of ptsByKey) {
    seriesMap.set(k, makeCompactSeries(pts, k));
  }

  const buildSnap = (altTickDelta = 0) => makeSnapshot(
    symbols.flatMap((sym, idx) => venues.map(v => makeLeg({
      assetKey: `crypto:${sym}`,
      symbol: sym,
      category: 'crypto',
      venue: v,
      annualized: rateFor(idx, v) + (idx > 0 ? altTickDelta : 0),
      now: evalNow,
      midPrice: prices[idx]!,
      spreadBps: 1.5,
      takerFeeBps: 3.5,
    }))),
    evalNow,
  );

  // 验证 8 腿双所对冲与多所拓扑在 14 个竞争高息小币种存在及费率微幅跳动前后均能稳定求解出含 ETH 的组合
  for (const topology of ['dual_venue', 'multi_venue'] as const) {
    const vBefore = solveMultiLegFundingArb(buildSnap(0), {
      legCount: 8,
      topology,
      anchorSymbol: 'ETH',
      minVolReductionPct: 20,
      window: '24h',
    }, {
      now: evalNow,
      getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
    });
    assert.ok(vBefore.rows.length > 0, `topology=${topology} 应稳定产出含锚定 ETH 的 8 腿组合`);
    for (const row of vBefore.rows) {
      assertCandidateInvariants(row, 20);
      assert.equal(row.hasAnchor, true);
      assert.ok(row.pairs.some(p => p.symbol === 'ETH' && p.isAnchor));
    }

    const topIdBefore = vBefore.rows[0]!.id;
    const vAfterTick = solveMultiLegFundingArb(buildSnap(0.004), {
      legCount: 8,
      topology,
      anchorSymbol: 'ETH',
      minVolReductionPct: 20,
      window: '24h',
    }, {
      now: evalNow,
      getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
    });
    assert.ok(
      vAfterTick.rows.some(r => r.id === topIdBefore),
      `非锚定标的费率微幅跳动后，原最优 ETH 锚定组合 ${topIdBefore} 不得被候选束剪枝挤丢`,
    );
  }
});

test('CrossEx 资金利用率对比与大容量优先排序：高息低利用率妖币（如 EDEN+INIT）被封顶后置，BTC+ETH 在未设锚定时亦不被剪枝且稳居榜首', () => {
  const rng = createRng(20261228);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 18, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 30_000;
  const steps = 128;

  const venues = ['binance', 'okx', 'bybit', 'gate'] as const;
  const smallCaps = ['EDEN', 'INIT', 'JELLYJELLY', ...Array.from({ length: 11 }, (_, i) => `MEME${String(i + 1).padStart(2, '0')}`)];
  const symbols = ['BTC', 'ETH', 'SOL', ...smallCaps];
  const prices: number[] = symbols.map(sym => (sym === 'BTC' ? 96_000 : sym === 'ETH' ? 3_500 : sym === 'SOL' ? 195 : 0.45));

  const ptsByKey = new Map<string, SyntheticSeriesPoint[]>();
  for (const sym of symbols) {
    for (const v of venues) {
      ptsByKey.set(`crypto:${sym}\0${v}`, []);
    }
  }

  for (let s = 0; s < steps; s++) {
    const t = refBucket - (steps - 1 - s) * FUNDING_ARB_STEP_MS;
    const btcFactor = s > 0 ? nextGaussian(rng) * 0.0020 : 0;
    const memeFactor = s > 0 ? nextGaussian(rng) * 0.0120 : 0;
    for (let idx = 0; idx < symbols.length; idx++) {
      const sym = symbols[idx]!;
      const isMajor = sym === 'BTC' || sym === 'ETH' || sym === 'SOL';
      if (s > 0) {
        if (isMajor) {
          // BTC / ETH / SOL：低日波动（~2.0%/d）、高相关性（~0.94），单边有效杠杆可达 ~4.35x >= CrossEx 4.30x
          const idio = nextGaussian(rng) * 0.0006;
          prices[idx] = prices[idx]! * Math.exp(btcFactor + idio);
        } else {
          // 妖币：高日波动（~16%~20%/d），3σ 安全距离迫使有效单边杠杆跌至 ~1.5x < CrossEx 4.30x
          const idio = nextGaussian(rng) * 0.0135;
          prices[idx] = prices[idx]! * Math.exp(0.85 * memeFactor + idio);
        }
      }
      const p = prices[idx]!;
      // 费率特征：4 家交易所（6 个场所对）产生 >290 个纯妖币 4 腿与 >400 个纯妖币 6 腿拓扑，验证全链路拓扑池抗剪枝
      const pulse = Math.sin(s * 0.6 + idx) * 1.4;
      for (const v of venues) {
        let ann: number;
        if (sym === 'BTC') {
          ann = v === 'binance' || v === 'bybit' ? -0.04 : 0.16 + Math.sin(s * 0.15) * 0.006;
        } else if (sym === 'ETH') {
          ann = v === 'okx' || v === 'gate' ? -0.03 : 0.15 + Math.cos(s * 0.15) * 0.006;
        } else if (sym === 'SOL') {
          ann = v === 'bybit' || v === 'okx' ? -0.035 : 0.17 + Math.sin(s * 0.12) * 0.007;
        } else if (idx % 2 === 0) {
          const baseCarry = sym === 'EDEN' || sym === 'JELLYJELLY' ? 24.0 : 3.0 + idx * 0.35;
          ann = v === 'binance' || v === 'bybit' ? -0.15 : Math.max(0.4, baseCarry + pulse);
        } else {
          const baseCarry = sym === 'INIT' ? 25.0 : 2.8 + idx * 0.35;
          ann = v === 'okx' || v === 'gate' ? -0.15 : Math.max(0.4, baseCarry + pulse);
        }
        ptsByKey.get(`crypto:${sym}\0${v}`)!.push({ bucketAt: t, annRate: ann, mid: p });
      }
    }
  }

  const seriesMap = new Map<string, MultiLegSampleSeries>();
  for (const [k, pts] of ptsByKey) {
    seriesMap.set(k, makeCompactSeries(pts, k));
  }

  const legs: FundingArbVenueLeg[] = [];
  for (let idx = 0; idx < symbols.length; idx++) {
    const sym = symbols[idx]!;
    const isMajor = sym === 'BTC' || sym === 'ETH' || sym === 'SOL';
    for (const v of venues) {
      const lastPt = ptsByKey.get(`crypto:${sym}\0${v}`)!.at(-1)!;
      legs.push(makeLeg({
        assetKey: `crypto:${sym}`,
        symbol: sym,
        category: 'crypto',
        venue: v,
        annualized: lastPt.annRate,
        now: evalNow,
        midPrice: prices[idx]!,
        spreadBps: isMajor ? 1.0 : 12.0,
        takerFeeBps: 4.0,
      }));
    }
  }

  const crossExCatalog = {
    at: evalNow - 5_000,
    items: symbols.flatMap(base => venues.map(v => ({
      venue: v.toUpperCase(),
      base,
      quote: 'USDT',
      maxLimit: '1000',
      maxMarket: '1000',
      defaultLeverage: '10',
      supportCross: true,
    }))),
  };

  const solveWithSort = (sort: 'scoreDesc' | 'capacityDesc' | 'utilizationDesc') => solveMultiLegFundingArb(
    makeSnapshot(legs, evalNow),
    {
      legCount: 'all',
      topology: 'all',
      maxLeverage: 10,
      safetySigma: 3,
      bufferPct: 15,
      minVolReductionPct: 20,
      window: '24h',
      sort,
      pageSize: 100,
    },
    {
      now: evalNow,
      getLegSeries: (ak, v) => seriesMap.get(`${ak}\0${v}`) ?? null,
      crossExCatalog,
      lookupAssetMetrics: (_ak, sym) => {
        if (sym === 'BTC') return { fdvUsd: 1_900_000_000_000, marketCapUsd: 1_850_000_000_000, totalOiUsd: 24_000_000_000, totalVolume24hUsd: 45_000_000_000 };
        if (sym === 'ETH') return { fdvUsd: null, marketCapUsd: 360_000_000_000, totalOiUsd: 11_000_000_000, totalVolume24hUsd: 22_000_000_000 };
        if (sym === 'SOL') return { fdvUsd: 110_000_000_000, marketCapUsd: 92_000_000_000, totalOiUsd: 4_500_000_000, totalVolume24hUsd: 9_000_000_000 };
        return { fdvUsd: 95_000_000, marketCapUsd: 28_000_000, totalOiUsd: 6_000_000, totalVolume24hUsd: 14_000_000 };
      },
      lookupLegLiquidity: (leg) => {
        if (leg.symbol === 'BTC' || leg.symbol === 'ETH' || leg.symbol === 'SOL') {
          return { openInterestUsd: 3_200_000_000, volume24hUsd: 6_500_000_000 };
        }
        return { openInterestUsd: 1_800_000, volume24hUsd: 4_200_000 };
      },
    },
  );

  for (const sort of ['scoreDesc', 'capacityDesc', 'utilizationDesc'] as const) {
    const view = solveWithSort(sort);
    assert.equal(view.kpi.qualifiedCount, 0, '大容量组合未回本，高息组合触发 ADL 或 CrossEx 标记，均不可作为达标展示');
    assert.ok(view.rows.length >= 4, `sort=${sort} 应同时产出 4/6 腿高容量组合与小币组合`);
    for (const r of view.rows) assertCandidateInvariants(r, 20);

    const btcEthIdx = view.rows.findIndex(r => r.legCount === 4 && r.symbols.includes('BTC') && r.symbols.includes('ETH'));
    assert.notEqual(btcEthIdx, -1, `sort=${sort} 4 所超池容量环境下未设锚定时 4 腿 BTC+ETH 不得被剪枝挤丢`);
    const major6Idx = view.rows.findIndex(r => r.legCount === 6 && r.symbols.every(s => s === 'BTC' || s === 'ETH' || s === 'SOL'));
    assert.notEqual(major6Idx, -1, `sort=${sort} 4 所超池容量环境下未设锚定时 6 腿 BTC+ETH+SOL 不得被剪枝挤丢`);
    const btcEth = view.rows[btcEthIdx]!;
    assert.equal(btcEth.utilization.belowCrossEx, false);
    assert.equal(btcEth.utilization.crossExSource, 'live_catalog');
    assert.equal(btcEth.quality.isBlueChip, true);
    assert.equal(btcEth.quality.adlRiskLevel, 'low');
    // ETH fdvUsd=null 时回退采用 marketCapUsd=360B 作为有效估值短板
    assert.equal(btcEth.quality.minFdvUsd, 360_000_000_000);
    assert.equal(btcEth.quality.fdvComplete, true);

    const edenInitIdx = view.rows.findIndex(r => r.symbols.includes('EDEN') && r.symbols.includes('INIT'));
    assert.notEqual(edenInitIdx, -1, '应包含 EDEN+INIT 对照组合');
    const edenInit = view.rows[edenInitIdx]!;
    assert.ok(
      edenInit.utilization.effectiveSingleSideLeverage < (edenInit.utilization.crossExEffectiveLeverage ?? 0),
      `高波动妖币单边有效杠杆 (${edenInit.utilization.effectiveSingleSideLeverage}) 应低于 CrossEx 基准 (${edenInit.utilization.crossExEffectiveLeverage})`,
    );
    assert.equal(edenInit.utilization.belowCrossEx, true);
    assert.ok(edenInit.score.total <= 54.9 + 1e-6);
    assert.equal(edenInit.quality.adlRiskLevel, 'high');
    assert.equal(view.rows[0]!.utilization.belowCrossEx, false, `sort=${sort} 榜首不得为低于 CrossEx 利用率组合`);
    assert.ok(
      view.rows[0]!.symbols.every(s => s === 'BTC' || s === 'ETH' || s === 'SOL'),
      `sort=${sort} 下大容量高稳定 BTC/ETH/SOL 组合须稳居榜首，实际 ${view.rows[0]!.symbols.join('+')}`,
    );
    assert.ok(btcEthIdx < edenInitIdx, `sort=${sort} 下 4 腿 BTC+ETH 须排在低于 CrossEx 利用率的 EDEN+INIT 之前`);
    assert.ok(major6Idx < edenInitIdx, `sort=${sort} 下 6 腿 BTC+ETH+SOL 须排在低于 CrossEx 利用率的 EDEN+INIT 之前`);
  }
});

test('CrossEx 逐仓受限对比与无外部估值/非 CrossEx 场所诚实降级', () => {
  const rng = createRng(20261229);
  const refBucket = Math.floor(Date.UTC(2026, 11, 26, 19, 0, 0) / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
  const evalNow = refBucket + 20_000;
  const steps = 64;

  // 1) 非 CrossEx 场所股票组合（variational + rh-lighter）：crossExMode='none'，估值缺失保持 null
  const eqSymbols = ['KORU', 'SOXL'] as const;
  const eqVenues = ['variational', 'rh-lighter'] as const;
  const eqPrices = [48, 32];
  const eqSeries = new Map<string, MultiLegSampleSeries>();
  const eqPts = new Map<string, SyntheticSeriesPoint[]>();
  for (const sym of eqSymbols) {
    for (const v of eqVenues) eqPts.set(`equity:${sym}\0${v}`, []);
  }
  for (let s = 0; s < steps; s++) {
    const t = refBucket - (steps - 1 - s) * FUNDING_ARB_STEP_MS;
    const shock = s > 0 ? nextGaussian(rng) * 0.003 : 0;
    for (let i = 0; i < eqSymbols.length; i++) {
      if (s > 0) eqPrices[i] = eqPrices[i]! * Math.exp(shock + nextGaussian(rng) * 0.0007);
      for (const v of eqVenues) {
        const ann = (i === 0 ? v === 'rh-lighter' : v === 'variational') ? 0.22 : -0.02;
        eqPts.get(`equity:${eqSymbols[i]}\0${v}`)!.push({ bucketAt: t, annRate: ann, mid: eqPrices[i]! });
      }
    }
  }
  for (const [k, pts] of eqPts) eqSeries.set(k, makeCompactSeries(pts, k));

  const eqSnap = makeSnapshot(
    eqSymbols.flatMap((sym, i) => eqVenues.map(v => makeLeg({
      assetKey: `equity:${sym}`,
      symbol: sym,
      category: 'equity',
      venue: v,
      annualized: (i === 0 ? v === 'rh-lighter' : v === 'variational') ? 0.22 : -0.02,
      now: evalNow,
      midPrice: eqPrices[i]!,
      spreadBps: 2,
      takerFeeBps: 0,
      openInterestUsd: null,
      volume24hUsd: null,
    }))),
    evalNow,
  );
  const eqView = solveMultiLegFundingArb(eqSnap, { legCount: 4, window: '24h' }, {
    now: evalNow,
    getLegSeries: (ak, v) => eqSeries.get(`${ak}\0${v}`) ?? null,
    crossExCatalog: { at: evalNow - 1_000, items: [] },
  });
  assert.equal(eqView.rows.length, 1);
  const eqRow = eqView.rows[0]!;
  assertCandidateInvariants(eqRow, 20);
  assert.equal(eqRow.utilization.crossExMode, 'none');
  assert.equal(eqRow.utilization.crossExEffectiveLeverage, null);
  assert.equal(eqRow.utilization.vsCrossExRatio, null);
  assert.equal(eqRow.utilization.belowCrossEx, false);
  assert.equal(eqRow.quality.minFdvUsd, null, '缺失外部估值时严禁伪造美元数值');
  assert.equal(eqRow.quality.fdvComplete, false);
  assert.equal(eqRow.quality.bottleneckOiUsd, null);

  // 2) CrossEx 对某腿仅支持逐仓且限制 maxLeverage=3 时，原生多腿护盾 vsCrossExRatio > 1
  const crSymbols = ['BTC', 'ETH'] as const;
  const crVenues = ['binance', 'gate'] as const;
  const crPrices = [95_000, 3_400];
  const crSeries = new Map<string, MultiLegSampleSeries>();
  const crPts = new Map<string, SyntheticSeriesPoint[]>();
  for (const sym of crSymbols) {
    for (const v of crVenues) crPts.set(`crypto:${sym}\0${v}`, []);
  }
  for (let s = 0; s < steps; s++) {
    const t = refBucket - (steps - 1 - s) * FUNDING_ARB_STEP_MS;
    const shock = s > 0 ? nextGaussian(rng) * 0.0022 : 0;
    for (let i = 0; i < crSymbols.length; i++) {
      if (s > 0) crPrices[i] = crPrices[i]! * Math.exp(shock + nextGaussian(rng) * 0.0005);
      for (const v of crVenues) {
        const ann = (i === 0 ? v === 'gate' : v === 'binance') ? 0.18 : -0.03;
        crPts.get(`crypto:${crSymbols[i]}\0${v}`)!.push({ bucketAt: t, annRate: ann, mid: crPrices[i]! });
      }
    }
  }
  for (const [k, pts] of crPts) crSeries.set(k, makeCompactSeries(pts, k));

  const crSnap = makeSnapshot(
    crSymbols.flatMap((sym, i) => crVenues.map(v => makeLeg({
      assetKey: `crypto:${sym}`,
      symbol: sym,
      category: 'crypto',
      venue: v,
      annualized: (i === 0 ? v === 'gate' : v === 'binance') ? 0.18 : -0.03,
      now: evalNow,
      midPrice: crPrices[i]!,
      spreadBps: 1,
      takerFeeBps: 3,
    }))),
    evalNow,
  );
  const crView = solveMultiLegFundingArb(crSnap, { legCount: 4, maxLeverage: 10, window: '24h' }, {
    now: evalNow,
    getLegSeries: (ak, v) => crSeries.get(`${ak}\0${v}`) ?? null,
    crossExCatalog: {
      at: evalNow - 1_000,
      items: crSymbols.flatMap(base => [
        { venue: 'BINANCE', base, maxLimit: '1000', maxMarket: '1000', defaultLeverage: '3', maxLeverage: '3', supportCross: false },
        { venue: 'GATE', base, maxLimit: '1000', maxMarket: '1000', defaultLeverage: '3', maxLeverage: '3', supportCross: false },
      ]),
    },
  });
  assert.equal(crView.rows.length, 1);
  const crRow = crView.rows[0]!;
  assertCandidateInvariants(crRow, 20);
  assert.equal(crRow.utilization.crossExMode, 'full');
  assert.equal(crRow.utilization.belowCrossEx, false);
  assert.ok((crRow.utilization.vsCrossExRatio ?? 0) > 1.5, `CrossEx 受限逐仓 3x 时原生多腿应显著占优，实际比值 ${crRow.utilization.vsCrossExRatio}`);

  // 原生 Binance + Hyperliquid 仍可求解。主盘限价合约可作对标，不能把同名分市场当主盘。
  const native = makeSnapshot(crSymbols.flatMap((symbol, i) => (['binance', 'hyperliquid'] as const).map(venue => makeLeg({
    assetKey: 'crypto:' + symbol, symbol, category: 'crypto', venue, now: evalNow, midPrice: crPrices[i]!,
    annualized: (i === 0 ? venue === 'hyperliquid' : venue === 'binance') ? 0.18 : -0.03, spreadBps: 1, takerFeeBps: 3,
  }))), evalNow);
  const items = crSymbols.flatMap(base => ['BINANCE', 'HYPERLIQUID'].map(venue => ({
    base, venue, tag: '', quote: venue === 'HYPERLIQUID' ? 'USDC' : 'USDT', maxLimit: venue === 'HYPERLIQUID' ? null : '1000',
    maxMarket: venue === 'HYPERLIQUID' ? null : '1000', defaultLeverage: '10', supportCross: true,
  })));
  const submarket = { at: evalNow, items: items.map(item => ({ ...item, tag: 'xyz' })) };
  const malformed = [undefined, 'Infinity', '1e3', '', '0'].map(maxLimit => ({ at: evalNow,
    items: items.map(item => item.venue === 'HYPERLIQUID' ? { ...item, maxLimit: maxLimit as string } : item) }));
  const live = { at: evalNow, items };
  for (const crossExCatalog of [undefined, live, submarket, ...malformed]) {
    const view = solveMultiLegFundingArb(native, { legCount: 4, window: '24h' }, {
      now: evalNow, crossExCatalog,
      getLegSeries: (ak, v) => crSeries.get(ak + '\0' + (v === 'hyperliquid' ? 'gate' : v)) ?? null,
    });
    assert.equal(view.rows.length, 1);
    assert.equal(view.rows[0]!.utilization.crossExSource, crossExCatalog ? 'live_catalog' : 'static_fallback');
    assert.equal(view.rows[0]!.utilization.crossExMode === 'none', !!crossExCatalog && crossExCatalog !== live);
    assert.equal(view.rows[0]!.utilization.crossExEffectiveLeverage === null, !!crossExCatalog && crossExCatalog !== live);
  }

  const byTicker = (symbols: readonly string[]) => ({ at: evalNow, items: items.map(item => ({
    ...item, base: symbols[crSymbols.indexOf(item.base)]!, venue: item.venue === 'BINANCE' ? 'GATE' : item.venue,
  })) });
  const eqOnly = solveMultiLegFundingArb(eqSnap, { legCount: 4, window: '24h' }, {
    now: evalNow, crossExCatalog: byTicker(eqSymbols),
    getLegSeries: (ak, v) => eqSeries.get(ak + '\0' + v) ?? null,
  });
  assert.equal(eqOnly.rows[0]!.utilization.crossExMode, 'none', '主盘代币不能补齐股票跨所对标');
  const collisions = ['PURR', 'AAPL'];
  const tokens = makeSnapshot(collisions.flatMap((symbol, i) => (['binance', 'hyperliquid'] as const).map(venue => makeLeg({
    assetKey: 'crypto:' + symbol, symbol, category: 'crypto', venue, now: evalNow, midPrice: crPrices[i]!,
    annualized: (i === 0 ? venue === 'hyperliquid' : venue === 'binance') ? 0.18 : -0.03, spreadBps: 1, takerFeeBps: 3,
  }))), evalNow);
  const tokenOnly = solveMultiLegFundingArb(tokens, { legCount: 4, window: '24h' }, {
    now: evalNow, crossExCatalog: byTicker(collisions),
    getLegSeries: (ak, v) => crSeries.get('crypto:' + crSymbols[collisions.indexOf(ak.slice(7))] + '\0' + (v === 'hyperliquid' ? 'gate' : v)) ?? null,
  });
  assert.equal(tokenOnly.rows[0]!.utilization.crossExMode, 'none', '同名股票不能补齐主盘代币对标');

  // 3) 部分腿缺失单腿 OI / 成交额（如仅 OKX 有 OI 而 Lighter 为 null）：严禁把单侧已知大所长板当作单对/组合木桶短板
  const partialLiqSnap = makeSnapshot(
    [
      makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'okx', annualized: -0.03, now: evalNow, midPrice: 95_000, openInterestUsd: null, volume24hUsd: null }),
      makeLeg({ assetKey: 'crypto:BTC', symbol: 'BTC', category: 'crypto', venue: 'lighter', annualized: 0.19, now: evalNow, midPrice: 95_000, openInterestUsd: null, volume24hUsd: null }),
      makeLeg({ assetKey: 'crypto:NEWALT', symbol: 'NEWALT', category: 'crypto', venue: 'okx', annualized: 0.24, now: evalNow, midPrice: 1.5, openInterestUsd: null, volume24hUsd: null }),
      makeLeg({ assetKey: 'crypto:NEWALT', symbol: 'NEWALT', category: 'crypto', venue: 'lighter', annualized: -0.02, now: evalNow, midPrice: 1.5, openInterestUsd: null, volume24hUsd: null }),
    ],
    evalNow,
  );
  const partialSeries = new Map<string, MultiLegSampleSeries>();
  const pBtcOkx: SyntheticSeriesPoint[] = [];
  const pBtcLit: SyntheticSeriesPoint[] = [];
  const pAltOkx: SyntheticSeriesPoint[] = [];
  const pAltLit: SyntheticSeriesPoint[] = [];
  let pB = 95_000;
  let pA = 1.5;
  for (let s = 0; s < steps; s++) {
    const t = refBucket - (steps - 1 - s) * FUNDING_ARB_STEP_MS;
    if (s > 0) {
      const sh = nextGaussian(rng) * 0.0025;
      pB *= Math.exp(sh + nextGaussian(rng) * 0.0005);
      pA *= Math.exp(sh + nextGaussian(rng) * 0.0008);
    }
    pBtcOkx.push({ bucketAt: t, annRate: -0.03, mid: pB });
    pBtcLit.push({ bucketAt: t, annRate: 0.19, mid: pB });
    pAltOkx.push({ bucketAt: t, annRate: 0.24, mid: pA });
    pAltLit.push({ bucketAt: t, annRate: -0.02, mid: pA });
  }
  partialSeries.set('crypto:BTC\0okx', makeCompactSeries(pBtcOkx, 'btc-okx'));
  partialSeries.set('crypto:BTC\0lighter', makeCompactSeries(pBtcLit, 'btc-lit'));
  partialSeries.set('crypto:NEWALT\0okx', makeCompactSeries(pAltOkx, 'alt-okx'));
  partialSeries.set('crypto:NEWALT\0lighter', makeCompactSeries(pAltLit, 'alt-lit'));

  const partialView = solveMultiLegFundingArb(partialLiqSnap, { legCount: 4, window: '24h' }, {
    now: evalNow,
    getLegSeries: (ak, v) => partialSeries.get(`${ak}\0${v}`) ?? null,
    lookupAssetMetrics: (_ak, sym) => (sym === 'BTC'
      ? { fdvUsd: 1_900e9, marketCapUsd: 1_850e9, totalOiUsd: 22e9, totalVolume24hUsd: 40e9 }
      : { fdvUsd: null, marketCapUsd: null, totalOiUsd: null, totalVolume24hUsd: null }),
    lookupLegLiquidity: (leg) => {
      // 仅 OKX 有单所 OI，Lighter 单所 OI 缺失为 null
      if (leg.venue === 'okx') {
        return { openInterestUsd: leg.symbol === 'BTC' ? 3_500_000_000 : 12_000_000, volume24hUsd: 50_000_000 };
      }
      return { openInterestUsd: null, volume24hUsd: null };
    },
  });
  assert.equal(partialView.rows.length, 1);
  const partialRow = partialView.rows[0]!;
  assertCandidateInvariants(partialRow, 20);
  for (const pair of partialRow.pairs) {
    assert.equal(pair.minLegOiUsd, null, `${pair.symbol} 对侧 Lighter 缺单腿 OI 时 minLegOiUsd 必须为 null，严禁把 OKX 长板当短板`);
    assert.equal(pair.minLegVolume24hUsd, null);
  }
  assert.equal(partialRow.quality.bottleneckOiUsd, null, '部分腿缺 OI 时组合 bottleneckOiUsd 必须为 null');
  assert.equal(partialRow.quality.bottleneckVolume24hUsd, null);
  assert.equal(partialRow.quality.minAssetTotalOiUsd, null, 'NEWALT 缺全网 OI 时 minAssetTotalOiUsd 必须为 null');
  assert.equal(partialRow.quality.liquidityComplete, false);
  assert.equal(partialRow.quality.maxNotionalToOiPct, null, '存在既缺单腿 OI 又缺全网 OI 的腿时 maxNotionalToOiPct 必须置 null');
});


