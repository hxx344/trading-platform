// DEX 价差一键平净仓（docs/dexspread.md 第 76 节）专项测试：
// 1) 多片同向 l2_band 合并平净仓：1 笔并发 reduceOnly 汇总单、跳过 perTradeUsd/INTENT_MAX_AGE_MS/盈利门禁、deleteLive 零幻象、净盈亏与手续费守恒；
// 2) 部分成交尾量兜底：前段切片按 manual 结清，剩余未平切片同事务转入 closing (manual) 宽滑点重试并平净；
// 3) 0 成交转 closing (manual)、缺报价 waitQuote 恢复后平净、孤儿配对（pairOf=null）仍可正常平净；
// 4) 单腿不对称成交：跳过 parallelShort 盈利门槛直接走 settle reduceOnly 修复补平；
// 5) 不平衡/含 singleLeg 多片组回退单事务批量 closing (manual)，单切片退化 requestClose 不建载体；
// 6) 失败拒绝路径（404/400/409）、command-store 回执写失败原子回滚、崩溃重启续做恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { createDexCommandStore } from '../src/dex/command-store.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';
import {
  DEFAULT_LIVE_SETTINGS,
  LIVE_EXEC_BRAKES_KEY,
  LIVE_SETTINGS_KEY,
  LiveError,
  createLiveTrader,
  type LivePosition,
} from '../src/varlighter/live.ts';
import { accountHashOf, type LiveKeys } from '../src/varlighter/livekeys.ts';
import { pairKey, type LegInfo, type LiveVenue, type PairInfo, type VenueId } from '../src/varlighter/model.ts';
import type { OrderOutcome, ResolveOutcome, VenueOrder, VenueTrader } from '../src/varlighter/orders.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import type { Direction } from '../src/varlighter/strategy.ts';

const T0 = Date.parse('2026-12-10T15:00:00Z');
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';
const AGENT_PK = '0x' + '22'.repeat(32);
const KEYS: LiveKeys = { entropy: { address: MAIN_ADDR, privateKey: AGENT_PK } };
const hashOf = (venue: LiveVenue) => accountHashOf(venue, KEYS)!;

const legInfo = (venue: VenueId, symbol: string, id: number, sizeDecimals = 2): LegInfo => ({
  venue,
  symbol,
  market: {
    venue,
    symbol,
    name: symbol,
    id,
    coin: venue === 'xyz' ? `xyz:${symbol}` : `io:${symbol}`,
    mark: 100,
    index: 100,
    fundingHourly: 0,
    sizeDecimals,
    priceDecimals: 2,
    minBase: 10 ** -sizeDecimals,
    minQuote: 10,
    takerFeeBps: venue === 'xyz' ? 0.9 : 0.2,
    growthMode: 'enabled',
  },
});

const NVDA: PairInfo = {
  key: pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' }),
  symbol: 'NVDA',
  name: 'NVDA',
  kind: 'equity',
  identity: 'verified',
  gapBps: 0,
  ratio: 1,
  custom: false,
  note: '',
  a: legInfo('xyz', 'NVDA', 1),
  b: legInfo('entropy', 'NVDA', 2),
};

const AAPL: PairInfo = {
  ...NVDA,
  key: pairKey({ venue: 'xyz', symbol: 'AAPL' }, { venue: 'entropy', symbol: 'AAPL' }),
  symbol: 'AAPL',
  name: 'AAPL',
  a: legInfo('xyz', 'AAPL', 3),
  b: legInfo('entropy', 'AAPL', 4),
};

const RATIO10: PairInfo = {
  ...NVDA,
  key: pairKey({ venue: 'xyz', symbol: 'R10' }, { venue: 'entropy', symbol: 'R10' }),
  symbol: 'R10',
  name: 'R10',
  ratio: 10,
  a: legInfo('xyz', 'R10', 5, 2),
  b: legInfo('entropy', 'R10', 6, 0),
};

interface SentOrder {
  venue: LiveVenue;
  coin: string;
  side: 'buy' | 'sell';
  qty: number;
  limit: number;
  reduceOnly: boolean;
  clientId: number;
  batch: boolean;
}

