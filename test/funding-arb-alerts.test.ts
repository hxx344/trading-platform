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
import {
  FUNDING_ARB_STEP_MS,
  buildOpportunityRow,
  fundingArbBucketFloor,
  type FundingArbMarketSnapshot,
  type FundingArbOpportunityRow,
  type FundingArbPairStability,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type WatchlistPairEvalView,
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

  const buildRow = (sym: string, annGap: number, closed = false): FundingArbOpportunityRow => {
    const l = makeLeg(sym, 'bybit', 0.10, { marketStatus: closed ? 'closed' : 'open' });
    const s = makeLeg(sym, 'binance', 0.10 + annGap);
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
  const cap26 = buildRow('CAP', 0.26);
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
    allPairs: [cap50],
    watchlistEvals: [],
    states,
    lookupStability: () => cap50.stability,
  });
  assert.equal(res3.actions.length, 0, '未跌破 80% 重武装线时不应重复触发');

  // 3) 休市标的即使低费差也不重武装（L228）
  const capClosed = buildRow('CAP', 0.05, true);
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
  const cap20 = buildRow('CAP', 0.20);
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
    allPairs: [cap50],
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

  // 先种入 20 个高稳定 CAP 历史桶
  const seed = openFundingArbStore({ dir, now: () => clock, asyncHydrate: false, log: () => {} });
  for (let i = 19; i >= 0; i--) {
    seed.recordBuckets([
      { assetKey: 'crypto:CAP', venue: 'bybit', annRate: 0.10, rate: 0.10 / 1095, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
      { assetKey: 'crypto:CAP', venue: 'binance', annRate: 0.80, rate: 0.80 / 1095, intervalH: 8, spreadBps: 3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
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
