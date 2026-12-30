import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import {
  digest, emptyEvidence, flat, ledgerStore, openLedger, recordJoblessExecution,
  type ExecutionRecord, type Ledger, type RecentExecutions,
} from '../src/crossex/ledger.ts';
import {
  intentSymbol, legacyKoruPair, ownedQtyFor, pairKey, PAIR_PRESETS, setOwnedSymbol,
} from '../src/crossex/pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../src/crossex/pepe.ts';
import { recordRebalanceCost, trackCosts } from '../src/crossex/portfolio-cost.ts';
import { computePortfolioEntryBasis } from '../src/crossex/portfolio-entry.ts';
import { portfolioRisk } from '../src/crossex/portfolio-risk.ts';
import { emptyRebalanceState } from '../src/crossex/rebalance.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import Decimal from '../src/vendor/decimal.mjs';
import type { Account, Intent, Order, PairConfig } from '../src/crossex/types.ts';
import { koruPositionHistory, mockCrossExClock, withPositionEvidence } from './crossex-positions-fixture.ts';

const D = Decimal.clone({ precision: 64 });
const koruBn = legacyKoruPair('BINANCE');
const koruOkx = legacyKoruPair('OKX');
const pepePair: PairConfig = {
  id: 'pepe',
  ratioMode: 'qty',
  ratio: '1000',
  legA: { venue: 'BINANCE', symbol: BN_PEPE_CONTRACT, side: 'LONG' },
  legB: { venue: 'OKX', symbol: OK_PEPE_CONTRACT, side: 'SHORT' },
};
const pepeReversed: PairConfig = {
  id: 'pepe-rev',
  ratioMode: 'qty',
  ratio: '0.001',
  legA: { venue: 'OKX', symbol: OK_PEPE_CONTRACT, side: 'SHORT' },
  legB: { venue: 'BINANCE', symbol: BN_PEPE_CONTRACT, side: 'LONG' },
};
const crossQuotePair: PairConfig = {
  id: 'eth-cross',
  ratioMode: 'qty',
  ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_ETH_USDC', side: 'SHORT' },
};
const koreaNotional = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;

const NOW = 1_700_000_000_000;
let seq = 0;

function makeLedger(pair: PairConfig, bindingVersion = 'bv-1'): Ledger {
  return {
    ...emptyEvidence(),
    binding: { uid: 'u-1', fingerprint: 'fp-1' },
    bindingVersion,
    leverage: null,
    notice: null,
    owned: flat(),
    ownedBySymbol: {},
    activePair: pair,
    job: {
      id: 'job-' + (++seq),
      status: 'completed',
      done: '0',
      batches: 1,
      message: '',
      nextAt: null,
      lastOrders: [],
      pending: null,
      createdAt: NOW - 10_000,
      updatedAt: NOW - 1000,
      validUntil: NOW + 86_400_000,
      plan: {
        pair,
        short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
        action: 'open',
        qty: '10',
        slice: '10',
        mode: 'fok',
        spreadBps: '0',
        slippageBps: '20',
        capital: '1000',
        feeBps: '5',
        dividend: '0',
        gateLeverage: '5',
        shortLeverage: '5',
        intervalSec: 1,
      },
    },
    inBatch: false,
    pendingAt: null,
  };
}

function makeOrder(
  pair: PairConfig,
  leg: 'A' | 'B',
  opts: {
    reduceOnly?: boolean;
    qty: string;
    filled?: string;
    average: string | null;
    price?: string;
    text?: string;
    tif?: Intent['tif'];
    orderType?: Intent['orderType'];
    at?: number;
    executedAmount?: string;
    terminal?: boolean;
    status?: string;
    side?: 'BUY' | 'SELL';
    id?: string;
  },
): Order {
  const spec = leg === 'A' ? pair.legA : pair.legB;
  const reduceOnly = opts.reduceOnly ?? false;
  const defaultSide = (spec.side === 'LONG') !== reduceOnly ? 'BUY' : 'SELL';
  const side = opts.side ?? defaultSide;
  const price = opts.price ?? (side === 'BUY' ? '1000000' : '0.0000000001');
  const n = ++seq;
  return {
    id: opts.id ?? 'ord-' + n,
    text: opts.text ?? `cx-f-${n}`,
    venue: spec.venue,
    symbol: spec.symbol,
    side,
    qty: opts.qty,
    filled: opts.filled ?? opts.qty,
    price,
    average: opts.average,
    reduceOnly,
    tif: opts.tif ?? 'FOK',
    orderType: opts.orderType ?? 'LIMIT',
    status: opts.status ?? 'FILLED',
    terminal: opts.terminal ?? true,
    at: opts.at ?? NOW - 500,
    ...(opts.executedAmount !== undefined ? { executedAmount: opts.executedAmount } : {}),
  };
}

function applyFill(s: Ledger, order: Order, opts?: { rebalance?: boolean; adl?: boolean }): Ledger {
  const sym = intentSymbol(order);
  const before = new D(ownedQtyFor(s, sym));
  const filled = new D(order.filled);
  const delta = order.side === 'BUY' ? filled : filled.neg();
  const after = before.plus(delta);

  const pre = structuredClone(s);
  const next = structuredClone(s);
  setOwnedSymbol(next, sym, after.toFixed());

  if (opts?.adl) {
    trackCosts(pre, next);
    return next;
  }
  if (opts?.rebalance) {
    const intent: Intent = {
      venue: order.venue, symbol: order.symbol, side: order.side, qty: order.qty,
      price: order.price, reduceOnly: order.reduceOnly, text: order.text,
      tif: order.tif, orderType: order.orderType,
    };
    pre.rebalance = {
      ...emptyRebalanceState(),
      pending: {
        intent, pair: s.activePair!, targetLeg: sym === s.activePair!.legA.symbol ? 'legA' : 'legB',
        reason: 'test', sentAt: order.at, updatedAt: order.at, orderId: order.id, filled: order.filled,
        positive: true, conflict: false, reads: 0, baseOwned: before.toFixed(),
        action: order.reduceOnly ? 'reduce' : 'add',
      },
    };
    next.rebalance = { ...emptyRebalanceState(), pending: null };
    recordRebalanceCost(next, order);
    trackCosts(pre, next);
    return next;
  }

  const intent: Intent = {
    venue: order.venue, symbol: order.symbol, side: order.side, qty: order.qty,
    price: order.price, reduceOnly: order.reduceOnly, text: order.text,
    tif: order.tif, orderType: order.orderType,
  };
  pre.job!.pending = intent;
  pre.job!.makerFilled = '0';
  Object.assign(pre, emptyEvidence(), { pendingId: order.id, pendingAt: order.at });
  next.job!.pending = null;
  Object.assign(next, emptyEvidence());
  trackCosts(pre, next, order);
  return next;
}

function makeAccount(positionsBySymbol: Record<string, string>, overrides: Partial<Account> = {}): Account {
  const positions = flat();
  for (const [sym, qty] of Object.entries(positionsBySymbol)) {
    if (sym === 'GATE_FUTURE_KORU_USDT') positions.GATE = qty;
    if (sym === 'BINANCE_FUTURE_KORU_USDT') positions.BINANCE = qty;
    if (sym === 'OKX_FUTURE_KORU_USDT') positions.OKX = qty;
  }
  return {
    uid: 'u-1',
    at: NOW,
    equity: '10000',
    initialMargin: '100',
    available: '9900',
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
    positions,
    positionsBySymbol,
    assetPrices: { USDT: '1', USDC: '1' },
    openOrders: [],
    risks: {},
    openBlocked: null,
    ...overrides,
  };
}