function makeSlice(id: string, opts: {
  pair?: PairInfo;
  direction?: Direction;
  openedAt?: number;
  qtyA?: number;
  qtyB?: number;
  exitQtyA?: number;
  exitQtyB?: number;
  priceA?: number;
  priceB?: number;
  state?: LivePosition['state'];
  closeReason?: string | null;
  singleLeg?: boolean;
  accountHashA?: string;
  accountHashB?: string;
  partialClose?: { aTargetExit: number; bTargetExit: number };
  l2Band?: boolean;
} = {}): LivePosition {
  const pair = opts.pair ?? NVDA;
  const direction = opts.direction ?? 'a_cheap';
  const openedAt = opts.openedAt ?? T0;
  const qtyA = opts.qtyA ?? 3;
  const qtyB = opts.qtyB ?? 3;
  const exitQtyA = opts.exitQtyA ?? 0;
  const exitQtyB = opts.exitQtyB ?? 0;
  const priceA = opts.priceA ?? 100;
  const priceB = opts.priceB ?? 100.2;
  const sideA = direction === 'a_cheap' ? 'buy' : 'sell';
  const sideB = direction === 'a_cheap' ? 'sell' : 'buy';
  return {
    id,
    paperId: id,
    symbol: pair.key,
    direction,
    ratio: pair.ratio,
    state: opts.state ?? 'open',
    step: 'settle',
    openMode: 'parallel_ioc',
    openedAt,
    updatedAt: openedAt,
    closedAt: null,
    a: {
      venue: pair.a.venue as LiveVenue,
      accountHash: opts.accountHashA ?? hashOf(pair.a.venue as LiveVenue),
      symbol: pair.a.market.coin!,
      side: sideA,
      qty: qtyA,
      entryQuote: qtyA * priceA,
      exitQty: exitQtyA,
      exitQuote: exitQtyA * priceA,
      feesUsd: 0.03,
      estimated: false,
      market: pair.a.market,
      code: pair.a.symbol,
    },
    b: {
      venue: pair.b.venue as LiveVenue,
      accountHash: opts.accountHashB ?? hashOf(pair.b.venue as LiveVenue),
      symbol: pair.b.market.coin!,
      side: sideB,
      qty: qtyB,
      entryQuote: qtyB * priceB,
      exitQty: exitQtyB,
      exitQuote: exitQtyB * priceB,
      feesUsd: 0.01,
      estimated: false,
      market: pair.b.market,
      code: pair.b.symbol,
    },
    plan: { qty: qtyA, limit: priceA, bQty: qtyB, bLimit: priceB, expected: priceA, bExpected: priceB },
    pending: null,
    tries: 0,
    retryAt: 0,
    closeReason: opts.closeReason ?? null,
    ...(opts.partialClose && { partialClose: opts.partialClose }),
    singleLeg: opts.singleLeg ?? false,
    netUsd: null,
    note: '',
    strategy: {
      notionalUsd: Math.round(Math.max((qtyA - exitQtyA) * priceA, (qtyB - exitQtyB) * priceB) * 100) / 100,
      entrySpread: 20,
      entryBaseline: 0,
      entryRegime: 'rth',
      aFeeBps: 0.9,
      bFeeBps: 0.2,
      estimated: false,
      arb: true,
      ...(opts.l2Band === false
        ? {}
        : {
            l2Band: true,
            clipPolicy: {
              isArb: true,
              profile: 'l2_band' as const,
              inventoryMode: 'rolling' as const,
              maxPairNotionalUsd: 2000,
              maxClipsPerPair: 8,
              clipCooldownMs: 1_000,
            },
          }),
    },
  };
}

function createHarness(t: test.TestContext, opts: {
  perTradeUsd?: number;
  orphanPair?: boolean;
  verifyEntropyFail?: boolean;
  missPauseCount?: number;
} = {}) {
  const dir = makeTempDir('dex-net-close-');
  const dbPath = path.join(dir, 'varlighter.sqlite');
  let store = openVarLighterStore(dbPath);
  t.after(() => {
    store.close();
    removeTempDir(dir);
  });

  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: true,
    pairs: [NVDA.key, AAPL.key, RATIO10.key],
    limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: opts.perTradeUsd ?? 300, maxOpen: 2, slippageBps: 20 },
  }, T0);
  if (opts.missPauseCount !== undefined) {
    store.setState(LIVE_EXEC_BRAKES_KEY, { missPauseCount: opts.missPauseCount, missPauseSec: 600 }, T0);
  }

  let clock = T0 + 10_000;
  let currentKeys: LiveKeys = KEYS;
  const sent: SentOrder[] = [];
  const quotes = new Map<string, { bid: number; ask: number } | null>([
    ['xyz:NVDA', { bid: 100.1, ask: 100.12 }],
    ['entropy:NVDA', { bid: 100.05, ask: 100.07 }],
    ['xyz:AAPL', { bid: 200.1, ask: 200.12 }],
    ['entropy:AAPL', { bid: 200.0, ask: 200.02 }],
    ['xyz:R10', { bid: 100.1, ask: 100.12 }],
    ['entropy:R10', { bid: 10.0, ask: 10.01 }],
  ]);
  const positions: Record<string, number> = {};
  let placeScript: ((order: VenueOrder, venue: LiveVenue, batch: boolean) => OrderOutcome) | null = null;
  let resolveScript: ((order: { clientId: number; venue: LiveVenue }) => ResolveOutcome) | null = null;

  const makeTrader = (venue: LiveVenue): VenueTrader => {
    const runOne = (order: VenueOrder, batch: boolean): OrderOutcome => {
      const coin = order.market.coin ?? order.market.symbol;
      const q = quotes.get(`${order.market.venue}:${order.market.symbol}`);
      const marketPx = q ? (order.side === 'buy' ? q.ask : q.bid) : order.limit;
      sent.push({ venue: order.market.venue as LiveVenue, coin, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, clientId: order.clientId, batch });
      const out = placeScript
        ? placeScript(order, order.market.venue as LiveVenue, batch)
        : { kind: 'done' as const, filledQty: order.qty, avgPrice: marketPx, note: '成交' };
      if (out.kind === 'done' && out.filledQty > 0) {
        positions[coin] = (positions[coin] ?? 0) + (order.side === 'buy' ? out.filledQty : -out.filledQty);
      }
      return out;
    };
    return {
      async place(order) { return runOne(order, false); },
      async placeBatch(orders) { return orders.map(order => runOne(order, true)); },
      async resolve(order) {
        if (resolveScript) return resolveScript({ clientId: order.clientId, venue });
        return { kind: 'absent', reason: '无此单' };
      },
    };
  };

  const makeLive = () => createLiveTrader({
    store,
    keys: {
      read: () => ({ keys: currentKeys, problem: null }),
      view: () => ({ lighter: false, rh: false, entropy: Boolean(currentKeys.entropy), xyz: Boolean(currentKeys.xyz), entropy_scalp: false }),
      accounts: () => (currentKeys.entropy ? { entropy: { address: currentKeys.entropy.address } } : {}),
      set() {},
      remove() {},
    },
    account: venue => {
      if (venue === 'entropy' || venue === 'xyz') {
        return {
          at: clock,
          snapshot: {
            collateral: 50_000,
            available: 40_000,
            equity: 50_000,
            positions: Object.entries(positions).filter(([, qty]) => Math.abs(qty) > 1e-8).map(([symbol, qty]) => ({ symbol, size: qty, entryPrice: 100, valueUsd: Math.abs(qty) * 100 })),
          },
        };
      }
      return null;
    },
    pairOf: key => {
      if (opts.orphanPair) return undefined;
      if (key === NVDA.key) return NVDA;
      if (key === AAPL.key) return AAPL;
      if (key === RATIO10.key) return RATIO10;
      return undefined;
    },
    quote: info => {
      const q = quotes.get(`${info.venue}:${info.symbol}`);
      return q ? { ...q, at: clock, changedAt: clock } : null;
    },
    trader: makeTrader,
    verifyEntropy: opts.verifyEntropyFail ? async () => { throw new Error('verifyEntropy 不应挡住手动减险'); } : undefined,
    venueProblem: () => null,
    takerFeeBps: info => info.market.takerFeeBps ?? 0,
    readAccount: async venue => {
      if (venue === 'entropy' || venue === 'xyz') {
        return {
          collateral: 50_000,
          available: 40_000,
          equity: 50_000,
          positions: Object.entries(positions).filter(([, qty]) => Math.abs(qty) > 1e-8).map(([symbol, qty]) => ({ symbol, size: qty, entryPrice: 100, valueUsd: Math.abs(qty) * 100 })),
        };
      }
      throw new Error('未配置');
    },
    signalFor: () => new AbortController().signal,
    now: () => clock,
    log: () => {},
  });

  return {
    dir,
    dbPath,
    get store() { return store; },
    reopenStore() {
      store.close();
      store = openVarLighterStore(dbPath);
      return store;
    },
    sent,
    quotes,
    positions,
    setClock(next: number) { clock = next; },
    advanceClock(ms: number) { clock += ms; },
    setKeys(next: LiveKeys) { currentKeys = next; },
    setPlaceScript(fn: typeof placeScript) { placeScript = fn; },
    setResolveScript(fn: typeof resolveScript) { resolveScript = fn; },
    makeLive,
  };
}

