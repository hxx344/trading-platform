// 跨所资金费套利监控（fundingArb）飞书 Card 2.0 告警状态机单测（L228 迟滞防抖、3 卡合并、乐观锁、16 KiB 红线）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_FUNDING_ARB_ALERT_CONFIG,
  MAX_OPP_CARDS_PER_CYCLE,
  evaluateFundingArbAlerts,
  type FundingArbAlertConfig,
} from '../src/funding-arb/alerts.ts';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import type { FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { openFundingArbStore, type StoredAlertRuleState } from '../src/funding-arb/store.ts';
import { legIdentity } from '../src/funding-arb/tracking.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_STEP_MS,
  buildAllCandidatePairs,
  buildOpportunityRow,
  evaluateBetterLegRecommendation,
  filterAndPaginateOpportunities,
  fundingArbBucketFloor,
  type FundingArbMarketSnapshot,
  type FundingArbOpportunityRow,
  type FundingArbPairStability,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type PairSettledLookup,
  type PairStabilityLookup,
  type WatchlistPairEvalView,
  type WatchlistPairRecord,
} from '../src/funding-arb/types.ts';
import { MAX_ALERT_CARD_BYTES, utf8ByteLength, type FeishuCard } from '../src/service/feishu-card.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'tp-funding-arb-alerts-'));
}

function makeLeg(symbol: string, venue: FundingArbVenueId, ann: number, overrides: Partial<FundingArbVenueLeg> = {}): FundingArbVenueLeg {
  const now = 1_760_000_000_000;
  return {
    assetKey: `crypto:${symbol}`,
    symbol,
    category: 'crypto',
    venue,
    contractSymbol: `${symbol}USDT`,
    quoteCurrency: 'USDT',
    annualized: ann,
    rate: ann / 1095,
    intervalHours: 8,
    nextFundingAt: now + 3_600_000,
    fundingAt: now - 1_000,
    bid: 1.0,
    ask: 1.0002,
    mark: 1.0001,
    bidAskAt: now - 1_000,
    spreadBps: 2.0,
    spread1kBps: null,
    spread100kBps: null,
    varQuotes: null,
    takerFeeBps: 5.0,
    marketStatus: 'open',
    volume24hUsd: 5_000_000,
    openInterestUsd: 2_000_000,
    scaled: false,
    ...overrides,
  };
}

function makeHighStability(meanDiff: number, directionFlipped = false): FundingArbPairStability {
  return {
    window: '24h',
    samples: 40,
    spanHours: 10,
    meanLongAnn: 0.10,
    meanShortAnn: 0.10 + meanDiff,
    meanDiff,
    medianDiff: meanDiff,
    stdDiff: 0.02,
    iqrDiff: 0.02,
    minDiff: meanDiff - 0.03,
    maxDiff: meanDiff + 0.03,
    dominantDir: meanDiff > 0 ? 'positive' : 'negative',
    sameDirPct: 98,
    flips: 0,
    sufficient: true,
    grade: 'high',
    directionFlipped,
    latestAt: 1_760_000_000_000,
  };
}

function makeSnapshot(now: number, byAsset: Map<string, FundingArbVenueLeg[]>): FundingArbMarketSnapshot {
  return {
    capturedAt: now,
    monitorSource: 'monitor',
    varSource: 'var_directory',
    venues: [],
    byAsset,
  };
}

function applyUpdates(states: Map<string, StoredAlertRuleState>, updates: StoredAlertRuleState[]) {
  for (const u of updates) states.set(u.ruleKey, u);
}

function assertPurePlainTextCard(card: FeishuCard) {
  const jsonStr = JSON.stringify(card);
  assert.ok(utf8ByteLength(jsonStr) <= MAX_ALERT_CARD_BYTES, '卡片体积不得超过 16 KiB');
  assert.equal(jsonStr.includes('"lark_md"'), false, '卡片不得使用 lark_md');
  assert.equal(jsonStr.includes('apiSecret'), false, '卡片不得含私有凭据');
}

const historyOptions = { window: '24h', execMode: 'taker', varTier: '1k', paybackBasis: 'hist' } as const;