function recentOf(
  scope: string,
  records: { rowid?: number; order: Order; binding?: string; jobId?: string | null }[],
  opts: { contiguousFrom?: number; truncated?: boolean } = {},
): RecentExecutions {
  const list: ExecutionRecord[] = records.map((r, i) => ({
    rowid: r.rowid ?? i + 1,
    jobId: r.jobId ?? 'job-1',
    order: r.order,
    binding: r.binding ?? 'bv-1',
  }));
  return {
    groups: new Map([[scope, list]]),
    truncated: opts.truncated ?? false,
    contiguousFrom: opts.contiguousFrom ?? (list[0]?.rowid ?? 0),
  };
}

function evalEntry(
  pair: PairConfig,
  s: Ledger,
  recent: RecentExecutions | null,
  opts: { account?: Account; now?: number; heldA?: string; heldB?: string; scope?: string; blocked?: boolean } = {},
) {
  const ownedA = ownedQtyFor(s, pair.legA.symbol);
  const ownedB = ownedQtyFor(s, pair.legB.symbol);
  const account = 'account' in opts
    ? opts.account
    : makeAccount({ [pair.legA.symbol]: opts.heldA ?? ownedA, [pair.legB.symbol]: opts.heldB ?? ownedB });
  return computePortfolioEntryBasis({
    pair,
    state: s,
    scope: opts.scope ?? 'primary',
    ownedA,
    ownedB,
    heldA: new D(opts.heldA ?? ownedA),
    heldB: new D(opts.heldB ?? ownedB),
    account,
    now: opts.now ?? NOW,
    blocked: opts.blocked,
    recent,
  });
}

test('空仓省略 entryBasis，且未建库时只读 readRecent 不创建 SQLite 文件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-entry-empty-'));
  const store = ledgerStore();
  const book = openLedger(dir, () => {}, undefined, () => NOW, undefined, store, 'primary');
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  assert.equal(book.readRecent(), null);
  assert.equal(store.readRecent?.(), null);
  const risk = portfolioRisk(store, () => NOW);
  assert.deepEqual(risk.view().pairs, []);
  assert.equal(existsSync(join(dir, 'crossex-koru.sqlite')), false);

  const flatLedger = makeLedger(koruBn);
  assert.deepEqual(evalEntry(koruBn, flatLedger, null), {});
});

test('多批开仓、加仓、部分平仓、Maker 乱序落库与 analyzeCrossExHistory weightedSpreadBps 逐位一致', () => {
  let s = makeLedger(koruBn);
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  // Batch 1: Maker on A (10 @ 100.05 via executedAmount 1000.5 within 0.1% of 1000), two koru-i hedges committed BEFORE koru-m
  const b1Hedge1 = makeOrder(koruBn, 'B', {
    qty: '4', average: '100.2', executedAmount: '400.84',
    text: `koru-i-${id1}-0000000000000001`, tif: 'IOC', orderType: 'MARKET', at: NOW - 4000,
  });
  const b1Hedge2 = makeOrder(koruBn, 'B', {
    qty: '6', average: '100.3', executedAmount: '601.8',
    text: `koru-i-${id1}-0000000000000002`, tif: 'IOC', orderType: 'MARKET', at: NOW - 3900,
  });
  const b1Maker = makeOrder(koruBn, 'A', {
    qty: '10', average: '100', executedAmount: '1000.5',
    text: `koru-m-${id1}`, tif: 'POC', at: NOW - 3800,
  });
  // Zero-fill cancelled order must be skipped cleanly
  const zeroCancel = makeOrder(koruBn, 'A', {
    qty: '5', filled: '0', average: null, status: 'CANCELLED',
    text: `koru-m-33333333-3333-4333-8333-333333333333`, tif: 'POC', at: NOW - 3500,
  });
  // Batch 2: FOK add 5 @ A=101 (executedAmount corrupt -> ignored, fallback to 505), B=101.5
  const b2OpenA = makeOrder(koruBn, 'A', {
    qty: '5', average: '101', executedAmount: '9999',
    text: `koru-f-${id2}`, tif: 'FOK', at: NOW - 2000,
  });
  const b2OpenB = makeOrder(koruBn, 'B', {
    qty: '5', average: '101.5',
    text: `koru-h-${id2}-0000000000000001`, tif: 'FOK', at: NOW - 1900,
  });

  for (const o of [b1Hedge1, b1Hedge2, b1Maker, b2OpenA, b2OpenB]) {
    s = applyFill(s, o);
  }
  const openOrders = [b1Hedge1, b1Hedge2, b1Maker, zeroCancel, b2OpenA, b2OpenB];
  const res = evalEntry(koruBn, s, recentOf('primary', openOrders.map(order => ({ order }))));
  assert.ok(res.entryBasis);

  // Cross-check bit-exact weightedSpreadBps with analyzeCrossExHistory!
  const hist = analyzeCrossExHistory(
    openOrders.map(o => ({ ...o, fee: '0', feeCoin: 'USDT' })),
    [],
    { makerJob: true },
  );
  assert.equal(hist.summary.pairedCount, 2);
  assert.equal(res.entryBasis.spreadBps, hist.summary.weightedSpreadBps);
  // Verify weighted averages: A = (1000.5 + 505) / 15 = 100.366666666667, B = (400.84 + 601.8 + 507.5) / 15 = 100.676
  assert.equal(res.entryBasis.avgPriceA, '100.366666666667');
  assert.equal(res.entryBasis.avgPriceB, '100.676');

  // Partial close 6 shares on each leg preserves exact MWA & spreadBps!
  const closeA = makeOrder(koruBn, 'A', { qty: '6', reduceOnly: true, average: '105', at: NOW - 1000 });
  const closeB = makeOrder(koruBn, 'B', { qty: '6', reduceOnly: true, average: '104.8', at: NOW - 900 });
  s = applyFill(s, closeA);
  s = applyFill(s, closeB);
  const afterClose = evalEntry(koruBn, s, recentOf('primary', [...openOrders, closeA, closeB].map(order => ({ order }))));
  assert.ok(afterClose.entryBasis);
  assert.equal(afterClose.entryBasis.avgPriceA, res.entryBasis.avgPriceA);
  assert.equal(afterClose.entryBasis.avgPriceB, res.entryBasis.avgPriceB);
  assert.equal(afterClose.entryBasis.spreadBps, res.entryBasis.spreadBps);
});