test('多片同向 l2_band 一键平净仓：1 笔并发 reduceOnly 汇总单、跳过 perTradeUsd 与 verifyEntropy、零幻象行且账目守恒', async t => {
  const h = createHarness(t, { perTradeUsd: 300, verifyEntropyFail: true });
  // 3 片合计 9 NVDA (~$900 > perTradeUsd $300)，其中 s2 已部分平掉 1 股
  h.store.saveLive(makeSlice('s1', { openedAt: T0, qtyA: 3, qtyB: 3, priceA: 100.0, priceB: 100.3 }));
  h.store.saveLive(makeSlice('s2', { openedAt: T0 + 1_000, qtyA: 4, qtyB: 4, exitQtyA: 1, exitQtyB: 1, priceA: 100.1, priceB: 100.4 }));
  h.store.saveLive(makeSlice('s3', { openedAt: T0 + 2_000, qtyA: 3, qtyB: 3, priceA: 100.2, priceB: 100.5 }));
  h.positions['xyz:NVDA'] = 9;
  h.positions['io:NVDA'] = -9;

  const live = h.makeLive();
  const res = live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['s3', 's1', 's2'] });
  assert.equal(res.ok, true);
  assert.equal(res.count, 3);
  assert.ok(res.carrierId);

  await live.idle();

  // 仅发出 1 组并发双腿 reduceOnly 汇总单（共 2 条订单，不是 6 条！）
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent.every(item => item.reduceOnly === true && item.batch === true), true);
  const aOrd = h.sent.find(item => item.coin === 'xyz:NVDA')!;
  const bOrd = h.sent.find(item => item.coin === 'io:NVDA')!;
  assert.equal(aOrd.side, 'sell');
  assert.equal(aOrd.qty, 9);
  assert.equal(bOrd.side, 'buy');
  assert.equal(bOrd.qty, 9);

  // 全部切片按 manual 结清，载体单已通过 deleteLive 删除，零幻象已平记录
  assert.equal(live.active().length, 0);
  const closed = h.store.liveClosed(20);
  assert.deepEqual(closed.map(item => item.id).sort(), ['s1', 's2', 's3']);
  assert.equal(closed.every(item => item.closeReason === 'manual'), true);
  assert.equal(closed.some(item => item.id === res.carrierId), false, '载体单不应残留为已平记录');
  assert.equal(Math.abs(h.positions['xyz:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['io:NVDA']!), 0);

  // 验证 3 片平仓成交金额与手续费 100% 守恒（等于 9 * 平仓价）
  const exitQuoteA = closed.reduce((sum, item) => sum + item.a.exitQuote, 0);
  const exitQuoteB = closed.reduce((sum, item) => sum + item.b.exitQuote, 0);
  // s2 原有 exitQty=1 * 100.1 / 100.4 + 汇总单 9 * 100.1 / 100.07
  assert.ok(Math.abs(exitQuoteA - (100.1 + 9 * 100.1)) < 1e-6);
  assert.ok(Math.abs(exitQuoteB - (100.4 + 9 * 100.07)) < 1e-6);
});

test('部分成交尾量兜底：前段切片按 manual 结清，剩余切片同事务直接转 closing (manual) 并由宽滑点补平', async t => {
  const h = createHarness(t, { perTradeUsd: 300 });
  h.store.saveLive(makeSlice('p1', { openedAt: T0, qtyA: 3, qtyB: 3 }));
  h.store.saveLive(makeSlice('p2', { openedAt: T0 + 1_000, qtyA: 3, qtyB: 3 }));
  h.store.saveLive(makeSlice('p3', { openedAt: T0 + 2_000, qtyA: 4, qtyB: 4 }));
  h.positions['xyz:NVDA'] = 10;
  h.positions['io:NVDA'] = -10;

  // 第一枪汇总单仅对称成交 60%（6 股），后续 closing 补单全成
  let phase = 0;
  h.setPlaceScript((order, _venue, batch) => {
    const q = h.quotes.get(`${order.market.venue}:${order.market.symbol}`);
    const px = q ? (order.side === 'buy' ? q.ask : q.bid) : order.limit;
    if (batch && order.qty === 10) {
      phase = 1;
      return { kind: 'done', filledQty: 6, avgPrice: px, note: '部分成交' };
    }
    return { kind: 'done', filledQty: order.qty, avgPrice: px, note: '尾量成交' };
  });

  const live = h.makeLive();
  live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['p1', 'p2', 'p3'] });
  await live.idle();

  assert.equal(phase, 1);
  assert.equal(live.active().length, 0, '剩余 4 股尾量应自动转 closing (manual) 并全部平净');
  const closed = h.store.liveClosed(20);
  assert.deepEqual(closed.map(item => item.id).sort(), ['p1', 'p2', 'p3']);
  assert.equal(closed.every(item => item.closeReason === 'manual'), true);
  assert.equal(Math.abs(h.positions['xyz:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['io:NVDA']!), 0);
});

test('汇总单 0 成交转 closing (manual)、缺报价 waitQuote 恢复后平净、孤儿配对（pairOf=null）照常完成', async t => {
  const h = createHarness(t, { perTradeUsd: 200, orphanPair: true });
  h.store.saveLive(makeSlice('z1', { openedAt: T0, qtyA: 3, qtyB: 3 }));
  h.store.saveLive(makeSlice('z2', { openedAt: T0 + 1_000, qtyA: 3, qtyB: 3 }));
  h.positions['xyz:NVDA'] = 6;
  h.positions['io:NVDA'] = -6;

  // 初始缺报价，且故意把时间推过 INTENT_MAX_AGE_MS（60 秒后恢复报价）
  h.quotes.set('xyz:NVDA', null);
  let firstAttempt = true;
  h.setPlaceScript((order, _venue, batch) => {
    const q = h.quotes.get(`${order.market.venue}:${order.market.symbol}`);
    const px = q ? (order.side === 'buy' ? q.ask : q.bid) : order.limit;
    if (batch && order.qty === 6 && firstAttempt) {
      // 两腿 IOC 均 0 成交
      return { kind: 'done', filledQty: 0, avgPrice: null, note: 'IOC 未成交' };
    }
    return { kind: 'done', filledQty: order.qty, avgPrice: px, note: '成交' };
  });

  const live = h.makeLive();
  const res = live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['z1', 'z2'] });
  await live.idle();
  // 缺报价期间应停在 waitQuote，不放弃载体也不退回 open
  assert.equal(h.sent.length, 0);
  assert.equal(live.active().some(item => item.id === res.carrierId), true);

  // 2 分钟后（远超 INTENT_MAX_AGE_MS）恢复报价，发出汇总单但 0 成交 → 立即转入 closing (manual) 逐片平净
  h.advanceClock(120_000);
  h.quotes.set('xyz:NVDA', { bid: 100.1, ask: 100.12 });
  live.tick();
  await live.idle();
  firstAttempt = false;
  h.advanceClock(10_000);
  live.tick();
  await live.idle();

  assert.equal(live.active().length, 0);
  const allClosed = h.store.liveClosed(20);
  assert.equal(allClosed.some(item => item.id === res.carrierId), false, '0 成交汇总载体单应通过 deleteLive 删除，不留 not_filled 幻象行');
  assert.equal(live.view().outcomes?.total.notFilled ?? 0, 0, '手动平净仓 0 成交不应污染 notFilled 统计');
  const closed = allClosed.filter(item => item.id === 'z1' || item.id === 'z2');
  assert.equal(closed.length, 2);
  assert.equal(closed.every(item => item.closeReason === 'manual'), true);
  assert.equal(Math.abs(h.positions['xyz:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['io:NVDA']!), 0);
});

test('单腿成交不对称修复：汇总单仅 A 腿成交、B 腿 0 成交时跳过盈利门禁直接 reduceOnly 补平 B 腿', async t => {
  const h = createHarness(t, { perTradeUsd: 200 });
  h.store.saveLive(makeSlice('a1', { openedAt: T0, qtyA: 2, qtyB: 2 }));
  h.store.saveLive(makeSlice('a2', { openedAt: T0 + 1_000, qtyA: 3, qtyB: 3 }));
  h.positions['xyz:NVDA'] = 5;
  h.positions['io:NVDA'] = -5;

  let firstBatch = true;
  h.setPlaceScript((order, venue, batch) => {
    const q = h.quotes.get(`${order.market.venue}:${order.market.symbol}`);
    const px = q ? (order.side === 'buy' ? q.ask : q.bid) : order.limit;
    if (firstBatch && batch && venue === 'entropy') {
      firstBatch = false;
      return { kind: 'done', filledQty: 0, avgPrice: null, note: 'B 腿未成交' };
    }
    return { kind: 'done', filledQty: order.qty, avgPrice: px, note: '成交' };
  });

  const live = h.makeLive();
  live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['a1', 'a2'] });
  await live.idle();

  // 首轮 A 成 B 漏，settle 之二自动发 B 腿 reduceOnly 补齐
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent.every(item => item.reduceOnly === true), true);
  assert.equal(h.sent[2]!.venue, 'entropy');
  assert.equal(h.sent[2]!.side, 'buy');
  assert.equal(h.sent[2]!.qty, 5);
  assert.equal(live.active().length, 0);
  assert.equal(Math.abs(h.positions['xyz:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['io:NVDA']!), 0);
});

test('不平衡/含 singleLeg 多片组回退单事务批量 closing (manual)；单切片退化 requestClose 不建载体', async t => {
  const h = createHarness(t);
  // 不平衡组（含 singleLeg）
  h.store.saveLive(makeSlice('u1', { openedAt: T0, qtyA: 3, qtyB: 3 }));
  h.store.saveLive(makeSlice('u2', { openedAt: T0 + 1_000, qtyA: 2, qtyB: 0, singleLeg: true }));
  // 单切片
  h.store.saveLive(makeSlice('only1', { pair: AAPL, openedAt: T0, qtyA: 1, qtyB: 1 }));
  h.positions['xyz:NVDA'] = 5;
  h.positions['io:NVDA'] = -3;
  h.positions['xyz:AAPL'] = 1;
  h.positions['io:AAPL'] = -1;

  const live = h.makeLive();
  const resUnbalanced = live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['u1', 'u2'] });
  assert.equal(resUnbalanced.carrierId, undefined, '含 singleLeg 时应回退批量 closing 而不建载体单');
  assert.equal(resUnbalanced.count, 2);

  const resSingle = live.close({ symbol: AAPL.key, direction: 'a_cheap', ids: ['only1'] });
  assert.equal(resSingle.carrierId, undefined, '单切片应退化单笔平仓不建载体单');
  assert.equal(resSingle.count, 1);

  await live.idle();
  assert.equal(live.active().length, 0);
  assert.equal(Math.abs(h.positions['xyz:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['io:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['xyz:AAPL']!), 0);
  assert.equal(Math.abs(h.positions['io:AAPL']!), 0);
});

test('失败拒绝（404/400/409）、command-store 回执原子回滚与崩溃重启续做恢复', async t => {
  const h = createHarness(t);
  const sOpen1 = makeSlice('ok1', { openedAt: T0, qtyA: 2, qtyB: 2 });
  const sOpen2 = makeSlice('ok2', { openedAt: T0 + 1_000, qtyA: 2, qtyB: 2 });
  const sOpposite = makeSlice('opp1', { openedAt: T0 + 2_000, direction: 'a_rich', qtyA: 2, qtyB: 2 });
  const sStuck = makeSlice('st1', { openedAt: T0 + 3_000, state: 'stuck', qtyA: 2, qtyB: 2 });
  const sOtherPair = makeSlice('aapl1', { pair: AAPL, openedAt: T0 + 4_000, qtyA: 1, qtyB: 1 });
  for (const pos of [sOpen1, sOpen2, sOpposite, sStuck, sOtherPair]) h.store.saveLive(pos);

  const live = h.makeLive();
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: [] }), (e: unknown) => e instanceof LiveError && e.status === 400);
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'ok1'] }), (e: unknown) => e instanceof LiveError && e.status === 400);
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'missing'] }), (e: unknown) => e instanceof LiveError && e.status === 404);
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'opp1'] }), (e: unknown) => e instanceof LiveError && e.status === 400);
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'aapl1'] }), (e: unknown) => e instanceof LiveError && e.status === 400);
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'st1'] }), (e: unknown) => e instanceof LiveError && e.status === 409);

  // 模拟 command-store 写回执失败：SQLite 与内存均原子回滚，无残留锁定或载体
  const failingCommand = Object.assign((write: () => void) => {
    h.store.writeLiveTransaction(() => {
      write();
      throw new Error('simulated receipt write failure');
    });
  }, { requestId: dexCommandFixtureId('live-close', { symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'ok2'] }) });
  assert.throws(() => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'ok2'] }, failingCommand), /simulated receipt write failure/);
  assert.equal(live.active().some(item => Boolean(item.l2NetExec)), false);
  assert.equal(live.active().find(item => item.id === 'ok1')?.closingBy, undefined);
  assert.equal(h.store.liveActive().some(item => Boolean(item.l2NetExec)), false);

  // 正常走 command-store 幂等执行，但先让订单结果 unknown 模拟进程崩溃，再重开 SQLite 续做结算
  const cmdStore = createDexCommandStore(h.store, () => T0 + 10_000);
  const input = { symbol: NVDA.key, direction: 'a_cheap', ids: ['ok1', 'ok2'] };
  const requestId = dexCommandFixtureId('live-close', input);
  h.setPlaceScript(() => ({ kind: 'unknown', reason: '进程崩溃前失联' }));
  const firstRun = await cmdStore.submit(
    'live-close',
    { requestId, input },
    'session-1',
    async (body, command) => ({ status: 200, body: live.close(body, command) }),
    () => ({ ok: true }),
  );
  assert.equal(firstRun.status, 200);
  assert.equal((firstRun.body as { state?: string }).state, 'accepted');
  await live.idle();

  // 同 requestId 幂等重放不应重复创建第二个载体单
  const replay = await cmdStore.submit(
    'live-close',
    { requestId, input },
    'session-1',
    async (body, command) => ({ status: 200, body: live.close(body, command) }),
    () => ({ ok: true }),
  );
  assert.equal(replay.status, 200);
  assert.equal((replay.body as { state?: string }).state, 'accepted');
  assert.equal(live.active().filter(item => Boolean(item.l2NetExec)).length, 1);

  // 重启进程（重开 SQLite）并由 resolve 返回两腿已全部成交，应幂等完成 2 片 manual 结算
  h.reopenStore();
  h.setResolveScript(() => ({ kind: 'done', filledQty: 4, avgPrice: 100.1, note: '重启查单确认成交' }));
  const restarted = h.makeLive();
  h.advanceClock(3_000);
  restarted.tick();
  await restarted.idle();

  const remainingNvda = restarted.active().filter(item => item.id === 'ok1' || item.id === 'ok2' || Boolean(item.l2NetExec));
  assert.equal(remainingNvda.length, 0);
  const closedIds = h.store.liveClosed(20).filter(item => item.id === 'ok1' || item.id === 'ok2');
  assert.equal(closedIds.length, 2);
  assert.equal(closedIds.every(item => item.closeReason === 'manual'), true);
});

