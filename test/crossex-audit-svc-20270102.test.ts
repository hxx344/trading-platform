import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { OrderRejected, ReadFailure } from '../src/crossex/client.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { readFundingHistory } from '../src/crossex/funding-history.ts';
import { D } from '../src/crossex/guards.ts';
import { digest, flat, ledgerStore, openLedger } from '../src/crossex/ledger.ts';
import type { Market, Quote, Rule } from '../src/crossex/market.ts';
import { createOpeningScan } from '../src/crossex/opening-history.ts';
import {
  DEFAULT_REBALANCE_CONFIG,
  intentSymbol,
  legacyKoruPair,
  pairKey,
  parseSymbolInfo,
  setOwnedSymbol,
} from '../src/crossex/pair.ts';
import {
  computeRebalanceMetrics,
  emptyRebalanceState,
  executeRebalance,
} from '../src/crossex/rebalance.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type {
  Account,
  AdlOrder,
  CrossExClient,
  HistoryKind,
  HistoryPageReply,
  Intent,
  Job,
  LegSpec,
  Order,
  PairConfig,
  Plan,
  Trade,
  Venue,
} from '../src/crossex/types.ts';
import { readTokenCrossExStateView } from '../src/read-projections.ts';
import { portfolioAnalysis } from '../tools/mcp/portfolio.ts';
import type { Get } from '../tools/mcp/readonly.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

function makeRule(extra: Partial<Rule> = {}): Rule {
  return {
    min: '0.1',
    minNotional: '5',
    step: '0.1',
    maxLimit: '50000',
    maxMarket: '5000',
    tick: '0.01',
    supportCross: true,
    supportRpi: true,
    defaultLeverage: '10',
    tiers: [
      { min: '0', max: '100000', leverage: '25', maintenance: '0.01', deduction: '0' },
      { min: '100000', max: '500000', leverage: '10', maintenance: '0.05', deduction: '4000' },
    ],
    ...extra,
  };
}

function makeQuote(leg: LegSpec, now: number, mark = '100', rule = makeRule()): Quote {
  const m = new D(mark);
  const bid = m.minus('0.05').toFixed(2);
  const ask = m.plus('0.05').toFixed(2);
  const quoteCoin = leg.symbol.split('_').at(-1) ?? 'USDT';
  return {
    venue: leg.venue,
    symbol: leg.symbol,
    quoteCoin,
    at: now,
    bid,
    ask,
    bids: [[bid, '10000']],
    asks: [[ask, '10000']],
    mark,
    markAt: now,
    capacity: '200000',
    capacityAt: now,
    capacityError: null,
    funding: '0.0001',
    nextFunding: now + 3_600_000,
    rule,
    ruleAt: now,
    error: null,
  };
}

const btcQtyPair: PairConfig = {
  id: 'custom-btc-qty',
  ratioMode: 'qty',
  ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
};

const ethNotionalPair: PairConfig = {
  id: 'custom-eth-notional',
  ratioMode: 'notional',
  ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
};

const ethQtyPair: PairConfig = {
  id: 'custom-eth-qty',
  ratioMode: 'qty',
  ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
};

function makePlan(pair: PairConfig, action: 'open' | 'close' = 'open', extra: Partial<Plan> = {}): Plan {
  return {
    pair,
    action,
    mode: 'fok',
    short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
    qty: '10',
    slice: '10',
    intervalSec: 10,
    slippageBps: '20',
    spreadBps: '-100',
    capital: '1000',
    gateLeverage: '10',
    shortLeverage: '10',
    legALeverage: '10',
    legBLeverage: '10',
    feeBps: '5',
    dividend: '0',
    ...extra,
  };
}

