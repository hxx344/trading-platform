import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FUNDING_ARB_ALERT_CONFIG, evaluateFundingArbAlerts } from '../src/funding-arb/alerts.ts';
import { projectBasis } from '../src/funding-arb/basis.ts';
import { createArbDepth } from '../src/funding-arb/depth.ts';
import { buildFundingArbSnapshot } from '../src/funding-arb/snapshot.ts';
import { openFundingArbStore } from '../src/funding-arb/store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY, FUNDING_ARB_STEP_MS, buildOpportunityRow, computePairStabilityFromArrays,
  filterAndPaginateOpportunities, type FundingArbMarketSnapshot, type FundingArbVenueLeg, type FundingArbWindow,
} from '../src/funding-arb/types.ts';
import { createPerpetualEstimates } from '../src/vendor/perpetual-estimates.mjs';
import { parseVarStatsWithQuotes } from '../src/vendor/variational-stats.ts';

const now = Date.UTC(2026, 11, 16, 12);
const hour = 3_600_000;
const query = { ...DEFAULT_FUNDING_ARB_QUERY, now };
const long: FundingArbVenueLeg = {
  assetKey: 'crypto:CAP', symbol: 'CAP', category: 'crypto', venue: 'binance',
  contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', annualized: 0.876, rate: 0.0001, intervalHours: 1,
  nextFundingAt: now + hour, fundingAt: now, bid: 99.98, ask: 100, mark: 100, bidAskAt: now,
  spreadBps: 2, spread1kBps: null, spread100kBps: null, varQuotes: null, takerFeeBps: 5,
  marketStatus: 'open', volume24hUsd: null, openInterestUsd: null, scaled: false,
};
const short: FundingArbVenueLeg = {
  ...long, venue: 'bybit', annualized: 2.628, rate: 0.0024, intervalHours: 8, nextFundingAt: now + 2 * hour,
  bid: 100, ask: 100.02,
};
const lookupSettled = () => ({ asOf: now, ann: 0.876, longAnn: 0.876, shortAnn: 1.752 });
const near = (actual: number | null, expected: number) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);

function stats(ann: number, window: FundingArbWindow = '24h', indices = Array.from({ length: 97 }, (_, i) => i)) {
  const times = indices.map(i => now - (indices.at(-1)! - i) * FUNDING_ARB_STEP_MS);
  return computePairStabilityFromArrays(times, times.map(() => 0), times.map(() => ann), times.length, window)!;
}

test('按 (当前, 期末] 分腿计入资金费，使用较低情景净额，杠杆只改变资本基数', () => {
  const estimate = (holdingHours: number, leverage = 1) => buildOpportunityRow(long, short, 2, {
    ...query, lookupSettled, holdingHours, leverage,
  }).economics;
  const early = estimate(1.5);
  assert.deepEqual([early.longPayments, early.shortPayments], [1, 0]);
  near(early.currentFundingUsd, -0.1);
  assert.equal(early.paybackHours, null);
  const first = estimate(2);
  assert.deepEqual([first.longPayments, first.shortPayments], [2, 1]);
  near(first.currentFundingUsd, 2.2);
  near(first.historyFundingUsd, 1.4);
  const three = estimate(72);
  near(three.currentFundingUsd, 14.4);
  near(three.fundingUsd, 7.2);
  near(three.costUsd, 2.6);
  near(three.net24hUsd, -0.2);
  near(three.net72hUsd, 4.6);
  near(three.net168hUsd, 14.2);
  near(three.basisToleranceBps, 46);
  assert.equal(three.paybackHours, 18);
  assert.equal(three.capitalUsd, 2400);
  assert.equal(three.status, 'estimated');
  assert.equal(three.feasible, false);
  const twice = estimate(72, 2);
  assert.equal(twice.capitalUsd, 1200);
  near(twice.netUsd, 4.6);
  near(twice.capitalReturnPct, 4.6 / 1200 * 100);
  const adverse = buildOpportunityRow(long, short, 2, {
    ...query, lookupSettled: () => ({ asOf: now, ann: -0.876, longAnn: 0.876, shortAnn: 0 }),
  });
  near(adverse.economics.fundingUsd, -7.2);
  assert.equal(adverse.economics.status, 'observe');
  // 负费率时多腿收款，2h 需同步扣空腿的付款，3h 才首次回本。
  const inverse = buildOpportunityRow(
    { ...long, rate: -0.001, annualized: -8.76 },
    { ...short, rate: -0.0004, annualized: -0.438 },
    2, { ...query, holdingHours: 3, slippageBps: 1 },
  );
  near(inverse.economics.currentFundingUsd, 2.6);
  assert.equal(inverse.economics.paybackHours, 3);
});