test('非 l2_band 多片 0 成交平净仓不写 not_filled 幻象、不污染 outcomes 且不触发 autoBrakes', async t => {
  const h = createHarness(t, { missPauseCount: 1 });
  h.store.saveLive(makeSlice('nb1', { openedAt: T0, qtyA: 2, qtyB: 2, l2Band: false }));
  h.store.saveLive(makeSlice('nb2', { openedAt: T0 + 1_000, qtyA: 3, qtyB: 3, l2Band: false }));
  h.positions['xyz:NVDA'] = 5;
  h.positions['io:NVDA'] = -5;

  let firstBatch = true;
  h.setPlaceScript((order, _venue, batch) => {
    const q = h.quotes.get(`${order.market.venue}:${order.market.symbol}`);
    const px = q ? (order.side === 'buy' ? q.ask : q.bid) : order.limit;
    if (batch && order.qty === 5 && firstBatch) {
      return { kind: 'done', filledQty: 0, avgPrice: null, note: 'IOC 未成交' };
    }
    return { kind: 'done', filledQty: order.qty, avgPrice: px, note: '成交' };
  });

  const live = h.makeLive();
  const res = live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['nb1', 'nb2'] });
  assert.ok(res.carrierId);
  await live.idle();
  firstBatch = false;
  h.advanceClock(10_000);
  live.tick();
  await live.idle();

  assert.equal(live.active().length, 0);
  const closed = h.store.liveClosed(20);
  assert.deepEqual(closed.map(item => item.id).sort(), ['nb1', 'nb2']);
  assert.equal(closed.some(item => item.id === res.carrierId), false);
  const view = live.view();
  assert.equal(view.outcomes?.total.notFilled ?? 0, 0);
  assert.equal(Object.keys(view.brakes).length, 0, '非 l2_band 手动平净仓 0 成交不应触发 missPauseCount 自动熔断');
});