async function createMultiPairFixture(t: TestContext, initialAvailable = '1000') {
  const dir = mkdtempSync(join(tmpdir(), 'cx-audit-svc-'));
  let clock = Date.parse('2027-01-02T15:00:00Z');
  const posIds: Record<string, [string, string]> = {
    [btcQtyPair.legA.symbol]: ['10001', String(clock - 60_000)],
    [btcQtyPair.legB.symbol]: ['10002', String(clock - 60_000)],
    [ethNotionalPair.legA.symbol]: ['20001', String(clock - 60_000)],
    [ethNotionalPair.legB.symbol]: ['20002', String(clock - 60_000)],
  };
  const account: Account = {
    uid: '88001',
    at: clock,
    available: initialAvailable,
    equity: '5000',
    initialMargin: '0',
    positions: flat(),
    positionsBySymbol: {},
    openOrders: [],
    risks: {},
    openBlocked: null,
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
    leverageBySymbol: {
      [btcQtyPair.legA.symbol]: '10',
      [btcQtyPair.legB.symbol]: '10',
      [ethNotionalPair.legA.symbol]: '10',
      [ethNotionalPair.legB.symbol]: '10',
    },
    assetPrices: { USDT: '1', USDC: '1' },
    assetCoins: ['USDT', 'USDC'],
  };
  const marks: Record<string, string> = {
    [btcQtyPair.legA.symbol]: '100',
    [btcQtyPair.legB.symbol]: '100',
    [ethNotionalPair.legA.symbol]: '100',
    [ethNotionalPair.legB.symbol]: '100',
  };
  const orders = new Map<string, Order>();
  const placed: Intent[] = [];
  const l205Inputs: { notionalUsd: number | null; reserve: boolean; purpose?: string }[] = [];
  const hooks = {
    beforePlace: undefined as undefined | ((intent: Intent) => Promise<void>),
    onAccountRead: undefined as undefined | (() => Promise<void>),
    failAccountAfterSettle: false,
    failSetLeverage: false,
    adlEvents: [] as AdlOrder[],
  };

  async function snapshotAccount(): Promise<Account> {
    const snap = structuredClone(account);
    snap.at = clock;
    const activeIds: Record<string, [string, string]> = {};
    for (const [sym, qty] of Object.entries(snap.positionsBySymbol ?? {})) {
      if (!new D(qty).isZero()) {
        activeIds[sym] = posIds[sym] ?? ['99999', String(clock - 10_000)];
      }
    }
    const enriched = await withPositionEvidence(snap, activeIds);
    return enriched;
  }

  const quoteFor = (leg: LegSpec) => makeQuote(leg, clock, marks[leg.symbol] ?? '100');
  const opts: ServiceOptions = {
    dir,
    now: () => clock,
    pause: async ms => { clock += ms; },
    assertWriter() {},
    holdLocks: async () => ({ release() {} }),
    checkL205(req) {
      l205Inputs.push({ notionalUsd: req.notionalUsd, reserve: req.reserve, purpose: req.purpose });
      if (!req.reserve) return;
      return () => {};
    },
    market: {
      read: async short => {
        const p = legacyKoruPair(short);
        return { gate: quoteFor(p.legA), short: quoteFor(p.legB) };
      },
      readPair: async p => ({ gate: quoteFor(p.legA), short: quoteFor(p.legB) }),
      readQuoteBySymbol: async (symbol, side) => quoteFor({ symbol, side, venue: parseSymbolInfo(symbol)!.venue }),
    },
    clientFactory: (_creds, _fetch, guard) => ({
      adlOrders: async () => hooks.adlEvents,
      adlDetail: async id => hooks.adlEvents.find(e => e.id === id)!,
      adlRank: async () => null,
      adlAccount: async () => {
        const acc = await snapshotAccount();
        const positions = Object.fromEntries(
          Object.entries(posIds)
            .filter(([sym]) => !new D(acc.positionsBySymbol?.[sym] ?? '0').isZero())
            .map(([sym, [identity, updated]]) => [sym, { identity, updated: Number(updated) }]),
        );
        return { account: acc, positions };
      },
      async account() {
        await hooks.onAccountRead?.();
        if (hooks.failAccountAfterSettle) {
          throw new ReadFailure('模拟入账后实仓回读暂时不可用 https://secret-signed-url?sig=deadbeef', false, true);
        }
        return snapshotAccount();
      },
      async history() { return { orders: [...orders.values()], trades: [] }; },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage(venue, target, symbol) {
        guard?.();
        if (hooks.failSetLeverage) throw new Error('模拟调杠杆网关超时');
        const sym = symbol ?? `GATE_FUTURE_KORU_USDT`;
        account.leverageBySymbol = { ...account.leverageBySymbol, [sym]: target };
        if (venue === 'GATE' || venue === 'BINANCE' || venue === 'OKX') {
          account.leverage[venue] = target;
        }
      },
      async place(intent) {
        try {
          guard?.();
        } catch (err) {
          throw new OrderRejected(err instanceof Error ? err.message : 'CrossEx 发送前检查未通过，请求未发出');
        }
        await hooks.beforePlace?.(intent);
        placed.push(intent);
        const id = String(10000 + placed.length);
        const sym = intentSymbol(intent);
        const cur = new D(account.positionsBySymbol?.[sym] ?? '0');
        const next = cur.plus(intent.side === 'BUY' ? intent.qty : `-${intent.qty}`);
        account.positionsBySymbol = { ...account.positionsBySymbol, [sym]: next.toFixed() };
        const fillPx = intent.price || marks[sym] || '100';
        orders.set(intent.text, {
          ...intent,
          id,
          at: clock,
          terminal: true,
          status: 'FILLED',
          filled: intent.qty,
          average: fillPx,
        });
        return id;
      },
    }),
  };

  let svc = openCrossEx(opts);
  t.after(() => {
    svc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const subject = 'audit-session';
  const send = (op: Operation, body: Record<string, unknown>, reqId = `req-${randomUUID()}`) =>
    svc.command(op, { confirm: true, requestId: reqId, ...body }, subject);

  const init = await svc.state('BINANCE', subject);
  await send('setup', {
    bindingVersion: init.bindingVersion,
    credentials: { key: 'k-audit-123456', secret: 's-audit-123456' },
  }, 'req-setup-init');

  return {
    dir,
    subject,
    account,
    posIds,
    marks,
    orders,
    placed,
    l205Inputs,
    hooks,
    get svc() { return svc; },
    get clock() { return clock; },
    advance(ms: number) { clock += ms; account.at = clock; },
    snapshotAccount,
    send,
    restart() {
      svc.close();
      svc = openCrossEx(opts);
    },
  };
}

test('P1-1: 多配对调仓 add 按实际所需初始保证金预留 singleMargin，不把杠杆后全额名义额当作保证金误拒或饿死同户并发组合', async t => {
  // 全户可用保证金 $1,000，杠杆 10x：ETH 组合需加仓约 $2,000 名义额（实际所需保证金 ~$205 << $1,000）
  const f = await createMultiPairFixture(t, '1000');

  // 先建立第 1 组 BTC 仓位（使其成为多配对 peers.length > 0）
  const pBtc = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '2', slice: '2' }), f.subject);
  await f.send('start', { previewId: pBtc.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  await f.svc.tick();

  // 建立第 2 组 ETH 名义配比仓位（初始 40 LONG / -40 SHORT @ $100 = $4,000 : $4,000）
  const pEth = await f.svc.preview(makePlan(ethNotionalPair, 'open', { qty: '40', slice: '40', capital: '1000' }), f.subject);
  await f.send('start', { previewId: pEth.previewId, portfolioKey: pairKey(ethNotionalPair), mode: 'fok' });
  await f.svc.tick();

  // ETH 锚腿涨至 $160 -> legA = $6,400, legB ≈ $4,000 -> 欠配 ~$2,400 (>> account.available $1,000！)
  f.marks[ethNotionalPair.legA.symbol] = '160';
  const rebPrev = await f.svc.rebalancePreview({ pair: ethNotionalPair, portfolioKey: pairKey(ethNotionalPair) }, f.subject);
  assert.equal(rebPrev.metrics.action, 'add');
  assert.equal(rebPrev.metrics.reduceOnly, false);
  assert.ok(Number(rebPrev.metrics.estimatedNotionalUsd) >= 2000);

  let observedReservedUsd = '0';
  f.hooks.beforePlace = async intent => {
    if (intent.text.startsWith('cx-reb-')) {
      observedReservedUsd = f.svc.readonlyState().portfolio?.reservedUsd ?? '0';
    }
  };
  const receipt = await f.send('rebalance', {
    previewId: rebPrev.previewId,
    portfolioKey: pairKey(ethNotionalPair),
  });
  f.hooks.beforePlace = undefined;
  assert.match(receipt.message, /已核清调仓委托|已成交/);
  // 预留保证金应为实际单腿初始保证金（约 $240~$260），绝不能是 $2,400 全额名义额
  assert.ok(Number(observedReservedUsd) > 220 && Number(observedReservedUsd) < 350, `expected ~245 margin reservation, got ${observedReservedUsd}`);

  // 自动调仓路径同样按实际保证金预留：锚腿再涨至 $215（需再补 >$2,000 名义额，available 仍为 $1,000）
  const stEth = await f.svc.state('BINANCE', f.subject, { pair: ethNotionalPair });
  await f.send('rebalance-config', {
    portfolioKey: pairKey(ethNotionalPair),
    activePair: ethNotionalPair,
    bindingVersion: stEth.bindingVersion,
    revision: stEth.revision,
    authorizationEpoch: stEth.portfolio!.authorizationEpoch,
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5, minDriftPct: 2, minDeltaUsd: 50 },
  });
  f.marks[ethNotionalPair.legA.symbol] = '215';
  f.advance(305_000);
  const beforeAutoOrders = f.placed.length;
  await f.svc.tick();
  assert.equal(f.placed.length, beforeAutoOrders + 1);
  assert.match(f.placed.at(-1)!.text, /^cx-reb-/);

  // 失败路径：当配置为 tierGuard='cap' 且全户可用保证金不足最小下单门槛（仅剩 $4）时，rebalancePreview 精确拦截 409
  const stForCap = await f.svc.state('BINANCE', f.subject, { pair: ethNotionalPair });
  await f.send('rebalance-config', {
    portfolioKey: pairKey(ethNotionalPair),
    activePair: ethNotionalPair,
    bindingVersion: stForCap.bindingVersion,
    revision: stForCap.revision,
    authorizationEpoch: stForCap.portfolio!.authorizationEpoch,
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: false, tierGuard: 'cap' },
  });
  f.marks[ethNotionalPair.legA.symbol] = '250';
  f.account.available = '0.4';
  await assert.rejects(
    () => f.svc.rebalancePreview({ pair: ethNotionalPair, portfolioKey: pairKey(ethNotionalPair) }, f.subject),
    /封顶|保证金|最小/,
  );
});