const basisHistory = { window: '24h', samples: 96, latestAt: now, meanBps: 5, note: null } as const;

test('持有期按中价基差变化独立结算价差收益，负基差和放大基差保留亏损', () => {
  const params = { ...query, lookupSettled, holdingHours: 2, notional: 2500, leverage: 2, bufferPct: 10 };
  const row = buildOpportunityRow(long, short, 2, params);
  const baseline = structuredClone(row.economics);
  const cases = projectBasis(row, basisHistory, now, true);
  near(cases.entryBps, 2);
  near(row.book.openSpreadBps, 0); // 可成交开仓价差已含各腿半个点差
  near(row.economics.fundingUsd, 3.5);
  near(row.economics.costUsd, 6.5);
  near(cases.unchanged.spreadUsd, 0);
  near(cases.unchanged.netUsd, -3);
  near(cases.zero.spreadUsd, 0.5);
  near(cases.zero.netUsd, -2.5);
  near(cases.mean.spreadUsd, -0.75);
  near(cases.mean.netUsd, -3.75);
  near(cases.mean.capitalReturnPct, -3.75 / 2750 * 100);
  assert.deepEqual(row.economics, baseline);
  const reverse = projectBasis(buildOpportunityRow(short, long, 2, params), { ...basisHistory, meanBps: -5 }, now, true);
  near(reverse.zero.spreadUsd, -0.5);
  near(reverse.mean.spreadUsd, 0.75);

  const tiny = buildOpportunityRow(
    { ...long, bid: 9.998e-9, ask: 1e-8 }, { ...short, bid: 1e-8, ask: 1.0002e-8 },
    2, { ...params, execMode: 'maker' },
  );
  const maker = projectBasis(tiny, basisHistory, now, true);
  near(maker.zero.netUsd, 4);
  assert.equal(tiny.economics.status, 'observe');
  assert.equal(tiny.economics.feasible, false);
});

test('价差收益不可比时只保留基准，缺历史、成本或结算信息不把缺项当成零', () => {
  const build = (patch: Partial<FundingArbVenueLeg> = {}) => buildOpportunityRow(long, { ...short, ...patch }, 2, query);
  for (const patch of [{ scaled: true }, { quoteCurrency: 'USDC' }, { marketStatus: 'closed' as const },
    { bidAskAt: now - 5_001 }, { bid: 500, ask: 501 }, { ask: null }]) {
    const row = build(patch);
    const result = projectBasis(row, basisHistory, now, true);
    assert.equal(result.unchanged.netUsd, row.economics.netUsd);
    assert.ok(result.note);
    assert.equal(result.entryBps, null);
    assert.equal(result.zero.spreadUsd, null);
    assert.equal(result.mean.netUsd, null);
  }
  assert.equal(projectBasis(build(), basisHistory, now + 60_001, true).zero.netUsd, null);
  assert.equal(projectBasis(build(), basisHistory, now, false).zero.netUsd, null);
  const cold = projectBasis(build(), { ...basisHistory, meanBps: null, samples: 0, note: '无样本' }, now, true);
  near(cold.zero.spreadUsd, 0.2);
  assert.equal(cold.mean.netUsd, null);
  assert.equal(cold.mean.capitalReturnPct, null);
  for (const patch of [{ takerFeeBps: null }, { nextFundingAt: null }]) {
    const cases = projectBasis(build(patch), basisHistory, now, true);
    near(cases.zero.spreadUsd, 0.2);
    assert.equal(cases.zero.netUsd, null);
    assert.equal(cases.mean.netUsd, null);
  }
});

