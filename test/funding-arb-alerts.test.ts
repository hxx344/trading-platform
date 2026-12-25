// 跨所资金费套利监控（fundingArb）飞书 Card 2.0 告警状态机单测（L228 迟滞防抖、3 卡合并、乐观锁、16 KiB 红线）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  DEFAULT_FUNDING_ARB_ALERT_CONFIG,
  MAX_OPP_CARDS_PER_CYCLE,
  evaluateFundingArbAlerts,
  type FundingArbAlertConfig,
} from '../src/funding-arb/alerts.ts';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import type { FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { FUNDING_ARB_DB_FILE, openFundingArbStore, type StoredAlertRuleState } from '../src/funding-arb/store.ts';
import { legIdentity } from '../src/funding-arb/tracking.ts';
import { createNotifier, MONITOR_OUTBOX_FILE } from '../src/service/feishu.ts';
import { fundingArbCategory } from '../src/service/feishu-alerts.ts';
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

test('自选 4 类规则：收窄与反转持续 3 分钟确认、+5pp / +2% 重武装、更优腿与开平盘口 5bp 重武装', () => {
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
  assert.equal(kinds1.has('watch_gap_narrow'), false, '收窄首次观测只开始计时');
  assert.ok(kinds1.has('watch_open_spread'), '开仓盘口 >= 15bp 触发');
  assert.ok(kinds1.has('watch_better_leg'), '更优腿提升达标触发');
  assert.equal(kinds1.has('watch_direction_flip'), false, '方向反转首次观测不得误报');
  for (const a of out1.actions) assert.equal(a.ruleKeys.length, 1);
  applyUpdates(states, out1.stateUpdates);
  assert.equal(states.get('watch:narrow:w-cap')?.armed, true);

  // 1b) 90 秒后仍低于阈值，但未满 3 分钟，继续计时（相隔不超过 90 秒才算连续）。
  const confirm = (at: number) => evaluateFundingArbAlerts({
    now: at, config, snapshot: makeSnapshot(at, new Map([['crypto:CAP', round1.assetLegs]])),
    allPairs: [], watchlistEvals: [round1.evalView], states, lookupStability: () => null,
  });
  const early = confirm(t0 + 90_000);
  assert.equal(early.actions.some(a => a.kind === 'watch_gap_narrow' || a.kind === 'watch_direction_flip'), false);
  applyUpdates(states, early.stateUpdates);
  // 1c) 满 3 分钟，收窄与反转同时确认触发。
  const late = confirm(t0 + 180_000);
  assert.match(late.actions.find(a => a.kind === 'watch_gap_narrow')!.message, /已持续 3 分钟/);
  assert.match(late.actions.find(a => a.kind === 'watch_direction_flip')!.message, /已持续 3 分钟反向倒挂/);
  applyUpdates(states, late.stateUpdates);

  // 2) 盘口切换到平仓有利 +15 bp（>= 10 bp）
  const round2 = makeWatchEval({
    longAnn: 0.15,
    shortAnn: 0.10, // net = -5%
    longBid: 1.0020, // close = (1.0020 - 1.0005) / 1.00125 ≈ +15 bp
    longAsk: 1.0022,
    shortBid: 1.0003,
    shortAsk: 1.0005,
  });
  const out2 = evaluateFundingArbAlerts({
    now: t0 + 240_000,
    config,
    snapshot: makeSnapshot(t0 + 240_000, new Map([['crypto:CAP', round2.assetLegs]])),
    allPairs: [],
    watchlistEvals: [round2.evalView],
    states,
    lookupStability: () => null,
  });
  assert.equal(out2.actions.some(a => a.kind === 'watch_direction_flip'), false, '已触发的反转不重复');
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
  betterStates.set('watch:narrow:w-cap', {
    ruleKey: 'watch:narrow:w-cap', armed: true, lastTriggeredAt: null, lastValue: 0.10,
    meta: JSON.stringify({ count: 1, since: t0 - 180_000, lastAt: t0 - 60_000 }), updatedAt: t0 - 60_000,
  });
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
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.10 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.00055, takerFeeAt: clock - 1_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.80 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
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

test('收窄与反转确认：断档超过 90 秒从头计时，同一快照不重复计数，兼容旧版 flipCount', () => {
  const t0 = 1_760_000_000_000;
  const config: FundingArbAlertConfig = {
    ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: false,
    watchGapNarrowEnabled: false, watchFlipEnabled: true, watchBetterLegEnabled: false, watchSpreadEnabled: false,
  };
  const l = makeLeg('CAP', 'bybit', 0.15);
  const s = makeLeg('CAP', 'binance', 0.10);
  const record: WatchlistPairRecord = {
    id: 'w', assetKey: l.assetKey, symbol: 'CAP', category: 'crypto', longVenue: 'bybit', shortVenue: 'binance',
    note: '', alertEnabled: true, minGapAnnPct: null, openSpreadTargetBps: null, closeSpreadTargetBps: null,
    createdAt: t0, updatedAt: t0,
  };
  const evalView: WatchlistPairEvalView = {
    record, status: 'ok', statusNote: null, betterLeg: null, opportunity: buildOpportunityRow(l, s, 2, historyOptions),
  };
  const states = new Map<string, StoredAlertRuleState>();
  const run = (now: number) => {
    const out = evaluateFundingArbAlerts({
      now, config, scope: 'watch', snapshot: makeSnapshot(now, new Map([[l.assetKey, [l, s]]])),
      allPairs: [], watchlistEvals: [evalView], states, lookupStability: () => null,
    });
    applyUpdates(states, out.stateUpdates);
    return out.actions.filter(a => a.kind === 'watch_direction_flip');
  };
  assert.equal(run(t0).length, 0);
  assert.equal(run(t0).length, 0, '同一时刻重复评估');
  assert.equal(JSON.parse(states.get('watch:flip:w')!.meta!).flipCount, 1, '旧版本仍能读到计数');
  // 断档 2 分钟后从头计时，再满 3 分钟才触发。
  assert.equal(run(t0 + 120_000).length, 0);
  assert.equal(run(t0 + 180_000).length, 0);
  assert.equal(run(t0 + 240_000).length, 0);
  assert.equal(run(t0 + 300_000).length, 1);
  assert.equal(states.get('watch:flip:w')?.armed, false);
  assert.equal(states.get('watch:flip:w')?.meta, null);

  // 旧版本写下的 flipCount（无起点）不能直接凑满确认。
  const legacy = new Map<string, StoredAlertRuleState>([['watch:flip:w', {
    ruleKey: 'watch:flip:w', armed: true, lastTriggeredAt: null, lastValue: -0.05, meta: JSON.stringify({ flipCount: 1 }), updatedAt: t0,
  }]]);
  const legacyOut = evaluateFundingArbAlerts({
    now: t0 + 60_000, config, snapshot: makeSnapshot(t0, new Map([[l.assetKey, [l, s]]])),
    allPairs: [], watchlistEvals: [evalView], states: legacy, lookupStability: () => null,
  });
  assert.equal(legacyOut.actions.length, 0);
  assert.equal(JSON.parse(legacyOut.stateUpdates[0]!.meta!).since, t0 + 60_000);

  // 回到 -2% 与 +2% 之间：武装中的计时清零。
  states.clear();
  run(t0);
  const neutral: WatchlistPairEvalView = {
    ...evalView, opportunity: buildOpportunityRow(l, makeLeg('CAP', 'binance', 0.15), 2, historyOptions),
  };
  const out = evaluateFundingArbAlerts({
    now: t0 + 30_000, config, snapshot: makeSnapshot(t0, new Map()), allPairs: [], watchlistEvals: [neutral], states, lookupStability: () => null,
  });
  assert.equal(out.stateUpdates[0]?.meta, null);
  assert.equal(out.stateUpdates[0]?.armed, true);
});

test('全市场机会须默认情景扣费净收益为正、身份已核实，仅评估自选时跳过全市场规则', () => {
  const now = 1_760_000_000_000;
  const config: FundingArbAlertConfig = { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: true, oppMaxPaybackDays: null, oppMinGapAnnPct: 30 };
  const build = (gap: number, overrides: Partial<FundingArbVenueLeg> = {}, scenario = {}) => buildOpportunityRow(
    makeLeg('CAP', 'bybit', 0.10, overrides), makeLeg('CAP', 'binance', 0.10 + gap, overrides), 2,
    { ...historyOptions, lookupStability: () => makeHighStability(gap), ...scenario },
  );
  const evaluate = (row: FundingArbOpportunityRow, scope?: 'all' | 'watch') => evaluateFundingArbAlerts({
    now, config, scope, snapshot: makeSnapshot(now, new Map()), allPairs: [row], watchlistEvals: [],
    states: new Map(), lookupStability: () => row.stability,
  });
  const good = build(0.60);
  assert.ok(good.economics.netUsd! > 0);
  const hit = evaluate(good);
  assert.equal(hit.actions.length, 1);
  assert.deepEqual(hit.actions[0]!.ruleKeys, ['opp:crypto:CAP:bybit:binance']);
  assert.match(hit.actions[0]!.text, /扣费净收益约/);
  assert.equal(evaluate(good, 'watch').actions.length, 0);
  // 往返成本吃掉 72 小时资金费：年化达标也不推送。
  const costly = build(0.35, { takerFeeBps: 60 });
  assert.ok(costly.netAnn >= 0.30 && costly.economics.netUsd! <= 0);
  assert.equal(evaluate(costly).actions.length, 0);
  // 合约身份明确未核实。
  assert.equal(evaluate(build(0.60, { historyIdentity: null })).actions.length, 0);
  // 非默认情景测出的净额不作门槛依据。
  assert.equal(evaluate(build(0.60, {}, { notional: 5000 })).actions.length, 0);
});

test('合并摘要带上全部被合并组合的规则键', () => {
  const now = 1_760_000_000_000;
  const rows = ['A1', 'A2', 'A3', 'A4', 'A5'].map((sym, i) => buildOpportunityRow(
    makeLeg(sym, 'bybit', 0.10), makeLeg(sym, 'binance', 0.80 - i * 0.05), 2,
    { ...historyOptions, lookupStability: () => makeHighStability(0.70) },
  ));
  const out = evaluateFundingArbAlerts({
    now, config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppMaxPaybackDays: null },
    snapshot: makeSnapshot(now, new Map()), allPairs: rows, watchlistEvals: [], states: new Map(), lookupStability: () => null,
  });
  assert.equal(out.actions.length, MAX_OPP_CARDS_PER_CYCLE);
  assert.equal(out.actions.at(-1)!.ruleKeys.length, 5 - (MAX_OPP_CARDS_PER_CYCLE - 1));
  assert.equal(new Set(out.actions.flatMap(a => a.ruleKeys)).size, 5);
});

test('飞书未受理的告警保持武装并在下一轮重发，失败日志限频；删除自选同时清掉其告警状态', async t => {
  const dir = makeTempDir();
  let feedRef: { close(): void } | null = null;
  t.after(() => { feedRef?.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  const b0 = fundingArbBucketFloor(clock);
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
  const quotes = (): FundingArbRawPerpetualQuote[] => [
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.10 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.00055, takerFeeAt: clock - 1_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.80 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
  ];
  let accept = false;
  let attempts = 0;
  const feed = createFundingArbFeed({
    dir, now: () => clock, asyncHydrate: false, perpetual: () => ({ running: () => true, liveQuotes: quotes }),
    enableExternalFallback: false, alertRobotName: '测试机器人',
    alertNotify: () => { attempts++; return accept; },
    log: () => {},
  });
  feedRef = feed;
  feed.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: true, oppMinGapAnnPct: 30 } });

  await feed.sampleOnce();
  assert.equal(attempts, 1);
  assert.equal(feed.alertsView().history[0]?.delivered, 'failed');
  clock += 60_000;
  await feed.sampleOnce();
  assert.equal(attempts, 2, '未受理时保持武装，下一轮重发');
  assert.equal(feed.alertsView().history.length, 1, '10 分钟内重复失败只记一次');
  accept = true;
  clock += 60_000;
  await feed.sampleOnce();
  assert.equal(attempts, 3);
  assert.equal(feed.alertsView().history[0]?.delivered, 'sent');
  clock += 60_000;
  await feed.sampleOnce();
  assert.equal(attempts, 3, '送达后解除武装');
});

test('删除告警状态只清指定规则', t => {
  const dir = makeTempDir();
  const store = openFundingArbStore({ dir, now: () => 1, asyncHydrate: false, log: () => {} });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const ruleKey of ['watch:flip:a', 'watch:narrow:a', 'watch:flip:b']) {
    store.upsertAlertState({ ruleKey, armed: false, lastTriggeredAt: 1, lastValue: 0, meta: null, updatedAt: 1 });
  }
  assert.equal(store.deleteAlertStates(['watch:flip:a', 'watch:narrow:a', 'watch:open:a']), 2);
  assert.deepEqual([...store.getAlertStates().keys()], ['watch:flip:b']);
});