test('历史净年化与回本优先取结算，保留零和负值，稳定度与翻号仍来自本地采样', () => {
  const long = makeLeg('CAP', 'bybit', 0.10);
  const short = makeLeg('CAP', 'binance', 0.50);
  const sample = makeHighStability(-0.20);
  const asOf = sample.latestAt - 60_000;
  const rowFor = (ann: number | null, stability: FundingArbPairStability | null, paybackBasis: 'current' | 'hist' = 'hist') =>
    buildOpportunityRow(long, short, 2, {
      ...historyOptions, paybackBasis, lookupStability: () => stability,
      lookupSettled: () => ann === null ? null : { ann, asOf },
    });
  const settled = rowFor(0.60, sample);
  assert.equal(settled.historySource, 'settled');
  assert.equal(settled.historyAsOf, asOf);
  assert.equal(settled.historyMeanAnn, 0.60);
  assert.equal(settled.stability?.meanDiff, -0.20);
  assert.equal(settled.stability?.directionFlipped, true);
  assert.equal(settled.cost.paybackBasisUsed, 'settled');
  assert.equal(settled.cost.paybackDays, 1.46); // 24bp / (60% / 365)
  for (const ann of [0, -0.20]) {
    const loss = rowFor(ann, makeHighStability(0.30));
    assert.equal(loss.historyMeanAnn, ann);
    assert.equal(loss.cost.paybackBasisUsed, 'settled');
    assert.equal(loss.cost.paybackDays, null);
  }
  const live = rowFor(-0.20, sample, 'current');
  assert.equal(live.historyMeanAnn, -0.20);
  assert.equal(live.cost.paybackBasisUsed, 'current');
  assert.equal(live.cost.paybackDays, 2.19);
  const sampled = rowFor(null, makeHighStability(0.30));
  assert.equal(sampled.historySource, 'sampled');
  assert.equal(sampled.historyAsOf, sample.latestAt);
  assert.equal(sampled.cost.paybackBasisUsed, 'hist');
  assert.equal(sampled.cost.paybackDays, 2.92);
  const cold = rowFor(null, { ...sample, sufficient: false, grade: 'insufficient' });
  assert.equal(cold.historySource, null);
  assert.equal(cold.historyMeanAnn, null);
  assert.equal(cold.historyAsOf, null);
  assert.equal(cold.cost.paybackBasisUsed, 'current');
  assert.equal(cold.cost.paybackDays, 2.19);
});

test('历史排序、每币最优与回本筛选能用冷启动结算，缺历史排在真实负值后', () => {
  const now = 1_760_000_000_000;
  const legs = [makeLeg('CAP', 'bybit', 0.10), makeLeg('CAP', 'okx', 0.20), makeLeg('CAP', 'binance', 0.60)];
  const { allPairs } = buildAllCandidatePairs(makeSnapshot(now, new Map([['crypto:CAP', legs]])), {
    ...historyOptions,
    window: '3d',
    lookupSettled: (long, short, window) => window === '3d' && long.venue === 'bybit'
      ? { ann: short.venue === 'okx' ? 0.60 : -0.10, asOf: now } : null,
    watchlistMap: new Map([['crypto:CAP\0bybit\0okx', 'w-cap']]),
  });
  const query = { ...DEFAULT_FUNDING_ARB_QUERY, sort: 'histGapDesc', window: '3d' } as const;
  const sorted = filterAndPaginateOpportunities(allPairs, { ...query, viewMode: 'allPairs' }).rows;
  assert.deepEqual(sorted.map(r => r.historyMeanAnn), [0.60, -0.10, null]);
  assert.equal(sorted[0]!.stability, null);
  assert.equal(filterAndPaginateOpportunities(allPairs, query).rows[0]!.watchedId, 'w-cap');
  assert.equal(filterAndPaginateOpportunities(allPairs, { ...query, stability: 'sufficient' }).totalFiltered, 0);
  const fast = filterAndPaginateOpportunities(allPairs, { ...query, viewMode: 'allPairs', sort: 'paybackAsc', maxPaybackDays: 2 });
  assert.deepEqual(fast.rows.map(r => r.watchedId), ['w-cap']);
});

test('换腿提升使用共同口径，只有一组有结算时同用充分样本，否则同用实时', () => {
  const long = makeLeg('CAP', 'bybit', 0.20);
  const short = makeLeg('CAP', 'binance', 0.60);
  const alt = makeLeg('CAP', 'lighter', 0.10);
  const settled: PairSettledLookup = (l, s) => ({
    ann: s === short ? (l === long ? 0.40 : 0.70) : 0.30, asOf: long.fundingAt,
  });
  const sampled: PairStabilityLookup = (_, l, s) =>
    makeHighStability(s === 'binance' ? (l === 'bybit' ? 0.45 : 0.52) : 0.07);
  const compare = (lookupSettled: PairSettledLookup, lookupStability: PairStabilityLookup, paybackBasis: 'hist' | 'current' = 'hist') =>
    evaluateBetterLegRecommendation(long, short, [long, short, alt], {
      ...historyOptions, paybackBasis, lookupSettled, lookupStability,
    });
  const best = compare(settled, sampled);
  assert.equal(best?.liftBasis, 'settled');
  assert.equal(best?.targetMeanDiff, 0.70);
  assert.equal(best?.liftAnn, 0.30);
  assert.equal(best?.switchPaybackDays, 1.46);
  for (const missingLong of [long, alt]) {
    const partial: PairSettledLookup = (l, s, w) => l === missingLong ? null : settled(l, s, w);
    const local = compare(partial, sampled);
    assert.equal(local?.liftBasis, 'hist');
    assert.equal(local?.liftAnn, 0.07);
    const live = compare(partial, () => null);
    assert.equal(live?.liftBasis, 'current');
    assert.equal(live?.liftAnn, 0.10);
  }
  const current = compare(settled, sampled, 'current');
  assert.equal(current?.liftBasis, 'current');
  assert.equal(current?.liftAnn, 0.10);
  assert.equal(current?.switchPaybackDays, 4.38);
  assert.equal(current?.note, null);
  assert.equal(compare(() => ({ ann: 0, asOf: long.fundingAt }), sampled), null);
});