test('复用公开深度按等量撮合，往返深度冲击只扣新增滑点，深度不足仍展示容量', async () => {
  const depth = (enough: boolean) => createPerpetualEstimates({
    clock: () => now,
    getQuote: (exchange, symbol) => ({
      exchange, symbol, base: 'CAP', quoteCurrency: 'USDT', transport: 'ws',
      bid: 100, ask: 100, last: null, mark: 100, sourceTime: now, receivedAt: now,
      fundingRate: null, fundingIntervalHours: null, nextFundingAt: null,
    }),
    fx: async () => { throw new Error('同计价币无需查询汇率'); },
    books: async legs => legs.map(leg => ({
      ...leg, source: 'fixture',
      bids: enough ? [[100, 5], [99.96, 20]] : [[100, 5]], asks: [[100, 20]],
    })),
  }).depth({
    long: { exchange: long.venue, symbol: long.contractSymbol },
    short: { exchange: short.venue, symbol: short.contractSymbol }, notional: 1000,
  });
  const full = await depth(true);
  const view = (result: typeof full) => buildOpportunityRow(long, short, 2, {
    ...query, lookupSettled, lookupDepth: () => result,
  }).economics;
  const checked = view(full);
  assert.equal(checked.depthStatus, 'verified');
  assert.equal(checked.feasible, true);
  // 结算时间已滚到下一轮，延迟 1ms 的上一期费率仍在时效阈值内，但不可用于下一期。
  const previous = buildOpportunityRow({ ...long, fundingAt: now - 1 }, short, 2, {
    ...query, lookupSettled, lookupDepth: () => full,
  });
  assert.equal(previous.longFundingAt, now - 1);
  assert.equal(previous.shortFundingAt, now);
  assert.equal(previous.economics.depthStatus, 'verified');
  assert.equal(previous.economics.status, 'observe');
  assert.equal(previous.economics.feasible, false);
  assert.equal(previous.economics.currentFundingUsd, null);
  assert.equal(previous.economics.netUsd, null);
  assert.equal(previous.economics.net168hUsd, null);
  assert.equal(previous.economics.paybackHours, null);
  near(checked.depthSlipBps, 4);
  near(checked.depthCapacityUsd, 2000);
  near(checked.costBps, 30);
  near(checked.netUsd, 4.2);
  const verified = buildOpportunityRow(long, short, 2, { ...query, lookupSettled, lookupDepth: () => full });
  near(projectBasis(verified, basisHistory, now, true).zero.netUsd, 4.4);
  const thin = view(await depth(false));
  assert.equal(thin.depthStatus, 'insufficient');
  near(thin.depthCapacityUsd, 500);
  assert.equal(thin.feasible, false);
  assert.equal(view({ ...full, notional: 1001 }).feasible, false);
  assert.equal(view({ ...full, long: { ...full.long!, symbol: 'OTHER' } }).feasible, false);
  assert.equal(view({ ...full, short: { ...full.short!, sourceTime: now - 6000 } }).depthStatus, 'stale');
  // 到龄只退回待核，等下一次复核；超前的时间仍视为来源异常。
  const aged = view({ ...full, short: { ...full.short!, receivedAt: now - 10_001 } });
  assert.equal(aged.depthStatus, 'pending');
  assert.equal(aged.depthAt, full.generatedAt);
  assert.equal(view({ ...full, generatedAt: now - 10_001 }).depthStatus, 'pending');
  assert.equal(view({ ...full, short: { ...full.short!, receivedAt: now + 5001 } }).depthStatus, 'stale');
  assert.equal(view({ ...full, generatedAt: Number.NaN }).depthStatus, 'stale');
  assert.equal(checked.identityVerified, true);
  assert.equal(buildOpportunityRow({ ...long, historyIdentity: null }, short, 2, { ...query, lookupSettled }).economics.identityVerified, false);
  assert.equal(buildOpportunityRow(long, short, 2, {
    ...query, lookupSettled, lookupDepth: () => full, execMode: 'maker',
  }).economics.status, 'observe');
});

