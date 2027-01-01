import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractError } from '../src/contracts.ts';
import { createClient, OrderRejected } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import type { Runtime } from '../src/crossex/execution.ts';
import { executePairBatch } from '../src/crossex/generic-exec.ts';
import { D, parsePlan } from '../src/crossex/guards.ts';
import { digest, ledgerStore, openLedger, recordJoblessExecution } from '../src/crossex/ledger.ts';
import { createSpecHistory } from '../src/crossex/book-spec.ts';
import type { Market, Quote, Rule, Tier } from '../src/crossex/market.ts';
import { legacyKoruPair, pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { computePairPricing, pairWaitRisk, requiredMarginForGenericLeg } from '../src/crossex/pair-pricing.ts';
import { emptyRebalanceState } from '../src/crossex/portfolio-ledger.ts';
import { portfolioRisk } from '../src/crossex/portfolio-risk.ts';
import { priceBalance } from '../src/crossex/pricing.ts';
import {
  computeRebalanceMetrics,
  DEFAULT_REBALANCE_CONFIG,
  executeRebalance,
  isDueAutoRebalance,
  MAX_CONSECUTIVE_ZERO_FILLS,
} from '../src/crossex/rebalance.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { Account, Intent, Order, PairConfig, Plan, Venue } from '../src/crossex/types.ts';
import { collectPnlAttribution } from '../src/service/analytics/pnl-attribution.ts';
import { exchange } from './crossex-ws-fixture.ts';

const defaultTiers: Tier[] = [
  { min: '0', max: '100000', maintenance: '0.01', deduction: '0', leverage: '25' },
  { min: '100000', max: '500000', maintenance: '0.02', deduction: '1000', leverage: '10' },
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
    defaultLeverage: '10',
    tiers: defaultTiers,
    ...overrides,
  };
}

function quoteOf(venue: Venue, symbol: string, bidStr: string, askStr: string, markStr: string, at: number, rule = ruleOf()): Quote {
  return {
    venue,
    symbol,
    quoteCoin: symbol.endsWith('_USDC') ? 'USDC' : 'USDT',
    at,
    bids: [[bidStr, '5000']],
    asks: [[askStr, '5000']],
    bid: bidStr,
    ask: askStr,
    mark: markStr,
    markAt: at,
    funding: '0.0001',
    nextFunding: at + 3_600_000,
    rule,
    ruleAt: at,
    capacity: '1000000',
    capacityAt: at,
    capacityError: null,
    error: null,
  };
}

const genericEthPair: PairConfig = {
  id: 'gate-bn-eth-1x',
  label: 'Gate ETH 多 + BN ETH 空',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
  ratioMode: 'qty',
  ratio: '1',
};

function accountOf(at: number, overrides: Partial<Account> = {}): Account {
  return {
    uid: '1001',
    at,
    equity: '50000',
    initialMargin: '500',
    maintenanceMargin: '100',
    initialMarginRate: '10',
    maintenanceMarginRate: '50',
    available: '40000',
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
    leverageBySymbol: {
      GATE_FUTURE_ETH_USDT: '10',
      BINANCE_FUTURE_ETH_USDT: '10',
      GATE_FUTURE_KORU_USDT: '10',
      BINANCE_FUTURE_KORU_USDT: '10',
    },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {
      GATE_FUTURE_ETH_USDT: '0',
      BINANCE_FUTURE_ETH_USDT: '0',
      GATE_FUTURE_KORU_USDT: '0',
      BINANCE_FUTURE_KORU_USDT: '0',
    },
    assetPrices: { USDT: '1', USDC: '1' },
    assetCoins: ['USDT', 'USDC'],
    openOrders: [],
    risks: { GATE: defaultTiers, BINANCE: defaultTiers, OKX: defaultTiers },
    risksBySymbol: {
      GATE_FUTURE_ETH_USDT: defaultTiers,
      BINANCE_FUTURE_ETH_USDT: defaultTiers,
    },
    openBlocked: null,
    positionVersion: 'pv-eth-1',
    ...overrides,
  };
}

test('P0-9: pair-pricing 按滑点限价与夹紧价核算 minQty/多批余量预留，吃单空腿滑点压破 minNotional 在定价阶段阻断且首腿不发；priceBalance 买单同理', async t => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const mkt: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '9.99', '10.00', '10.00', now, ruleOf({ minNotional: '5', step: '0.1', min: '0.1' })),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '10.00', '10.01', '10.00', now, ruleOf({ minNotional: '5', step: '0.1', min: '0.1' })),
  };
  const acc = accountOf(now);

  // 1) 必测样例：minNotional='5', step='0.1', bid='10.00', slip='100', qty='0.5' -> shortLimit=9.90, 0.5*9.90=4.95 < 5，定价直接阻断且首腿不发
  for (const mode of ['fok', 'maker'] as const) {
    const plan: Plan = parsePlan({
      pair: genericEthPair,
      mode,
      action: 'open',
      short: 'BINANCE',
      qty: '0.5',
      slice: '0.5',
      intervalSec: 5,
      spreadBps: '-100',
      slippageBps: '100',
      capital: '1000',
      gateLeverage: '10',
      shortLeverage: '10',
      legALeverage: '10',
      legBLeverage: '10',
      feeBps: '5',
      dividend: '0',
    });
    const priced = computePairPricing(mkt, plan, acc, {}, now);
    assert.ok(priced.errors.length > 0, `${mode} 定价阶段必须直接报错阻断`);
    assert.match(priced.errors.join('；'), /每批至少 0\.6|低于最小下单量/);

    // executePairBatch 端到端断言首腿绝不发出
    const dir = mkdtempSync(join(tmpdir(), `cx-p09-${mode}-`));
    const book = openLedger(dir, () => {}, undefined, () => now);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const placed: Intent[] = [];
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = genericEthPair;
      s.job = {
        id: 'job-p09-' + mode,
        plan,
        status: 'running',
        message: '',
        done: '0',
        batches: 0,
        nextAt: now,
        createdAt: now,
        validUntil: now + 60_000,
        updatedAt: now,
        pending: null,
        lastOrders: [],
      };
    });
    const rt: Runtime = {
      book,
      market: { async read() { return mkt; }, async readPair() { return mkt; } },
      client: () => ({
        async account() { return acc; },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) { placed.push(intent); return 'unexpected'; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => now,
      pause: async () => {},
      stopping: () => false,
      reads: privateReads(book),
      prepareMaker: async () => undefined,
      cancelMaker: async () => {},
    };
    await executePairBatch(rt);
    assert.equal(placed.length, 0, `${mode} 首腿不得发出`);
    assert.notEqual(book.state.job?.status, 'running');
  }

  // 2) Taker BUY 腿按 min(limit, ask) 核算：ask='9.90', slip='200' -> limit='10.09', 0.5*9.90=4.95 < 5 仍须阻断
  const mktBuyTaker: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '9.89', '9.90', '9.90', now, ruleOf({ minNotional: '5', step: '0.1', min: '0.1' })),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '10.20', '10.21', '10.20', now, ruleOf({ minNotional: null, step: '0.1', min: '0.1' })),
  };
  const buyTakerPlan: Plan = parsePlan({
    pair: genericEthPair,
    mode: 'maker',
    makerLeg: 'B',
    action: 'open',
    short: 'BINANCE',
    qty: '0.5',
    slice: '0.5',
    intervalSec: 5,
    spreadBps: '0',
    slippageBps: '200',
    capital: '1000',
    gateLeverage: '10',
    shortLeverage: '10',
    legALeverage: '10',
    legBLeverage: '10',
    feeBps: '5',
    dividend: '0',
  });
  const buyTakerPriced = computePairPricing(mktBuyTaker, buyTakerPlan, acc, {}, now);
  assert.match(buyTakerPriced.errors.join('；'), /每批至少 0\.6/);

  // 3) 多批 Maker BUY 夹紧后低于 minNotional：qty='1.1', slice='0.6'（2 批），spreadBps='200' 将挂单价从 10.00 压至 9.80（minA=0.6），首批必须阻断；qty='1.2', slice='0.7' 则预留末批 0.6 使首批缩为 0.6
  const mktClamp: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '10.00', '10.10', '10.00', now, ruleOf({ minNotional: '5', step: '0.1', min: '0.1' })),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '10.00', '10.10', '10.00', now, ruleOf({ minNotional: null, step: '0.1', min: '0.1' })),
  };
  const clampBlocked = computePairPricing(mktClamp, parsePlan({
    pair: genericEthPair, mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE',
    qty: '1.1', slice: '0.6', intervalSec: 5, spreadBps: '200', slippageBps: '20', capital: '1000',
    gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10', feeBps: '5', dividend: '0',
  }), acc, {}, now);
  assert.match(clampBlocked.errors.join('；'), /每批至少 0\.6|夹紧挂单价后低于最低名义额/);

  const clampReserved = computePairPricing(mktClamp, parsePlan({
    pair: genericEthPair, mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE',
    qty: '1.2', slice: '0.7', intervalSec: 5, spreadBps: '200', slippageBps: '20', capital: '1000',
    gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10', feeBps: '5', dividend: '0',
  }), acc, {}, now);
  assert.deepEqual(clampReserved.errors, []);
  assert.equal(clampReserved.gateLimit, '9.8');
  assert.equal(clampReserved.next, '0.6');

  // 4) pricing.ts priceBalance 买单：ask='9.90', slip='200' -> slipLimit='10.09'，按 min(slipLimit, ask)=9.90 核算 minOrder=0.6 > 0.5 阻断
  const koruBuyQuote = quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '9.89', '9.90', '9.90', now, ruleOf({ minNotional: '5', step: '0.1', min: '0.1' }));
  const balBuyBlocked = priceBalance(
    koruBuyQuote,
    { strategy: 'hedge', side: 'BUY', reduceOnly: false, qty: '0.5', slippageBps: '200', feeBps: '5' },
    now,
    accountOf(now, { positions: { GATE: '0', BINANCE: '0', OKX: '0' } }),
  );
  assert.match(balBuyBlocked.errors.join('；'), /低于最小委托量 0\.6 股/);
  assert.equal(balBuyBlocked.qty, null);
});