test('机会触发、排序、汇总和重武装同用有效历史，缺历史不视作回落', () => {
  const now = 1_760_000_000_000;
  const states = new Map<string, StoredAlertRuleState>();
  const row = (symbol: string, ann: number | null, local: number | null, net = 0.50) =>
    buildOpportunityRow(makeLeg(symbol, 'bybit', 0), makeLeg(symbol, 'binance', net), 2, {
      ...historyOptions,
      lookupStability: () => local === null ? null : makeHighStability(local),
      lookupSettled: () => ann === null ? null : { ann, asOf: now },
    });
  const evaluate = (...allPairs: FundingArbOpportunityRow[]) => evaluateFundingArbAlerts({
    now, config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppMaxPaybackDays: null },
    allPairs, snapshot: makeSnapshot(now, new Map()), watchlistEvals: [], states, lookupStability: () => null,
  });
  assert.equal(evaluate(row('LOW', 0.20, 0.60), row('FLIP', 0.60, -0.40), row('COLD', 0.60, null)).actions.length, 0);
  const result = evaluate(row('A', 0.50, 0.70), row('B', 0.60, 0.50), row('C', null, 0.40), row('CAP', 0.80, 0.10));
  const [first, second, batch] = result.actions;
  assert.equal(first!.symbol, 'CAP');
  assert.equal(second!.symbol, 'B');
  assert.match(first!.message, /24h 已结算均值 \+80\.0%/);
  assert.match(first!.text, /已结算均值 \+80\.0%/);
  assert.match(JSON.stringify(first!.card), /已结算均值/);
  assert.match(batch!.text, /已结算均值 \+50\.0%/);
  assert.match(batch!.text, /本地采样均值 \+40\.0%/);
  applyUpdates(states, result.stateUpdates);
  assert.equal(evaluate(row('CAP', 0.50, 0.10, 0.10)).stateUpdates.length, 0);
  assert.equal(evaluate(row('CAP', null, null, 0.10)).stateUpdates.length, 0);
  assert.equal(evaluate(row('CAP', 0, 0.50, 0.10)).stateUpdates[0]?.armed, true);
});

test('错时盘口不触发稳定机会，不恢复同向或反向机会的武装', () => {
  const now = 1_760_000_000_000;
  const states = new Map<string, StoredAlertRuleState>();
  const evaluate = (gap: number, skew: number, reversed = false, age = 0) => {
    const l = makeLeg('CAP', reversed ? 'binance' : 'bybit', 0, { bidAskAt: now - age });
    const s = makeLeg('CAP', reversed ? 'bybit' : 'binance', gap, { bidAskAt: now - age - skew });
    const lookupStability = () => makeHighStability(gap);
    const row = buildOpportunityRow(l, s, 2, { ...historyOptions, lookupStability });
    assert.ok(row.cost.complete);
    return evaluateFundingArbAlerts({
      now, config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true }, states,
      snapshot: makeSnapshot(now, new Map([[l.assetKey, [l, s]]])), allPairs: [row], watchlistEvals: [], lookupStability,
    });
  };
  assert.deepEqual(evaluate(0.6, 15_000), { actions: [], stateUpdates: [] });
  const hit = evaluate(0.6, 5000);
  assert.equal(hit.actions.length, 1);
  applyUpdates(states, hit.stateUpdates);
  assert.equal(evaluate(0.1, 5001).stateUpdates.length, 0);
  assert.equal(evaluate(0.1, 0, false, 60_001).stateUpdates.length, 0);
  assert.equal(evaluate(0.1, 15_000, true).stateUpdates.length, 0);
  assert.equal(evaluate(0.1, 0, true).stateUpdates[0]?.armed, true);
});