test('每币优先有效组合，观察机会保留；开平价差不再单独叠加到资金费收入', () => {
  const base = buildOpportunityRow(long, short, 3, { ...query, lookupSettled });
  const observe = (override: Partial<FundingArbVenueLeg>) => buildOpportunityRow(long, {
    ...short, venue: 'gate', annualized: 5.256, rate: 0.0048, ...override,
  }, 3, query);
  const others = [
    observe({}), observe({ spreadBps: null }), observe({ marketStatus: 'closed' }),
    observe({ quoteCurrency: 'USDC' }), observe({ bidAskAt: now - 5001 }),
    observe({ bid: 1000, ask: 1001 }), observe({ nextFundingAt: now }),
    observe({ fundingAt: now - 300_001 }),
  ];
  assert.ok(others.every(o => o.economics.status === 'observe' && o.economics.reasons.length && !o.economics.feasible));
  assert.equal(others[1].economics.netUsd, null);
  assert.equal(others[4].book.openSpreadBps, null);
  assert.equal(others[6].economics.netUsd, null);
  // #232：资金费过期时收益、当前回本均必须一致撤下，不残留实时回本或收益数字
  assert.equal(others[7].economics.currentFundingUsd, null);
  assert.equal(others[7].economics.fundingUsd, null);
  assert.equal(others[7].economics.netUsd, null);
  assert.equal(others[7].economics.paybackHours, null);
  assert.equal(others[7].cost.paybackBasisUsed, null);
  assert.equal(others[7].cost.paybackDays, null);
  assert.ok(others[7].economics.reasons.includes('资金费数据过期'));
  // #232：盘口过期（60_001ms）或超前（+5_001ms）时基础盘口、成本、回本与收益全部一致失效
  const bookExpired = observe({ bidAskAt: now - 60_001 });
  assert.equal(bookExpired.shortBid, null);
  assert.equal(bookExpired.shortBidAskAt, null);
  assert.equal(bookExpired.book.openSpreadBps, null);
  assert.equal(bookExpired.cost.complete, false);
  assert.equal(bookExpired.cost.roundTripBps, null);
  assert.equal(bookExpired.cost.paybackDays, null);
  assert.equal(bookExpired.economics.netUsd, null);
  const futureBook = observe({ bidAskAt: now + 5_001 });
  assert.equal(futureBook.book.openSpreadBps, null);
  assert.equal(futureBook.cost.complete, false);
  const futureFunding = observe({ fundingAt: now + 5_001 });
  assert.equal(futureFunding.economics.netUsd, null);
  assert.equal(futureFunding.cost.paybackDays, null);
  assert.ok(others[0].economics.netUsd! > base.economics.netUsd!);
  assert.equal(filterAndPaginateOpportunities([...others, base], query).rows[0], base);
  assert.equal(filterAndPaginateOpportunities([...others, base], { ...query, sort: 'gapDesc' }).rows[0], base);
  assert.equal(filterAndPaginateOpportunities(others, query).rows.length, 1);
  assert.equal(filterAndPaginateOpportunities(others, { ...query, viewMode: 'allPairs' }).rows.length, others.length);
  const classify = (bid: number, mean: number) => buildOpportunityRow(long, {
    ...short, bid, ask: bid + 0.02,
  }, 2, { ...query, lookupStability: () => stats(mean) }).economics;
  const carry = classify(100, 1.752);
  const plus = classify(100.2, 1.752);
  assert.equal(carry.kind, 'carry');
  assert.equal(plus.kind, 'carryBasis');
  assert.equal(carry.netUsd, plus.netUsd);
  assert.equal(classify(100, 0.2).kind, 'spike');
});

