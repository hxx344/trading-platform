// Custom 1-4 leg & cross-expiry option combos (ai_custom): risk classification, conservative margin/loss budgets,
// buy-before-sell execution order, live re-checks, cross-expiry performance accounting, and v0.186.3 rollback safety.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine, type OptionsEngine, type TaskStatus } from '../src/options/engine.ts';
import { createOptionMarket, type OptionRow } from '../src/options/market.ts';
import { buildPerformance, type GroupInput } from '../src/options/performance.ts';
import { openOptionsStore, type OptionsStore } from '../src/options/store.ts';
import {
  DEFAULT_ESTIMATES,
  StrategyError,
  analyzeCustomCoverage,
  evaluateCustomCombo,
  isCustomMode,
  reserveCustomRisk,
  validateCustomStructure,
} from '../src/options/strategy.ts';
import { hedgeText, sizeFixedHedge } from '../src/options/hedge.ts';
import type { OptionsAiService } from '../src/options/ai-service.ts';
import { optionsAiHooks } from '../src/service/options.ts';
import type { ExecutionRecord, Position } from '../src/options/account.ts';
import { EXPIRY, FRIDAY, FakeOptions, UID, symbolOf } from './options-fake.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NEAR_DAY = '15NOV26';
const FAR_DAY = '22NOV26';
const FAR_EXPIRY = Date.UTC(2026, 10, 22, 8);
const TERMINAL: TaskStatus[] = ['completed', 'partial', 'stopped', 'failed', 'recovery_needed'];
const refused = (code: string) => (error: unknown) => error instanceof ContractError && error.code === code;

function makeRow(symbol: string, optionType: 'Call' | 'Put', strike: number, expiry: number, bid: number, ask: number, mark = (bid + ask) / 2): OptionRow {
  return {
    symbol,
    optionType,
    strike,
    expiry,
    bid,
    ask,
    mark,
    bidSize: 5,
    askSize: 5,
    delta: optionType === 'Call' ? 0.35 : -0.35,
    iv: 0.55,
    volume: 15,
    openInterest: 100,
    minQty: '0.01',
    qtyStep: '0.01',
    maxQty: '500',
    tick: '5',
  };
}

interface Setup {
  fake: FakeOptions;
  market: ReturnType<typeof createOptionMarket>;
  engine: OptionsEngine;
  store: OptionsStore;
  dir: string;
  accepted: string[];
  notes: string[];
  hooks: { skewMs: number };
  dispose(): void;
}