test('P1-4: rebalance 同步 OrderRejected 在 auto 下指数退避、满 5 次停用、fatal 立即停用，通用组合覆盖每日 48 次上限', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p14-'));
  let now = Date.parse('2026-12-24T15:00:00Z');
  const book = openLedger(dir, () => {}, undefined, () => now);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  const livePos = { GATE_FUTURE_ETH_USDT: '10', BINANCE_FUTURE_ETH_USDT: '-6' };
  const mkt = (at = now): Market => ({
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '100', '100.1', '100', at),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '100', '100.1', '100', at),
  });
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = genericEthPair;
    setOwnedSymbol(s, 'GATE_FUTURE_ETH_USDT', '10');
    setOwnedSymbol(s, 'BINANCE_FUTURE_ETH_USDT', '-6');
    s.rebalance = {
      ...emptyRebalanceState(),
      config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5, minDeltaUsd: 100, minDriftPct: 1 },
    };
  });

  let rejectFatal = false;
  const rt: Runtime = {
    book,
    market: { async read() { return mkt(); }, async readPair() { return mkt(); } },
    client: () => ({
      async account() { return accountOf(now, { positionsBySymbol: { ...livePos } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() {
        throw new OrderRejected(rejectFatal ? '可用保证金不足，委托已拒绝' : '目标价位流动性不足，FOK/IOC 未成交', rejectFatal);
      },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(book),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  };

  // 1) 非致命 OrderRejected 连续 5 次：1..4 次指数退避（60s, 120s, 240s, 480s），第 5 次停用
  const expectedBackoffs = [60_000, 120_000, 240_000, 480_000, 960_000];
  for (let i = 1; i <= MAX_CONSECUTIVE_ZERO_FILLS; i++) {
    await assert.rejects(executeRebalance(rt, genericEthPair, { auto: true }), /流动性不足/);
    const reb = book.state.rebalance!;
    assert.equal(reb.consecutiveZeroFills, i);
    assert.equal(reb.cooldownUntil, now + expectedBackoffs[i - 1]!);
    assert.equal(reb.daily?.attempts, i, '通用组合须累计 daily.attempts');
    if (i < MAX_CONSECUTIVE_ZERO_FILLS) {
      assert.equal(reb.config.enabled, true);
      const tBefore = now + expectedBackoffs[i - 1]! - 1;
      const metricsBefore = computeRebalanceMetrics({
        pair: genericEthPair, owned: book.state.owned, ownedBySymbol: book.state.ownedBySymbol,
        account: accountOf(tBefore, { positionsBySymbol: { ...livePos } }), market: mkt(tBefore),
        config: reb.config, daily: reb.daily, now: tBefore,
      });
      assert.equal(isDueAutoRebalance(reb, metricsBefore, tBefore), false, '退避期内不得触发');
      now += expectedBackoffs[i - 1]!;
      const metricsDue = computeRebalanceMetrics({
        pair: genericEthPair, owned: book.state.owned, ownedBySymbol: book.state.ownedBySymbol,
        account: accountOf(now, { positionsBySymbol: { ...livePos } }), market: mkt(now),
        config: reb.config, daily: reb.daily, now,
      });
      assert.equal(isDueAutoRebalance(reb, metricsDue, now), true);
    } else {
      assert.equal(reb.config.enabled, false, '第 5 次同步拒单必须自动停用');
      assert.match(book.state.notice ?? '', /连续 5 次自动调仓未成交/);
    }
  }

  // 2) error.fatal === true 单次立即停用
  book.update(s => {
    s.rebalance!.config = { ...s.rebalance!.config, enabled: true };
    s.rebalance!.consecutiveZeroFills = 0;
    s.rebalance!.cooldownUntil = null;
  });
  rejectFatal = true;
  await assert.rejects(executeRebalance(rt, genericEthPair, { auto: true }), /可用保证金不足/);
  assert.equal(book.state.rebalance?.config.enabled, false, 'fatal 同步拒单须立即停用');
  assert.match(book.state.notice ?? '', /已自动暂停自动调仓/);

  // 3) 通用组合每日 48 次上限：满 48 次后 isDueAutoRebalance 返回 false 且 executeRebalance 抛 409
  const metricsNow = computeRebalanceMetrics({
    pair: genericEthPair, owned: book.state.owned, ownedBySymbol: book.state.ownedBySymbol,
    account: accountOf(now, { positionsBySymbol: { ...livePos } }), market: mkt(),
    config: { ...book.state.rebalance!.config, enabled: true }, daily: { date: '2026-12-24', added: '0', attempts: 48 }, now,
  });
  book.update(s => {
    s.rebalance!.config = { ...s.rebalance!.config, enabled: true };
    s.rebalance!.consecutiveZeroFills = 0;
    s.rebalance!.cooldownUntil = null;
    s.rebalance!.daily = { date: metricsNow.nyDate, added: '0', attempts: 48 };
  });
  assert.equal(isDueAutoRebalance(book.state.rebalance!, metricsNow, now), false);
  await assert.rejects(executeRebalance(rt, genericEthPair, { auto: true }), /今日调仓尝试已达上限/);
});

test('CX-REBALANCE-QUEUE 临发排队过期保留自动授权和原计数，冷却重采，反证保留原号', async t => {
  const start = Date.parse('2026-12-24T15:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  for (const mode of ['account', 'book', 'mark', 'spec', 'spec-revoked', 'evidence', 'revoked'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-reb-queue-'));
    let now = start;
    t.mock.timers.setTime(now);
    const specs = createSpecHistory();
    const store = ledgerStore(), risk = portfolioRisk(store, () => now);
    const book = openLedger(dir, () => {}, undefined, () => now, undefined, store);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const pair = genericEthPair, a = pair.legA.symbol, b = pair.legB.symbol;
    const held = { [a]: '10', [b]: '-6' };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fixture' };
      s.activePair = pair;
      s.ownedBySymbol = { ...held };
      s.rebalance = { ...emptyRebalanceState(), consecutiveZeroFills: 2,
        config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5, minDeltaUsd: 100, minDriftPct: 1 } };
    });
    let posts = 0, reads = 0, markets = 0, queued = true;
    const read = async () => {
      markets++;
      const gate = quoteOf('GATE', a, '100', '100.1', '100', now);
      gate.bookSpec = specs.begin(a)({ at: now - (mode === 'spec' && queued ? 25_000 : 0), value: '1' });
      return { gate,
        short: quoteOf('BINANCE', b, '100', '100.1', '100', now - (mode === 'book' && queued ? 100 : 0)) };
    };
    const texts: string[] = [];
    const rt: Runtime = {
      book, market: { read, readPair: read, isBookCurrent: q => specs.current(q),
        isMarkCurrent: q => specs.current(q, true), isQuoteExpired: (q, markOnly) => specs.status(q, markOnly) === 'expired' },
      reads: privateReads(book), now: () => now,
      pause: async ms => { now += ms; }, stopping: () => false, async cancelMaker() { assert.fail(); },
      client: guard => {
        const api = createClient({ key: 'fixture', secret: 'fixture' }, async (_url, init) => {
          posts++;
          return Response.json({ order_id: '101', text: JSON.parse(String(init?.body)).text });
        }, guard, '1001');
        const send = api.place.bind(api);
        api.account = async () => { reads++; return accountOf(now, { positionsBySymbol: { ...held } }); };
        api.place = async (intent, watch) => {
          texts.push(intent.text);
          if (queued) {
            for (let n = 0; n < risk.config().limits.concurrency; n++) risk.dispatch('peer-' + n, intent, () => false);
            const waiting = risk.dispatch('primary', intent, () => false);
            assert.ok(waiting);
            now += mode === 'book' ? 5901 : mode === 'spec' ? 5000 : mode === 'mark' || mode === 'spec-revoked' ? 12_000 : 6001;
            t.mock.timers.setTime(now);
            if (mode === 'spec-revoked') specs.begin(a)({ at: now, value: '2' });
            risk.leave('peer-0');
            await waiting;
            queued = false;
            if (mode === 'evidence') watch!.record([{ orderId: '99' }]);
          }
          risk.guardOrder('primary', book.state, intent);
          return send(intent, watch);
        };
        api.lookup = async intent => {
          held[b] = '-10';
          return { ...intent, id: '101', status: 'FILLED', filled: intent.qty, average: intent.price, terminal: true, at: now };
        };
        return api;
      },
    };
    const run = () => executeRebalance(rt, pair, { auto: true, assertCanSend() {
      if (!queued && mode === 'revoked') throw new Error('revoked');
    } }).finally(() => risk.leave('primary'));
    const revoked = mode === 'revoked' || mode === 'spec-revoked';
    await assert.rejects(run(), mode === 'evidence' ? /证据/ : revoked ? /未发出/ : /过期/);
    const reb = book.state.rebalance!;
    assert.equal(posts, 0);
    assert.equal(reb.daily?.attempts, 1);
    assert.equal(reb.consecutiveZeroFills, 2);
    if (mode === 'evidence') {
      assert.equal(reb.pending?.intent.text, texts[0]);
      assert.ok(reb.pending?.conflict);
      continue;
    }
    assert.equal(reb.pending, null);
    assert.equal(reb.config.enabled, !revoked, mode);
    if (revoked) continue;
    assert.equal(reb.cooldownUntil, now + 60_000);
    assert.match(reb.lastResult!.message, /过期.*未发出.*冷却/);
    now += 60_000;
    t.mock.timers.setTime(now);
    await run();
    assert.equal(posts, 1);
    assert.equal(new Set(texts).size, 2);
    assert.ok(reads >= 3 && markets >= 2);
    assert.equal(book.state.rebalance?.consecutiveZeroFills, 0);
  }
});