test('Variational 只接受未来一个周期内的秒时间戳，100k 缺档不回落 1k', () => {
  const parse = (next_timestamp: unknown) => parseVarStatsWithQuotes({ listings: [{
    ticker: 'CAP-PERP', mark_price: '100',
    funding: { next_timestamp, interval_seconds: 3600, next: { annualized_rate: '0.1' } },
    quotes: { updated_at: new Date(now).toISOString(), size_1k: { bid: '99', ask: '101' } },
  }] }, now);
  const nextAt = now + hour;
  for (const invalid of [null, -1, now / 1000, nextAt, NaN, 'x', nextAt / 1000 + 0.5, (now + 2 * hour) / 1000]) {
    assert.equal(parse(invalid).snapshot.listings[0].nextFundingAt, undefined);
  }
  const { snapshot, quotesBySymbol } = parse(String(nextAt / 1000));
  const snap = buildFundingArbSnapshot({
    now, monitorRunning: true, monitorQuotes: [],
    varDirectory: { fetchedAt: now, rows: [{
      listing: snapshot.listings[0], quotes: quotesBySymbol.get('CAP')!, fetchedAt: now, marketStatus: 'open',
      livePrice: { state: 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null },
    }] },
  });
  const leg = snap.byAsset.get(long.assetKey)![0];
  assert.equal(leg.nextFundingAt, nextAt);
  assert.equal(buildOpportunityRow(leg, short, 2, query).longAsk, 101);
  const big = buildOpportunityRow(leg, short, 2, { ...query, varTier: '100k' });
  assert.equal(big.longAsk, null);
  assert.equal(big.book.openSpreadBps, null);
  assert.equal(big.cost.complete, false);
  assert.equal(big.economics.netUsd, null);
});

test('多日稳定度要求覆盖窗口，独立报告样本覆盖与最长中断', () => {
  const cold = stats(0.5, '7d');
  assert.equal(cold.spanHours, 24);
  assert.equal(cold.grade, 'insufficient');
  assert.equal(cold.shortSample, true);
  assert.equal(cold.coveragePct, 14.4);
  assert.equal(cold.missingSamples, 576);
  const all = Array.from({ length: 673 }, (_, i) => i);
  assert.equal(stats(0.5, '7d', all).grade, 'high');
  const gap = stats(0.5, '7d', all.filter(i => i < 100 || i >= 112));
  assert.equal(gap.maxGapHours, 3);
  assert.equal(gap.missingSamples, 12);
  assert.equal(gap.grade, 'insufficient');
  const early = stats(0.5, '24h', all.slice(0, 20));
  assert.equal(early.shortSample, true);
  assert.equal(early.grade, 'high');
  assert.equal(early.maxGapHours, 19.25);
});

test('3d 稳定度同时核对窗口两端缺口，列表和详情同样处理末端停采', t => {
  const store = openFundingArbStore({ now: () => now, asyncHydrate: false });
  t.after(() => store.close());
  const bucket = [long, short].map(leg => ({
    assetKey: leg.assetKey, venue: leg.venue, annRate: leg.annualized, rate: leg.rate,
    intervalH: leg.intervalHours, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5,
  }));
  for (let at = now - 68 * hour; at <= now; at += FUNDING_ARB_STEP_MS) store.recordBuckets(bucket, at);
  for (const [offset, gap] of [[0, 4], [2, 2], [4, 4]]) {
    const end = now + offset * hour;
    const ranking = store.pairStability(long.assetKey, long.venue, short.venue, '3d', end)!;
    const detail = store.pairHistory(long.assetKey, long.venue, short.venue, 72, end);
    assert.ok(ranking.coveragePct! > 90);
    assert.equal(ranking.maxGapHours, gap);
    assert.equal(ranking.grade, gap > 2 ? 'insufficient' : 'high');
    assert.equal(detail.stability?.maxGapHours, gap);
    assert.equal(detail.stability?.grade, ranking.grade);
  }
});

const snapshot = (legs: FundingArbVenueLeg[]): FundingArbMarketSnapshot => ({
  byAsset: new Map([[long.assetKey, legs]]), capturedAt: now, monitorSource: 'monitor', varSource: 'none', venues: [],
});

test('全市场翻向时按原方向的有符号历史和实时费差重武装，休市或历史仍强时保持原状态', () => {
  const ruleKey = 'opp:crypto:CAP:bybit:binance';
  const previous = { ruleKey, armed: false, lastTriggeredAt: now - 1000, lastValue: 1, meta: null, updatedAt: now - 1000 };
  const evaluate = (history: number | null, closed = false) => {
    const lookupStability = () => history === null ? null : stats(history);
    const row = buildOpportunityRow(long, { ...short, marketStatus: closed ? 'closed' : 'open' }, 2, { ...query, lookupStability });
    return evaluateFundingArbAlerts({
      now, config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true }, snapshot: snapshot([long, short]),
      allPairs: [row], states: new Map([[ruleKey, previous]]), watchlistEvals: [], lookupStability,
    }).stateUpdates.find(s => s.ruleKey === ruleKey);
  };
  assert.equal(evaluate(null), undefined);
  assert.equal(evaluate(-0.4), undefined);
  assert.equal(evaluate(0.4, true), undefined);
  assert.deepEqual(evaluate(0.4), { ...previous, armed: true, updatedAt: now, lastValue: -1.752 });
});