test('换腿触发和重武装同时核对原组合、目标组合及两组之间的盘口时差', () => {
  const now = 1_760_000_000_000;
  const states = new Map<string, StoredAlertRuleState>();
  const config = {
    ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: false,
    watchGapNarrowEnabled: false, watchFlipEnabled: false, watchSpreadEnabled: false,
  };
  const evaluate = (lift: number, targetAge: number, currentSkew = 0) => {
    const l = makeLeg('CAP', 'bybit', 0.1, { bidAskAt: now });
    const s = makeLeg('CAP', 'binance', 0.4, { bidAskAt: now - currentSkew });
    const altL = makeLeg('CAP', 'okx', 0.1 - lift / 2, { bidAskAt: now - targetAge });
    const altS = makeLeg('CAP', 'gate', 0.4 + lift / 2, { bidAskAt: now - targetAge });
    const lookupStability: PairStabilityLookup = (_, a, b) =>
      a === altL.venue && b === altS.venue ? makeHighStability(0.3 + lift) : null;
    return evaluateFundingArbAlerts({
      now, config, states, snapshot: makeSnapshot(now, new Map([[l.assetKey, [l, s, altL, altS]]])),
      allPairs: [], lookupStability, watchlistEvals: [{
        status: 'ok', statusNote: null, betterLeg: null, opportunity: buildOpportunityRow(l, s, 4, historyOptions),
        record: {
          id: 'book', assetKey: l.assetKey, symbol: l.symbol, category: l.category, longVenue: l.venue, shortVenue: s.venue,
          note: '', alertEnabled: true, minGapAnnPct: null, openSpreadTargetBps: null, closeSpreadTargetBps: null,
          createdAt: now, updatedAt: now,
        },
      }],
    });
  };
  assert.equal(evaluate(0.6, 15_000).actions.length, 0);
  assert.equal(evaluate(0.6, 0, 15_000).actions.length, 0);
  const hit = evaluate(0.6, 5000);
  assert.equal(hit.actions[0]?.kind, 'watch_better_leg');
  applyUpdates(states, hit.stateUpdates);
  assert.equal(evaluate(0.04, 15_000).stateUpdates.length, 0);
  assert.equal(evaluate(0.04, 0, 15_000).stateUpdates.length, 0);
  assert.equal(evaluate(0.04, 0).stateUpdates[0]?.armed, true);
});

test('全市场新稳定机会：80% 迟滞重武装、L228 休市/过期不触发不重武装、单轮超 3 张自动合并', () => {
  const t0 = 1_760_000_000_000;
  const config: FundingArbAlertConfig = {
    ...DEFAULT_FUNDING_ARB_ALERT_CONFIG,
    enabled: true,
    oppEnabled: true,
    oppMinGrade: 'high',
    oppMinGapAnnPct: 30,
    oppMaxPaybackDays: 5,
    oppCooldownMinutes: 60,
  };
  const states = new Map<string, StoredAlertRuleState>();

  const buildRow = (sym: string, annGap: number, closed = false, minutes = 0): FundingArbOpportunityRow => {
    const at = t0 + minutes * 60_000;
    const times = { bidAskAt: at - 1000, fundingAt: at - 1000, nextFundingAt: at + 3_600_000 };
    const l = makeLeg(sym, 'bybit', 0.10, { ...times, marketStatus: closed ? 'closed' : 'open' });
    const s = makeLeg(sym, 'binance', 0.10 + annGap, times);
    return buildOpportunityRow(l, s, 2, {
      window: '24h', execMode: 'taker', varTier: '1k', paybackBasis: 'hist',
      lookupStability: () => makeHighStability(annGap), watchedId: null,
    });
  };

  // 1) 首轮 CAP +50% 触发，武装解除
  const cap50 = buildRow('CAP', 0.50);
  const res1 = evaluateFundingArbAlerts({
    now: t0,
    config,
    snapshot: makeSnapshot(t0, new Map([['crypto:CAP', [makeLeg('CAP', 'bybit', 0.10), makeLeg('CAP', 'binance', 0.60)]]])),
    allPairs: [cap50],
    watchlistEvals: [],
    states,
    lookupStability: () => cap50.stability,
  });
  assert.equal(res1.actions.length, 1);
  assert.equal(res1.actions[0]!.kind, 'new_stable_opportunity');
  assertPurePlainTextCard(res1.actions[0]!.card);
  applyUpdates(states, res1.stateUpdates);

  // 2) 回落到 26%（高于 30%*0.8=24% 重武装线）且已过冷却 -> 不重武装，再次冲高到 50% 不重复发
  const cap26 = buildRow('CAP', 0.26, false, 90);
  const res2 = evaluateFundingArbAlerts({
    now: t0 + 90 * 60_000,
    config,
    snapshot: makeSnapshot(t0 + 90 * 60_000, new Map([['crypto:CAP', []]])),
    allPairs: [cap26],
    watchlistEvals: [],
    states,
    lookupStability: () => cap26.stability,
  });
  assert.equal(res2.actions.length, 0);
  applyUpdates(states, res2.stateUpdates);

  const res3 = evaluateFundingArbAlerts({
    now: t0 + 100 * 60_000,
    config,
    snapshot: makeSnapshot(t0 + 100 * 60_000, new Map([['crypto:CAP', []]])),
    allPairs: [buildRow('CAP', 0.50, false, 100)],
    watchlistEvals: [],
    states,
    lookupStability: () => cap50.stability,
  });
  assert.equal(res3.actions.length, 0, '未跌破 80% 重武装线时不应重复触发');

  // 3) 休市标的即使低费差也不重武装（L228）
  const capClosed = buildRow('CAP', 0.05, true, 110);
  const resClosed = evaluateFundingArbAlerts({
    now: t0 + 110 * 60_000,
    config,
    snapshot: makeSnapshot(t0 + 110 * 60_000, new Map([['crypto:CAP', []]])),
    allPairs: [capClosed],
    watchlistEvals: [],
    states,
    lookupStability: () => capClosed.stability,
  });
  assert.equal(resClosed.stateUpdates.length, 0, '休市期间既不触发也不重武装');

  // 4) 正常在线跌破 24%（如 20%）-> 重武装，随后再次站上 50% 触发
  const cap20 = buildRow('CAP', 0.20, false, 120);
  const resRearm = evaluateFundingArbAlerts({
    now: t0 + 120 * 60_000,
    config,
    snapshot: makeSnapshot(t0 + 120 * 60_000, new Map([['crypto:CAP', []]])),
    allPairs: [cap20],
    watchlistEvals: [],
    states,
    lookupStability: () => cap20.stability,
  });
  applyUpdates(states, resRearm.stateUpdates);

  const res4 = evaluateFundingArbAlerts({
    now: t0 + 130 * 60_000,
    config,
    snapshot: makeSnapshot(t0 + 130 * 60_000, new Map([['crypto:CAP', []]])),
    allPairs: [buildRow('CAP', 0.50, false, 130)],
    watchlistEvals: [],
    states,
    lookupStability: () => cap50.stability,
  });
  assert.equal(res4.actions.length, 1, '跌破 80% 重武装且过冷却后应重新触发');

  // 5) 单轮 5 个新机会 -> 自动收口为 <= MAX_OPP_CARDS_PER_CYCLE (3 张卡，第 3 张为合并摘要)
  const freshStates = new Map<string, StoredAlertRuleState>();
  const burstRows = ['A1', 'A2', 'A3', 'A4', 'A5'].map((sym, idx) => buildRow(sym, 0.70 - idx * 0.05));
  const resBurst = evaluateFundingArbAlerts({
    now: t0,
    config,
    snapshot: makeSnapshot(t0, new Map()),
    allPairs: burstRows,
    watchlistEvals: [],
    states: freshStates,
    lookupStability: () => makeHighStability(0.60),
  });
  assert.equal(resBurst.actions.length, MAX_OPP_CARDS_PER_CYCLE);
  for (const a of resBurst.actions) assertPurePlainTextCard(a.card);
});