async function closeRemainderCases(modes: string[]) {
  for (const mode of modes) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-close-rest-'));
    const creds = { key: 'fixture-key', secret: 'fixture-secret' };
    saveCredentials(dir, creds);
    const clock = Date.parse('2026-12-24T17:50:00Z'); // 美东半日市
    let now = clock, anchor = '100', missing = mode === 'pending' || mode === 'background', nextReads = 0;
    let nextQuotes = 0;
    const completed: string[] = [];
    const pair: PairConfig = { ...genericEthPair, ratioMode: 'notional' };
    const positions = { [pair.legA.symbol]: '10', [pair.legB.symbol]: '-6' };
    const mkt = () => ({
      gate: quoteOf('GATE', pair.legA.symbol, anchor, anchor, anchor, now),
      short: quoteOf('BINANCE', pair.legB.symbol, now > clock ? '99.9' : '100', '100.1', '100', now),
    });
    const market = async () => {
      if (mode === 'first-read' && now < clock && ++nextQuotes === 2) throw new Error('first market unavailable');
      if (mode === 'cooldown-market' && now === clock + 10_000) throw new Error('state market unavailable');
      if (mode.startsWith('market-') && now === clock + 60_000 && ++nextQuotes === 2) {
        if (mode.includes('last')) await delay(0);
        completed.push('market');
        throw new Error('continuation market unavailable');
      }
      return mkt();
    };
    const book = openLedger(dir, () => {}, undefined, () => now);
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: digest(JSON.stringify([creds.key, creds.secret])) };
      s.activePair = pair;
      s.ownedBySymbol = { ...positions };
      s.rebalance = {
        ...emptyRebalanceState(), authorization: pairKey(pair),
        config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true },
        ...(mode === 'daily' && { daily: { date: '2026-12-24', added: '0', attempts: 47 } }),
      };
    });
    book.close();
    const sent: Order[] = [];
    let change = '', postReads = 0;
    const source = createClient(creds, async url => {
      const path = new URL(String(url)).pathname.split('crossex/')[1];
      const rows = [pair.legA, pair.legB].map((leg, i) => ({
        user_id: '1001', symbol: leg.symbol, margin_mode: 'CROSS', position_side: leg.side, position_qty: positions[leg.symbol],
        position_id: i && change === 'missing-id' ? '' : String(701 + i + (i && change === 'replace' ? 10 : 0)),
        create_time: !i && change === 'missing-created' ? '' : String(clock - 120000 + (!i && change === 'created' ? 1 : 0)),
        update_time: String(now), leverage: '10', max_leverage: '25',
      }));
      return Response.json(path === 'positions/leverage' ? accountOf(now).leverageBySymbol : path === 'positions' ? rows :
        path === 'accounts' ? { user_id: '1001', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
          initial_margin: '500', maintenance_margin: '100', maintenance_margin_rate: '50', initial_margin_rate: '10',
          available_margin: '40000', margin_balance: '50000' } : []);
    }, undefined, '1001', undefined, () => Object.keys(positions));
    const readAccount = async () => {
      change = '';
      if (!sent.length && mode === 'no-first-id') change = 'missing-id';
      if (sent.length && postReads++ === 0) {
        if (mode === 'changed-post' || mode === 'lost-replaced') change = 'replace';
        if (mode === 'no-post-id') change = 'missing-created';
        if (mode === 'lost-unread') throw new Error('account unavailable');
      }
      if (mode.startsWith('cooldown') && now === clock + 10_000) change = 'replace';
      if (now === clock + 60_000) {
        nextReads++;
        change = mode;
        if (mode === 'preflight' && nextReads === 1) change = 'replace';
        if (mode === 'dispatch' && nextReads === 2) change = 'missing-created';
        if (mode.startsWith('market-') && nextReads === 2) change = mode.endsWith('missing') ? 'missing-id' : 'replace';
        if (mode === 'account-error' && nextReads === 2) throw new Error('continuation account unavailable');
      }
      const account = await source.account();
      if (mode.startsWith('market-') && nextReads === 2 && now === clock + 60_000) {
        if (mode.includes('first')) await delay(0);
        completed.push('account');
      }
      account.at = now;
      if (change === 'version') account.positionVersion = 'other';
      if (change === 'no-version') delete account.positionVersion;
      if (change === 'no-identity') return structuredClone(account);
      return account;
    };
    const create = () => openCrossEx({
      dir, now: () => now, assertWriter() {}, pause: async ms => { now += ms; }, holdLocks: async () => ({ release() {} }),
      market: { read: market, readPair: market },
      clientFactory: (_c, _f, guard) => ({
        account: readAccount,
        history: async () => ({ orders: [], trades: [] }), adlOrders: async () => [], adlRank: async () => null,
        async place(intent, watch) {
          if (mode === 'deadline' && sent.length) now = clock + 8 * 60_000 + 1;
          guard!();
          assert.equal(intent.side, 'SELL');
          const filled = mode === 'max' ? '0.1' : sent.length ? intent.qty : '1';
          const id = String(1001 + sent.length);
          sent.push({ ...intent, id, filled, status: filled === intent.qty ? 'FILLED' : 'CANCELLED',
            terminal: true, average: '100', at: now });
          positions[intent.symbol!] = new D(positions[intent.symbol!]!).minus(filled).toFixed();
          if (mode === 'lost-conflict') watch?.record([{ orderId: '999' }]);
          if (mode.startsWith('lost') || mode === 'background') throw new Error('lost ack');
          return id;
        },
        async lookup(intent) { return missing ? null : sent.find(order => order.text === intent.text) ?? null; },
        async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
      }),
    });
    let svc = create();
    try {
      if (mode === 'first-read') {
        now = clock - 30_000;
        await svc.tick();
        assert.equal(sent.length, 0);
        now = clock;
      }
      await svc.tick();
      assert.deepEqual(sent.map(o => o.qty), ['4'], mode + ' ' + JSON.stringify(svc.readonlyState().rebalance));
      if (mode === 'pending' || mode === 'restart') {
        svc.close();
        missing = false;
        svc = create();
        await svc.tick();
      }
      if (mode === 'stop') {
        const state = svc.readonlyState();
        await svc.command('portfolio', { action: 'halt', requestId: randomUUID(), confirm: true,
          bindingVersion: state.bindingVersion, version: state.portfolio!.version }, 'test');
      }
      if (mode === 'reverse') anchor = '50';
      if (mode === 'aligned') anchor = '70';
      if (mode === 'more') anchor = '160';
      await svc.pollAdl();
      if (mode.startsWith('cooldown')) now = clock + 10_000;
      if (mode === 'cooldown-market') {
        await assert.rejects(svc.state('BINANCE'), /state market unavailable/);
        await delay(0);
      } else await svc.state('BINANCE');
      if (mode === 'background') missing = false;
      now = clock + 30_000;
      await svc.tick();
      assert.equal(sent.length, 1, '冷却内不续调');
      if (mode === 'cached') {
        now = clock + 59_000;
        await svc.state('BINANCE');
      }
      for (let i = 1; i <= 6; i++) {
        now = clock + i * 60_000;
        await svc.tick();
        if (i === 1 && mode.startsWith('market-')) {
          await delay(5);
          assert.deepEqual(completed, mode.includes('first') ? ['market', 'account'] : ['account', 'market']);
        }
        if (mode === 'reverse' || mode === 'aligned') anchor = '100';
      }
      const shouldContinue = ['more', 'lost', 'cached', 'first-read'].includes(mode);
      assert.deepEqual(sent.map(o => o.qty), shouldContinue ? ['4', '3'] :
        mode === 'max' ? ['4', '3.9', '3.8', '3.7', '3.6'] : ['4'], mode);
      if (shouldContinue) {
        assert.equal(sent[1]!.price, sent[0]!.price, '空腿买一回落时须保留首笔卖价下限');
        assert.notEqual(sent[1]!.text, sent[0]!.text);
      }
      if (mode === 'lost-conflict') {
        assert.equal(svc.readonlyState().rebalance?.pending?.clientOrderId, sent[0]!.text);
        assert.equal(svc.readonlyState().rebalance?.pending?.conflict, true);
        continue;
      }
      assert.equal(svc.readonlyState().rebalance?.lastAutoNyDate, '2026-12-24');
      assert.equal(svc.readonlyState().rebalance?.pending, null);
    } finally {
      svc.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

test('普通收盘部分成交后按原方向和限价冷却续调，过窗、改向、死区、重启与未决均不能重下', async () => {
  await closeRemainderCases(['more', 'reverse', 'aligned', 'restart', 'pending', 'deadline', 'max', 'daily', 'stop']);
});

test('收盘续调须绑定首发、成交后与续片时两腿持仓身份和版本，同量换仓或缺失后恢复原号也不能续调', async () => {
  await closeRemainderCases(['replace', 'created', 'version', 'no-version', 'missing-id', 'missing-created',
    'no-identity', 'no-first-id', 'changed-post', 'no-post-id', 'preflight', 'dispatch', 'cooldown', 'cached']);
});

test('收盘续调回执丢失后仅当场按原号和实仓核清部分成交才保留余量，后台核清不能续调', async () => {
  await closeRemainderCases(['lost', 'lost-replaced', 'lost-unread', 'lost-conflict', 'background']);
});

test('收盘续调盘口和账户联读失败即放弃余量，任一返回顺序中换号或缺号后恢复均不得重发', async () => {
  await closeRemainderCases(['market-last-replace', 'market-first-replace', 'market-last-missing', 'market-first-missing',
    'account-error', 'cooldown-market', 'first-read']);
});

test('手动调仓终态零成交不累计自动调仓零成熔断，也不清除已有退避', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-manual-zero-'));
  const now = Date.parse('2026-12-24T17:50:00Z');
  const book = openLedger(dir, () => {}, undefined, () => now);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const positions = { GATE_FUTURE_ETH_USDT: '10', BINANCE_FUTURE_ETH_USDT: '-6' };
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = genericEthPair;
    s.ownedBySymbol = positions;
    s.rebalance = { ...emptyRebalanceState(), config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true },
      consecutiveZeroFills: 4, cooldownUntil: now + 5_000 };
  });
  const mkt = async () => ({ gate: quoteOf('GATE', genericEthPair.legA.symbol, '100', '100.1', '100', now),
    short: quoteOf('BINANCE', genericEthPair.legB.symbol, '100', '100.1', '100', now) });
  const rt: Runtime = {
    book, now: () => now, market: { read: mkt, readPair: mkt }, reads: privateReads(book),
    pause: async () => {}, stopping: () => false, prepareMaker: async () => undefined, cancelMaker: async () => {},
    client: () => ({
      account: async () => accountOf(now, { positionsBySymbol: positions }),
      history: async () => ({ orders: [], trades: [] }), place: async () => '999',
      lookup: async intent => ({ ...intent, id: '999', terminal: true, filled: '0', average: null, status: 'CANCELLED', at: now }),
      async proveMissing() {}, async setLeverage() {},
    }),
  };
  await executeRebalance(rt, genericEthPair);
  assert.equal(book.state.rebalance?.consecutiveZeroFills, 4);
  assert.equal(book.state.rebalance?.cooldownUntil, now + 5_000);
  assert.equal(book.state.rebalance?.lastResult?.auto, false);
  assert.equal(book.state.rebalance?.config.enabled, true);
});

