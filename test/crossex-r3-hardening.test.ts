import { executionPrices } from '../src/crossex/maker-market.ts';
import { koreaCondition, koreaView } from '../src/crossex/korea.ts';
import { isDueAutoRebalance, parseRebalanceConfig } from '../src/crossex/rebalance.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createCatalog } from '../src/crossex/catalog.ts';
import { createClient, OrderEvidence, OrderRejected } from '../src/crossex/client.ts';
import { privateReads, watchEvidence } from '../src/crossex/evidence.ts';
import { absentAfter, conflictHandoffAfter, markRestart, verifyLeverage, type Runtime } from '../src/crossex/execution.ts';
import { computePairPricing, estimatePairBatchUsd, executePairBatch, reconcileGenericPending } from '../src/crossex/generic-exec.ts';
import { D, parsePlan, requireBalanceReady, requireLeverageReady, requirePlan } from '../src/crossex/guards.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import { createMarket, type Market, type Quote, type Rule, type Tier } from '../src/crossex/market.ts';
import { accountLevFor, isLegacyKoruPair, PAIR_PRESETS, pairKey, parsePairConfig } from '../src/crossex/pair.ts';
import {
  computeRebalanceMetrics,
  computeSafeTierCapUsd,
  DEFAULT_REBALANCE_CONFIG,
  emptyRebalanceState,
  executeRebalance,
  MAX_CONSECUTIVE_ZERO_FILLS,
  rebalanceAbsentAfter,
  rebalanceConflictHandoffAfter,
  resolvePendingRebalance,
  verifyHandoffRebalanceConflict,
  verifyMissingRebalance,
} from '../src/crossex/rebalance.ts';
import { openCrossEx, type CrossExL205CheckInput } from '../src/crossex/service.ts';
import type { Account, CrossExClient, Intent, Order, PairConfig, Plan, Trade, Venue } from '../src/crossex/types.ts';

const defaultTiers: Tier[] = [
  { min: '0', max: '10000', maintenance: '0.01', deduction: '0', leverage: '25' },
  { min: '10000', max: '50000', maintenance: '0.02', deduction: '100', leverage: '20' },
  { min: '50000', max: '200000', maintenance: '0.05', deduction: '1600', leverage: '10' },
];

function ruleOf(overrides: Partial<Rule> = {}): Rule {
  return {
    supportRpi: true,
    supportCross: true,
    step: '0.1',
    tick: '0.01',
    min: '0.1',
    minNotional: '5',
    maxLimit: '10000',
    maxMarket: '5000',
    defaultLeverage: '20',
    tiers: defaultTiers,
    ...overrides,
  };
}

function quoteOf(venue: Venue, symbol: string, mid: string, at: number, rule = ruleOf(), overrides: Partial<Quote> = {}): Quote {
  const m = new D(mid);
  const bid = m.minus('0.01').toFixed();
  const ask = m.plus('0.01').toFixed();
  return {
    venue,
    symbol,
    quoteCoin: symbol.endsWith('_USDC') ? 'USDC' : 'USDT',
    at,
    bids: [[bid, '5000'], [m.minus('0.05').toFixed(), '10000']],
    asks: [[ask, '5000'], [m.plus('0.05').toFixed(), '10000']],
    bid,
    ask,
    mark: mid,
    markAt: at,
    funding: '0.0001',
    nextFunding: at + 3_600_000,
    rule,
    ruleAt: at,
    capacity: '1000000',
    capacityAt: at,
    capacityError: null,
    error: null,
    ...overrides,
  };
}

function accountOf(at: number, overrides: Partial<Account> = {}): Account {
  return {
    uid: '1001',
    at,
    equity: '50000',
    initialMargin: '1000',
    maintenanceMargin: '200',
    initialMarginRate: '5',
    maintenanceMarginRate: '20',
    available: '40000',
    leverage: { GATE: '25', BINANCE: '20', OKX: '20' },
    leverageBySymbol: {
      GATE_FUTURE_KORU_USDT: '25',
      BINANCE_FUTURE_KORU_USDT: '20',
      OKX_FUTURE_KORU_USDT: '20',
      GATE_FUTURE_EWY_USDT: '20',
      BINANCE_FUTURE_EWY_USDT: '20',
      BYBIT_FUTURE_EWY_USDC: '20',
      HYPERLIQUID_FUTURE_EWY_USDC: '20',
    },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {
      GATE_FUTURE_KORU_USDT: '0',
      BINANCE_FUTURE_KORU_USDT: '0',
      OKX_FUTURE_KORU_USDT: '0',
      GATE_FUTURE_EWY_USDT: '0',
    },
    assetPrices: { USDT: '1', USDC: '1.0002' },
    assetCoins: ['USDT', 'USDC'],
    openOrders: [],
    risks: {},
    risksBySymbol: {},
    openBlocked: null,
    positionVersion: 'v1',
    ...overrides,
  };
}

const EWY_PAIR: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
const LEGACY_PAIR: PairConfig = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x')!;

function basePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    mode: 'fok',
    action: 'open',
    short: 'BINANCE',
    pair: EWY_PAIR,
    qty: '10',
    slice: '10',
    intervalSec: 60,
    spreadBps: '0',
    slippageBps: '20',
    capital: '100000',
    gateLeverage: '20',
    shortLeverage: '20',
    legALeverage: '20',
    legBLeverage: '20',
    feeBps: '5',
    dividend: '0',
    ...overrides,
  };
}