test('自选 4 类规则：费差收窄 +5pp 重武装、方向反转连续 2 轮确认、更优腿与开平盘口 5bp 重武装', () => {
  const t0 = 1_760_000_000_000;
  const config: FundingArbAlertConfig = {
    ...DEFAULT_FUNDING_ARB_ALERT_CONFIG,
    enabled: true,
    oppEnabled: false,
    watchGapNarrowEnabled: true,
    watchGapNarrowPct: 15,
    watchFlipEnabled: true,
    watchBetterLegEnabled: true,
    watchBetterLegDeltaPct: 20,
    watchBetterLegMaxPaybackDays: 2,
    watchSpreadEnabled: true,
    watchCooldownMinutes: 30,
  };
  const states = new Map<string, StoredAlertRuleState>();

  const makeWatchEval = (params: {
    longAnn: number;
    shortAnn: number;
    longAsk: number;
    shortBid: number;
    longBid?: number;
    shortAsk?: number;
    extraLegAnn?: number;
  }): { evalView: WatchlistPairEvalView; assetLegs: FundingArbVenueLeg[] } => {
    const l = makeLeg('CAP', 'bybit', params.longAnn, {
      bid: params.longBid ?? params.longAsk - 0.0002,
      ask: params.longAsk,
      mark: params.longAsk,
    });
    const s = makeLeg('CAP', 'binance', params.shortAnn, {
      bid: params.shortBid,
      ask: params.shortAsk ?? params.shortBid + 0.0002,
      mark: params.shortBid,
    });
    const opp = buildOpportunityRow(l, s, 3, {
      window: '24h', execMode: 'taker', varTier: '1k', paybackBasis: 'current', watchedId: 'w-cap',
    });
    const legs = [l, s];
    if (params.extraLegAnn !== undefined) {
      legs.push(makeLeg('CAP', 'lighter', params.extraLegAnn, { takerFeeBps: 2, spreadBps: 3 }));
    }
    return {
      assetLegs: legs,
      evalView: {
        record: {
          id: 'w-cap',
          assetKey: 'crypto:CAP',
          symbol: 'CAP',
          category: 'crypto',
          longVenue: 'bybit',
          shortVenue: 'binance',
          note: '',
          alertEnabled: true,
          minGapAnnPct: 20, // 单条覆盖为 20%
          openSpreadTargetBps: 15,
          closeSpreadTargetBps: 10,
          createdAt: t0 - 10_000,
          updatedAt: t0 - 10_000,
        },
        status: 'ok',
        statusNote: null,
        opportunity: opp,
        betterLeg: null,
      },
    };
  };

  // 1) 首轮：净费差 -5%（低于 20% 收窄线，且 <= -2% 第 1 轮反转）、开仓盘口 +20 bp（>= 15 bp）
  //    另有 lighter -30% 更优腿（提升 +45% 远超 20%）
  const round1 = makeWatchEval({
    longAnn: 0.15,
    shortAnn: 0.10, // net = -5%
    longBid: 0.9998,
    longAsk: 1.0000,
    shortBid: 1.0020, // open = (1.0020 - 1.0000) / 1.001 ≈ +20 bp
    shortAsk: 1.0022,
    extraLegAnn: -0.30,
  });
  const out1 = evaluateFundingArbAlerts({
    now: t0,
    config,
    snapshot: makeSnapshot(t0, new Map([['crypto:CAP', round1.assetLegs]])),
    allPairs: [],
    watchlistEvals: [round1.evalView],
    states,
    lookupStability: (_a, lv) => (lv === 'lighter' ? makeHighStability(0.40) : null),
  });
  const kinds1 = new Set(out1.actions.map(a => a.kind));
  assert.ok(kinds1.has('watch_gap_narrow'), '低于自选 20% 触发收窄');
  assert.ok(kinds1.has('watch_open_spread'), '开仓盘口 >= 15bp 触发');
  assert.ok(kinds1.has('watch_better_leg'), '更优腿提升达标触发');
  assert.equal(kinds1.has('watch_direction_flip'), false, '方向反转第 1 轮不得误报，需连续 2 轮确认');
  applyUpdates(states, out1.stateUpdates);

  // 2) 第 2 轮：仍是 -5%（连续第 2 轮确认触发反转）且盘口切换到平仓有利 +15 bp（>= 10 bp）
  const round2 = makeWatchEval({
    longAnn: 0.15,
    shortAnn: 0.10, // net = -5%
    longBid: 1.0020, // close = (1.0020 - 1.0005) / 1.00125 ≈ +15 bp
    longAsk: 1.0022,
    shortBid: 1.0003,
    shortAsk: 1.0005,
  });
  const out2 = evaluateFundingArbAlerts({
    now: t0 + 60_000,
    config,
    snapshot: makeSnapshot(t0 + 60_000, new Map([['crypto:CAP', round2.assetLegs]])),
    allPairs: [],
    watchlistEvals: [round2.evalView],
    states,
    lookupStability: () => null,
  });
  assert.ok(out2.actions.some(a => a.kind === 'watch_direction_flip'), '连续第 2 轮 <= -2% 确认触发方向反转');
  assert.ok(out2.actions.some(a => a.kind === 'watch_close_spread'), '平仓盘口 >= 10bp 触发');
  for (const a of out2.actions) assertPurePlainTextCard(a.card);
  applyUpdates(states, out2.stateUpdates);

  // 3) 恢复到 +26%（>= 20% + 5pp 重武装收窄，且 >= +2% 重武装反转），开平盘口均回落至重武装线以下
  const round3 = makeWatchEval({
    longAnn: 0.10,
    shortAnn: 0.36,
    longBid: 0.9998,
    longAsk: 1.0000,
    shortBid: 1.0005, // open ≈ +5 bp <= 10bp 重武装
    shortAsk: 1.0007, // close ≈ -9 bp <= 5bp 重武装
  });
  const out3 = evaluateFundingArbAlerts({
    now: t0 + 40 * 60_000,
    config,
    snapshot: makeSnapshot(t0 + 40 * 60_000, new Map([['crypto:CAP', round3.assetLegs]])),
    allPairs: [],
    watchlistEvals: [round3.evalView],
    states,
    lookupStability: () => null,
  });
  assert.equal(out3.actions.length, 0);
  applyUpdates(states, out3.stateUpdates);
  assert.equal(states.get('watch:narrow:w-cap')?.armed, true);
  assert.equal(states.get('watch:flip:w-cap')?.armed, true);
  assert.equal(states.get('watch:open:w-cap')?.armed, true);
  assert.equal(states.get('watch:close:w-cap')?.armed, true);

  // 4) 仅结算提升达标，原组合与目标组合丢失共同历史后不得按实时回落重武装。
  const watch = makeWatchEval({ longAnn: 0.20, shortAnn: 0.30, longAsk: 1, shortBid: 1, extraLegAnn: 0.15 });
  const betterStates = new Map<string, StoredAlertRuleState>();
  const evaluateWatch = (ann: number | null, now = t0) => {
    const [long, short] = watch.assetLegs;
    const lookupSettled: PairSettledLookup = (l, s) => ann === null ? null
      : { ann: s === short ? (l === long ? 0.40 : ann) : ann - 0.40, asOf: t0 };
    const lookupStability: PairStabilityLookup = (_, l) => l === 'lighter' ? makeHighStability(0.15) : null;
    const opportunity = buildOpportunityRow(long!, short!, 3, { ...historyOptions, lookupSettled, lookupStability });
    return evaluateFundingArbAlerts({
      now, config, snapshot: makeSnapshot(now, new Map([['crypto:CAP', watch.assetLegs]])),
      allPairs: [], watchlistEvals: [{ ...watch.evalView, opportunity }], states: betterStates, lookupSettled, lookupStability,
    });
  };
  const triggered = evaluateWatch(0.70);
  assert.match(triggered.actions.find(a => a.kind === 'watch_gap_narrow')!.text, /已结算均值 \+40\.0%/);
  assert.match(triggered.actions.find(a => a.kind === 'watch_better_leg')!.text, /已结算均值，净年化提升 \+30\.0%/);
  applyUpdates(betterStates, triggered.stateUpdates);
  assert.equal(evaluateWatch(null).stateUpdates.find(u => u.ruleKey === 'watch:better:w-cap'), undefined);
  // 实时方向变化使上次目标退出候选，但同一窗口的结算提升仍为 30%，不能按零提升重武装。
  watch.assetLegs[2]!.annualized = 0.31;
  assert.equal(evaluateWatch(0.70).stateUpdates.find(u => u.ruleKey === 'watch:better:w-cap'), undefined);
  watch.assetLegs[2]!.annualized = 0.15;
  const afterCooldown = t0 + (config.watchBetterLegCooldownMinutes + 1) * 60_000;
  assert.ok(!evaluateWatch(0.70, afterCooldown).actions.some(a => a.kind === 'watch_better_leg'));
  assert.equal(evaluateWatch(0.45).stateUpdates.find(u => u.ruleKey === 'watch:better:w-cap')?.armed, true);
});