test('换腿优先筛选，较高提升缺成本时仍推送可回本的次优腿', () => {
  const bad: FundingArbVenueLeg = { ...long, venue: 'gate', annualized: -2, takerFeeBps: null };
  const good: FundingArbVenueLeg = { ...long, venue: 'okx', annualized: 0.5 };
  const result = evaluateFundingArbAlerts({
    now, config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true }, snapshot: snapshot([long, short, good, bad]),
    states: new Map(), allPairs: [],
    lookupStability: (_, l, s) => s === short.venue && l !== long.venue ? stats(2) : null,
    watchlistEvals: [{
      record: {
        id: 'watch', assetKey: long.assetKey, symbol: long.symbol, category: 'crypto',
        longVenue: long.venue, shortVenue: short.venue, alertEnabled: true, note: '',
        minGapAnnPct: null, openSpreadTargetBps: null, closeSpreadTargetBps: null, createdAt: now, updatedAt: now,
      },
      status: 'ok', statusNote: null, opportunity: buildOpportunityRow(long, short, 4, query), betterLeg: null,
    }],
  });
  assert.equal(result.actions.find(a => a.kind === 'watch_better_leg')?.longVenue, 'okx');
});

test('深度取价以同一基础币数量分别走买卖两侧，拒绝错时、换约和不完整成交', async () => {
  let skew = 0, reads = 0;
  let offline = false;
  const mock = createPerpetualEstimates({
    clock: () => now,
    getQuote: (exchange, symbol) => ({
      exchange, symbol, base: 'CAP', quoteCurrency: 'USDT', transport: 'ws',
      bid: 100, ask: 100, last: null, mark: 100, sourceTime: now, receivedAt: now,
      fundingRate: null, fundingIntervalHours: null, nextFundingAt: null,
    }),
    fx: async () => { throw new Error('no fx'); },
    books: async legs => {
      reads++;
      if (offline) return [{ reason: '限流' }, { reason: '行情中断' }];
      return legs.map(leg => ({
        ...leg, source: 'fixture', sourceTime: now - (leg.exchange === 'binance' ? skew : 0),
        bids: [[leg.exchange === 'binance' ? 97 : 101, 15]], asks: [[leg.exchange === 'binance' ? 99 : 102, 15]],
      }));
    },
  });
  const a = { ...long, historyIdentity: 'long' }, b = { ...short, historyIdentity: 'short' };
  const reader = { ...mock, running: () => true, legContract: (v: string) => ({ identity: v === a.venue ? 'long' : 'short' }) };
  const depth = createArbDepth(() => reader, () => now, new AbortController().signal);
  await Promise.all([depth.inspect(a,b,1000), depth.inspect(a,b,1000)]);
  assert.equal(reads, 1);
  assert.equal(depth.lookup(a,b,1000)?.long?.vwap, 99);
  assert.equal(depth.lookup(a,b,10000), null);
  assert.deepEqual(await depth.tracking(a,b,1000,'open',10), { longPrice:99, shortPrice:101, at:now });
  assert.deepEqual(await depth.tracking(a,b,1000,'close',10), { longPrice:97, shortPrice:102, at:now });
  assert.equal(await depth.tracking(a,b,10000,'close',100), 'unfilled');
  offline = true;
  assert.equal(await depth.tracking(a,b,10000,'close',100), null);
  offline = false;
  skew = 5100;
  assert.equal(await depth.tracking(a,b,1000,'open',10), null);
  assert.equal(await depth.tracking(a,b,10000,'close',100), null);
  skew = 0;
  const replaced = { ...b, historyIdentity:'relisted' };
  assert.equal(depth.lookup(a,replaced,1000), null);
  assert.equal(await depth.tracking(a,replaced,1000,'open',10), null);
  assert.equal(await depth.tracking(a,replaced,10000,'open',100), null);
});