test('P1-5: rebalance 手动确认对通用组合强校验 positionVersion，预览后仅改 create_time 确认抛 409 且零发单', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p15-'));
  const now = () => Date.now();
  let createTimeB = String(now() - 60_000);
  let placeCalls = 0;
  let hasPositions = false;

  const readMkt = async (): Promise<Market> => {
    const at = now();
    return {
      gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '100', '100.1', '100', at),
      short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '100', '100.1', '100', at),
    };
  };

  const makeMockClient: typeof createClient = (
    creds,
    _fetchImpl,
    beforeSubmit,
    expectedUid,
    socket,
    trackedSymbols,
  ) =>
    createClient(
      creds,
      async input => {
        const url = String(input);
        const at = now();
        if (url.includes('open_orders')) return Response.json([]);
        if (url.includes('positions/leverage')) {
          return Response.json({
            GATE_FUTURE_ETH_USDT: '10',
            BINANCE_FUTURE_ETH_USDT: '10',
            GATE_FUTURE_KORU_USDT: '10',
            BINANCE_FUTURE_KORU_USDT: '10',
            OKX_FUTURE_KORU_USDT: '10',
          });
        }
        if (url.includes('/positions')) {
          if (!hasPositions) return Response.json([]);
          return Response.json([
            {
              user_id: '1001',
              symbol: 'GATE_FUTURE_ETH_USDT',
              exchange_type: 'GATE',
              business_type: 'FUTURE',
              margin_mode: 'CROSS',
              position_side: 'LONG',
              position_qty: '10',
              position_id: 'pos-eth-a',
              create_time: String(at - 120_000),
              update_time: String(at),
              leverage: '10',
              max_leverage: '25',
            },
            {
              user_id: '1001',
              symbol: 'BINANCE_FUTURE_ETH_USDT',
              exchange_type: 'BINANCE',
              business_type: 'FUTURE',
              margin_mode: 'CROSS',
              position_side: 'SHORT',
              position_qty: '-6',
              position_id: 'pos-eth-b',
              create_time: createTimeB,
              update_time: String(at),
              leverage: '10',
              max_leverage: '25',
            },
          ]);
        }
        if (url.includes('/accounts')) {
          return Response.json({
            user_id: '1001',
            position_mode: 'SINGLE',
            account_mode: 'CROSS_EXCHANGE',
            exchange_type: 'CROSSEX',
            margin_balance: '50000',
            available_margin: '40000',
            initial_margin: '500',
            maintenance_margin: '100',
            initial_margin_rate: '10',
            maintenance_margin_rate: '50',
            assets: [{ coin: 'USDT', equity: '50000', available: '40000', balance: '50000', liability: '0', price: '1' }],
          });
        }
        if (url.includes('/orders')) {
          placeCalls++;
          return Response.json({ order_id: '9001' });
        }
        return Response.json({});
      },
      beforeSubmit,
      expectedUid,
      socket,
      trackedSymbols,
    );

  const svc = openCrossEx({
    dir,
    assertWriter: () => {},
    now,
    pause: async () => {},
    holdLocks: async () => ({ release: () => {} }),
    market: { read: readMkt, readPair: readMkt },
    clientFactory: makeMockClient,
  });
  let svc2: ReturnType<typeof openCrossEx> | undefined;
  t.after(() => {
    svc2?.close();
    svc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await svc.command('setup', {
    confirm: true,
    requestId: 'p15-setup',
    bindingVersion: (await svc.state('BINANCE', 'tester', { history: false })).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  svc.close();
  hasPositions = true;

  const seed = openLedger(dir, () => {}, undefined, now);
  seed.update(s => {
    s.activePair = genericEthPair;
    setOwnedSymbol(s, 'GATE_FUTURE_ETH_USDT', '10');
    setOwnedSymbol(s, 'BINANCE_FUTURE_ETH_USDT', '-6');
  });
  seed.close();

  svc2 = openCrossEx({
    dir,
    assertWriter: () => {},
    now,
    pause: async () => {},
    holdLocks: async () => ({ release: () => {} }),
    market: { read: readMkt, readPair: readMkt },
    clientFactory: makeMockClient,
  });

  const preview = await svc2.rebalancePreview({ pair: genericEthPair }, 'tester');
  assert.equal(preview.metrics.targetSymbol, 'BINANCE_FUTURE_ETH_USDT');

  // 仅修改 BINANCE_FUTURE_ETH_USDT 的 create_time（模拟远端平仓后同向同量重开，position_id 与数量均未变）
  createTimeB = String(now() - 5_000);
  await assert.rejects(
    () => svc2.command('rebalance', { confirm: true, requestId: 'p15-confirm', previewId: preview.previewId }, 'tester'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && /调仓预览已失效/.test(err.message),
  );
  assert.equal(placeCalls, 0);
});

test('P1-6: >1050/>5050 笔裁剪后换绑不再假 gap:true，且调仓与已核实 ADL 成交以 jobId=null 记入 executions 保持归因有效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-p16-'));
  let now = Date.parse('2026-12-26T10:00:00Z');
  const store = ledgerStore();
  const book = openLedger(dir, () => {}, undefined, () => now, undefined, store);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  const makeOrder = (idx: number, sym: string, venue: Venue, side: 'BUY' | 'SELL', reduceOnly: boolean, qty: string, px: string): Order => ({
    id: 'ord-' + idx,
    text: 'job-ord-' + idx,
    venue,
    symbol: sym,
    side,
    reduceOnly,
    qty,
    filled: qty,
    price: px,
    average: px,
    at: now,
    status: 'FILLED',
    terminal: true,
    fee: '0.05',
    feeCoin: 'USDT',
  });

  // 1) 同一绑定下写入 1100 笔（>1050 笔）并走过 64 次提交触发 pruneExecs：因保留量提升至 5000，未换绑也保持 gap === false
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp1' };
    s.activePair = genericEthPair;
  });
  const oldBinding = book.state.bindingVersion;
  const seed1100 = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
  try {
    seed1100.exec('BEGIN IMMEDIATE');
    const ins = seed1100.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (let i = 1; i <= 1100; i++) {
      const ord = makeOrder(i, 'GATE_FUTURE_ETH_USDT', 'GATE', i % 2 === 1 ? 'BUY' : 'SELL', i % 2 === 0, '1', i % 2 === 1 ? '100' : '101');
      ins.run(ord.text, `b1-job-${Math.ceil(i / 2)}`, JSON.stringify({ ...ord, _performanceBinding: oldBinding }));
    }
    seed1100.exec('COMMIT');
  } finally {
    seed1100.close();
  }
  for (let i = 0; i < 64; i++) book.update(s => { s.notice = 'prune-1100-' + i; });
  assert.equal(book.performanceOrders().orders.length, 1100);
  assert.equal(book.performanceOrders().gap, false, '1100 笔未达 5000 上限时经 pruneExecs 后同一绑定也不产生 gap');

  // 2) 继续填充至 >5050 笔并触发第 64 次提交 pruneExecs 裁剪 rowid=1..N：
  //    旧绑定 B1 因丢失早期记录必须报 gap===true；全平换绑到 B2 后必须恢复 gap===false！
  const rawDb = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
  try {
    rawDb.exec('BEGIN IMMEDIATE');
    const ins = rawDb.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (let i = 1101; i <= 5080; i++) {
      const ord = makeOrder(i, 'GATE_FUTURE_ETH_USDT', 'GATE', i % 2 === 1 ? 'BUY' : 'SELL', i % 2 === 0, '1', '100');
      ins.run(ord.text, i % 2 === 1 ? `bulk-${i}` : null, JSON.stringify({ ...ord, _performanceBinding: oldBinding }));
    }
    rawDb.exec('COMMIT');
  } finally {
    rawDb.close();
  }
  // 推进 64 次提交触发 pruneExecs（同时验证 jobId IS NULL 旧记录也能被正常裁剪）
  book.update(s => { s.job = null; });
  for (let i = 0; i < 64; i++) book.update(s => { s.notice = 'tick-' + i; });

  const verifyPrunedDb = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
  try {
    const minRow = verifyPrunedDb.prepare('SELECT MIN(rowid) AS minId, COUNT(*) AS cnt FROM executions').get() as { minId: number; cnt: number };
    assert.ok(Number(minRow.minId) > 1, 'rowid=1 已被 pruneExecs 裁剪');
    assert.equal(Number(minRow.cnt), 5000, 'jobId=null 与退役任务统一保留最新 5000 条');
  } finally {
    verifyPrunedDb.close();
  }
  assert.equal(book.performanceOrders().gap, true, '当前绑定 B1 自身早期记录被裁，必须报 gap=true');

  // 全平换绑到新 bindingVersion (B2)
  const newBinding = randomUUID();
  book.update(s => {
    s.binding = { uid: '1002', fingerprint: 'fp2' };
    s.bindingVersion = newBinding;
    s.owned = { GATE: '0', BINANCE: '0', OKX: '0' };
    s.ownedBySymbol = {};
    s.job = null;
  });
  assert.equal(book.performanceOrders().gap, false, '换绑后新绑定尚无委托，不得因 rowid=1 已裁而假报 gap=true');
  assert.equal(book.performanceOrders().orders.length, 0);

  // 3) 在新绑定 B2 下开仓（GATE +10 @ 100, BINANCE -6 @ 102），随后执行一次调仓补空（BINANCE SELL 4 @ 103, jobId=null）
  book.update(s => {
    s.job = { id: 'b2-open-job' } as never;
    setOwnedSymbol(s, 'GATE_FUTURE_ETH_USDT', '10');
  }, undefined, makeOrder(9001, 'GATE_FUTURE_ETH_USDT', 'GATE', 'BUY', false, '10', '100'));
  book.update(s => {
    s.job = { id: 'b2-open-job' } as never;
    setOwnedSymbol(s, 'BINANCE_FUTURE_ETH_USDT', '-6');
  }, undefined, makeOrder(9002, 'BINANCE_FUTURE_ETH_USDT', 'BINANCE', 'SELL', false, '6', '102'));

  const livePos = { GATE_FUTURE_ETH_USDT: '10', BINANCE_FUTURE_ETH_USDT: '-6' };
  const mkt = (): Market => ({
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '100', '100.1', '100', now),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '103', '103.1', '103', now),
  });
  let lastRebText = '';
  const rebRt: Runtime = {
    book,
    market: { async read() { return mkt(); }, async readPair() { return mkt(); } },
    client: () => ({
      async account() { return accountOf(now, { uid: '1002', positionsBySymbol: { ...livePos } }); },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        lastRebText = intent.text;
        livePos[intent.symbol as keyof typeof livePos] = new D(livePos[intent.symbol as keyof typeof livePos])
          .plus(intent.side === 'BUY' ? intent.qty : new D(intent.qty).neg())
          .toFixed();
        return 'reb-ord-1';
      },
      async lookup(intent) {
        return {
          ...intent,
          id: 'reb-ord-1',
          status: 'FILLED',
          terminal: true,
          filled: intent.qty,
          average: '103',
          at: now,
          fee: '0.1',
          feeCoin: 'USDT',
        };
      },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(book),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  };
  book.update(s => {
    s.rebalance = {
      ...emptyRebalanceState(),
      config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5, minDeltaUsd: 50, minDriftPct: 1 },
    };
  });
  await executeRebalance(rebRt, genericEthPair, { auto: true });
  assert.ok(lastRebText);

  // 验证调仓成交以 jobId === null 写入 executions，且此时 executions 总行数 > 5000（尚未到下次 64 提交裁剪）仍 gap === false！
  const checkRebDb = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
  try {
    const rebRow = checkRebDb.prepare('SELECT jobId, payload FROM executions WHERE text=?').get(lastRebText) as { jobId: string | null; payload: string } | undefined;
    assert.ok(rebRow, '调仓成交单须写入 executions');
    assert.equal(rebRow.jobId, null, '调仓成交单 jobId 必须为 null');
  } finally {
    checkRebDb.close();
  }

  const perfAfterReb = book.performanceOrders();
  assert.equal(perfAfterReb.gap, false, '裁剪+换绑+调仓成交后 gap 必须为 false');
  assert.equal(perfAfterReb.orders.length, 3);
  assert.equal(perfAfterReb.owned.GATE_FUTURE_ETH_USDT, '10');
  assert.equal(perfAfterReb.owned.BINANCE_FUTURE_ETH_USDT, '-10');

  // 再平掉 2 股验证 order-ledger 归因不失效，产出精确已实现毛利、成交额与扣费净额
  now += 1000;
  book.update(s => {
    s.job = { id: 'b2-close-job' } as never;
    setOwnedSymbol(s, 'GATE_FUTURE_ETH_USDT', '8');
  }, undefined, makeOrder(9003, 'GATE_FUTURE_ETH_USDT', 'GATE', 'SELL', true, '2', '105'));
  book.update(s => {
    s.job = { id: 'b2-close-job' } as never;
    setOwnedSymbol(s, 'BINANCE_FUTURE_ETH_USDT', '-8');
  }, undefined, makeOrder(9004, 'BINANCE_FUTURE_ETH_USDT', 'BINANCE', 'BUY', true, '2', '101'));

  const attribution = await collectPnlAttribution({
    now: () => now,
    crossExState: () => ({ configured: true }),
    crossOrders: () => ({ ...book.performanceOrders(), account: undefined }),
  }, '7d');
  const cxRow = attribution.modules.find(m => m.module === 'crossex')!;
  assert.ok(typeof cxRow.turnoverUsd === 'number' && cxRow.turnoverUsd > 0, '调仓成交后归因成交额不得为 null');
  assert.ok(cxRow.grossPnlUsd !== null, '调仓成交后归因毛利不得因 held!==owned 失效为 null');
  assert.ok(cxRow.afterFeesUsd !== null, '调仓成交后归因扣费后金额不得为 null');

  // 4) 兼容旧版已裁剪（>1050 笔删掉 rowid=1..50 且无 bindingExecFloor）后已换绑的存量账本 + 多组合共享 ADL 分摊单号去重
  const legacyDir = mkdtempSync(join(tmpdir(), 'cx-p16-legacy-'));
  let legacyRoot: ReturnType<typeof openLedger> | undefined;
  let reopenedSec: ReturnType<typeof openLedger> | undefined;
  t.after(() => {
    reopenedSec?.close();
    legacyRoot?.close();
    rmSync(legacyDir, { recursive: true, force: true });
  });
  const legacyStore = ledgerStore();
  legacyRoot = openLedger(legacyDir, () => {}, undefined, () => now, undefined, legacyStore);
  legacyRoot.update(s => {
    s.binding = { uid: '2001', fingerprint: 'fp-leg' };
    s.bindingVersion = 'post-rebind-v2';
    delete s.bindingExecFloor;
    s.activePair = legacyKoruPair('BINANCE');
  });
  const koruOkx = legacyKoruPair('OKX');
  const secBook = openLedger(legacyDir, () => {}, undefined, () => now, undefined, legacyStore, digest(pairKey(koruOkx)), koruOkx);
  legacyRoot.close();
  secBook.close();
  const legDb = new DatabaseSync(join(legacyDir, 'crossex-koru.sqlite'));
  try {
    // 模拟旧版 1050 笔裁剪后删掉 rowid=1..50，随后在 post-rebind-v2 开两组合共仓并遭遇同一张共享 ADL 单分摊
    legDb.exec('BEGIN IMMEDIATE');
    const ins = legDb.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (let i = 1; i <= 1050; i++) {
      const ord = makeOrder(i, 'GATE_FUTURE_KORU_USDT', 'GATE', i % 2 === 1 ? 'BUY' : 'SELL', i % 2 === 0, '1', '10');
      ins.run('leg-' + i, 'old-job', JSON.stringify({ ...ord, _performanceBinding: 'old-binding-v1' }));
    }
    legDb.exec('DELETE FROM executions WHERE rowid <= 50');
    // 清除 ledger JSON 内的 bindingExecFloor 模拟升级前已换绑账本
    const row = legDb.prepare('SELECT payload FROM ledger WHERE id=1').get() as { payload: string };
    const parsedPayload = JSON.parse(row.payload) as Record<string, unknown>;
    delete parsedPayload.bindingExecFloor;
    legDb.prepare('UPDATE ledger SET payload=? WHERE id=1').run(JSON.stringify(parsedPayload));
    legDb.exec('COMMIT');
  } finally {
    legDb.close();
  }
  const reopenedStore = ledgerStore();
  legacyRoot = openLedger(legacyDir, () => {}, undefined, () => now, undefined, reopenedStore);
  reopenedSec = openLedger(legacyDir, () => {}, undefined, () => now, undefined, reopenedStore, digest(pairKey(koruOkx)), koruOkx);
  assert.equal(legacyRoot.state.bindingExecFloor, undefined);
  assert.equal(legacyRoot.performanceOrders().gap, false, '升级前已裁剪 1050 笔并已换绑的账本靠前序异绑定见证仍判 gap=false');

  // 两组合共仓开多 GATE KORU（6 + 4 = 10），再由同一张 ADL 单 shared-adl-77 分摊核减（3 + 2 = 5），断言无 id 冲突且归因持仓 5
  legacyRoot.update(s => {
    s.job = { id: 'g1-job' } as never;
    setOwnedSymbol(s, 'GATE_FUTURE_KORU_USDT', '6');
  }, undefined, makeOrder(8001, 'GATE_FUTURE_KORU_USDT', 'GATE', 'BUY', false, '6', '10'));
  reopenedSec.update(s => {
    s.job = { id: 'g2-job' } as never;
    setOwnedSymbol(s, 'GATE_FUTURE_KORU_USDT', '4');
  }, undefined, makeOrder(8002, 'GATE_FUTURE_KORU_USDT', 'GATE', 'BUY', false, '4', '10'));
  legacyRoot.update(s => {
    setOwnedSymbol(s, 'GATE_FUTURE_KORU_USDT', '3');
    recordJoblessExecution(s, {
      id: 'shared-adl-77', text: 'cx-adl-' + randomUUID(), venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT',
      side: 'SELL', qty: '3', filled: '3', price: '', average: null, reduceOnly: true,
      orderType: 'MARKET', status: 'FILLED', terminal: true, at: now,
    }, { scopeSuffixId: true });
  });
  reopenedSec.update(s => {
    setOwnedSymbol(s, 'GATE_FUTURE_KORU_USDT', '2');
    recordJoblessExecution(s, {
      id: 'shared-adl-77', text: 'cx-adl-' + randomUUID(), venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT',
      side: 'SELL', qty: '2', filled: '2', price: '', average: null, reduceOnly: true,
      orderType: 'MARKET', status: 'FILLED', terminal: true, at: now,
    }, { scopeSuffixId: true });
  });
  const sharedPerf = legacyRoot.performanceOrders();
  assert.equal(sharedPerf.gap, false);
  assert.equal(sharedPerf.orders.length, 4);
  const sharedReport = await collectPnlAttribution({
    now: () => now + 1000,
    crossExState: () => ({ configured: true }),
    crossOrders: () => ({ ...sharedPerf, owned: { GATE_FUTURE_KORU_USDT: '5', BINANCE_FUTURE_KORU_USDT: '0', OKX_FUTURE_KORU_USDT: '0' }, account: undefined }),
  }, '7d');
  const sharedGate = sharedReport.modules.find(m => m.module === 'crossex')!.balances?.find(b => b.contract === 'GATE_FUTURE_KORU_USDT');
  assert.equal(sharedGate?.held, '5', '共享合约多组分摊同一张 ADL 单后 order-ledger 不发生 seen.has(id) 冲突');
});