function watchFlipFeed(clock: { ts: number }, notify: () => boolean, extra: Partial<Parameters<typeof createFundingArbFeed>[0]> = {}) {
  const quotes = (): FundingArbRawPerpetualQuote[] => [
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.10 / 1095, fundingIntervalHours: 8, fundingAt: clock.ts - 1_000, nextFundingAt: clock.ts + 3_600_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock.ts - 1_000, markAt: clock.ts - 1_000 },
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.80 / 1095, fundingIntervalHours: 8, fundingAt: clock.ts - 1_000, nextFundingAt: clock.ts + 3_600_000, bid: 1.0, ask: 1.0003, mark: 1.00015, bidAskAt: clock.ts - 1_000, markAt: clock.ts - 1_000 },
  ];
  const feed = createFundingArbFeed({
    now: () => clock.ts, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({ running: () => true, liveQuotes: quotes }),
    alertRobotName: '测试机器人', alertNotify: notify, log: () => {}, ...extra,
  });
  feed.saveAlerts({
    expectedRevision: 0,
    config: {
      ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: false, watchGapNarrowEnabled: false,
      watchFlipEnabled: true, watchBetterLegEnabled: false, watchSpreadEnabled: false,
    },
  });
  // 做多 Binance、做空 Bybit：净费差 -70%，持续倒挂。
  feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'binance', shortVenue: 'bybit' });
  return feed;
}