// ============================================================================
// P0-3
// ============================================================================
test('P0-3: balancePreview/balance/requireBalanceReady 硬拒非 legacy 组合与非 legacy 持仓，且通用失败文案不再推荐一键平衡', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p03-'));
  let clock = Date.parse('2026-12-19T14:00:00Z');
  let placeCalls = 0;
  const livePos: Record<string, string> = {
    GATE_FUTURE_KORU_USDT: '0',
    BINANCE_FUTURE_KORU_USDT: '-100',
    OKX_FUTURE_KORU_USDT: '0',
    GATE_FUTURE_EWY_USDT: '300',
  };

  // 先在账本中写入非 legacy 任务与持仓，再启动 service 验证 balancePreview 与 command('balance') 均 409 拒绝
  const seed = openLedger(dir, () => {});
  seed.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp-placeholder' };
    s.activePair = EWY_PAIR;
    s.owned = { GATE: '0', BINANCE: '-100', OKX: '0' };
    s.ownedBySymbol = { ...livePos };
    s.job = {
      id: 'job-non-legacy',
      plan: basePlan({ qty: '100', slice: '100' }),
      status: 'review',
      message: '存在残腿',
      done: '100',
      batches: 1,
      nextAt: null,
      createdAt: clock,
      validUntil: clock + 86_400_000,
      updatedAt: clock,
      pending: null,
      lastOrders: [],
    };
  });
  // 1. 直接验证 requireBalanceReady 拒绝非 legacy 计划
  assert.throws(
    () => requireBalanceReady(seed.state, accountOf(clock, { positions: { GATE: '0', BINANCE: '-100', OKX: '0' }, positionsBySymbol: { ...livePos } }), clock, 'reduce'),
    /非 legacy 合约委托不能写入 legacy 归属/,
  );
  // 2. 即使计划是 legacy，但 ownedBySymbol 存在非零非 legacy 持仓也必须 409 硬拒
  seed.update(s => {
    s.job!.plan = basePlan({ pair: LEGACY_PAIR, short: 'BINANCE', qty: '10', slice: '10' });
    s.owned = { GATE: '10', BINANCE: '0', OKX: '0' };
    s.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '10', BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '5' };
  });
  assert.throws(
    () => requireBalanceReady(seed.state, accountOf(clock, {
      positions: { GATE: '10', BINANCE: '0', OKX: '0' },
      positionsBySymbol: { GATE_FUTURE_KORU_USDT: '10', BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '5' },
    }), clock, 'reduce'),
    /非 legacy 合约委托不能写入 legacy 归属/,
  );
  seed.close();
  rmSync(dir, { recursive: true, force: true });

  // 3. 完整 openCrossEx：非 legacy 任务（BN KORU 空 + Gate EWY 多）调用 balancePreview 409 硬拒，零下单
  const dir2 = mkdtempSync(join(tmpdir(), 'cx-p03-svc-'));
  const svc = openCrossEx({
    dir: dir2,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
    },
    clientFactory: () => ({
      async account() {
        return accountOf(clock, {
          positions: { GATE: '0', BINANCE: livePos.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
          positionsBySymbol: { ...livePos },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        placeCalls++;
        // 第一腿成交，第二腿拒绝制造非 legacy 残腿 review
        if (intent.symbol === 'BINANCE_FUTURE_KORU_USDT') {
          livePos.BINANCE_FUTURE_KORU_USDT = '-10';
          return '91001';
        }
        throw new OrderRejected('拒单');
      },
      async lookup(intent) {
        if (intent.symbol === 'BINANCE_FUTURE_KORU_USDT') {
          return { ...intent, id: '91001', at: clock, terminal: true, filled: intent.qty, average: '100', status: 'FILLED' };
        }
        return null;
      },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir2, { recursive: true, force: true }); });
  // 初始空仓绑定
  livePos.BINANCE_FUTURE_KORU_USDT = '0';
  livePos.GATE_FUTURE_EWY_USDT = '0';
  await svc.command('setup', {
    confirm: true, requestId: 'p03-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const prev = await svc.preview(basePlan({ qty: '10', slice: '10' }), 'tester');
  await svc.command('start', { confirm: true, requestId: 'p03-start', previewId: prev.previewId, mode: 'fok' }, 'tester');
  await svc.tick();
  const st = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  assert.equal(st.job?.status, 'review');
  // 通用对冲失败文案不得推荐一键平衡
  assert.equal(st.job?.message.includes('一键平衡'), false);
  const callsBefore = placeCalls;
  await assert.rejects(
    () => svc.balancePreview({ strategy: 'reduce', slippageBps: '20' }, 'tester'),
    /名义配比组合请使用调仓卡片对齐/,
  );
  assert.equal(placeCalls, callsBefore);
});

// ============================================================================
// P0-4
// ============================================================================
test('P0-4: executePairBatch 并发 pause 与 preemptInFlight 即时唤醒撤单，且 paused/stopped 永不翻回 running', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p04-'));
  let clock = Date.parse('2026-12-19T14:00:00Z');
  let liveMaker: Order | null = null;
  let cancelCount = 0;
  let placeCount = 0;
  let releaseRestingWait: (() => void) | null = null;
  let reachedResting = false;

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => {
      clock += ms;
      await new Promise<void>(r => setTimeout(r, 5));
    },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
    },
    clientFactory: (_creds, _fetch, guard) => ({
      async account() { return accountOf(clock); },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        placeCount++;
        liveMaker = { ...intent, id: '92001', at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' };
        return '92001';
      },
      async lookup(intent) {
        if (!reachedResting && liveMaker && liveMaker.text === intent.text) {
          reachedResting = true;
          releaseRestingWait?.();
        }
        return liveMaker && liveMaker.text === intent.text ? liveMaker : null;
      },
      async cancel(_intent, orderId) {
        cancelCount++;
        assert.equal(orderId, '92001');
        if (liveMaker) liveMaker = { ...liveMaker, terminal: true, status: 'CANCELLED', at: clock };
      },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

  await svc.command('setup', {
    confirm: true, requestId: 'p04-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');

  // 1. makerLeg='B' 挂单等待期间并发收到 control(pause) -> 立即唤醒并撤单，终态保持 paused 且 nextAt=null（不得翻回 running）
  const prev = await svc.preview(basePlan({ mode: 'maker', makerLeg: 'B', qty: '10', slice: '10' }), 'tester');
  const started = await svc.command('start', { confirm: true, requestId: 'p04-start', previewId: prev.previewId, mode: 'maker', makerLeg: 'B' }, 'tester');
  const waitResting = new Promise<void>(r => { releaseRestingWait = r; });
  const tickTask = svc.tick();
  await waitResting;
  await svc.command('control', { confirm: true, requestId: 'p04-pause', jobId: started.jobId!, action: 'pause' }, 'tester');
  await tickTask;
  assert.equal(cancelCount, 1);
  const afterPause = svc.readonlyState();
  assert.equal(afterPause.job?.status, 'paused');
  assert.equal(afterPause.job?.nextAt, null);

  // 2. 恢复后执行期间触发 preemptInFlight() -> 立即唤醒撤单并保持 stopped 且 nextAt=null
  const stPaused = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  await svc.command('control', {
    confirm: true, requestId: 'p04-resume', jobId: started.jobId!, action: 'resume',
    uid: stPaused.account!.uid, remaining: '10', revision: stPaused.revision, mode: 'maker', makerLeg: 'B',
  }, 'tester');
  reachedResting = false;
  liveMaker = null;
  const waitResting2 = new Promise<void>(r => { releaseRestingWait = r; });
  const tickTask2 = svc.tick();
  await waitResting2;
  const preemptRes = svc.preemptInFlight();
  assert.equal(preemptRes.preempted, true);
  await tickTask2;
  assert.equal(cancelCount, 2);
  const afterPreempt = svc.readonlyState();
  assert.equal(afterPreempt.job?.status, 'stopped');
  assert.equal(afterPreempt.job?.nextAt, null);
  assert.equal(placeCount, 2);
});

// ============================================================================
// P0-5
// ============================================================================
test('P0-5: notional 平仓按挂单前比例折算不超平，makerLeg=B 开仓对冲腿受 remainingA/杠杆/档位/保证金全校验', async t => {
  // 1. notional 漂移持仓 (-10 KORU / +80 EWY) 平仓 plan.qty=5（makerLeg='A' 与 'B'）：按比例平 5 / 40，绝不超 plan.qty-done
  for (const makerLeg of ['A', 'B'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `cx-p05-close-${makerLeg}-`));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-19T14:00:00Z');
    const pos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '80' };
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.owned = { GATE: '0', BINANCE: '-10', OKX: '0' };
      s.ownedBySymbol = { ...pos };
      s.job = {
        id: `job-close-${makerLeg}`,
        plan: basePlan({ mode: 'maker', makerLeg, action: 'close', qty: '5', slice: '5' }),
        status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const mkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock),
    };
    await executePairBatch({
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: (): CrossExClient => ({
        async account() { return accountOf(clock, { positions: { GATE: '0', BINANCE: pos.BINANCE_FUTURE_KORU_USDT, OKX: '0' }, positionsBySymbol: { ...pos } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          placed.push(intent);
          const ord: Order = { ...intent, id: `9300${placed.length}`, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
          orders.set(intent.text, ord);
          const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
          pos[intent.symbol!] = new D(pos[intent.symbol!] ?? '0').plus(delta).toFixed();
          return ord.id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
    });
    assert.equal(placed.length, 2);
    const koruLeg = placed.find(i => i.symbol === 'BINANCE_FUTURE_KORU_USDT')!;
    const ewyLeg = placed.find(i => i.symbol === 'GATE_FUTURE_EWY_USDT')!;
    assert.equal(koruLeg.qty, '5');
    assert.equal(ewyLeg.qty, '40');
    assert.equal(book.state.job?.status, 'completed');
    assert.equal(book.state.job?.done, '5');
  }

  // 2. makerLeg='B' 开仓：挂单成交后主腿 markA 骤降 30% -> 理论需对冲 > remainingA(10)，严格封顶为 10 并入 review
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p05-cap-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-19T14:00:00Z');
    let markA = '100';
    const pos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.job = {
        id: 'job-cap-rem',
        plan: basePlan({ mode: 'maker', makerLeg: 'B', action: 'open', qty: '10', slice: '10' }),
        status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    await executePairBatch({
      book,
      market: {
        async read() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', markA, clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', markA, clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
      },
      client: (): CrossExClient => ({
        async account() { return accountOf(clock, { positions: { GATE: '0', BINANCE: pos.BINANCE_FUTURE_KORU_USDT, OKX: '0' }, positionsBySymbol: { ...pos } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          placed.push(intent);
          const ord: Order = { ...intent, id: `9310${placed.length}`, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
          orders.set(intent.text, ord);
          const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
          pos[intent.symbol!] = new D(pos[intent.symbol!] ?? '0').plus(delta).toFixed();
          if (placed.length === 1) markA = '70'; // 首腿成交后主腿价格暴跌 30%
          return ord.id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
    });
    assert.equal(placed.length, 2);
    assert.equal(placed[1].symbol, 'BINANCE_FUTURE_KORU_USDT');
    assert.equal(placed[1].qty, '10', '对冲腿绝不得超过 plan.qty - job.done');
    assert.equal(book.state.job?.status, 'review');
    assert.match(book.state.job!.message, /剩余授权上限封顶/);
  }

  // 3. makerLeg='B' 开仓对冲腿风控校验：实时杠杆变化 / 可用保证金不足 -> fail-closed 入 review，不发对冲单
  for (const kind of ['lev', 'margin'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `cx-p05-risk-${kind}-`));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-19T14:00:00Z');
    const pos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
    let placedCount = 0;
    const orders = new Map<string, Order>();
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.job = {
        id: `job-risk-${kind}`,
        plan: basePlan({ mode: 'maker', makerLeg: 'B', action: 'open', qty: '10', slice: '10' }),
        status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const mkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock),
    };
    await executePairBatch({
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: (): CrossExClient => ({
        async account() {
          const afterFirst = placedCount >= 1;
          return accountOf(clock, {
            available: afterFirst && kind === 'margin' ? '1' : '40000',
            leverageBySymbol: {
              BINANCE_FUTURE_KORU_USDT: afterFirst && kind === 'lev' ? '10' : '20',
              GATE_FUTURE_EWY_USDT: '20',
            },
            positions: { GATE: '0', BINANCE: pos.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
            positionsBySymbol: { ...pos },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          placedCount++;
          const ord: Order = { ...intent, id: `9320${placedCount}`, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
          orders.set(intent.text, ord);
          const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
          pos[intent.symbol!] = new D(pos[intent.symbol!] ?? '0').plus(delta).toFixed();
          return ord.id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
    });
    assert.equal(placedCount, 1, `对冲腿 ${kind} 风控失败时不得发对冲单`);
    assert.equal(book.state.job?.status, 'review');
    assert.match(book.state.job!.message, kind === 'lev' ? /实时杠杆/ : /可用保证金不足/);
  }
});

// ============================================================================
// P0-6
// ============================================================================
test('P0-6: rebalancePreview 门禁、rebalance 确认一致性/pending leverage 校验、缺档位 fail-closed 与自动调仓禁重取锁', async t => {
  const now = Date.parse('2026-12-24T17:45:00Z');
  const mkt: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now),
  };

  // 1. computeSafeTierCapUsd 对 positionMaxLeverage === null fail-closed 返回 0；缺 levB/tiersB 阻断 add
  assert.equal(computeSafeTierCapUsd(defaultTiers, '20', null)?.toFixed(), '0');
  const missingTiers = computeRebalanceMetrics({
    pair: EWY_PAIR,
    owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    account: accountOf(now, {
      leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20' }, // 缺 GATE_FUTURE_EWY_USDT 杠杆
      positions: { GATE: '0', BINANCE: '-30', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    }),
    market: mkt,
    config: DEFAULT_REBALANCE_CONFIG,
    now,
  });
  assert.equal(missingTiers.ready, false);
  assert.match(missingTiers.blockedReason ?? '', /禁止加仓调仓/);

  // 2. openCrossEx 端到端：rebalancePreview 拒死区；预览 reduce 后盘口反转成 add 被确认拒绝；s.leverage 挂起时拒 add
  const dir = mkdtempSync(join(tmpdir(), 'cx-p06-'));
  let clock = now;
  let markA = '100';
  let markB = '50';
  let placeCount = 0;
  let livePos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '220' }; // legB 超配 -> reduce
  let holdLockFail = false;

  // 先建立账本（已绑定但无在途任务），再测试
  const seed = openLedger(dir, () => {});
  seed.update(s => {
    s.activePair = EWY_PAIR;
    s.owned = { GATE: '0', BINANCE: '-30', OKX: '0' };
    s.ownedBySymbol = { ...livePos };
    s.rebalance = { ...emptyRebalanceState(), config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5 } };
  });
  seed.close();

  // 先测试重启无锁时自动调仓不得调用 holdLocks / 发单
  const lockCalls: number[] = [];
  const svcNoLock = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => {
      lockCalls.push(1);
      if (holdLockFail) throw new Error('locked elsewhere');
      return { release() {} };
    },
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', markA, clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', markA, clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', markA, clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', markB, clock) }; },
    },
    clientFactory: () => ({
      async account() { return accountOf(clock, { positions: { GATE: '0', BINANCE: livePos.BINANCE_FUTURE_KORU_USDT, OKX: '0' }, positionsBySymbol: { ...livePos } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { placeCount++; return '94001'; },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  // 未绑定不发单；测试未持锁自动调仓（用独立目录已绑定 + holdLockFail=true）
  svcNoLock.close();
  rmSync(dir, { recursive: true, force: true });

  const dir2 = mkdtempSync(join(tmpdir(), 'cx-p06-svc-'));
  let svcClock = now;
  let mkA = '100';
  let mkB = '50';
  let pPos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
  let pOrders = new Map<string, Order>();
  let pPlaces = 0;
  let lockAllow = true;
  let lockAcquireCount = 0;

  const makeSvc = () => openCrossEx({
    dir: dir2,
    assertWriter() {},
    now: () => svcClock,
    pause: async ms => { svcClock += ms; },
    holdLocks: async () => {
      lockAcquireCount++;
      if (!lockAllow) throw new Error('busy');
      return { release() {} };
    },
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', mkA, svcClock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', mkA, svcClock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', mkA, svcClock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', mkB, svcClock) }; },
    },
    clientFactory: () => ({
      async account() { return accountOf(svcClock, { positions: { GATE: '0', BINANCE: pPos.BINANCE_FUTURE_KORU_USDT, OKX: '0' }, positionsBySymbol: { ...pPos } }); },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        pPlaces++;
        const ord: Order = { ...intent, id: `9410${pPlaces}`, at: svcClock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
        pOrders.set(intent.text, ord);
        const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
        pPos[intent.symbol!] = new D(pPos[intent.symbol!] ?? '0').plus(delta).toFixed();
        return ord.id;
      },
      async lookup(intent) { return pOrders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() { throw new Error('timeout'); }, // 制造待核 leverage 状态
    }),
  });

  const svc = makeSvc();
  await svc.command('setup', {
    confirm: true, requestId: 'p06-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  // 开一笔 10 KORU / 60 EWY 仓位
  const prevOpen = await svc.preview(basePlan({ qty: '10', slice: '10' }), 'tester');
  await svc.command('start', { confirm: true, requestId: 'p06-open', previewId: prevOpen.previewId, mode: 'fok' }, 'tester');
  await svc.tick();
  assert.equal(svc.readonlyState().job?.status, 'completed');

  // 死区内 rebalancePreview 409 拒绝
  await assert.rejects(() => svc.rebalancePreview({ pair: EWY_PAIR }, 'tester'), /死区|无需调仓/);

  // 价格变化导致 legB 超配（reduce）-> 签发预览
  mkB = '80'; // legA = 1000, targetB = 3000, legB = 60*80 = 4800 -> reduce
  const redPrev = await svc.rebalancePreview({ pair: EWY_PAIR }, 'tester');
  assert.equal(redPrev.metrics.action, 'reduce');

  // 预览后确认前价格反转成 legB 欠配（add）-> 确认必须 409 硬拒，零下单
  mkB = '25'; // legB = 60*25 = 1500 < 3000 -> add
  const beforeConfirm = pPlaces;
  await assert.rejects(
    () => svc.command('rebalance', { confirm: true, requestId: 'p06-flip', previewId: redPrev.previewId }, 'tester'),
    /方向、合约或只减属性已变化/,
  );
  assert.equal(pPlaces, beforeConfirm);

  // s.leverage 挂起时，rebalancePreview 对 add 必须 409 硬拒
  const stForLev = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  await svc.command('leverage', {
    confirm: true, requestId: 'p06-lev-pend', uid: stForLev.account!.uid,
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', leverage: '15',
    expectedLeverage: '20', expectedPosition: pPos.GATE_FUTURE_EWY_USDT,
    revision: stForLev.revision, positionVersion: stForLev.account!.positionVersion,
  }, 'tester');
  assert.ok(svc.readonlyState().pendingLeverage);
  await assert.rejects(() => svc.rebalancePreview({ pair: EWY_PAIR }, 'tester'), /杠杆变更结果待核对/);

  // 开启自动调仓，关闭旧实例，在无锁状态下重启 -> tick 不得重取锁或发自动调仓单
  svc.close();
  const ledgerFix = openLedger(dir2, () => {});
  ledgerFix.update(s => {
    s.leverage = null;
    s.rebalance = { ...emptyRebalanceState(), config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5 } };
  });
  ledgerFix.close();

  lockAllow = false;
  lockAcquireCount = 0;
  const svcRestarted = makeSvc();
  t.after(() => { svcRestarted.close(); rmSync(dir2, { recursive: true, force: true }); });
  await svcRestarted.tick();
  // ready 尝试取锁 1 次失败后，tick 中自动调仓不得再调 holdLocks 或下单
  assert.equal(lockAcquireCount, 1);
  assert.equal(pPlaces, beforeConfirm);
});

// ============================================================================
// P0-7
// ============================================================================
test('P0-7: rebalance client() 失败不留 pending、冲突拦截、120s 查无归档与冲突交接、重启不篡改历史终态 job、tick 有界重试', async t => {
  // 1. client() 抛出错误时，rebalance.pending 与 inBatch 均不落盘
  const dir1 = mkdtempSync(join(tmpdir(), 'cx-p07-pre-'));
  const book1 = openLedger(dir1, () => {});
  t.after(() => { book1.close(); rmSync(dir1, { recursive: true, force: true }); });
  const clock1 = Date.parse('2026-12-24T17:45:00Z');
  book1.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = EWY_PAIR;
    s.owned = { GATE: '0', BINANCE: '-30', OKX: '0' };
    s.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' };
  });
  const mkt1: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock1),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock1),
  };
  let clientCalls = 0;
  const rt1: Runtime = {
    book: book1,
    market: { async read() { return mkt1; }, async readPair() { return mkt1; } },
    client: guard => {
      clientCalls++;
      if (guard) throw new ContractError(409, 'precondition_failed', '请重新核对 CrossEx 专用凭据，连接已失效');
      return {
        async account() { return accountOf(clock1, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' } }); },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new Error('must not place'); },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      };
    },
    now: () => clock1,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(book1),
    cancelMaker: async () => {},
  };
  await assert.rejects(() => executeRebalance(rt1, EWY_PAIR, { auto: false }), /凭据/);
  assert.equal(book1.state.rebalance?.pending ?? null, null);
  assert.equal(book1.state.inBatch, false);
  assert.ok(clientCalls >= 2);
  // 目标为 B，名义配比仍依赖 A。账户读取期间 A 换了合约，不能按旧标记价调仓。
  const priorCalls = clientCalls;
  await assert.rejects(() => executeRebalance({
    ...rt1, market: { ...rt1.market, isMarkCurrent: q => q !== mkt1.gate },
  }, EWY_PAIR, { auto: false }), /调仓预览已失效/);
  assert.equal(clientCalls, priorCalls + 1);
  assert.equal(book1.state.rebalance?.pending ?? null, null);

  // 2. markRestart 在 job===null 或 job.status==='completed' 且仅 rebalance.pending 在途时：不崩溃且不篡改历史 job
  const dir2 = mkdtempSync(join(tmpdir(), 'cx-p07-restart-'));
  const book2 = openLedger(dir2, () => {});
  t.after(() => { book2.close(); rmSync(dir2, { recursive: true, force: true }); });
  const rebIntent: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '10', price: '50.1',
    reduceOnly: false, orderType: 'LIMIT', tif: 'IOC', text: 'cx-reb-11111111-1111-4111-8111-111111111111',
  };
  book2.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.inBatch = true;
    s.job = null;
    s.rebalance = {
      ...emptyRebalanceState(),
      pending: {
        intent: rebIntent, pair: EWY_PAIR, targetLeg: 'legB', reason: 'test', sentAt: clock1,
        orderId: null, filled: '0', updatedAt: clock1, orderUpdateAt: 0, evidenceSeen: false,
        positive: false, conflict: false, reads: 0, baseOwned: '120', action: 'add', auto: false,
      },
    };
  });
  assert.doesNotThrow(() => markRestart(book2, clock1 + 1000));
  assert.equal(book2.state.job, null);
  assert.match(book2.state.notice ?? '', /待核调仓委托/);
  // 再测 job.status === 'completed'：不得被篡改成 review
  book2.update(s => {
    s.job = {
      id: 'hist-done', plan: basePlan(), status: 'completed', message: '已完成', done: '10', batches: 1,
      nextAt: null, createdAt: clock1 - 10_000, validUntil: clock1 + 86_000_000, updatedAt: clock1 - 5000, pending: null, lastOrders: [],
    };
  });
  markRestart(book2, clock1 + 2000);
  const afterJob = book2.state.job as { status: string } | null;
  assert.equal(afterJob?.status, 'completed');
  assert.equal(absentAfter(book2.state), clock1 + 120_000);

  // 3. 完整 service：rebalance.pending 120s archive-missing 归档 & conflict 120s handoff-conflict 交接 & tick 有界 10 次重试
  for (const scenario of ['archive-missing', 'handoff-conflict'] as const) {
    const dir3 = mkdtempSync(join(tmpdir(), `cx-p07-${scenario}-`));
    let svcClock = Date.parse('2026-12-24T17:45:00Z');
    let lookupCalls = 0;
    let proveCalls = 0;
    let posMap: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '40' };
    let retConflictOrder = false;

    const svc = openCrossEx({
      dir: dir3,
      assertWriter() {},
      now: () => svcClock,
      pause: async ms => { svcClock += ms; },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', svcClock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', svcClock) }; },
      },
      clientFactory: () => ({
        async account() {
          return accountOf(svcClock, {
            positions: { GATE: '0', BINANCE: posMap.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
            positionsBySymbol: { ...posMap },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new Error('network timeout'); },
        async lookup(intent) {
          lookupCalls++;
          if (retConflictOrder) {
            return { ...intent, id: '95555', price: '999', at: svcClock, terminal: true, filled: intent.qty, average: '999', status: 'FILLED' };
          }
          return null;
        },
        async proveMissing() { proveCalls++; },
        async setLeverage() {},
      }),
    });
    posMap = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
    await svc.command('setup', {
      confirm: true, requestId: 'p07-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');
    svc.close();

    // 写入已有持仓和 rebalance.pending 后重启
    const seed3 = openLedger(dir3, () => {});
    posMap = { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '40' };
    seed3.update(s => {
      s.activePair = EWY_PAIR;
      s.owned = { GATE: '0', BINANCE: '-10', OKX: '0' };
      s.ownedBySymbol = { ...posMap };
      s.inBatch = true;
      s.rebalance = {
        ...emptyRebalanceState(),
        pending: {
          intent: rebIntent, pair: EWY_PAIR, targetLeg: 'legB', reason: 'test', sentAt: svcClock,
          orderId: null, filled: '0', updatedAt: svcClock, orderUpdateAt: 0, evidenceSeen: false,
          positive: false, conflict: false, reads: 0, baseOwned: '40', action: 'add', auto: false,
        },
      };
    });
    seed3.close();

    const svc2 = openCrossEx({
      dir: dir3,
      assertWriter() {},
      now: () => svcClock,
      pause: async ms => { svcClock += ms; },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', svcClock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', svcClock) }; },
      },
      clientFactory: () => ({
        async account() {
          return accountOf(svcClock, {
            positions: { GATE: '0', BINANCE: posMap.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
            positionsBySymbol: { ...posMap },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new Error('must not resend'); },
        async lookup(intent) {
          lookupCalls++;
          if (retConflictOrder) {
            return { ...intent, id: '95555', price: '999', at: svcClock, terminal: true, filled: intent.qty, average: '999', status: 'FILLED' };
          }
          return null;
        },
        async proveMissing() { proveCalls++; },
        async setLeverage() {},
      }),
    });
    t.after(() => { svc2.close(); rmSync(dir3, { recursive: true, force: true }); });

    if (scenario === 'archive-missing') {
      // 验证 tick 有界重试上限（10 轮 * 3 次 lookup = 30 次后停止轮询）
      for (let i = 0; i < 15; i++) {
        await svc2.tick();
        svcClock += 40_000;
      }
      assert.equal(lookupCalls, 30, 'rebalance.pending tick 恢复须受 10 轮预算上限约束');
      // 满 120s 后执行 archive-missing (jobId: 'rebalance')
      const res = await svc2.command('control', {
        confirm: true, requestId: 'p07-arch', jobId: 'rebalance', action: 'archive-missing', pendingText: rebIntent.text,
      }, 'tester');
      assert.match(res.message, /已人工核实并归档/);
      assert.equal(proveCalls, 2);
      assert.equal(svc2.readonlyState().rebalance?.pending, null);
      assert.equal(svc2.readonlyState().inBatch, false);
    } else {
      // 返回篡改价格的回报 -> 触发 conflict=true 且不自动结清
      retConflictOrder = true;
      await assert.rejects(
        () => svc2.command('control', { confirm: true, requestId: 'p07-rec-c', jobId: 'rebalance', action: 'reconcile-rebalance' }, 'tester'),
        /调仓委托身份、数量或回执与本地记录不符/,
      );
      assert.equal(svc2.readonlyState().rebalance?.pending?.conflict, true);
      // 再次 reconcile-rebalance 因 conflict 硬拒
      await assert.rejects(
        () => svc2.command('control', { confirm: true, requestId: 'p07-rec-c2', jobId: 'rebalance', action: 'reconcile-rebalance' }, 'tester'),
        /冲突证据/,
      );
      const conflictAfter = svc2.readonlyState().conflictHandoffAfter!;
      assert.ok(conflictAfter && conflictAfter > svcClock);
      // 未满 120s 拒绝
      const revBefore = svc2.readonlyState().revision;
      await assert.rejects(
        () => svc2.command('control', {
          confirm: true, requestId: 'p07-hc-early', jobId: 'rebalance', action: 'handoff-conflict',
          uid: '1001', revision: revBefore, pendingText: rebIntent.text,
        }, 'tester'),
        /120 秒/,
      );
      // 满 120s 但外部未全平仍拒
      svcClock = conflictAfter + 1000;
      await assert.rejects(
        () => svc2.command('control', {
          confirm: true, requestId: 'p07-hc-nonflat', jobId: 'rebalance', action: 'handoff-conflict',
          uid: '1001', revision: svc2.readonlyState().revision, pendingText: rebIntent.text,
        }, 'tester'),
        /全部合约已空仓/,
      );
      // 外部全平后交接成功，清空 pending / owned / ownedBySymbol / inBatch
      posMap = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
      const hc = await svc2.command('control', {
        confirm: true, requestId: 'p07-hc-ok', jobId: 'rebalance', action: 'handoff-conflict',
        uid: '1001', revision: svc2.readonlyState().revision, pendingText: rebIntent.text,
      }, 'tester');
      assert.match(hc.message, /冲突调仓委托/);
      assert.equal(svc2.readonlyState().rebalance?.pending, null);
      assert.equal(svc2.readonlyState().inBatch, false);
      assert.equal(svc2.readonlyState().ownedBySymbol?.GATE_FUTURE_EWY_USDT ?? '0', '0');
    }
  }
});

// ============================================================================
// P0-8
// ============================================================================
test('P0-8: verifyMissing (archive-missing) 校验全量 positionsBySymbol 与 ownedBySymbol，非 legacy 持仓存在时 409 硬拒', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p08-'));
  let clock = Date.parse('2026-12-19T14:00:00Z');
  let posMap: Record<string, string> = { GATE_FUTURE_KORU_USDT: '0', BINANCE_FUTURE_KORU_USDT: '0', OKX_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
    },
    clientFactory: () => ({
      async account() { return accountOf(clock, { positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: { ...posMap } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('timeout'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  await svc.command('setup', {
    confirm: true, requestId: 'p08-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const prev = await svc.preview(basePlan({ mode: 'fok', qty: '10', slice: '10' }), 'tester');
  const started = await svc.command('start', { confirm: true, requestId: 'p08-start', previewId: prev.previewId, mode: 'fok' }, 'tester');
  await svc.tick();
  const snap = svc.readonlyState();
  assert.equal(snap.job?.status, 'review');
  assert.ok(snap.job?.pending);
  assert.ok(snap.absentAfter);

  // 满 120s 后，legacy 3 个 KORU 持仓均为 0，但非 legacy GATE_FUTURE_EWY_USDT 非空 -> 必须 409 拒绝
  clock = snap.absentAfter! + 1000;
  posMap.GATE_FUTURE_EWY_USDT = '25';
  await assert.rejects(
    () => svc.command('control', {
      confirm: true, requestId: 'p08-arch-fail', jobId: started.jobId!, action: 'archive-missing', pendingText: snap.job!.pending!.text,
    }, 'tester'),
    /尚未核实全部合约已空仓/,
  );

  // 实仓全平但本地 ownedBySymbol 仍有历史非 legacy 持仓 -> 归档成功且附带“本地仍有已知成交”提示
  svc.close();
  const seedOwned = openLedger(dir, () => {});
  seedOwned.update(s => { s.ownedBySymbol = { GATE_FUTURE_EWY_USDT: '5' }; });
  seedOwned.close();
  posMap.GATE_FUTURE_EWY_USDT = '0';

  const svc2 = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
    },
    clientFactory: () => ({
      async account() { return accountOf(clock, { positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: { ...posMap } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no resend'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc2.close(); rmSync(dir, { recursive: true, force: true }); });
  const archOk = await svc2.command('control', {
    confirm: true, requestId: 'p08-arch-ok', jobId: started.jobId!, action: 'archive-missing', pendingText: snap.job!.pending!.text,
  }, 'tester');
  assert.match(svc2.readonlyState().job!.message, /本地仍有已知成交/);
  assert.ok(archOk.message.includes(snap.job!.pending!.text));
});

// ============================================================================
// P0-9
// ============================================================================
test('P0-9: 非 legacy review 任务核清无未决且实仓匹配后允许安全人工 stop，保留 ownedBySymbol 解锁调仓与平仓并保留 handoff', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p09-'));
  let clock = Date.parse('2026-12-19T14:00:00Z');
  const pos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
  const orders = new Map<string, Order>();
  let partialSecond = true;

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
    },
    clientFactory: () => ({
      async account() {
        return accountOf(clock, {
          positions: { GATE: '0', BINANCE: pos.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
          positionsBySymbol: { ...pos },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        const fill = partialSecond && intent.symbol === 'GATE_FUTURE_EWY_USDT' ? '20' : intent.qty;
        const ord: Order = {
          ...intent, id: `9600${orders.size + 1}`, at: clock, terminal: true,
          filled: fill, average: intent.price, status: fill === intent.qty ? 'FILLED' : 'CANCELLED',
        };
        orders.set(intent.text, ord);
        const delta = intent.side === 'BUY' ? new D(fill) : new D(fill).neg();
        pos[intent.symbol!] = new D(pos[intent.symbol!] ?? '0').plus(delta).toFixed();
        return ord.id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

  await svc.command('setup', {
    confirm: true, requestId: 'p09-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  // 开仓 10 KORU / 对冲腿 IOC 部分成交 20/60 EWY -> 进入 review
  const prev = await svc.preview(basePlan({ mode: 'maker', qty: '10', slice: '10' }), 'tester');
  const started = await svc.command('start', { confirm: true, requestId: 'p09-start', previewId: prev.previewId, mode: 'maker' }, 'tester');
  await svc.tick();
  assert.equal(svc.readonlyState().job?.status, 'review');
  assert.equal(svc.readonlyState().ownedBySymbol?.BINANCE_FUTURE_KORU_USDT, '-10');
  assert.equal(svc.readonlyState().ownedBySymbol?.GATE_FUTURE_EWY_USDT, '20');

  // 实仓与账本不符时禁止 stop
  pos.GATE_FUTURE_EWY_USDT = '25';
  await assert.rejects(
    () => svc.command('control', { confirm: true, requestId: 'p09-stop-mismatch', jobId: started.jobId!, action: 'stop' }, 'tester'),
    /外部仓位/,
  );
  pos.GATE_FUTURE_EWY_USDT = '20';

  // 实仓一致且无未决 -> 允许安全人工 stop，保留 ownedBySymbol
  const stopped = await svc.command('control', { confirm: true, requestId: 'p09-stop-ok', jobId: started.jobId!, action: 'stop' }, 'tester');
  assert.match(stopped.message, /保留已核准归属持仓/);
  assert.equal(svc.readonlyState().job?.status, 'stopped');
  assert.equal(svc.readonlyState().ownedBySymbol?.BINANCE_FUTURE_KORU_USDT, '-10');
  assert.equal(svc.readonlyState().ownedBySymbol?.GATE_FUTURE_EWY_USDT, '20');

  // 已解锁调仓预览 & 平仓预览！
  partialSecond = false;
  const rebPrev = await svc.rebalancePreview({ pair: EWY_PAIR }, 'tester');
  assert.equal(rebPrev.metrics.action, 'add');
  const closePrev = await svc.preview(basePlan({ mode: 'fok', action: 'close', qty: '10', slice: '10' }), 'tester');
  assert.equal(closePrev.pricing.errors.length, 0);

  // 外部全平 handoff 路径仍然完好可用
  clock += 15_000;
  pos.BINANCE_FUTURE_KORU_USDT = '0';
  pos.GATE_FUTURE_EWY_USDT = '0';
  const handoff = await svc.command('control', { confirm: true, requestId: 'p09-handoff', jobId: started.jobId!, action: 'handoff' }, 'tester');
  assert.match(handoff.message, /人工交接/);
  assert.equal(svc.readonlyState().ownedBySymbol?.GATE_FUTURE_EWY_USDT ?? '0', '0');
});

// ============================================================================
// P1-11, P1-13, P1-14, P1-15
// ============================================================================
test('P1-11/P1-13/P1-14/P1-15: 只读行情拒绝交易、24h 窗口自动暂停、L205 resume/leverage/同标的1x不双扣、移除 allowRatioDrift', async t => {
  // 有交易上限、完整规则或伪造组合也不能获得下单、调杠杆或调仓授权。
  let requests = 0;
  const client = createClient({ key: 'k-0123456789', secret: 's-0123456789' }, async () => {
    requests++;
    throw new Error('unexpected network');
  });
  for (const v of ['DERIBIT', 'KRAKEN'] as const) {
    const symbol = v + '_FUTURE_BTC_' + (v === 'KRAKEN' ? 'USD' : 'USDC');
    const leg = { venue: v, symbol, side: 'LONG' as const };
    const pair = parsePairConfig({ ...EWY_PAIR, legB: leg });
    const swapped = parsePairConfig({ ...pair, legA: leg, legB: pair.legA });
    for (const p of [pair, swapped]) {
      assert.throws(() => parsePlan(basePlan({ pair: p })), /仅供查看行情/);
      assert.throws(() => parsePlan(basePlan({ pair: p, action: 'close', mode: 'maker' })), /仅供查看行情/);
    }
    assert.throws(() => parsePairConfig({ ...pair, legB: { ...leg, symbol: symbol + 'TXX' } }), /计价币/);
    const cat = createCatalog(async () => Response.json([{ symbol, exchange_type: v, business_type: 'FUTURE',
      state: 'live', delist_time: 0, lot_size: '0.001', min_size: '0.001', tick_size: '0.1', default_leverage: '3' }]));
    const res = await cat.search({ venue: v });
    assert.equal(res.items[0].symbol, symbol);
    assert.equal(res.items[0].maxLimit, null);
    await assert.rejects(client.setLeverage(v, '3', symbol), OrderRejected);
    await assert.rejects(client.place({ venue: v, symbol, text: 'cx-reb-1234', qty: '1', price: '10',
      side: 'BUY', tif: 'FOK', reduceOnly: false }), OrderRejected);
  }
  assert.equal(requests, 0);

  const lighter = { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_TRUMP_USDC', side: 'LONG' } as const;
  const bybit = { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_TRUMP_USDC', side: 'SHORT' } as const;
  for (const [legA, legB] of [[lighter, bybit], [bybit, lighter]] as const) {
    const pair = parsePairConfig({ ...EWY_PAIR, legA, legB, ratio: '1', ratioMode: 'qty' });
    for (const action of ['open', 'close'] as const) {
      for (const mode of [undefined, 'fok'] as const) {
        assert.throws(() => parsePlan(basePlan({ pair, action, mode })), /Lighter 不支持双 FOK/);
      }
      assert.equal(parsePlan(basePlan({ pair, action, mode: 'maker' })).mode, 'maker');
      const makerLeg = legA.venue === 'LIGHTER' ? 'A' : 'B';
      assert.throws(() => parsePlan(basePlan({ pair, action, mode: 'rpi', makerLeg })), /Lighter 不支持 RPI/);
      assert.equal(parsePlan(basePlan({ pair, action, mode: 'rpi', makerLeg: makerLeg === 'A' ? 'B' : 'A' })).mode, 'rpi');
    }
  }

  // P1-14: estimatePairBatchUsd 对同标的 1:1 (qty) 返回单边 1x（修复 makerLeg='B' 2x 双扣）
  const singleSide = estimatePairBatchUsd(LEGACY_PAIR, '10', '100', '100', '1', '1');
  assert.equal(singleSide, 1000, '同标的 1:1 组合不得双计 2x 名义额');
  const crossNotional = estimatePairBatchUsd(EWY_PAIR, '10', '100', '50', '1', '1');
  assert.equal(crossNotional, 4000, '1:3 异标的组合仍按 1+3=4x 双腿之和预检');

  // P1-15: qty 模式残腿（+10 / -4）被 requirePlan & requireLeverageReady 拒绝，但 rebalance 仍可计算
  const now = Date.parse('2026-12-19T14:00:00Z');
  const qtyNonLegacy: PairConfig = {
    id: 'bn-ewy-gate-ewy-1x',
    label: 'BN EWY 多 + Gate EWY 空',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'LONG' },
    legB: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const dir15 = mkdtempSync(join(tmpdir(), 'cx-p15-'));
  const book15 = openLedger(dir15, () => {});
  t.after(() => { book15.close(); rmSync(dir15, { recursive: true, force: true }); });
  book15.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = qtyNonLegacy;
    s.ownedBySymbol = { BINANCE_FUTURE_EWY_USDT: '10', GATE_FUTURE_EWY_USDT: '-4' };
  });
  const acc15 = accountOf(now, {
    positionsBySymbol: { BINANCE_FUTURE_EWY_USDT: '10', GATE_FUTURE_EWY_USDT: '-4' },
  });
  assert.throws(() => requireLeverageReady(book15.state, acc15, now), /两腿持仓不匹配/);
  assert.throws(() => requirePlan(book15.state, acc15, basePlan({ pair: qtyNonLegacy }), now), /当前持仓与目标组合不匹配/);
  const reb15 = computeRebalanceMetrics({
    pair: qtyNonLegacy,
    owned: book15.state.owned,
    ownedBySymbol: book15.state.ownedBySymbol,
    account: acc15,
    market: { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_EWY_USDT', '50', now), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now) },
    config: DEFAULT_REBALANCE_CONFIG,
    now,
  });
  assert.equal(reb15.ready, true);
  assert.equal(reb15.needsRebalance, true);

  // P1-13 + P1-14 (service): 24h 到期自动暂停；resume 传递 EWYUSDT 给 L205；l205Claims 含 leverage.symbol
  const dir = mkdtempSync(join(tmpdir(), 'cx-p1314-'));
  let clock = now;
  const l205Inputs: CrossExL205CheckInput[] = [];
  let blockResume = false;
  let placeCalls = 0;

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    checkL205: input => {
      l205Inputs.push(input);
      if (blockResume && input.symbols?.includes('EWYUSDT')) {
        throw new ContractError(409, 'precondition_failed', 'CrossEx KORUUSDT 存在跨策略 L205 冲突');
      }
    },
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
    },
    clientFactory: () => ({
      async account() { return accountOf(clock); },
      async history() { return { orders: [], trades: [] }; },
      async place() { placeCalls++; return '97001'; },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() { throw new Error('timeout'); },
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'p13-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const leg = { venue: 'DERIBIT', symbol: 'DERIBIT_FUTURE_BTC_USDC', side: 'LONG' } as const;
  const pair = { ...EWY_PAIR, legB: leg };
  await assert.rejects(svc.preview(basePlan({ pair }), 'tester'), /仅供查看行情/);
  await assert.rejects(svc.rebalancePreview({ pair }, 'tester'), /仅供查看行情/);
  await assert.rejects(svc.command('rebalance-config', { confirm: true, requestId: 'p13-ro-config',
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true }, activePair: pair }, 'tester'), /仅供查看行情/);
  await assert.rejects(svc.command('leverage', { confirm: true, requestId: 'p13-ro-lev', uid: '1001',
    venue: leg.venue, symbol: leg.symbol, leverage: '3', expectedLeverage: '5' }, 'tester'), /仅供查看行情/);
  const prev = await svc.preview(basePlan({ qty: '10', slice: '10' }), 'tester');
  const started = await svc.command('start', { confirm: true, requestId: 'p13-start', previewId: prev.previewId, mode: 'fok' }, 'tester');

  // 推进 24 小时 -> P1-13 executePairBatch 自动暂停，零下单
  clock += 86_400_000 + 1000;
  await svc.tick();
  assert.equal(svc.readonlyState().job?.status, 'paused');
  assert.match(svc.readonlyState().job!.message, /24 小时/);
  assert.equal(placeCalls, 0);

  // P1-14: resume 须将 resolvePair(job.plan) 传入 guardL205Open（包含 EWYUSDT）
  blockResume = true;
  const stPaused = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  await assert.rejects(
    () => svc.command('control', {
      confirm: true, requestId: 'p14-resume', jobId: started.jobId!, action: 'resume',
      uid: stPaused.account!.uid, remaining: '10', revision: stPaused.revision, mode: 'fok',
    }, 'tester'),
    /L205 冲突/,
  );
  assert.ok(l205Inputs.at(-1)?.symbols?.includes('EWYUSDT'));

  // 停止任务并挂起非 legacy 杠杆变更 -> P1-14 l205Claims 须上报 EWYUSDT
  await svc.command('control', { confirm: true, requestId: 'p14-stop', jobId: started.jobId!, action: 'stop' }, 'tester');
  const stLev = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  await svc.command('leverage', {
    confirm: true, requestId: 'p14-lev', uid: stLev.account!.uid,
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', leverage: '15',
    expectedLeverage: '20', expectedPosition: '0', revision: stLev.revision, positionVersion: stLev.account!.positionVersion,
  }, 'tester');
  const claims = svc.l205Claims();
  assert.ok(claims.symbols?.includes('EWYUSDT'), 'l205Claims 须纳入 s.leverage.symbol 的标的');
});

// ============================================================================
// P1-12
// ============================================================================
test('P1-12: 瞬时 lookup/cancel 重试与超时必撤、L234+L054 滞后收敛、外部仓位零重试、OrderRejected 走 reads.settle、stopRequested 置 stopped', async t => {
  // 1. 瞬时 lookup 报错在期限内重试且超时必触发 cancel；瞬时 cancel 失败重试最多 3 次
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p12-retry-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-19T14:00:00Z');
    let lookupAttempts = 0;
    let cancelAttempts = 0;
    let liveOrd: Order | null = null;
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.job = {
        id: 'job-p12-1', plan: basePlan({ mode: 'maker', qty: '10', slice: '10' }),
        status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const mkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock),
    };
    await executePairBatch({
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: (): CrossExClient => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          liveOrd = { ...intent, id: '98001', at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' };
          return '98001';
        },
        async lookup() {
          lookupAttempts++;
          if (lookupAttempts === 1) throw new Error('502 transient lookup');
          return liveOrd;
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {
        cancelAttempts++;
        if (cancelAttempts === 1) throw new Error('CrossEx 写入结果未知，请按原请求核对');
        if (liveOrd) liveOrd = { ...liveOrd, terminal: true, status: 'CANCELLED', at: clock };
      },
    });
    assert.ok(lookupAttempts >= 3);
    assert.equal(cancelAttempts, 2, '瞬时 429/502 撤单失败须重试直至成功');
    assert.equal(book.state.job?.pending, null);
    assert.equal(book.state.job?.status, 'running');
  }

  // 2. L234 挂单滞留 + L054 持仓延迟回读经 readAccountAfterGenericSettled 收敛；外部仓位零重试阻断
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p12-lag-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-19T14:00:00Z');
    const orders = new Map<string, Order>();
    let accCalls = 0;
    let firstPlaced: Order | null = null;
    const realPos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.job = {
        id: 'job-p12-lag', plan: basePlan({ mode: 'fok', qty: '10', slice: '10' }),
        status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const mkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock),
    };
    await executePairBatch({
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: (): CrossExClient => ({
        async account() {
          accCalls++;
          // 第 2 次读取（首腿刚结清）：模拟 L234 滞留已结清单 + L054 持仓滞后 1 次
          if (accCalls === 2 && firstPlaced) {
            return accountOf(clock, {
              openOrders: [{ ...firstPlaced, terminal: false, status: 'OPEN' }],
              positions: { GATE: '0', BINANCE: '0', OKX: '0' },
              positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' },
            });
          }
          return accountOf(clock, {
            positions: { GATE: '0', BINANCE: realPos.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
            positionsBySymbol: { ...realPos },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          const ord: Order = { ...intent, id: `9810${orders.size + 1}`, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
          if (!firstPlaced) firstPlaced = ord;
          orders.set(intent.text, ord);
          const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
          realPos[intent.symbol!] = new D(realPos[intent.symbol!] ?? '0').plus(delta).toFixed();
          return ord.id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
    });
    assert.equal(book.state.job?.status, 'completed');
    assert.ok(accCalls >= 4, '应经历 L234/L054 重试后收敛完成');
  }

  // 3. reconcileGenericPending 尊重 stopRequested: true -> 置 stopped 而非 paused
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p12-stopreq-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const clock = Date.parse('2026-12-19T14:00:00Z');
    const pend: Intent = {
      venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL', qty: '10', price: '100',
      reduceOnly: false, orderType: 'LIMIT', tif: 'POC', text: 'cx-m-11111111-1111-4111-8111-111111111111',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.inBatch = true;
      s.pendingId = '98201';
      s.job = {
        id: 'job-sr', plan: basePlan({ mode: 'maker', qty: '10', slice: '10' }),
        status: 'review', stopRequested: true, message: '', done: '0', batches: 0,
        nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: pend, lastOrders: [],
      };
    });
    await reconcileGenericPending({
      book,
      market: { async read() { throw new Error('unused'); } },
      client: (): CrossExClient => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new Error('no'); },
        async lookup() { return { ...pend, id: '98201', at: clock, terminal: true, filled: '0', average: null, status: 'CANCELLED' }; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async () => {},
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
    });
    assert.equal(book.state.job?.status, 'stopped');
  }
});

// ============================================================================
// P1-16 & P1-18
// ============================================================================
test('P1-16/P1-18: pair-pricing USD 价差/Maker 夹紧/费用/L227 双腿最小量预留；收盘死区不早写死、add 封顶回落 trim_anchor、连续零成交暂停', async t => {
  const now = Date.parse('2026-12-19T14:00:00Z');

  // 1. P1-16: 跨计价币 qty 组合（USDT vs USDC，fx=1.0002）价差折 USD、Maker 腿按 spreadBps 夹紧、open/close/roundTripFee 非空
  const crossQtyPair: PairConfig = {
    id: 'gate-ewy-bybit-ewy-1x',
    label: 'Gate EWY USDT 多 + Bybit EWY USDC 空',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const mktQty: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now, ruleOf({ min: '0.1', step: '0.1', minNotional: '5' })),
    short: quoteOf('BYBIT', 'BYBIT_FUTURE_EWY_USDC', '50.2', now, ruleOf({ min: '1', step: '0.1', minNotional: '5' })),
  };
  const priced = computePairPricing(
    mktQty,
    basePlan({ mode: 'maker', makerLeg: 'A', pair: crossQtyPair, qty: '1.5', slice: '1', spreadBps: '10', feeBps: '5' }),
    accountOf(now),
    {},
    now,
  );
  // L227: minB=1 > minA=0.1，总 1.5、每批 1 拆分 2 批会留 0.5 < minB(1)，必须报错阻断防末批卡死！
  assert.ok(priced.errors.some(e => e.includes('无法按每批上限拆分')));

  const pricedOk = computePairPricing(
    mktQty,
    basePlan({ mode: 'maker', makerLeg: 'A', pair: crossQtyPair, qty: '4', slice: '2', spreadBps: '10', feeBps: '5' }),
    accountOf(now),
    {},
    now,
  );
  assert.deepEqual(pricedOk.errors, []);
  assert.ok(pricedOk.open !== null && Number(pricedOk.open.spreadBps) > 0, 'open 价差须非空且按 USD 折算');
  assert.ok(pricedOk.close !== null, 'close 价差须非空');
  assert.ok(pricedOk.roundTripFee !== null && Number(pricedOk.roundTripFee) > 0, 'roundTripFee 须非空');
  assert.ok(pricedOk.roundTripPnl !== null, 'roundTripPnl 须非空');
  // 提高 spreadBps 至 100 bps 时，Maker 挂单限价被夹紧低于盘口 bid
  const clamped = computePairPricing(
    mktQty,
    basePlan({ mode: 'maker', makerLeg: 'A', pair: crossQtyPair, qty: '4', slice: '2', spreadBps: '100', feeBps: '5' }),
    accountOf(now),
    {},
    now,
  );
  assert.ok(clamped.gateLimit && new D(clamped.gateLimit).lt(mktQty.gate.bid!));

  // 2. P1-18: add 受风控封顶不足 minB 且 tierGuard='trim_anchor' 时自动回落 trim_anchor
  const tightTiers: Tier[] = [{ min: '0', max: '6050', maintenance: '0.01', deduction: '0', leverage: '20' }];
  const mktTight: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now, ruleOf({ min: '10', step: '1', tiers: tightTiers })),
  };
  const fallbackTrim = computeRebalanceMetrics({
    pair: EWY_PAIR,
    owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '115' }, // 115*50=5750, cap=6050*0.98=5929, headroom=179 -> 3 股 < minB(10)
    account: accountOf(now, {
      positions: { GATE: '0', BINANCE: '-30', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '115' },
    }),
    market: mktTight,
    config: { ...DEFAULT_REBALANCE_CONFIG, tierGuard: 'trim_anchor', minDeltaUsd: 100, minDriftPct: 1 },
    now,
  });
  assert.equal(fallbackTrim.action, 'trim_anchor');
  assert.equal(fallbackTrim.reduceOnly, true);

  // 3. P1-18: 收盘模式窗口早段（15:15 ET）死区内不写死 lastAutoNyDate，15:45 ET 偏离触发时正常执行；连续 5 次零成交自动暂停
  const dir = mkdtempSync(join(tmpdir(), 'cx-p18-'));
  // 2026-12-21 周一美股收盘 21:00 UTC (16:00 ET)：窗口 20:15~20:55 UTC
  let svcClock = Date.parse('2026-12-21T20:20:00Z');
  let markB = '50'; // 初始 10 KORU (1000) / 60 EWY (3000) -> 死区内
  const pos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
  const orders = new Map<string, Order>();
  let rebZeroFill = false;
  let rebPlaces = 0;
  let positionVersion: string | undefined = 'v1';

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => svcClock,
    pause: async ms => { svcClock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', svcClock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', markB, svcClock) }; },
    },
    clientFactory: () => ({
      async account() { return accountOf(svcClock, { positionVersion, positions: { GATE: '0', BINANCE: pos.BINANCE_FUTURE_KORU_USDT, OKX: '0' }, positionsBySymbol: { ...pos } }); },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        if (intent.text.startsWith('cx-reb-')) rebPlaces++;
        const fill = intent.text.startsWith('cx-reb-') && rebZeroFill ? '0' : intent.qty;
        const ord: Order = {
          ...intent, id: `9850${orders.size + 1}`, at: svcClock, terminal: true,
          filled: fill, average: fill === '0' ? null : intent.price, status: fill === '0' ? 'CANCELLED' : 'FILLED',
        };
        orders.set(intent.text, ord);
        const delta = intent.side === 'BUY' ? new D(fill) : new D(fill).neg();
        pos[intent.symbol!] = new D(pos[intent.symbol!] ?? '0').plus(delta).toFixed();
        return ord.id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  await svc.command('setup', {
    confirm: true, requestId: 'p18-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const prevOpen = await svc.preview(basePlan({ qty: '10', slice: '10' }), 'tester');
  await svc.command('start', { confirm: true, requestId: 'p18-open', previewId: prevOpen.previewId, mode: 'fok' }, 'tester');
  await svc.tick();
  markB = '25';
  for (const attempted of [{ ...EWY_PAIR, ratio: '3.01' }, { ...EWY_PAIR, legA: EWY_PAIR.legB, legB: EWY_PAIR.legA }]) {
    await assert.rejects(svc.rebalancePreview({ pair: attempted }, 'tester'), /原组合/);
  }
  positionVersion = undefined;
  await assert.rejects(svc.rebalancePreview({ pair: EWY_PAIR, repair: 'reduce' }, 'tester'), /持仓身份缺失/);
  positionVersion = 'v1';
  const [abandoned, independent] = await Promise.all(['tester', 'other'].map(subject =>
    svc.rebalancePreview({ pair: EWY_PAIR, repair: 'hedge' }, subject)));
  assert.notEqual(independent.previewId, abandoned.previewId);
  markB = '50';
  await assert.rejects(svc.rebalancePreview({ pair: EWY_PAIR, repair: 'reduce' }, 'tester'));
  await assert.rejects(svc.command('rebalance', { confirm: true, requestId: 'ewy-abandoned', previewId: abandoned.previewId }, 'tester'), /预览已失效/);
  markB = '25';
  for (const repair of ['hedge', 'reduce']) {
    positionVersion = 'v1';
    const preview = await svc.rebalancePreview({ pair: EWY_PAIR, repair }, 'tester');
    positionVersion = repair === 'hedge' ? undefined : 'v2';
    await assert.rejects(svc.command('rebalance', { confirm: true, requestId: 'ewy-reused-' + repair, previewId: preview.previewId }, 'tester'), /预览已失效|持仓身份缺失/);
  }
  assert.equal(rebPlaces, 0);
  positionVersion = 'v1';
  markB = '50';
  const closeState = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  await svc.command('rebalance-config', {
    confirm: true, requestId: 'p18-cfg', activePair: EWY_PAIR,
    bindingVersion: closeState.bindingVersion, revision: closeState.revision,
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'close', windowStartBeforeCloseMin: 45, windowEndBeforeCloseMin: 5 },
  }, 'tester');

  // 15:20 ET 死区内 tick -> 不得写死 lastAutoNyDate
  await svc.tick();
  assert.equal(svc.readonlyState().rebalance?.lastAutoNyDate, null);
  assert.equal(rebPlaces, 0);

  // 15:45 ET 偏离超阈值 -> 成功触发自动调仓并写入 lastAutoNyDate
  svcClock = Date.parse('2026-12-21T20:45:00Z');
  markB = '80'; // 60*80=4800 > 3000 -> reduce
  await svc.tick();
  assert.equal(rebPlaces, 1);
  assert.equal(svc.readonlyState().rebalance?.lastAutoNyDate, '2026-12-21');

  // 连续 5 次零成交自动暂停（切 interval 模式测试）
  rebZeroFill = true;
  markB = '120'; // 再次制造超配
  const intervalState = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
  await svc.command('rebalance-config', {
    confirm: true, requestId: 'p18-cfg-int', activePair: EWY_PAIR,
    bindingVersion: intervalState.bindingVersion, revision: intervalState.revision,
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5 },
  }, 'tester');
  for (let i = 0; i < MAX_CONSECUTIVE_ZERO_FILLS; i++) {
    svcClock += 40 * 60_000;
    await svc.tick();
  }
  assert.equal(svc.readonlyState().rebalance?.config.enabled, false, '连续零成交达到上限后自动调仓须自动暂停');
});

// ============================================================================
// P2-21 ~ P2-30
// ============================================================================
test('P2-21~P2-30: 首批读盘异常不误熔断、对冲拒单不误清 inBatch、全计划保证金/逐仓校验、空杠杆拒绝与 verifyLeverage、锁竞争不耗重试与 SIGTERM 锁、多所 history 与盘口深度', async t => {
  const now = Date.parse('2026-12-19T14:00:00Z');

  // P2-22: 全计划保证金校验、positionMaxLeverage===null 拒绝、逐仓合约检查计价币余额
  {
    const mkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now),
    };
    const badPosMax = computePairPricing(
      mkt,
      basePlan({ qty: '10', slice: '10' }),
      accountOf(now, { positionMaxLeverageBySymbol: { GATE_FUTURE_EWY_USDT: null } }),
      { BINANCE_FUTURE_KORU_USDT: '-5', GATE_FUTURE_EWY_USDT: '30' },
      now,
    );
    assert.ok(badPosMax.errors.some(e => e.includes('持仓杠杆上限无效')));

    const isoMkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
      short: quoteOf('HYPERLIQUID', 'HYPERLIQUID_FUTURE_EWY_USDC', '50', now, ruleOf({ supportCross: false, hlMaxNotional: '5000000' }),
        { bookSpec: { native: 'EWY', at: now, value: '1', step: '0.1', tick: '0.01' } }),
    };
    const isoPair: PairConfig = {
      id: 'bn-koru-hl-ewy-3x', label: 'HL ISO',
      legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
      legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', side: 'LONG' },
      ratioMode: 'notional', ratio: '3',
    };
    const isoNoCoin = computePairPricing(
      isoMkt,
      basePlan({ pair: isoPair, mode: 'maker', qty: '10', slice: '10' }),
      accountOf(now, { assetCoins: ['USDT'] }),
      {},
      now,
    );
    assert.ok(isoNoCoin.errors.some(e => e.includes('逐仓') && e.includes('USDC')));
  }

  // P2-21 + P2-28: 首行读盘异常正常 paused（非 halted）；submitAndWait 凭据失败不落 pending；首腿成交后对冲腿 OrderRejected 保留 inBatch=true
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p2128-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const clock = now;
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.job = {
        id: 'job-p21', plan: basePlan({ qty: '10', slice: '10' }),
        status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    // 首行读盘异常
    await executePairBatch({
      book,
      market: { async read() { throw new Error('market down'); }, async readPair() { throw new Error('market down'); } },
      client: () => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place() { return '1'; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock, pause: async () => {}, stopping: () => false, reads: privateReads(book), cancelMaker: async () => {},
    });
    assert.equal(book.state.job?.status, 'paused');
    assert.equal(book.state.inBatch, false);

    // P2-28: submitAndWait 中 client(guard) 抛错 -> 不落 pending 且 inBatch=false
    const mkt: Market = {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock),
    };
    book.update(s => { s.job!.status = 'running'; s.job!.nextAt = clock; });
    await executePairBatch({
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: guard => {
        if (guard) throw new ContractError(409, 'precondition_failed', '请重新核对 CrossEx 专用凭据，连接已失效');
        return {
          async account() { return accountOf(clock); },
          async history() { return { orders: [], trades: [] }; },
          async place() { throw new Error('must not place'); },
          async lookup() { return null; },
          async proveMissing() {},
          async setLeverage() {},
        };
      },
      now: () => clock, pause: async () => {}, stopping: () => false, reads: privateReads(book), cancelMaker: async () => {},
    });
    assert.equal(book.state.job?.pending, null);
    assert.equal(book.state.inBatch, false);
    assert.equal(book.state.job?.status, 'paused');

    // P2-21: 首腿成交后对冲腿 OrderRejected 保留 inBatch=true
    book.update(s => { s.job!.status = 'running'; s.job!.nextAt = clock; });
    const pos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
    const orders = new Map<string, Order>();
    await executePairBatch({
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: () => ({
        async account() { return accountOf(clock, { positions: { GATE: '0', BINANCE: pos.BINANCE_FUTURE_KORU_USDT, OKX: '0' }, positionsBySymbol: { ...pos } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          if (intent.symbol === 'BINANCE_FUTURE_KORU_USDT') {
            const ord: Order = { ...intent, id: '99101', at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
            orders.set(intent.text, ord);
            pos.BINANCE_FUTURE_KORU_USDT = '-10';
            return ord.id;
          }
          throw new OrderRejected('对冲拒单');
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock, pause: async () => {}, stopping: () => false, reads: privateReads(book), cancelMaker: async () => {},
    });
    assert.equal(book.state.job?.status, 'review');
    assert.equal(book.state.inBatch, true, '首腿已成交后对冲腿被拒不得误清 inBatch');
  }

  // P2-23: liveLev === '' 被拒 & verifyLeverage 检查 ownedBySymbol 且文案含 symbol
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p23-'));
    let clock = now;
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.owned = { GATE: '0', BINANCE: '-10', OKX: '0' };
      s.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '60' };
      s.leverage = { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', target: '15', requestedAt: clock - 130_000, requestId: 'req-lev-1' };
    });
    const rt: Runtime = {
      book,
      market: { async read() { throw new Error('unused'); } },
      client: () => ({
        async account() {
          return accountOf(clock, {
            leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '15' },
            positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
            positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '60' },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place() { return '1'; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book), cancelMaker: async () => {},
    };
    // 缺 revision 且存在非 legacy 持仓时不得按空仓豁免
    await assert.rejects(
      () => verifyLeverage(rt, { pendingRequestId: 'req-lev-1', uid: '1001', observed: '15', positionVersion: 'v1' }),
      /账户、任务或持仓已变化/,
    );
    const okMsg = await verifyLeverage(rt, {
      pendingRequestId: 'req-lev-1', uid: '1001', observed: '15', revision: book.revision, positionVersion: 'v1',
    });
    assert.ok(okMsg.includes('GATE_FUTURE_EWY_USDT'));
  }

  // P2-24 + P2-25 + P2-29: 锁竞争不耗尽 generic 重试预算；cx-i- 后台恢复；多所 history 透传 symbol；rebalance.pending 进入 tracked 且非终态不误标 conflict
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p2425-'));
    let clock = now;
    let lockAllow = true;
    const seenHistorySyms: string[] = [];
    const seenTrackedLists: string[][] = [];
    let lookupCalls = 0;

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => clock,
      pause: async ms => { clock += ms; },
      holdLocks: async () => {
        if (!lockAllow) throw new Error('lock held');
        return { release() {} };
      },
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
      },
      clientFactory: (_creds, _fetch, _guard, _uid, _sock, tracked) => ({
        async account() {
          if (tracked) seenTrackedLists.push([...tracked()]);
          return accountOf(clock, { leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '' } });
        },
        async history() { return { orders: [], trades: [] }; },
        async historyPage(kind, venue, _page, sym) {
          if (sym) seenHistorySyms.push(`${kind}:${venue}:${sym}`);
          return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: { total: 0, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false } };
        },
        async place() { return '99501'; },
        async lookup(intent) {
          lookupCalls++;
          return { ...intent, id: '99501', at: clock, terminal: true, filled: '0', average: null, status: 'CANCELLED' };
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    await svc.command('setup', {
      confirm: true, requestId: 'p24-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');

    // P2-23: liveLev === '' 时 leverage 命令拒绝
    const stEmptyLev = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
    await assert.rejects(
      () => svc.command('leverage', {
        confirm: true, requestId: 'p23-empty', uid: stEmptyLev.account!.uid,
        venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', leverage: '15',
        expectedLeverage: '', expectedPosition: '0', revision: stEmptyLev.revision, positionVersion: stEmptyLev.account!.positionVersion,
      }, 'tester'),
      /当前杠杆无效/,
    );

    // P2-25: 切换非 legacy 组合后，history 支持 BYBIT 筛选且向 historyPage 透传非 legacy symbol
    await svc.command('rebalance-config', {
      confirm: true, requestId: 'p25-pair', config: DEFAULT_REBALANCE_CONFIG, activePair: EWY_PAIR,
    }, 'tester');
    const latest = await svc.state('BINANCE', 'tester', { pair: EWY_PAIR });
    const authorize = { requestId: 'ewy-rule-1', confirm: true, revision: latest.revision,
      bindingVersion: latest.bindingVersion, activePair: EWY_PAIR, config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true } };
    await assert.rejects(svc.command('rebalance-config', { ...authorize, requestId: 'ewy-old-1', bindingVersion: 'old' }, 'tester'), /调仓账户/);
    const saved = await svc.command('rebalance-config', authorize, 'tester');
    assert.deepEqual(await svc.command('rebalance-config', authorize, 'tester'), saved);
    await assert.rejects(svc.command('rebalance-config', { ...authorize, config: { ...authorize.config, forceDeltaUsd: 550 } }, 'tester'), /请求编号/);
    await svc.command('rebalance-config', { ...authorize, requestId: 'ewy-off-1', config: DEFAULT_REBALANCE_CONFIG }, 'tester');
    const histPage = await svc.history({ view: 'trades', venue: 'BYBIT', page: 1, pageSize: 50 }, 'tester');
    assert.equal(histPage.venue, 'BYBIT');
    assert.ok(seenHistorySyms.includes('trades:GATE:GATE_FUTURE_EWY_USDT'));

    // P2-24: 写入 cx-f- 未决单后重启，前 12 次 tick 拿不到锁不耗尽 10 轮预算，第 13 次拿到锁成功结清！
    svc.close();
    const seed24 = openLedger(dir, () => {});
    const pendingFok: Intent = {
      venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL', qty: '10', price: '100',
      reduceOnly: false, orderType: 'LIMIT', tif: 'FOK', text: 'cx-f-22222222-2222-4222-8222-222222222222',
    };
    seed24.update(s => {
      s.inBatch = true;
      s.pendingId = '99501';
      s.job = {
        id: 'job-p24', plan: basePlan({ mode: 'fok', qty: '10', slice: '10' }),
        status: 'review', message: '', done: '0', batches: 0,
        nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: pendingFok, lastOrders: [],
      };
    });
    seed24.close();

    lockAllow = false;
    lookupCalls = 0;
    const svc24 = openCrossEx({
      dir,
      assertWriter() {},
      now: () => clock,
      pause: async ms => { clock += ms; },
      holdLocks: async () => {
        if (!lockAllow) throw new Error('lock held');
        return { release() {} };
      },
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
      },
      clientFactory: () => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new Error('no resend'); },
        async lookup(intent) {
          lookupCalls++;
          return { ...intent, id: '99501', at: clock, terminal: true, filled: '0', average: null, status: 'CANCELLED' };
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    t.after(() => { svc24.close(); });
    for (let i = 0; i < 12; i++) {
      await svc24.tick();
      clock += 5000;
    }
    assert.equal(lookupCalls, 0);
    // 释放锁后，第 13 次 tick 仍保有完整预算并成功结清 cx-f-
    lockAllow = true;
    await svc24.tick();
    assert.equal(lookupCalls, 1);
    assert.equal(svc24.readonlyState().job?.pending, null);
    assert.equal(svc24.readonlyState().job?.status, 'paused');

    // P2-24 SIGTERM drain: 停机排水阶段未持锁也能通过 allowStopping=true 获取同 UID 锁并核清未决单
    svc24.close();
    const seedDrain = openLedger(dir, () => {});
    seedDrain.update(s => {
      s.inBatch = true;
      s.pendingId = '99502';
      s.job = {
        id: 'job-drain', plan: basePlan({ mode: 'fok', qty: '10', slice: '10' }),
        status: 'review', message: '', done: '0', batches: 0,
        nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: { ...pendingFok, text: 'cx-f-44444444-4444-4444-8444-444444444444' }, lastOrders: [],
      };
    });
    seedDrain.close();
    lockAllow = false;
    let drainLookups = 0;
    const svcDrain = openCrossEx({
      dir,
      assertWriter() {},
      now: () => clock,
      pause: async ms => { clock += ms; },
      holdLocks: async () => {
        if (!lockAllow) throw new Error('lock held');
        return { release() {} };
      },
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
      },
      clientFactory: () => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new Error('no resend'); },
        async lookup(intent) {
          drainLookups++;
          return { ...intent, id: '99502', at: clock, terminal: true, filled: '0', average: null, status: 'CANCELLED' };
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    t.after(() => { svcDrain.close(); rmSync(dir, { recursive: true, force: true }); });
    await svcDrain.tick(); // ready 阶段拿锁失败，保持无锁
    lockAllow = true; // 模拟旧写者释放锁，进入 SIGTERM 排水
    svcDrain.beginStop();
    await svcDrain.run({ stopped: () => true, pause: async () => {}, notReady: () => null });
    assert.equal(drainLookups, 1, 'SIGTERM 排水阶段须通过 allowStopping=true 取得同 UID 锁并核清未决单');
    assert.equal(svcDrain.readonlyState().job?.pending, null);
  }

  // P2-26 + P2-29 + P2-30: rebalance 盘口深度不足阻断、非终态查询不误标 conflict、requireOwned 不被吞、catalog 透传 signal
  {
    // P2-30: rebalance 盘口深度不足阻断
    const thinShort = quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now, ruleOf(), {
      asks: [['50.01', '2']], // 需加仓约 60 股，深度仅 2 股
    });
    const thinMetrics = computeRebalanceMetrics({
      pair: EWY_PAIR,
      owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
      ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
      account: accountOf(now, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' } }),
      market: { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now), short: thinShort },
      config: DEFAULT_REBALANCE_CONFIG,
      now,
    });
    assert.equal(thinMetrics.ready, false);
    assert.match(thinMetrics.blockedReason ?? '', /深度不足/);

    // P2-26 + P2-29: resolvePendingRebalance 多次非终态回查不误标 conflict，终态后若 requireOwned 失败必须抛出不得吞错
    const dir26 = mkdtempSync(join(tmpdir(), 'cx-p2629-'));
    const book26 = openLedger(dir26, () => {});
    t.after(() => { book26.close(); rmSync(dir26, { recursive: true, force: true }); });
    const intent26: Intent = {
      venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '10', price: '50.1',
      reduceOnly: false, orderType: 'LIMIT', tif: 'IOC', text: 'cx-reb-33333333-3333-4333-8333-333333333333',
    };
    book26.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.owned = { GATE: '0', BINANCE: '-10', OKX: '0' };
      s.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '40' };
      s.rebalance = {
        ...emptyRebalanceState(),
        pending: {
          intent: intent26, pair: EWY_PAIR, targetLeg: 'legB', reason: 't', sentAt: now,
          orderId: '99601', filled: '0', updatedAt: now, orderUpdateAt: 0, evidenceSeen: true,
          positive: false, conflict: false, reads: 0, baseOwned: '40', action: 'add', auto: false,
        },
      };
    });
    let terminalNow = false;
    const rt26: Runtime = {
      book: book26,
      market: { async read() { throw new Error('unused'); } },
      client: () => ({
        async account() {
          // 故意返回与账本不符的外部仓位，验证 resolvePendingRebalance 不吞 requireOwned 异常
          return accountOf(now, {
            positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
            positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '999' },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place() { return '99601'; },
        async lookup() {
          return {
            ...intent26, id: '99601', at: now, terminal: terminalNow,
            filled: terminalNow ? '10' : '0', average: terminalNow ? '50.1' : null,
            status: terminalNow ? 'FILLED' : 'OPEN',
          };
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => now, pause: async () => {}, stopping: () => false, reads: privateReads(book26), cancelMaker: async () => {},
    };
    // 连续 3 轮非终态（共 9 次 lookup）绝不触发 conflict
    for (let r = 0; r < 3; r++) {
      await assert.rejects(() => resolvePendingRebalance(rt26), /未确认/);
      assert.equal(book26.state.rebalance?.pending?.conflict, false);
    }
    // 终态后若实仓异常，必须抛出 requireOwned 错而不吞错
    terminalNow = true;
    await assert.rejects(() => resolvePendingRebalance(rt26), /外部仓位/);

    // P2-30: catalog.ts 透传 AbortSignal
    let receivedSignal: AbortSignal | null | undefined;
    const catSig = createCatalog(async (_url, init) => {
      receivedSignal = init?.signal;
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await catSig.search({ refresh: true });
    assert.ok(receivedSignal instanceof AbortSignal);

    // P2-27: 非 legacy 的 gate- 前缀自定义组合不被误判为 legacy KORU
    assert.equal(isLegacyKoruPair({
      id: 'gate-custom-ewy-1x', label: 'Gate EWY + BN EWY',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'SHORT' },
      ratioMode: 'qty', ratio: '1',
    }), false);
  }
});

test('R3 #88 P1-1: resolvePendingOrder 在 pause/preemptInFlight/lookupFailed/SIGTERM drain 后走真实定时退避，不发生 0ms 查单风暴', async t => {
  function trace(now: () => number) {
    const lookupAt: number[] = [], cancelAt: number[] = [];
    const originals = new Set<string>();
    return {
      lookupAt, cancelAt,
      lookup(intent: Intent, id?: string | null) {
        lookupAt.push(now());
        originals.add(intent.text + '/' + id);
      },
      async cancel(intent: Intent, id: string) {
        cancelAt.push(now());
        originals.add(intent.text + '/' + id);
      },
      checkOriginal(text: string, id: string) {
        assert.deepEqual([...originals], [text + '/' + id], '查单与保护性撤余只能使用本次挂单原号');
      },
    };
  }
  // 1) 挂单期间并发 pause（stopSignal=true）且 cancel 延迟 3 轮后才落终态 -> 必须经 runtime.pause(250) 退避，lookup 次数严格有界
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p11-pause-'));
    let clock = Date.parse('2026-12-20T01:00:00Z');
    const start = clock, calls = trace(() => clock - start);
    const placed: Intent[] = [];
    let liveMaker: Order | null = null;
    let cancelAtLookup = -1;
    let releaseResting: (() => void) | null = null;
    const pauseIntervals: number[] = [];

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => clock,
      pause: async ms => {
        pauseIntervals.push(ms);
        clock += ms;
        if (pauseIntervals.length === 1) releaseResting?.();
        await new Promise<void>(r => setTimeout(r, 2));
      },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
      },
      clientFactory: (_creds, _fetch, guard) => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard?.();
          placed.push(intent);
          liveMaker = { ...intent, id: '99101', at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' };
          return '99101';
        },
        async lookup(intent, id) {
          calls.lookup(intent, id);
          const lookupCalls = calls.lookupAt.length;
          if (cancelAtLookup > 0 && lookupCalls >= cancelAtLookup + 3 && liveMaker) {
            liveMaker = { ...liveMaker, terminal: true, status: 'CANCELLED', at: clock };
          }
          return liveMaker && liveMaker.text === intent.text ? liveMaker : null;
        },
        async cancel(intent, id) {
          if (cancelAtLookup < 0) cancelAtLookup = calls.lookupAt.length;
          await calls.cancel(intent, id);
          // 刻意不同步置 terminal=true，验证撤单后等待终态期间必须走 250ms 真实退避而非 0ms 紧循环
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

    await svc.command('setup', {
      confirm: true, requestId: 'p11-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');
    const prev = await svc.preview(basePlan({ mode: 'maker', makerLeg: 'B', qty: '10', slice: '10' }), 'tester');
    const started = await svc.command('start', { confirm: true, requestId: 'p11-start', previewId: prev.previewId, mode: 'maker', makerLeg: 'B' }, 'tester');
    const waitRest = new Promise<void>(r => { releaseResting = r; });
    const tickTask = svc.tick();
    await waitRest;
    await svc.command('control', { confirm: true, requestId: 'p11-pause', jobId: started.jobId!, action: 'pause' }, 'tester');
    await tickTask;

    assert.equal(svc.readonlyState().job?.status, 'paused');
    assert.equal(svc.readonlyState().job?.pending, null);
    assert.equal(placed.length, 1);
    calls.checkOriginal(placed[0]!.text, '99101');
    assert.deepEqual(calls.cancelAt, [500]);
    assert.deepEqual(calls.lookupAt, [0, 500, 750, 1000, 1250]);
    assert.deepEqual(pauseIntervals, [500, 250, 250, 250]);
  }

  // 2) preemptInFlight + lookup 持续网络失败 -> 每次失败后必须走 500ms 定时退避，且在 3s 超时内退出（绝不空转）
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p11-lookupfail-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-20T01:10:00Z');
    let fence = 0;
    const start = clock, calls = trace(() => clock - start);
    const placed: Intent[] = [];
    const pauseIntervals: number[] = [];
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = EWY_PAIR;
      s.job = {
        id: 'job-p11-fail',
        status: 'running',
        plan: basePlan({ mode: 'maker', makerLeg: 'B', qty: '10', slice: '10' }),
        done: '0',
        batches: 0,
        nextAt: clock,
        createdAt: clock,
        validUntil: clock + 86_400_000,
        updatedAt: clock,
        message: '',
        pending: null,
        ioc: null,
        lastOrders: [],
      };
    });
    const rt: Runtime = {
      book,
      market: {
        async read() { throw new Error('unused'); },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock) }; },
      },
      client: () => ({
        async account() { return accountOf(clock); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) { placed.push(intent); return '99102'; },
        async lookup(intent, id) {
          calls.lookup(intent, id);
          if (calls.lookupAt.length === 1) fence += 1; // 模拟急停 preemptInFlight
          throw new Error('429 rate limited');
        },
        async cancel() {},
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { pauseIntervals.push(ms); clock += ms; },
      stopping: () => false,
      killFence: () => fence,
      reads: privateReads(book),
      cancelMaker: calls.cancel,
    };
    await executePairBatch(rt);
    assert.equal(book.state.job?.status, 'review');
    assert.equal(placed.length, 1);
    calls.checkOriginal(placed[0]!.text, '99102');
    assert.deepEqual(book.state.job?.pending, placed[0]);
    assert.equal(book.evidence.pendingId, '99102');
    assert.equal(book.state.inBatch, true);
    assert.equal(book.state.job?.done, '0');
    // 首撤立即保护，后两次重撤不延长三秒窗口。截止点不再发第七次查询。
    assert.deepEqual(calls.cancelAt, [0, 1000, 2000]);
    assert.deepEqual(calls.lookupAt, [0, 500, 1000, 1500, 2000, 2500]);
    assert.deepEqual(pauseIntervals, [500, 500, 500, 500, 500, 500]);
    assert.equal(clock - start, 3000);
  }

  // 3) SIGTERM drain（不向 openCrossEx 注入自定义 pause，context.stopped()===true 且 context.pause 0ms 短路）：
  //    reconcileGenericPending 在 drain 期间必须改用真实 setTimeout 定时等待，不发生 0ms 查单风暴
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p11-drain-'));
    const calls = trace(Date.now);
    const { lookupAt } = calls;
    let ctxPauseCalls = 0;
    const pendingIntent: Intent = {
      venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '10', price: '50',
      reduceOnly: false, orderType: 'LIMIT', tif: 'POC', text: 'cx-m-44444444-4444-4444-8444-444444444444',
    };
    const svc = openCrossEx({
      dir,
      assertWriter() {},
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', Date.now()), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', Date.now()) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', Date.now()), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', Date.now()) }; },
      },
      clientFactory: () => ({
        async account() { return accountOf(Date.now()); },
        async history() { return { orders: [], trades: [] }; },
        async place() { return '99103'; },
        async lookup(intent, id) {
          calls.lookup(intent, id);
          const terminal = lookupAt.length >= 3;
          return {
            ...intent, id: '99103', at: Date.now(), terminal,
            filled: '0', average: null, status: terminal ? 'CANCELLED' : 'OPEN',
          };
        },
        cancel: calls.cancel,
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    let svc2: ReturnType<typeof openCrossEx> | null = null;
    t.after(() => {
      svc2?.close();
      svc.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await svc.command('setup', {
      confirm: true, requestId: 'p11-drain-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');
    // 写入在途通用 Maker 挂单以触发 drain 阶段的 reconcileGenericPending
    const ledger = openLedger(dir, () => {});
    ledger.update(s => {
      const tNow = Date.now();
      s.activePair = EWY_PAIR;
      s.inBatch = true;
      s.pendingId = '99103';
      s.pendingAt = tNow;
      s.job = {
        id: 'job-p11-drain',
        status: 'running',
        plan: basePlan({ mode: 'maker', makerLeg: 'B', qty: '10', slice: '10' }),
        done: '0',
        batches: 0,
        nextAt: null,
        createdAt: tNow,
        validUntil: tNow + 86_400_000,
        updatedAt: tNow,
        message: '',
        pending: pendingIntent,
        ioc: null,
        lastOrders: [],
      };
    });
    ledger.close();
    // 重开服务加载待恢复账本，并用 stopped()===true & 0ms context.pause 模拟 SIGTERM drain
    svc.close();
    svc2 = openCrossEx({
      dir,
      assertWriter() {},
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', Date.now()), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', Date.now()) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', Date.now()), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', Date.now()) }; },
      },
      clientFactory: () => ({
        async account() { return accountOf(Date.now()); },
        async history() { return { orders: [], trades: [] }; },
        async place() { return '99103'; },
        async lookup(intent, id) {
          calls.lookup(intent, id);
          const terminal = lookupAt.length >= 3;
          return {
            ...intent, id: '99103', at: Date.now(), terminal,
            filled: '0', average: null, status: terminal ? 'CANCELLED' : 'OPEN',
          };
        },
        cancel: calls.cancel,
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    await svc2.run({
      stopped: () => true,
      pause: async () => { ctxPauseCalls += 1; },
      notReady: () => null,
    });
    assert.equal(ctxPauseCalls, 0, 'SIGTERM drain 不得委托会在 stopping 态 0ms 短路的 context.pause');
    calls.checkOriginal(pendingIntent.text, '99103');
    assert.equal(lookupAt.length, 3);
    assert.equal(calls.cancelAt.length, 1);
    assert.ok(calls.cancelAt[0]! >= lookupAt[0]!);
    // 实时时钟留调度误差，逐次检查退避，避免某一拍空转被另一拍的慢响应掩盖。
    const waits = [lookupAt[1]! - calls.cancelAt[0]!, lookupAt[2]! - lookupAt[1]!];
    assert.ok(waits.every(ms => ms >= 200), `drain 两次 250ms 轮询均须真实等待（实录 ${JSON.stringify(waits)}）`);
    assert.equal(svc2.readonlyState().job?.pending, null);
  }
});

test('R3 #88 P1-2: verifyMissingRebalance 捕获无 orderId 的 OrderEvidence 时置 conflict=true 并刷新 updatedAt，保留 120s handoff-conflict 出口', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p12-rebal-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const t0 = Date.parse('2026-12-20T02:00:00Z');
  let clock = t0;
  const intent: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '10', price: '50.1',
    reduceOnly: false, orderType: 'LIMIT', tif: 'IOC', text: 'cx-reb-55555555-5555-4555-8555-555555555555',
  };
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.owned = { GATE: '0', BINANCE: '-10', OKX: '0' };
    s.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '40' };
    s.rebalance = {
      ...emptyRebalanceState(),
      pending: {
        intent, pair: EWY_PAIR, targetLeg: 'legB', reason: 'timeout', sentAt: t0,
        orderId: null, filled: '0', updatedAt: t0, orderUpdateAt: 0, evidenceSeen: false,
        positive: false, conflict: false, reads: 0, baseOwned: '40', action: 'add', auto: false,
      },
    };
  });
  let flatAccount = false;
  const rt: Runtime = {
    book,
    market: { async read() { throw new Error('unused'); } },
    client: () => ({
      async account() {
        return accountOf(clock, flatAccount
          ? { positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' } }
          : { positions: { GATE: '0', BINANCE: '-10', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '40' } });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { return 'unused'; },
      async lookup() { return null; },
      async proveMissing() {
        // 模拟 ±120s 窗内存在缺 text 成交或分页头异常（抛出非无关 OrderEvidence 且未记录 orderId）
        throw new OrderEvidence();
      },
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async ms => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book),
    cancelMaker: async () => {},
  };

  const readPending = () => book.state.rebalance?.pending ?? null;

  // 1) 满 120s 后调用 verifyMissingRebalance 遇到无 orderId 的 OrderEvidence -> 必须同步置 conflict=true、evidenceSeen=true 并刷新 updatedAt
  clock = t0 + 125_000;
  await assert.rejects(() => verifyMissingRebalance(rt, intent.text), /无法完整证明原委托未创建/);
  const pendingAfter = readPending();
  assert.ok(pendingAfter);
  assert.equal(pendingAfter.orderId, null);
  assert.equal(pendingAfter.evidenceSeen, true);
  assert.equal(pendingAfter.conflict, true, '无 orderId 的非无关 OrderEvidence 必须置 conflict=true 避免永久死锁');
  assert.equal(pendingAfter.updatedAt, t0 + 125_000, '检出冲突时必须刷新 updatedAt=now() 以重算 120s 冲突观察窗');
  assert.equal(rebalanceAbsentAfter(book.state), null, '已见冲突证据后禁止再走 archive-missing');
  assert.equal(rebalanceConflictHandoffAfter(book.state), t0 + 245_000, '必须保留自检出冲突起满 120s 的 handoff-conflict 出口');

  // 2) 未满 120s 冲突观察窗 -> handoff-conflict 拒绝
  flatAccount = true;
  clock = t0 + 200_000;
  await assert.rejects(
    () => verifyHandoffRebalanceConflict(rt, { uid: '1001', revision: book.revision, pendingText: intent.text }),
    /尚未过 120 秒冲突观察等待期/,
  );

  // 3) 满 120s 且交易所侧已全平 -> handoff-conflict 成功解锁账户
  clock = t0 + 245_000;
  const handoff = await verifyHandoffRebalanceConflict(rt, { uid: '1001', revision: book.revision, pendingText: intent.text });
  book.update(handoff.change);
  assert.equal(readPending(), null, '冲突交接后必须清除 rebalance.pending 解锁账户');

  // 4) 补充验证 resolvePendingRebalance 捕获 OrderEvidence 时同样刷新 updatedAt=now()
  const t1 = t0 + 400_000;
  clock = t1 + 90_000;
  book.update(s => {
    s.rebalance = {
      ...emptyRebalanceState(),
      pending: {
        intent, pair: EWY_PAIR, targetLeg: 'legB', reason: 'timeout2', sentAt: t1,
        orderId: null, filled: '0', updatedAt: t1, orderUpdateAt: 0, evidenceSeen: false,
        positive: false, conflict: false, reads: 0, baseOwned: '0', action: 'add', auto: false,
      },
    };
  });
  const rtLookupErr: Runtime = {
    ...rt,
    client: () => ({
      async account() { return accountOf(clock); },
      async history() { return { orders: [], trades: [] }; },
      async place() { return 'unused'; },
      async lookup() { throw new OrderEvidence(); },
      async proveMissing() {},
      async setLeverage() {},
    }),
  };
  await assert.rejects(() => resolvePendingRebalance(rtLookupErr), OrderEvidence);
  const pendingAfterLookup = readPending();
  assert.equal(pendingAfterLookup?.conflict, true);
  assert.equal(pendingAfterLookup?.updatedAt, t1 + 90_000, 'resolvePendingRebalance 置 conflict 时须刷新 updatedAt');
});

test('R3 #88 P2-1 & P2-2: service.history 多合约截断按合约保留尾窗 + accountLevFor 空串返回 undefined 避免 DecimalError', async t => {
  // 1) P2-2: accountLevFor 对 leverage[venue] === '' 或 leverageBySymbol[sym] === '' 返回 undefined，允许 ?? fallback
  const accEmptyLegacy = accountOf(Date.now(), {
    leverage: { GATE: '', BINANCE: '', OKX: '' },
    leverageBySymbol: undefined,
  });
  assert.equal(accountLevFor(accEmptyLegacy, 'BINANCE_FUTURE_KORU_USDT'), undefined);
  assert.equal(accountLevFor(accEmptyLegacy, 'GATE_FUTURE_KORU_USDT') ?? '5', '5');
  assert.doesNotThrow(() => new D(accountLevFor(accEmptyLegacy, 'BINANCE_FUTURE_KORU_USDT') ?? '5'));

  const accEmptyBySym = accountOf(Date.now(), {
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
    leverageBySymbol: { BINANCE_FUTURE_EWY_USDT: '', BINANCE_FUTURE_KORU_USDT: '' },
  });
  assert.equal(accountLevFor(accEmptyBySym, 'BINANCE_FUTURE_EWY_USDT'), undefined);
  assert.equal(accountLevFor(accEmptyBySym, 'BINANCE_FUTURE_KORU_USDT'), undefined);

  // 2) P2-1: 同场所 BINANCE 同时存在 KORU（较新截断 tail=T0+50000）与 EWY（较旧截断 tail=T0+1000）两个未读完流，
  //    KORU 截断尾孤儿成交不得因 EWY 更早尾时间而漏标 truncated-boundary
  const dir = mkdtempSync(join(tmpdir(), 'cx-p21-hist-'));
  const t0 = Date.parse('2026-12-20T03:00:00Z');
  let hasOpenPositions = false;
  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => t0 + 100_000,
    pause: async () => {},
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', t0 + 100_000), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', t0 + 100_000) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', t0 + 100_000), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', t0 + 100_000) }; },
    },
    clientFactory: () => ({
      async account() {
        return accountOf(t0 + 100_000, hasOpenPositions
          ? {
            positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
            positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', BINANCE_FUTURE_EWY_USDT: '20' },
          }
          : {
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', BINANCE_FUTURE_EWY_USDT: '0' },
          });
      },
      async history() { return { orders: [], trades: [] }; },
      async historyPage(kind, venue, _page, sym) {
        if (kind === 'orders') {
          return {
            rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0,
            headers: { total: 0, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
          };
        }
        // 让 BINANCE KORU 与 BINANCE EWY 两条成交流均因 pagination-mismatch 变为 complete=false（未读完）
        if (venue === 'BINANCE' && sym === 'BINANCE_FUTURE_KORU_USDT') {
          return {
            rows: [{ id: 'tr-bn-koru-1', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL', qty: '5', price: '100', at: t0 + 50_000, text: 'cx-k-tail' }] as never,
            rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
            headers: { total: 999, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
          };
        }
        if (venue === 'BINANCE' && sym === 'BINANCE_FUTURE_EWY_USDT') {
          return {
            rows: [{ id: 'tr-bn-ewy-1', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'BUY', qty: '5', price: '50', at: t0 + 1_000, text: 'cx-e-tail' }] as never,
            rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
            headers: { total: 999, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
          };
        }
        return {
          rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0,
          headers: { total: 0, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
        };
      },
      async place() { return 'unused'; },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'p21-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  // 通过 rebalance-config 将 activePair 切换为 BN KORU + BN EWY，使 historyTargetSymbols 同时拉取 BINANCE 的 KORU 与 EWY 两条流
  const bnEwyPair = PAIR_PRESETS.find(p => p.id === 'bn-koru-bn-ewy-3x')!;
  await svc.command('rebalance-config', {
    confirm: true,
    requestId: 'p21-rc',
    config: DEFAULT_REBALANCE_CONFIG,
    activePair: bnEwyPair,
  }, 'tester');
  hasOpenPositions = true;
  await svc.state('BINANCE', 'tester', { pair: bnEwyPair });
  const hist = await svc.history({ view: 'unmatched', venue: 'BINANCE', refresh: true });
  const koruRow = hist.unmatched.find(u => u.text === 'cx-k-tail');
  const ewyRow = hist.unmatched.find(u => u.text === 'cx-e-tail');
  assert.equal(koruRow?.reason, 'truncated-boundary', 'KORU 较晚截断尾成交须保留 truncated-boundary 标记');
  assert.equal(ewyRow?.reason, 'truncated-boundary', 'EWY 截断尾成交须保留 truncated-boundary 标记');
});

test('KORU/EWY 挂单部分成交立即撤余，反向挂单守每批上限，核账不能消除封顶和残腿', async t => {
  for (const mode of ['partial', 'cap', 'close', 'condition', 'ws', 'late-ws', 'changed', 'delay', 'lost', 'funding', 'funding-before'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-ewy-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const start = Date.parse('2026-12-24T17:50:00Z');
    let now = start, canceled = false;
    const pair = EWY_PAIR, A = pair.legA.symbol, B = pair.legB.symbol;
    const pos = { [A]: mode === 'close' ? '-100' : '0', [B]: mode === 'close' ? '15' : '0' };
    const plan = basePlan({ mode: 'maker', makerLeg: mode === 'cap' || mode === 'close' ? 'B' : 'A',
      ...(mode === 'cap' || mode === 'lost' ? { qty: '30' } : {}),
      ...(mode === 'delay' ? { korea: { maxNakedSec: 2 } } : {}),
      ...(mode.startsWith('funding') ? { korea: { maxCarryBps: 10 } } : {}),
      ...(mode === 'close' ? { qty: '25', slice: '25', action: 'close' } : {}),
      ...(mode === 'condition' ? { korea: { maxDiscountBps: 5 } } : {}) });
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.owned = { GATE: '0', BINANCE: pos[A], OKX: '0' };
      s.ownedBySymbol = { ...pos };
      s.job = { id: 'ewy-batch', plan, status: 'running', done: '0', batches: 0, pending: null, lastOrders: [],
        message: '', createdAt: now, updatedAt: now, nextAt: now, validUntil: now + 86400000 };
    });
    const sent: Intent[] = [];
    const orders = new Map<string, Order>();
    const readPair = async () => {
      if (mode === 'changed') rt.link!.version++;
      const funding = mode.startsWith('funding') ? { nextFunding: start + 50, intervalHours: 8 } : {};
      return {
        gate: quoteOf('BINANCE', A, mode === 'close' ? '6' : mode === 'cap' && sent.length ? '95' : '100', now, ruleOf(), funding),
        short: quoteOf('GATE', B, mode === 'close' ? '120' : '50', now, ruleOf(), funding),
      };
    };
    const rt: Runtime = {
      book, reads: privateReads(book), now: () => now, stopping: () => false,
      market: { readPair, read: readPair }, pause: async ms => { now += ms; },
      cancelMaker: async (intent, id) => {
        assert.ok(now - start < 1000);
        assert.equal(canceled, false);
        canceled = true;
        const original = orders.get(intent.text)!;
        assert.equal(id, original.id);
        if (mode === 'funding') {
          assert.equal(now - start, 50);
          orders.set(intent.text, { ...original, terminal: true, status: 'CANCELLED' });
          return;
        }
        orders.set(intent.text, { ...original, terminal: true, status: 'CANCELLED', filled: '5', average: intent.price });
        pos[A] = '-5';
      },
      client: guard => ({
        account: async () => accountOf(now, { positions: { GATE: '0', BINANCE: pos[A], OKX: '0' }, positionsBySymbol: { ...pos } }),
        history: async () => ({ orders: [], trades: [] }),
        async place(intent) {
          assert.equal(book.state.job?.pending?.text, intent.text);
          if (mode === 'funding-before') now += 60;
          guard?.();
          sent.push(intent);
          const first = sent.length === 1;
          if (mode === 'delay') now += first ? 1800 : 800;
          const partial = ['partial', 'ws', 'late-ws', 'funding'].includes(mode);
          const filled = partial ? first && mode === 'partial' ? '4' : '0' : intent.qty;
          const order: Order = { ...intent, id: '901' + sent.length, at: now, filled, average: filled === '0' ? null : intent.price,
            terminal: !first || !partial, status: partial ? first ? 'OPEN' : 'CANCELLED' : 'FILLED' };
          orders.set(intent.text, order);
          pos[intent.symbol!] = new D(pos[intent.symbol!]).plus(new D(filled).mul(intent.side === 'BUY' ? 1 : -1)).toFixed();
          if (mode === 'ws' && first) {
            const push = { text: intent.text, order_id: order.id, transaction_id: '445', symbol: A, exchange_type: 'BINANCE',
              create_time: String(now), side: 'SELL', qty: '4', price: intent.price };
            rt.link!.notify!('usertrades', push, now);
            rt.link!.notify!('usertrades', push, now);
          }
          return order.id;
        },
        async lookup(intent) {
          const order = orders.get(intent.text);
          if (mode === 'funding' && now >= start + 50 && !canceled && order) {
            return { ...order, terminal: true, status: 'FILLED', filled: intent.qty, average: intent.price };
          }
          if (mode === 'late-ws' && order && !order.terminal && !canceled) {
            rt.link!.notify!('usertrades', { text: intent.text, order_id: order.id, transaction_id: '446', symbol: A,
              exchange_type: 'BINANCE', create_time: String(now), side: 'SELL', qty: '4', price: intent.price }, now);
          }
          if (mode === 'lost' && sent.length === 1) rt.link!.lost!();
          return order ?? null;
        },
        async proveMissing() {}, async setLeverage() {},
      }),
    };
    if (['ws', 'changed', 'lost', 'late-ws'].includes(mode)) {
      rt.link = { job: 'ewy-batch', binding: book.state.bindingVersion, version: 0, reconnects: 0, lastGroup: [], close() {},
        ws: { alive: true, uid: '1001', request: () => undefined, close() {} },
        prices: { ...executionPrices(() => { throw new Error('offline'); }), read: readPair } };
    }
    await executePairBatch(rt);
    if (mode === 'changed' || mode === 'funding-before') {
      assert.equal(sent.length, 0);
      assert.notEqual(book.state.job?.status, 'completed');
      continue;
    }
    if (mode === 'funding') {
      assert.ok(canceled);
      assert.equal(book.state.job?.chaseCount, 1);
      assert.equal(sent.length, 1);
      assert.equal(book.state.job?.pending, null);
      continue;
    }
    if (mode === 'lost' || mode === 'delay') {
      assert.deepEqual(sent.map(i => i.qty), ['10', '60']);
      assert.equal(book.state.job?.status, mode === 'lost' ? 'paused' : 'review');
      assert.match(book.state.job!.message, mode === 'lost' ? /中断/ : /超时/);
      assert.equal(book.state.job!.nextAt, null);
      continue;
    }
    if (mode === 'condition') {
      assert.equal(sent.length, 0);
      assert.equal(book.state.job?.status, 'running');
      assert.match(book.state.job!.message, /贴水/);
      continue;
    }
    assert.equal(sent.length, 2, book.state.job?.message);
    if (mode === 'close') {
      assert.deepEqual(sent.map(i => i.qty), ['3.7', '25']);
      assert.ok(sent.every(i => i.reduceOnly));
      assert.equal(book.state.job?.status, 'completed');
    } else {
      if (mode === 'cap') assert.equal(sent[1].qty, '10');
      else { assert.ok(canceled); assert.equal(sent[1].qty, '30'); }
      assert.equal(book.state.job?.status, 'review');
      await reconcileGenericPending(rt);
      assert.equal(book.state.job?.status, 'review');
      assert.equal(sent.length, 2);
    }
  }
});

test('KORU/EWY 只减和补齐的方向、指数、资金费周期、限额与有效期', () => {
  const pair = EWY_PAIR, A = pair.legA.symbol, B = pair.legB.symbol;
  const now = Date.parse('2026-12-24T17:50:00Z');
  const market = { gate: quoteOf('BINANCE', A, '100', now), short: quoteOf('GATE', B, '50', now) };
  const account = accountOf(now);
  const metric = (a: string, b: string, repair?: 'reduce' | 'hedge', config = parseRebalanceConfig({})) =>
    computeRebalanceMetrics({ pair, market, now, config, account, owned: { BINANCE: a, GATE: '0', OKX: '0' },
      ownedBySymbol: { [A]: a, [B]: b }, repair });
  for (const [a, b, symbol, side, qty, addQty] of [['-10','0', A,'BUY','10','60'], ['0','60',B,'SELL','60','10']]) {
    const r = metric(a,b,'reduce'), h = metric(a,b,'hedge');
    assert.equal(r.reduceOnly,true);
    assert.equal(r.targetSymbol,symbol);
    assert.equal(r.orderSide,side);
    assert.equal(r.orderQty,qty);
    assert.equal(h.reduceOnly,false);
    assert.equal(h.targetSymbol,symbol === A ? B : A);
    assert.equal(h.orderQty,addQty);
    assert.equal(metric(a,b).ready,false);
  }
  assert.equal(metric('-100','590').needsRebalance,true);
  assert.equal(metric('-100','590',undefined,parseRebalanceConfig({ forceDeltaUsd: 550 })).needsRebalance,false);
  assert.equal(metric('-30','120',undefined,parseRebalanceConfig({ minAvailableUsd: 40000 })).orderQty,null);
  assert.equal(metric('-30','120',undefined,parseRebalanceConfig({ maxDailyAddUsd: 1000 })).orderQty,'19.9');
  assert.equal(metric('-30','120',undefined,parseRebalanceConfig({ maxEwyUsd: 6000 })).orderQty,null);
  assert.equal(metric('-30','120',undefined,parseRebalanceConfig({ indexTarget: true })).ready,false);
  assert.equal(metric('-30','120',undefined,parseRebalanceConfig({ maxCarryBps: 5 })).ready,false);
  market.gate.indexPrice = '105'; market.short.indexPrice = '50';
  market.gate.intervalHours = 8; market.short.intervalHours = 4;
  const index = metric('-30','120',undefined,parseRebalanceConfig({ indexTarget:true }));
  assert.equal(index.orderQty,'69');
  const v = koreaView(market, now, account, '-30','120')!;
  assert.equal(v.carry?.toFixed(), '15');
  assert.equal(v.indexGap?.toFixed(), '3450');
  assert.equal(v.net, null);
  const close = basePlan({ action: 'close', korea: { takeProfitUsd: 15 } });
  const positions = { [A]: '-30', [B]: '120' };
  const price = computePairPricing(market, close, account, positions, now);
  assert.ok(koreaCondition(market, close, price, account, positions, now));
  account.positionDetailsBySymbol = {
    [A]: { qty: '-30', unrealizedPnl: '20', fundingFee: '2', tradingFee: '1' },
    [B]: { qty: '120', unrealizedPnl: '-2', fundingFee: '-3', tradingFee: '1' },
  };
  assert.equal(koreaView(market, now, account, '-30','120')!.net?.toFixed(), '15');
  assert.equal(koreaCondition(market, close, price, account, positions, now), undefined);
  assert.ok(koreaCondition(market, close, price, account, positions, now + 6000));
  const open = basePlan({ korea: { dividendBps: 600, minEdgeBps: 1 } });
  const entry = computePairPricing(market, open, account, {}, now);
  assert.equal(koreaCondition(market, open, entry, account, {}, now), undefined);
  assert.ok(koreaCondition(market, { ...open, korea: { dividendBps: 480, minEdgeBps: 1 } }, entry, account, {}, now));
  assert.throws(() => parsePlan(basePlan({ korea: { takeProfitUsd: 12 } })));
  assert.throws(() => parsePlan(basePlan({ korea: { maxNakedSec: 0 } })));
  assert.throws(() => parsePlan(basePlan({ korea: { minEdgeBps: 1 } })));
  assert.ok(computePairPricing(market, basePlan({ korea: { maxNakedUsd: 200 } }), account, {}, now).errors.some(e => /未对冲/.test(e)));
  for (const USDT of ['0.99', '1', '1.01']) {
    account.assetPrices = { USDT };
    assert.equal(metric('-10', '0', 'reduce').orderQty, '10');
    assert.equal(metric('-10', '0', 'hedge').orderQty, '60');
    assert.equal(metric('-100', '630', undefined, parseRebalanceConfig({ indexTarget: true })).deltaBUsd, '0.00');
    const cap = metric('-10', '30', undefined, parseRebalanceConfig({ maxDailyAddUsd: 1500 }));
    assert.ok(new D(cap.orderQty!).mul(USDT).mul(cap.limitPrice!).lte(1500));
    if (USDT === '1') assert.equal(cap.orderQty, '29.9');
    for (const makerLeg of ['A','B'] as const) {
      const k = { maxNakedUsd: makerLeg === 'A' ? 1005 : 3015 };
      const priced = computePairPricing(market, basePlan({ mode: 'maker', makerLeg, korea: k }), account, {}, now);
      assert.equal(priced.errors.some(e => /未对冲/.test(e)), USDT === '1.01');
    }
  }
  account.assetPrices = { USDT: '1' };
  const betterBid = { ...market, gate: { ...market.gate, bid: '101', ask: '101.01',
    bids: [['101','100']] as [string,string][], asks: [['101.01','100']] as [string,string][] } };
  for (const maxNakedUsd of [1005,1010]) {
    const protectedFok = computePairPricing(betterBid, basePlan({ slippageBps: '100', korea: { maxNakedUsd } }), account, {}, now);
    assert.equal(protectedFok.errors.some(e => e.includes('未对冲上限')), maxNakedUsd === 1005);
  }
  market.gate.nextFunding = now + 100;
  const bounded = computePairPricing(market, basePlan({ korea: { maxCarryBps: 25 } }), account, {}, now);
  assert.equal(bounded.expiresAt, now + 100);
  market.gate.markAt -= 2500;
  assert.equal(koreaView(market, now, account, '-30','120'), null);
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test('#259 调仓原号与页面采证交错，重启、拒单和查无归档均不能抹去成交下限', async t => {
  for (const mode of ['page-first', 'lookup-first', 'reject', 'archive', 'restart', 'restart-ok', 'overflow', 'different-id',
    'old-reject', 'old-timeout', 'alias-boundary', 'alias-undated']) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-rebalance-proof-'));
    const pair = EWY_PAIR, A = pair.legA.symbol, B = pair.legB.symbol;
    const at = Date.parse('2026-12-24T17:50:00Z');
    let now = at, count = 0, lookups = 0, proofs = 0;
    let bound = false, restarted = false, historyEnabled = false;
    let intent!: Intent;
    const ack = latch(), placing = latch(), history = latch(), reading = latch();
    const live = { [A]: '-30', [B]: '120' };
    const market = async () => ({ gate: quoteOf('BINANCE', A, '100', now), short: quoteOf('GATE', B, '50', now) });
    const report = (filled: string, time = now): Order => ({
      ...intent, id: '901', at: time, terminal: true, filled, average: filled === '0' ? null : '50', status: 'CANCELLED',
    });
    const trade = (id: string, qty: string): Trade => ({
      id, orderId: '901', venue: 'GATE', symbol: B, at, price: '50', qty, side: 'BUY',
    });
    const open = () => openCrossEx({
      dir, now: () => now, assertWriter() {}, pause: async ms => { now += ms; },
      holdLocks: async () => ({ release() {} }), market: { readPair: market, read: market },
      clientFactory: (_creds, _fetch, guard) => ({
        async account() {
          return accountOf(now, bound ? {
            positions: { GATE: '0', BINANCE: live[A], OKX: '0' }, positionsBySymbol: { ...live },
          } : {});
        },
        async history(watch) {
          if (!historyEnabled) return { orders: [], trades: [] };
          reading.release();
          await history.wait;
          if (mode.startsWith('old-')) {
            return { orders: [], trades: [{ ...trade('81', '3'), orderId: '908', at: at - 86_400_000 }] };
          }
          if (mode.startsWith('alias-')) {
            assert.ok(watch && 'capture' in watch);
            watch.capture({ user_id: '1001', symbol: B, order_id: '908', transaction_id: '81', side: 'BUY', qty: '3', price: '50',
              ...(mode === 'alias-boundary' ? { create_time: String(at - 120_000) } : {}) }, true);
            return { orders: [], trades: [] };
          }
          if (mode.startsWith('restart') || mode === 'overflow') {
            if (watch && 'capture' in watch) {
              watch.capture({ user_id: '99', symbol: B, order_id: '901', text: intent.text, executed_qty: '40' }, false);
            }
            const trades = mode === 'overflow'
              ? Array.from({ length: 2049 }, (_, i) => ({ ...trade(String(i + 1), '1'), orderId: String(i + 1000) }))
              : [trade('71', '1'), trade('72', '2'), trade('71', '1'),
                { ...trade('73', '40'), symbol: 'GATE_FUTURE_KORU_USDT' },
                { ...trade('74', '40'), orderId: '902', text: 'other' }];
            return { orders: [], trades };
          }
          if (mode === 'lookup-first') return { orders: [], trades: [trade('71', '1'), trade('72', '2')] };
          return { orders: [report('3', at)], trades: [] };
        },
        async place(next) {
          guard!();
          count++;
          intent = next;
          placing.release();
          await ack.wait;
          if (mode === 'reject' || mode === 'old-reject' || mode === 'alias-undated') throw new OrderRejected('拒单');
          if (mode.startsWith('restart') || mode === 'archive' || mode === 'old-timeout' || mode === 'alias-boundary') throw new Error('timeout');
          return mode === 'different-id' ? '990' : '901';
        },
        async lookup() {
          lookups++;
          if (mode.startsWith('old-') || mode.startsWith('alias-')) return null;
          if ((!restarted && mode.startsWith('restart')) || mode === 'archive') return null;
          if (mode === 'restart-ok') {
            live[B] = '123';
            return report('3', now + 1);
          }
          return report(mode === 'page-first' ? '0' : '1', now + 1);
        },
        async proveMissing() { proofs++; }, async setLeverage() {},
      }),
    });
    let svc = open();
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
    await svc.command('setup', {
      confirm: true, requestId: 'setup-259', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'test-key', secret: 'test-secret' },
    }, 'tester');
    svc.close();
    bound = true;
    const seed = openLedger(dir, () => {});
    seed.update(s => {
      s.activePair = pair;
      s.owned.BINANCE = live[A];
      s.ownedBySymbol = { ...live };
      s.rebalance = emptyRebalanceState();
    });
    seed.close();
    svc = open();
    const preview = await svc.rebalancePreview({}, 'tester');
    const command = svc.command('rebalance', {
      confirm: true, requestId: 'send-259', previewId: preview.previewId,
    }, 'tester');
    await placing.wait;
    if (mode === 'archive') {
      ack.release();
      await command;
      now += 121_000;
    }
    historyEnabled = true;
    const state = svc.state('BINANCE', 'tester', { history: false });
    await reading.wait;
    if (mode === 'archive') {
      const archive = svc.command('control', {
        confirm: true, requestId: 'archive-259', jobId: 'rebalance', action: 'archive-missing', pendingText: intent.text,
      }, 'tester');
      const denied = assert.rejects(archive, /出现新证据/);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(proofs, 2);
      history.release();
      await denied;
    } else if (mode === 'reject' || mode === 'lookup-first') {
      ack.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(lookups, mode === 'reject' ? 0 : 1);
      assert.equal(svc.readonlyState().rebalance?.pending?.clientOrderId, intent.text);
      history.release();
    } else {
      history.release();
      await state;
      ack.release();
    }
    if (mode === 'old-reject') {
      await assert.rejects(command, /拒单/);
      assert.equal(svc.readonlyState().rebalance?.pending, null);
      assert.equal(svc.readonlyState().rebalance?.lastResult?.status, 'failed');
      assert.equal(count, 1);
      continue;
    }
    await Promise.all([state, command]);
    if (mode === 'old-timeout' || mode.startsWith('alias-')) {
      historyEnabled = false;
      svc.close();
      svc = open();
      now += 121_000;
      if (mode === 'old-timeout') {
        assert.equal(svc.readonlyState().absentAfter, at + 120_000);
        await svc.command('control', {
          confirm: true, requestId: 'old-archive', jobId: 'rebalance', action: 'archive-missing', pendingText: intent.text,
        }, 'tester');
        assert.equal(proofs, 2);
        assert.equal(svc.readonlyState().ownedBySymbol?.[B], '120');
      } else {
        assert.equal(svc.readonlyState().absentAfter, null);
        assert.equal(svc.readonlyState().rebalance?.pending?.conflict, false);
        await assert.rejects(svc.command('control', {
          confirm: true, requestId: 'alias-reconcile', jobId: 'rebalance', action: 'reconcile-rebalance',
        }, 'tester'), /冲突证据/);
        assert.ok(lookups >= 3);
        const after = svc.readonlyState().conflictHandoffAfter!;
        assert.equal(after, now + 120_000);
        assert.equal(svc.readonlyState().rebalance?.pending?.clientOrderId, intent.text);
        assert.equal(svc.readonlyState().rebalance?.pending?.filled, '0');
        now = after;
        live[A] = live[B] = '0';
        await svc.command('control', {
          confirm: true, requestId: 'alias-handoff', jobId: 'rebalance', action: 'handoff-conflict', pendingText: intent.text,
          uid: '1001', revision: svc.readonlyState().revision,
        }, 'tester');
        assert.equal(proofs, 0);
        assert.equal(svc.readonlyState().ownedBySymbol?.[B] ?? '0', '0');
      }
      assert.equal(svc.readonlyState().rebalance?.pending, null);
      assert.equal(count, 1);
      continue;
    }
    if (mode.startsWith('restart')) {
      // Only textless aliases were available. Bind on the new writer's first exact lookup.
      assert.equal(svc.readonlyState().rebalance?.pending?.orderId, null);
      historyEnabled = false;
      svc.close();
      restarted = true;
      svc = open();
      await svc.tick();
    }
    const result = svc.readonlyState();
    assert.equal(count, 1, mode);
    if (mode === 'restart-ok') {
      assert.equal(result.rebalance?.pending, null);
      assert.equal(result.rebalance?.lastResult?.filledQty, '3');
      assert.equal(result.ownedBySymbol?.[B], '123');
    } else {
      const pending = result.rebalance?.pending;
      assert.equal(pending?.clientOrderId, intent.text, mode);
      if (mode !== 'overflow') {
        assert.equal(pending?.filled, '3', mode);
        assert.equal(pending?.orderId, '901', mode);
      }
      if (mode !== 'archive' && mode !== 'reject') assert.equal(pending?.conflict, true, mode);
      assert.equal(result.ownedBySymbol?.[B], '120', mode);
      assert.equal(result.rebalance?.lastResult, null, mode);
      assert.equal(result.absentAfter, null, mode);
    }
  }
});

test('#259 调仓证据写入失败时阻断结清，恢复后保留下限，带失败标记重启转人工', async t => {
  for (const crash of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-rebalance-write-'));
    let book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const now = Date.now();
    const intent: Intent = { venue: 'GATE', symbol: EWY_PAIR.legB.symbol, side: 'BUY', qty: '10', price: '50.1',
      reduceOnly: false, orderType: 'LIMIT', tif: 'IOC', text: 'cx-reb-55555555-5555-4555-8555-555555555555' };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'test' };
      s.inBatch = true;
      s.rebalance = { ...emptyRebalanceState(), pending: {
        intent, pair: EWY_PAIR, targetLeg: 'legB', reason: 'test', sentAt: now, updatedAt: now, orderId: null,
        filled: '0', positive: false, conflict: false, reads: 0, baseOwned: '40', action: 'add',
      } };
    });
    const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
    const reads = privateReads(book);
    const watch = watchEvidence(book, 'rebalance')!;
    try {
      db.exec("CREATE TRIGGER block BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'write_failed'); END");
      assert.throws(() => watch.record([{ orderId: '901', filled: '3', tradeId: '77' }]), /write_failed/);
      assert.equal(book.blocked, true);
      assert.equal(book.rebalanceEvidence?.pendingFill, '3');
      await assert.rejects(reads.settle(intent.text, () => assert.fail('must not settle')), /账本/);
      db.exec('DROP TRIGGER block');
    } finally { db.close(); }
    if (!crash) book.recover(() => {});
    book.close();
    book = openLedger(dir, () => {});
    assert.equal(book.state.rebalance?.pending?.conflict, crash);
    if (!crash) {
      assert.equal(book.state.rebalance?.pending?.filled, '3');
      assert.equal(book.state.rebalance?.pending?.trades?.['trade-77'].filled, '3');
    }
    assert.equal(rebalanceAbsentAfter(book.state), null);
  }
});

test('Lighter 非共享组合手动与自动调仓按最坏价格封顶、复核并预留，两腿互换同样生效', async t => {
  for (const reverse of [false, true]) for (const inWindow of [false, true]) {
    const L = { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_TRUMP_USDC' } as const;
    const B = { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_TRUMP_USDC' } as const;
    const pair: PairConfig = { id: 'test-trump', ratioMode: 'qty', ratio: '1',
      legA: { ...(reverse ? L : B), side: 'SHORT' }, legB: { ...(reverse ? B : L), side: 'LONG' } };
    const a = pair.legA.symbol, b = pair.legB.symbol;
    const dir = mkdtempSync(join(tmpdir(), 'cx-lighter-trim-'));
    // 原时间为纽约 03:00。另在交易日收盘前 10 分钟验证自动调仓的真实限价和预留。
    const now = inWindow ? Date.parse('2026-12-30T20:50:00Z') : 1_800_000_000_000;
    const book = openLedger(dir, () => {}, undefined, () => now);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const ownedBySymbol = { [a]: '-20', [b]: '10' };
    const config = parseRebalanceConfig({ enabled: true, slippageBps: 10 });
    book.update(s => {
      s.activePair = pair;
      s.binding = { uid: '1001', fingerprint: 'test' };
      s.ownedBySymbol = ownedBySymbol;
      s.rebalance = { ...emptyRebalanceState(), config, authorization: pairKey(pair) };
    });
    const account = accountOf(now, { positionsBySymbol: ownedBySymbol, assetPrices: { USDC: '1' },
      leverageBySymbol: { [a]: '5', [b]: '5' } });
    const market = {
      gate: quoteOf(pair.legA.venue, a, '100', now),
      short: quoteOf(pair.legB.venue, b, '100', now, ruleOf(), { ask: '101', bid: '100.99',
        asks: [['101', '100']], bids: [['100.99', '100']], capacity: '1000' }),
    };
    const q = reverse ? market.gate : market.short;
    q.bookSpec = { at: now, value: '1', native: 'TRUMP:15',
      lighter: { maxQuote: '2000', minQuote: '10', maxBase: '1000', maxPrice: '100000', reduceOnly: false } };
    const estimate = () => computeRebalanceMetrics({ pair, owned: book.state.owned, ownedBySymbol, account, config, now, market });
    const preview = estimate();
    assert.equal(preview.inCloseWindow, inWindow);
    assert.deepEqual([preview.ready, preview.orderQty, preview.limitPrice, preview.estimatedNotionalUsd],
      [true, '9.8', '101.1', '990.78'], preview.blockedReason ?? preview.cappedReason ?? '');
    const sent: Intent[] = [], reserved: (number | null)[] = [];
    const rt: Runtime = {
      book, now: () => now, reads: privateReads(book), market: { readPair: async () => market, read: async () => market },
      pause: async () => {}, stopping: () => false, cancelMaker: async () => {},
      client: guard => ({
        async account() { return account; }, async history() { return { orders: [], trades: [] }; },
        async place(intent) { guard!(); sent.push(intent); return '904'; },
        async lookup(intent) {
          return { ...intent, id: '904', at: now, terminal: true, status: 'CANCELLED', filled: '0', average: null };
        },
        async proveMissing() {}, async setLeverage() {},
      }),
    };
    const checkL205 = (usd: number | null, reserve: boolean, target: PairConfig) => {
      assert.equal(reserve, true);
      assert.equal(pairKey(target), pairKey(pair));
      reserved.push(usd);
    };
    const positionVersion = account.positionVersion;
    await executeRebalance(rt, pair, { auto: true, checkL205 });
    if (!inWindow) {
      assert.equal(sent.length, 0);
      assert.equal(reserved.length, 0);
      assert.equal(book.state.rebalance?.daily?.attempts ?? 0, 0);
      await executeRebalance(rt, pair, { preview: { ...preview, limitPrice: '101.05' }, positionVersion, checkL205 });
      assert.deepEqual(sent.map(i => [i.symbol, i.qty, i.price]), [[b, '9.8', '101.05']]);
      assert.deepEqual(reserved, [990.29]);
      continue;
    }
    assert.deepEqual(reserved, [990.78]);
    await executeRebalance(rt, pair, { preview: { ...preview, limitPrice: '101.05' }, positionVersion, checkL205 });
    assert.deepEqual(sent.map(i => [i.symbol, i.qty, i.price]), [[b, '9.8', '101.1'], [b, '9.8', '101.05']]);
    assert.deepEqual(reserved, [990.78, 990.29]);
    market.short.rule!.tiers = [{ ...defaultTiers[0]!, max: '2000' }];
    assert.equal(estimate().orderQty, '9.4');
    market.short.rule!.supportCross = false;
    account.assetCoins = ['USDT'];
    await assert.rejects(executeRebalance(rt, pair, { preview, positionVersion, checkL205 }), /逐仓/);
    account.assetCoins = ['USDC'];
    account.available = '0';
    assert.equal(estimate().orderQty, null);
    account.available = '40000';
    market.short.capacity = '0';
    assert.equal(estimate().orderQty, null);
    if (!reverse) {
      market.short.capacity = '1000';
      q.bookSpec.lighter!.maxQuote = '950';
      await assert.rejects(executeRebalance(rt, pair, { preview, positionVersion, checkL205 }), /单笔名义上限/);
    }
    assert.equal(sent.length, 2);
    assert.equal(reserved.length, 2);
  }
});

test('#276 调仓落盘与临发间重验账户、目标盘口、容量、标记价和规则，仅只减豁免开仓容量', async t => {
  const bn = PAIR_PRESETS.find(p => p.id === 'bn-koru-bn-ewy-3x')!;
  for (const pair of [EWY_PAIR, bn, { ...bn, navQtyRatio: '6' }]) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-rebalance-expiry-'));
    let now = Date.parse('2026-12-24T17:50:00Z');
    const book = openLedger(dir, () => {}, undefined, () => now);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const A = pair.legA.symbol, B = pair.legB.symbol;
    const save = book.update;
    for (const reduce of [false, true]) for (const source of ['account', 'book', 'capacity', 'rule', 'marks', 'transport', 'fresh']) {
      const label = [pair.id, pair.navQtyRatio, reduce, source].join('/');
      const held = { [A]: '-30', [B]: reduce ? '220' : '120' };
      save(s => {
        s.binding = { uid: '1001', fingerprint: 'test' };
        s.activePair = pair;
        s.owned.BINANCE = held[A];
        s.ownedBySymbol = held;
        s.rebalance = { ...emptyRebalanceState(), config: parseRebalanceConfig({ enabled: true }) };
      });
      let text = '', places = 0, sent = 0, lookups = 0;
      const sampled = now;
      const age = (field: string, ttl: number) => source === 'fresh' ? ttl - 2 : source === field ? ttl - 1 : 0;
      const account = accountOf(now - age('account', 6000), {
        positions: { GATE: '0', BINANCE: held[A], OKX: '0' }, positionsBySymbol: held,
      });
      const markAt = now - age('marks', 12_000);
      const market = {
        gate: quoteOf(pair.legA.venue, A, '100', now, ruleOf(), { markAt }),
        short: quoteOf(pair.legB.venue, B, '50', now, ruleOf(), {
          markAt, at: now - age('book', 6000), ruleAt: now - age('rule', 30_000),
          capacityAt: now - age('capacity', 6000),
        }),
      };
      book.update = (...args) => {
        save(...args);
        if (!text && book.state.rebalance?.pending) {
          text = book.state.rebalance.pending.intent.text;
          now++;
        }
      };
      const rt: Runtime = {
        book, now: () => now, reads: privateReads(book), market: { readPair: async () => market, read: async () => market },
        pause: async () => {}, stopping: () => false, cancelMaker: async () => {},
        client: guard => ({
          async account() { return account; }, async history() { return { orders: [], trades: [] }; },
          async place(intent) {
            places++;
            if (source === 'transport') now = sampled + 6000;
            guard!();
            assert.equal(intent.reduceOnly, reduce, label);
            sent++;
            return '904';
          },
          async lookup(intent) {
            lookups++;
            return { ...intent, id: '904', at: now, terminal: true, status: 'CANCELLED', filled: '0', average: null };
          },
          async proveMissing() {}, async setLeverage() {},
        }),
      };
      const ok = source === 'fresh' || (source === 'capacity' && reduce);
      const run = executeRebalance(rt, pair, { auto: true });
      if (ok) await run;
      else await assert.rejects(run, /过期/, label);
      assert.match(text, /^cx-reb-/, label);
      assert.equal(places, ok || source === 'transport' ? 1 : 0, label);
      assert.equal(sent, ok ? 1 : 0, label);
      assert.equal(lookups, sent, label);
      assert.equal(book.state.rebalance?.pending, null, label);
      assert.equal(book.state.inBatch, false, label);
      if (!ok) {
        assert.equal(book.state.rebalance?.lastResult?.status, 'failed', label);
        assert.ok(book.state.rebalance?.lastResult?.message.includes(text), label);
        assert.equal(await resolvePendingRebalance(rt), '无待核调仓委托');
      }
    }
  }
});

test('KORU/EWY 半日市调仓 10/60 后冷却，按核实缺口续调，复核后才占当天完成标记', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-ewy-repeat-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = Date.parse('2026-12-24T17:50:00Z');
  const pair = EWY_PAIR, A = pair.legA.symbol, B = pair.legB.symbol;
  const live = { [A]: '-30', [B]: '120' };
  const amounts: string[] = [];
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    s.owned = { GATE: '0', BINANCE: '-30', OKX: '0' };
    s.ownedBySymbol = { ...live };
    s.rebalance = { ...emptyRebalanceState(), config: parseRebalanceConfig({ enabled: true }) };
  });
  const account = () => accountOf(now, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { ...live } });
  const mkt = () => ({ gate: quoteOf('BINANCE', A, '100', now), short: quoteOf('GATE', B, '50', now) });
  const due = () => isDueAutoRebalance(book.state.rebalance!, computeRebalanceMetrics({ ...book.state,
    config: book.state.rebalance!.config, market: mkt(), pair, now, account: account() }), now);
  let last: Order | null = null;
  const rt: Runtime = {
    book, now: () => now, reads: privateReads(book), stopping: () => false, pause: async () => {}, cancelMaker: async () => {},
    market: { readPair: async () => mkt(), read: async () => mkt() },
    client: guard => ({
      account: async () => account(), history: async () => ({ orders: [], trades: [] }),
      async place(intent) {
        guard?.();
        assert.equal(book.state.rebalance?.pending?.intent.text, intent.text);
        const filled = amounts.length === 0 ? '10' : intent.qty;
        amounts.push(intent.qty);
        live[B] = new D(live[B]).plus(filled).toFixed();
        last = { ...intent, id: '903' + amounts.length, at: now, terminal: true, filled, average: '50',
          status: filled === intent.qty ? 'FILLED' : 'CANCELLED' };
        return last.id;
      },
      async lookup() { return last; }, async proveMissing() {}, async setLeverage() {},
    }),
  };
  assert.equal(due(), true);
  await executeRebalance(rt, pair, { auto: true });
  assert.equal(book.state.rebalance!.lastResult?.status, 'partial');
  assert.equal(book.state.rebalance!.lastAutoNyDate, null);
  assert.equal(due(), false);
  now += 60000;
  assert.equal(due(), true);
  await executeRebalance(rt, pair, { auto: true });
  assert.deepEqual(amounts, ['60', '50']);
  assert.equal(book.state.rebalance!.lastResult?.status, 'aligned');
  assert.equal(book.state.rebalance!.lastAutoNyDate, '2026-12-24');
  assert.equal(due(), false);
});

test('普通配对的 Binance 费率周期复用例外表，展示不拖慢账户且独立于实盘读取', async () => {
  let calls = 0;
  let ready!: () => void;
  const delayed = new Promise<void>(resolve => { ready = resolve; });
  const feed = createMarket(async url => {
    if (String(url).includes('fundingInfo')) {
      calls++;
      await delayed;
      return Response.json([{ symbol: 'KORUUSDT', fundingIntervalHours: calls === 1 ? '4' : '1' }]);
    }
    return Response.json(String(url).includes('premiumIndex') ? { symbol: 'KORUUSDT', markPrice: '100',
      time: Date.now(), lastFundingRate: '0.001', nextFundingTime: Date.now() + 1800000 } : []);
  });
  assert.equal((await feed.read('BINANCE', true)).short.intervalHours, undefined);
  assert.equal(calls, 0);
  assert.equal((await feed.read('BINANCE', false)).short.intervalHours, undefined);
  ready();
  await new Promise(resolve => setImmediate(resolve));
  const q = (await feed.read('BINANCE', false)).short;
  assert.equal(q.intervalHours, 4);
  assert.ok(q.intervalUntil! > Date.now());
  assert.equal(calls, 1);
  assert.equal((await feed.read('BINANCE', true)).short.intervalHours, undefined);
  const market = await feed.readPair!(EWY_PAIR, true);
  assert.equal(calls, 2);
  assert.equal(market.gate.intervalHours, 1);
  const now = Date.now();
  Object.assign(market.gate, { funding: '-0.0001' });
  Object.assign(market.short, { mark: '50', markAt: now, intervalHours: 8, funding: '0', fundingAt: now, nextFunding: now + 1800000 });
  const plan = basePlan({ korea: { maxCarryBps: 10 } });
  const account = accountOf(now);
  const price = computePairPricing(market, plan, account, {}, now);
  assert.equal(koreaView(market, now, account, '0', '0')?.carry?.toFixed(), '24');
  assert.equal(koreaCondition(market, plan, price, account, {}, now), '等待日净资金费达标');
  assert.equal((await feed.read('BINANCE', false)).short.intervalHours, 4);
});

test('KORU/EWY 整点前展示与交易周期表分开，整点后切换新周期并撤销跨界在途结果', async t => {
  const boundary = Date.parse('2026-12-28T04:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: boundary - 1000 });
  let calls = 0;
  let crossing = false;
  const fetcher: typeof fetch = async url => {
    if (String(url).includes('fundingInfo')) {
      calls++;
      const hours = Date.now() < boundary ? '4' : '1';
      if (crossing) t.mock.timers.tick(2000);
      return Response.json([{ symbol: 'KORUUSDT', fundingIntervalHours: hours }]);
    }
    return Response.json(String(url).includes('premiumIndex') ? { symbol: 'KORUUSDT', markPrice: '100',
      time: Date.now(), lastFundingRate: '-0.0001', nextFundingTime: Date.now() < boundary ? boundary : boundary + 3600000 } : []);
  };
  const feed = createMarket(fetcher);
  for (const fresh of [false, true]) {
    const { gate } = await feed.readPair!(EWY_PAIR, fresh);
    assert.equal(gate.intervalHours, 4);
    assert.equal(gate.intervalUntil, boundary);
  }
  assert.equal(calls, 2);
  crossing = true;
  const late = await createMarket(fetcher).readPair!(EWY_PAIR, true);
  assert.equal(late.gate.intervalHours, undefined);
  crossing = false;
  const market = await feed.readPair!(EWY_PAIR, true);
  assert.equal(market.gate.intervalHours, 1);
  assert.equal((await feed.readPair!(EWY_PAIR, false)).gate.intervalHours, 1);
  const now = Date.now();
  Object.assign(market.short, { mark: '50', markAt: now, intervalHours: 8, funding: '0', fundingAt: now, nextFunding: now + 1800000 });
  const plan = basePlan({ korea: { maxCarryBps: 10 } });
  const account = accountOf(now);
  const price = computePairPricing(market, plan, account, {}, now);
  assert.equal(koreaView(market, now, account, '0', '0')?.carry?.toFixed(), '24');
  assert.equal(koreaCondition(market, plan, price, account, {}, now), '等待日净资金费达标');
});

test('KORU/EWY 周期源过期或格式异常不参与授权，收益门槛不使用舍入后的展示费用', async () => {
  const pair = EWY_PAIR, now = Date.now();
  for (const [value, age, expected, symbol] of [[8,0,8],['4',0,4],[true,0,undefined],[[1],0,undefined],[1,86400,undefined],
    [1,0,undefined,'KORUUSDT '],[1,0,undefined,' '],[1,0,undefined,'koruusdt']] as const) {
    const feed = createMarket(async url => {
      const data = String(url).includes('fundingInfo') ? [{ symbol: symbol ?? 'KORUUSDT', fundingIntervalHours: value }]
        : String(url).includes('premiumIndex') ? { symbol: 'KORUUSDT', markPrice: '100', indexPrice: '101', time: now,
          lastFundingRate: '0.001', nextFundingTime: now + 1800000 } : [];
      return Response.json(data, { headers: { Age: String(age) } });
    });
    const a = (await feed.readPair!(pair, true)).gate;
    assert.equal(a.intervalHours, expected);
  }
  const q = (leg: PairConfig['legA'], px: string) => quoteOf(leg.venue, leg.symbol, px, now, ruleOf(),
    { bid: px, ask: px, bids: [[px,'10']], asks: [[px,'10']], indexPrice: px, intervalHours: 8 });
  const m = { gate: q(pair.legA, '100'), short: q(pair.legB, '50') };
  const p = basePlan({ qty: '0.1', slice: '0.1', feeBps: '5.01', korea: { dividendBps: 47.05, minEdgeBps: 1 } });
  const price = computePairPricing(m, p, accountOf(now), {}, now);
  assert.equal(price.koreaCostBps, '20.04');
  assert.ok(price.errors.some(e => e.includes('扣除进场成本')));
});

test('KORU/EWY 只减全平、部分成交、跨结算临发与核仓过期', async t => {
  const pair = EWY_PAIR, A = pair.legA.symbol, B = pair.legB.symbol;
  for (const mode of ['flatA', 'flatB', 'partial', 'stale', 'expiry', 'repair-expiry', 'daily']) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-ewy-repair-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let now = Date.parse('2026-12-24T17:50:00Z');
    const single = mode.startsWith('flat') || mode === 'partial';
    const expired = mode.endsWith('expiry');
    const owned = { [A]: mode === 'flatB' ? '0' : '-10', [B]: mode === 'flatB' ? '60' : single ? '0' : '30' };
    const config = parseRebalanceConfig({ enabled: true, maxCarryBps: 60 });
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.owned = { GATE: '0', BINANCE: owned[A], OKX: '0' };
      s.ownedBySymbol = { ...owned };
      s.rebalance = { ...emptyRebalanceState(), config };
    });
    const account = () => accountOf(now, { positions: { GATE: '0', BINANCE: owned[A], OKX: '0' },
      assetPrices: { USDT: '1.01' }, positionsBySymbol: { ...owned } });
    const quotes = () => {
      const funding = { nextFunding: now + 1, intervalHours: 8 };
      return { gate: quoteOf('BINANCE', A, '100', now, ruleOf(), funding), short: quoteOf('GATE', B, '50', now, ruleOf(), funding) };
    };
    const preview = single || mode === 'repair-expiry' ? computeRebalanceMetrics({ ...book.state, pair, config, now,
      account: account(), market: quotes(), repair: single ? 'reduce' : 'hedge' }) : undefined;
    const sent: Order[] = [];
    const rt: Runtime = {
      book, reads: privateReads(book), now: () => now, stopping: () => false, pause: async ms => { now += ms; },
      cancelMaker: async () => { throw new Error('unexpected'); },
      market: { read: async () => quotes(), readPair: async () => {
        if (mode === 'stale' && sent.length) now += 6500;
        return quotes();
      } },
      client: guard => ({
        account: async () => account(), history: async () => ({ orders: [], trades: [] }),
        async place(intent) {
          if (expired) now += 2;
          guard?.();
          const filled = mode === 'partial' ? '1' : intent.qty;
          owned[intent.symbol!] = new D(owned[intent.symbol!]).plus(new D(filled).times(intent.side === 'BUY' ? 1 : -1)).toFixed();
          sent.push({ ...intent, id: '99881', at: now, filled, terminal: true, average: intent.price,
            status: filled === intent.qty ? 'FILLED' : 'CANCELLED' });
          return '99881';
        },
        async lookup() { return sent.at(-1) ?? null; }, async proveMissing() {}, async setLeverage() {},
      }),
    };
    const go = () => executeRebalance(rt, pair, { auto: !preview, preview, positionVersion: 'v1' });
    if (expired) {
      await assert.rejects(go(), /过期|窗口|核对/);
      assert.equal(sent.length, 0);
    } else if (mode === 'stale') {
      await assert.rejects(go(), /过期|账户|核对/);
      assert.equal(book.state.rebalance?.lastAutoNyDate, null);
      assert.equal(book.state.rebalance?.lastResult?.status, 'partial');
    } else {
      await go();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].reduceOnly, single);
      assert.equal(book.state.rebalance?.lastResult?.status, mode === 'partial' ? 'partial' : 'aligned');
      if (mode === 'daily') assert.equal(book.state.rebalance?.daily?.added, new D(sent[0].price).times('1.01').times(sent[0].filled).toFixed());
      if (mode.startsWith('flat')) assert.match(book.state.rebalance!.lastResult!.message, /剩余偏差 0 USD/);
    }
  }
});

test('KORU/EWY 美东日内预算按 UID 隔离，同账户解绑重连不能清空', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-ewy-uid-'));
  const book = openLedger(dir, () => {});
  let now = Date.parse('2026-12-24T17:50:00Z'), uid = '1001', id = 0;
  const stats = { date: '2026-12-24', added: '144.4', attempts: 48 };
  book.update(s => {
    s.activePair = EWY_PAIR;
    s.rebalance = { ...emptyRebalanceState(), dailyByUid: { '1001': stats } };
  });
  book.close();
  const read = async () => ({ gate: quoteOf('BINANCE', EWY_PAIR.legA.symbol, '100', now), short: quoteOf('GATE', EWY_PAIR.legB.symbol, '50', now) });
  const service = openCrossEx({ dir, assertWriter() {}, now: () => now, holdLocks: async () => ({ release() {} }),
    market: { read, readPair: read }, clientFactory: () => ({
      account: async () => accountOf(now, { uid }), history: async () => ({ orders: [], trades: [] }),
      async place() { throw new Error('unexpected'); }, async lookup() { return null; }, async proveMissing() {}, async setLeverage() {},
    }),
  });
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }); });
  const setup = async (enable: boolean) => service.command('setup', {
    confirm: true, requestId: 'cx-ewy-uid-' + (++id), bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: enable ? { key: 'k-0123456789', secret: 's-0123456789' } : null,
  }, 'tester');
  for (const u of ['1001','1001','1002','1001','next']) {
    uid = u === 'next' ? '1001' : u;
    if (u === 'next') now += 86400000;
    await setup(true);
    const state = await service.state('BINANCE', 'tester', { pair: EWY_PAIR });
    assert.equal(state.rebalance?.dailyAdded, u === '1001' ? stats.added : '0');
    assert.equal(state.rebalance?.config.enabled, false);
    assert.ok(!Object.hasOwn(state.rebalance!, 'dailyByUid'));
    await setup(false);
  }
});