test('P1-6 (ADL): 已核实 ADL 强减与对侧 cx-reb-adl 保护单均以 jobId=null 记入 executions，order-ledger 不触发 held!==owned 整体失效', async t => {
  const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
  await f.start({ qty: '20' });
  await f.tick();
  await f.service.pollAdl();
  const st = await f.state();
  await f.service.command('rebalance-config', {
    requestId: randomUUID(),
    confirm: true,
    bindingVersion: st.bindingVersion,
    revision: st.revision,
    config: { adl: true, pair: pairKey(st.ownedPair!), positionVersion: st.account!.positionVersion },
  }, 'session');
  await delay(15);

  const at = String(Date.now());
  const adl = {
    ...f.orders[0]!,
    attribute: 'ADL',
    order_id: '8822',
    text: '',
    side: 'SELL',
    qty: '4.0',
    executed_qty: '4',
    executed_avg_price: '9.98',
    state: 'FILLED',
    update_time: at,
    create_time: at,
  };
  f.orders.push(adl);
  f.qty.GATE = '6';
  f.flags.onIoc = o => f.fill(o, o.qty);
  f.push('order', adl);
  await f.service.pollAdl();
  const afterTick = await f.tick();
  assert.equal(afterTick.adl?.incident?.status, 'done');

  const perf = f.service.performanceOrders();
  assert.equal(perf.gap, false);
  assert.equal(perf.owned.GATE_FUTURE_KORU_USDT, '6');
  assert.equal(perf.owned.BINANCE_FUTURE_KORU_USDT, '-6');

  // 检查 performanceOrders（来自 SQLite executions 表）内包含 cx-adl-* 与 cx-reb-adl-* 两条非任务成交记录
  assert.ok(perf.orders.some(o => /^cx-adl-/.test(o.text) && o.id === '8822' && o.filled === '4' && o.reduceOnly === true));
  assert.ok(perf.orders.some(o => /^cx-reb-adl-/.test(o.text) && o.filled === '4' && o.reduceOnly === true));

  // 验证 collectPnlAttribution / applyCrossOrders 重放后双腿 held 精确对齐 6 / -6（不会因 held!==owned 触发全局 invalidate 清掉对侧 BINANCE 成本）
  const report = await collectPnlAttribution({
    now: () => Date.now() + 1000,
    crossExState: () => ({ configured: true }),
    crossOrders: () => perf,
  }, '7d');
  const row = report.modules.find(m => m.module === 'crossex')!;
  const gateBal = row.balances?.find(b => b.contract === 'GATE_FUTURE_KORU_USDT');
  const bnBal = row.balances?.find(b => b.contract === 'BINANCE_FUTURE_KORU_USDT');
  assert.equal(gateBal?.held, '6');
  assert.equal(bnBal?.held, '6');
  assert.equal(bnBal?.uncertain, false, '对侧有精确保护限价均价的 BINANCE 腿不得被全局 ledger.invalidate() 污染');
  assert.ok(bnBal?.cost !== null, '对侧 BINANCE 持仓均价保持可核实');
});