test('凭据缺失或 accountHash 不匹配时平净仓 fail-closed 409，内存与 SQLite 零写入且不触发 halt', async t => {
  const h = createHarness(t);
  h.store.saveLive(makeSlice('m1', { openedAt: T0, qtyA: 2, qtyB: 2, accountHashA: 'deadbeef00000001' }));
  h.store.saveLive(makeSlice('m2', { openedAt: T0 + 1_000, qtyA: 2, qtyB: 2 }));
  h.store.saveLive(makeSlice('k1', { pair: AAPL, openedAt: T0, qtyA: 1, qtyB: 1 }));
  h.store.saveLive(makeSlice('k2', { pair: AAPL, openedAt: T0 + 1_000, qtyA: 1, qtyB: 1 }));

  const live = h.makeLive();
  // accountHash 不匹配（多片与单片）均 409 拒绝
  assert.throws(
    () => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['m1', 'm2'] }),
    (e: unknown) => e instanceof LiveError && e.status === 409,
  );
  assert.throws(
    () => live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['m1'] }),
    (e: unknown) => e instanceof LiveError && e.status === 409,
  );

  // 凭据完全缺失时同样 409 拒绝
  h.setKeys({});
  assert.throws(
    () => live.close({ symbol: AAPL.key, direction: 'a_cheap', ids: ['k1', 'k2'] }),
    (e: unknown) => e instanceof LiveError && e.status === 409,
  );
  await live.idle();

  assert.equal(h.sent.length, 0);
  assert.equal(live.halt(), null, 'fail-closed 拒绝不应触发 halt');
  assert.equal(live.active().every(item => item.state === 'open' && !item.closingBy && !item.l2NetExec), true);
  assert.equal(h.store.liveActive().every(item => item.state === 'open' && !item.closingBy && !item.l2NetExec), true);
});