test('告警持久化、乐观锁 409、重启不重发与测试卡片 60s 冷却', async t => {
  const dir = makeTempDir();
  let feed1Ref: { close(): void } | null = null;
  let feed2Ref: { close(): void } | null = null;
  t.after(() => {
    feed1Ref?.close();
    feed2Ref?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  const b0 = fundingArbBucketFloor(clock);

  // 覆盖完整 24h，合约身份与下方公开报价一致，重启后可以继续使用这段样本。
  const seed = openFundingArbStore({ dir, now: () => clock, asyncHydrate: false, log: () => {} });
  const bybit = legIdentity(makeLeg('CAP', 'bybit', 0.10));
  const binance = legIdentity(makeLeg('CAP', 'binance', 0.80));
  for (let i = 96; i >= 0; i--) {
    seed.recordBuckets([
      { assetKey: 'crypto:CAP', venue: 'bybit', identity: bybit, annRate: 0.10, rate: 0.10 / 1095, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
      { assetKey: 'crypto:CAP', venue: 'binance', identity: binance, annRate: 0.80, rate: 0.80 / 1095, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    ], b0 - i * FUNDING_ARB_STEP_MS);
  }
  seed.close();

  const notified: { text: string; card?: FeishuCard }[] = [];
  const testCards: { text: string; card?: FeishuCard }[] = [];
  const quotes = (): FundingArbRawPerpetualQuote[] => [
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.10 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.00055, takerFeeAt: clock - 1_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.80 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
  ];
  const perp: FundingArbPerpetualReader = { running: () => true, liveQuotes: quotes };

  const feed1 = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    perpetual: () => perp,
    enableExternalFallback: false,
    alertRobotName: '测试机器人',
    alertNotify: (text, card) => { notified.push({ text, card }); return true; },
    alertSendTest: async (text, card) => { testCards.push({ text, card }); },
    log: () => {},
  });
  feed1Ref = feed1;

  // 1) 乐观锁：初始 revision = 0，成功保存升到 1；再次用 expectedRevision = 0 应抛 409 stale_revision
  const v0 = feed1.alertsView();
  assert.equal(v0.revision, 0);
  const v1 = feed1.saveAlerts({
    expectedRevision: 0,
    config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: true, oppMinGapAnnPct: 30 },
  });
  assert.equal(v1.revision, 1);
  assert.throws(
    () => feed1.saveAlerts({
      expectedRevision: 0,
      config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: false },
    }),
    (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'stale_revision',
  );

  // 2) 测试卡片 + 60s 冷却
  const t1 = await feed1.testAlert();
  assert.equal(t1.ok, true);
  assert.equal(testCards.length, 1);
  assertPurePlainTextCard(testCards[0]!.card!);
  clock += 10_000;
  await assert.rejects(
    () => feed1.testAlert(),
    (err: unknown) => (err as { status?: number; code?: string }).status === 429 && (err as { code?: string }).code === 'cooldown',
  );

  // 3) 首轮采样触发 1 条新机会告警并落库
  await feed1.sampleOnce();
  assert.equal(notified.length, 1);
  assert.equal(feed1.alertsView().history.length, 1);
  feed1.close();
  feed1Ref = null;

  // 4) 重启后继续采样：因 alert_state 已持久化，绝不重复推送同一机会
  clock += 60_000;
  const feed2 = createFundingArbFeed({
    dir,
    now: () => clock,
    asyncHydrate: false,
    perpetual: () => perp,
    enableExternalFallback: false,
    alertRobotName: '测试机器人',
    alertNotify: (text, card) => { notified.push({ text, card }); return true; },
    log: () => {},
  });
  feed2Ref = feed2;
  await feed2.sampleOnce();
  assert.equal(notified.length, 1, '重启恢复 alert_state 后不应重复推送同一机会');
});

test('冷启动已结算稳定度可触发新机会与更优腿告警，且换腿提升严禁混用已结算与本地均值（L230）', () => {
  const t0 = Date.UTC(2026, 11, 15, 12, 0, 0);
  const config: FundingArbAlertConfig = {
    ...DEFAULT_FUNDING_ARB_ALERT_CONFIG,
    enabled: true,
    oppEnabled: true,
    oppMinGrade: 'high',
    oppMinGapAnnPct: 30,
    oppMaxPaybackDays: 3,
    watchBetterLegEnabled: true,
    watchBetterLegDeltaPct: 20,
    watchBetterLegMaxPaybackDays: 3,
  };
  const settledHigh = (meanDiff: number): FundingArbPairStability => ({
    ...makeHighStability(meanDiff),
    source: 'settled',
    stepHours: 8,
    samples: 3,
    spanHours: 24,
  });

  // 1) 无任何本地 15m 桶，仅靠已结算稳定度触发全市场新机会告警，卡片文案显示“已结算”而非“本地采样”
  const fresh = { bidAskAt: t0 - 1000, fundingAt: t0 - 1000, nextFundingAt: t0 + 3_600_000 };
  const long = makeLeg('CAP', 'bybit', 0.10, fresh);
  const short = makeLeg('CAP', 'binance', 0.70, fresh);
  const altLong = makeLeg('CAP', 'lighter', -0.20, fresh);
  const lookupSettled: PairSettledLookup = (l, s) => {
    if (l.venue === 'bybit' && s.venue === 'binance') return { ann: 0.60, asOf: t0, stability: settledHigh(0.60) };
    if (l.venue === 'lighter' && s.venue === 'binance') return { ann: 0.90, asOf: t0, stability: settledHigh(0.90) };
    return null;
  };
  const oppRow = buildOpportunityRow(long, short, 3, {
    ...historyOptions,
    lookupStability: () => null,
    lookupSettled,
  });
  assert.equal(oppRow.stability?.source, 'settled');
  assert.equal(oppRow.stability?.grade, 'high');

  const watchRecord: WatchlistPairRecord = {
    id: 'w-cold',
    assetKey: 'crypto:CAP',
    symbol: 'CAP',
    category: 'crypto',
    longVenue: 'bybit',
    shortVenue: 'binance',
    note: '',
    alertEnabled: true,
    minGapAnnPct: 20,
    openSpreadTargetBps: null,
    closeSpreadTargetBps: null,
    createdAt: t0 - 3_600_000,
    updatedAt: t0 - 3_600_000,
  };
  const out = evaluateFundingArbAlerts({
    now: t0,
    config,
    snapshot: makeSnapshot(t0, new Map([['crypto:CAP', [long, short, altLong]]])),
    allPairs: [oppRow],
    watchlistEvals: [{ record: watchRecord, status: 'ok', statusNote: null, opportunity: oppRow, betterLeg: null }],
    states: new Map(),
    lookupStability: () => null,
    lookupSettled,
  });

  const oppAction = out.actions.find(a => a.kind === 'new_stable_opportunity');
  assert.ok(oppAction, '冷启动已结算高稳定机会应触发告警');
  assert.match(oppAction.text, /已结算高稳/);
  assert.doesNotMatch(oppAction.text, /本地采样/);
  assert.match(JSON.stringify(oppAction.card), /已结算稳定度/);
  assertPurePlainTextCard(oppAction.card);

  const betterAction = out.actions.find(a => a.kind === 'watch_better_leg');
  assert.ok(betterAction, '冷启动目标腿已结算高稳定应触发更优腿告警');
  assert.match(betterAction.text, /已结算稳定度 高稳/);
  assert.doesNotMatch(betterAction.text, /本地采样稳定度/);
  assertPurePlainTextCard(betterAction.card);

  // 2) L230 严格同源守卫：原组合仅有本地采样均值（无结算），替代组合仅有已结算稳定度（无本地采样）
  //    严禁拼凑成 hist 提升，必须退回实时口径比较，且保留目标腿已结算稳定度等级。
  const curLocalOnly = makeLeg('SOL', 'variational', 0.10);
  const curShort = makeLeg('SOL', 'binance', 0.40); // 实时净年化 +30%
  const targetLong = makeLeg('SOL', 'bybit', -0.05); // 替代实时净年化 +45%（实时提升 +15%）
  const rec = evaluateBetterLegRecommendation(curLocalOnly, curShort, [curLocalOnly, curShort, targetLong], {
    window: '24h',
    execMode: 'taker',
    varTier: '1k',
    paybackBasis: 'hist',
    lookupStability: (_ak, lv, sv) => (lv === 'variational' && sv === 'binance' ? makeHighStability(0.20) : null),
    lookupSettled: (l, s) => (l.venue === 'bybit' && s.venue === 'binance'
      ? { ann: 0.80, asOf: t0, stability: settledHigh(0.80) }
      : null),
    minLiftAnn: 0.05,
  });
  assert.ok(rec);
  assert.equal(rec.liftBasis, 'current', '不得用目标腿已结算均值减原组合本地采样均值');
  assert.equal(rec.liftAnn, 0.15);
  assert.equal(rec.targetGrade, 'high');
  assert.equal(rec.targetStabilitySource, 'settled');
});