test('P2-8: pairWaitRisk 对 SELL 腿同时取高低参考价保证金 max（覆盖 q.bid < q.mark 标记价浮亏边界与 q.bid > q.mark 高委托占用边界）', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const tiers: Tier[] = [{ min: '0', max: '100000', maintenance: '0.01', deduction: '0', leverage: '20' }];
  const plan: Plan = parsePlan({
    pair: genericEthPair,
    mode: 'fok',
    action: 'open',
    short: 'BINANCE',
    qty: '10',
    slice: '10',
    intervalSec: 5,
    spreadBps: '0',
    slippageBps: '20',
    capital: '1000',
    gateLeverage: '10',
    shortLeverage: '10',
    legALeverage: '10',
    legBLeverage: '10',
    feeBps: '0',
    dividend: '0',
  });

  // 1) 空头腿 B: qB.bid='95' < qB.mark='100'，10 股 @ 10x
  //    独立手算：
  //    BUY 腿 A (10 @ 100, 10x, fee=0): order=1000 -> max(1000*0.1015=101.5, 1000*0.10075+1000*0.00075=101.5) + 0 = 101.5
  //    SELL 腿 B 高价(100): 101.5；低价(95): order=950, orderIM=96.425, posIM+fee=100.75+0.7125=101.4625, loss=1000-950=50 -> 151.4625
  //    合计所需保证金 = 101.5 + 151.4625 = 252.9625（旧逻辑漏算 50 浮亏仅得 203.0）
  const mktLowBid: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '99.9', '100', '100', now, ruleOf({ tiers })),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '95', '95.1', '100', now, ruleOf({ tiers })),
  };
  const exactNeedLow = requiredMarginForGenericLeg({
    side: 'BUY', markUsd: new D('100'), limitUsd: new D('100'), shares: new D('10'), held: new D('0'), leverage: new D('10'), tiers, feeBps: '0',
  })!.plus(requiredMarginForGenericLeg({
    side: 'SELL', markUsd: new D('100'), limitUsd: new D('95'), shares: new D('10'), held: new D('0'), leverage: new D('10'), tiers, feeBps: '0',
  })!);
  assert.equal(exactNeedLow.toFixed(), '252.9625');

  assert.match(
    pairWaitRisk(mktLowBid, plan, accountOf(now, { available: '220', risksBySymbol: { GATE_FUTURE_ETH_USDT: tiers, BINANCE_FUTURE_ETH_USDT: tiers } }), {}, '0') ?? '',
    /可用保证金不足/,
  );
  assert.match(
    pairWaitRisk(mktLowBid, plan, accountOf(now, { available: '252.96', risksBySymbol: { GATE_FUTURE_ETH_USDT: tiers, BINANCE_FUTURE_ETH_USDT: tiers } }), {}, '0') ?? '',
    /可用保证金不足/,
  );
  assert.equal(
    pairWaitRisk(mktLowBid, plan, accountOf(now, { available: '252.97', risksBySymbol: { GATE_FUTURE_ETH_USDT: tiers, BINANCE_FUTURE_ETH_USDT: tiers } }), {}, '0'),
    undefined,
  );

  // 2) 空头腿 B: qB.bid='120' > qB.mark='100'，高参考价 orderIM=1200*0.1015=121.8 > 低参考价 101.5，合计 = 101.5 + 121.8 = 223.3
  const mktHighBid: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '99.9', '100', '100', now, ruleOf({ tiers })),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '120', '120.1', '100', now, ruleOf({ tiers })),
  };
  assert.match(
    pairWaitRisk(mktHighBid, plan, accountOf(now, { available: '223.29', risksBySymbol: { GATE_FUTURE_ETH_USDT: tiers, BINANCE_FUTURE_ETH_USDT: tiers } }), {}, '0') ?? '',
    /可用保证金不足/,
  );
  assert.equal(
    pairWaitRisk(mktHighBid, plan, accountOf(now, { available: '223.31', risksBySymbol: { GATE_FUTURE_ETH_USDT: tiers, BINANCE_FUTURE_ETH_USDT: tiers } }), {}, '0'),
    undefined,
  );

  // 3) 对称覆盖 legA 为 SELL 的组合（如 legacy/反向组合 legA SHORT）
  const sellFirstPair: PairConfig = {
    ...genericEthPair,
    id: 'gate-short-bn-long-eth',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'SHORT' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'LONG' },
  };
  const mktSellA: Market = {
    gate: quoteOf('GATE', 'GATE_FUTURE_ETH_USDT', '95', '95.1', '100', now, ruleOf({ tiers })),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_ETH_USDT', '99.9', '100', '100', now, ruleOf({ tiers })),
  };
  assert.match(
    pairWaitRisk(mktSellA, { ...plan, pair: sellFirstPair }, accountOf(now, { available: '240', risksBySymbol: { GATE_FUTURE_ETH_USDT: tiers, BINANCE_FUTURE_ETH_USDT: tiers } }), {}, '0') ?? '',
    /可用保证金不足/,
  );
});
