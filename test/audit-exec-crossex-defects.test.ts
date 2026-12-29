// Comprehensive unit and failure-path regression tests for all 20 concrete code defects fixed in Shard 2:
// CrossEx, Dual-Leg, Legs, Native-Spread, Oil, Hynix, GoldOil, and Aster.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { AsterClient, RequestBudget } from '../src/aster/client.ts';
import { AsterTradingConnector } from '../src/aster/trading.ts';
import { VenueError, type VenueConnector } from '../src/connector.ts';
import { ContractError, HYNIX_ADR, HYNIX_ORDINARY, type AccountBinding } from '../src/contracts.ts';
import { createBookStream } from '../src/crossex/books.ts';
import { createCatalog, type CatalogQuery } from '../src/crossex/catalog.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { reconcileGenericPending } from '../src/crossex/generic-exec.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import { executionPrices } from '../src/crossex/maker-market.ts';
import type { BookFrame, Market, Quote, Rule } from '../src/crossex/market.ts';
import { crossExModule } from '../src/crossex/module.ts';
import { computePairPricing } from '../src/crossex/pair-pricing.ts';
import { computeRebalanceMetrics, DEFAULT_REBALANCE_CONFIG } from '../src/crossex/rebalance.ts';
import { openCrossEx, type CrossExService } from '../src/crossex/service.ts';
import type { Account, CrossExClient, Intent, Order, PairConfig, Plan } from '../src/crossex/types.ts';
import { createMarketReader } from '../src/dual-leg/market-reader.ts';
import {
  createNativePortfolio,
  summarizeNativePortfolio,
  type NativeAccountPortfolioView,
  type NativeRuleSummary,
} from '../src/dual-leg/native-portfolio.ts';
import { createHynixMarket, RULES_MAX_STALE_MS } from '../src/hynix/market.ts';
import { hynixHttp } from '../src/hynix/module-http.ts';
import { proportionalHedge, quantityForNotional } from '../src/legs/sizing.ts';
import type { ModuleRequest, ModuleSse } from '../src/module-routes.ts';
import { createNativeSpreadDetails, type PerpetualQuoteSnapshot } from '../src/native-spread/details.ts';
import { createNativeSpreadFunding } from '../src/native-spread/funding.ts';
import { nativeSpreadHttp, type NativeSpreadHttpExecution } from '../src/native-spread/module-http.ts';
import { timedVarBound } from '../src/native-spread/timed.ts';
import { oilHttp } from '../src/oil/module-http.ts';
import { createOilPnl } from '../src/oil/pnl.ts';
import { CREDENTIALS, FakeAster, json as asterJson, LONG, NOW as ASTER_NOW } from './aster-fake.ts';
import { bindAccounts, chaseIntent, createHarness, openIntent, previewAndConfirm, SESSION } from './harness.ts';

function isContractError(code: string, status?: number) {
  return (err: unknown) =>
    err instanceof ContractError && err.code === code && (status === undefined || err.status === status);
}

function makeModuleRequest(opts: {
  method?: string;
  url?: string;
  access?: 'session' | 'read-token';
  body?: unknown;
  params?: readonly (string | undefined)[];
  signal?: AbortSignal;
}): ModuleRequest {
  const signal = opts.signal ?? new AbortController().signal;
  const base = {
    url: new URL(opts.url ?? 'http://localhost/api/test'),
    method: opts.method ?? 'POST',
    params: opts.params ?? [],
    signal,
    readJson: async () => opts.body ?? {},
    guardReply: () => undefined,
  };
  if ((opts.access ?? 'read-token') === 'session') {
    return { ...base, access: 'session', sessionId: 'sess-test-1' };
  }
  return { ...base, access: 'read-token' };
}