test('手动 cross_unwind 载体 waitQuote 超时转 stuck 后：dismiss(子切片) 409，dismiss(载体) 原子一键结清全部切片', async t => {
  const h = createHarness(t);
  h.store.saveLive(makeSlice('d1', { openedAt: T0, qtyA: 2, qtyB: 2 }));
  h.store.saveLive(makeSlice('d2', { openedAt: T0 + 1_000, qtyA: 3, qtyB: 3 }));
  h.quotes.set('xyz:NVDA', null);

  const live = h.makeLive();
  const res = live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['d1', 'd2'] });
  assert.ok(res.carrierId);
  await live.idle();

  // 推进超过 10 分钟使 waitQuote 转 stuck
  h.advanceClock(11 * 60_000);
  live.tick();
  await live.idle();

  const carrier = live.active().find(item => item.id === res.carrierId);
  assert.equal(carrier?.state, 'stuck');
  // 被锁子切片不允许单独 dismiss
  assert.throws(
    () => live.dismiss({ id: 'd1', confirm: 'DISMISS' }),
    (e: unknown) => e instanceof LiveError && e.status === 409,
  );
  // dismiss 载体原子一键结清载体与全部被锁子切片
  const dismissed = live.dismiss({ id: res.carrierId, confirm: 'DISMISS' });
  assert.equal(dismissed.ok, true);
  assert.equal(live.active().length, 0);
  assert.equal(h.store.liveActive().length, 0);
  const closedIds = h.store.liveClosed(20).map(item => item.id).sort();
  assert.equal(closedIds.includes('d1'), true);
  assert.equal(closedIds.includes('d2'), true);
  assert.equal(closedIds.includes(res.carrierId), true);
});