test('P1-2: 普通通用名义配比调仓 add 统一按最坏成交价封顶并执行 addRisk、高杠杆回落 trim_anchor 与非 limitOnly 逐仓保证金币种门禁', async t => {
  const now = Date.parse('2027-01-02T16:00:00Z');
  const ordinaryPair: PairConfig = {
    id: 'ordinary-notional',
    ratioMode: 'notional',
    ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'LONG' },
  };
  const baseAccount = (extra: Partial<Account> = {}): Account => ({
    uid: '9901',
    at: now,
    equity: '10000',
    initialMargin: '100',
    available: '5000',
    positions: flat(),
    positionsBySymbol: { [ordinaryPair.legA.symbol]: '20', [ordinaryPair.legB.symbol]: '-10' },
    leverage: { GATE: '20', BINANCE: '20', OKX: '20' },
    leverageBySymbol: { [ordinaryPair.legA.symbol]: '20', [ordinaryPair.legB.symbol]: '50' },
    assetPrices: { USDT: '1', USDC: '1' },
    assetCoins: ['USDT'],
    openOrders: [],
    risks: {},
    openBlocked: null,
    positionVersion: 'pv-ord-1',
    ...extra,
  });

  // 1. 高杠杆 50x + 250bp 滑点：粗算 available(70)*0.9*50 = $3,150 > $1,000 缺口，但真实 requiredMarginForGenericLeg (初始保证金 + 开仓滑点亏损 + 双倍手续费) 超过 $70
  const highLevTiers = [{ min: '0', max: '100000', leverage: '50', maintenance: '0.01', deduction: '0' }];
  const mktHighLev: Market = {
    gate: makeQuote(ordinaryPair.legA, now, '100', makeRule({ tiers: highLevTiers })),
    short: {
      ...makeQuote(ordinaryPair.legB, now, '100', makeRule({ tiers: highLevTiers })),
      bid: '100.90',
      ask: '101.00',
      bids: [['100.90', '5000']],
      asks: [['101.00', '5000']],
    },
  };
  const owned = { [ordinaryPair.legA.symbol]: '20', [ordinaryPair.legB.symbol]: '10' };
  const accTight = baseAccount({
    available: '45',
    positionsBySymbol: owned,
  });

  // tierGuard='cap' 时必须阻断 ready:false（不能误判 ready:true 放行欠保证金单）
  const blockedCap = computeRebalanceMetrics({
    pair: ordinaryPair,
    owned: flat(),
    ownedBySymbol: owned,
    account: accTight,
    market: mktHighLev,
    config: { ...DEFAULT_REBALANCE_CONFIG, slippageBps: 250, tierGuard: 'cap', minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(blockedCap.ready, false);
  assert.match(blockedCap.blockedReason ?? '', /预计可用保证金低于安全底线/);

  // tierGuard='trim_anchor' 时自动回落至减锚腿对齐
  const trimFallback = computeRebalanceMetrics({
    pair: ordinaryPair,
    owned: flat(),
    ownedBySymbol: owned,
    account: accTight,
    market: mktHighLev,
    config: { ...DEFAULT_REBALANCE_CONFIG, slippageBps: 250, tierGuard: 'trim_anchor', minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(trimFallback.ready, true);
  assert.equal(trimFallback.action, 'trim_anchor');
  assert.equal(trimFallback.reduceOnly, true);
  assert.equal(trimFallback.targetLeg, 'legA');

  // 2. 最坏成交价 unit = max(markB, px, bid) 对 capacity 严格封顶且 estimatedNotionalUsd 按最坏价估算
  const mktCapTight: Market = {
    gate: mktHighLev.gate,
    short: { ...mktHighLev.short, capacity: '518' }, // px ≈ 103.52 -> 最多 5 个 ETH（若旧逻辑按 mark=100 会误算 5.1 -> 5.1*103.52 = 527.95 超 capacity！）
  };
  const cappedAdd = computeRebalanceMetrics({
    pair: ordinaryPair,
    owned: flat(),
    ownedBySymbol: owned,
    account: baseAccount({ available: '5000', positionsBySymbol: owned }),
    market: mktCapTight,
    config: { ...DEFAULT_REBALANCE_CONFIG, slippageBps: 250, tierGuard: 'cap', minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(cappedAdd.ready, true);
  assert.equal(cappedAdd.action, 'add');
  assert.equal(cappedAdd.cappedByRisk, true);
  assert.ok(Number(cappedAdd.orderQty) <= 5, `orderQty ${cappedAdd.orderQty} must respect worst-price capacity`);
  assert.ok(Number(cappedAdd.estimatedNotionalUsd) <= 518.01);

  // 3. 非 limitOnly 场所的逐仓（supportCross === false）非 USDT 合约（如 BYBIT USDC）缺少 USDC 保证金币种时必须拦截
  const isolatedUsdcPair: PairConfig = {
    id: 'ordinary-isolated-usdc',
    ratioMode: 'notional',
    ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDC', side: 'SHORT' },
  };
  const isolatedOwned = { [isolatedUsdcPair.legA.symbol]: '20', [isolatedUsdcPair.legB.symbol]: '-10' };
  const isolatedMkt: Market = {
    gate: makeQuote(isolatedUsdcPair.legA, now, '100'),
    short: makeQuote(isolatedUsdcPair.legB, now, '100', makeRule({ supportCross: false })),
  };
  const isolatedBlocked = computeRebalanceMetrics({
    pair: isolatedUsdcPair,
    owned: flat(),
    ownedBySymbol: isolatedOwned,
    account: baseAccount({
      positionsBySymbol: isolatedOwned,
      leverageBySymbol: { [isolatedUsdcPair.legA.symbol]: '10', [isolatedUsdcPair.legB.symbol]: '10' },
      assetCoins: ['USDT'], // 缺少 USDC
    }),
    market: isolatedMkt,
    config: { ...DEFAULT_REBALANCE_CONFIG, minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(isolatedBlocked.ready, false);
  assert.match(isolatedBlocked.blockedReason ?? '', /仅支持逐仓模式，账户未检测到对应保证金币种 USDC/);

  // executeRebalance 发送前复验：预览时尚有 USDC，发单前最新账户缺 USDC 或保证金恶化时必须拦截且零发单
  const dir = mkdtempSync(join(tmpdir(), 'cx-reb-exec-risk-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  book.update(s => {
    s.binding = { uid: '9901', fingerprint: 'fp' };
    s.activePair = isolatedUsdcPair;
    setOwnedSymbol(s, isolatedUsdcPair.legA.symbol, '20');
    setOwnedSymbol(s, isolatedUsdcPair.legB.symbol, '-10');
    s.rebalance = emptyRebalanceState();
  });
  const okPreview = computeRebalanceMetrics({
    pair: isolatedUsdcPair,
    owned: flat(),
    ownedBySymbol: isolatedOwned,
    account: baseAccount({
      positionsBySymbol: isolatedOwned,
      leverageBySymbol: { [isolatedUsdcPair.legA.symbol]: '10', [isolatedUsdcPair.legB.symbol]: '10' },
      assetCoins: ['USDT', 'USDC'],
    }),
    market: isolatedMkt,
    config: { ...DEFAULT_REBALANCE_CONFIG, minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(okPreview.ready, true);
  let sent = 0;
  await assert.rejects(
    () => executeRebalance({
      book,
      now: () => now,
      pause: async () => {},
      stopping: () => false,
      async cancelMaker() {},
      reads: privateReads(book, () => now),
      market: { read: async () => isolatedMkt, readPair: async () => isolatedMkt },
      client: () => ({
        async account() {
          return baseAccount({
            positionsBySymbol: isolatedOwned,
            leverageBySymbol: { [isolatedUsdcPair.legA.symbol]: '10', [isolatedUsdcPair.legB.symbol]: '10' },
            assetCoins: ['USDT'], // 发送前复读发现缺少 USDC
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
        async place() { sent++; return 'never'; },
      }),
    }, isolatedUsdcPair, { auto: false, preview: okPreview, positionVersion: 'pv-ord-1' }),
    /仅支持逐仓模式，账户未检测到对应保证金币种 USDC/,
  );
  assert.equal(sent, 0);

  // 4. [#17.1] 从韩股组合切换到普通通用组合后残留 maxCarryBps / minAvailableUsd 配置，不得误锁死普通组合 add
  const withResidualKoreaConfig = computeRebalanceMetrics({
    pair: ordinaryPair,
    owned: flat(),
    ownedBySymbol: owned,
    account: baseAccount({ available: '500', positionsBySymbol: owned }), // available - needed < 490，若误用 minAvailableUsd=490 会被拒
    market: mktHighLev,
    config: {
      ...DEFAULT_REBALANCE_CONFIG,
      slippageBps: 50,
      minDriftPct: 2,
      minDeltaUsd: 50,
      maxCarryBps: 15,
      minAvailableUsd: 490,
    },
    now,
  });
  assert.equal(withResidualKoreaConfig.ready, true, `ordinary pair must ignore residual Korea maxCarryBps/minAvailableUsd: ${withResidualKoreaConfig.blockedReason}`);
  assert.equal(withResidualKoreaConfig.action, 'add');
});

test('P1-3: reconcile-rebalance 订单已入账后实仓回读抛错时保持 accepted 命令账真值，未入账前失败仍正常记录 rejected', async t => {
  const f = await createMultiPairFixture(t, '5000');
  const pOpen = await f.svc.preview(makePlan(ethNotionalPair, 'open', { qty: '20', slice: '20', capital: '5000' }), f.subject);
  await f.send('start', { previewId: pOpen.previewId, portfolioKey: pairKey(ethNotionalPair), mode: 'fok' });
  await f.svc.tick();

  // 注入一笔待核调仓委托
  const pendingText = `cx-reb-${randomUUID()}`;
  const rebOrder: Order = {
    venue: 'BINANCE',
    symbol: ethNotionalPair.legB.symbol,
    side: 'SELL',
    qty: '5',
    price: '99.50',
    reduceOnly: false,
    orderType: 'LIMIT',
    tif: 'IOC',
    text: pendingText,
    id: '90077',
    at: f.clock,
    terminal: true,
    status: 'FILLED',
    filled: '5',
    average: '100',
  };
  f.svc.close();
  const dbBook = openLedger(f.dir, () => {}, undefined, () => f.clock);
  dbBook.update(s => {
    const reb = s.rebalance ?? emptyRebalanceState();
    reb.pending = {
      intent: {
        venue: 'BINANCE',
        symbol: ethNotionalPair.legB.symbol,
        side: 'SELL',
        qty: '5',
        price: '99.50',
        reduceOnly: false,
        orderType: 'LIMIT',
        tif: 'IOC',
        text: pendingText,
      },
      pair: ethNotionalPair,
      targetLeg: 'legB',
      reason: 'test pending rebalance',
      sentAt: f.clock - 1000,
      orderId: null,
      filled: '0',
      updatedAt: f.clock - 1000,
      orderUpdateAt: 0,
      evidenceSeen: false,
      positive: false,
      conflict: false,
      reads: 0,
      baseOwned: '-20',
      action: 'add',
      nyDate: '2027-01-02',
      auto: false,
    };
    s.rebalance = reb;
    s.inBatch = true;
  });
  dbBook.close();
  f.restart();

  // 1. 失败路径：原单仍未终态（lookup 返回 null），reconcile-rebalance 未改写账本并抛错 -> 记为 rejected
  await assert.rejects(
    () => f.send('control', { action: 'reconcile-rebalance', jobId: 'rebalance', portfolioKey: pairKey(ethNotionalPair) }, 'req-rec-reb-unresolved'),
    /调仓委托结果未确认/,
  );
  assert.equal(f.svc.status('control', 'req-rec-reb-unresolved', f.subject).state, 'rejected');

  // 2. 入账后回读失败路径：lookup 返回终态 FILLED 并落盘结清，但随后实仓回读抛瞬态错误 -> 必须记为 accepted 而非 rejected，且回执经 executionReason 脱敏不回显内部原文/签名 URL！
  f.orders.set(pendingText, rebOrder);
  f.account.positionsBySymbol![ethNotionalPair.legB.symbol] = '-25';
  f.hooks.failAccountAfterSettle = true;
  const accepted = await f.send(
    'control',
    { action: 'reconcile-rebalance', jobId: 'rebalance', portfolioKey: pairKey(ethNotionalPair) },
    'req-rec-reb-settled',
  );
  f.hooks.failAccountAfterSettle = false;
  assert.match(accepted.message, /读取超时或连接异常/);
  assert.doesNotMatch(accepted.message, /模拟入账后|secret-signed-url|deadbeef/);
  assert.equal(f.svc.status('control', 'req-rec-reb-settled', f.subject).state, 'accepted');
  const after = await f.svc.state('BINANCE', f.subject, { pair: ethNotionalPair });
  assert.equal(after.rebalance?.pending, null);
  assert.equal(after.ownedBySymbol?.[ethNotionalPair.legB.symbol], '-25');
});

test('P1-4: settle-leverage 人工核清带仓降杠杆后登记 settledMargin，防止 6 秒窗口内同户另一组合沿用旧余额双花保证金', async t => {
  // 全户可用保证金 $500
  const f = await createMultiPairFixture(t, '500');
  // BTC 开仓 10 个 @ $100 = $1,000 名义额（10x 杠杆，占 $100 保证金）
  const pBtc = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '10', slice: '10', capital: '500' }), f.subject);
  await f.send('start', { previewId: pBtc.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  await f.svc.tick();

  // 先浏览 ETH 使其缓存 6s 内 available=$500 快照
  await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });

  // BTC 单腿从 10x 降至 2x：额外占用保证金 = 1000 * (1/2 - 1/10) = $400，模拟网关超时留下 pendingLeverage
  const stBtc = await f.svc.state('BINANCE', f.subject, { pair: btcQtyPair });
  f.hooks.failSetLeverage = true;
  await f.send('leverage', {
    portfolioKey: pairKey(btcQtyPair),
    uid: f.account.uid,
    venue: 'GATE',
    symbol: btcQtyPair.legA.symbol,
    leverage: '2',
    expectedLeverage: '10',
    expectedPosition: '10',
    revision: stBtc.revision,
    positionVersion: stBtc.account!.positionVersion,
  }, 'req-lev-lower-timeout');
  f.hooks.failSetLeverage = false;
  // 远端杠杆已生效为 2x，但交易所账户余额快照在短窗口内仍滞后显示 available=$500
  f.account.leverageBySymbol![btcQtyPair.legA.symbol] = '2';
  f.account.leverage.GATE = '2';

  // 推进 125 秒满足 120 秒核实等待期，ETH 在核清前 1 秒读取了尚未扣减的 available=$500 快照
  f.advance(124_000);
  await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  f.advance(1_000);

  const stBeforeSettle = await f.svc.state('BINANCE', f.subject, { pair: btcQtyPair });
  await f.send('settle-leverage', {
    portfolioKey: pairKey(btcQtyPair),
    pendingRequestId: 'req-lev-lower-timeout',
    uid: f.account.uid,
    observed: '2',
    revision: stBeforeSettle.revision,
    positionVersion: stBeforeSettle.account!.positionVersion,
  }, 'req-settle-lev');
  assert.equal((await f.svc.state('BINANCE', f.subject, { pair: btcQtyPair })).pendingLeverage, null);

  // settle-leverage 后 6 秒保护窗内（不推进超过 6s），即使远端 available 仍滞后报 $500，因已登记 $400 settledMargin，ETH 预览/开仓需 ~$208 ($400+$208 > $500) 必须被拦截防双花！
  const pEth = await f.svc.preview(makePlan(ethQtyPair, 'open', { qty: '10', slice: '10', capital: '500' }), f.subject);
  await f.send('start', { previewId: pEth.previewId, portfolioKey: pairKey(ethQtyPair), mode: 'fok' }, 'req-eth-start-after-settle');
  const beforeCalls = f.placed.length;
  await f.svc.tick();
  assert.equal(f.placed.length, beforeCalls, 'ETH must not dispatch order double-spending settled leverage margin');
});

test('P1-5: verifyHandoffRebalanceConflict 外部全平交接同步撤销非 ADL 的 adl.arm、调仓授权与自动恢复，不锁死配对移除', async t => {
  const f = await createMultiPairFixture(t, '5000');
  // 建立两个配对，在次组 ETH 上建仓并开启 ADL 自动只减
  const pBtc = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '1', slice: '1' }), f.subject);
  await f.send('start', { previewId: pBtc.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  await f.svc.tick();

  const pEth = await f.svc.preview(makePlan(ethQtyPair, 'open', { qty: '10', slice: '10', capital: '5000' }), f.subject);
  await f.send('start', { previewId: pEth.previewId, portfolioKey: pairKey(ethQtyPair), mode: 'fok' });
  await f.svc.tick();

  await f.svc.pollAdl();
  const stEth = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  await f.send('rebalance-config', {
    portfolioKey: pairKey(ethQtyPair),
    bindingVersion: stEth.bindingVersion,
    revision: stEth.revision,
    authorizationEpoch: stEth.portfolio!.authorizationEpoch,
    config: { adl: true, pair: pairKey(ethQtyPair), positionVersion: stEth.account!.positionVersion },
  });
  assert.equal((await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair })).adl?.enabled, true);

  // 先平掉主组 BTC，确保稍后全户空仓交接不会涉及未平归属
  const pCloseBtc = await f.svc.preview(makePlan(btcQtyPair, 'close', { qty: '1', slice: '1' }), f.subject);
  await f.send('start', { previewId: pCloseBtc.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  await f.svc.tick();

  // 注入一笔普通（非 ADL）调仓冲突委托，并模拟全户外部全平满 120s
  const conflictText = `cx-reb-${randomUUID()}`;
  f.svc.close();
  const sharedStore = ledgerStore();
  const rootBook = openLedger(f.dir, () => {}, undefined, () => f.clock, undefined, sharedStore);
  const storeBook = openLedger(f.dir, () => {}, undefined, () => f.clock, undefined, sharedStore, digest(pairKey(ethQtyPair)), ethQtyPair);
  storeBook.update(s => {
    const reb = s.rebalance ?? emptyRebalanceState();
    reb.authorization = pairKey(ethQtyPair);
    reb.config = { ...reb.config, enabled: true };
    reb.pending = {
      intent: {
        venue: 'BINANCE',
        symbol: ethQtyPair.legB.symbol,
        side: 'SELL',
        qty: '2',
        price: '99.50',
        reduceOnly: false,
        orderType: 'LIMIT',
        tif: 'IOC',
        text: conflictText,
      },
      pair: ethQtyPair,
      targetLeg: 'legB',
      reason: 'conflict test',
      sentAt: f.clock - 200_000,
      orderId: '90088',
      filled: '0',
      updatedAt: f.clock - 150_000,
      orderUpdateAt: f.clock - 150_000,
      evidenceSeen: true,
      positive: false,
      conflict: true,
      reads: 2,
      baseOwned: '-10',
      action: 'add',
      nyDate: '2027-01-02',
      auto: false,
    };
    s.rebalance = reb;
    s.inBatch = true;
    if (s.job) {
      s.job.status = 'paused';
      s.job.autoResume = { attempts: 1, until: f.clock + 60_000 };
    }
  });
  storeBook.close();
  rootBook.close();

  f.account.positionsBySymbol = {};
  f.restart();
  f.advance(130_000);

  const ethBeforeHandoff = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  await f.send('control', {
    action: 'handoff-conflict',
    jobId: 'rebalance',
    portfolioKey: pairKey(ethQtyPair),
    uid: f.account.uid,
    revision: ethBeforeHandoff.revision,
    pendingText: conflictText,
    version: ethBeforeHandoff.portfolio!.handoffVersion,
  });

  const ethAfter = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  const ethRow = ethAfter.portfolio!.pairs.find(r => r.key === pairKey(ethQtyPair))!;
  assert.equal(ethRow.adl, false, 'non-ADL rebalance conflict handoff must disarm s.adl.arm');
  assert.equal(ethRow.rebalance, false);
  assert.equal(ethAfter.job?.status, 'stopped');
  assert.equal(ethAfter.job?.autoResume, undefined);

  // 因 s.adl.arm 已解除，移除空闲次组 ETH 必须成功（不再被隐藏的 s.adl.arm 永久锁死）
  await f.send('portfolio', {
    action: 'remove',
    pair: ethQtyPair,
    bindingVersion: ethAfter.bindingVersion,
    version: ethAfter.portfolio!.version,
  });
  const afterRemove = await f.svc.state('BINANCE', f.subject);
  assert.equal(afterRemove.portfolio!.pairs.some(r => r.key === pairKey(ethQtyPair)), false);
});

test('P1-6: 多配对另一组存在未决调杠杆或账本故障(dispatchBlocked)时，阻断其他组 resume/edit-plan/balancePreview(hedge)/rebalancePreview(add)', async t => {
  const f = await createMultiPairFixture(t, '5000');

  // BTC 建仓，ETH 建出单腿残腿（10 vs -6）以便测试 balancePreview(hedge/reduce) 及暂停任务 resume/edit-plan
  const pBtc = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '2', slice: '2' }), f.subject);
  await f.send('start', { previewId: pBtc.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  await f.svc.tick();

  let failEthSecondLeg = true;
  f.hooks.beforePlace = async intent => {
    if (failEthSecondLeg && intent.symbol === ethQtyPair.legB.symbol) {
      failEthSecondLeg = false;
      throw new OrderRejected('模拟对冲拒单造残腿');
    }
  };
  const pEth = await f.svc.preview(makePlan(ethQtyPair, 'open', { qty: '10', slice: '4' }), f.subject);
  const { jobId: ethJobId } = await f.send('start', { previewId: pEth.previewId, portfolioKey: pairKey(ethQtyPair), mode: 'fok' });
  await f.svc.tick();
  f.hooks.beforePlace = undefined;
  // 先停止 ETH 的自动残腿修复，保留 4 vs 0 残腿以允许 BTC 发起调杠杆命令
  await f.send('control', { action: 'pause', jobId: ethJobId, portfolioKey: pairKey(ethQtyPair) });

  // 1. BTC 产生未决调杠杆 pendingLeverage
  const stBtc = await f.svc.state('BINANCE', f.subject, { pair: btcQtyPair });
  f.hooks.failSetLeverage = true;
  await f.send('leverage', {
    portfolioKey: pairKey(btcQtyPair),
    uid: f.account.uid,
    venue: 'GATE',
    symbol: btcQtyPair.legA.symbol,
    leverage: '5',
    expectedLeverage: '10',
    expectedPosition: '2',
    revision: stBtc.revision,
    positionVersion: stBtc.account!.positionVersion,
  }, 'req-btc-pend-lev');
  f.hooks.failSetLeverage = false;

  // ETH 的 balancePreview('hedge') 必须在预览阶段 409 拒绝，而只减 balancePreview('reduce') 仍放行
  await assert.rejects(
    () => f.svc.balancePreview({ strategy: 'hedge', slippageBps: '20', pair: ethQtyPair, portfolioKey: pairKey(ethQtyPair) }, f.subject),
    /暂停增仓|杠杆/,
  );
  const bpReduce = await f.svc.balancePreview(
    { strategy: 'reduce', slippageBps: '20', pair: ethQtyPair, portfolioKey: pairKey(ethQtyPair) },
    f.subject,
  );
  assert.equal(bpReduce.reduceOnly, true);

  // 先用只减平衡消掉 ETH 残腿（4 -> 0），使 ETH 处于干净 paused 状态，测试 edit-plan 与 resume
  await f.send('balance', { previewId: bpReduce.previewId, portfolioKey: pairKey(ethQtyPair) });
  // 将 ETH 从 review 暂停/结清为 paused：重启或 reconcile 后转 paused/review，这里直接在 BTC 调杠杆挂起期间测开启新组调仓预览 add 及暂停开仓任务 resume
  const stEthReview = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  await f.send('control', { action: 'reconcile', jobId: ethJobId, portfolioKey: pairKey(ethQtyPair) });
  const stEthPaused = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  assert.equal(stEthPaused.job?.status, 'paused');

  await assert.rejects(
    () => f.send('control', {
      action: 'edit-plan',
      jobId: ethJobId,
      portfolioKey: pairKey(ethQtyPair),
      mode: 'fok',
      uid: f.account.uid,
      revision: stEthPaused.revision,
      bindingVersion: stEthPaused.bindingVersion,
      remaining: '10',
      qty: '12',
      slice: '4',
      intervalSec: 10,
      spreadBps: '-100',
      slippageBps: '20',
    }),
    /暂停增仓|杠杆/,
  );
  await assert.rejects(
    () => f.send('control', {
      action: 'resume',
      jobId: ethJobId,
      portfolioKey: pairKey(ethQtyPair),
      mode: 'fok',
      uid: f.account.uid,
      revision: stEthPaused.revision,
      remaining: '10',
    }),
    /暂停增仓|杠杆/,
  );

  // 核清 BTC 杠杆后，制造 BTC 账本落盘故障（dispatchBlocked === true），验证 ETH 的 resume 被阻断
  f.account.leverageBySymbol![btcQtyPair.legA.symbol] = '5';
  f.account.leverage.GATE = '5';
  f.advance(5_000);
  await f.svc.tick();
  assert.equal((await f.svc.state('BINANCE', f.subject, { pair: btcQtyPair })).pendingLeverage, null);

  const pBtc2 = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '2', slice: '2', gateLeverage: '5', legALeverage: '5' }), f.subject);
  await f.send('start', { previewId: pBtc2.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    f.hooks.beforePlace = async intent => {
      if (intent.symbol === btcQtyPair.legA.symbol) {
        db.exec("CREATE TRIGGER fail_btc_ledger BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'disk error'); END;");
      }
    };
    await f.svc.tick();
    db.exec('DROP TRIGGER fail_btc_ledger');
  } finally {
    f.hooks.beforePlace = undefined;
    db.close();
  }
  assert.equal(f.svc.readonlyState().ledgerBlocked, true);

  const stEthWhileBlocked = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  await assert.rejects(
    () => f.send('control', {
      action: 'resume',
      jobId: ethJobId,
      portfolioKey: pairKey(ethQtyPair),
      mode: 'fok',
      uid: f.account.uid,
      revision: stEthWhileBlocked.revision,
      remaining: '10',
    }),
    /全户风险或持仓归属尚未核实/,
  );
});

test('P1-7: 通用双腿一键平衡在并发队列等待期间检测到同量换仓(positionEpoch/latestAccount)立即阻断发单并回收预留', async t => {
  const f = await createMultiPairFixture(t, '5000');
  // 限制全户并发发单数为 1，使 ETH 一键平衡在 place() 排队等待 BTC 发单完成
  const st0 = await f.svc.state('BINANCE', f.subject);
  await f.send('portfolio', {
    action: 'limits',
    limits: { concurrency: 1, maxPairUsd: '0', maxTotalUsd: '0' },
    bindingVersion: st0.bindingVersion,
    version: st0.portfolio!.version,
  });

  // ETH 制造单腿残腿（4 vs 0）
  let rejectEthHedge = true;
  f.hooks.beforePlace = async intent => {
    if (rejectEthHedge && intent.symbol === ethQtyPair.legB.symbol) {
      rejectEthHedge = false;
      throw new OrderRejected('模拟对冲拒单');
    }
  };
  const pEth = await f.svc.preview(makePlan(ethQtyPair, 'open', { qty: '4', slice: '4' }), f.subject);
  await f.send('start', { previewId: pEth.previewId, portfolioKey: pairKey(ethQtyPair), mode: 'fok' });
  await f.svc.tick();
  f.hooks.beforePlace = undefined;

  const bpEth = await f.svc.balancePreview(
    { strategy: 'hedge', slippageBps: '20', pair: ethQtyPair, portfolioKey: pairKey(ethQtyPair) },
    f.subject,
  );

  // 启动 BTC 占用唯一并发发单槽位
  const pBtc = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '2', slice: '2' }), f.subject);
  await f.send('start', { previewId: pBtc.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });

  let releaseBtc!: () => void;
  let btcEntered!: () => void;
  const btcInPlace = new Promise<void>(resolve => { btcEntered = resolve; });
  const btcBarrier = new Promise<void>(resolve => { releaseBtc = resolve; });
  f.hooks.beforePlace = async intent => {
    if (intent.symbol === btcQtyPair.legA.symbol) {
      btcEntered();
      await btcBarrier;
    }
  };

  const tickTask = f.svc.tick();
  await btcInPlace;

  // ETH 发起一键平衡，进入 risk.dispatch 排队等待；排队期间外部发生同量换仓（数量仍为 4，但 positionId 从 20001 变为 29999）并被一次状态读取观察到！
  const balanceTask = f.send('balance', { previewId: bpEth.previewId, portfolioKey: pairKey(ethQtyPair) }, 'req-eth-queued-bal');
  await new Promise(resolve => setImmediate(resolve));
  f.advance(100);
  f.posIds[ethQtyPair.legA.symbol] = ['29999', String(f.clock)];
  await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });

  f.hooks.beforePlace = undefined;
  releaseBtc();
  await tickTask;

  await assert.rejects(balanceTask, /持仓身份已变化/);
  assert.equal(f.placed.some(o => o.text.startsWith('cx-bh-')), false, 'swapped position must never dispatch generic balance order');
  const ethAfter = await f.svc.state('BINANCE', f.subject, { pair: ethQtyPair });
  assert.equal(ethAfter.job?.pending, null);
  assert.equal(Number(ethAfter.portfolio?.reservedUsd ?? '0'), 0);
});

test('P2-8: funding-history 短页 total>实收与掉头标记不完整，opening-history 跨页 total 掉头/篡改阻断成本确认', async () => {
  const pair = legacyKoruPair('BINANCE');
  const uid = '7878787878';
  const start = 1780000000000;
  const period = start + 100_000;

  // 1. funding-history: 第 1 页返回 1 条 (< 1000 短页) 但 headers.total = 3 -> 立即标记 complete=false 并停止翻第 2 页
  let fundingCalls = 0;
  const shortTruncated = await readFundingHistory({
    pair,
    scope: 'primary',
    account: null,
    currentSettlementsOnly: false,
    executions: new Map(),
    from: start,
    to: start + 500_000,
    observedAt: start + 500_000,
    ledger: { bindingVersion: 'v1', binding: { uid }, bindingExecFloor: 0 } as never,
    check() {},
    api: {
      fundingPage: async (_from: number, _to: number, _page: number, symbol?: string) => {
        if (symbol) {
          return {
            rows: [],
            headers: { total: 0, limit: 1000, offset: 0, headerInvalid: false, hasContentRange: false },
          };
        }
        fundingCalls++;
        return {
          rows: [{
            id: 'bill-1',
            user_id: uid,
            coin: 'USDT',
            statement_type: 'FUNDING_FEE',
            change: '0.5',
            symbol: pair.legA.symbol,
            exchange_type: pair.legA.venue,
            business_id: `101_${period}`,
            create_time: String(period + 1000),
          }],
          headers: { total: 3, limit: 1000, offset: 0, headerInvalid: false, hasContentRange: false },
        };
      },
    } as unknown as CrossExClient,
  }, 'display');
  assert.equal(shortTruncated.complete, false);
  assert.equal(fundingCalls, 1, 'must not issue bogus page=2 after truncated short page 1');

  // 2. opening-history: 第 1 页满 100 条且上报 total=150，第 2 页掉头 total=null（仅回 10 条） -> 标记「交易所分页信息不一致」
  const job: Job = {
    id: 'open-job-total',
    plan: {
      mode: 'maker', action: 'open', short: 'BINANCE', qty: '10', slice: '10',
      intervalSec: 1, spreadBps: '0', slippageBps: '10', capital: '1000',
      gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0',
    },
    done: '10',
    status: 'completed',
    message: '',
    batches: 1,
    nextAt: null,
    createdAt: 1,
    validUntil: 100_000,
    updatedAt: 2000,
    pending: null,
    lastOrders: [],
  };
  const openOrders: Order[] = [
    {
      venue: 'GATE', side: 'BUY', tif: 'POC', price: '10', average: '10',
      qty: '10', filled: '10', reduceOnly: false, terminal: true, status: 'FILLED',
      id: 'g-1', text: 'koru-m-11111111-2222-3333-4444-555555555555', at: 1000,
    },
    {
      venue: 'BINANCE', side: 'SELL', tif: 'IOC', orderType: 'MARKET', price: '', average: '10',
      qty: '10', filled: '10', reduceOnly: false, terminal: true, status: 'FILLED',
      id: 'b-1', text: 'koru-i-11111111-2222-3333-4444-555555555555-0123456789abcdef', at: 1005,
    },
  ];
  const scan = createOpeningScan(job, openOrders);
  const api = {
    historyPage: async (_kind: HistoryKind, venue: Venue, page: number): Promise<HistoryPageReply> => {
      if (venue === 'BINANCE') {
        const row: Trade = { venue, id: 'bt-1', orderId: 'b-1', qty: '10', price: '10', side: 'SELL', at: 1005, fee: '0.01', feeCoin: 'USDT' };
        return { rows: [row], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
          headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false } };
      }
      if (page === 1) {
        const filler: Trade[] = Array.from({ length: 100 }, (_, i) => ({
          venue, id: `other-${i}`, orderId: 'unrelated', qty: '1', price: '10', side: 'BUY', at: 900, fee: '0.01', feeCoin: 'USDT',
        }));
        return { rows: filler, rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0,
          headers: { total: 150, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false } };
      }
      const targetFill: Trade = { venue, id: 'gt-1', orderId: 'g-1', qty: '10', price: '10', side: 'BUY', at: 1000, fee: '0.01', feeCoin: 'USDT' };
      return { rows: [targetFill], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
        headers: { total: null, offset: 100, limit: 100, headerInvalid: false, hasContentRange: false } }; // 掉头 total=null 且 101 < 150
    },
  } as CrossExClient;
  await scan.advance(api, () => true, Date.now);
  const openRes = scan.result('bv-1', 1);
  assert.equal(openRes.issue, '交易所分页信息不一致');
  assert.equal(openRes.summary?.totalCostUsdt, null);
});

test('P1-9: 多配对 readonlyState 与 MCP risk_summary 正确识别共享合约多组合持仓，不误报 nonTargetPosition 且不漏次组调仓冲突与待核告警', async t => {
  const f = await createMultiPairFixture(t, '10000');
  // 共享 GATE_FUTURE_BTC_USDT LONG 的两个组合：Pair 1 (BTC/BTC 1/-1) 与 Pair 2 (BTC/ETH 2/-2)
  const sharedEthShortPair: PairConfig = {
    id: 'shared-btc-eth',
    ratioMode: 'qty',
    ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
  };

  const p1 = await f.svc.preview(makePlan(btcQtyPair, 'open', { qty: '1', slice: '1' }), f.subject);
  await f.send('start', { previewId: p1.previewId, portfolioKey: pairKey(btcQtyPair), mode: 'fok' });
  await f.svc.tick();

  const p2 = await f.svc.preview(makePlan(sharedEthShortPair, 'open', { qty: '2', slice: '2' }), f.subject);
  await f.send('start', { previewId: p2.previewId, portfolioKey: pairKey(sharedEthShortPair), mode: 'fok' });
  await f.svc.tick();

  const now = f.clock;
  const isoNow = new Date(now).toISOString();
  const buildMcpState = () => {
    const projected = JSON.parse(JSON.stringify(readTokenCrossExStateView(f.svc.readonlyState()))) as Record<string, unknown>;
    projected.accountId = 'acct-88001abc'; // 模拟 read-token 脱敏后的账户别名
    projected.now = Date.now();
    return projected;
  };
  const runRiskSummary = async (crossState: unknown) => {
    const realNow = Date.now();
    const get: Get = async path => {
      if (path.startsWith('/api/asset/positions?')) {
        return { schemaVersion: 1, generatedAt: new Date(realNow).toISOString(), exchanges: [] };
      }
      if (path === '/api/varlighter/arb') {
        return { now: realNow, guardian: { enabled: true, triggerPct: 75, activeVenues: [] } };
      }
      if (path === '/api/crossex/state') return crossState;
      throw new Error(`unexpected path ${path}`);
    };
    return JSON.parse(JSON.stringify(await portfolioAnalysis('risk_summary', {}, get,)));
  };

  // 1. 两组共享合约均完全配平时，不得把次组持仓或共享腿合计值误报为 nonTargetPosition 或 quantity 失衡
  const healthyOut = await runRiskSummary(buildMcpState());
  assert.equal(healthyOut.risks.crossEx.pair.imbalance, 'matched');
  assert.equal(healthyOut.risks.crossEx.pair.nonTarget, false);
  assert.deepEqual(healthyOut.risks.crossEx.alerts, []);
  void isoNow;

  // 2. 当主组处于 running 且正常，而次组存在 rebalance.pending (conflict: true) 及 status: 'review' 时，readonlyState 与 MCP 必须完整告警
  const corrupted = buildMcpState();
  // 模拟主组 running，次组在 portfolio.pairs 中处于 review，且次组 rebalance.pending.conflict = true 被聚合到顶层 rebalance.pending
  corrupted.job = { ...(corrupted.job as Record<string, unknown>), status: 'running' };
  corrupted.rebalance = {
    config: DEFAULT_REBALANCE_CONFIG,
    lastAutoNyDate: null,
    lastAutoAt: null,
    lastResult: null,
    pending: {
      symbol: sharedEthShortPair.legB.symbol,
      side: 'SELL',
      qty: '1',
      filled: '0',
      orderId: 'ord-c',
      clientOrderId: 'cx-reb-c',
      reduceOnly: false,
      conflict: true,
      sentAt: Date.now() - 5000,
      action: 'add',
    },
  };
  const pairsList = ((corrupted.portfolio as { pairs: Record<string, unknown>[] }).pairs);
  const peerRow = pairsList.find(r => r.legB === sharedEthShortPair.legB.symbol)!;
  peerRow.status = 'review';
  peerRow.ownedB = '-1'; // 次组 2 vs -1 失衡！
  (corrupted.ownedBySymbol as Record<string, string>)[sharedEthShortPair.legB.symbol] = '-1';

  const alertOut = await runRiskSummary(corrupted);
  assert.equal(alertOut.risks.crossEx.pair.imbalance, 'quantity');
  assert.ok(alertOut.risks.crossEx.alerts.includes('conflict'), 'must detect rebalance.pending.conflict');
  assert.ok(alertOut.risks.crossEx.alerts.includes('pendingRebalance'), 'must detect pendingRebalance');
  assert.ok(alertOut.risks.crossEx.alerts.includes('review'), 'must detect secondary pair review status');

  // 3. [#17.3] 主组为 notional 配比（legImbalance 原本为 null）时，不吞掉主组自身 residual、次组 peerImbalance 与 nonTargetPosition
  const notionalBase = buildMcpState();
  notionalBase.activePair = ethNotionalPair;
  const notionalPairs = (notionalBase.portfolio as { pairs: Record<string, unknown>[] }).pairs;
  notionalPairs.push({
    pairKey: pairKey(ethNotionalPair),
    sideA: 'LONG',
    sideB: 'SHORT',
    ratio: '1',
    ratioMode: 'notional',
    legA: ethNotionalPair.legA.symbol,
    legB: ethNotionalPair.legB.symbol,
    ownedA: '10',
    ownedB: '-10',
    status: 'completed',
    message: null,
    done: '10',
    pending: false,
    residual: false,
    adl: false,
    rebalance: false,
    exposureUsd: '2000.00',
    pnlUsd: '0.00',
  });
  (notionalBase.ownedBySymbol as Record<string, string>)[ethNotionalPair.legA.symbol] = '10';
  (notionalBase.ownedBySymbol as Record<string, string>)[ethNotionalPair.legB.symbol] = '-3'; // shared -2 + -10 = -12 正常；先设 -12 测次组失衡与 nonTarget
  (notionalBase.ownedBySymbol as Record<string, string>)[sharedEthShortPair.legB.symbol] = '-12';

  // 3a) 次组出现单腿残腿（2 vs 0）时，主组虽为 notional (imbalance=null)，仍须上报次组 single_leg
  const notionalWithPeerResidual = structuredClone(notionalBase);
  const peerInNotional = (notionalWithPeerResidual.portfolio as { pairs: Record<string, unknown>[] }).pairs
    .find(r => r.pairKey === pairKey(btcQtyPair))!;
  peerInNotional.ownedB = '0';
  (notionalWithPeerResidual.ownedBySymbol as Record<string, string>)[btcQtyPair.legB.symbol] = '0';
  const peerResidualOut = await runRiskSummary(notionalWithPeerResidual);
  assert.equal(peerResidualOut.risks.crossEx.pair.imbalance, 'single_leg');

  // 3b) 主组为 notional 且存在未归属第三合约仓位时，imbalance 须报 non_target 且触发 nonTargetPosition 告警
  const notionalWithRogue = structuredClone(notionalBase);
  (notionalWithRogue.ownedBySymbol as Record<string, string>).BYBIT_FUTURE_SOL_USDT = '5';
  const rogueOut = await runRiskSummary(notionalWithRogue);
  assert.equal(rogueOut.risks.crossEx.pair.imbalance, 'non_target');
  assert.ok(rogueOut.risks.crossEx.alerts.includes('nonTargetPosition'));

  // 3c) 主组为 notional 且自身 row.residual === true（如方向/残缺）时，imbalance 不得留空为 null
  const notionalSelfResidual = structuredClone(notionalBase);
  const selfRow = (notionalSelfResidual.portfolio as { pairs: Record<string, unknown>[] }).pairs
    .find(r => r.pairKey === pairKey(ethNotionalPair))!;
  selfRow.residual = true;
  const selfResidualOut = await runRiskSummary(notionalSelfResidual);
  assert.equal(selfResidualOut.risks.crossEx.pair.imbalance, 'quantity');

  // 3d) portfolio.readonlyState(): 主组有普通待核调仓 (conflict: false) 且次组有冲突待核调仓 (conflict: true) 时，优先暴露 conflict: true
  f.svc.close();
  const store = ledgerStore();
  const root = openLedger(f.dir, () => {}, undefined, () => f.clock, undefined, store);
  const sub = openLedger(f.dir, () => {}, undefined, () => f.clock, undefined, store, digest(pairKey(sharedEthShortPair)), sharedEthShortPair);
  const mkPending = (sym: string, isConflict: boolean) => ({
    intent: {
      venue: 'BINANCE' as const,
      symbol: sym,
      side: 'SELL' as const,
      qty: '1',
      price: '99.50',
      reduceOnly: false,
      orderType: 'LIMIT' as const,
      tif: 'IOC' as const,
      text: `cx-reb-${randomUUID()}`,
    },
    pair: sharedEthShortPair,
    targetLeg: 'legB' as const,
    reason: 'pending test',
    sentAt: f.clock - 1000,
    orderId: '91001',
    filled: '0',
    updatedAt: f.clock - 500,
    orderUpdateAt: f.clock - 500,
    evidenceSeen: isConflict,
    positive: false,
    conflict: isConflict,
    reads: 0,
    baseOwned: '-1',
    action: 'add' as const,
    nyDate: '2027-01-02',
    auto: false,
  });
  root.update(s => {
    const reb = s.rebalance ?? emptyRebalanceState();
    reb.pending = mkPending(btcQtyPair.legB.symbol, false);
    s.rebalance = reb;
  });
  sub.update(s => {
    const reb = s.rebalance ?? emptyRebalanceState();
    reb.pending = mkPending(sharedEthShortPair.legB.symbol, true);
    s.rebalance = reb;
  });
  sub.close();
  root.close();
  f.restart();
  assert.equal(f.svc.readonlyState().rebalance?.pending?.conflict, true, 'conflicting secondary rebalance must not be masked by primary pending rebalance');
});