test('自选规则投递持续失败时仍推进确认进度，60 秒一轮也能逐轮重发，恢复后只送达一次', async t => {
  const clock = { ts: Date.UTC(2026, 11, 15, 12, 0, 0) };
  let accept = false;
  let attempts = 0;
  const feed = watchFlipFeed(clock, () => { attempts++; return accept; });
  t.after(() => feed.close());
  for (let i = 0; i <= 3; i++) {
    await feed.sampleOnce();
    if (i < 3) clock.ts += 60_000;
  }
  assert.equal(attempts, 1, '持续 3 分钟后首次尝试');
  for (let i = 0; i < 3; i++) {
    clock.ts += 60_000;
    await feed.sampleOnce();
  }
  assert.equal(attempts, 4, '失败后每轮都重发，不会因断档从头确认');
  accept = true;
  clock.ts += 60_000;
  await feed.sampleOnce();
  assert.equal(attempts, 5);
  clock.ts += 60_000;
  await feed.sampleOnce();
  assert.equal(attempts, 5, '送达后解除武装');
  assert.equal(feed.alertsView().history.filter(h => h.kind === 'watch_direction_flip' && h.delivered === 'sent').length, 1);
});

test('loop 在两轮采样之间按 5 秒评估自选告警', async t => {
  const start = Date.UTC(2026, 11, 15, 12, 0, 0);
  const clock = { ts: start };
  let attempts = 0;
  let stopped = false;
  const feed = watchFlipFeed(clock, () => { attempts++; return false; }, { sampleIntervalMs: 60_000 });
  t.after(() => { stopped = true; feed.close(); });
  await feed.loop({
    stopped: () => stopped,
    async pause(ms) {
      clock.ts += ms;
      if (clock.ts >= start + 5 * 60_000) stopped = true;
      await new Promise(resolve => setImmediate(resolve));
    },
  });
  // 3 分钟确认后约 2 分钟，按 5 秒评估应重试二十多次；只靠 60 秒采样最多 2 次。
  assert.ok(attempts >= 15, `attempts=${attempts}`);
});