test('closing(revert/rolling_unwind) 带 partialClose 升级一键平净仓（汇总单与回退批量均清 partialClose）+ 跨精度非 1 比率平净', async t => {
  const h = createHarness(t, { perTradeUsd: 200 });
  // 场景 A：跨精度 sizeDecimals (2 vs 0) + ratio=10，且两片均处于 closing(revert/rolling_unwind) 并带 partialClose
  h.store.saveLive(makeSlice('r1', {
    pair: RATIO10,
    openedAt: T0,
    qtyA: 1.5,
    qtyB: 15,
    priceA: 100,
    priceB: 10.02,
    state: 'closing',
    closeReason: 'revert',
    partialClose: { aTargetExit: 0.5, bTargetExit: 5 },
  }));
  h.store.saveLive(makeSlice('r2', {
    pair: RATIO10,
    openedAt: T0 + 1_000,
    qtyA: 1.5,
    qtyB: 15,
    priceA: 100.1,
    priceB: 10.03,
    state: 'closing',
    closeReason: 'rolling_unwind',
    partialClose: { aTargetExit: 0.5, bTargetExit: 5 },
  }));
  // 场景 B：含 singleLeg 走 fallbackBatchClosing，同时带 partialClose
  h.store.saveLive(makeSlice('fb1', {
    pair: NVDA,
    openedAt: T0,
    qtyA: 3,
    qtyB: 3,
    state: 'closing',
    closeReason: 'rolling_unwind',
    partialClose: { aTargetExit: 1, bTargetExit: 1 },
  }));
  h.store.saveLive(makeSlice('fb2', {
    pair: NVDA,
    openedAt: T0 + 1_000,
    qtyA: 2,
    qtyB: 0,
    singleLeg: true,
  }));
  h.positions['xyz:R10'] = 3;
  h.positions['io:R10'] = -30;
  h.positions['xyz:NVDA'] = 5;
  h.positions['io:NVDA'] = -3;

  const live = h.makeLive();
  const resRatio = live.close({ symbol: RATIO10.key, direction: 'a_cheap', ids: ['r1', 'r2'] });
  assert.ok(resRatio.carrierId);
  // 锁定瞬间 partialClose 已被清除
  assert.equal(live.active().find(item => item.id === 'r1')?.partialClose, undefined);
  assert.equal(live.active().find(item => item.id === 'r2')?.partialClose, undefined);

  const resFallback = live.close({ symbol: NVDA.key, direction: 'a_cheap', ids: ['fb1', 'fb2'] });
  assert.equal(resFallback.carrierId, undefined);
  assert.equal(live.active().find(item => item.id === 'fb1')?.partialClose, undefined);

  await live.idle();

  assert.equal(live.active().length, 0, `residual: ${JSON.stringify(live.active().map(p => ({ id: p.id, state: p.state, note: p.note, remA: p.a.qty - p.a.exitQty, remB: p.b.qty - p.b.exitQty, l2: Boolean(p.l2NetExec) })))}`);
  const r10Orders = h.sent.filter(item => item.coin === 'xyz:R10' || item.coin === 'io:R10');
  assert.equal(r10Orders.length, 2);
  assert.equal(r10Orders.find(item => item.coin === 'xyz:R10')?.qty, 3);
  assert.equal(r10Orders.find(item => item.coin === 'io:R10')?.qty, 30);
  assert.equal(Math.abs(h.positions['xyz:R10']!), 0);
  assert.equal(Math.abs(h.positions['io:R10']!), 0);
  assert.equal(Math.abs(h.positions['xyz:NVDA']!), 0);
  assert.equal(Math.abs(h.positions['io:NVDA']!), 0);
  const closed = h.store.liveClosed(20);
  assert.deepEqual(closed.map(item => item.id).sort(), ['fb1', 'fb2', 'r1', 'r2']);
  assert.equal(closed.every(item => item.closeReason === 'manual'), true);
});