test('上一轮全平、外部全平交接与主组换组合均自然切断历史，反向组合价差符号正确', () => {
  // Cycle 1 full close + Cycle 2 fresh open
  let s = makeLedger(koruBn);
  const oldA = makeOrder(koruBn, 'A', { qty: '10', average: '50', at: NOW - 9000 });
  const oldB = makeOrder(koruBn, 'B', { qty: '10', average: '55', at: NOW - 8900 });
  const oldCloseA = makeOrder(koruBn, 'A', { qty: '10', reduceOnly: true, average: '52', at: NOW - 8000 });
  const oldCloseB = makeOrder(koruBn, 'B', { qty: '10', reduceOnly: true, average: '52', at: NOW - 7900 });
  const newA = makeOrder(koruBn, 'A', { qty: '4', average: '100', at: NOW - 1000 });
  const newB = makeOrder(koruBn, 'B', { qty: '4', average: '101', at: NOW - 900 });
  for (const o of [oldA, oldB, oldCloseA, oldCloseB, newA, newB]) s = applyFill(s, o);
  const res1 = evalEntry(koruBn, s, recentOf('primary', [oldA, oldB, oldCloseA, oldCloseB, newA, newB].map(order => ({ order }))));
  assert.deepEqual(res1, { entryBasis: { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' } });

  // External flat handoff (no close orders in executions!) -> old open before handoff is cut off
  let s2 = makeLedger(koruBn);
  s2 = applyFill(s2, newA);
  s2 = applyFill(s2, newB);
  const res2 = evalEntry(koruBn, s2, recentOf('primary', [oldA, oldB, newA, newB].map(order => ({ order }))));
  assert.deepEqual(res2, { entryBasis: { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' } });

  // Inverted direction (legA SHORT @ 102, legB LONG @ 100) => positive +200 bp
  const invPair: PairConfig = {
    id: 'inv', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'SHORT' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'LONG' },
  };
  let s3 = makeLedger(invPair);
  const invA = makeOrder(invPair, 'A', { qty: '2', average: '102', at: NOW - 500 });
  const invB = makeOrder(invPair, 'B', { qty: '2', average: '100', at: NOW - 400 });
  s3 = applyFill(s3, invA);
  s3 = applyFill(s3, invB);
  assert.deepEqual(
    evalEntry(invPair, s3, recentOf('primary', [invA, invB].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '102', avgPriceB: '100', spreadBps: '200' } },
  );
});

test('PEPE 1000PEPE / PEPE 按单位折算价差，跨计价币与名义/除息/非价差组合保留两腿均价并标明原因', () => {
  // PEPE forward (1000PEPE LONG @ 0.008, PEPE SHORT @ 0.00000808 -> +100 bp)
  let sp = makeLedger(pepePair);
  const pA = makeOrder(pepePair, 'A', { qty: '3', average: '0.008', at: NOW - 500 });
  const pB = makeOrder(pepePair, 'B', { qty: '3000', average: '0.00000808', at: NOW - 400 });
  sp = applyFill(sp, pA);
  sp = applyFill(sp, pB);
  assert.deepEqual(
    evalEntry(pepePair, sp, recentOf('primary', [pA, pB].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '0.008', avgPriceB: '0.00000808', spreadBps: '100' } },
  );
  assert.deepEqual(evalEntry(pepePair, sp, recentOf('primary', [{ order: pB }])).entryCostReference,
    { avgPriceA: '0.008', avgPriceB: '0.00000808', spreadBps: '100', costAt: pB.at });

  // PEPE reversed (PEPE SHORT @ 0.00000808, 1000PEPE LONG @ 0.008 -> +100 bp)
  let spr = makeLedger(pepeReversed);
  const prA = makeOrder(pepeReversed, 'A', { qty: '3000', average: '0.00000808', at: NOW - 500 });
  const prB = makeOrder(pepeReversed, 'B', { qty: '3', average: '0.008', at: NOW - 400 });
  spr = applyFill(spr, prA);
  spr = applyFill(spr, prB);
  assert.deepEqual(
    evalEntry(pepeReversed, spr, recentOf('primary', [prA, prB].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '0.00000808', avgPriceB: '0.008', spreadBps: '100' } },
  );

  // Cross-quote 1:1 (USDT vs USDC)
  let sc = makeLedger(crossQuotePair);
  const cA = makeOrder(crossQuotePair, 'A', { qty: '2', average: '3000.5', at: NOW - 500 });
  const cB = makeOrder(crossQuotePair, 'B', { qty: '2', average: '3005.25', at: NOW - 400 });
  sc = applyFill(sc, cA);
  sc = applyFill(sc, cB);
  assert.deepEqual(
    evalEntry(crossQuotePair, sc, recentOf('primary', [cA, cB].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '3000.5', avgPriceB: '3005.25', spreadBps: null, spreadUnavailableReason: 'cross-quote' } },
  );
  assert.equal(evalEntry(crossQuotePair, sc, recentOf('primary', [{ order: cB }])).entryCostReference?.spreadUnavailableReason, 'cross-quote');

  // Nominal pair with legitimate cx-reb- add and reduce included in leg MWA
  let sn = makeLedger(koreaNotional);
  const nA = makeOrder(koreaNotional, 'A', { qty: '10', average: '100', at: NOW - 2000 });
  const nB = makeOrder(koreaNotional, 'B', { qty: '20', average: '150', at: NOW - 1900 });
  const rebAdd = makeOrder(koreaNotional, 'B', { qty: '10', average: '180', text: 'cx-reb-11111111-1111-4111-8111-111111111111', at: NOW - 1500 });
  const rebRed = makeOrder(koreaNotional, 'B', { qty: '5', reduceOnly: true, average: '175', text: 'cx-reb-22222222-2222-4222-8222-222222222222', at: NOW - 1000 });
  sn = applyFill(sn, nA);
  sn = applyFill(sn, nB);
  sn = applyFill(sn, rebAdd, { rebalance: true });
  sn = applyFill(sn, rebRed, { rebalance: true });
  assert.deepEqual(
    evalEntry(koreaNotional, sn, recentOf('primary', [nA, nB, rebAdd, rebRed].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '100', avgPriceB: '160', spreadBps: null, spreadUnavailableReason: 'non-spread-pair' } },
  );

  // Dividend navQtyRatio pair (via dividendPosition.pair)
  let sd = makeLedger(koruBn);
  const dA = makeOrder(koruBn, 'A', { qty: '5', average: '10', at: NOW - 500 });
  const dB = makeOrder(koruBn, 'B', { qty: '5', average: '10.1', at: NOW - 400 });
  sd = applyFill(sd, dA);
  sd = applyFill(sd, dB);
  sd.dividendPosition = { ...sd.job!.plan, pair: { ...koruBn, navQtyRatio: '1' } };
  assert.deepEqual(
    evalEntry(koruBn, sd, recentOf('primary', [dA, dB].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '10', avgPriceB: '10.1', spreadBps: null, spreadUnavailableReason: 'non-spread-pair' } },
  );
});

test('单腿修复污染严格拦截（含回滚、平仓回补、全减再开与非 ADL 调仓），合法补对冲与对称 ADL 放行', () => {
  // 1. Open rollback koru-br- on A after partial open on top of existing position -> repair-adjusted
  let s1 = makeLedger(koruBn);
  const o1 = makeOrder(koruBn, 'A', { qty: '10', average: '100', at: NOW - 4000 });
  const o2 = makeOrder(koruBn, 'B', { qty: '10', average: '101', at: NOW - 3900 });
  const o3 = makeOrder(koruBn, 'A', { qty: '5', average: '110', at: NOW - 3000 });
  const o4 = makeOrder(koruBn, 'A', { qty: '5', reduceOnly: true, average: '109', text: 'koru-br-aaa', at: NOW - 2900 });
  for (const o of [o1, o2, o3, o4]) s1 = applyFill(s1, o);
  assert.deepEqual(
    evalEntry(koruBn, s1, recentOf('primary', [o1, o2, o3, o4].map(order => ({ order })))),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' },
  );

  // 2. Close restore koru-bh- on A after reduce on A -> repair-adjusted
  let s2 = makeLedger(koruBn);
  const c3 = makeOrder(koruBn, 'A', { qty: '4', reduceOnly: true, average: '105', at: NOW - 3000 });
  const c4 = makeOrder(koruBn, 'A', { qty: '4', reduceOnly: false, average: '106', text: 'koru-bh-bbb', at: NOW - 2900 });
  for (const o of [o1, o2, c3, c4]) s2 = applyFill(s2, o);
  assert.deepEqual(
    evalEntry(koruBn, s2, recentOf('primary', [o1, o2, c3, c4].map(order => ({ order })))),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' },
  );

  // 3. Full single-leg close to 0 via koru-br- and reopen via koru-bh- while leg B stayed open -> repair-adjusted
  let s3 = makeLedger(koruBn);
  const r3 = makeOrder(koruBn, 'A', { qty: '10', reduceOnly: true, average: '105', text: 'koru-br-full', at: NOW - 3000 });
  const r4 = makeOrder(koruBn, 'A', { qty: '10', reduceOnly: false, average: '106', text: 'koru-bh-full', at: NOW - 2900 });
  for (const o of [o1, o2, r3, r4]) s3 = applyFill(s3, o);
  assert.deepEqual(
    evalEntry(koruBn, s3, recentOf('primary', [o1, o2, r3, r4].map(order => ({ order })))),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' },
  );

  // 4. Legitimate delayed hedge koru-bh- on B (unhedgedOpen.A >= filled) + legitimate close koru-br- on B -> PASSES!
  let s4 = makeLedger(koruBn);
  const aOpen = makeOrder(koruBn, 'A', { qty: '10', average: '100', at: NOW - 4000 });
  const bDelayedHedge = makeOrder(koruBn, 'B', { qty: '10', average: '102', text: 'koru-bh-open', at: NOW - 3800 });
  const aClose = makeOrder(koruBn, 'A', { qty: '4', reduceOnly: true, average: '105', at: NOW - 2000 });
  const bDelayedClose = makeOrder(koruBn, 'B', { qty: '4', reduceOnly: true, average: '105', text: 'koru-br-close', at: NOW - 1900 });
  for (const o of [aOpen, bDelayedHedge, aClose, bDelayedClose]) s4 = applyFill(s4, o);
  assert.deepEqual(
    evalEntry(koruBn, s4, recentOf('primary', [aOpen, bDelayedHedge, aClose, bDelayedClose].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '100', avgPriceB: '102', spreadBps: '200' } },
  );

  // 5. Symmetric cx-adl- (average: null) + cx-reb-adl- preserves original MWA & spreadBps!
  let s5 = makeLedger(koruBn);
  const adlA = makeOrder(koruBn, 'A', {
    qty: '3', reduceOnly: true, average: null, text: 'cx-adl-11111111-1111-4111-8111-111111111111',
    orderType: 'MARKET', at: NOW - 2000,
  });
  const adlRebB = makeOrder(koruBn, 'B', {
    qty: '3', reduceOnly: true, average: '103', text: 'cx-reb-adl-11111111-1111-4111-8111-111111111111',
    tif: 'IOC', at: NOW - 1900,
  });
  s5 = applyFill(s5, o1);
  s5 = applyFill(s5, o2);
  s5 = applyFill(s5, adlA, { adl: true });
  s5 = applyFill(s5, adlRebB, { rebalance: true });
  assert.deepEqual(
    evalEntry(koruBn, s5, recentOf('primary', [o1, o2, adlA, adlRebB].map(order => ({ order })))),
    { entryBasis: { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' } },
  );
  // L054: even if cost.at stayed at NOW - 3900, an account snapshot older than adlA.at / adlRebB.at must fail-closed!
  assert.deepEqual(
    evalEntry(koruBn, s5, recentOf('primary', [o1, o2, adlA, adlRebB].map(order => ({ order }))), {
      account: makeAccount({ [koruBn.legA.symbol]: '7', [koruBn.legB.symbol]: '-7' }, { at: NOW - 2500 }),
    }),
    { entryBasis: null, entryBasisUnavailableReason: 'unverified' },
  );

  // 5b. Spread-comparable pair with non-ADL cx-reb- (even when matching an open/close imbalance) -> repair-adjusted!
  let s5b = makeLedger(koruBn);
  const rebOpenB = makeOrder(koruBn, 'B', {
    qty: '10', average: '102', text: 'cx-reb-33333333-3333-4333-8333-333333333333', at: NOW - 3800,
  });
  s5b = applyFill(s5b, aOpen);
  s5b = applyFill(s5b, rebOpenB, { rebalance: true });
  assert.deepEqual(
    evalEntry(koruBn, s5b, recentOf('primary', [aOpen, rebOpenB].map(order => ({ order })))),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' },
  );

  // 6. Nominal pair still blocks cx-br- and post-reduce cx-bh-
  let s6 = makeLedger(koreaNotional);
  const nA = makeOrder(koreaNotional, 'A', { qty: '10', average: '100', at: NOW - 3000 });
  const nB = makeOrder(koreaNotional, 'B', { qty: '20', average: '150', at: NOW - 2900 });
  const nBr = makeOrder(koreaNotional, 'B', { qty: '2', reduceOnly: true, average: '151', text: 'cx-br-xyz', at: NOW - 2000 });
  for (const o of [nA, nB, nBr]) s6 = applyFill(s6, o);
  assert.deepEqual(
    evalEntry(koreaNotional, s6, recentOf('primary', [nA, nB, nBr].map(order => ({ order })))),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' },
  );

  let s7 = makeLedger(koreaNotional);
  const nRed = makeOrder(koreaNotional, 'B', { qty: '2', reduceOnly: true, average: '151', text: 'cx-reb-red', at: NOW - 2000 });
  const nBhAfter = makeOrder(koreaNotional, 'B', { qty: '2', reduceOnly: false, average: '152', text: 'cx-bh-after', at: NOW - 1900 });
  s7 = applyFill(s7, nA);
  s7 = applyFill(s7, nB);
  s7 = applyFill(s7, nRed, { rebalance: true });
  s7 = applyFill(s7, nBhAfter);
  assert.deepEqual(
    evalEntry(koreaNotional, s7, recentOf('primary', [nA, nB, nRed, nBhAfter].map(order => ({ order })))),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' },
  );
});

test('历史截断仍拦截可见的单腿回滚、同腿回补与普通调仓，允许正常尾批和已配对补差', () => {
  for (const [reduceOnly, text] of [[false, 'koru-br-rollback'], [true, 'cx-bh-restore']] as const) {
    const first = makeOrder(koruBn, 'A', { qty: '5', average: '110', reduceOnly });
    const repair = makeOrder(koruBn, 'A', { qty: '5', average: '109', reduceOnly: !reduceOnly, text });
    let s = makeLedger(koruBn);
    for (const o of [makeOrder(koruBn, 'A', { qty: '10', average: '100' }),
      makeOrder(koruBn, 'B', { qty: '10', average: '101' }), first, repair]) s = applyFill(s, o);
    for (const contiguousFrom of [1, 2, 4]) {
      const recent = recentOf('primary', [first, repair].map(order => ({ order })), { truncated: true, contiguousFrom });
      assert.deepEqual(evalEntry(koruBn, s, recent), { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' });
    }
    const addA = makeOrder(koruBn, 'A', { qty: '5', average: '100' });
    const addB = makeOrder(koruBn, 'B', { qty: '5', average: '101' });
    const gap = recentOf('primary', [{ order: first }, { order: repair }, { rowid: 4, order: addA },
      { rowid: 5, order: addB }], { contiguousFrom: 4 });
    assert.deepEqual(evalEntry(koruBn, applyFill(applyFill(s, addA), addB), gap),
      { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' });
  }
  const a = makeOrder(koruBn, 'A', { qty: '10', average: '100' });
  const b = makeOrder(koruBn, 'B', { qty: '10', average: '101' });
  const open = applyFill(makeLedger(koruBn), a);
  const reb = { ...b, text: 'cx-reb-ordinary' };
  assert.deepEqual(evalEntry(koruBn, applyFill(open, reb, { rebalance: true }), recentOf('primary', [{ order: reb }])),
    { entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' });
  const held = applyFill(open, b);
  assert.equal(evalEntry(koruBn, held, recentOf('primary', [{ order: b }])).entryCostReference?.spreadBps, '100');
  const reduce = makeOrder(koruBn, 'A', { qty: '4', average: '105', reduceOnly: true });
  const other = makeOrder(koruBn, 'B', { qty: '4', average: '105', reduceOnly: true, text: 'koru-br-close' });
  const recent = recentOf('primary', [reduce, other].map(order => ({ order })));
  assert.equal(evalEntry(koruBn, applyFill(applyFill(held, reduce), other), recent).entryCostReference?.spreadBps, '100');
});

test('同名异物即使两腿有成本也不展示实际或参考开仓价差', () => {
  for (const base of ['EDGE', 'TQQQ']) {
    const pair: PairConfig = { id: 'custom', ratioMode: 'qty', ratio: '1',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_' + base + '_USDT', side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_' + base + '_USDT', side: 'SHORT' } };
    const a = makeOrder(pair, 'A', { qty: '1', average: '100' });
    const b = makeOrder(pair, 'B', { qty: '1', average: '101' });
    const s = applyFill(applyFill(makeLedger(pair), a), b);
    const full = evalEntry(pair, s, recentOf('primary', [{ order: a }, { order: b }]));
    const partial = evalEntry(pair, s, recentOf('primary', [{ order: b }]));
    for (const basis of [full.entryBasis, partial.entryCostReference]) {
      assert.equal(basis?.avgPriceA, '100');
      assert.equal(basis?.avgPriceB, '101');
      assert.equal(basis?.spreadBps, null);
      assert.equal(basis?.spreadUnavailableReason, 'non-spread-pair');
    }
  }
});

test('同向同量换仓时，交易所创建时间晚于本腿末笔成本就撤下原仓均价和价差', async () => {
  const first = makeOrder(koruBn, 'A', { qty: '10', average: '100', at: NOW - 3600000 });
  const second = makeOrder(koruBn, 'B', { qty: '10', average: '101', at: NOW - 500 });
  const s = applyFill(applyFill(makeLedger(koruBn), first), second);
  const uid = '31415';
  s.binding!.uid = uid;
  const positions = { [koruBn.legA.symbol]: '10', [koruBn.legB.symbol]: '-10' };
  const snapshot = (created: number) => withPositionEvidence(makeAccount(positions, { uid }), {
    [koruBn.legA.symbol]: ['123', String(created)], [koruBn.legB.symbol]: ['456', String(second.at)] });
  const before = await snapshot(first.at), reopened = await snapshot(NOW - 60000);
  const recent = recentOf('primary', [{ order: second }]);
  assert.equal(evalEntry(koruBn, s, recent, { account: before }).entryCostReference?.spreadBps, '100');
  for (const window of [recent, recentOf('primary', [{ order: first }, { order: second }])]) {
    assert.deepEqual(evalEntry(koruBn, s, window, { account: reopened }),
      { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  }
});

test('加仓后成本时点有效，断层前的换仓或对冲冲突仍否决参考，干净记录不跨断层拼接', async () => {
  const first = makeOrder(koruBn, 'A', { qty: '10', average: '100', at: NOW - 3600000 });
  const second = makeOrder(koruBn, 'B', { qty: '10', average: '101', at: NOW - 3500000 });
  const addA = makeOrder(koruBn, 'A', { qty: '5', average: '100', at: NOW - 600 });
  const addB = makeOrder(koruBn, 'B', { qty: '5', average: '101', at: NOW - 500 });
  let s = makeLedger(koruBn);
  for (const order of [first, second, addA, addB]) s = applyFill(s, order);
  const uid = '31415';
  s.binding!.uid = uid;
  const current = makeAccount({ [koruBn.legA.symbol]: '15', [koruBn.legB.symbol]: '-15' }, { uid });
  const account = await withPositionEvidence(structuredClone(current), {
    [koruBn.legA.symbol]: ['123', String(NOW - 60000)], [koruBn.legB.symbol]: ['456', String(second.at)] });
  const invalid = { entryBasis: null, entryBasisUnavailableReason: 'unverified' };
  for (const start of [3, 4]) {
    const recent = recentOf('primary', [{ order: first }, { order: second },
      { rowid: start, order: addA }, { rowid: start + 1, order: addB }], { contiguousFrom: start === 3 ? 1 : start });
    const clean = evalEntry(koruBn, s, recent, { account: current });
    if (start === 3) assert.equal(clean.entryBasis?.spreadBps, '100');
    else {
      assert.equal(clean.entryBasis, null);
      assert.equal(clean.entryCostReference?.spreadBps, '100');
    }
    assert.deepEqual(evalEntry(koruBn, s, recent, { account }), invalid);
    recent.groups.get('primary')![0]!.hedgeConflict = true;
    assert.deepEqual(evalEntry(koruBn, s, recent, { account: current }), invalid);
  }
});

test('MAGMA 加仓后历史不全只给本组成本参考，账实、成本时点或绑定不符不补均价', () => {
  const pair: PairConfig = { id: 'magma', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' } };
  const fills = [
    makeOrder(pair, 'A', { qty: '86', average: '3.32' }), makeOrder(pair, 'B', { qty: '86', average: '3.33' }),
    makeOrder(pair, 'A', { qty: '86', average: '3.4' }), makeOrder(pair, 'B', { qty: '86', average: '3.4068' }),
  ];
  let s = makeLedger(pair);
  for (const order of fills) s = applyFill(s, order);
  const recent = recentOf('primary', fills.slice(2).map(order => ({ order })), { truncated: true });
  const expected = { avgPriceA: '3.36', avgPriceB: '3.3684', spreadBps: '25' };
  assert.deepEqual(evalEntry(pair, s, recent), { entryBasis: null, entryBasisUnavailableReason: 'history-truncated',
    entryCostReference: { ...expected, costAt: NOW - 500 } });
  assert.deepEqual(evalEntry(pair, s, recentOf('primary', fills.map(order => ({ order })))), { entryBasis: expected });
  const conflict = structuredClone(recent);
  conflict.groups.get('primary')![0]!.hedgeConflict = true;
  assert.deepEqual(evalEntry(pair, s, conflict), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  const held = { [pair.legA.symbol]: '172', [pair.legB.symbol]: '-172' };
  for (const account of [makeAccount(held, { uid: 'other' }), makeAccount(held, { at: NOW - 501 }),
    makeAccount({ ...held, [pair.legB.symbol]: '-173' })]) {
    assert.deepEqual(evalEntry(pair, s, recent, { account }), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  }
  s.costs!.binding = 'previous';
  assert.deepEqual(evalEntry(pair, s, recent), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });
});

test('状态门禁、L054 过期快照、L205 外部未追踪仓、成本偏差与畸形订单均 fail-closed', () => {
  let base = makeLedger(koruBn);
  const oA = makeOrder(koruBn, 'A', { qty: '5', average: '100', at: NOW - 1000 });
  const oB = makeOrder(koruBn, 'B', { qty: '5', average: '101', at: NOW - 900 });
  base = applyFill(base, oA);
  base = applyFill(base, oB);
  const recent = recentOf('primary', [oA, oB].map(order => ({ order })));

  // Baseline passes
  assert.deepEqual(evalEntry(koruBn, base, recent), { entryBasis: { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' } });

  // Unverified gates
  const unverifiedMutators: [string, (s: Ledger) => void][] = [
    ['inBatch', s => { s.inBatch = true; }],
    ['job.review', s => { s.job!.status = 'review'; }],
    ['costs.maker', s => { s.costs!.maker = { symbol: koruBn.legA.symbol, text: 'koru-m-x', id: '1', before: '0', filled: '1' }; }],
    ['pendingConflict', s => { s.pendingConflict = true; }],
    ['iocConflict', s => { s.iocEvidence = { ...emptyEvidence(), pendingConflict: true }; }],
    ['closeReview', s => { s.closeReview = 'cx-m-1'; }],
    ['adl.review', s => { s.adl = { seen: [], incident: { symbol: koruBn.legA.symbol, at: NOW, qty: '1', status: 'review', message: '' } }; }],
    ['residual', s => { setOwnedSymbol(s, koruBn.legB.symbol, '-4'); }],
  ];
  for (const [label, mutate] of unverifiedMutators) {
    const copy = structuredClone(base);
    mutate(copy);
    assert.deepEqual(evalEntry(koruBn, copy, recent), { entryBasis: null, entryBasisUnavailableReason: 'unverified' }, label);
  }
  // Missing/stale/wrong-uid/L054/L205 account checks
  assert.deepEqual(evalEntry(koruBn, base, recent, { account: undefined }), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  assert.deepEqual(evalEntry(koruBn, base, recent, { account: makeAccount({ [koruBn.legA.symbol]: '5', [koruBn.legB.symbol]: '-5' }, { at: NOW - 6000 }) }), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  assert.deepEqual(evalEntry(koruBn, base, recent, { account: makeAccount({ [koruBn.legA.symbol]: '5', [koruBn.legB.symbol]: '-5' }, { uid: 'other' }) }), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  // L054: snapshot at NOW - 1500 < cost.at (NOW - 900)
  assert.deepEqual(evalEntry(koruBn, base, recent, { account: makeAccount({ [koruBn.legA.symbol]: '5', [koruBn.legB.symbol]: '-5' }, { at: NOW - 1500 }) }), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });
  // L205: external untracked position on exchange (+6 vs held +5)
  assert.deepEqual(evalEntry(koruBn, base, recent, { account: makeAccount({ [koruBn.legA.symbol]: '6', [koruBn.legB.symbol]: '-5' }) }), { entryBasis: null, entryBasisUnavailableReason: 'unverified' });

  // Missing-basis gates
  const noCost = structuredClone(base);
  delete noCost.costs;
  assert.deepEqual(evalEntry(koruBn, noCost, recent), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });

  const driftCost = structuredClone(base);
  driftCost.costs!.legs[koruBn.legA.symbol].value = '501'; // 0.2% > 0.1%
  assert.deepEqual(evalEntry(koruBn, driftCost, recent), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });

  const nonTerminal = recentOf('primary', [{ order: { ...oA, terminal: false } }, { order: oB }]);
  assert.deepEqual(evalEntry(koruBn, base, nonTerminal), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });

  const badDir = recentOf('primary', [{ order: { ...oA, reduceOnly: true } }, { order: oB }]);
  assert.deepEqual(evalEntry(koruBn, base, badDir), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });

  const noAvg = recentOf('primary', [{ order: { ...oA, average: null } }, { order: oB }]);
  assert.deepEqual(evalEntry(koruBn, base, noAvg), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });

  const crossZero = recentOf('primary', [{ order: { ...oA, qty: '8', filled: '8' } }, { order: oB }]);
  assert.deepEqual(evalEntry(koruBn, base, crossZero), { entryBasis: null, entryBasisUnavailableReason: 'missing-basis' });
});

test('SQLite 重开持久化、共享合约隔离（L205）与 pruneExecs 中间断层检测（L093）', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-entry-sqlite-'));
  let store = ledgerStore();
  let primary = openLedger(dir, () => {}, undefined, () => NOW, undefined, store, 'primary');
  t.after(() => {
    try { primary.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  // Setup primary (Gate KORU +5 / BN KORU -5)
  const pInit = makeLedger(koruBn);
  primary.update(d => Object.assign(d, pInit));
  const pA = makeOrder(koruBn, 'A', { qty: '5', average: '100', at: NOW - 3000 });
  const pB = makeOrder(koruBn, 'B', { qty: '5', average: '101', at: NOW - 2900 });
  for (const o of [pA, pB]) {
    primary.update(d => {
      d.job!.pending = { ...o };
      d.job!.makerFilled = '0';
      Object.assign(d, emptyEvidence(), { pendingId: o.id, pendingAt: o.at });
    });
    primary.update(d => {
      const sym = intentSymbol(o);
      const next = new D(ownedQtyFor(d, sym)).plus(o.side === 'BUY' ? o.filled : new D(o.filled).neg());
      setOwnedSymbol(d, sym, next.toFixed());
      d.job!.pending = null;
      Object.assign(d, emptyEvidence());
    }, undefined, o);
  }

  // Setup secondary group sharing GATE_FUTURE_KORU_USDT (+3 / OKX -3)
  const secId = digest(pairKey(koruOkx));
  const secondary = openLedger(dir, () => {}, undefined, () => NOW, undefined, store, secId, koruOkx);
  t.after(() => { try { secondary.close(); } catch { /* ignore */ } });
  const sInit = makeLedger(koruOkx, primary.state.bindingVersion);
  secondary.update(d => Object.assign(d, sInit));
  const sA = makeOrder(koruOkx, 'A', { qty: '3', average: '104', at: NOW - 2000 });
  const sB = makeOrder(koruOkx, 'B', { qty: '3', average: '105.04', at: NOW - 1900 });
  for (const o of [sA, sB]) {
    secondary.update(d => {
      d.job!.pending = { ...o };
      d.job!.makerFilled = '0';
      Object.assign(d, emptyEvidence(), { pendingId: o.id, pendingAt: o.at });
    });
    secondary.update(d => {
      const sym = intentSymbol(o);
      const next = new D(ownedQtyFor(d, sym)).plus(o.side === 'BUY' ? o.filled : new D(o.filled).neg());
      setOwnedSymbol(d, sym, next.toFixed());
      d.job!.pending = null;
      Object.assign(d, emptyEvidence());
    }, undefined, o);
  }

  // Shared account matches sum: GATE = 5 + 3 = 8, BN = -5, OKX = -3
  const sharedAccount = makeAccount({
    [koruBn.legA.symbol]: '8',
    [koruBn.legB.symbol]: '-5',
    [koruOkx.legB.symbol]: '-3',
  });
  let risk = portfolioRisk(store, () => NOW);
  risk.observe('primary', sharedAccount);
  let rows = risk.view().pairs;
  const r1 = rows.find(r => r.key === pairKey(koruBn))!;
  const r2 = rows.find(r => r.key === pairKey(koruOkx))!;
  assert.deepEqual(r1.entryBasis, { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' });
  assert.deepEqual(r2.entryBasis, { avgPriceA: '104', avgPriceB: '105.04', spreadBps: '100' });

  // External +1 on shared GATE leg blocks BOTH groups (L205)
  risk.observe('primary', makeAccount({
    [koruBn.legA.symbol]: '9',
    [koruBn.legB.symbol]: '-5',
    [koruOkx.legB.symbol]: '-3',
  }, { at: NOW + 1 }));
  const badRows = portfolioRisk(store, () => NOW + 1);
  badRows.observe('primary', makeAccount({
    [koruBn.legA.symbol]: '9',
    [koruBn.legB.symbol]: '-5',
    [koruOkx.legB.symbol]: '-3',
  }, { at: NOW + 1 }));
  for (const r of badRows.view().pairs) {
    assert.equal(r.entryBasis, null);
    assert.equal(r.entryBasisUnavailableReason, 'unverified');
  }

  // Close and reopen SQLite from disk -> entryBasis persists identically!
  assert.equal(primary.readRecent(Number.NaN), null);
  assert.equal(primary.readRecent(1.5), null);
  assert.equal(primary.readRecent(0), null);
  secondary.close();
  assert.equal(secondary.readRecent(), null);
  primary.close();
  assert.equal(store.recent, undefined);
  assert.equal(primary.readRecent(), null);
  store = ledgerStore();
  primary = openLedger(dir, () => {}, undefined, () => NOW, undefined, store, 'primary');
  // Transient readRecent() throw in portfolioRisk.view() degrades to history-truncated instead of throwing
  const origReadRecent = store.readRecent;
  store.readRecent = () => { throw new Error('SQLITE_BUSY'); };
  const busyRisk = portfolioRisk(store, () => NOW);
  busyRisk.observe('primary', sharedAccount);
  for (const r of busyRisk.view().pairs) {
    assert.equal(r.entryBasis, null);
    assert.equal(r.entryBasisUnavailableReason, 'history-truncated');
    assert.equal(r.entryCostReference, undefined, '读取失败时不能跳过窗口内的修复检查');
  }
  store.readRecent = origReadRecent;
  risk = portfolioRisk(store, () => NOW);
  risk.observe('primary', sharedAccount);
  rows = risk.view().pairs;
  assert.deepEqual(rows.find(r => r.key === pairKey(koruBn))!.entryBasis, { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' });
  assert.deepEqual(rows.find(r => r.key === pairKey(koruOkx))!.entryBasis, { avgPriceA: '104', avgPriceB: '105.04', spreadBps: '100' });

  // Simulate pruneExecs middle gap: insert a dummy row between primary (rowids 1,2) and secondary (rowids 3,4),
  // then delete rowid 3 and move secondary to rowids 4,5 -> surviving rowids [1, 2, 4, 5] -> contiguousFrom === 4!
  primary.close();
  const rawDb = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
  const secRows = rawDb.prepare('SELECT rowid, text, jobId, payload FROM executions ORDER BY rowid').all() as {
    rowid: number; text: string; jobId: string | null; payload: string;
  }[];
  assert.equal(secRows.length, 4);
  // Delete rowids 3,4 and reinsert after a dummy rowid 3 (then delete dummy) so rowids become [1, 2, 5, 6]
  rawDb.prepare('DELETE FROM executions WHERE rowid IN (3, 4)').run();
  rawDb.prepare('INSERT INTO executions(rowid, text, jobId, payload) VALUES (3, ?, NULL, ?)').run('dummy-pruned', secRows[2]!.payload);
  rawDb.prepare('INSERT INTO executions(rowid, text, jobId, payload) VALUES (5, ?, ?, ?)').run(secRows[2]!.text, secRows[2]!.jobId, secRows[2]!.payload);
  rawDb.prepare('INSERT INTO executions(rowid, text, jobId, payload) VALUES (6, ?, ?, ?)').run(secRows[3]!.text, secRows[3]!.jobId, secRows[3]!.payload);
  rawDb.prepare('DELETE FROM executions WHERE rowid = 3').run();
  rawDb.close();

  store = ledgerStore();
  primary = openLedger(dir, () => {}, undefined, () => NOW, undefined, store, 'primary');
  const recentAfterGap = primary.readRecent()!;
  assert.equal(recentAfterGap.truncated, false);
  assert.equal(recentAfterGap.contiguousFrom, 5);
  risk = portfolioRisk(store, () => NOW);
  risk.observe('primary', sharedAccount);
  rows = risk.view().pairs;
  // Primary (rowids 1,2 < contiguousFrom 5) -> history-truncated!
  const primaryAfterGap = rows.find(r => r.key === pairKey(koruBn))!;
  assert.equal(primaryAfterGap.entryBasis, null);
  assert.equal(primaryAfterGap.entryBasisUnavailableReason, 'history-truncated');
  assert.deepEqual(primaryAfterGap.entryCostReference, { avgPriceA: '100', avgPriceB: '101', spreadBps: '100', costAt: pB.at });
  // Secondary (rowids 5,6 >= contiguousFrom 5) -> still VALID!
  const secAfterGap = rows.find(r => r.key === pairKey(koruOkx))!;
  assert.deepEqual(secAfterGap.entryBasis, { avgPriceA: '104', avgPriceB: '105.04', spreadBps: '100' });
});

test('ADL jobless execution 落库与 limit 截断边界核验', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-entry-adl-'));
  const store = ledgerStore();
  const book = openLedger(dir, () => {}, undefined, () => NOW, undefined, store, 'primary');
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  const init = makeLedger(koruBn);
  book.update(d => Object.assign(d, init));
  const oA = makeOrder(koruBn, 'A', { qty: '10', average: '100', at: NOW - 3000 });
  const oB = makeOrder(koruBn, 'B', { qty: '10', average: '101', at: NOW - 2900 });
  for (const o of [oA, oB]) {
    book.update(d => {
      d.job!.pending = { ...o };
      d.job!.makerFilled = '0';
      Object.assign(d, emptyEvidence(), { pendingId: o.id, pendingAt: o.at });
    });
    book.update(d => {
      const sym = intentSymbol(o);
      const next = new D(ownedQtyFor(d, sym)).plus(o.side === 'BUY' ? o.filled : new D(o.filled).neg());
      setOwnedSymbol(d, sym, next.toFixed());
      d.job!.pending = null;
      Object.assign(d, emptyEvidence());
    }, undefined, o);
  }
  const adlA = makeOrder(koruBn, 'A', {
    qty: '4', reduceOnly: true, average: null, orderType: 'MARKET',
    text: 'cx-adl-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', at: NOW - 1500,
  });
  const rebB = makeOrder(koruBn, 'B', {
    qty: '4', reduceOnly: true, average: '102', tif: 'IOC',
    text: 'cx-reb-adl-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', at: NOW - 1400,
  });
  book.update(d => {
    setOwnedSymbol(d, koruBn.legA.symbol, '6');
    recordJoblessExecution(d, adlA);
  });
  book.update(d => {
    d.rebalance = {
      ...emptyRebalanceState(),
      pending: {
        intent: { ...rebB }, pair: koruBn, targetLeg: 'legB', reason: 'adl',
        sentAt: rebB.at, updatedAt: rebB.at, orderId: rebB.id, filled: rebB.filled,
        positive: true, conflict: false, reads: 0, baseOwned: '-10', action: 'reduce',
      },
    };
  });
  book.update(d => {
    setOwnedSymbol(d, koruBn.legB.symbol, '-6');
    d.rebalance!.pending = null;
    recordRebalanceCost(d, rebB);
    recordJoblessExecution(d, rebB);
  });

  const risk = portfolioRisk(store, () => NOW);
  risk.observe('primary', makeAccount({ [koruBn.legA.symbol]: '6', [koruBn.legB.symbol]: '-6' }));
  assert.deepEqual(risk.view().pairs[0]!.entryBasis, { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' });

  // Limit truncation (readRecent(2) cuts off oA/oB) -> history-truncated
  const truncatedRecent = book.readRecent(2)!;
  assert.equal(truncatedRecent.truncated, true);
  assert.equal(truncatedRecent.contiguousFrom, 3);
  assert.deepEqual(
    evalEntry(koruBn, book.state, truncatedRecent),
    { entryBasis: null, entryBasisUnavailableReason: 'history-truncated',
      entryCostReference: { avgPriceA: '100', avgPriceB: '101', spreadBps: '100', costAt: rebB.at } },
  );
});

async function entryFixture(t: TestContext, missingGateId = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-entry-e2e-'));
  let clock = NOW;
  mockCrossExClock(t, () => clock);
  const positions = flat();
  const history = koruPositionHistory();
  const orders: Order[] = [];
  const makeQuote = (venue: 'GATE' | 'BINANCE' | 'OKX', at: number) => {
    const gate = venue === 'GATE';
    const bid = gate ? '9.99' : '10.01';
    const ask = gate ? '10' : '10.02';
    return {
      venue, at, bid, ask, mark: '10', markAt: at, funding: '0.0001', nextFunding: at + 600_000,
      bids: [[bid, '100000']] as [string, string][], asks: [[ask, '100000']] as [string, string][],
      ruleAt: at, capacity: null, capacityAt: at, error: null, capacityError: null,
      rule: {
        min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
        defaultLeverage: '5', supportCross: true,
        tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: gate ? '25' : '20' }],
      },
    };
  };
  const svc = openCrossEx({
    dir,
    now: () => clock,
    assertWriter() {},
    holdLocks: async () => ({ release() {} }),
    market: {
      read: async short => ({ gate: makeQuote('GATE', clock), short: makeQuote(short, clock) }),
      readPair: async p => ({
        gate: { ...makeQuote(p.legA.venue as 'GATE', clock), symbol: p.legA.symbol },
        short: { ...makeQuote(p.legB.venue as 'BINANCE', clock), symbol: p.legB.symbol },
      }),
    },
    clientFactory: (_c, _f, guard) => ({
      async account() {
        return history.read(makeAccount({
          GATE_FUTURE_KORU_USDT: positions.GATE,
          BINANCE_FUTURE_KORU_USDT: positions.BINANCE,
          OKX_FUTURE_KORU_USDT: positions.OKX,
        }, {
          uid: '31415',
          at: clock,
          equity: '100000',
          available: '100000',
          initialMargin: '0',
          leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
        }));
      },
      async history() { return { orders, trades: [] }; },
      async setLeverage() {},
      async place(intent) {
        guard!();
        const id = String(orders.length + 1);
        const delta = Number(intent.qty) * (intent.side === 'BUY' ? 1 : -1);
        const venue = intent.venue as keyof typeof positions, before = positions[venue];
        positions[venue] = String(Number(before) + delta);
        history.fill(venue, before, positions[venue], clock);
        if (missingGateId && venue === 'GATE') history.rows.GATE!.id = '';
        orders.push({
          ...intent, id, filled: intent.qty, average: intent.price, at: clock,
          status: 'FILLED', terminal: true, fee: '0', feeCoin: 'USDT',
        });
        return id;
      },
      async lookup(intent) { return orders.find(o => o.text === intent.text) ?? null; },
      async proveMissing() { throw new Error('missing'); },
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

  const send = (op: 'setup' | 'start', data: object, id: string) =>
    svc.command(op, { confirm: true, requestId: id, ...data }, 'e2e');
  await send('setup', {
    bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'e2e-setup');

  // Batch 1: slippageBps 0 -> Gate 10, Binance 10.01
  const p1 = await svc.preview({
    action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60,
    spreadBps: '-50', slippageBps: '0', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
  }, 'e2e');
  await send('start', { previewId: p1.previewId }, 'e2e-open-1');
  await svc.tick();
  const first = await svc.state('BINANCE');
  clock += 1000;

  // Batch 2: slippageBps 20 -> Gate 10.02, Binance 9.989
  const previewAdd = () => svc.preview({
    action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60,
    spreadBps: '-50', slippageBps: '20', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
  }, 'e2e');
  return { svc, send, orders, first, previewAdd, history, advance: () => { clock += 1000; } };
}

test('端到端 openCrossEx 首腿成交缺少 Gate 仓号时保留待核，禁止对冲和加仓', async t => {
  const { orders, first, previewAdd } = await entryFixture(t, true);
  assert.equal(first.job?.status, 'review', first.job?.message);
  assert.match(first.job!.message, /GATE 持仓编号或创建时间/);
  await assert.rejects(previewAdd, /请先停止或核对当前任务/);
  assert.deepEqual(orders.map(o => [o.venue, o.side, o.filled]), [['GATE', 'BUY', '10']]);
});

test('端到端 openCrossEx 两批真实开仓/加仓自动产出加权开仓均价与实际价差', async t => {
  const { svc, send, orders, first, previewAdd, history, advance } = await entryFixture(t);
  assert.equal(first.job?.status, 'completed', first.job?.message);
  const original = structuredClone(history.rows);
  const p2 = await previewAdd();
  await send('start', { previewId: p2.previewId }, 'e2e-open-2');
  await svc.tick();
  advance();

  assert.equal(orders.length, 4);
  const state = await svc.state('BINANCE');
  assert.equal(state.job?.status, 'completed', state.job?.message);
  for (const venue of ['GATE', 'BINANCE'] as const) {
    assert.deepEqual(history.rows[venue], { ...original[venue], updated: NOW + 1000 });
  }
  const row = state.portfolio?.pairs.find(p => p.key === pairKey(koruBn));
  assert.ok(row?.entryBasis);
  assert.equal(row.entryBasis.avgPriceA, '10.01');
  // Batch 1 BN sell 10.01, Batch 2 BN sell floor(10.01 * (1 - 0.002), 0.001) = 9.989 -> avg = 9.9995
  const expectedAvgB = new D(orders[1]!.average!).plus(orders[3]!.average!).div(2).toFixed();
  assert.equal(row.entryBasis.avgPriceB, expectedAvgB);
  const expectedSpread = new D(expectedAvgB).minus('10.01').div('10.01').mul(10_000).toDecimalPlaces(8).toFixed();
  assert.equal(row.entryBasis.spreadBps, expectedSpread);
});