function setup({ maxRiskUsd = 50_000, maxMarginUsd = 50_000, base = FRIDAY }: { maxRiskUsd?: number; maxMarginUsd?: number; base?: number } = {}): Setup {
  const started = Date.now();
  const hooks = { skewMs: 0 };
  const now = () => base + (Date.now() - started) + hooks.skewMs;
  const fake = new FakeOptions(now);
  const client = createOptionsClient({ credentials: { apiKey: 'options-custom-key', apiSecret: 'options-custom-secret' }, fetchImpl: async (url, init) => fake.fetch(url, init) });
  const market = createOptionMarket(client, { now });
  const dir = mkdtempSync(join(tmpdir(), 'options-custom-'));
  const store = openOptionsStore(join(dir, 'options.sqlite'));
  const accepted: string[] = [];
  const notes: string[] = [];
  const engine = createOptionsEngine({
    client,
    market,
    store,
    uid: UID,
    now,
    notify: text => { notes.push(text); },
    log: () => undefined,
    onTaskAccepted: task => { accepted.push(`${task.type}:${task.id}:${task.aiProposalId ?? ''}`); },
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
    pollMs: 20,
    sampleMs: 40,
    settings: { maxRiskUsd, maxMarginUsd, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  return {
    fake,
    market,
    engine,
    store,
    dir,
    accepted,
    notes,
    hooks,
    dispose: () => {
      try { store.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('自定义结构分类：区分限定风险、跨期覆盖、裸卖（含反向日历与比例价差）', () => {
  // Single-leg pure buy -> defined
  assert.deepEqual(
    analyzeCustomCoverage([{ side: 'Buy', optionType: 'Call', strike: 100_000, qty: 0.1, expiry: EXPIRY }]),
    { riskType: 'defined', hasNakedShort: false, unboundedLoss: false, crossExpiry: false, hasShort: false },
  );
  // Single-expiry bull call spread -> defined
  assert.deepEqual(
    analyzeCustomCoverage([
      { side: 'Buy', optionType: 'Call', strike: 100_000, qty: 0.1, expiry: EXPIRY },
      { side: 'Sell', optionType: 'Call', strike: 106_000, qty: 0.1, expiry: EXPIRY },
    ]),
    { riskType: 'defined', hasNakedShort: false, unboundedLoss: false, crossExpiry: false, hasShort: true },
  );
  // Cross-expiry calendar / diagonal (sell near, buy far) -> calendar_covered
  assert.deepEqual(
    analyzeCustomCoverage([
      { side: 'Sell', optionType: 'Call', strike: 102_000, qty: 0.1, expiry: EXPIRY },
      { side: 'Buy', optionType: 'Call', strike: 106_000, qty: 0.1, expiry: FAR_EXPIRY },
    ]),
    { riskType: 'calendar_covered', hasNakedShort: false, unboundedLoss: false, crossExpiry: true, hasShort: true },
  );
  // Reverse calendar (sell far, buy near) -> naked_short + unboundedLoss for Call
  assert.deepEqual(
    analyzeCustomCoverage([
      { side: 'Buy', optionType: 'Call', strike: 102_000, qty: 0.1, expiry: EXPIRY },
      { side: 'Sell', optionType: 'Call', strike: 106_000, qty: 0.1, expiry: FAR_EXPIRY },
    ]),
    { riskType: 'naked_short', hasNakedShort: true, unboundedLoss: true, crossExpiry: true, hasShort: true },
  );
  // Short ratio spread (buy 0.1, sell 0.2) -> naked_short
  assert.equal(
    analyzeCustomCoverage([
      { side: 'Buy', optionType: 'Put', strike: 96_000, qty: 0.1, expiry: EXPIRY },
      { side: 'Sell', optionType: 'Put', strike: 90_000, qty: 0.2, expiry: EXPIRY },
    ]).riskType,
    'naked_short',
  );
  // Risk reversal (sell Put, buy Call) -> naked_short (Put short uncovered, bounded)
  const rr = analyzeCustomCoverage([
    { side: 'Sell', optionType: 'Put', strike: 94_000, qty: 0.1, expiry: EXPIRY },
    { side: 'Buy', optionType: 'Call', strike: 106_000, qty: 0.1, expiry: FAR_EXPIRY },
  ]);
  assert.deepEqual({ riskType: rr.riskType, hasNakedShort: rr.hasNakedShort, unboundedLoss: rr.unboundedLoss }, { riskType: 'naked_short', hasNakedShort: true, unboundedLoss: false });
  // Validation bounds: 0 legs or >4 legs refused
  assert.throws(() => validateCustomStructure({}), StrategyError);
  assert.throws(() => validateCustomStructure({
    a: { side: 'Buy', optionType: 'Call', strike: 96_000, qty: 0.1, expiry: EXPIRY },
    b: { side: 'Buy', optionType: 'Call', strike: 98_000, qty: 0.1, expiry: EXPIRY },
    c: { side: 'Buy', optionType: 'Call', strike: 100_000, qty: 0.1, expiry: EXPIRY },
    d: { side: 'Buy', optionType: 'Call', strike: 102_000, qty: 0.1, expiry: EXPIRY },
    e: { side: 'Buy', optionType: 'Call', strike: 104_000, qty: 0.1, expiry: EXPIRY },
  }), StrategyError);
});

test('自定义估值与风控预留：跨期对角价差保守最大亏损含行权价差，裸卖无界且遵守单调性', () => {
  const nearCall = makeRow(symbolOf(102_000, 'C', NEAR_DAY), 'Call', 102_000, EXPIRY, 400, 420, 410);
  const farCall = makeRow(symbolOf(106_000, 'C', FAR_DAY), 'Call', 106_000, FAR_EXPIRY, 580, 620, 600);
  const chain = [nearCall, farCall];
  const diagonal = evaluateCustomCombo(chain, {
    legs: [
      { symbol: nearCall.symbol, side: 'Sell', qty: '0.1' },
      { symbol: farCall.symbol, side: 'Buy', qty: '0.1' },
    ],
    index: 100_000,
    estimates: DEFAULT_ESTIMATES,
    marketAt: FRIDAY,
  });
  assert.equal(diagonal.riskType, 'calendar_covered');
  assert.equal(diagonal.crossExpiry, true);
  assert.equal(diagonal.hasNakedShort, false);
  assert.equal(diagonal.expiry, EXPIRY);
  assert.equal(diagonal.maxExpiry, FAR_EXPIRY);
  // Worst net debit = ask(620)*0.1 - bid(400)*0.1 = 22 USD; strike gap = (106k-102k)*0.1 = 400 USD; plus fees.
  assert.ok(diagonal.maxLossUsd !== null && diagonal.maxLossUsd > 420 && diagonal.maxLossUsd < 440, `maxLoss=${diagonal.maxLossUsd}`);
  assert.equal(diagonal.maxProfitUsd, null, '跨到期日不标固定最大盈利');
  assert.ok(diagonal.estimatedMarginUsd > 0);

  // Monotonicity check: higher buy price bound increases reserved margin & maxLoss
  const baseLegs = {
    [nearCall.symbol]: { side: 'Sell' as const, optionType: 'Call' as const, strike: 102_000, qty: 0.1, expiry: EXPIRY, mark: 410, priceBound: 400 },
    [farCall.symbol]: { side: 'Buy' as const, optionType: 'Call' as const, strike: 106_000, qty: 0.1, expiry: FAR_EXPIRY, mark: 600, priceBound: 620 },
  };
  const r1 = reserveCustomRisk(baseLegs, { ...DEFAULT_ESTIMATES, index: 100_000 });
  const r2 = reserveCustomRisk({ ...baseLegs, [farCall.symbol]: { ...baseLegs[farCall.symbol]!, priceBound: 700, priceCeiling: 700 } }, { ...DEFAULT_ESTIMATES, index: 100_000 });
  assert.ok(r2.marginUsd > r1.marginUsd);
  assert.ok(r2.lossUsd! > r1.lossUsd!);
});

test('跨期自定义组合执行：先买后卖，买腿未成交绝不挂卖腿；正常成交后可平仓且同样先买回空腿', async () => {
  const s = setup();
  try {
    await s.market.refresh();
    const nearShort = symbolOf(102_000, 'C', NEAR_DAY);
    const farLong = symbolOf(106_000, 'C', FAR_DAY);
    const customLegs = [
      { symbol: nearShort, side: 'Sell' as const, qty: '0.1' },
      { symbol: farLong, side: 'Buy' as const, qty: '0.1' },
    ];

    // 1) Buy leg rests until timeout without filling -> cancelled cleanly, zero sell orders ever sent
    s.fake.modes.set(farLong, 'rest');
    const failPlan = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: '0123456789abcdef',
      customLegs,
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    assert.equal(failPlan.mode, 'ai_custom');
    assert.equal(failPlan.crossExpiry, true);
    assert.equal(failPlan.proposalId, '0123456789abcdef');
    const failStart = await s.engine.startTask({ planId: failPlan.planId, requestId: 'custom-fail-buy-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[failStart.taskId]!.status));
    const createCalls = s.fake.calls.filter(c => c.path === '/v5/order/create').map(c => ({ symbol: c.body!.symbol, side: c.body!.side }));
    assert.ok(createCalls.length >= 1);
    assert.ok(createCalls.every(c => c.symbol === farLong && c.side === 'Buy'), `买腿失败后不得发卖单：${JSON.stringify(createCalls)}`);

    // 2) Happy path: reconcile resolves dropped buy order, then buys far leg BEFORE selling near leg
    s.fake.modes.clear();
    await s.engine.reconcileOnce();
    s.fake.calls.length = 0;
    const plan = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'fedcba9876543210',
      customLegs,
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'custom-open-ok-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[started.taskId]!.status));
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed');
    assert.equal(task.mode, 'ai_custom');
    assert.equal(task.aiProposalId, 'fedcba9876543210');
    assert.ok(s.accepted.includes(`open:${task.id}:fedcba9876543210`));
    const openOrders = s.fake.calls.filter(c => c.path === '/v5/order/create').map(c => `${c.body!.side}:${c.body!.symbol}`);
    assert.deepEqual(openOrders, [`Buy:${farLong}`, `Sell:${nearShort}`], '开仓必须先买后卖');
    assert.equal(s.engine.stateView().tracked.mode, 'ai_custom');
    assert.equal(s.engine.stateView().tracked.legs.length, 2);

    // 3) Close tracked cross-expiry combo: buys back near short leg BEFORE selling far long leg
    s.fake.calls.length = 0;
    const closePlan = await s.engine.createPlan({ operation: 'close' });
    const closeStart = await s.engine.startTask({ planId: closePlan.planId, requestId: 'custom-close-ok-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[closeStart.taskId]!.status));
    assert.equal(s.engine.state().tasks[closeStart.taskId]!.status, 'completed');
    const closeOrders = s.fake.calls.filter(c => c.path === '/v5/order/create').map(c => `${c.body!.side}:${c.body!.symbol}`);
    assert.deepEqual(closeOrders, [`Buy:${nearShort}`, `Sell:${farLong}`], '平仓必须先买回空腿再卖多腿');
    assert.equal(s.engine.stateView().tracked.legs.length, 0);
  } finally {
    s.dispose();
  }
});

test('自定义组合门槛：禁止裸卖、超过限额（+$1）、实时价偏离风控或负净收入阈值拦截', async () => {
  const s = setup({ maxRiskUsd: 500, maxMarginUsd: 1_000 });
  try {
    await s.market.refresh();
    const nearShort = symbolOf(102_000, 'C', NEAR_DAY);
    const farLong = symbolOf(106_000, 'C', FAR_DAY);
    const nakedPut = symbolOf(94_000, 'P', NEAR_DAY);

    // Naked short disallowed by customLimits
    await assert.rejects(
      s.engine.createPlan({
        operation: 'open',
        mode: 'ai_custom',
        proposalId: 'aaaaaaaaaaaaaaaa',
        customLegs: [{ symbol: nakedPut, side: 'Sell', qty: '0.1' }],
        customLimits: { maxRiskUsd: 500, maxMarginUsd: 1_000, allowNakedShort: false },
      }),
      refused('naked_short_disallowed'),
    );

    // Compute exact margin & maxLoss then reject tight risk cap
    const diagLegs = [
      { symbol: nearShort, side: 'Sell' as const, qty: '0.1' },
      { symbol: farLong, side: 'Buy' as const, qty: '0.1' },
    ];
    const evalRes = evaluateCustomCombo(s.market.snapshot()!.rows, { legs: diagLegs, index: 100_000, estimates: DEFAULT_ESTIMATES, marketAt: FRIDAY });
    await assert.rejects(
      s.engine.createPlan({
        operation: 'open',
        mode: 'ai_custom',
        proposalId: 'bbbbbbbbbbbbbbbb',
        customLegs: diagLegs,
        customLimits: { maxRiskUsd: Math.max(1, evalRes.maxLossUsd! - 1), maxMarginUsd: 10_000, allowNakedShort: false },
      }),
      refused('risk_limit'),
    );

    // Live price shift between plan and startTask triggers risk_limit re-check
    const plan = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'cccccccccccccccc',
      customLegs: diagLegs,
      customLimits: { maxRiskUsd: evalRes.maxLossUsd! + 20, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    s.fake.shifts.set(farLong, 500);
    await s.market.refresh();
    await assert.rejects(
      s.engine.startTask({ planId: plan.planId, requestId: 'custom-drift-01', confirmLive: true }),
      refused('risk_limit'),
    );
  } finally {
    s.dispose();
  }
});

test('跨到期日收益账本：近腿先到期交割、远腿仍在仓时继续浮盈；远腿提前平仓合并结算；全部到期不进单期综合曲线', () => {
  const nearSym = symbolOf(102_000, 'C', NEAR_DAY);
  const farSym = symbolOf(106_000, 'C', FAR_DAY);
  const fill = (id: string, symbol: string, side: 'Buy' | 'Sell', price: number, fee: number, at: number, group = 'g1', opening: string | null = null): ExecutionRecord => ({
    execId: id,
    symbol,
    side,
    orderId: id,
    orderLinkId: `tpo-${group}-${id}`,
    execFee: fee,
    feeCurrency: 'USDC',
    execPrice: price,
    execQty: 0.1,
    execTime: at,
    feeRate: 0.0003,
    closedSize: null,
    execType: 'Trade',
    reduceOnly: opening !== null,
    taskId: group,
    openingGroup: opening,
    chainPrice: null,
    chainPriceDiff: null,
  });

  // Case 1: near leg settled by expiry, far leg still open -> group stays open with floating PnL on far leg
  const nearEvidence = {
    symbol: nearSym,
    side: 'Sell',
    qty: '0.1',
    openTime: String(FRIDAY),
    closeTime: String(EXPIRY),
    avgEntryPrice: '400',
    totalPnl: '38', // net realized on near short after fees
    totalOpenFee: '1',
    totalCloseFee: '0',
    deliveryFee: '1',
  };
  const openGroup: GroupInput = {
    type: 'open',
    status: 'completed',
    acceptedAt: FRIDAY,
    strategyStatus: 'open',
    mode: 'ai_custom',
    legs: {
      [nearSym]: { side: 'Sell', qty: '0.1' },
      [farSym]: { side: 'Buy', qty: '0.1' },
    },
    closureEvidence: { [`${nearSym}|Sell`]: [nearEvidence] },
    openingGroup: null,
  };
  const openFills = [
    fill('o1', nearSym, 'Sell', 400, 1, FRIDAY),
    fill('o2', farSym, 'Buy', 600, 1, FRIDAY + 1_000),
  ];
  const farPos: Position[] = [{ symbol: farSym, side: 'Buy', size: '0.1', avgPrice: 600, markPrice: 800, unrealisedPnl: 20 }];
  const r1 = buildPerformance({ groups: { g1: openGroup }, executions: openFills, journal: {}, positions: farPos, samples: new Map(), sampleSeconds: 60 });
  const g1 = r1.groups[0]!;
  assert.equal(g1.status, 'open');
  assert.equal(g1.expiry, null);
  assert.equal(g1.maxExpiry, FAR_EXPIRY);
  assert.equal(g1.remainingQty, 0.1);
  // Near leg retired by evidence (+38), the far long call left: 38 − its fee 1 − its premium 60 at worst, no cap above.
  assert.deepEqual(g1.expiryPnl, { max: null, min: -23 });
  assert.deepEqual(r1.holdings, [{ currency: 'USDC', openCount: 1, valuedCount: 1, markToMarketPnl: 57, expiryPnl: { max: null, min: -23 }, expiryBasis: 'combined' }]);
  // Realized = +38 (near evidence), floating on far = (800 - 600) * 0.1 = +20, remaining open fee on far = 1 -> MTM = 57
  assert.equal(g1.netPnl, 38);
  assert.equal(g1.floatingPnl, 20);
  assert.equal(g1.markToMarketPnl, 57);
  assert.equal(g1.eligible, false);

  // Case 2: near leg expired + far leg manually closed early -> closed cleanly with combined netPnl
  const closeFill = fill('c1', farSym, 'Sell', 850, 1, EXPIRY + DAY_MS, 'close1', 'g1');
  const closedMixed: GroupInput = { ...openGroup, strategyStatus: 'closed' };
  const r2 = buildPerformance({ groups: { g1: closedMixed }, executions: [...openFills, closeFill], journal: {}, positions: [], samples: new Map(), sampleSeconds: 60 });
  const g2 = r2.groups[0]!;
  assert.equal(g2.status, 'closed');
  assert.equal(g2.closureKind, 'early');
  // Near = +38, Far = (850 - 600)*0.1 - 1 - 1 = +23 -> Total = +61
  assert.equal(g2.netPnl, 61);
  assert.equal(g2.eligible, false);

  // Case 3: both legs expired via closureEvidence -> closed, expiry=null, maxExpiry=FAR_EXPIRY, excluded from single-expiry series
  const farEvidence = {
    symbol: farSym,
    side: 'Buy',
    qty: '0.1',
    openTime: String(FRIDAY),
    closeTime: String(FAR_EXPIRY),
    avgEntryPrice: '600',
    totalPnl: '25',
    totalOpenFee: '1',
    totalCloseFee: '0',
    deliveryFee: '0',
  };
  const bothExpired: GroupInput = {
    ...openGroup,
    strategyStatus: 'closed',
    closureEvidence: {
      [`${nearSym}|Sell`]: [nearEvidence],
      [`${farSym}|Buy`]: [farEvidence],
    },
  };
  const r3 = buildPerformance({ groups: { g1: bothExpired }, executions: openFills, journal: {}, positions: [], samples: new Map(), sampleSeconds: 60 });
  const g3 = r3.groups[0]!;
  assert.equal(g3.status, 'closed');
  assert.equal(g3.netPnl, 63);
  assert.equal(g3.expiry, null);
  assert.equal(g3.maxExpiry, FAR_EXPIRY);
  assert.equal(g3.eligible, false);
  assert.equal(g3.exclusionReason, '跨到期日组合不纳入单一到期日综合统计');
  assert.deepEqual(r3.series, []);
});

test('跨到期日采样：performanceTick 对 expiry=null 但 maxExpiry 未过期的组合照常采样', async () => {
  const s = setup();
  try {
    await s.market.refresh();
    const nearShort = symbolOf(102_000, 'C', NEAR_DAY);
    const farLong = symbolOf(106_000, 'C', FAR_DAY);
    const plan = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'dddddddddddddddd',
      customLegs: [
        { symbol: nearShort, side: 'Sell', qty: '0.1' },
        { symbol: farLong, side: 'Buy', qty: '0.1' },
      ],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'custom-sample-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[started.taskId]!.status));
    await s.engine.reconcileOnce();
    await s.engine.performanceTick();
    const samples = s.store.samples();
    assert.ok((samples.get(started.taskId)?.length ?? 0) >= 1, '跨到期日持仓应产生收益采样点');

    // Rollback compatibility: reopen same options.sqlite and verify task & tracked state restore intact
    const reopened = openOptionsStore(join(s.dir, 'options.sqlite'));
    try {
      const restored = createOptionsEngine({
        client: createOptionsClient({ credentials: { apiKey: 'options-custom-key', apiSecret: 'options-custom-secret' }, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
        market: s.market,
        store: reopened,
        uid: UID,
        now: () => FRIDAY + HOUR_MS,
        notify: () => undefined,
        log: () => undefined,
        settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
      });
      assert.equal(restored.state().tasks[started.taskId]?.mode, 'ai_custom');
      assert.equal(restored.stateView().tracked.groupId, started.taskId);
      assert.equal(restored.stateView().tracked.legs.length, 2);
    } finally {
      reopened.close();
    }
  } finally {
    s.dispose();
  }
});

test('跨期裸卖 Put 与混合 Call+Put 最大亏损（P0-1）：反向 Put 日历绝不算 0，叠加 Call 错配', () => {
  // 1) Reverse Put calendar: Buy near 100k Put (T1) + Sell far 100k Put (T2) -> near Buy cannot cover far Sell
  const nearPut = makeRow(symbolOf(100_000, 'P', NEAR_DAY), 'Put', 100_000, EXPIRY, 400, 420, 410);
  const farPut = makeRow(symbolOf(100_000, 'P', FAR_DAY), 'Put', 100_000, FAR_EXPIRY, 760, 800, 780);
  const revPut = evaluateCustomCombo([nearPut, farPut], {
    legs: [
      { symbol: nearPut.symbol, side: 'Buy', qty: '0.1' },
      { symbol: farPut.symbol, side: 'Sell', qty: '0.1' },
    ],
    index: 100_000,
    estimates: DEFAULT_ESTIMATES,
    marketAt: FRIDAY,
  });
  assert.equal(revPut.riskType, 'naked_short');
  assert.equal(revPut.unboundedLoss, false);
  // Worst loss must reflect full 100_000 * 0.1 = $10,000 downside minus net credit (~$34), NEVER $0!
  assert.ok(revPut.maxLossUsd !== null && revPut.maxLossUsd > 9_900 && revPut.maxLossUsd < 10_050, `revPut.maxLossUsd=${revPut.maxLossUsd}`);

  // 2) Mixed naked short Put + cross-expiry covered Call diagonal -> sum Put downside + Call strike mismatch
  const nakedPut50k = makeRow(symbolOf(50_000, 'P', NEAR_DAY), 'Put', 50_000, EXPIRY, 200, 220, 210);
  const shortCall90k = makeRow(symbolOf(90_000, 'C', NEAR_DAY), 'Call', 90_000, EXPIRY, 11_000, 11_100, 11_050);
  const longCall110k = makeRow(symbolOf(110_000, 'C', FAR_DAY), 'Call', 110_000, FAR_EXPIRY, 1_500, 1_600, 1_550);
  const mixed = evaluateCustomCombo([nakedPut50k, shortCall90k, longCall110k], {
    legs: [
      { symbol: nakedPut50k.symbol, side: 'Sell', qty: '0.01' },
      { symbol: shortCall90k.symbol, side: 'Sell', qty: '0.5' },
      { symbol: longCall110k.symbol, side: 'Buy', qty: '0.5' },
    ],
    index: 100_000,
    estimates: DEFAULT_ESTIMATES,
    marketAt: FRIDAY,
  });
  assert.equal(mixed.riskType, 'naked_short');
  assert.equal(mixed.unboundedLoss, false);
  // Put downside = 500, Call mismatch = (110k - 90k)*0.5 = 10,000, minus net credit (~4,700) -> ~5,800 (>> 500!)
  assert.ok(mixed.maxLossUsd !== null && mixed.maxLossUsd > 5_000, `mixed.maxLossUsd=${mixed.maxLossUsd}`);
});

test('自定义组合 150 天最长到期上限（P1-1）与 30 秒计划期内重查（P2-2）', async () => {
  const s = setup();
  try {
    await s.market.refresh();
    // 1) Expiry > 150 days rejected with expiry_too_far (shift clock back 160d before FAR_EXPIRY)
    s.hooks.skewMs = -155 * DAY_MS;
    await s.market.refresh();
    await assert.rejects(
      s.engine.createPlan({
        operation: 'open',
        mode: 'ai_custom',
        proposalId: 'eeeeeeeeeeeeeeee',
        customLegs: [{ symbol: symbolOf(106_000, 'C', FAR_DAY), side: 'Buy', qty: '0.1' }],
        customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
      }),
      refused('expiry_too_far'),
    );

    // 2) recheckCustomProposal invoked in startTask blocks execution if proposal was ignored or tightened after plan creation
    s.hooks.skewMs = 0;
    await s.market.refresh();
    let allowRecheck = true;
    const store2 = openOptionsStore(join(s.dir, 'options-recheck.sqlite'));
    try {
      const engine2 = createOptionsEngine({
        client: createOptionsClient({ credentials: { apiKey: 'options-custom-key', apiSecret: 'options-custom-secret' }, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
        market: s.market,
        store: store2,
        uid: UID,
        now: () => s.market.snapshot()!.at,
        recheckCustomProposal: () => {
          if (!allowRecheck) throw new ContractError(409, 'proposal_inactive', '提案已忽略');
          return { customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false } };
        },
        settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
      });
      const plan = await engine2.createPlan({
        operation: 'open',
        mode: 'ai_custom',
        proposalId: '1111222233334444',
        customLegs: [{ symbol: symbolOf(102_000, 'C', NEAR_DAY), side: 'Buy', qty: '0.1' }],
        customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
      });
      allowRecheck = false;
      await assert.rejects(
        engine2.startTask({ planId: plan.planId, requestId: 'custom-recheck-01', confirmLive: true }),
        refused('proposal_inactive'),
      );
    } finally {
      store2.close();
    }
  } finally {
    s.dispose();
  }
});

test('多组并发持仓：AI 提案可叠加不重叠组合、拦截同合约/交易所持仓重叠、按 groupId 独立平仓与退役、收益归因无误且兼容回滚恢复', async () => {
  const s = setup();
  try {
    await s.market.refresh();
    const g1Near = symbolOf(102_000, 'C', NEAR_DAY);
    const g1Far = symbolOf(106_000, 'C', FAR_DAY);
    const g2Near = symbolOf(96_000, 'P', NEAR_DAY);
    const g2Far = symbolOf(92_000, 'P', FAR_DAY);
    const untrackedSym = symbolOf(104_000, 'C', NEAR_DAY);

    // 1) Open group 1
    const p1 = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'aaaa1111bbbb2222',
      customLegs: [
        { symbol: g1Near, side: 'Sell', qty: '0.1' },
        { symbol: g1Far, side: 'Buy', qty: '0.1' },
      ],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const t1 = await s.engine.startTask({ planId: p1.planId, requestId: 'multi-open-g1', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[t1.taskId]!.status));
    assert.equal(s.engine.state().tasks[t1.taskId]!.status, 'completed');
    assert.equal(s.engine.stateView().trackedGroups.length, 1);

    // 2) Traditional mode remains single-group exclusive while any tracked group is open
    await assert.rejects(
      s.engine.createPlan({ operation: 'open', mode: 'iron_condor', quantity: '0.1' }),
      refused('strategy_open'),
    );

    // 3) Overlapping symbol (same side or opposite side) with group 1 is rejected
    for (const side of ['Sell', 'Buy'] as const) {
      await assert.rejects(
        s.engine.createPlan({
          operation: 'open',
          mode: 'ai_custom',
          proposalId: 'cccc3333dddd4444',
          customLegs: [{ symbol: g1Near, side, qty: '0.1' }],
          customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: true },
        }),
        refused('symbol_overlap'),
      );
    }

    // 4) Untracked exchange position overlap is rejected via position_overlap
    s.fake.positions.set(untrackedSym, { symbol: untrackedSym, side: 'Buy', size: 0.1 });
    await assert.rejects(
      s.engine.createPlan({
        operation: 'open',
        mode: 'ai_custom',
        proposalId: 'eeee5555ffff6666',
        customLegs: [{ symbol: untrackedSym, side: 'Buy', qty: '0.1' }],
        customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: true },
      }),
      refused('position_overlap'),
    );
    s.fake.positions.delete(untrackedSym);

    // 5) Open group 2 concurrently with non-overlapping puts
    const p2 = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: '2222333344445555',
      customLegs: [
        { symbol: g2Near, side: 'Sell', qty: '0.1' },
        { symbol: g2Far, side: 'Buy', qty: '0.1' },
      ],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const t2 = await s.engine.startTask({ planId: p2.planId, requestId: 'multi-open-g2', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[t2.taskId]!.status));
    assert.equal(s.engine.state().tasks[t2.taskId]!.status, 'completed');
    const view2 = s.engine.stateView();
    assert.equal(view2.trackedGroups.length, 2);
    assert.equal(view2.tracked.legs.length, 4);

    // 6) With 2 groups open, close without groupId -> 409 group_required; unknown groupId -> 409 group_not_found
    await assert.rejects(s.engine.createPlan({ operation: 'close' }), refused('group_required'));
    await assert.rejects(s.engine.createPlan({ operation: 'close', groupId: 'nonexistent1234' }), refused('group_not_found'));

    // 7) Targeted close of group 1 leaves group 2 intact and keeps pmBaseline until all groups closed
    s.engine.state().pmBaseline = {
      capturedAt: FRIDAY,
      context: 'manual_open',
      accountIm: 100,
      accountMm: 50,
      assetIm: 100,
      assetMm: 50,
      contingency: 0,
      maxLossPriceMove: 0,
      maxLossIvShock: 0,
    };
    const cp1 = await s.engine.createPlan({ operation: 'close', groupId: t1.taskId });
    assert.equal(cp1.closeGroupId, t1.taskId);
    assert.deepEqual(cp1.legs.map(l => l.symbol).sort(), [g1Near, g1Far].sort());
    const ct1 = await s.engine.startTask({ planId: cp1.planId, requestId: 'multi-close-g1', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[ct1.taskId]!.status));
    assert.equal(s.engine.state().tasks[ct1.taskId]!.status, 'completed');
    assert.equal(s.engine.state().tasks[ct1.taskId]!.openingGroup, t1.taskId);
    assert.equal(s.engine.state().tasks[t1.taskId]!.strategyStatus, 'closed');
    assert.equal(s.engine.state().tasks[t2.taskId]!.strategyStatus, 'open');
    assert.equal(s.engine.stateView().trackedGroups.length, 1);
    assert.equal(s.engine.stateView().trackedGroups[0]!.groupId, t2.taskId);
    assert.notEqual(s.engine.state().pmBaseline, null, '仍有剩余跟踪组时不得清空 pmBaseline');

    // Performance accounts both groups cleanly with 0 issues
    await s.engine.performanceTick();
    const perf = s.engine.performanceView();
    const perfG1 = perf.groups.find(g => g.id === t1.taskId)!;
    const perfG2 = perf.groups.find(g => g.id === t2.taskId)!;
    assert.equal(perfG1.status, 'closed');
    assert.deepEqual(perfG1.issues, []);
    assert.equal(perfG2.status, 'open');
    assert.deepEqual(perfG2.issues, []);

    // 8) Close remaining group 2 (omitting groupId works when only 1 group remains) -> clears pmBaseline
    const cp2 = await s.engine.createPlan({ operation: 'close' });
    assert.equal(cp2.closeGroupId, t2.taskId);
    const ct2 = await s.engine.startTask({ planId: cp2.planId, requestId: 'multi-close-g2', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[ct2.taskId]!.status));
    assert.equal(s.engine.stateView().trackedGroups.length, 0);
    assert.equal(s.engine.state().pmBaseline, null);

    // 9) Rollback-then-reupgrade drift detection on restore(): if old version mutated state.tracked without updating trackedGroups,
    // restore rebuilds trackedGroups from state.tracked
    const driftDoc = structuredClone(s.engine.state());
    driftDoc.tracked = { groupId: t2.taskId, sizes: { [`${g2Far}|Buy`]: '0.1' } };
    driftDoc.trackedGroups = { [t1.taskId]: { [`${g1Near}|Sell`]: '0.1' } };
    const driftStorePath = join(s.dir, 'options-drift.sqlite');
    const driftStore = openOptionsStore(driftStorePath);
    try {
      driftStore.save(driftDoc);
      const restored = createOptionsEngine({
        client: createOptionsClient({ credentials: { apiKey: 'options-custom-key', apiSecret: 'options-custom-secret' }, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
        market: s.market,
        store: driftStore,
        uid: UID,
        now: () => s.market.snapshot()!.at,
        settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
      });
      assert.deepEqual(restored.state().trackedGroups, { [t2.taskId]: { [`${g2Far}|Buy`]: '0.1' } });
    } finally {
      driftStore.close();
    }
  } finally {
    s.dispose();
  }
});

test('多组并发失败路径与边界：pmBaseline 保护与失败回清、startTask 重叠竞态、原型键防御、重启恢复归属与退役故障隔离', async () => {
  const s = setup();
  try {
    s.fake.marginMode = 'PORTFOLIO_MARGIN';
    await s.market.refresh();
    const g1Near = symbolOf(102_000, 'C', NEAR_DAY);
    const g1Far = symbolOf(106_000, 'C', FAR_DAY);
    const g2Near = symbolOf(96_000, 'P', NEAR_DAY);
    const g2Far = symbolOf(92_000, 'P', FAR_DAY);
    const raceSym = symbolOf(104_000, 'C', NEAR_DAY);
    const g3Sym = symbolOf(108_000, 'C', FAR_DAY);

    // 1) Empty-account failed open clears transient pmBaseline
    const pFail = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'f001111122223333',
      customLegs: [{ symbol: g1Near, side: 'Buy', qty: '0.1' }],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    s.fake.modes.set(g1Near, 'rest');
    const tFail = await s.engine.startTask({ planId: pFail.planId, requestId: 'fail-open-pm-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[tFail.taskId]!.status));
    assert.equal(s.engine.state().tasks[tFail.taskId]!.status, 'failed');
    assert.equal(s.engine.stateView().trackedGroups.length, 0);
    assert.equal(s.engine.state().pmBaseline, null, '空仓开仓零成交失败后应回清 pmBaseline');
    s.fake.modes.delete(g1Near);

    // 2) Open group 1 captures pmBaseline; opening group 2 concurrently preserves existing pmBaseline
    const p1 = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'f002111122223333',
      customLegs: [
        { symbol: g1Near, side: 'Sell', qty: '0.1' },
        { symbol: g1Far, side: 'Buy', qty: '0.1' },
      ],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const t1 = await s.engine.startTask({ planId: p1.planId, requestId: 'pm-keep-g1', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[t1.taskId]!.status));
    assert.equal(s.engine.state().tasks[t1.taskId]!.status, 'completed');
    assert.notEqual(s.engine.state().pmBaseline, null);
    s.engine.state().pmBaseline = { ...s.engine.state().pmBaseline!, accountIm: 777 };

    const p2 = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'f003111122223333',
      customLegs: [
        { symbol: g2Near, side: 'Sell', qty: '0.1' },
        { symbol: g2Far, side: 'Buy', qty: '0.1' },
      ],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const t2 = await s.engine.startTask({ planId: p2.planId, requestId: 'pm-keep-g2', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[t2.taskId]!.status));
    assert.equal(s.engine.state().tasks[t2.taskId]!.status, 'completed');
    assert.equal(s.engine.state().pmBaseline?.accountIm, 777, '并发加开第二组时不得覆盖已有 pmBaseline');

    // 3) startTask race: exchange position appears after createPlan -> rejected with position_overlap
    const pRace = await s.engine.createPlan({
      operation: 'open',
      mode: 'ai_custom',
      proposalId: 'f004111122223333',
      customLegs: [{ symbol: raceSym, side: 'Buy', qty: '0.1' }],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    s.fake.positions.set(`${raceSym}|Sell`, { symbol: raceSym, side: 'Sell', size: 0.1 });
    await assert.rejects(
      s.engine.startTask({ planId: pRace.planId, requestId: 'race-overlap-01', confirmLive: true }),
      refused('position_overlap'),
    );
    s.fake.positions.delete(`${raceSym}|Sell`);

    // 4) Prototype property name like "constructor" must be rejected as group_not_found
    await assert.rejects(
      s.engine.createPlan({ operation: 'close', groupId: 'constructor' }),
      refused('group_not_found'),
    );

    // 5) Multi-group restart recovery: close group 1 with 2nd leg invisible -> restart -> reconcileOnce closes ONLY group 1
    const cp1 = await s.engine.createPlan({ operation: 'close', groupId: t1.taskId });
    s.fake.modes.set(g1Far, 'invisible');
    const ct1 = await s.engine.startTask({ planId: cp1.planId, requestId: 'recover-close-g1', confirmLive: true });
    await until(() => s.engine.state().tasks[ct1.taskId]!.status === 'recovery_needed');
    s.fake.modes.delete(g1Far);

    const pendingLinks = Object.entries(s.engine.state().journal)
      .filter(([, entry]) => entry.taskId === ct1.taskId && !entry.terminal)
      .map(([link]) => link);
    assert.ok(pendingLinks.length >= 1, '应至少有一条未决平仓委托');
    for (const link of pendingLinks) {
      const order = s.fake.orders.get(link);
      assert.ok(order, `应存在挂单 ${link}`);
      s.fake.fillRemaining(order);
      order.visible = true;
    }

    s.store.close();
    const reopened = openOptionsStore(join(s.dir, 'options.sqlite'));
    try {
      const restored = createOptionsEngine({
        client: createOptionsClient({ credentials: { apiKey: 'options-custom-key', apiSecret: 'options-custom-secret' }, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
        market: s.market,
        store: reopened,
        uid: UID,
        now: () => s.market.snapshot()!.at,
        notify: () => undefined,
        log: () => undefined,
        sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
        pollMs: 20,
        settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
      });
      await restored.reconcileOnce();
      assert.equal(restored.state().tasks[ct1.taskId]!.status, 'completed');
      assert.equal(restored.state().tasks[t1.taskId]!.strategyStatus, 'closed');
      assert.equal(restored.state().tasks[t2.taskId]!.strategyStatus, 'open');
      assert.deepEqual(restored.stateView().trackedGroups.map(g => g.groupId), [t2.taskId]);

      // 6) Multi-group retireClosedPositions fault isolation: corrupt row on group 2 does NOT block group 3 from retiring
      await s.market.refresh();
      const p3 = await restored.createPlan({
        operation: 'open',
        mode: 'ai_custom',
        proposalId: 'f005111122223333',
        customLegs: [{ symbol: g3Sym, side: 'Buy', qty: '0.1' }],
        customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
      });
      const t3 = await restored.startTask({ planId: p3.planId, requestId: 'retire-iso-g3', confirmLive: true });
      await until(() => TERMINAL.includes(restored.state().tasks[t3.taskId]!.status));
      assert.equal(restored.state().tasks[t3.taskId]!.status, 'completed');
      assert.equal(restored.stateView().trackedGroups.length, 2);

      // Remove both groups from exchange positions; group 2 gets a corrupt closed-position row, group 3 gets valid evidence
      s.hooks.skewMs += HOUR_MS;
      await s.market.refresh();
      s.fake.positions.delete(`${g2Near}|Sell`);
      s.fake.positions.delete(`${g2Far}|Buy`);
      s.fake.positions.delete(`${g3Sym}|Buy`);
      const nowTs = s.market.snapshot()!.at;
      const t2Accepted = restored.state().tasks[t2.taskId]!.acceptedAt;
      const t3Accepted = restored.state().tasks[t3.taskId]!.acceptedAt;
      s.fake.closed.push(
        { symbol: g2Near, side: 'Sell', qty: '0', openTime: String(t2Accepted + 1_000), closeTime: String(nowTs - 1_000), orderId: 'bad-g2-row' },
        { symbol: g3Sym, side: 'Buy', qty: '0.1', openTime: String(t3Accepted + 1_000), closeTime: String(nowTs - 500), orderId: 'ok-g3-row', avgEntryPrice: '100', totalPnl: '12', totalOpenFee: '0.5', totalCloseFee: '0.5', deliveryFee: '0' },
      );

      await restored.reconcileOnce();
      assert.equal(restored.state().tasks[t3.taskId]!.strategyStatus, 'closed', '健康组 g3 应正常退役，不受 g2 坏数据阻塞');
      assert.equal(restored.state().tasks[t2.taskId]!.strategyStatus, 'open', '坏数据组 g2 应保留跟踪');
      assert.deepEqual(restored.stateView().trackedGroups.map(g => g.groupId), [t2.taskId]);
      assert.match(restored.stateView().positionsError ?? '', /平仓历史的数量或时间无效/, '异常组错误须继续向上暴露');
    } finally {
      reopened.close();
    }
  } finally {
    s.dispose();
  }
});

for (const changing of [false, true]) test('多组退役：预算用尽后仍核实健康组并保留保证金基线，' + (changing ? '原后继恢复持仓' : '候选组不变'), async t => {
  const s = setup();
  try {
    s.fake.marginMode = 'PORTFOLIO_MARGIN';
    await s.market.refresh();
    const open = async (symbol: string, requestId: string) => {
      const plan = await s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: [{ symbol, side: 'Buy', qty: '0.1' }] });
      const { taskId } = await s.engine.startTask({ planId: plan.planId, requestId, confirmLive: true });
      await until(() => TERMINAL.includes(s.engine.state().tasks[taskId]!.status));
      assert.equal(s.engine.state().tasks[taskId]!.status, 'completed');
      return taskId;
    };
    const slow = symbolOf(98_000, 'P', NEAR_DAY), fast = symbolOf(102_000, 'C', FAR_DAY);
    const first = await open(slow, 'retire-slow-01'), second = await open(fast, 'retire-fast-02');
    const middle = symbolOf(96_000, 'P', NEAR_DAY);
    const transient = changing ? await open(middle, 'retire-temp-03') : null;
    const state = s.engine.state();
    state.tasks[first]!.acceptedAt -= 150 * DAY_MS;
    const accepted = state.tasks[second]!.acceptedAt;
    if (transient) state.tasks[transient]!.acceptedAt = accepted - 5000;
    const baseline = state.pmBaseline;
    assert.ok(baseline);
    s.hooks.skewMs += HOUR_MS;
    s.fake.positions.clear();
    s.fake.closed.push({ symbol: fast, side: 'Buy', qty: '0.1', openTime: String(accepted), closeTime: String(accepted + 1_000), orderId: 'closed-fast' });

    // Advance only the retirement deadline. All reads use the real client against FakeOptions.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let clock = 0, deadline = 0, budget = new AbortController();
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      if (ms !== 120_000) return timeout(ms);
      deadline = clock + ms;
      budget = new AbortController();
      return budget.signal;
    });
    const fetch = s.fake.fetch;
    const visited: string[] = [];
    let positionsRead = 0;
    s.fake.fetch = async (url, init) => {
      const request = new URL(url);
      if (request.pathname === '/v5/position/list') positionsRead++;
      if (request.pathname === '/v5/position/get-closed-positions') {
        const symbol = request.searchParams.get('symbol')!;
        visited.push(symbol);
        if (symbol === slow) clock += 6_000;
        if (clock >= deadline) {
          budget.abort();
          throw budget.signal.reason;
        }
      }
      return fetch(url, init);
    };
    await s.engine.reconcileOnce();
    assert.deepEqual(visited, Array(20).fill(slow));
    assert.equal(state.tasks[second]!.strategyStatus, 'open');
    if (transient) s.fake.positions.set(middle, { symbol: middle, side: 'Buy', size: 0.1 });
    visited.length = 0;
    positionsRead = 0;
    await s.engine.reconcileOnce();
    assert.equal(visited[0], fast);
    assert.equal(positionsRead, 2);
    assert.equal(state.tasks[second]!.strategyStatus, 'closed');
    assert.equal(state.tasks[first]!.strategyStatus, 'open');
    assert.deepEqual(state.pmBaseline, baseline);
    assert.match(s.engine.stateView().positionsError ?? '', /平仓历史失败/);
  } finally {
    await s.engine.close();
    s.dispose();
  }
});

test('manual_custom 预览、永续缩放与端到端边界：固定目标按实际成交比例缩放、不污染 AI 提案、并发多组与平仓提醒', async () => {
  assert.equal(isCustomMode('ai_custom'), true);
  assert.equal(isCustomMode('manual_custom'), true);
  assert.equal(isCustomMode('iron_condor'), false);
  const inst = { qtyStep: '0.001', minQty: '0.001', maxQty: '100', tick: '0.1' };
  assert.deepEqual(sizeFixedHedge('0.73', '2', '2', 'Sell', '0', inst), { targetQty: '0.73', orderQty: '0.73', note: null });
  assert.deepEqual(sizeFixedHedge('0.73', '1', '2', 'Sell', '0', inst), { targetQty: '0.365', orderQty: '0.365', note: null });
  assert.deepEqual(sizeFixedHedge('0.73', '1', '2', 'Sell', '-0.2', inst), { targetQty: '0.365', orderQty: '0.165', note: '已有 BTC 永续空单 0.2，只补差额' });
  assert.throws(() => sizeFixedHedge('2.1', '1', '2', 'Sell', '0', inst), /不能超过期权各腿计划数量之和/);

  const s = setup({ maxRiskUsd: 25_000, maxMarginUsd: 50_000 });
  try {
    s.fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    await s.market.refresh();
    const putSell = symbolOf(98_000, 'P', NEAR_DAY);
    const putBuy = symbolOf(94_000, 'P', NEAR_DAY);
    const callSell = symbolOf(102_000, 'C', FAR_DAY);
    const callBuy = symbolOf(106_000, 'C', FAR_DAY);
    const legs = [
      { symbol: putSell, side: 'Sell' as const, qty: '1' },
      { symbol: putBuy, side: 'Buy' as const, qty: '1' },
    ];

    // 1) customPreview checks single expiry, Greeks, and riskProblem on oversized hedge or stale chain
    const okPreview = s.engine.customPreview({ legs, hedge: { side: 'Sell', qty: '0.73' } });
    assert.equal(okPreview.preview.mode, 'manual_custom');
    assert.equal(okPreview.preview.crossExpiry, false);
    assert.equal(okPreview.preview.plannedOptionQty, '2');
    assert.equal(okPreview.riskProblem, null);
    assert.ok(okPreview.preview.greeks.delta !== null);
    assert.equal(s.engine.customPreview({ legs, hedge: { side: 'Sell', qty: '2.01' } }).riskProblem !== null, true);

    // Expired chain is refused by customPreview
    s.hooks.skewMs = 60_000;
    assert.throws(() => s.engine.customPreview({ legs }), refused('market_stale'));
    s.hooks.skewMs = 0;

    // 2) createPlan rejects hedge > plannedOptionQty, missing permission, and two-way perp mode
    await assert.rejects(
      s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: legs, customHedge: { side: 'Sell', qty: '2.1' } }),
      refused('hedge_qty'),
    );
    s.fake.permissions = { ContractTrade: [], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    await assert.rejects(
      s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: legs, customHedge: { side: 'Sell', qty: '0.73' } }),
      refused('hedge_permission'),
    );
    s.fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    s.fake.perpIdx = 1;
    await assert.rejects(
      s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: legs, customHedge: { side: 'Sell', qty: '0.73' } }),
      refused('hedge_unavailable'),
    );
    s.fake.perpIdx = 0;

    // 3) Full fill opens option legs first (Buy -> Sell), then sells fixed 0.73 BTCUSDT IOC
    const p1 = await s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: legs, customHedge: { side: 'Sell', qty: '0.73' } });
    assert.equal(p1.mode, 'manual_custom');
    assert.equal(p1.hedge?.fixedTargetQty, '0.73');
    assert.equal(p1.hedge?.plannedOptionQty, '2');
    assert.equal(p1.hedge?.orderQty, '0.73');
    const t1 = await s.engine.startTask({ planId: p1.planId, requestId: 'manual-custom-open-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[t1.taskId]!.status));
    const task1 = s.engine.state().tasks[t1.taskId]!;
    assert.equal(task1.status, 'completed');
    assert.equal(task1.mode, 'manual_custom');
    assert.equal(task1.aiProposalId, undefined);
    assert.equal(task1.hedge?.status, 'filled');
    assert.equal(task1.hedge?.targetQty, '0.73');
    assert.equal(task1.hedge?.filledQty, '0.73');
    assert.equal(s.fake.perpSize, -0.73);
    assert.match(hedgeText(task1.hedge!), /固定目标 0\.73 BTC.*0\.73 BTCUSDT 已成交/);

    // 4) Concurrent second manual_custom group (naked short Call allowed + taker IOC) with partial fill scales perp proportionally
    // Set putSell to rest -> putBuy fills (1 of 2), putSell times out -> actual=1 / planned=2 -> perp target = 0.73 * 1 / 2 = 0.365
    // Use different strikes on FAR_DAY so there is no overlap with group 1
    s.fake.modes.set(callSell, 'rest');
    const g2Legs = [
      { symbol: callSell, side: 'Sell' as const, qty: '1' },
      { symbol: callBuy, side: 'Buy' as const, qty: '1' },
    ];
    // Existing overlap with group 1 is rejected even in manual_custom
    await assert.rejects(
      s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: [{ symbol: putSell, side: 'Buy', qty: '1' }] }),
      refused('symbol_overlap'),
    );
    s.fake.perpSize = 0; // reset perp for clean scale verification
    const p2 = await s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: g2Legs, customHedge: { side: 'Buy', qty: '0.73' } });
    const t2 = await s.engine.startTask({ planId: p2.planId, requestId: 'manual-custom-partial-02', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[t2.taskId]!.status));
    const task2 = s.engine.state().tasks[t2.taskId]!;
    assert.equal(task2.status, 'partial');
    assert.equal(task2.hedge?.status, 'filled');
    assert.equal(task2.hedge?.optionQty, '1');
    assert.equal(task2.hedge?.targetQty, '0.365');
    assert.equal(task2.hedge?.filledQty, '0.365');
    assert.equal(s.fake.perpSize, 0.365);

    // 5) Closing group 1 leaves perp untouched and emits manual perpetual close reminder in Feishu
    const closeP1 = await s.engine.createPlan({ operation: 'close', groupId: t1.taskId });
    assert.equal(closeP1.closeGroupId, t1.taskId);
    const closeT1 = await s.engine.startTask({ planId: closeP1.planId, requestId: 'manual-custom-close-01', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[closeT1.taskId]!.status));
    assert.equal(s.engine.state().tasks[closeT1.taskId]!.status, 'completed');
    assert.equal(s.fake.perpSize, 0.365, '平仓绝不自动动永续');
    assert.match(s.notes.at(-1)!, /开仓时卖出的 0\.73 BTC 永续不会自动平仓，请手动处理/);
    // Performance ledger ignores perpetual trades and tracks manual_custom options cleanly
    await s.engine.performanceTick();
    const perfG1 = s.engine.performanceView().groups.find(g => g.id === t1.taskId)!;
    assert.equal(perfG1.strategyMode, 'manual_custom');
    assert.deepEqual(perfG1.issues, []);
    assert.equal(perfG1.closureKind, 'early');
  } finally {
    s.dispose();
  }
});

test('manual_custom 失败路径与永续守卫：零成交/停止/未确认不发永续、结果未知重启核对、不调用 AI 重开钩子', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'options-manual-guard-'));
  const started = Date.now();
  const now = () => FRIDAY + (Date.now() - started);
  const fake = new FakeOptions(now);
  fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
  const client = createOptionsClient({ credentials: { apiKey: 'k', apiSecret: 's' }, fetchImpl: async (u, i) => fake.fetch(u, i) });
  const market = createOptionMarket(client, { now });
  let activeStore: OptionsStore | null = openOptionsStore(join(dir, 'options.sqlite'));
  const store = activeStore;
  let recheckCalls = 0;
  let reopenCalls = 0;
  const fakeAi = {
    markExecuted() {},
    markCloseExecuted() {},
    reopenUnfilled() { reopenCalls++; },
    resolveOpenProposal() { recheckCalls++; return {}; },
  } as unknown as OptionsAiService;
  const hooks = optionsAiHooks(() => fakeAi);
  const make = (s: OptionsStore) => createOptionsEngine({
    client, market, store: s, uid: UID, now, notify: () => undefined, log: () => undefined,
    ...hooks,
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40,
    settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  let engine = make(store);
  let lowMarginEngine: OptionsEngine | null = null;
  try {
    await market.refresh();
    const putSell = symbolOf(98_000, 'P', NEAR_DAY);
    const putBuy = symbolOf(94_000, 'P', NEAR_DAY);
    const callNaked = symbolOf(104_000, 'C', NEAR_DAY);

    // 1) Zero option fill -> perp skipped, zero perp orders
    fake.modes.set(putBuy, 'rest');
    const pZero = await engine.createPlan({
      operation: 'open', mode: 'manual_custom',
      customLegs: [{ symbol: putBuy, side: 'Buy', qty: '1' }],
      customHedge: { side: 'Sell', qty: '0.5' },
    });
    const tZero = await engine.startTask({ planId: pZero.planId, requestId: 'manual-zero-fill-01', confirmLive: true });
    await until(() => TERMINAL.includes(engine.state().tasks[tZero.taskId]!.status));
    assert.equal(engine.state().tasks[tZero.taskId]!.status, 'failed');
    assert.equal(engine.state().tasks[tZero.taskId]!.hedge?.status, 'skipped');
    assert.equal(fake.perpCreates.length, 0);
    assert.equal(recheckCalls, 0);
    assert.equal(reopenCalls, 0);
    fake.modes.clear();

    // 2) Manual stop during option order -> perp skipped
    fake.modes.set(putBuy, 'rest');
    const pStop = await engine.createPlan({
      operation: 'open', mode: 'manual_custom',
      customLegs: [{ symbol: putBuy, side: 'Buy', qty: '1' }],
      customHedge: { side: 'Sell', qty: '0.5' },
    });
    const tStop = await engine.startTask({ planId: pStop.planId, requestId: 'manual-stop-01', confirmLive: true });
    await until(() => fake.orders.size > 0);
    engine.stopTask(tStop.taskId);
    await until(() => TERMINAL.includes(engine.state().tasks[tStop.taskId]!.status));
    assert.equal(engine.state().tasks[tStop.taskId]!.status, 'stopped');
    assert.equal(engine.state().tasks[tStop.taskId]!.hedge?.status, 'skipped');
    assert.equal(fake.perpCreates.length, 0);
    fake.modes.clear();

    // 3) Unconfirmed option order (invisible) -> perp skipped, task recovery_needed
    fake.modes.set(putBuy, 'invisible');
    const pInv = await engine.createPlan({
      operation: 'open', mode: 'manual_custom',
      customLegs: [{ symbol: putBuy, side: 'Buy', qty: '1' }],
      customHedge: { side: 'Sell', qty: '0.5' },
    });
    const tInv = await engine.startTask({ planId: pInv.planId, requestId: 'manual-invisible-01', confirmLive: true });
    await until(() => engine.state().tasks[tInv.taskId]!.status === 'recovery_needed');
    assert.equal(engine.state().tasks[tInv.taskId]!.hedge?.status, 'skipped');
    assert.equal(fake.perpCreates.length, 0);
    // Clean up invisible order so engine settles tInv and becomes idle again
    for (const order of fake.orders.values()) order.visible = true;
    fake.modes.clear();
    await engine.reconcileOnce();
    assert.equal(engine.state().tasks[tInv.taskId]!.status, 'failed');
    assert.equal(engine.stateView().trackedGroups.length, 0);

    // 4) Naked short Call allowed in manual_custom + perp lost reply recovers safely across restart without double-ordering
    fake.perpMode = 'lost';
    fake.perpVisible = false;
    const pLost = await engine.createPlan({
      operation: 'open', mode: 'manual_custom',
      customLegs: [{ symbol: callNaked, side: 'Sell', qty: '1' }],
      customHedge: { side: 'Buy', qty: '0.45' },
    });
    assert.equal(pLost.unboundedLoss, true);
    const tLost = await engine.startTask({ planId: pLost.planId, requestId: 'manual-perp-lost-01', confirmLive: true });
    await until(() => engine.state().tasks[tLost.taskId]!.status === 'recovery_needed');
    assert.equal(engine.state().tasks[tLost.taskId]!.hedge?.status, 'unknown');
    assert.equal(fake.perpCreates.length, 1);
    await engine.close();
    store.close();
    activeStore = null;

    const reopenedStore = openOptionsStore(join(dir, 'options.sqlite'));
    activeStore = reopenedStore;
    engine = make(reopenedStore);
    fake.perpVisible = true;
    await engine.reconcileOnce();
    const settled = engine.state().tasks[tLost.taskId]!;
    assert.equal(settled.status, 'completed');
    assert.equal(settled.hedge?.status, 'filled');
    assert.equal(settled.hedge?.filledQty, '0.45');
    assert.equal(fake.perpCreates.length, 1, '重启恢复不得重发永续单');

    // 5) Risk / margin cap and taker execution refusal check
    lowMarginEngine = createOptionsEngine({
      client, market, store: reopenedStore, uid: UID, now, notify: () => undefined, log: () => undefined,
      settings: { maxRiskUsd: 50, maxMarginUsd: 50, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
    });
    await assert.rejects(
      lowMarginEngine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: [{ symbol: putSell, side: 'Sell', qty: '1' }] }),
      refused('risk_limit'),
    );
  } finally {
    await lowMarginEngine?.close();
    await engine.close();
    activeStore?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