test('R3 P0-4：l2NetExec 未加锁载体挂起 verifyEntropy 期间并发人工/Guardian 平仓，载体放弃绝不覆写目标 closing 态或抹除在途 pending', async t => {
  const dir = makeTempDir('dex-p04-race-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });
  let clock = T0 + 10_000;
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: true,
    pairs: [NVDA.key],
    limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 500, maxOpen: 4, slippageBps: 40 },
  }, T0);
  store.saveLive(makeSlice('t1', { openedAt: T0, qtyA: 2, qtyB: 2, priceA: 100, priceB: 100 }));
  store.saveLive(makeSlice('t2', { openedAt: T0 + 1000, qtyA: 2, qtyB: 2, priceA: 100, priceB: 100 }));

  let verifyEntered!: () => void;
  const verifyEnteredP = new Promise<void>(resolve => { verifyEntered = resolve; });
  let rejectVerify!: (err: Error) => void;
  const verifyGate = new Promise<() => void>((_resolve, reject) => { rejectVerify = reject; });
  let verifyCalls = 0;
  let finishedIds: string[] = [];

  const live = createLiveTrader({
    store,
    keys: { read: () => ({ keys: KEYS, problem: null }), view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    now: () => clock,
    log: () => {},
    signalFor: () => new AbortController().signal,
    pairOf: k => k === NVDA.key ? NVDA : undefined,
    quote: leg => leg.venue === 'xyz'
      ? { bid: 100.1, ask: 100.12, at: clock, changedAt: clock - 1000, bidSz: 20, askSz: 20 }
      : { bid: 99.95, ask: 99.97, at: clock, changedAt: clock - 1000, bidSz: 20, askSz: 20 },
    takerFeeBps: () => 0.5,
    account: () => ({ at: clock, snapshot: { equity: 50_000, collateral: 50_000, available: 49_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 49_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    verifyEntropy: async () => {
      verifyCalls++;
      if (verifyCalls === 1) {
        verifyEntered();
        return verifyGate;
      }
      return () => {};
    },
    trader: () => ({
      // 并发人工平仓发出的单返回 unknown，令 T1 在库中留存真实在途 pending
      async place() { return { kind: 'unknown', reason: 'network_lost' }; },
      async resolve() { return { kind: 'unknown', reason: 'still_checking' }; },
    }),
    onFinished: pos => { finishedIds.push(pos.id); },
  });

  // 1) 提交未加锁的 l2NetExec 载体单（closingBy 尚未写入 T1/T2），挂起在 verifyEntropy
  const commit = live.prepare(NVDA, {
    direction: 'a_rich', notionalUsd: 400, signalAt: clock, openMode: 'parallel_ioc', iocSlippageBps: 40, l2Band: true,
    clipPolicy: { isArb: true, maxClipsPerPair: 4, maxPairNotionalUsd: 2000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc' },
    exactPlan: { aQty: 4, bQty: 4, aExpected: 100.1, bExpected: 99.97, notionalUsd: 400 },
    l2NetExec: {
      mode: 'cross_unwind',
      targets: [
        { id: 't1', remA: 2, remB: 2, oldNotionalUsd: 200 },
        { id: 't2', remA: 2, remB: 2, oldNotionalUsd: 200 },
      ],
      oldTotalA: 4, oldTotalB: 4, oldTotalNotionalUsd: 400, oldDirection: 'a_cheap',
    },
    strategy: { entrySpread: 15, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  }, {
    symbol: NVDA.key, t: clock, receivedAt: clock, regime: 'rth', ratio: 1, captureKind: 'decision', decisionAt: clock,
    aRxAt: clock, bRxAt: clock, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    aAt: clock, aMark: 100.11, aIndex: null, aFunding: 0, aBid0: 100.1, aAsk0: 100.12, aBid1k: 100.1, aAsk1k: 100.12, aBid100k: null, aAsk100k: null, aBidRx: 100.1, aAskRx: 100.12, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: clock, bMark: 99.96, bIndex: null, bFunding: 0, bBid0: 99.95, bAsk0: 99.97, bBid1k: 99.95, bAsk1k: 99.97, bBid100k: null, bAsk100k: null, bBidRx: 99.95, bAskRx: 99.97, bBidTk: null, bAskTk: null, bTkAt: null,
  });
  assert.equal(typeof commit, 'function');
  (commit as () => void)();
  await verifyEnteredP;

  // 2) 非紧急 revert / rolling_unwind 在活跃载体引用 T1 期间必须被拦截
  assert.equal(live.signalClosePosition('t1', 'revert', clock), false, '活跃 l2NetExec 载体引用期间应拦非紧急 revert');
  assert.equal(live.signalClosePosition('t1', 'rolling_unwind', clock), false, '活跃 l2NetExec 载体引用期间应拦非紧急 rolling_unwind');

  // 3) 紧急人工平仓抢占尚未加锁的 T1（并留下真实在途 pending）
  live.close({ id: 't1' });
  const t1Closing = live.active().find(p => p.id === 't1')!;
  assert.equal(t1Closing.state, 'closing');
  assert.equal(t1Closing.closeReason, 'manual');

  // 4) 令挂起载体在 verifyEntropy 失败放弃并走 settleL2NetExec(isZeroExec)
  rejectVerify(new Error('agent verify temporary failure'));
  await live.idle();

  // 5) 断言：载体已通过 deleteLive 清除；T1 依然保持 closing(manual) 且真实在途 pending 完好无损！
  const t1After = live.active().find(p => p.id === 't1');
  assert.ok(t1After, 'T1 仍应处于活跃平仓中');
  assert.equal(t1After.state, 'closing', '载体放弃绝不能把并发人工平仓中的 T1 改回 open');
  assert.equal(t1After.closeReason, 'manual', '载体放弃绝不能清空 T1 的 manual closeReason');
  assert.ok(t1After.pending !== null || t1After.pendingB !== null, '载体放弃绝不能抹除 T1 的在途 pending');
  assert.equal(live.active().some(p => Boolean(p.l2NetExec)), false, '未发单的载体单应已通过 deleteLive 删除');
  // 同样验证 T2（仍为 open 且未被锁定）保持干净 open
  const t2After = live.active().find(p => p.id === 't2');
  assert.equal(t2After?.state, 'open');
  assert.equal(t2After?.closingBy, undefined);

  // 6) P2-12：dismiss stuck 协调单必须为已关闭子片和协调单触发 onFinished
  const stuckChild = makeSlice('sc-1', { openedAt: T0, qtyA: 1, qtyB: 1, state: 'closing', closeReason: 'rolling_unwind' });
  stuckChild.closingBy = 'sc-coord';
  const stuckCoord = makeSlice('sc-coord', { openedAt: T0, qtyA: 0.5, qtyB: 0, state: 'stuck' });
  stuckCoord.l2NetExec = { mode: 'cross_unwind', targets: [{ id: 'sc-1', remA: 1, remB: 1, oldNotionalUsd: 100 }], oldTotalA: 1, oldTotalB: 1, oldTotalNotionalUsd: 100, oldDirection: 'a_cheap', phase: 'executing' };
  store.saveLive(stuckChild);
  store.saveLive(stuckCoord);
  finishedIds = [];
  const live2 = createLiveTrader({
    store,
    keys: { read: () => ({ keys: KEYS, problem: null }), view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: false }), accounts: () => ({ entropy: { address: MAIN_ADDR } }), set() {}, remove() {} },
    now: () => clock,
    log: () => {},
    signalFor: () => new AbortController().signal,
    pairOf: k => k === NVDA.key ? NVDA : undefined,
    quote: () => null,
    takerFeeBps: () => 0.5,
    account: () => null,
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 49_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    trader: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'noop' }; }, async resolve() { return { kind: 'absent', reason: 'noop' }; } }),
    onFinished: pos => { finishedIds.push(pos.id); },
  });
  live2.dismiss({ id: 'sc-coord', confirm: 'DISMISS' });
  assert.ok(finishedIds.includes('sc-1') && finishedIds.includes('sc-coord'), `P2-12：协调单 dismiss 须为子片与协调单均触发 onFinished，实际=${JSON.stringify(finishedIds)}`);
});