test('同一快照内改测算参数或自选，榜单立即反映', t => {
  const clock = { ts: Date.UTC(2026, 11, 15, 12, 0, 0) };
  const feed = watchFlipFeed(clock, () => true);
  t.after(() => feed.close());
  const first = feed.stateView({ viewMode: 'allPairs' });
  const again = feed.stateView({ viewMode: 'allPairs' });
  assert.deepEqual(again.rows, first.rows);
  const bigger = feed.stateView({ viewMode: 'allPairs', notional: 5000 });
  assert.equal(bigger.rows[0]!.economics.notional, 5000);
  const row = first.rows.find(r => r.longVenue === 'bybit')!;
  assert.equal(row.watchedId, null);
  const saved = feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance' });
  const id = saved.watchlist.find(w => w.record.longVenue === 'bybit')!.record.id;
  assert.equal(feed.stateView({ viewMode: 'allPairs' }).rows.find(r => r.longVenue === 'bybit')!.watchedId, id);
});

test('#233 自选换腿原子换代：隔离3分钟确认、旧冷却/解除武装/更优目标，切回旧组合不误继承，重启/换约/阈值/备注/拒绝保存均一致', async t => {
  const dir = makeTempDir();
  const openedFeeds: { close(): void }[] = [];
  t.after(() => {
    for (const f of openedFeeds) f.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  let bybitIdentity = 'bybit:CAPUSDT:v1';
  // A=bybit(+0.20), B=binance(+0.10) => A/B net=-10% (触发收窄<20% 且反转<=-2%)
  // C=okx(+0.20),   B=binance(+0.10) => C/B net=-10%
  // 额外腿 lighter(-0.40) => 更优腿提升显著
  let bybitAsk = 1.0;
  let okxAsk = 1.0;
  let bnBid = 1.0020; // openSpread ≈ +20bp >= 15bp
  const quotes = (): FundingArbRawPerpetualQuote[] => [
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: bybitIdentity, fundingRate: 0.20 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: bybitAsk - 0.0002, ask: bybitAsk, mark: bybitAsk, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.0005, takerFeeAt: clock - 1_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'okx:CAP-USDT-SWAP:v1', fundingRate: 0.20 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: okxAsk - 0.0002, ask: okxAsk, mark: okxAsk, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.0005, takerFeeAt: clock - 1_000, takerFeeSource: 'okx-standard' },
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'binance:CAPUSDT:v1', fundingRate: 0.10 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: bnBid, ask: bnBid + 0.0002, mark: bnBid, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
    { exchange: 'gate', symbol: 'CAP_USDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', historyIdentity: 'gate:CAP_USDT:v1', fundingRate: -0.40 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0002, mark: 1.0001, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.0005, takerFeeAt: clock - 1_000, takerFeeSource: 'gate-standard' },
  ];

  // 预置足够 24h 历史样本让 gate/binance 具备高稳，供更优腿告警触发
  const seed = openFundingArbStore({ dir, now: () => clock, asyncHydrate: false, log: () => {} });
  const b0 = fundingArbBucketFloor(clock);
  const gateId = legIdentity({ assetKey: 'crypto:CAP', venue: 'gate', contractSymbol: 'CAP_USDT', quoteCurrency: 'USDT', scaled: false, historyIdentity: 'gate:CAP_USDT:v1' });
  const bnLegId = legIdentity({ assetKey: 'crypto:CAP', venue: 'binance', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false, historyIdentity: 'binance:CAPUSDT:v1' });
  for (let i = 20; i >= 0; i--) {
    seed.recordBuckets([
      { assetKey: 'crypto:CAP', venue: 'gate', identity: gateId, annRate: -0.40, rate: -0.40 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
      { assetKey: 'crypto:CAP', venue: 'binance', identity: bnLegId, annRate: 0.10, rate: 0.10 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    ], b0 - i * FUNDING_ARB_STEP_MS);
  }
  seed.close();

  const sent: { text: string; eventKeys?: readonly string[] }[] = [];
  const openFeed = () => {
    const f = createFundingArbFeed({
      dir,
      now: () => clock,
      asyncHydrate: false,
      enableExternalFallback: false,
      perpetual: () => ({ running: () => true, liveQuotes: quotes }),
      alertRobotName: '测试机器人',
      alertNotify: (text, _card, eventKeys) => { sent.push({ text, eventKeys }); return true; },
      log: () => {},
    });
    openedFeeds.push(f);
    return f;
  };

  let feed = openFeed();
  feed.saveAlerts({
    expectedRevision: 0,
    config: {
      ...DEFAULT_FUNDING_ARB_ALERT_CONFIG,
      enabled: true,
      oppEnabled: false,
      watchGapNarrowEnabled: true,
      watchGapNarrowPct: 15,
      watchFlipEnabled: true,
      watchBetterLegEnabled: true,
      watchBetterLegDeltaPct: 20,
      watchBetterLegMaxPaybackDays: 3,
      watchSpreadEnabled: true,
      watchCooldownMinutes: 60,
      watchBetterLegCooldownMinutes: 120,
    },
  });

  // 1) A/B 从 t0 到 t+175s 持续低费差/倒挂（同时 A/B 首次即触发开仓价差与更优腿，进入 armed=false & 冷却）
  await feed.sampleOnce();
  const saved1 = feed.saveWatchlist({
    assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance',
    note: 'v1', alertEnabled: true, minGapAnnPct: 20, openSpreadTargetBps: 15, closeSpreadTargetBps: 10,
  });
  const watchId = saved1.watchlist[0]!.record.id;
  assert.equal(saved1.watchlist[0]!.record.alertEpoch, 1);

  for (const offset of [0, 60_000, 120_000, 175_000]) {
    clock = Date.UTC(2026, 11, 15, 12, 0, 0) + offset;
    await feed.sampleOnce();
  }
  assert.equal(sent.some(m => m.text.includes('收窄') || m.text.includes('倒挂')), false, '175 秒未满 3 分钟不得触发收窄/反转');
  assert.equal(sent.some(m => m.text.includes('开仓基差达标')), true, 'A/B 开仓基差已触发并解除武装');
  assert.equal(sent.some(m => m.text.includes('发现更优组合')), true, 'A/B 更优腿已触发并解除武装');

  // 2) t+180s 编辑同一 id 换腿 A/B -> C/B (okx/binance)：
  //    - C/B 首次命中绝不能继承 A/B 的 175s since 而立刻触发收窄/反转；
  //    - 旧的 armed=false / 冷却 / 更优目标也不能压住 C/B 的开仓基差与更优腿！
  const countBeforeSwap = sent.length;
  clock = Date.UTC(2026, 11, 15, 12, 0, 0) + 180_000;
  const swapped = feed.saveWatchlist({
    id: watchId, assetKey: 'crypto:CAP', longVenue: 'okx', shortVenue: 'binance',
    note: 'v1', alertEnabled: true, minGapAnnPct: 20, openSpreadTargetBps: 15, closeSpreadTargetBps: 10,
  });
  assert.equal(swapped.watchlist[0]!.record.alertEpoch, 2, '换腿须原子递增 alertEpoch');
  await feed.sampleOnce();
  const afterSwap1 = sent.slice(countBeforeSwap);
  assert.equal(afterSwap1.some(m => m.text.includes('收窄') || m.text.includes('倒挂')), false, 'C/B 首轮不得继承 A/B 的 3 分钟确认进度');
  assert.equal(afterSwap1.some(m => m.text.includes('开仓基差达标') && m.text.includes('OKX')), true, 'A/B 旧冷却与解除武装不得压住 C/B 开仓基差');
  assert.equal(afterSwap1.some(m => m.text.includes('发现更优组合') && m.text.includes('OKX')), true, 'A/B 旧更优目标不得压住 C/B 更优腿');

  // 3) 持久化后重启：C/B 确认起点跨重启保持，满新 3 分钟（180s -> 360s）才触发收窄和反转
  feed.close();
  feed = openFeed();
  for (const offset of [240_000, 300_000]) {
    clock = Date.UTC(2026, 11, 15, 12, 0, 0) + offset;
    await feed.sampleOnce();
    assert.equal(sent.some(m => m.text.includes('收窄') || m.text.includes('倒挂')), false, '未满新组合 3 分钟不触发');
  }
  clock = Date.UTC(2026, 11, 15, 12, 0, 0) + 360_000;
  await feed.sampleOnce();
  const cTriggered = sent.filter(m => m.text.includes('OKX') && (m.text.includes('收窄') || m.text.includes('倒挂')));
  assert.equal(cTriggered.length, 2, 'C/B 满独立 3 分钟后触发收窄与反转');

  // 4) 只改备注：保持原 alertEpoch 与全部去重/解除武装状态，不重复触发
  const beforeNote = sent.length;
  const noteOnly = feed.saveWatchlist({
    id: watchId, assetKey: 'crypto:CAP', longVenue: 'okx', shortVenue: 'binance',
    note: '仅改备注', alertEnabled: true, minGapAnnPct: 20, openSpreadTargetBps: 15, closeSpreadTargetBps: 10,
  });
  assert.equal(noteOnly.watchlist[0]!.record.alertEpoch, 2);
  clock += 60_000;
  await feed.sampleOnce();
  assert.equal(sent.length, beforeNote, '只改备注不得清空已解除武装的去重状态');

  // 5) 仅修改单条阈值（openSpreadTargetBps 15 -> 18）：仅重置 watch:open，不影响已解除武装的 narrow/flip/better
  const beforeThreshold = sent.length;
  const thChanged = feed.saveWatchlist({
    id: watchId, assetKey: 'crypto:CAP', longVenue: 'okx', shortVenue: 'binance',
    note: '仅改备注', alertEnabled: true, minGapAnnPct: 20, openSpreadTargetBps: 18, closeSpreadTargetBps: 10,
  });
  assert.equal(thChanged.watchlist[0]!.record.alertEpoch, 2, '同组合仅改阈值不升 alertEpoch');
  clock += 60_000;
  await feed.sampleOnce();
  const afterTh = sent.slice(beforeThreshold);
  assert.equal(afterTh.length, 1, '仅修改开仓阈值时只有开仓基差规则重置并触发');
  assert.match(afterTh[0]!.text, /开仓基差达标/);

  // 6) 拒绝保存（409 重复组合 / 400 同所）绝不改变原记录与告警状态
  const other = feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'gate', shortVenue: 'binance', alertEnabled: false });
  assert.throws(() => feed.saveWatchlist({ id: watchId, assetKey: 'crypto:CAP', longVenue: 'gate', shortVenue: 'binance' }),
    (err: unknown) => (err as { status?: number }).status === 409);
  assert.throws(() => feed.saveWatchlist({ id: watchId, assetKey: 'crypto:CAP', longVenue: 'okx', shortVenue: 'okx' }),
    (err: unknown) => (err as { status?: number }).status === 400);
  const beforeRejectedSample = sent.length;
  clock += 60_000;
  await feed.sampleOnce();
  assert.equal(sent.length, beforeRejectedSample, '保存被拒后不得重置原有解除武装状态');
  feed.deleteWatchlist(other.watchlist.find(w => w.record.longVenue === 'gate')!.record.id);

  // 7) 切回旧组合 C/B -> A/B：alertEpoch=3，既不继承 C/B 状态，也不受第 1 代 A/B 旧冷却/解除武装影响
  const backAt = clock + 60_000;
  clock = backAt;
  const beforeBack = sent.length;
  const backSaved = feed.saveWatchlist({
    id: watchId, assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance',
    note: '切回AB', alertEnabled: true, minGapAnnPct: 20, openSpreadTargetBps: 15, closeSpreadTargetBps: 10,
  });
  assert.equal(backSaved.watchlist[0]!.record.alertEpoch, 3);
  await feed.sampleOnce();
  const afterBack = sent.slice(beforeBack);
  assert.equal(afterBack.some(m => m.text.includes('收窄') || m.text.includes('倒挂')), false, '切回 A/B 首轮不继承中间组合');
  assert.equal(afterBack.some(m => m.text.includes('开仓基差达标') && m.text.includes('Bybit')), true, '切回 A/B 不受第 1 代冷却压制');

  // 8) 同名合约换代隔离：bybit 重挂新合约后，旧自选进入 stale 停止触发；直接评估器也会拒绝旧 scope 状态
  const beforeRelist = sent.length;
  bybitIdentity = 'bybit:CAPUSDT:v2';
  clock += 180_000;
  await feed.sampleOnce();
  assert.equal(feed.stateView().watchlist[0]!.status, 'stale');
  assert.equal(sent.length, beforeRelist, '同名合约换代后旧自选不得继续触发');
});

test('#234 双离线 SQLite 故障注入：入队失败可补交接，入队后确认失败/崩溃重启不重复入队，含 3 分钟确认、溢出合并、开关关闭与无机器人策略', async t => {
  const dir = makeTempDir();
  const closers: (() => void)[] = [];
  t.after(() => {
    for (const close of closers.reverse()) {
      try { close(); } catch { /* ignore */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  const b0 = fundingArbBucketFloor(clock);
  const symbols = ['CAP', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'];
  const seed = openFundingArbStore({ dir, now: () => clock, asyncHydrate: false, log: () => {} });
  for (let i = 96; i >= 0; i--) {
    const samples = symbols.flatMap(sym => [
      { assetKey: `crypto:${sym}`, venue: 'bybit' as const, identity: legIdentity({ assetKey: `crypto:${sym}`, venue: 'bybit', contractSymbol: `${sym}USDT`, quoteCurrency: 'USDT', scaled: false }), annRate: 0.10, rate: 0.10 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
      { assetKey: `crypto:${sym}`, venue: 'binance' as const, identity: legIdentity({ assetKey: `crypto:${sym}`, venue: 'binance', contractSymbol: `${sym}USDT`, quoteCurrency: 'USDT', scaled: false }), annRate: 0.80, rate: 0.80 / 1095, intervalH: 8, spreadBps: 2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    ]);
    seed.recordBuckets(samples, b0 - i * FUNDING_ARB_STEP_MS);
  }
  seed.close();

  const outboxFile = join(dir, MONITOR_OUTBOX_FILE);
  const arbDbFile = join(dir, FUNDING_ARB_DB_FILE);
  const countOutbox = () => {
    const db = new DatabaseSync(outboxFile);
    try { return (db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n; }
    finally { db.close(); }
  };
  const readArbState = (ruleKey: string) => {
    const db = new DatabaseSync(arbDbFile);
    try {
      const row = db.prepare('SELECT armed, episode FROM alert_state WHERE rule_key = ?').get(ruleKey) as { armed: number; episode: number } | undefined;
      return row ? { armed: row.armed, episode: row.episode } : undefined;
    } finally { db.close(); }
  };

  let activeSymbols = ['CAP'];
  let binanceAnn = 0.80;
  let watchFlipShortAnn = 0.05; // bybit long=0.10, binance short=0.05 => -5% flip
  let categoryOn = true;

  const makeQuotes = (): FundingArbRawPerpetualQuote[] => activeSymbols.flatMap(sym => [
    { exchange: 'bybit', symbol: `${sym}USDT`, base: sym, quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.10 / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0002, mark: 1.0001, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.0005, takerFeeAt: clock - 1_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'binance', symbol: `${sym}USDT`, base: sym, quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: (sym === 'CAP' ? binanceAnn : 0.80) / 1095, fundingIntervalHours: 8, fundingAt: clock - 1_000, nextFundingAt: clock + 3_600_000, bid: 1.0, ask: 1.0002, mark: 1.0001, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
  ]);

  const bootStack = (withRobot = true) => {
    const notifier = createNotifier({
      file: outboxFile,
      feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook', secret: null },
      alertEnabled: () => categoryOn,
      events: () => [],
      latestSeq: () => 0,
      now: () => clock,
      log: () => {},
    });
    const feed = createFundingArbFeed({
      dir,
      now: () => clock,
      asyncHydrate: false,
      enableExternalFallback: false,
      perpetual: () => ({ running: () => true, liveQuotes: makeQuotes }),
      alertRobotName: withRobot ? '行情告警机器人' : null,
      alertNotify: withRobot
        ? (text, card, eventKeys, renderPending) =>
          notifier.enqueue(text, { card, category: fundingArbCategory(text), onceKeys: eventKeys, renderPending }).accepted
        : undefined,
      log: () => {},
    });
    const close = () => { feed.close(); notifier.close(); };
    closers.push(close);
    return { notifier, feed, close };
  };

  let stack = bootStack(true);
  stack.feed.saveAlerts({
    expectedRevision: 0,
    config: { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, enabled: true, oppEnabled: true, oppMinGapAnnPct: 30, oppCooldownMinutes: 60 },
  });

  // 1) 故障注入 A：notify-monitor.sqlite outbox INSERT 失败 -> 保持武装 -> 重启恢复后补交接，最终 outbox 精确 1 条
  {
    const db = new DatabaseSync(outboxFile);
    db.exec("CREATE TRIGGER inj_fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'outbox busy'); END;");
    db.close();
  }
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), 0, 'outbox 失败时不得写入');
  assert.equal(readArbState('opp:crypto:CAP:bybit:binance'), undefined, '入队失败不得解除武装');
  stack.close();
  {
    const db = new DatabaseSync(outboxFile);
    db.exec('DROP TRIGGER inj_fail_outbox;');
    db.close();
  }
  clock += 60_000;
  stack = bootStack(true);
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), 1, '故障恢复重启后补交接 1 条 outbox');
  assert.deepEqual(readArbState('opp:crypto:CAP:bybit:binance'), { armed: 0, episode: 1 });

  // 2) 故障注入 B：条件真实回落后重武装 (episode=1)，再触发时 outbox INSERT 成功，但 funding-arb.sqlite 确认写失败（崩溃窗口）
  //    重启后同持续事件命中 once 去重：outbox 仍然只有 2 条（本轮仅 1 条），且修复 alert_state (armed=0, episode=2)
  //    之后再次真实恢复 + 再次触发，episode=2 生成新键 -> outbox 增至 3 条！
  clock += 70 * 60_000;
  binanceAnn = 0.20; // net=10% < 24% 重武装线；但同时历史也需回落，因此直接改用 A1 进行独立确认失败注入
  activeSymbols = ['A1'];
  {
    const db = new DatabaseSync(arbDbFile);
    db.exec("CREATE TRIGGER inj_fail_state_ins BEFORE INSERT ON alert_state BEGIN SELECT RAISE(ABORT, 'confirm crash'); END;");
    db.close();
  }
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), 2, 'A1 outbox 入队已成功');
  assert.equal(readArbState('opp:crypto:A1:bybit:binance'), undefined, '模拟崩溃：funding-arb 库状态确认未落盘');
  stack.close();
  {
    const db = new DatabaseSync(arbDbFile);
    db.exec('DROP TRIGGER inj_fail_state_ins;');
    db.close();
  }
  clock += 60_000;
  stack = bootStack(true);
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), 2, '重启后同一事件由 once 幂等去重，绝不重复入队');
  assert.deepEqual(readArbState('opp:crypto:A1:bybit:binance'), { armed: 0, episode: 1 }, '重启重试后修复 alert_state 并推进 episode');

  // 模拟真实恢复并再次触发（episode=1 -> 新键 ep1 -> 新增 1 条 outbox）
  {
    const db = new DatabaseSync(arbDbFile);
    db.prepare("UPDATE alert_state SET armed = 1, last_triggered_at = ? WHERE rule_key = 'opp:crypto:A1:bybit:binance'").run(clock - 120 * 60_000);
    db.close();
  }
  stack.close();
  clock += 60_000;
  stack = bootStack(true);
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), 3, '真实恢复后的新期次（ep1）正常生成新 outbox 行');
  assert.deepEqual(readArbState('opp:crypto:A1:bybit:binance'), { armed: 0, episode: 2 });

  // 3) #234：持续拒绝确认，重启时新增低排名/高排名候选，已见事件在单卡、汇总卡间移动。
  stack.close();
  activeSymbols = ['A2', 'A3', 'A4', 'A5'];
  const outboxBeforeBurst = countOutbox();
  stack = bootStack(true);
  {
    const db = new DatabaseSync(arbDbFile);
    db.exec("CREATE TRIGGER inj_fail_burst BEFORE INSERT ON alert_state BEGIN SELECT RAISE(ABORT, 'burst crash'); END;");
    db.close();
  }
  clock += 60_000;
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), outboxBeforeBurst + MAX_OPP_CARDS_PER_CYCLE, '4 组产生 2 单卡 + 1 汇总卡');
  stack.close();
  for (const syms of [['A6', 'A5', 'A4', 'A3', 'A2'], ['A3', 'A0', 'A5', 'A4', 'A7', 'A2', 'A6']]) {
    activeSymbols = syms;
    clock += 60_000;
    stack = bootStack(true);
    await stack.feed.sampleOnce();
    stack.close();
    assert.equal(readArbState('opp:crypto:A6:bybit:binance'), undefined);
  }
  const burst = new DatabaseSync(outboxFile);
  try {
    const rows = burst.prepare('SELECT text, card_json FROM outbox ORDER BY id').all()
      .slice(outboxBeforeBurst) as { text: string; card_json: string }[];
    assert.equal(rows.length, 6, '初始三张，追加 A6，再追加 A0 与 A7');
    for (const column of ['text', 'card_json'] as const) {
      for (const symbol of ['A0', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']) {
        assert.equal(rows.filter(r => r[column].includes(symbol)).length, 1, `${column} 仅一张卡包含 ${symbol}`);
      }
      assert.match(rows[3]![column], /另发现 1 组/);
      assert.match(rows[3]![column], /A6/);
      assert.match(rows[5]![column], /另发现 1 组/);
      assert.match(rows[5]![column], /A7/);
    }
  } finally { burst.close(); }
  {
    const db = new DatabaseSync(arbDbFile);
    db.exec('DROP TRIGGER inj_fail_burst;');
    db.close();
  }
  // 重启且 A2 消失，仅剩 A3/A4/A5（重排后变为 3 张单卡）-> 全部命中 once，0 新增 outbox！
  activeSymbols = ['A3', 'A4', 'A5'];
  clock += 60_000;
  stack = bootStack(true);
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), outboxBeforeBurst + 6, '崩溃后溢出卡重排仍全量去重，0 重复入队');
  assert.deepEqual(readArbState('opp:crypto:A4:bybit:binance'), { armed: 0, episode: 1 });

  // A0/A2/A6/A7 已交接但尚未确认。重试时仅 A8 新增，页面历史也应只描述实际生成的 A8 汇总卡。
  activeSymbols = ['A0', 'A2', 'A6', 'A7', 'A8'];
  clock += 60_000;
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), outboxBeforeBurst + 7);
  const newest = new DatabaseSync(outboxFile);
  try {
    const row = newest.prepare('SELECT text, card_json FROM outbox ORDER BY id DESC LIMIT 1').get()!;
    for (const column of ['text', 'card_json']) {
      assert.match(String(row[column]), /另发现 1 组/);
      assert.match(String(row[column]), /A8/);
      assert.doesNotMatch(String(row[column]), /A[67]/);
    }
  } finally { newest.close(); }
  const summary = stack.feed.alertsView().history.find(h => h.at === clock && h.message.includes('合并汇总'))!;
  assert.deepEqual([summary.assetKey, summary.longVenue, summary.shortVenue, summary.delivered], ['crypto:A8', 'bybit', 'binance', 'sent']);
  assert.match(summary.symbol, /^A8/);
  assert.match(summary.message, /合并汇总 1 组.*最高 A8/);
  assert.doesNotMatch(summary.message, /A[67]/);

  // 4) 3 分钟自选确认 + 入队后确认写失败重启不重复
  activeSymbols = ['CAP'];
  binanceAnn = watchFlipShortAnn; // bybit=0.10, binance=0.05 => -5% 倒挂
  const savedW = stack.feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance', alertEnabled: true });
  const wid = savedW.watchlist[0]!.record.id;
  for (let i = 0; i < 3; i++) {
    clock += 60_000;
    await stack.feed.sampleOnce();
  }
  const outboxBeforeWatch = countOutbox();
  {
    const db = new DatabaseSync(arbDbFile);
    db.exec("CREATE TRIGGER inj_fail_watch_upd BEFORE UPDATE ON alert_state BEGIN SELECT RAISE(ABORT, 'watch crash'); END;");
    db.close();
  }
  clock += 60_000; // 第 4 轮满 3 分钟触发 watch_direction_flip & watch_gap_narrow
  await stack.feed.sampleOnce();
  const outboxAfterWatch = countOutbox();
  assert.ok(outboxAfterWatch > outboxBeforeWatch, '3 分钟确认后已入队 outbox');
  stack.close();
  {
    const db = new DatabaseSync(arbDbFile);
    db.exec('DROP TRIGGER inj_fail_watch_upd;');
    db.close();
  }
  clock += 30_000;
  stack = bootStack(true);
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), outboxAfterWatch, '自选 3 分钟确认入队后崩溃重启绝不重复入队');
  assert.equal(readArbState(`watch:flip:${wid}`)?.armed, 0);
  stack.feed.deleteWatchlist(wid);

  // 5) 策略明确验证：分类开关关闭（accepted=true 不无限重试，重开开关不重放旧期次）与无机器人（delivered=no_robot 解除武装不无限重试）
  categoryOn = false;
  const mutedW = stack.feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance', alertEnabled: true, openSpreadTargetBps: -10 });
  const mutedId = mutedW.watchlist[0]!.record.id;
  const outboxBeforeMute = countOutbox();
  clock += 60_000;
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), outboxBeforeMute, '开关关闭时不入队 outbox');
  assert.equal(readArbState(`watch:open:${mutedId}`)?.armed, 0, '开关关闭时解除武装避免无限重试');
  categoryOn = true;
  clock += 60_000;
  await stack.feed.sampleOnce();
  assert.equal(countOutbox(), outboxBeforeMute, '重开开关不重放关闭期间已消费的同一事件');
  stack.feed.deleteWatchlist(mutedId);
  stack.close();

  // 无机器人：记录 no_robot 并解除武装，不无限重试
  stack = bootStack(false);
  const noBotW = stack.feed.saveWatchlist({ assetKey: 'crypto:CAP', longVenue: 'bybit', shortVenue: 'binance', alertEnabled: true, openSpreadTargetBps: -10 });
  const noBotId = noBotW.watchlist[0]!.record.id;
  clock += 60_000;
  await stack.feed.sampleOnce();
  assert.equal(readArbState(`watch:open:${noBotId}`)?.armed, 0, '无机器人解除武装避免无限重试');
  const histAfter1 = stack.feed.alertsView().history.filter(h => h.delivered === 'no_robot').length;
  assert.ok(histAfter1 >= 1);
  clock += 60_000;
  await stack.feed.sampleOnce();
  assert.equal(stack.feed.alertsView().history.filter(h => h.delivered === 'no_robot').length, histAfter1, '无机器人后续轮次不重复记账');
});