function cxRule(opts: Partial<Rule> = {}): Rule {
  return {
    step: '0.1',
    tick: '0.01',
    min: '0.1',
    minNotional: '5',
    maxLimit: '10000',
    maxMarket: '5000',
    defaultLeverage: '10',
    supportRpi: true,
    supportCross: true,
    tiers: [
      { min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' },
      { min: '100000', max: '500000', leverage: '10', maintenance: '0.05', deduction: '3000' },
    ],
    ...opts,
  };
}

function cxQuote(venue: Quote['venue'], symbol: string, mark: string, now: number, rule: Rule = cxRule()): Quote {
  const m = Number(mark);
  const bid = (m - 0.01).toFixed(2);
  const ask = (m + 0.01).toFixed(2);
  return {
    venue,
    symbol,
    quoteCoin: symbol.split('_').at(-1),
    at: now,
    bids: [[bid, '5000'], [(m - 0.02).toFixed(2), '5000']],
    asks: [[ask, '5000'], [(m + 0.02).toFixed(2), '5000']],
    bid,
    ask,
    mark,
    markAt: now,
    funding: '0.0001',
    nextFunding: now + 3_600_000,
    rule,
    ruleAt: now,
    capacity: '250000',
    capacityAt: now,
    capacityError: null,
    error: null,
  };
}

function cxAccount(now: number, extra: Partial<Account> = {}): Account {
  return {
    uid: '1001',
    at: now,
    equity: '500000',
    initialMargin: '10000',
    maintenanceMargin: '2000',
    available: '400000',
    leverage: { GATE: '20', BINANCE: '20', OKX: '12' },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {},
    leverageBySymbol: {
      GATE_FUTURE_KORU_USDT: '20',
      BINANCE_FUTURE_KORU_USDT: '20',
      GATE_FUTURE_EWY_USDT: '20',
      HYPERLIQUID_FUTURE_EWY_USDC: '20',
      BYBIT_FUTURE_BTC_USDC: '20',
      LIGHTER_FUTURE_BTC_USDC: '20',
    },
    assetPrices: { USDT: '1', USDC: '0.998' },
    assetCoins: ['USDT', 'USDC'],
    openOrders: [],
    risks: {},
    openBlocked: null,
    positionVersion: 'pv-1',
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Defect #01: src/legs/sizing.ts — quantityForNotional exact BigInt division & proportionalHedge guard
// ---------------------------------------------------------------------------
test('Defect #01 [P0] src/legs/sizing.ts: quantityForNotional prevents premature 1e-18 denom truncation and proportionalHedge rejects <=0 planned', () => {
  // Sub-1e-18 price * contractSize (0.000000001 * 0.0000000005 = 5e-19 < 1e-18):
  // Old `(px * cs) / SCALE` truncated denom to 0n and threw RangeError; exact BigInt computes 10 / 5e-19 = 2e19.
  const fineQty = quantityForNotional('10', '0.000000001', {
    contractSize: '0.0000000005',
    quantityStep: '1',
  });
  assert.equal(fineQty, '20000000000000000000');

  // Truncation overflow guard: price * contractSize = 1.9e-18.
  // Old `(px * cs) / SCALE` truncated 1.9e-18 -> 1e-18, inflating quantity for budget '19' to 1.9e19 (+90% over budget!).
  const exactCapQty = quantityForNotional('19', '0.000000001', {
    contractSize: '0.0000000019',
    quantityStep: '1',
  });
  assert.equal(exactCapQty, '10000000000000000000');

  // Failure paths
  assert.throws(() => proportionalHedge('10', '0', '5', '1'), RangeError);
  assert.throws(() => proportionalHedge('10', '-2', '1', '1'), RangeError);
  assert.throws(() => quantityForNotional('-1', '100', { contractSize: '1', quantityStep: '1' }), RangeError);
});

// ---------------------------------------------------------------------------
// Defect #02: src/legs/executor.ts — reserveFor exact BigInt ceiling without float e+21 crash or over-reservation
// ---------------------------------------------------------------------------
test('Defect #02 [P0] src/legs/executor.ts: reserveFor handles >=1e21 step counts without scientific-notation crash and avoids float +1 step over-reserve', async () => {
  const h = createHarness();
  try {
    bindAccounts(h.ex);
    // Fine-step hedge contract at standard CLUSDT price 70.00 where:
    // target = 70000 * 1.2 = 84000, stepDenom = 1e-18 * 1 * 70 = 7e-17 => steps = 1.2e21 (> 1e21)!
    // IEEE-754 Math.ceil(...).toString() previously emitted "1.2e+21", crashing mul()/units() during ex.tick()!
    h.binance.setBalance('BN1001', '10000000');
    h.bybit.setBalance('BY2002', '10000000');
    const bybitInst = h.bybit.instruments.get('CLUSDT')!;
    Object.assign(bybitInst, {
      quantityStep: '0.000000000000000001',
      minQuantity: '0.000000000000000001',
      minNotional: '70000',
      maxQuantity: '1000000',
      maxMarketQuantity: '1000000',
    });
    const bnInst = h.binance.instruments.get('CLUSDT')!;
    Object.assign(bnInst, {
      quantityStep: '1',
      minQuantity: '1',
      minNotional: '5',
      maxQuantity: '1000000',
      maxMarketQuantity: '1000000',
    });
    h.bybit.setBook('CLUSDT', { bid: '70.00', ask: '70.02' });
    h.binance.setBook('CLUSDT', { bid: '70.00', ask: '70.02' });

    const { jobId } = await previewAndConfirm(
      h,
      openIntent({ quantity: ['3000', '3000'], orderType: 'limit', limitPrice: '69.00' }),
    );
    await h.ex.tick();
    const leadClientOrderId = h.ex.jobView(jobId).legs[0].operation?.clientOrderId;
    assert.ok(leadClientOrderId, `Unexpected job reason: ${h.ex.jobView(jobId).reason}`);

    // Partial fill 1000 (< 1200 exact reserveFor keep): holds back hedge without crashing on 1.2e21 step count
    h.binance.fillResting(leadClientOrderId, '1000');
    await h.ex.tick();
    assert.equal(h.bybit.calls.place, 0);
    assert.equal(h.ex.jobView(jobId).status, 'running');

    // Additional partial fill +1600 (cumulative 2600; 2600 - 1200 = 1400 >= 1200 reserve): dispatches incremental hedge
    h.binance.fillResting(leadClientOrderId, '1600');
    await h.ex.tick();
    assert.equal(h.bybit.calls.place, 1);

    // Final fill +400 settles lead and completes remaining reserved hedge
    h.binance.fillResting(leadClientOrderId, '400');
    await h.ex.tick();
    await h.ex.tick();
    assert.equal(h.ex.jobView(jobId).status, 'completed');
    assert.equal(h.bybit.position('BY2002', 'CLUSDT', 'short'), '3000');
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Defect #03: src/native-spread/timed.ts — timedVarBound fail-closed guard on threshold <= -100
// ---------------------------------------------------------------------------
test('Defect #03 [P0] src/native-spread/timed.ts: timedVarBound fails closed with 409 native_threshold when threshold <= -100', () => {
  for (const action of ['open', 'close'] as const) {
    assert.throws(
      () => timedVarBound(action, ['100', '100'], '-100', 15),
      isContractError('native_threshold', 409),
    );
    assert.throws(
      () => timedVarBound(action, ['100', '100'], '-150', 15),
      isContractError('native_threshold', 409),
    );
  }
  // Valid threshold still works
  assert.equal(timedVarBound('open', ['100', '101'], '0.5', 50), '100.497512437810945273');
});

// ---------------------------------------------------------------------------
// Defect #04: src/legs/executor.ts — confirmNotCreated & adoptStrategy post-await TOCTOU account-binding check
// ---------------------------------------------------------------------------
test('Defect #04 [P1] src/legs/executor.ts: confirmNotCreated and adoptStrategy reject with 409 binding_changed on in-flight account swap', async () => {
  const h = createHarness();
  try {
    bindAccounts(h.ex);
    h.bybit.inject({ operation: 'strategy-place', mode: 'lost-response', filled: '0' });
    const { jobId } = await previewAndConfirm(h, chaseIntent());
    await h.ex.tick();
    assert.equal(h.ex.jobView(jobId).status, 'attention');
    const [created] = h.bybit.strategiesOf('BY2002');
    assert.ok(created);

    // 1) adoptStrategy: simulate TOCTOU account-binding swap in accounts table while queryStrategy is in flight
    const setBybitBindingKey = (key: string) => {
      h.store.db.prepare("UPDATE accounts SET account_key = ? WHERE venue = 'bybit'").run(key);
    };
    const origQuery = h.bybit.queryStrategy.bind(h.bybit);
    let swapOnQuery = true;
    h.bybit.queryStrategy = async (...args) => {
      const res = await origQuery(...args);
      if (swapOnQuery) {
        swapOnQuery = false;
        setBybitBindingKey('bybit:BY9999');
      }
      return res;
    };
    await assert.rejects(
      h.ex.adoptStrategy({ jobId, requestId: randomUUID(), strategyId: created.strategyId }, SESSION),
      isContractError('binding_changed', 409),
    );
    assert.equal(h.ex.jobView(jobId).legs[0].operation?.state, 'unknown');

    // Restore BY2002 binding and clear strategies so confirmNotCreated pre-checks pass, then swap during readAccount
    setBybitBindingKey('bybit:BY2002');
    h.bybit.strategies.clear();
    h.advance(15_000);
    const origAccount = h.bybit.account.bind(h.bybit);
    let swapOnAccount = true;
    h.bybit.account = async (...args) => {
      const snap = await origAccount(...args);
      if (swapOnAccount) {
        swapOnAccount = false;
        setBybitBindingKey('bybit:BY8888');
      }
      return snap;
    };
    await assert.rejects(
      h.ex.confirmNotCreated({ jobId, requestId: randomUUID() }, SESSION),
      isContractError('binding_changed', 409),
    );
    assert.equal(h.ex.jobView(jobId).legs[0].operation?.state, 'unknown');
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Defect #05: src/hynix/market.ts — checkCrossRebalance enforces RULES_MAX_STALE_MS on cached contractSize
// ---------------------------------------------------------------------------
test('Defect #05 [P1] src/hynix/market.ts: checkCrossRebalance fails closed with 503 when cached contractSize rules exceed RULES_MAX_STALE_MS', async () => {
  const clock = { now: 1_800_000_000_000 };
  let failInstrument = false;
  const binanceConn = {
    venue: 'binance' as const,
    quote: async (symbol: string) => ({
      venue: 'binance' as const,
      symbol,
      bid: '100',
      ask: '100.1',
      sourceTime: clock.now,
      receivedAt: clock.now,
      connectionGeneration: 0,
      sequence: null,
      complete: true,
    }),
    account: async () => ({
      venue: 'binance' as const,
      accountId: 'BN-HY-1',
      receivedAt: clock.now,
      positionModes: { [HYNIX_ADR]: 'hedge' as const, [HYNIX_ORDINARY]: 'hedge' as const },
      positions: [{ symbol: HYNIX_ADR, side: 'long' as const, quantity: '2' }],
      openOrders: [],
    }),
    instrument: async (symbol: string) => {
      if (failInstrument) throw new Error('exchangeInfo timeout');
      return {
        venue: 'binance' as const,
        symbol,
        kind: 'linear-perpetual' as const,
        settleAsset: 'USDT' as const,
        contractSize: '1',
        tickSize: '0.01',
        quantityStep: '1',
        minQuantity: '1',
        maxQuantity: '10000',
        maxMarketQuantity: '5000',
        minNotional: '5',
        catalogVersion: 'v1',
      };
    },
  };
  const market = createHynixMarket({
    connectors: [binanceConn],
    accounts: [{ venue: 'binance', accountId: 'BN-HY-1', credentialVersion: 1, accountMode: 'unified', environment: 'mainnet' }],
    now: () => clock.now,
  });
  await market.refreshPositions();

  const freshPeer = [
    {
      venue: 'bybit' as const,
      ok: true,
      neverRead: false,
      reason: null,
      holdings: {
        [HYNIX_ADR]: { long: '0', short: '0' },
        [HYNIX_ORDINARY]: { long: '0', short: '0' },
      },
    },
  ];
  // Fresh rules: passes
  market.checkCrossRebalance('binance', [{ symbol: HYNIX_ADR, long: '2', short: '0' }], freshPeer);

  // Advance clock past RULES_MAX_STALE_MS with failing instrument refresh
  failInstrument = true;
  clock.now += RULES_MAX_STALE_MS + 5_000;
  await market.refreshPositions();

  assert.throws(
    () => market.checkCrossRebalance('binance', [{ symbol: HYNIX_ADR, long: '2', short: '0' }], freshPeer),
    (err: unknown) =>
      err instanceof ContractError
      && err.status === 503
      && err.code === 'rebalance_cross_unavailable'
      && /合约规则已过期/.test(err.message),
  );
});

// ---------------------------------------------------------------------------
// Defect #06: src/dual-leg/market-reader.ts — fast-clock pushed book clamps sourceAt so oldest() & newer REST fallback work
// ---------------------------------------------------------------------------
test('Defect #06 [P1] src/dual-leg/market-reader.ts: fast-clock pushed book clamps sourceAt to now() without rejecting strictly newer REST fallback', async () => {
  const clock = { now: 1_800_000_000_000 };
  let pushedBook: { bid: string; ask: string; at: number } | null = { bid: '70', ask: '70.05', at: clock.now + 800 };
  let restSourceTime = clock.now + 850;
  const conn = {
    venue: 'binance' as const,
    quote: async (symbol: string) => ({
      venue: 'binance' as const,
      symbol,
      bid: '70.1',
      ask: '70.15',
      sourceTime: restSourceTime,
      receivedAt: clock.now,
      connectionGeneration: 0,
      sequence: null,
      complete: true,
    }),
    account: async () => ({
      venue: 'binance' as const,
      accountId: '1',
      receivedAt: clock.now,
      positionModes: {},
      positions: [],
      openOrders: [],
    }),
  };
  const reader = createMarketReader({
    connectors: [conn],
    accounts: [],
    symbols: ['CLUSDT'],
    now: () => clock.now,
    pushed: () => pushedBook,
  });

  await reader.refreshQuotes();
  const s1 = reader.slot('binance', 'CLUSDT');
  assert.equal(s1.source, 'pushed');
  assert.equal(s1.receivedAt, clock.now + 800);
  assert.equal(s1.sourceAt, clock.now);
  assert.equal(reader.oldest(s1), clock.now);

  // Drop pushed feed; advance host clock +100ms (still < t0 + 800), REST returns strictly newer venue sourceTime = t0 + 850
  pushedBook = null;
  clock.now += 100;
  await reader.refreshQuotes();
  const s2 = reader.slot('binance', 'CLUSDT');
  assert.equal(s2.error, null);
  assert.equal(s2.source, 'rest');
  assert.equal(s2.bid, '70.1');

  // Failure path: REST returns an actually older sourceTime (t0 + 700 < t0 + 850) -> fails closed
  restSourceTime = clock.now - 100 + 700;
  clock.now += 50;
  await reader.refreshQuotes();
  assert.match(reader.slot('binance', 'CLUSDT').error ?? '', /更早的盘口/);
});

// ---------------------------------------------------------------------------
// Defect #07: src/dual-leg/native-portfolio.ts — equity-only rule isolation, split-row collision immunity, sync throw & unread positions
// ---------------------------------------------------------------------------
test('Defect #07 [P1] src/dual-leg/native-portfolio.ts: isolates equity-only ruleId, avoids split-leg key collision, and handles sync throw + unread positions', async () => {
  const accountsView: NativeAccountPortfolioView[] = [
    {
      venue: 'binance',
      accountId: '***1234',
      accountMode: 'unified',
      balance: { data: null, receivedAt: 1000, failedAt: null, error: null },
      positions: {
        receivedAt: 1000,
        failedAt: null,
        error: null,
        data: [
          // Crypto COINUSDT long split across 2 rows (e.g. cross + isolated or masked IDs)
          {
            symbol: 'COINUSDT', side: 'long', quantity: '10', entryPrice: '200', markPrice: '201',
            notional: '2010', unrealizedPnl: '10', quoteCurrency: 'USDT', marginMode: 'cross',
            contracts: '10', contractSize: '1', assetClass: 'crypto', tradableNative: true,
          },
          {
            symbol: 'COINUSDT', side: 'long', quantity: '5', entryPrice: '200', markPrice: '201',
            notional: '1005', unrealizedPnl: '5', quoteCurrency: 'USDT', marginMode: 'cross',
            contracts: '5', contractSize: '1', assetClass: 'crypto', tradableNative: true,
          },
        ],
      },
    },
    {
      venue: 'bybit',
      accountId: '***5678',
      accountMode: 'unified',
      balance: { data: null, receivedAt: 1000, failedAt: null, error: null },
      positions: {
        receivedAt: 1000,
        failedAt: null,
        error: null,
        data: [
          {
            symbol: 'COINUSDT', side: 'short', quantity: '4', entryPrice: '202', markPrice: '201',
            notional: '804', unrealizedPnl: '4', quoteCurrency: 'USDT', marginMode: 'cross',
            contracts: '4', contractSize: '1', assetClass: 'crypto', tradableNative: true,
          },
        ],
      },
    },
  ];
  const equityRule: NativeRuleSummary = {
    id: 'rule-eq-1',
    phase: 'holding',
    ticket: { symbol: 'COINUSDT', longVenue: 'binance', shortVenue: 'hl-xyz' },
  };
  const view = summarizeNativePortfolio(accountsView, [equityRule], ['binance', 'bybit'], 1000, 5000, 1000);
  // Crypto legs on binance MUST NOT be stamped with equity-only hl-xyz ruleId!
  assert.equal(view.legs.every(l => l.ruleId === null), true);
  // First 10-qty long leg matched 4 against bybit short => remaining unmatched on that specific leg is 6 (NOT overwritten by the second 5-qty row!)
  assert.equal(view.pairs.length, 1);
  assert.equal(view.pairs[0]!.matchedQuantity, '4');
  assert.equal(view.pairs[0]!.long.unmatchedQuantity, '6');
  assert.equal(view.pairs[0]!.netQuantity, '6');

  const rhStock: NativeRuleSummary = { ...equityRule, ticket: { ...equityRule.ticket, shortVenue: 'rh-lighter' } };
  const sameTicker = summarizeNativePortfolio(accountsView, [rhStock], ['binance', 'bybit', 'rh-lighter']);
  assert.ok(sameTicker.legs.every(leg => leg.ruleId === null), 'COIN 股票规则不能占用同名币');
  const { nativeManualKey } = await import('../src/dual-leg/native-portfolio.ts');
  const btc = (idx: number, venue: NativeAccountPortfolioView['venue']): NativeAccountPortfolioView => {
    const account = accountsView[idx]!;
    return { ...account, venue, positions: { ...account.positions, data: [
      { ...account.positions.data![0]!, quantity: '0.01', symbol: 'BTCUSDT' },
    ] } };
  };
  for (const longVenue of ['gate', 'rh-lighter'] as const) {
    const shortVenue = longVenue === 'gate' ? 'rh-lighter' : 'gate';
    const rule: NativeRuleSummary = { ...equityRule, ticket: { symbol: 'BTCUSDT', longVenue, shortVenue } };
    const both = [btc(0, longVenue), btc(1, shortVenue)];
    const venues = [longVenue, shortVenue, 'bybit'] as const;
    const paired = summarizeNativePortfolio(both, [rule], venues);
    assert.equal(paired.pairs[0]!.ruleId, rule.id);
    const idx = longVenue === 'gate' ? 1 : 0;
    const residual = [both[idx]!];
    const degraded = { ...both[idx]!, positions: { ...both[idx]!.positions, data: [
      { ...both[idx]!.positions.data![0]!, venueSymbol: 'BTC', canonicalBase: 'BTC', assetClass: 'other' as const, tradableNative: false },
    ] } };
    const missingCatalog = summarizeNativePortfolio([degraded], [rule], venues).unmatched[0]!;
    const oldMark = new Map([[nativeManualKey(missingCatalog), missingCatalog.quantity]]);
    const guarded = summarizeNativePortfolio([degraded], [rule], venues, 1000, 5000, 1000, oldMark);
    assert.equal(guarded.summary.complete, true);
    assert.equal(guarded.summary.unmatchedCount, 1);
    assert.equal(guarded.unmatched[0]!.ruleId, rule.id);
    assert.equal(guarded.unmatched[0]!.manual, false);
    assert.equal(guarded.unmatched[0]!.tradableNative, false);
    assert.equal(summarizeNativePortfolio([degraded], [], venues, 1000, 5000, 1000, oldMark).unmatched[0]!.manual, true);
    const leg = summarizeNativePortfolio(residual, [rule], venues).unmatched[0]!;
    assert.equal(leg.ruleId, rule.id);
    const marks = new Map([[nativeManualKey(leg), leg.quantity]]);
    const marked = summarizeNativePortfolio(residual, [rule], venues, 1000, 5000, 1000, marks);
    assert.equal(marked.unmatched[0]!.manual, false);
    assert.equal(marked.summary.unmatchedCount, 1);
    assert.equal(summarizeNativePortfolio([...residual, btc(1 - idx, 'bybit')], [rule], venues).pairs.length, 0);
  }

  // Also test createNativePortfolio synchronous throw in accountBalance + unread positions slot completion
  const bindings: AccountBinding[] = [{ venue: 'binance', accountId: 'BN-1', credentialVersion: 1, accountMode: 'unified', environment: 'mainnet' }];
  let throwSync = true;
  const conn = {
    venue: 'binance' as const,
    accountBalance: () => {
      if (throwSync) throw new Error('sync balance explosion');
      return Promise.resolve({
        venue: 'binance' as const,
        accountId: 'BN-1',
        receivedAt: 2000,
        currency: 'USDT',
        equity: '100',
        available: '100',
        walletBalance: '100',
        unrealizedPnl: '0',
        initialMargin: '0',
        maintMargin: '0',
      });
    },
    nativePositions: async () => ({
      venue: 'binance' as const,
      accountId: 'BN-1',
      receivedAt: 2000,
      positions: [],
    }),
  } as unknown as VenueConnector;

  const portfolio = createNativePortfolio({ connectors: [conn], accounts: () => bindings, now: () => 2000 });
  try {
    await portfolio.refresh();
    const snap1 = portfolio.view([], ['binance']);
    assert.match(snap1.accounts[0]!.balance.error ?? '', /sync balance explosion/);
    assert.deepEqual(snap1.accounts[0]!.positions.data, []);
    throwSync = false;
    await portfolio.refresh({ minIntervalMs: 0 });
    assert.equal(portfolio.view([], ['binance']).accounts[0]!.balance.error, null);
  } finally {
    portfolio.close();
  }
});

// ---------------------------------------------------------------------------
// Defect #08: src/native-spread/details.ts — empty/crossed REST L2 cannot spoof freshness over stale monitor quote
// ---------------------------------------------------------------------------
test('Defect #08 [P1] src/native-spread/details.ts: crossed REST L2 clears quoteSource/quoteTime so stale monitor fallback marks quoteStale=true', async () => {
  const now = 1_800_000_000_000;
  const staleMonitor: PerpetualQuoteSnapshot = {
    exchange: 'binance',
    symbol: 'BTCUSDT',
    base: 'BTC',
    quoteCurrency: 'USDT',
    bid: 64900,
    ask: 64910,
    mark: 64905,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    nextFundingAt: now + 3_600_000,
    receivedAt: now - 90_000, // 90s old > 30s CEX_STALE_MS!
    bidAskAt: now - 90_000,
  };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const details = createNativeSpreadDetails({
    now: () => now,
    connectors: [],
    accounts: () => [],
    perpetualQuotes: () => [staleMonitor],
    variationalSession: { tradingCredentials: () => null },
    variationalFetch: async () => json({}),
    fetchImpl: async url => {
      const u = new URL(String(url));
      if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
        // Fresh timestamp E: now - 100, but crossed/empty L2 book!
        return json({ E: now - 100, bids: [['65010', '1']], asks: [['65000', '1']] });
      }
      if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
        return json({ symbol: 'BTCUSDT', markPrice: '64905', indexPrice: '64905', lastFundingRate: '0.0001', nextFundingTime: now + 3_600_000 });
      }
      if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') {
        return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 8 }]);
      }
      if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/orderbook') {
        // Future-skewed timestamp ts: now + 20_000 (> now + 5000) -> must also mark quoteStale = true!
        return json({ retCode: 0, result: { s: 'BTCUSDT', ts: now + 20_000, b: [['64900', '2']], a: [['64910', '2']] } });
      }
      if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/tickers') {
        return json({ retCode: 0, result: { list: [{ symbol: 'BTCUSDT', markPrice: '64905', indexPrice: '64905', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(now + 3_600_000) }] } });
      }
      if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/instruments-info') {
        return json({ retCode: 0, result: { list: [{ symbol: 'BTCUSDT', lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxMktOrderQty: '100', maxOrderQty: '1000', minNotionalValue: '5' }, priceFilter: { tickSize: '0.1' }, leverageFilter: { maxLeverage: '100' }, fundingInterval: 480 }] } });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const view = await details({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' });
  assert.equal(view.long.quoteSource, '监控实时流');
  assert.equal(view.long.quoteStale, true);
  assert.equal(view.short.quoteStale, true);
});

// ---------------------------------------------------------------------------
// Defect #09: src/native-spread/funding.ts — monitorFunding continues past stale/future rows and prefers exact symbol
// ---------------------------------------------------------------------------
test('Defect #09 [P1] src/native-spread/funding.ts: monitorFunding skips stale and future-skewed rows and prefers exact venueSymbol', async () => {
  const now = 1_800_000_000_000;
  const quotes: PerpetualQuoteSnapshot[] = [
    // 1st row: stale base match (previously caused early `return null`, aborting scan!)
    {
      exchange: 'binance', symbol: 'ETHPERP_OLD', base: 'ETH', quoteCurrency: 'USDT',
      bid: 3000, ask: 3001, mark: 3000.5, fundingRate: 0.0009, fundingIntervalHours: 8,
      nextFundingAt: now + 3_600_000, receivedAt: now - 300_000, fundingAt: now - 300_000,
    },
    // 2nd row: future clock skew (> now + 5000) -> must be skipped
    {
      exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT',
      bid: 3000, ask: 3001, mark: 3000.5, fundingRate: 0.0099, fundingIntervalHours: 8,
      nextFundingAt: now + 3_600_000, receivedAt: now + 20_000, fundingAt: now + 20_000,
    },
    // 3rd row: fresh base fallback
    {
      exchange: 'binance', symbol: 'ETH_ALT_USDT', base: 'ETH', quoteCurrency: 'USDT',
      bid: 3000, ask: 3001, mark: 3000.5, fundingRate: 0.0002, fundingIntervalHours: 8,
      nextFundingAt: now + 3_600_000, receivedAt: now - 1_000, fundingAt: now - 1_000,
    },
    // 4th row: fresh exact venueSymbol ('ETHUSDT') -> must win over fallback!
    {
      exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT',
      bid: 3000, ask: 3001, mark: 3000.5, fundingRate: 0.0005, fundingIntervalHours: 8,
      nextFundingAt: now + 3_600_000, receivedAt: now - 500, fundingAt: now - 500,
    },
  ];
  let restCalls = 0;
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
  const readFunding = createNativeSpreadFunding({
    now: () => now,
    perpetualQuotes: () => quotes,
    variationalFetch: async () => json({}),
    fetchImpl: async url => {
      const u = new URL(String(url));
      if (u.hostname === 'fapi.binance.com') restCalls++;
      return json({ retCode: 0, result: { list: [{ symbol: 'ETHUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(now + 3_600_000) }] } });
    },
  });
  const res = await readFunding({ pairs: 'ETHUSDT:binance:bybit' });
  assert.equal(restCalls, 0);
  assert.equal(res.pairs[0]!.long.source, 'monitor');
  assert.ok(Math.abs((res.pairs[0]!.long.rate8h ?? 0) - 0.0005) < 1e-12);
});

// ---------------------------------------------------------------------------
// Defect #10: src/oil/module-http.ts & src/oil/pnl.ts — invalid range query validation & zero-account SQL safety
// ---------------------------------------------------------------------------
test('Defect #10 [P1] src/oil/module-http.ts & src/oil/pnl.ts: rejects invalid range params with 400 and handles zero-account SQLite reads cleanly', () => {
  let called = false;
  const http = oilHttp({
    market: () => ({}),
    state: () => ({}),
    pnl: () => {
      called = true;
      return { ok: true };
    },
  });
  const pnlRoute = http.routes.find(r => r.path === '/api/oil/pnl')!;
  for (const bad of ['invalid', '__proto__', '24h', '1y', '']) {
    const reply = pnlRoute.handle(makeModuleRequest({ method: 'GET', url: `http://localhost/api/oil/pnl?range=${encodeURIComponent(bad)}` }));
    assert.deepEqual(reply, { status: 400, body: { code: 'invalid_query', message: '区间或页码无效' } });
  }
  assert.equal(called, false);

  const dir = mkdtempSync(join(tmpdir(), 'audit-oil-zero-'));
  const pnl = createOilPnl({ file: join(dir, 'pnl.sqlite'), accounts: [], connectors: [] });
  try {
    const emptyView = pnl.read({ range: '7d', page: 0 }) as { entries: { rows: unknown[] }; accounts: unknown[] };
    assert.deepEqual(emptyView.entries.rows, []);
    assert.deepEqual(emptyView.accounts, []);
    assert.throws(() => pnl.read({ range: 'invalid' as never }), RangeError);
  } finally {
    pnl.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Defect #11: src/oil/module-http.ts, src/hynix/module-http.ts, src/native-spread/module-http.ts — session auth on POST routes
// ---------------------------------------------------------------------------
test('Defect #11 [P1] oil/hynix/native-spread module-http: write POST routes reject read-token requests with 401 session', async () => {
  const oil = oilHttp({
    market: () => ({}),
    state: () => ({}),
    rules: { view: () => ({}), create: () => ({}), update: () => ({}), act: () => ({}) },
  });
  const oilCreate = oil.routes.find(r => r.method === 'POST' && r.path === '/api/oil/rules')!;
  await assert.rejects(
    async () => await oilCreate.handle(makeModuleRequest({ access: 'read-token', url: 'http://localhost/api/oil/rules' })),
    isContractError('session', 401),
  );

  const hynix = hynixHttp({ market: () => ({}), state: () => ({}), saveBalanceSettings: () => ({}) });
  const hynixSave = hynix.routes.find(r => r.method === 'POST' && r.path === '/api/hynix/balance/settings')!;
  await assert.rejects(
    async () => await hynixSave.handle(makeModuleRequest({ access: 'read-token', url: 'http://localhost/api/hynix/balance/settings' })),
    isContractError('session', 401),
  );

  const execStub: NativeSpreadHttpExecution = {
    nativeConfigured: () => true,
    nativeRequestStatus: () => ({}),
    nativeState: () => ({}),
    refreshNativePortfolio: async () => ({}),
    markNativeManual: () => ({}),
    nativePreview: async () => ({}),
    startNative: () => ({}),
    pauseNative: () => ({}),
    previewNativeControl: () => ({}),
    confirmNativeControl: () => ({}),
    stopNative: () => ({}),
  };
  const ns = nativeSpreadHttp(execStub, {
    varSession: { view: () => ({}), update: async () => ({}), refreshNow: async () => ({}), remove: async () => ({}) },
  });
  for (const path of [
    '/api/native-spread/var-session',
    '/api/native-spread/var-session/refresh',
    '/api/native-spread/var-session/remove',
    '/api/native-spread/refresh',
    '/api/native-spread/pause',
    '/api/native-spread/rule-preview',
    '/api/native-spread/rule-control',
  ]) {
    const route = ns.routes.find(r => r.method === 'POST' && r.path === path)!;
    await assert.rejects(
      async () => await route.handle(makeModuleRequest({ access: 'read-token', url: `http://localhost${path}` })),
      isContractError('session', 401),
    );
  }
});

// ---------------------------------------------------------------------------
// Defect #12: src/aster/trading.ts — contradictory open-order fill validation, >18-digit step ShapeError, exchangeInfo singleflight
// ---------------------------------------------------------------------------
test('Defect #12 [P1] src/aster/trading.ts: rejects contradictory open-order fills, wraps >18-decimal step errors, and coalesces exchangeInfo', async () => {
  const fake = new FakeAster();
  const clock = { now: ASTER_NOW };
  let micros = BigInt(ASTER_NOW) * 1000n;
  const budget = new RequestBudget({ limitPerMinute: 600, now: () => clock.now });
  const client = new AsterClient({ budget, fetchImpl: fake.fetch, microseconds: () => ++micros, timeoutMs: 1_000 });
  const trading = new AsterTradingConnector({
    client,
    credentials: id => CREDENTIALS.get(id)!,
    now: () => clock.now,
  });
  const sig = () => new AbortController().signal;

  // 1) executedQty > origQty -> read-failed VenueError
  fake.script('GET /fapi/v3/openOrders', () =>
    asterJson([{ symbol: 'BTCUSDT', clientOrderId: 'c1', orderId: 1, side: 'BUY', positionSide: 'BOTH', price: '100', origQty: '1', executedQty: '1.5', status: 'PARTIALLY_FILLED' }]),
  );
  await assert.rejects(
    trading.allOpenOrdersDetailed(LONG.user, { signal: sig() }),
    (e: unknown) => e instanceof VenueError && e.kind === 'read-failed' && /超过委托数量/.test(e.message),
  );

  // 2) status NEW with executedQty > 0 -> read-failed VenueError
  fake.script('GET /fapi/v3/openOrders', () =>
    asterJson([{ symbol: 'BTCUSDT', clientOrderId: 'c2', orderId: 2, side: 'BUY', positionSide: 'BOTH', price: '100', origQty: '1', executedQty: '0.1', status: 'NEW' }]),
  );
  await assert.rejects(
    trading.allOpenOrdersDetailed(LONG.user, { signal: sig() }),
    (e: unknown) => e instanceof VenueError && e.kind === 'read-failed' && /未成交挂单不应包含成交数量/.test(e.message),
  );

  // 3) >18 fractional digits in LOT_SIZE stepSize -> wrapped as VenueError('read-failed'), NOT raw RangeError!
  fake.script('GET /fapi/v3/exchangeInfo', () =>
    asterJson({
      symbols: [{
        symbol: 'FINEUSDT',
        status: 'TRADING',
        contractType: 'PERPETUAL',
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        orderTypes: ['LIMIT'],
        timeInForce: ['GTX'],
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0.01', minPrice: '0.01', maxPrice: '100000' },
          { filterType: 'LOT_SIZE', stepSize: '0.0000000000000000001', minQty: '0.0000000000000000001', maxQty: '100' },
        ],
      }],
    }),
  );
  await assert.rejects(
    trading.limitRule('FINEUSDT', { signal: sig() }),
    (e: unknown) => e instanceof VenueError && e.kind === 'read-failed',
  );

  // 4) Singleflight coalescing on concurrent limitRule calls after TTL expiry
  clock.now += 10 * 60_000;
  const beforeInfo = fake.count('/fapi/v3/exchangeInfo');
  const [r1, r2, r3] = await Promise.all([
    trading.limitRule('BTCUSDT', { signal: sig() }),
    trading.limitRule('BTCUSDT', { signal: sig() }),
    trading.limitRule('BTCUSDT', { signal: sig() }),
  ]);
  assert.equal(r1.tickSize, r2.tickSize);
  assert.equal(r2.quantityStep, r3.quantityStep);
  assert.equal(fake.count('/fapi/v3/exchangeInfo') - beforeInfo, 1);
});

// ---------------------------------------------------------------------------
// Defect #13: src/crossex/books.ts — prune() preserves withdrawn revocation timestamp across SSE disconnect & re-subscribe
// ---------------------------------------------------------------------------
test('Defect #13 [P1] src/crossex/books.ts: prune() preserves withdrawn revocation timestamp across SSE disconnect and re-subscribe', async t => {
  const baseAt = 1797525552423;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: baseAt });
  class MockSocket {
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (ev: { data: string }) => void;
    url: string;
    closed = false;
    constructor(url: string) {
      this.url = url;
      queueMicrotask(() => this.onopen?.());
    }
    send() {}
    close() { this.closed = true; }
    push(data: string) { this.onmessage?.({ data }); }
  }
  class SsePage implements ModuleSse {
    ctrl = new AbortController();
    signal = this.ctrl.signal;
    closed = false;
    needsDrain = false;
    pendingBytes = 0;
    frames: BookFrame[] = [];
    write(raw: string) { this.frames.push(JSON.parse(raw.slice(6)) as BookFrame); return true; }
    end() { this.closed = true; }
    destroy() { this.closed = true; }
  }

  const sockets: MockSocket[] = [];
  const stream = createBookStream(
    url => {
      const s = new MockSocket(url);
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    async () => Response.json({ name: 'KORU_USDT', type: 'direct', status: 'trading', in_delisting: false, enable_decimal: false, quanto_multiplier: '0.1' }),
  );
  t.after(() => stream.stop());

  const page1 = new SsePage();
  stream.start('BINANCE', page1);
  t.mock.timers.tick(200);
  await setImmediate();

  const bn1 = sockets.findLast(s => s.url.includes('koruusdt@depth20@100ms'))!;
  // Push valid frame at baseAt
  bn1.push(JSON.stringify({
    stream: 'koruusdt@depth20@100ms',
    data: { e: 'depthUpdate', T: baseAt, E: baseAt, s: 'KORUUSDT', st: 1, u: 10, b: [['6.71', '100']], a: [['6.73', '100']] },
  }));
  // Push crossed invalid frame at baseAt + 400 -> revokes book (withdrawn.hedge = baseAt + 400)
  t.mock.timers.tick(400);
  bn1.push(JSON.stringify({
    stream: 'koruusdt@depth20@100ms',
    data: { e: 'depthUpdate', T: baseAt + 400, E: baseAt + 400, s: 'KORUUSDT', st: 1, u: 11, b: [['6.75', '100']], a: [['6.73', '100']] },
  }));
  t.mock.timers.tick(200);
  const revokedAt = page1.frames.at(-1)!.withdrawn.hedge;
  assert.ok(revokedAt >= baseAt + 400);

  // Abort last SSE page -> prune() closes sockets and deletes Feed instance
  page1.ctrl.abort();
  assert.equal(bn1.closed, true);

  // Re-subscribe new SSE page -> freshly created Feed MUST inherit withdrawn >= revokedAt (not reset to 0!)
  t.mock.timers.tick(100);
  const page2 = new SsePage();
  stream.start('BINANCE', page2);
  assert.equal(page2.frames.at(-1)!.withdrawn.hedge, revokedAt);
  page2.ctrl.abort();
});

// ---------------------------------------------------------------------------
// Defect #14: src/crossex/maker-market.ts — backward clock jump / future-skewed depth.at fails closed in snapshot() and guard()
// ---------------------------------------------------------------------------
test('Defect #14 [P1] src/crossex/maker-market.ts: backward clock jump invalidates future-skewed WS depth in snapshot() and guard()', async t => {
  let clock = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => clock);

  let wsHandler: ((ev: { data: string }) => void) | undefined;
  const prices = executionPrices(url => {
    const sock = {
      url,
      onopen: undefined as (() => void) | undefined,
      onmessage: undefined as ((ev: { data: string }) => void) | undefined,
      onclose: undefined as (() => void) | undefined,
      onerror: undefined as (() => void) | undefined,
      send() {},
      close() {},
    };
    queueMicrotask(() => {
      wsHandler = sock.onmessage;
      sock.onopen?.();
    });
    return sock as unknown as WebSocket;
  });
  t.after(() => prices.close());
  await setImmediate();

  const plan: Plan = {
    action: 'open', short: 'BINANCE', qty: '100', slice: '100', intervalSec: 60,
    slippageBps: '10', spreadBps: '0', feeBps: '5', capital: '50000', dividend: '0',
    gateLeverage: '20', shortLeverage: '20',
  };
  const baseMarket: Market = {
    gate: { ...cxQuote('GATE', 'GATE_FUTURE_KORU_USDT', '10', clock), bookSpec: { at: clock, value: '1' } },
    short: cxQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '10.02', clock),
  };
  await prices.read({ read: async () => baseMarket }, plan, true);

  for (const sym of ['GATE_FUTURE_KORU_USDT', 'BINANCE_FUTURE_KORU_USDT']) {
    wsHandler?.({ data: JSON.stringify({ channel: 'mark_price', event: 'update', time_ms: clock, result: { s: sym, mp: '10.01' } }) });
    wsHandler?.({ data: JSON.stringify({ channel: 'order_book_20', event: 'update', result: { s: sym, ts: clock, b: [['10', '500']], a: [['10.02', '500']] } }) });
  }
  const snapOk = prices.snapshot(plan);
  assert.ok(snapOk);
  prices.guard(snapOk.gate, snapOk.short);

  // Step host clock backward by 3,000ms so cached depth.at is now + 3,000ms (> now + 1000ms skew limit)
  clock -= 3_000;
  assert.equal(prices.snapshot(plan), undefined);
  assert.throws(() => prices.guard(snapOk.gate), /CrossEx 执行盘口已变化/);
});

// ---------------------------------------------------------------------------
// Defect #15: src/crossex/service.ts — auto-rebalance refuses cached account snapshot with openOrders or future skew
// ---------------------------------------------------------------------------
test('Defect #15 [P1] src/crossex/service.ts: auto-rebalance bypasses cached account snapshot when openOrders exist and re-reads live account', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-cx-svc-'));
  let svcClock = Date.parse('2026-07-01T19:20:00Z'); // Before NYSE close window (close is 20:00Z)
  let accountReads = 0;
  let returnOpenOrderInState = false;
  const ewyPair: PairConfig = {
    id: 'gate-bybit-ewy',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'SHORT' },
    ratioMode: 'notional',
    ratio: '3',
  };

  const svc = openCrossEx({
    dir,
    assertWriter: () => {},
    now: () => svcClock,
    pause: async (ms: number) => { svcClock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() {
        return {
          gate: cxQuote('GATE', 'GATE_FUTURE_KORU_USDT', '100', svcClock),
          short: cxQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock),
        };
      },
      async readPair() {
        return {
          gate: cxQuote('GATE', 'GATE_FUTURE_KORU_USDT', '100', svcClock),
          short: cxQuote('BYBIT', 'BYBIT_FUTURE_EWY_USDC', '50', svcClock),
        };
      },
    },
    clientFactory: () => ({
      async account() {
        accountReads++;
        const hasOpen = returnOpenOrderInState;
        return cxAccount(svcClock, {
          openOrders: hasOpen
            ? [{
                id: 'ext-open-1', venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY',
                qty: '10', filled: '0', price: '95', average: null, reduceOnly: false,
                status: 'OPEN', terminal: false, at: svcClock, text: 'manual',
              }]
            : [],
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('must not place when flat/openOrders'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => {
    svc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const initState = await svc.state('BINANCE');
  await svc.command(
    'setup',
    { confirm: true, requestId: 'setup-15', bindingVersion: initState.bindingVersion, credentials: { key: 'k-0123456789', secret: 's-0123456789' } },
    'tester',
  );
  // Enable auto-rebalance in 'close' mode while openOrders is still empty and outside close window
  await svc.command(
    'rebalance-config',
    {
      confirm: true,
      requestId: 'reb-cfg-15',
      activePair: ewyPair,
      config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'close' },
    },
    'tester',
  );

  // Move into NYSE close window (19:50:00Z, 10 min before 20:00Z close) and populate latestAccountCache with openOrders.length === 1
  svcClock = Date.parse('2026-07-01T19:50:00Z');
  returnOpenOrderInState = true;
  await svc.state('BINANCE', undefined, { pair: ewyPair });
  const readsAfterState = accountReads;

  // Deterministic scheduler tick -> MUST NOT reuse latestAccountCache with openOrders.length > 0; must call client().account() fresh!
  await svc.tick();
  assert.ok(accountReads > readsAfterState, `Expected fresh account() read instead of reusing open-order cache (${accountReads} vs ${readsAfterState})`);
  returnOpenOrderInState = false;
});

// ---------------------------------------------------------------------------
// Defect #16: src/crossex/pair-pricing.ts — multi-batch close remainingB & ratioMode==='qty' non-USDT open preview without FX
// ---------------------------------------------------------------------------
test('Defect #16 [P1] src/crossex/pair-pricing.ts: multi-batch close zeroes post-close short notional and qty-mode USDC preview retains quantity but blocks opening without FX', () => {
  const now = 1_800_000_000_000;
  const pair: PairConfig = {
    id: 'bybit-lighter-btc',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'LONG' },
    legB: { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_BTC_USDC', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const mkt: Market = {
    gate: cxQuote('BYBIT', 'BYBIT_FUTURE_BTC_USDC', '100', now),
    short: { ...cxQuote('LIGHTER', 'LIGHTER_FUTURE_BTC_USDC', '100', now), bookSpec: {
      at: now, native: 'BTC:1', value: '1',
      lighter: { minQuote: '10', maxQuote: '100000', maxBase: '1000', maxPrice: '100000', reduceOnly: false },
    } },
  };

  // 1) Multi-batch close (qty=100, slice=25 => 4 batches): post-close remaining on BOTH legs must be 0 notional!
  const closePlan: Plan = {
    action: 'close', mode: 'maker', short: 'BINANCE', pair, qty: '100', slice: '25', intervalSec: 30,
    slippageBps: '10', spreadBps: '-10', feeBps: '5', capital: '50000', dividend: '0',
    gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
  };
  const closePricing = computePairPricing(
    mkt,
    closePlan,
    cxAccount(now, { assetPrices: {} }),
    { BYBIT_FUTURE_BTC_USDC: '100', LIGHTER_FUTURE_BTC_USDC: '-100' },
    now,
  );
  assert.deepEqual(closePricing.errors, []);
  assert.equal(closePricing.batches, 4);
  assert.equal(closePricing.nextB, '25');
  assert.equal(closePricing.gate?.notional, '0.00000000');
  assert.equal(closePricing.short?.notional, '0.00000000');

  // 2) ratioMode === 'qty' same-USDC open preview when account has empty assetPrices (no USDC FX yet)
  const openPlan: Plan = { ...closePlan, action: 'open', qty: '10', slice: '10' };
  const openNoFx = computePairPricing(mkt, openPlan, cxAccount(now, { assetPrices: {} }), {}, now);
  assert.ok(openNoFx.errors.some(e => e.includes('缺少 USDC 折 USD 实时估值')));
  assert.equal(openNoFx.nextB, '10');
});

// ---------------------------------------------------------------------------
// Defect #17: src/crossex/generic-exec.ts — zero-fill terminal hedge does not increment job.batches
// ---------------------------------------------------------------------------
test('Defect #17 [P1] src/crossex/generic-exec.ts: applyGenericTerminal does not increment job.batches when hedge settles with zero fill', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-cx-gen17-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  let clock = 1_800_000_000_000;
  const pair: PairConfig = {
    id: 'gate-bn-koru',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const plan: Plan = {
    mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE', pair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20',
    capital: '50000', gateLeverage: '20', shortLeverage: '20', legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
  };
  const zeroHedgeIntent: Intent = {
    venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL', qty: '10', price: '10',
    reduceOnly: false, orderType: 'LIMIT', tif: 'IOC',
    text: 'cx-i-11111111-1111-4111-8111-111111111111',
  };
  const zeroHedgeOrder: Order = {
    ...zeroHedgeIntent,
    id: 'zh-1', at: clock, terminal: true, filled: '0', average: null, status: 'EXPIRED',
  };
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    s.owned = { GATE: '10', BINANCE: '0', OKX: '0' };
    s.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '10', BINANCE_FUTURE_KORU_USDT: '0' };
    s.inBatch = true;
    s.pendingId = 'zh-1';
    s.job = {
      id: 'job-zh-1', plan, status: 'review', message: '', done: '10', batches: 0,
      nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: zeroHedgeIntent, lastOrders: [],
    };
  });

  await reconcileGenericPending({
    book,
    market: { async read() { throw new Error('unused'); } },
    client: (): CrossExClient => ({
      async account() {
        return cxAccount(clock, {
          positions: { GATE: '10', BINANCE: '0', OKX: '0' },
          positionsBySymbol: { GATE_FUTURE_KORU_USDT: '10', BINANCE_FUTURE_KORU_USDT: '0' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no resend'); },
      async lookup() { return zeroHedgeOrder; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book),
    cancelMaker: async () => {},
  });

  assert.equal(book.state.job?.batches, 0);
  assert.equal(book.state.job?.status, 'review');
});

// ---------------------------------------------------------------------------
// Defect #18: src/crossex/history.ts — linkedPair pairs non-Gate cx-* & Gate-short cx-* batches
// ---------------------------------------------------------------------------
test('Defect #18 [P1] src/crossex/history.ts: linkedPair pairs non-Gate cx-* (BINANCE+BYBIT) and Gate-short cx-* batches cleanly', () => {
  const t0 = 1_800_000_000_000;
  const id1 = 'aaaaaaaa-1111-4111-8111-111111111111';
  const id2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  const orders: Order[] = [
    // Batch 1: Non-Gate cx-* open batch (BINANCE long maker + BYBIT short IOC hedge)
    {
      id: 'b1-m', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'BUY',
      qty: '2', filled: '2', price: '65000', average: '65000', reduceOnly: false,
      orderType: 'LIMIT', tif: 'POC', status: 'FILLED', terminal: true, at: t0,
      text: `cx-m-${id1}`,
    },
    {
      id: 'b1-h', venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'SELL',
      qty: '2', filled: '2', price: '65050', average: '65050', reduceOnly: false,
      orderType: 'LIMIT', tif: 'IOC', status: 'FILLED', terminal: true, at: t0 + 50,
      text: `cx-i-${id1}-0123456789abcdef`,
    },
    // Batch 2: Gate-short cx-* open batch (GATE short maker SELL + BINANCE long IOC hedge BUY)
    {
      id: 'b2-m', venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'SELL',
      qty: '3', filled: '3', price: '65100', average: '65100', reduceOnly: false,
      orderType: 'LIMIT', tif: 'POC', status: 'FILLED', terminal: true, at: t0 + 1_000,
      text: `cx-m-${id2}`,
    },
    {
      id: 'b2-h', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'BUY',
      qty: '3', filled: '3', price: '65020', average: '65020', reduceOnly: false,
      orderType: 'LIMIT', tif: 'IOC', status: 'FILLED', terminal: true, at: t0 + 1_060,
      text: `cx-i-${id2}-fedcba9876543210`,
    },
  ];

  const analysis = analyzeCrossExHistory(orders, []);
  assert.equal(analysis.unmatched.length, 0);
  assert.equal(analysis.pairs.length, 2);

  const byOrder = new Map(analysis.pairs.map(p => [p.gate.orderId, p]));
  const nonGatePair = byOrder.get('b1-m')!;
  assert.equal(nonGatePair.gate.venue, 'BINANCE');
  assert.equal(nonGatePair.short.venue, 'BYBIT');
  assert.equal(nonGatePair.mode, 'maker');

  const gateShortPair = byOrder.get('b2-h')!;
  assert.equal(gateShortPair.gate.venue, 'BINANCE');
  assert.equal(gateShortPair.short.venue, 'GATE');
  assert.equal(analysis.summary.pairedBase, 'BTC');
  assert.equal(analysis.summary.pairedQty, '5');
  const mixed = analyzeCrossExHistory(orders.map((order, i) => i < 2 ? order
    : { ...order, symbol: order.symbol!.replace('BTC_USDT', 'ETH_USDC') }), []);
  assert.equal(mixed.summary.pairedCount, 2);
  assert.equal(mixed.summary.pairedQty, null);
  assert.equal(mixed.summary.totalSpreadLoss, null);
  assert.equal(mixed.pairs.find(p => p.baseCoin === 'ETH')?.quoteCoin, 'USDC');
});

// ---------------------------------------------------------------------------
// Defect #19: src/crossex/rebalance.ts — USDC quoteCoin FX resolution and fail-closed null guard (no null! crash)
// ---------------------------------------------------------------------------
test('Defect #19 [P1] src/crossex/rebalance.ts: repairMetrics and addRisk resolve quoteCoin dynamically and fail closed when FX is missing', () => {
  const now = Date.parse('2026-07-01T18:00:00Z');
  // 1) USDC-quoted leg (HYPERLIQUID_FUTURE_EWY_USDC) when USDC FX is missing from assetPrices:
  // fails closed cleanly with ready=false instead of crashing or silently substituting USDT=1!
  const usdcPair: PairConfig = {
    id: 'bn-hl-ewy',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  };
  const usdcMkt: Market = {
    gate: cxQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
    short: { ...cxQuote('HYPERLIQUID', 'HYPERLIQUID_FUTURE_EWY_USDC', '50', now, cxRule({ hlMaxNotional: '5000000' })),
      bookSpec: { native: 'EWY', at: now, value: '1', step: '0.1', tick: '0.01' } },
  };
  const missingFx = computeRebalanceMetrics({
    pair: usdcPair,
    owned: { GATE: '0', BINANCE: '-10', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', HYPERLIQUID_FUTURE_EWY_USDC: '25' },
    account: cxAccount(now, {
      assetPrices: { USDT: '1' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', HYPERLIQUID_FUTURE_EWY_USDC: '25' },
      leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', HYPERLIQUID_FUTURE_EWY_USDC: '20' },
    }),
    market: usdcMkt,
    config: { ...DEFAULT_REBALANCE_CONFIG, indexTarget: false },
    now,
  });
  assert.equal(missingFx.ready, false);
  assert.match(missingFx.blockedReason ?? '', /USDC/);

  // 2) USDC-quoted pair (HYPERLIQUID_FUTURE_EWY_USDC) with distinct USDC FX (0.80 vs USDT 1.00):
  // KORU short = 10 * 100 * 1.0 = $1,000 -> target EWY long = 3 * $1,000 = $3,000;
  // Held EWY = 25 * 50 * 0.80 = $1,000 -> delta = $2,000 -> at $40/share = 50 shares!
  const distinctUsdc = computeRebalanceMetrics({
    pair: usdcPair,
    owned: { GATE: '0', BINANCE: '-10', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', HYPERLIQUID_FUTURE_EWY_USDC: '25' },
    account: cxAccount(now, {
      assetPrices: { USDT: '1', USDC: '0.8' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', HYPERLIQUID_FUTURE_EWY_USDC: '25' },
      leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', HYPERLIQUID_FUTURE_EWY_USDC: '20' },
    }),
    market: usdcMkt,
    config: { ...DEFAULT_REBALANCE_CONFIG, indexTarget: false, slippageBps: 10, maxCarryBps: undefined, maxEwyUsd: undefined, maxDailyAddUsd: undefined },
    now,
  });
  assert.equal(distinctUsdc.ready, true, `Expected ready=true, got blockedReason=${distinctUsdc.blockedReason}`);
  assert.equal(distinctUsdc.targetSymbol, 'HYPERLIQUID_FUTURE_EWY_USDC');
  assert.equal(distinctUsdc.orderQty, '50');
  assert.equal(distinctUsdc.estimatedNotionalUsd, '2002.40');
});

// ---------------------------------------------------------------------------
// Defect #20: src/crossex/catalog.ts & src/crossex/module.ts — NaN limit guard, backward clock-jump reload, HTTP 400 invalid_param
// ---------------------------------------------------------------------------
test('Defect #20 [P2] src/crossex/catalog.ts & module.ts: search({ limit: NaN }) preserves 80-item default, backward clock reloads, and HTTP rejects bad limit', async t => {
  let clock = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => clock);
  let fetches = 0;
  const catalog = createCatalog(async () => {
    fetches++;
    return Response.json([
      {
        symbol: 'BINANCE_FUTURE_BTC_USDT',
        exchange_type: 'BINANCE',
        business_type: 'FUTURE',
        state: 'live',
        delist_time: '0',
        lot_size: '0.001',
        tick_size: '0.1',
        min_size: '0.001',
        min_notional: '5',
        max_limit_size: '100',
        max_market_size: '50',
        default_leverage: '20',
        support_rpi: false,
        support_cross: true,
      },
    ]);
  });

  const nanRes = await catalog.search({ limit: Number.NaN });
  assert.equal(nanRes.items.length, 1);
  assert.equal(fetches, 1);

  // Backward host clock jump (clock < cached.at) invalidates cache and triggers fresh fetch
  clock -= 5_000;
  await catalog.search({});
  assert.equal(fetches, 2);

  // HTTP GET /api/crossex/catalog rejects invalid limit values with 400 invalid_param
  const mod = crossExModule({ catalog: async (q: CatalogQuery) => await catalog.search(q) } as unknown as CrossExService);
  const route = mod.http!.routes.find(r => r.path === '/api/crossex/catalog')!;
  for (const badLimit of ['0', '-5', '201', 'abc', '1.5']) {
    await assert.rejects(
      async () =>
        await route.handle(
          makeModuleRequest({
            method: 'GET',
            access: 'session',
            url: `http://localhost/api/crossex/catalog?limit=${encodeURIComponent(badLimit)}`,
          }),
        ),
      isContractError('invalid_param', 400),
    );
  }
  const okReply = await route.handle(
    makeModuleRequest({ method: 'GET', access: 'session', url: 'http://localhost/api/crossex/catalog?limit=50' }),
  );
  assert.equal('status' in okReply ? okReply.status : 0, 200);
});

test('CrossEx catalog 定向 symbols 查询、热缓存直出、重试与 503/504 错误映射', async t => {
  let clock = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => clock);
  const rawRow = (symbol: string, extra: Record<string, unknown> = {}) => {
    const venue = symbol.split('_')[0];
    return {
      symbol,
      exchange_type: venue,
      business_type: 'FUTURE',
      state: 'live',
      delist_time: '0',
      lot_size: '1',
      tick_size: '0.0001',
      min_size: '1',
      min_notional: '5',
      max_limit_size: venue === 'HYPERLIQUID' ? null : '100000',
      max_market_size: venue === 'HYPERLIQUID' ? null : '100000',
      default_leverage: '20',
      support_rpi: false,
      support_cross: true,
      ...(venue === 'HYPERLIQUID' ? { tag: '' } : {}),
      ...extra,
    };
  };

  // 1) 冷启动定向 symbols 查询只拉目标合约，经 filterCatalogRows 严格过滤且不污染 peek()
  const urls: string[] = [];
  const logs: string[] = [];
  let targetedCalls = 0;
  let transientFailOnce = true;
  const catalog = createCatalog(async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('?symbols=')) {
      targetedCalls++;
      if (transientFailOnce) {
        transientFailOnce = false;
        return new Response('bad gateway', { status: 502 });
      }
      return Response.json([
        rawRow('BINANCE_FUTURE_1000PEPE_USDT'),
        rawRow('OKX_FUTURE_PEPE_USDT'),
        rawRow('BYBIT_FUTURE_ETH_USDT'), // 上游多余合约必须被过滤
        rawRow('HYPERLIQUID_FUTURE_BTC_USDC', { tag: 'xyz' }), // 必须经 filterCatalogRows 保留 tag 供入口核对
        rawRow('GATE_FUTURE_SOL_USDT', { delist_time: '1900000000' }), // 下架合约被剔除
      ]);
    }
    return Response.json([
      rawRow('BINANCE_FUTURE_1000PEPE_USDT'),
      rawRow('OKX_FUTURE_PEPE_USDT'),
      rawRow('BINANCE_FUTURE_BTC_USDT'),
    ]);
  }, { pause: async () => {}, log: line => logs.push(line) });

  const targeted = await catalog.search({
    symbols: ['OKX_FUTURE_PEPE_USDT', 'BINANCE_FUTURE_1000PEPE_USDT'],
  });
  assert.equal(targetedCalls, 2); // 502 瞬态重试 1 次后成功
  assert.equal(urls[0], 'https://api.gateio.ws/api/v4/crossex/rule/symbols?symbols=BINANCE_FUTURE_1000PEPE_USDT,OKX_FUTURE_PEPE_USDT');
  assert.equal(targeted.stale, false);
  assert.equal(targeted.error, null);
  assert.deepEqual(targeted.items.map(i => i.symbol).sort(), ['BINANCE_FUTURE_1000PEPE_USDT', 'OKX_FUTURE_PEPE_USDT']);
  assert.equal(catalog.peek(), null); // 定向结果绝不污染全量 peek()
  assert.equal(logs.length, 0);

  // 1b) 定向查询显式请求 HL 非主盘（保留 tag: 'xyz' 供入口拒绝）与下架合约（经 filterCatalogRows 剔除）
  const filteredTargeted = await catalog.search({
    symbols: ['HYPERLIQUID_FUTURE_BTC_USDC', 'GATE_FUTURE_SOL_USDT'],
  });
  assert.equal(targetedCalls, 3);
  assert.equal(filteredTargeted.items.length, 1);
  assert.equal(filteredTargeted.items[0]?.symbol, 'HYPERLIQUID_FUTURE_BTC_USDC');
  assert.equal(filteredTargeted.items[0]?.tag, 'xyz');

  // 定向缓存命中不触发上游
  await catalog.search({ symbols: ['BINANCE_FUTURE_1000PEPE_USDT', 'OKX_FUTURE_PEPE_USDT'] });
  assert.equal(targetedCalls, 3);

  // 时钟回拨使定向缓存失效
  clock -= 1_000;
  await catalog.search({ symbols: ['BINANCE_FUTURE_1000PEPE_USDT', 'OKX_FUTURE_PEPE_USDT'] });
  assert.equal(targetedCalls, 4);

  // 拉取全量后，定向查询直接命中全量热缓存（0 上游请求）
  const full = await catalog.search({ q: 'BTC' });
  assert.equal(full.items.length, 1);
  assert.ok(catalog.peek() !== null);
  const fromWarm = await catalog.search({ symbols: ['BINANCE_FUTURE_BTC_USDT'] });
  assert.equal(targetedCalls, 4);
  assert.deepEqual(fromWarm.items.map(i => i.symbol), ['BINANCE_FUTURE_BTC_USDT']);

  // refresh=1 强制跳过全量热缓存重新定向拉取，且后续普通定向查询优先使用更新的定向快照
  clock += 5_000;
  const refreshed = await catalog.search({ symbols: ['BINANCE_FUTURE_1000PEPE_USDT', 'OKX_FUTURE_PEPE_USDT'], refresh: true });
  assert.equal(targetedCalls, 5);
  assert.equal(refreshed.updatedAt, clock);
  const afterRefresh = await catalog.search({ symbols: ['BINANCE_FUTURE_1000PEPE_USDT', 'OKX_FUTURE_PEPE_USDT'] });
  assert.equal(targetedCalls, 5);
  assert.equal(afterRefresh.updatedAt, refreshed.updatedAt);

  // 1c) 已有过期全量缓存与过期定向缓存时，定向查询失败绝不回落陈旧 200，必须抛错并映射为 503
  let expireFail = false;
  const expiring = createCatalog(async () => {
    if (expireFail) return new Response('upstream down', { status: 503 });
    return Response.json([rawRow('BINANCE_FUTURE_ETH_USDT')]);
  }, { pause: async () => {} });
  await expiring.search({ q: 'ETH' });
  await expiring.search({ symbols: ['BINANCE_FUTURE_ETH_USDT'], refresh: true });
  clock += 11 * 60_000; // 全量与定向缓存同时过期
  expireFail = true;
  const expiringMod = crossExModule({
    catalog: async (q: CatalogQuery, signal?: AbortSignal) => await expiring.search(q, signal),
  } as unknown as CrossExService);
  const expiringRoute = expiringMod.http!.routes.find(r => r.path === '/api/crossex/catalog')!;
  await assert.rejects(
    async () => await expiringRoute.handle(makeModuleRequest({
      method: 'GET', access: 'session', url: 'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_ETH_USDT',
    })),
    isContractError('catalog_unavailable', 503),
  );
  // 全量查询在已有旧缓存且调用方主动 Abort 时返回 504，不回落陈旧 200
  const abortedFull = new AbortController();
  abortedFull.abort(new DOMException('timeout', 'TimeoutError'));
  await assert.rejects(
    async () => await expiringRoute.handle(makeModuleRequest({
      method: 'GET', access: 'session', url: 'http://localhost/api/crossex/catalog?q=ETH', signal: abortedFull.signal,
    })),
    isContractError('catalog_timeout', 504),
  );

  // 1d) 全量冷启动瞬态 502 重试 1 次成功；格式错误（非数组）与 response_limit 不重试
  let fullRetryCalls = 0;
  const fullRetryCat = createCatalog(async () => {
    fullRetryCalls++;
    if (fullRetryCalls === 1) return new Response('bad gateway', { status: 502 });
    return Response.json([rawRow('BINANCE_FUTURE_BTC_USDT')]);
  }, { pause: async () => {} });
  assert.equal((await fullRetryCat.search({ q: 'BTC' })).items.length, 1);
  assert.equal(fullRetryCalls, 2);

  let badFmtCalls = 0;
  const badFmtCat = createCatalog(async () => {
    badFmtCalls++;
    return Response.json({ not: 'an-array' });
  }, { pause: async () => {} });
  await assert.rejects(() => badFmtCat.search({ q: 'BTC' }), /格式无效/);
  assert.equal(badFmtCalls, 1);

  let limitErrCalls = 0;
  const limitErrCat = createCatalog(async () => {
    limitErrCalls++;
    throw new Error('response_limit exceeded');
  }, { pause: async () => {} });
  await assert.rejects(() => limitErrCat.search({ symbols: ['BINANCE_FUTURE_BTC_USDT'] }), /response_limit/);
  assert.equal(limitErrCalls, 1);

  // 2) 定向缓存上限 64 条有界淘汰，不无限增长
  let capCalls = 0;
  const capped = createCatalog(async input => {
    capCalls++;
    const sym = decodeURIComponent(new URL(String(input)).searchParams.get('symbols') ?? '');
    return Response.json([rawRow(sym)]);
  }, { pause: async () => {} });
  for (let i = 0; i < 70; i++) {
    await capped.search({ symbols: [`BINANCE_FUTURE_COIN${i}_USDT`] });
  }
  assert.equal(capCalls, 70);
  await capped.search({ symbols: ['BINANCE_FUTURE_COIN69_USDT'] });
  assert.equal(capCalls, 70); // 最近一条仍在缓存
  await capped.search({ symbols: ['BINANCE_FUTURE_COIN0_USDT'] });
  assert.equal(capCalls, 71); // 最早一条已被淘汰

  // 3) 4xx 不重试且记录脱敏日志；连续 5xx 仅重试 1 次后失败并通过路由映射为 503 catalog_unavailable
  let bad400Calls = 0;
  const errLogs: string[] = [];
  const failing400 = createCatalog(async () => {
    bad400Calls++;
    return new Response('<html>secret-not-logged</html>', { status: 400 });
  }, { pause: async () => {}, log: line => errLogs.push(line) });
  await assert.rejects(() => failing400.search({ symbols: ['BINANCE_FUTURE_BTC_USDT'] }), /HTTP 400/);
  assert.equal(bad400Calls, 1);
  assert.equal(errLogs.length, 1);
  assert.match(errLogs[0], /HTTP 400/);
  assert.doesNotMatch(errLogs[0], /secret-not-logged/);

  let fail503Calls = 0;
  const failing503 = createCatalog(async () => {
    fail503Calls++;
    return new Response('unavailable', { status: 503 });
  }, { pause: async () => {}, log: line => errLogs.push(line) });
  const mod = crossExModule({
    catalog: async (q: CatalogQuery, signal?: AbortSignal) => await failing503.search(q, signal),
  } as unknown as CrossExService);
  const route = mod.http!.routes.find(r => r.path === '/api/crossex/catalog')!;

  await assert.rejects(
    async () =>
      await route.handle(
        makeModuleRequest({
          method: 'GET',
          access: 'session',
          url: 'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_1000PEPE_USDT,OKX_FUTURE_PEPE_USDT',
        }),
      ),
    isContractError('catalog_unavailable', 503),
  );
  assert.equal(fail503Calls, 2); // 初始 1 次 + 重试 1 次

  // 4) 参数边界：非法 symbols、超长、超 4 个、空项、与 q 或 venue 共存、超长 q 均返回 400 invalid_param
  for (const badUrl of [
    'http://localhost/api/crossex/catalog?symbols=',
    'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_BTC_USDT,',
    'http://localhost/api/crossex/catalog?symbols=NOT_A_SYMBOL',
    `http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_${'A'.repeat(80)}_USDT`,
    'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_A_USDT,BINANCE_FUTURE_B_USDT,BINANCE_FUTURE_C_USDT,BINANCE_FUTURE_D_USDT,BINANCE_FUTURE_E_USDT',
    'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_BTC_USDT&q=BTC',
    'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_BTC_USDT&venue=BINANCE',
    `http://localhost/api/crossex/catalog?q=${'B'.repeat(129)}`,
  ]) {
    await assert.rejects(
      async () => await route.handle(makeModuleRequest({ method: 'GET', access: 'session', url: badUrl })),
      isContractError('invalid_param', 400),
      badUrl,
    );
  }

  // 5) Singleflight 与 AbortSignal 隔离：调用方 1 早退（504 catalog_timeout）不中断调用方 2 的共享拉取
  let releaseUpstream!: () => void;
  let sharedCalls = 0;
  const sharedCat = createCatalog(async (_url, init) => {
    sharedCalls++;
    assert.ok(init?.signal instanceof AbortSignal);
    await new Promise<void>(resolve => { releaseUpstream = resolve; });
    return Response.json([rawRow('BINANCE_FUTURE_ETH_USDT')]);
  }, { pause: async () => {} });
  const sharedMod = crossExModule({
    catalog: async (q: CatalogQuery, signal?: AbortSignal) => await sharedCat.search(q, signal),
  } as unknown as CrossExService);
  const sharedRoute = sharedMod.http!.routes.find(r => r.path === '/api/crossex/catalog')!;

  const ctrl1 = new AbortController();
  const req1 = sharedRoute.handle(makeModuleRequest({
    method: 'GET',
    access: 'session',
    url: 'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_ETH_USDT',
    signal: ctrl1.signal,
  }));
  const req2 = sharedRoute.handle(makeModuleRequest({
    method: 'GET',
    access: 'session',
    url: 'http://localhost/api/crossex/catalog?symbols=BINANCE_FUTURE_ETH_USDT',
  }));
  ctrl1.abort(new DOMException('timeout', 'TimeoutError'));
  await assert.rejects(async () => await req1, isContractError('catalog_timeout', 504));
  releaseUpstream();
  const res2 = await req2;
  assert.equal('status' in res2 ? res2.status : 0, 200);
  assert.equal(sharedCalls, 1);
});

test('微步长预留量逐次反推暴露量及数量，满足名义额且再减一步即不足', async () => {
  const { reserveFor } = await import('../src/legs/executor.ts');
  const { mul, sub } = await import('../src/decimal.ts');
  const step = '0.000000000000000001';
  const instrument = { minNotional: '5', contractSize: '0.000000001', minQuantity: step, quantityStep: step };
  const quantity = reserveFor(instrument, '99999');
  const worth = (qty: string) => mul(mul(qty, instrument.contractSize), '99999');
  assert.ok(Number(worth(quantity)) >= 6);
  assert.ok(Number(worth(sub(quantity, step))) < 6);
  assert.equal(reserveFor({ ...instrument, quantityStep: '0.1', minQuantity: '70000.01' }, '99999'), '70000.1');
});
