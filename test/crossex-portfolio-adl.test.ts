import assert from 'node:assert/strict';
import { magma, magmaFeed } from './crossex-aster-fixture.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { gate, hl, pumpFeed, pumpPair } from './crossex-hyperliquid-fixture.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { confirmedRouterFailure, createClient, LIGHTER_ORDER_LIMIT, LIGHTER_ORDER_LIMIT_MESSAGE, OrderEvidence, OrderRejected, pushedOrder } from '../src/crossex/client.ts';
import { adlReduction, applyAdlRestart, createAdlMonitor } from '../src/crossex/adl.ts';
import { autoResumeAt, checkLateMakerClosePush, grantAutoResume, runAutoResume } from '../src/crossex/auto-resume.ts';
import { capturePush, checkLateRouterEvidence, hasPrivateRead, privateReads, watchEvidence } from '../src/crossex/evidence.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { markRestart, type Runtime } from '../src/crossex/execution.ts';
import { executePairBatch, MAX_GENERIC_REPAIR_SLICES, reconcileGenericPending, repairGenericResidual } from '../src/crossex/generic-exec.ts';
import { D } from '../src/crossex/guards.ts';
import { recordKoruBasis } from '../src/crossex/koru-basis.ts';
import { advanceKoruFok, applyKoruFill } from '../src/crossex/koru-settlement.ts';
import { digest, flat, ledgerStore, openLedger, type Book } from '../src/crossex/ledger.ts';
import { hedgeQuality } from '../src/crossex/hedge-quality.ts';
import type { Quote } from '../src/crossex/market.ts';
import { legacyKoruPair, ownedQtyFor, pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { portfolioClient } from '../src/crossex/portfolio-account.ts';
import { adlPeerOwned, portfolioAdlHistory, registerPortfolioAdl } from '../src/crossex/portfolio-adl.ts';
import { portfolioRisk } from '../src/crossex/portfolio-risk.ts';
import { resolvePendingRebalance } from '../src/crossex/rebalance.ts';
import type { Account, AdlOrder, CrossExClient, Intent, Job, LegSpec, Order, PairConfig } from '../src/crossex/types.ts';

const left: PairConfig = {
  id: 'a', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
};
const right: PairConfig = {
  ...left, id: 'b', legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' },
};
const hit = left.legA.symbol, x = left.legB.symbol, y = right.legB.symbol;
const uid = '456', secondary = digest(pairKey(right));

function makeJob(pair: PairConfig, at: number): Job {
  return {
    id: 'job-' + pair.id, status: 'completed', message: '', done: '0', batches: 0, nextAt: null, createdAt: at,
    updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
    plan: { pair, mode: 'maker', action: 'open', short: 'BINANCE', qty: '20', slice: '10',
      intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '150000',
      gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
  };
}

const defaultPair = left;
const lighterPair: PairConfig = {
  id: 'lighter-trump', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_TRUMP_USDC', side: 'LONG' },
  legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_TRUMP_USDC', side: 'SHORT' },
};

function fixture(t: TestContext, left = defaultPair) {
  const right: PairConfig = { ...left, id: 'b', legB: left === defaultPair
    ? { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' }
    : { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_TRUMP_USDT', side: 'SHORT' } };
  const hit = left.legA.symbol, x = left.legB.symbol, y = right.legB.symbol, secondary = digest(pairKey(right));
  const dir = mkdtempSync(join(tmpdir(), 'cx-portfolio-adl-'));
  let time = 1_800_000_000_000, writer = true;
  const now = () => time;
  const assertWriter = () => { if (!writer) throw new Error('lost writer'); };
  const positions: Record<string, string> = { [hit]: '16', [x]: '-6', [y]: '-10' };
  const orders: Order[] = [], events: AdlOrder[] = [], lookups: string[] = [];
  const reservations: [number | null, string | undefined][] = [], purposes: (string | undefined)[] = [];
  const flags = { hidden: false, blocked: false, stale: false, changeDetail: false, fail: false, invalidStep: false,
    detail: (_o: Order): Record<string, unknown> | undefined => undefined,
    changeQuote: (_quote: Quote) => {}, changeAccount: (_account: Account, _identities: Record<string, [string, string]>) => {},
    beforeSend: async () => {}, onPlace: (_o: Order) => {}, fill: (o: Order): string => o.qty, quota: 0 };
  const quote = (leg: LegSpec): Quote => ({
    venue: leg.venue, symbol: leg.symbol, at: flags.stale ? time - 6001 : time, mark: '100', markAt: time,
    ask: '100.01', bid: '99.99', asks: [['100.01', '200']], bids: [['99.99', '200']], funding: null,
    nextFunding: null, ruleAt: time, capacityAt: time, capacity: null, capacityError: null, error: null,
    ...(leg.venue === 'HYPERLIQUID' ? { quoteCoin: 'USDC', bookSpec: { at: time, native: leg.symbol.split('_')[2], value: '1', tick: '0.01', step: '0.1' } } : {}),
    ...(leg.venue === 'ASTER' ? { quoteCoin: 'USDT', bookSpec: { at: time, native: 'MAGMAUSDT', value: '1', tick: '0.01', step: '0.1',
      aster: { minPrice: '0.01', maxPrice: '200', minQty: '0.1', maxQty: '1000', minQuote: '5', up: '1.1', down: '0.9' } } } : {}),
    ...(leg.venue === 'LIGHTER' ? { bookSpec: { at: time, native: 'TRUMP:15', value: '1',
      lighter: { minQuote: '10', maxQuote: '2000', maxPrice: '100000', maxBase: '1000', reduceOnly: false } } } : {}),
    rule: { ...(leg.venue === 'HYPERLIQUID' ? { hlMaxNotional: '5000000' } : {}),
      tick: '0.01', min: '0.1', step: flags.invalidStep && leg.symbol === hit ? '3' : '0.1',
      minNotional: '5', maxLimit: '1000', maxMarket: '1000', defaultLeverage: '5', supportRpi: true,
      tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }] },
  });
  const account = (): Account => ({
    at: time, uid, positions: flat(), positionsBySymbol: { ...positions }, openOrders: [], risks: {},
    positionVersion: 'fixture-v1',
    ...(left !== defaultPair ? { assetPrices: { USDC: '1' } } : {}),
    initialMargin: '10', equity: '100000', available: '90000', openBlocked: null,
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, leverageBySymbol: { [hit]: '5', [x]: '5', [y]: '5' },
  });
  function connect(init: boolean) {
    const root = ledgerStore();
    const risk = portfolioRisk(root, now);
    const a = openLedger(dir, assertWriter, undefined, now, undefined, root);
    const initGroup = (book: Book, pair: PairConfig, qty: string, at: number) => book.update(s => {
      s.binding = { uid, fingerprint: 'fake' };
      s.activePair = pair;
      s.job = makeJob(pair, at);
      setOwnedSymbol(s, hit, qty);
      setOwnedSymbol(s, pair.legB.symbol, '-' + qty);
      s.adl = { seen: [], arm: { since: time - 1000, job: s.job.id, pair: pairKey(pair), index: false,
        positions: { [hit]: { identity: 'same', updated: at }, [pair.legB.symbol]: { identity: 'short', updated: at } } } };
    });
    if (init) initGroup(a, left, '6', time - 2000);
    const b = openLedger(dir, assertWriter, undefined, now, undefined, root, secondary, right);
    if (init) initGroup(b, right, '10', time - 1500);
    const interrupts: string[] = [];
    function engine(id: string, book: Book, peer: Book) {
      registerPortfolioAdl(book, {
        root, id, read: () => ({ groups: { primary: a.state, [secondary]: b.state }, journal: a.state.portfolioAdl }),
        update: change => a.updateAll(groups => change(groups, groups.primary!.portfolioAdl ??= { events: [] })),
      });
      const pair = book.state.activePair!;
      const readPair = async () => {
        const gate = quote(pair.legA), short = quote(pair.legB);
        flags.changeQuote(gate);
        flags.changeQuote(short);
        return { gate, short };
      };
      const runtime: Runtime = {
        book, reads: privateReads(book, now, undefined, () => [peer]), now, market: { read: readPair, readPair },
        pause: async ms => { time += ms; }, stopping: () => false, cancelMaker: async () => { assert.fail(); },
        checkL205BeforeOpen(_plan, amount, _take, margin, purpose) {
          flags.quota++;
          reservations.push([amount, margin]);
          purposes.push(purpose);
          if (flags.blocked) throw new Error('no quota');
        },
        client(guard) {
          const raw: CrossExClient = {
            account: async () => {
              const a = account();
              const identities: Record<string, [string, string]> = {};
              flags.changeAccount(a, identities);
              if (!book.state.job?.autoResume?.generic) return a;
              return withPositionEvidence(a, identities);
            },
            adlOrders: async () => structuredClone(events),
            adlRank: async () => null,
            adlDetail: async id => {
              const o = events.find(e => e.id === id)!;
              return flags.changeDetail ? { ...o, filled: '6' } : o;
            },
            adlAccount: async () => ({ account: account(), positions: {
              [hit]: { identity: 'same', updated: time }, [pair.legB.symbol]: { identity: 'short', updated: time },
            } }),
            async place(intent) {
              if (intent.text.startsWith('cx-reb-adl-')) risk.guardOrder(id, book.state, intent);
              await flags.beforeSend();
              guard!();
              assert.equal(book.state.rebalance?.pending?.intent.text ?? book.state.job!.pending?.text, intent.text);
              const o: Order = { ...intent, id: String(orders.length + 10), terminal: true, at: time,
                status: 'FILLED', filled: intent.qty, average: intent.price };
              o.filled = flags.fill(o);
              if (!new D(o.filled).eq(o.qty)) o.status = 'CANCELLED';
              if (new D(o.filled).isZero()) o.average = null;
              orders.push(o);
              positions[o.symbol!] = new D(positions[o.symbol!]!).plus(new D(o.filled).times(o.side === 'BUY' ? 1 : -1)).toFixed();
              flags.onPlace(o);
              if (flags.hidden) throw new Error('reply lost');
              return o.id;
            },
            async lookup(intent, id, watch) {
              lookups.push(intent.text);
              const order = flags.hidden ? undefined : orders.find(o => o.text === intent.text);
              const detail = order && flags.detail(order);
              if (!detail) return order ?? null;
              return createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json(detail), undefined, uid)
                .lookup(intent, id, watch);
            },
            async history() { return { orders: [], trades: [] }; },
            async proveMissing() { assert.fail('查无不得归档保护单'); }, async setLeverage() { assert.fail(); },
          };
          return portfolioClient(raw, { self: () => book.state, peers: () => [peer.state],
            availableDebit: () => '0', observe() {} });
        },
      };
      const monitor = createAdlMonitor(runtime, () => interrupts.push(id), () => { flags.fail = true; }, () => {});
      return { runtime, monitor, book, readPair };
    }
    return { a: engine('primary', a, b), b: engine(secondary, b, a), interrupts, risk,
      close() { b.close(); a.close(); } };
  }
  let session = connect(true);
  t.after(() => { session.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get a() { return session.a; }, get b() { return session.b; }, get interrupts() { return session.interrupts; },
    get risk() { return session.risk; },
    dir, account, orders, events, positions, flags, lookups, reservations, purposes, writer(ok: boolean) { writer = ok; },
    restart() { session.close(); session = connect(false); },
    fire(qty: string) {
      events.push({ id: String(events.length + 900), symbol: hit, side: 'SELL', filled: qty, created: time - 5, at: time });
      positions[hit] = new D(positions[hit]!).minus(qty).toFixed();
      time += 100;
    },
    generic(mode: 'A' | 'B' = 'A', closing = false) {
      session.a.book.update(s => {
        const j = s.job!;
        delete s.adl;
        j.plan.makerLeg = mode;
        j.plan.action = closing ? 'close' : 'open';
        j.startOwned = closing ? '20' : '6';
        j.status = 'running';
        j.nextAt = time;
        if (closing) {
          setOwnedSymbol(s, hit, '20'); setOwnedSymbol(s, x, '-20');
          positions[hit] = '30'; positions[x] = '-20';
        }
        grantAutoResume(j);
      });
    },
    async recover() {
      time += 2500;
      await runAutoResume({ runtime: session.a.runtime, lock: async () => {}, checkLock: assertWriter, guardL205() {} });
    },
  };
}

test('共享 ADL 首次跨两组分摊原始 8.5，重开 SQLite 按原号各减 6 和 2.5，重放不再减', async t => {
  const f = fixture(t);
  assert.deepEqual(f.a.book.state.sharedSymbols, [hit]);
  assert.deepEqual(f.b.book.state.sharedSymbols, [hit]);
  f.fire('8.5');
  await Promise.all([f.b.monitor.poll(), f.a.monitor.poll()]);
  assert.deepEqual(f.interrupts.sort(), ['primary', secondary].sort());
  const record = f.a.book.state.portfolioAdl!.events[0]!;
  assert.deepEqual(record.shares.map(s => [s.id, s.qty]), [['primary', '6'], [secondary, '2.5']]);
  assert.equal(record.order.filled, '8.5');
  assert.equal(adlPeerOwned(f.b.book.state, hit), '7.5');
  assert.equal(ownedQtyFor(f.b.book.state, hit), '10');
  f.restart();
  for (const group of [f.a, f.b]) group.book.update(s => applyAdlRestart(s, group.runtime.now(), true));
  for (const group of [f.b, f.a]) {
    await group.monitor.poll();
    await group.monitor.execute();
    const result = group.book.state.adl!.incident!;
    assert.equal(result.status, 'done', result.message);
  }
  assert.deepEqual(f.orders.map(o => [o.symbol, o.qty, o.reduceOnly]), [[y, '2.5', true], [x, '6', true]]);
  assert.deepEqual(f.positions, { [hit]: '7.5', [x]: '0', [y]: '-7.5' });
  f.restart();
  assert.equal(f.a.book.state.sharedSymbols, undefined);
  assert.deepEqual(f.b.book.state.sharedSymbols, [hit]);
  await f.b.monitor.poll();
  assert.equal(f.b.monitor.delay(), Infinity);
  assert.equal(f.a.book.state.portfolioAdl!.events.length, 1);
  assert.equal(f.orders.length, 2);
});

test('CX-ADL-PEER 共享腿另一组保护单未决时等待原号，不升档，释放后只减本组且首单不越窗', async t => {
  for (const mode of ['release', 'timeout', 'budget'] as const) {
    const f = fixture(t);
    f.fire('8.5');
    await f.a.monitor.poll();
    assert.equal(f.risk.enter(secondary, f.b.book.state), true);
    assert.equal(f.risk.enter('primary', f.a.book.state), false);
    f.risk.leave(secondary);
    f.flags.hidden = true;
    f.flags.fill = () => '0';
    await f.b.monitor.execute();
    const original = f.b.book.state.rebalance!.pending!.intent.text;
    f.flags.hidden = false;
    f.flags.fill = o => o.qty;
    const { monitor, book, runtime } = f.a;
    assert.equal(f.risk.enter('primary', book.state), true);
    f.risk.leave('primary');
    await monitor.execute();
    const blocked = book.state.adl!;
    assert.equal(blocked.incident?.status, 'checking', blocked.incident?.message);
    assert.match(blocked.incident!.message, /共享合约.*未发出/);
    assert.ok(blocked.arm);
    assert.equal(blocked.incident!.firstSentAt, undefined);
    assert.equal(blocked.recovery!.zeroFillStreak, 0);
    assert.equal(blocked.recovery!.progressRecoveries, 1);
    assert.equal(book.state.rebalance?.pending, null);
    assert.equal(book.state.inBatch, false);
    assert.equal(f.b.book.state.rebalance?.pending?.intent.text, original);
    assert.equal(f.orders.length, 1);
    assert.ok(monitor.delay() >= 500);
    if (mode === 'release') {
      for (let i = 0; i < 12; i++) {
        await runtime.pause(monitor.delay());
        await monitor.execute();
      }
      assert.equal(book.state.adl!.recovery?.progressRecoveries, 13);
      assert.equal(book.state.adl!.recovery?.zeroFillStreak, 0);
      assert.ok(book.state.adl!.arm);
      assert.equal(f.orders.length, 1);
    }
    if (mode === 'budget') {
      book.update(s => { s.adl!.recovery!.progressRecoveries = 30; });
    } else {
      await resolvePendingRebalance(f.b.runtime, { keepArmForAdl: true });
      assert.equal(f.b.book.state.rebalance?.pending, null);
    }
    if (mode === 'timeout') {
      assert.equal(f.risk.enter(secondary, f.b.book.state), true);
      assert.equal(f.risk.enter('primary', book.state), false);
      await runtime.pause(90_000);
      f.risk.leave(secondary);
      assert.equal(f.risk.enter('primary', book.state), true);
      f.risk.leave('primary');
    } else await runtime.pause(monitor.delay());
    await monitor.execute();
    const incident = book.state.adl!.incident!;
    if (mode === 'release') {
      assert.equal(incident.status, 'done', incident.message);
      assert.deepEqual(f.orders.map(o => [o.symbol, o.qty]), [[y, '2.5'], [x, '6']]);
      assert.equal(ownedQtyFor(book.state, hit), '0');
      assert.equal(f.positions[hit], '7.5');
    } else {
      assert.equal(incident.stopReason, mode === 'timeout' ? 'timeout' : 'transient-exhausted', incident.message);
      assert.equal(book.state.adl?.arm, undefined);
      assert.equal(f.orders.length, 1);
    }
  }
});

test('共享 ADL 同单跨组去重、连续事件只分剩余份额，未分配组不触发保护', async t => {
  const f = fixture(t);
  f.fire('4');
  await f.b.monitor.poll();
  assert.equal(f.b.monitor.view()?.incident, undefined);
  assert.deepEqual(portfolioAdlHistory(f.b.book, f.events), []);
  f.events[0]!.filled = '4.0';
  f.fire('3');
  await f.a.monitor.poll();
  await f.b.monitor.poll();
  assert.deepEqual(f.a.book.state.portfolioAdl!.events.map(e => e.shares.map(p => p.qty)), [['4'], ['2', '1']]);
  assert.equal(f.a.book.state.adl?.incident?.qty, '6');
  assert.equal(f.b.book.state.adl?.incident?.qty, '1');
  assert.equal(f.flags.fail, false);
});

test('共享 ADL 即使本组原号齐全，用于扣除其他组份额的事件缺少历史仍不得发单', async t => {
  const f = fixture(t);
  f.fire('6');
  f.fire('1');
  await f.a.monitor.poll();
  assert.equal(f.a.book.state.adl?.incident?.qty, '6');
  assert.equal(f.b.book.state.adl?.incident?.qty, '1');
  f.events.pop();
  await f.a.monitor.execute();
  assert.equal(f.a.book.state.adl?.incident?.status, 'review');
  assert.equal(f.orders.length, 0);
});

test('共享 ADL 写入失败不留下分配或唤醒，冲突、超额、反向、未授权和在途均转人工', async t => {
  for (const problem of ['journal', 'conflict', 'size', 'direction', 'arm', 'pending', 'step', 'detail'] as const) {
    const f = fixture(t);
    if (problem === 'arm') f.b.book.update(s => { delete s.adl!.arm; });
    if (problem === 'pending') f.b.book.update(s => { s.inBatch = true; });
    if (problem === 'direction') f.b.book.update(s => setOwnedSymbol(s, hit, '-10'));
    if (problem === 'journal') f.writer(false);
    f.fire(problem === 'size' ? '17' : '8');
    await f.b.monitor.poll();
    if (problem === 'journal') {
      assert.equal(f.flags.fail, true);
      assert.equal(f.interrupts.length, 0);
      assert.equal(f.a.book.state.portfolioAdl, undefined);
      assert.equal(f.b.book.state.adl?.incident, undefined);
      continue;
    }
    if (problem === 'conflict') {
      f.restart();
      f.events[0]!.filled = '6';
      await f.b.monitor.poll();
    }
    if (problem === 'step' || problem === 'detail') {
      f.flags.invalidStep = problem === 'step';
      f.flags.changeDetail = problem === 'detail';
      await f.a.monitor.execute();
      if (problem === 'detail') assert.equal(f.b.book.state.adl?.incident?.status, 'review');
    } else {
      assert.equal(f.b.book.state.adl?.incident?.status, 'review', problem);
    }
    assert.equal(f.a.book.state.adl?.incident?.status, 'review', problem);
    assert.equal(ownedQtyFor(f.a.book.state, hit), '6');
    assert.equal(f.orders.length, 0);
  }
});

for (const pair of [lighterPair, magma]) test((pair === magma ? 'Aster MAGMA' : 'Lighter') + ' 与 Bybit 双向挂单开平，IOC 部分成交重启后只补原批差额，保留共享仓位', async t => {
  for (const maker of ['A', 'B'] as const) for (const close of [false, true]) {
    const f = fixture(t, pair);
    f.generic(maker, close);
    f.flags.fill = o => o.tif === 'IOC' ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    const a = pair.legA.symbol, b = pair.legB.symbol;
    assert.deepEqual(f.orders.map(o => [o.symbol, o.tif, o.reduceOnly, o.filled]),
      [[maker === 'A' ? a : b, 'POC', close, '10'], [maker === 'A' ? b : a, 'IOC', close, '3']], f.a.book.state.job?.message);
    f.restart();
    f.flags.fill = o => o.qty;
    await f.recover();
    const last = f.orders.at(-1)!;
    const hedge = maker === 'A' ? pair.legB : pair.legA;
    assert.deepEqual([last.symbol, last.venue, last.qty, last.reduceOnly, last.tif],
      [hedge.symbol, hedge.venue, '7', close, 'IOC'], f.a.book.state.job?.message);
    assert.equal(f.a.book.state.job?.done, '10');
    assert.equal(f.a.book.state.job?.batches, 1);
    assert.equal(ownedQtyFor(f.b.book.state, a), '10');
    await f.recover();
    assert.equal(f.a.book.state.job?.status, 'running', f.a.book.state.job?.message);
    assert.equal(f.orders.length, 3);
  }
});

for (const halt of [false, true]) test('Aster 在排队时' + (halt ? '停牌' : '收紧限额') + '则不发 Bybit 首腿，保持另一组仓位', async t => {
  const f = fixture(t, magma);
  const { feed, contract, native } = magmaFeed();
  t.mock.method(Date, 'now', () => f.a.runtime.now());
  f.a.runtime.market = feed;
  f.generic('A');
  f.a.book.update(s => {
    const plan = s.job!.plan;
    plan.gateLeverage = plan.shortLeverage = '2';
    grantAutoResume(s.job!);
  });
  f.flags.changeAccount = account => {
    account.leverageBySymbol = { [magma.legA.symbol]: '2', [magma.legB.symbol]: '2' };
  };
  let tightened = false;
  f.flags.beforeSend = async () => {
    if (halt) native.status = 'HALT';
    else contract.max_limit_size = '8';
    const { rule } = await feed.readRuleBySymbol!(magma.legB.symbol, true);
    tightened = halt ? !rule : rule?.maxLimit === '8';
  };
  await executePairBatch(f.a.runtime);
  assert.ok(tightened, f.a.book.state.job?.message);
  assert.equal(f.orders.length, 0);
  assert.equal(ownedQtyFor(f.b.book.state, magma.legA.symbol), '10');
});

test('Aster IOC 丢回执重启按原号核对不重发，只减回退按已成差额', async t => {
  for (const problem of ['lost', 'rollback'] as const) {
    const f = fixture(t, magma);
    f.generic(problem === 'rollback' ? 'B' : 'A');
    f.flags.fill = o => o.tif === 'IOC' ? '3' : o.qty;
    f.flags.onPlace = o => { if (problem === 'lost' && o.tif === 'IOC') f.flags.hidden = true; };
    await executePairBatch(f.a.runtime);
    assert.equal(f.orders.length, 2, f.a.book.state.job?.message);
    f.restart();
    f.flags.blocked = true;
    f.flags.fill = o => o.qty;
    for (let i = 0; i < 4 && f.orders.length < 3; i++) await f.recover();
    if (problem === 'lost') {
      assert.equal(f.orders.length, 2);
      const original = f.orders[1]!.text;
      assert.equal(f.a.book.state.job?.pending?.text, original);
      assert.ok(f.lookups.includes(original));
    } else {
      const order = f.orders.at(-1)!;
      assert.deepEqual([order.venue, order.tif, order.reduceOnly, order.qty], ['ASTER', 'IOC', true, '7']);
      assert.match(order.text, /^cx-br-/);
      assert.equal(f.a.book.state.job!.done, '3');
    }
  }
});

function pumpFixture(t: TestContext, maker: 'A' | 'B', market = pumpFeed()) {
  const f = fixture(t, pumpPair());
  t.mock.method(Date, 'now', () => f.a.runtime.now());
  f.a.runtime.market = market.feed;
  f.generic(maker);
  f.a.book.update(s => {
    setOwnedSymbol(s, gate, '0');
    setOwnedSymbol(s, hl, '0');
    s.job!.startOwned = '0';
    s.job!.plan.qty = '20000';
    s.job!.plan.slice = '10000';
    grantAutoResume(s.job!);
  });
  f.positions[gate] = '10'; // 另一组份额
  f.positions[hl] = '0';
  return { f, market };
}

test('排队中主盘数量收紧，Gate 首腿在发送前拒绝，不能留下实仓', async t => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { f, market } = pumpFixture(t, 'A', pumpFeed(() => wait));
  let pending: ReturnType<NonNullable<typeof market.feed.readRuleBySymbol>> | undefined;
  let rejection = '';
  const create = f.a.runtime.client;
  f.a.runtime.client = guard => create(() => {
    try { guard!(); } catch (e) { rejection = (e as Error).message; throw e; }
  });
  f.flags.beforeSend = async () => {
    market.contract.max_limit_size = '4500';
    pending = market.feed.readRuleBySymbol!(hl, true);
    await new Promise(resolve => setImmediate(resolve));
  };
  try { await executePairBatch(f.a.runtime); } finally { release(); }
  assert.equal((await pending)?.rule?.maxLimit, '4500');
  assert.match(rejection, /首腿发送条件失效/);
  assert.equal(f.orders.length, 0);
  assert.equal(ownedQtyFor(f.a.book.state, gate), '0');
  assert.equal(ownedQtyFor(f.b.book.state, gate), '10');
});

test('PUMP 主盘 Maker 成交 4501，Gate 步长 1000，只对冲 4000，重启不重复下单', async t => {
  const { f, market } = pumpFixture(t, 'B');
  f.flags.fill = o => o.tif === 'POC' ? '4501' : o.qty;
  await executePairBatch(f.a.runtime);
  assert.deepEqual(f.orders.map(o => [o.venue, o.tif, o.filled]), [
    ['HYPERLIQUID', 'POC', '4501'], ['GATE', 'IOC', '4000'],
  ], f.a.book.state.job?.message);
  f.restart();
  f.a.runtime.market = market.feed;
  await f.recover();
  await f.recover();
  assert.equal(f.orders.length, 2, f.a.book.state.job?.message);
  assert.equal(ownedQtyFor(f.a.book.state, gate), '4000');
  assert.equal(ownedQtyFor(f.a.book.state, hl), '-4501');
  assert.equal(f.a.book.state.job?.status, 'review');
  assert.equal(ownedQtyFor(f.b.book.state, gate), '10');
});

test('Gate 与 Hyperliquid 主盘跨币开平，IOC 部分成交后重启只补原批差额，遇换盘拒绝补仓', async t => {
  const pair: PairConfig = { ...lighterPair, legA: { venue: 'GATE', symbol: 'GATE_FUTURE_TRUMP_USDT', side: 'LONG' },
    legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_TRUMP_USDC', side: 'SHORT' } };
  for (const maker of ['A', 'B'] as const) {
    const f = fixture(t, pair);
    f.generic(maker, true);
    f.flags.changeAccount = acc => { delete acc.assetPrices; };
    await executePairBatch(f.a.runtime);
    assert.equal(f.orders.length, 0, '跨币平仓缺价不得挂出首单');
    assert.match(f.a.book.state.job?.message ?? '', /跨币.*实时估值/);
  }
  for (const close of [false, true]) for (const changed of [false, true]) {
    const f = fixture(t, pair);
    f.generic('A', close);
    f.flags.fill = o => o.tif === 'IOC' ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    assert.deepEqual(f.orders.map(o => [o.venue, o.tif, o.filled, o.reduceOnly]), [
      ['GATE', 'POC', '10', close], ['HYPERLIQUID', 'IOC', '3', close],
    ], f.a.book.state.job?.message);
    f.restart();
    f.flags.fill = o => o.qty;
    if (changed) f.flags.changeQuote = q => { if (q.venue === 'HYPERLIQUID') q.bookSpec!.native = 'xyz:TRUMP'; };
    await f.recover();
    assert.equal(f.orders.length, changed ? 2 : 3, f.a.book.state.job?.message);
    if (!changed) {
      const o = f.orders[2]!;
      assert.deepEqual([o.symbol, o.tif, o.qty, o.reduceOnly], [pair.legB.symbol, 'IOC', '7', close]);
      await f.recover();
      assert.equal(f.orders.length, 3);
    }
    assert.equal(ownedQtyFor(f.b.book.state, pair.legA.symbol), '10');
  }
});

test('Lighter 和 Hyperliquid 任一侧补差或只减回退不发 FOK', async t => {
  const pair: PairConfig = { ...lighterPair,
    legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_TRUMP_USDC', side: 'SHORT' } };
  for (const rollback of [false, true]) {
    const f = fixture(t, pair);
    f.generic(rollback ? 'B' : 'A');
    f.flags.fill = o => o.tif === 'IOC' ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    f.restart();
    f.flags.blocked = rollback;
    f.flags.fill = o => o.qty;
    for (let i = 0; i < 4 && f.orders.length < 3; i++) await f.recover();
    assert.equal(f.orders.length, 3, f.a.book.state.job?.message);
    const o = f.orders[2]!;
    assert.deepEqual([o.venue, o.tif, o.qty, o.reduceOnly], ['HYPERLIQUID', 'IOC', '7', rollback]);
    assert.match(o.text, rollback ? /^cx-br-/ : /^cx-i-/);
    assert.equal(f.a.book.state.job?.done, rollback ? '3' : '10');
  }
});

test('Aster 在 Bybit 遭 ADL 后只减本组份额，缺失原生限额时不发保护单', async t => {
  for (const missing of [false, true]) {
    const f = fixture(t, magma);
    f.fire('4');
    await f.a.monitor.poll();
    if (missing) f.flags.changeQuote = q => { if (q.venue === 'ASTER') delete q.bookSpec; };
    await f.a.monitor.execute();
    if (missing) assert.equal(f.orders.length, 0);
    else assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.tif, o.reduceOnly, o.qty]), [['ASTER', 'BUY', 'IOC', true, '4']]);
    assert.equal(ownedQtyFor(f.b.book.state, magma.legA.symbol), '10');
  }
});

test('Lighter ADL 可减估算和真实减量共用 USDC 上限，缺少规格或不足最小量时均停止', async t => {
  const f = fixture(t, lighterPair);
  const a = lighterPair.legA.symbol, b = lighterPair.legB.symbol;
  f.a.book.update(s => { setOwnedSymbol(s, a, '30'); setOwnedSymbol(s, b, '-30'); });
  f.positions[a] = '40';
  f.positions[b] = '-30';
  const { book, monitor, runtime, readPair } = f.a;
  await monitor.poll();
  const account = await runtime.client().account();
  const quotes = await readPair();
  const now = runtime.now();
  const before = book.state, after = structuredClone(before);
  setOwnedSymbol(after, b, '0');
  const reduce = () => adlReduction(lighterPair, before, after,
    { id: '123', symbol: b, side: 'BUY', filled: '30', at: now, created: now }, account, quotes, runtime.market, now, false);
  const view = () => monitor.view(account, undefined, quotes)?.capacity?.find(row => row.symbol === a);
  const first = reduce();
  assert.deepEqual([first.qty, first.remainingAfter, first.moreBatches], ['20', '10', true]);
  assert.deepEqual([view()?.qty, view()?.batches], ['20', '2']);
  quotes.gate.bookSpec!.lighter!.maxQuote = '1';
  assert.throws(reduce, /上限/);
  assert.equal(view(), undefined);
  delete quotes.gate.bookSpec;
  assert.throws(reduce, /限额不可用/);
  assert.equal(view(), undefined);
});

for (const lost of [false, true]) test('Aster MAGMA 连续三笔首腿未知拒单后撤销续跑，重启不发第四笔' + (lost ? '（第三笔迟到）' : ''), async t => {
  const f = fixture(t, magma);
  f.generic('B');
  f.a.book.update(s => { s.job!.plan.slice = '5'; });
  f.flags.fill = () => '0';
  f.flags.onPlace = o => {
    Object.assign(o, { status: 'REJECT', rejectionCode: 'TRADE_NEW_ERROR', rejectionReason: 'Order rejected' });
    if (lost && f.orders.length === 3) f.flags.hidden = true;
  };
  for (const count of [1, 2]) {
    await executePairBatch(f.a.runtime);
    const j = f.a.book.state.job!;
    assert.equal(j.unknownRejects?.count, count, j.message);
    assert.ok(j.autoResume);
    assert.equal(j.lastOrders[0]?.rejectionReason, 'Order rejected');
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    await f.recover();
    assert.equal(f.a.book.state.job!.status, 'running', f.a.book.state.job!.message);
  }
  await executePairBatch(f.a.runtime);
  if (lost) {
    const j = f.a.book.state.job!;
    assert.equal(j.pending?.text, f.orders[2]!.text);
    assert.equal(j.unknownRejects?.count, 2);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    await f.recover();
    assert.equal(f.a.book.state.job!.unknownRejects?.count, 2);
    assert.equal(f.a.book.state.job!.pending?.text, f.orders[2]!.text);
    f.flags.hidden = false;
    await f.recover();
  }
  for (const restart of [false, true]) {
    if (restart) {
      f.restart();
      markRestart(f.a.book, f.a.runtime.now());
    }
    const j = f.a.book.state.job!;
    assert.equal(j.status, 'paused', j.message);
    assert.equal(j.unknownRejects?.count, 3);
    assert.equal(j.pending, null);
    assert.equal(j.autoResume, undefined);
    assert.equal(j.nextAt, null);
    assert.equal(autoResumeAt(f.a.book.state), null);
    assert.equal(j.done, '0');
    assert.match(j.message, /连续 3 笔 REJECT.*暂停自动重试/);
    assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.tif, o.qty, o.filled]), Array(3).fill(['ASTER', 'SELL', 'POC', '5', '0']));
  }
  f.a.book.update(s => { grantAutoResume(s.job!); s.job!.status = 'running'; });
  await executePairBatch(f.a.runtime);
  assert.equal(f.a.book.state.job!.unknownRejects?.count, 1);
  assert.ok(f.a.book.state.job!.autoResume);
});

test('首腿成交、撤单或已识别拒单中断连续计数，IOC 拒单保留残腿恢复', async t => {
  for (const kind of ['成交', '撤单', '明确拒单', '触价']) {
    const f = fixture(t, magma);
    f.generic('B', true);
    f.a.book.update(s => { s.job!.unknownRejects = { done: '0', count: 2 }; });
    f.flags.fill = o => kind === '成交' && o.tif === 'POC' ? o.qty : '0';
    f.flags.onPlace = o => {
      if (o.tif === 'IOC') o.status = 'REJECT';
      else if (kind === '明确拒单') Object.assign(o, { status: 'REJECT', rejection: '保证金不足' });
      else if (kind === '触价') Object.assign(o, { status: 'REJECT', makerZero: 'touch' });
    };
    await executePairBatch(f.a.runtime);
    const j = f.a.book.state.job!;
    assert.equal(j.unknownRejects, undefined, j.message);
    assert.ok(j.autoResume, j.message);
    if (kind === '成交') {
      assert.equal(f.orders.length, 2);
      assert.equal(j.status, 'review');
      assert.ok(j.genericRepair?.first);
    }
  }
});

test('Lighter 明确额度拒绝后单批和分批均停发，重启不重挂', async t => {
  for (const closing of [false, true]) for (const kind of ['REJECT', 'FAIL', 'sync'] as const) {
    const f = fixture(t, lighterPair);
    f.generic('A', closing);
    if (kind === 'FAIL') f.a.book.update(s => { s.job!.plan.qty = '10'; delete s.job!.autoResume; });
    f.flags.fill = () => '0';
    f.flags.onPlace = o => {
      if (kind === 'sync') throw new OrderRejected(LIGHTER_ORDER_LIMIT_MESSAGE, true, false, LIGHTER_ORDER_LIMIT);
      Object.assign(o, { status: kind, rejection: LIGHTER_ORDER_LIMIT_MESSAGE, rejectionCode: LIGHTER_ORDER_LIMIT });
    };
    await executePairBatch(f.a.runtime);
    const j = f.a.book.state.job!;
    assert.equal(j.status, 'paused', j.message);
    assert.equal(j.nextAt, null);
    assert.match(j.message, /请求额度不足/);
    assert.equal(j.autoResume, undefined);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state), null);
    assert.equal(f.orders.length, 1);
    assert.equal(f.a.book.state.job!.done, '0');
  }
});

test('Bybit 挂单成交后 Lighter 对冲额度拒绝，重启保留首腿及残差，不恢复自动授权', async t => {
  for (const kind of ['REJECT', 'FAIL', 'sync'] as const) {
    const f = fixture(t, lighterPair);
    f.generic('B');
    f.flags.fill = o => o.venue === 'LIGHTER' ? '0' : o.qty;
    f.flags.onPlace = o => {
      if (o.venue !== 'LIGHTER') return;
      if (kind === 'sync') throw new OrderRejected(LIGHTER_ORDER_LIMIT_MESSAGE, true, false, LIGHTER_ORDER_LIMIT);
      Object.assign(o, { status: kind, rejection: LIGHTER_ORDER_LIMIT_MESSAGE, rejectionCode: LIGHTER_ORDER_LIMIT });
    };
    await executePairBatch(f.a.runtime);
    assert.deepEqual(f.orders.map(o => [o.venue, o.tif, o.filled]), [['BYBIT', 'POC', '10'], ['LIGHTER', 'IOC', '0']]);
    assert.equal(f.a.book.state.job!.status, 'review');
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    const state = f.a.book.state, job = state.job!;
    assert.equal(job.status, 'review');
    assert.equal(job.autoResume, undefined);
    assert.equal(autoResumeAt(state), null);
    assert.equal(job.genericRepair?.first?.text, f.orders[0]!.text);
    assert.equal(job.genericRepair?.first?.filled, '10');
    assert.equal(job.genericRepair?.hedged, '0');
    assert.equal(ownedQtyFor(state, lighterPair.legA.symbol), '6');
    assert.equal(ownedQtyFor(state, lighterPair.legB.symbol), '-16');
    assert.equal(ownedQtyFor(f.b.book.state, lighterPair.legA.symbol), '10');
    assert.equal(f.orders.length, 2);
  }
});

test('Lighter 只减回退使用专属批号，部分补差再次重启后按原进度，丢回执不重发', async t => {
  for (const problem of ['rollback', 'lost', 'partial'] as const) {
    const f = fixture(t, lighterPair);
    f.generic(problem === 'rollback' ? 'A' : 'B');
    f.flags.fill = o => o.tif === 'IOC' ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    f.flags.hidden = problem === 'lost';
    f.flags.blocked = problem === 'rollback';
    f.flags.fill = o => problem === 'partial' ? '2' : o.qty;
    for (let i = 0; i < 4 && f.orders.length < 3; i++) await f.recover();
    const o = f.orders[2]!;
    assert.ok(o, f.a.book.state.job?.message);
    assert.deepEqual([o.venue, o.tif, o.qty], ['LIGHTER', 'IOC', '7']);
    if (problem === 'rollback') {
      assert.match(o.text, /^cx-br-/);
      assert.ok(o.reduceOnly);
      assert.equal(f.a.book.state.job!.done, '3');
      assert.equal(ownedQtyFor(f.b.book.state, o.symbol!), '10');
    } else {
      f.restart();
      f.flags.fill = next => next.qty;
      for (let i = 0; i < 4; i++) await f.recover();
      if (problem === 'lost') {
        assert.equal(f.orders.length, 3);
        assert.equal(f.a.book.state.job!.pending?.text, o.text);
        assert.ok(f.lookups.slice(-4).every(text => text === o.text));
      } else {
        assert.deepEqual(f.orders.slice(2).map(next => next.qty), ['7', '5']);
        assert.equal(f.a.book.state.job!.done, '10');
      }
    }
  }
});

test('Lighter 规格、汇率或容量失效不得发首单，对冲前新限额不足则保留残腿', async t => {
  for (const problem of ['fx', 'cap', 'spec', 'reduce', 'hedge'] as const) {
    const f = fixture(t, lighterPair);
    f.generic('B');
    if (problem === 'fx') f.flags.changeAccount = a => { delete a.assetPrices; };
    f.flags.changeQuote = q => {
      if (q.venue !== 'LIGHTER') return;
      if (problem === 'cap') q.capacity = '0';
      if (problem === 'spec') delete q.bookSpec;
      if (problem === 'reduce') q.bookSpec!.lighter!.reduceOnly = true;
      if (problem === 'hedge' && f.orders.length) q.bookSpec!.lighter!.maxQuote = '1';
    };
    await executePairBatch(f.a.runtime);
    assert.equal(f.orders.length, problem === 'hedge' ? 1 : 0, problem);
    if (problem === 'hedge') {
      assert.equal(f.a.book.state.job?.status, 'review');
      assert.equal(f.a.book.state.job?.genericRepair?.first?.filled, '10');
    }
  }
});

const routerLabel = 'NOT_BEST_ACCOUNT_ROUTER';
const routerReason = JSON.stringify({ label: routerLabel, message: 'route: busy' });
function routerFixture(t: TestContext, maker: 'A' | 'B' = 'B', close = false, slice = '0.1') {
  const f = fixture(t);
  f.generic(maker, close);
  f.a.book.update(s => { s.job!.plan.slice = slice; });
  f.flags.changeQuote = q => Object.assign(q.rule!, { min: '0.01', step: '0.01', minNotional: '1' });
  f.flags.fill = o => f.orders.length === 1 ? '0' : o.qty;
  f.flags.onPlace = o => {
    assert.ok(!Object.hasOwn(o, 'hedgeReferencePx'));
    if (o.filled === '0') o.status = 'FAIL';
  };
  f.flags.detail = o => o.status === 'FAIL' ? { ...orderFrame(o), reason: routerReason } : undefined;
  return f;
}

test('CX-REPAIR-SHRINK 平仓首轮整步目标路由核零只缩已证实的整步，错目标不重发', async t => {
  for (const mode of ['match', 'target', 'step']) {
    const f = routerFixture(t, 'A', true);
    const adjust = f.flags.changeQuote;
    f.flags.changeQuote = q => {
      adjust(q);
      if (q.symbol === hit) q.rule!.step = '0.001';
    };
    f.flags.fill = o => f.orders.length === 0 ? '0.095' : f.orders.length === 1 ? '0' : o.qty;
    await executePairBatch(f.a.runtime);
    const job = () => f.a.book.state.job!;
    assert.equal(job().genericRepair?.target, '0.09', job().message);
    assert.equal(job().genericRepair?.shrinkNext, true, job().message);
    if (mode === 'target') f.a.book.update(s => { s.job!.genericRepair!.target = '0.08'; });
    if (mode === 'step') f.flags.changeQuote = q => { adjust(q); q.rule!.step = '0.001'; };
    f.restart();
    for (let i = 0; i < 4 && job().autoResume; i++) await f.recover();
    assert.deepEqual(f.orders.slice(2).map(o => [o.qty, o.reduceOnly]), mode === 'match' ? [['0.04', true], ['0.05', true]] : [], job().message);
    assert.equal(job().autoResume, undefined);
    if (mode === 'match') assert.match(job().message, /只减零头 0.005 .*人工/);
  }
});

test('路由拒单核零后仅缩下一张 IOC，0.1 → 0.05 全成仍补余 0.05，开平和两种方向均按原批落账', async t => {
  for (const maker of ['A', 'B'] as const) for (const close of [false, true]) {
    const f = routerFixture(t, maker, close);
    // 本例从空账本建仓。统计直接读重启后的本地执行记录。
    const quality = () => hedgeQuality(f.a.book.recentExecutions(10_000), f.a.book.state.bindingVersion, 0)!;
    await executePairBatch(f.a.runtime);
    const current = () => f.a.book.state.job!;
    assert.equal(current().genericRepair?.shrinkNext, true, current().message);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    await f.recover();
    const j = current();
    assert.equal(j.genericRepair?.target, '0.1', j.message);
    assert.equal(j.genericRepair?.hedged, '0.05', j.message);
    assert.equal(quality().filled, 0);
    assert.equal(j.genericRepair?.slices, 1);
    assert.equal(j.genericRepair?.reductions, 0, '缩量单全成仍有缺口，只计分片');
    assert.equal(j.genericRepair?.shrinkNext, undefined);
    assert.match(j.message, /继续补齐剩余量/);
    assert.equal(j.status, 'review');
    f.restart();
    await f.recover();
    assert.equal(current().genericRepair?.hedged, '0.1', current().message);
    await f.recover();
    assert.deepEqual(f.orders.map(o => o.qty), ['0.1', '0.1', '0.05', '0.05']);
    assert.equal(new Set(f.orders.map(o => o.text)).size, 4);
    const hedge = f.orders[1]!;
    for (const o of f.orders.slice(1)) {
      assert.ok(o.text.startsWith('cx-i-' + j.genericRepair!.batch + '-'));
      assert.deepEqual([o.symbol, o.side, o.price, o.tif, o.orderType, o.reduceOnly],
        [hedge.symbol, hedge.side, hedge.price, 'IOC', 'LIMIT', close]);
    }
    assert.equal(current().status, 'running', current().message);
    assert.equal(current().batches, 1);
    assert.equal(current().done, '0.1');
    assert.equal(current().genericRepair, undefined);
    assert.equal(ownedQtyFor(f.b.book.state, hit), '10');
    const px = hedge.side === 'BUY' ? '100.01' : '99.99';
    assert.deepEqual(f.a.book.currentExecutions(10).map(o => o.hedgeReferencePx), [undefined, px, px, px]);
    const q = quality();
    assert.deepEqual([q.batches, q.firstFilled, q.filled, q.unverified, q.priced], [1, 0, 1, 0, 1]);
    assert.equal(q.meanBps, q.worstBps);
    assert.ok(q.meanBps !== null && Number.isFinite(Number(q.meanBps)));
    assert.equal(f.a.book.state.hedgeReference, undefined);
    assert.deepEqual(f.purposes, close ? [] : [undefined, 'hedge', 'hedge']);
  }
});

test('路由连续拒单跨重启不重置，第三次后开仓只减原首腿、平仓交接，回退无对手价', async t => {
  for (const close of [false, true]) {
    const f = routerFixture(t, 'B', close, '0.12');
    f.flags.fill = o => o.text.startsWith('cx-i-') ? '0' : o.qty;
    await executePairBatch(f.a.runtime);
    for (let n = 1; n <= 3; n++) {
      f.restart();
      assert.equal(f.a.book.state.job?.genericRepair?.routerRejects?.length, n);
      await f.recover();
    }
    assert.deepEqual(f.orders.slice(0, 4).map(o => o.qty), ['0.12', '0.12', '0.06', '0.03']);
    if (close) {
      assert.equal(f.orders.length, 4);
      assert.equal(f.a.book.state.job!.autoResume, undefined);
      assert.equal(f.a.book.state.job!.status, 'review');
    } else {
      const last = f.orders[4]!;
      assert.match(last.text, /^cx-br-/);
      assert.deepEqual([last.symbol, last.qty, last.reduceOnly, last.tif], [x, '0.12', true, 'IOC']);
      assert.equal(f.a.book.currentExecutions(10).at(-1)!.hedgeReferencePx, undefined);
    }
  }
});

test('路由拒单快速达到上限后跨重启等满三秒再只减，等待期不追加补差', async t => {
  const f = routerFixture(t, 'A', false, '0.12');
  f.flags.fill = o => o.text.startsWith('cx-i-') ? '0' : o.qty;
  await executePairBatch(f.a.runtime);
  const tick = () => runAutoResume({ runtime: f.a.runtime, lock: async () => {}, checkLock() {}, guardL205() {} });
  const start = f.a.runtime.now();
  await tick();
  await f.a.runtime.pause(100);
  await tick();
  await f.a.runtime.pause(250);
  await tick();
  assert.deepEqual(f.orders.map(o => o.qty), ['0.12', '0.12', '0.06', '0.03']);
  assert.equal(autoResumeAt(f.a.book.state), start + 3000);
  f.restart();
  markRestart(f.a.book, f.a.runtime.now());
  await f.a.runtime.pause(2649);
  await tick();
  assert.equal(f.orders.length, 4);
  await f.a.runtime.pause(1);
  await tick();
  assert.equal(f.orders.length, 5);
  assert.match(f.orders[4]!.text, /^cx-br-/);
  assert.equal(f.orders[4]!.reduceOnly, true);
  assert.equal(f.orders[4]!.qty, '0.12');
});

test('路由拒单遇奇数步长向下取整，缩量单丢回执只查原号，部分成后按实际缺口补齐', async t => {
  const f = routerFixture(t, 'A', false, '0.11');
  await executePairBatch(f.a.runtime);
  f.flags.fill = o => f.orders.length === 2 ? '0.02' : o.qty;
  f.flags.hidden = true;
  await f.recover();
  const pending = f.a.book.state.job!.pending!;
  assert.equal(pending.qty, '0.05');
  assert.equal(f.a.book.state.job!.genericRepair?.shrinkNext, undefined);
  assert.ok(!Object.hasOwn(pending, 'hedgeReferencePx'));
  f.restart();
  markRestart(f.a.book, f.a.runtime.now());
  await f.recover();
  assert.equal(f.orders.length, 3);
  assert.equal(f.a.book.state.job!.pending?.text, pending.text);
  f.flags.hidden = false;
  const adjust = f.flags.changeQuote;
  f.flags.changeQuote = q => { adjust(q); q.bid = q.bids[0]![0] = '99.98'; };
  await f.recover();
  assert.deepEqual(f.orders.map(o => o.qty), ['0.11', '0.11', '0.05', '0.09']);
  const j = f.a.book.state.job!;
  assert.equal(j.genericRepair?.hedged, '0.11');
  assert.equal(j.genericRepair?.slices, 1);
  assert.equal(j.batches, 1);
  assert.deepEqual(f.a.book.currentExecutions(10).map(o => o.hedgeReferencePx), [undefined, '99.99', '99.99', '99.98']);
});

test('通用对冲带 watch 核实正成交时，科学计数法或缺失手续费不阻断原号入账', async t => {
  const f = routerFixture(t, 'A');
  await executePairBatch(f.a.runtime);
  for (const type of ['LIMIT', 'MARKET'] as const) for (const filled of ['0.1', '0.05']) {
    const o = { ...f.orders[1]!, orderType: type, price: type === 'MARKET' ? '' : f.orders[1]!.price,
      status: filled === '0.1' ? 'FILLED' : 'CANCELLED', filled, average: '99.99' };
    for (const fee of ['1e-6', 0.1, 'bad', null]) {
      const raw = { ...orderFrame(o), type, fee, fee_coin: 'USDT' };
      const api = createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json(raw), undefined, uid);
      let conflict = false;
      const result = await api.lookup(o, o.id, { uid, intent: o, orderId: o.id,
        record(rows) { if (rows.some(r => r.conflict || r.identityConflict)) conflict = true; } });
      assert.equal(conflict, false);
      assert.equal(result?.filled, filled);
      assert.equal(result?.fee, fee === '1e-6' ? '0.000001' : undefined);
      assert.equal(confirmedRouterFailure(result!), false);
    }
  }
});

test('路由拒单必须是结构化原号 FAIL，展示文字和混合信号不授权缩量', async t => {
  const f = routerFixture(t);
  f.flags.detail = o => o.status === 'FAIL' ? { ...orderFrame(o), reason: routerLabel } : undefined;
  await executePairBatch(f.a.runtime);
  assert.equal(f.a.book.state.job!.lastOrders[0]!.rejectionCode, routerLabel);
  assert.equal(f.a.book.state.job!.genericRepair?.shrinkNext, undefined);
  await f.recover();
  assert.equal(f.orders[2]!.qty, '0.1');
  const o = f.orders[1]!;
  const base = { ...orderFrame(o), reason: routerReason };
  for (const invalid of [
    { state: 'REJECT' }, { reason: 'label: ' + routerLabel }, { reason: { label: routerLabel + ' ' } },
    { reason: { label: routerLabel, code: 100 } }, { reason: { message: routerLabel } },
    { reason: JSON.stringify({ label: routerLabel.toLowerCase() }) }, { reason: '{"label":"OTHER","label":"' + routerLabel + '"}' },
    { reason: { label: routerLabel, message: { label: routerLabel } } }, { error: 'busy' }, { label: routerLabel },
    { transaction_id: '1' }, { state: 'CANCELLED' },
  ]) {
    const api = createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json({ ...base, ...invalid }), undefined, uid);
    assert.equal(confirmedRouterFailure((await api.lookup(o, o.id))!), false, JSON.stringify(invalid));
  }
  const watch = { uid, intent: o, orderId: o.id, record() {} };
  assert.equal(confirmedRouterFailure(pushedOrder(base, watch)), false);
  for (const invalid of [{ executed_qty: '0.01', executed_avg_price: '100' }, { fee: '0.01' }, { user_id: '101' },
    { side: 'SELL' }, { symbol: y }, { text: 'other' }, { order_id: '101' }, { reduce_only: 'true' }]) {
    const api = createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json({ ...base, ...invalid }), undefined, uid);
    await assert.rejects(api.lookup(o, o.id), OrderEvidence);
  }
});

test('路由拒单原号跨时间窗或同合约同受理号对应第二张委托，保留原号禁止继续', async t => {
  for (const mode of ['old', 'future', 'duplicate'] as const) {
    const f = routerFixture(t);
    const { runtime, book } = f.a;
    f.flags.onPlace = o => {
      if (o.filled === '0') {
        o.status = 'FAIL';
        if (mode !== 'duplicate') o.at += mode === 'old' ? -5000 : 5000;
      }
      if (f.orders.length === 3) o.id = f.orders[1]!.id;
    };
    await executePairBatch(runtime);
    if (mode === 'duplicate') await f.recover();
    assert.equal(book.state.job!.pending?.text, f.orders.at(-1)!.text);
    assert.equal(book.state.pendingConflict, true);
    assert.equal(book.state.job!.genericRepair?.hedged, '0');
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state), null);
  }
});

test('路由拒单推送和原号冲突不清在途，迟到成交或另一终态撤权，不能触发下一笔', async t => {
  for (const mode of ['trade', 'reason', 'id', 'late-trade', 'late-reject'] as const) {
    const f = routerFixture(t);
    const { book, runtime } = f.a;
    f.flags.onPlace = o => {
      if (o.filled !== '0') return;
      o.status = 'FAIL';
      if (mode === 'trade') capturePush(book, { ...orderFrame(o), qty: '0.01', transaction_id: '101' }, true);
      if (mode === 'reason') capturePush(book, { ...orderFrame(o), reason: { label: 'OTHER' } }, false);
      if (mode === 'id') capturePush(book, { ...orderFrame(o), order_id: '888' }, false);
    };
    await executePairBatch(runtime);
    const o = f.orders[1]!;
    if (mode.startsWith('late')) {
      assert.equal(book.state.job!.genericRepair?.shrinkNext, true);
      const trade = mode === 'late-trade';
      checkLateRouterEvidence(book, { ...orderFrame(o), reason: routerReason }, false, runtime.now());
      assert.ok(book.state.job!.autoResume);
      checkLateRouterEvidence(book, trade ? { ...orderFrame(o), qty: '0.01', transaction_id: '102' } :
        { ...orderFrame(o), state: 'REJECT' }, trade, runtime.now());
      assert.equal(book.state.job!.autoResume, undefined);
    } else {
      assert.equal(book.state.job!.pending?.text, o.text, mode);
      assert.equal(book.state.job!.genericRepair?.shrinkNext, undefined);
      await f.recover();
      assert.equal(book.state.job!.pending?.text, o.text);
    }
    assert.equal(f.orders.length, 2);
  }
});

test('路由核零前保留双 FOK 同号错向、仓位模式及不可读成交反证，重启不按后到净零缩量', async t => {
  for (const mode of ['side', 'attribute', 'dual', 'malformed', 'fee', 'last', 'early', 'ioc', 'open', 'no-state'] as const) {
    const f = routerFixture(t, 'A');
    const { runtime, book } = f.a;
    if (mode !== 'ioc') book.update(s => { s.job!.plan.mode = 'fok'; });
    f.flags.onPlace = o => {
      if (o.filled !== '0') return;
      o.status = 'FAIL';
      const row: Record<string, unknown> = { ...orderFrame(o), reason: routerReason };
      if (mode === 'attribute') row.attribute = 'ADL';
      if (mode === 'dual') row.position_mode = 'DUAL';
      if (mode === 'malformed' || mode === 'ioc') row.executed_qty = 0.02;
      if (mode === 'open') Object.assign(row, { state: 'OPEN', executed_qty: 0.02 });
      if (mode === 'no-state') { delete row.state; row.fee = 0.03; }
      if (mode === 'fee') row.fee = 0.03;
      if (mode === 'last') row.last_executed_qty = '1e-3';
      if (mode === 'side' || mode === 'early') Object.assign(row, { side: 'BUY', state: 'FILLED', executed_qty: o.qty });
      if (mode === 'early') delete row.text;
      const read = runtime.reads.begin()!;
      read.watch.capture(row, false);
      read.finish();
    };
    await executePairBatch(runtime);
    assert.equal(book.state.job!.pending?.text, f.orders[1]!.text, mode);
    assert.equal(book.state.pendingConflict, true, mode);
    f.restart();
    markRestart(f.a.book, runtime.now());
    assert.equal(autoResumeAt(f.a.book.state), null, mode);
    assert.equal(f.a.book.state.job!.genericRepair!.shrinkNext, undefined, mode);
    assert.equal(f.orders.length, 2);
  }
});

test('已核零的路由单出现迟到历史反证时撤权，保留新在途，别的合约同号不串单', async t => {
  for (const mode of ['filled', 'trade', 'pending', 'overlap', 'other', 'malformed', 'open', 'no-state'] as const) {
    const f = routerFixture(t, 'A');
    if (mode === 'trade') f.a.book.update(s => { s.job!.plan.mode = 'fok'; });
    await executePairBatch(f.a.runtime);
    f.restart();
    const { runtime, book } = f.a;
    const o = f.orders[1]!;
    if (mode === 'pending') {
      f.flags.hidden = true;
      await f.recover();
      assert.equal(book.state.job!.pending?.text, f.orders[2]!.text);
    }
    const read = runtime.reads.begin()!;
    const waiting = mode === 'overlap' ? f.recover() : undefined;
    if (waiting) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(f.orders.length, 2);
    }
    const row = { ...orderFrame(o), state: 'FILLED', executed_qty: o.qty, executed_avg_price: '99.99' };
    if (mode === 'other') Object.assign(row, { text: undefined, symbol: y, exchange_type: 'BYBIT' });
    if (mode === 'malformed') Object.assign(row, { state: 'FAIL', executed_qty: 0.02, executed_avg_price: null, reason: routerReason });
    if (mode === 'open' || mode === 'no-state') Object.assign(row, {
      state: mode === 'open' ? 'OPEN' : undefined, executed_qty: 0.02, executed_avg_price: null,
    });
    if (mode === 'trade') read.watch.capture([{ symbol: o.symbol, order_id: o.id, qty: '0.01', transaction_id: '123' }], true);
    else read.watch.capture([row], false);
    read.finish();
    await waiting;
    if (mode === 'other') {
      await f.recover();
      assert.equal(f.orders[2]?.qty, '0.05');
    } else {
      assert.equal(book.state.job!.autoResume, undefined, mode);
      assert.equal(book.state.job!.status, 'review');
      assert.equal(book.state.job!.pending?.text, mode === 'pending' ? f.orders[2]!.text : undefined);
      assert.equal(f.orders.length, mode === 'pending' ? 3 : 2);
      f.restart();
      markRestart(f.a.book, runtime.now());
      assert.equal(autoResumeAt(f.a.book.state), null);
    }
  }
});

test('别组先开始读历史，首腿后才创建的修复批次也须等待读取并接收反证', async t => {
  for (const late of [true, false]) {
    const f = routerFixture(t, 'A');
    const read = f.b.runtime.reads.begin()!;
    const executing = executePairBatch(f.a.runtime);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.orders.length, 2);
    const o = f.orders[1]!;
    assert.equal(f.a.book.state.job!.pending?.text, o.text);
    if (late) read.watch.capture([{ ...orderFrame(o), state: 'FILLED', executed_qty: o.qty, executed_avg_price: '99.99' }], false);
    read.finish();
    await executing;
    if (late) {
      assert.equal(f.a.book.state.job!.genericRepair?.shrinkNext, undefined);
      assert.equal(f.a.book.state.job!.pending?.text, o.text);
      f.restart();
      await f.recover();
      assert.equal(f.orders.length, 2);
    } else {
      assert.ok(f.a.book.state.job!.genericRepair?.shrinkNext);
      await f.recover();
      assert.equal(f.orders[2]?.qty, '0.05');
    }
  }
});

test('缩量子单普通撤单结算等待别组历史，零成或部成低于累计、去重逐笔均保留原号', async t => {
  for (const mode of ['zero', 'partial', 'trades', 'new-read', 'clean'] as const) {
    const f = routerFixture(t, 'A');
    await executePairBatch(f.a.runtime);
    let read: ReturnType<typeof f.b.runtime.reads.begin>;
    f.flags.fill = () => mode === 'zero' ? '0' : '0.01';
    f.flags.onPlace = () => { read = f.b.runtime.reads.begin(); };
    const running = f.recover();
    await new Promise<void>(resolve => setImmediate(resolve));
    const o = f.orders[2]!;
    assert.equal(o.qty, '0.05');
    assert.equal(f.a.book.state.job!.pending?.text, o.text);
    assert.equal(f.a.book.currentExecutions(10).length, 2);
    const extra = mode === 'new-read' ? f.b.runtime.reads.begin() : undefined;
    if (mode === 'trades' || mode === 'clean') {
      const fact = { order_id: o.id, symbol: o.symbol, qty: '0.01', transaction_id: '100' };
      read!.watch.capture([fact, fact, ...(mode === 'trades' ? [{ ...fact, transaction_id: '111' }] : [])], true);
      read!.watch.capture([orderFrame(o)], false);
    } else if (!extra) read!.watch.capture([{ ...orderFrame(o), state: 'FILLED', executed_qty: o.qty, executed_avg_price: '99.99' }], false);
    read!.finish();
    await running;
    extra?.finish();
    assert.equal(f.orders.length, 3);
    if (mode === 'clean') {
      assert.equal(f.a.book.state.job!.genericRepair?.hedged, '0.01');
      assert.equal(f.a.book.state.job!.pending, null);
      continue;
    }
    assert.equal(f.a.book.state.job!.pending?.text, o.text, mode);
    assert.equal(f.a.book.currentMakerExecution('text', o.text), undefined);
    assert.equal(f.a.book.state.job!.genericRepair?.hedged, '0');
    if (extra) continue;
    f.flags.onPlace = () => {};
    f.restart();
    if (autoResumeAt(f.a.book.state) !== null) await f.recover();
    else {
      assert.equal(f.a.book.state.pendingConflict, true, mode);
      assert.equal(f.a.book.state.job!.autoResume, undefined, mode);
      await assert.rejects(reconcileGenericPending(f.a.runtime), /冲突/);
    }
    assert.equal(f.a.book.state.job!.pending?.text, o.text);
    assert.equal(f.a.book.state.job!.genericRepair?.hedged, '0');
    assert.equal(f.a.book.currentMakerExecution('text', o.text), undefined);
    assert.deepEqual(f.orders.map(v => v.qty), ['0.1', '0.1', '0.05']);
  }
});

test('同步拒绝在别组历史未结束时不释放原号，超时或同号回报均转待核', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['accepted', 'timeout'] as const) {
    const f = routerFixture(t, 'A');
    let read: ReturnType<typeof f.b.runtime.reads.begin>;
    f.flags.beforeSend = async () => {
      if (f.orders.length) {
        read = f.b.runtime.reads.begin()!;
        throw new OrderRejected('同步拒绝');
      }
    };
    const run = executePairBatch(f.a.runtime);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.orders.length, 1);
    const pending = f.a.book.state.job!.pending!;
    assert.ok(pending.text.startsWith('cx-i-'));
    if (mode === 'accepted') {
      read!.watch.capture([{ text: pending.text, order_id: '123', state: 'FILLED' }], false);
      assert.equal(f.a.book.evidence.pendingId, null);
      assert.equal(f.a.book.evidence.pendingFill, pending.qty);
      read!.finish();
    } else t.mock.timers.tick(6000);
    await run;
    assert.equal(f.a.book.state.job!.pending?.text, pending.text);
    assert.equal(f.a.book.state.job!.genericRepair?.hedged, '0');
    read!.finish();
    assert.equal(hasPrivateRead(f.a.book), false);
    f.restart();
    assert.equal(f.a.book.state.job!.pending?.text, pending.text);
  }
});

test('普通撤单已结后才开始的历史也能否决续发，逐笔下限跨重启去重且不能覆盖持仓', async t => {
  for (const mode of ['zero', 'partial', 'sync', 'same'] as const) {
    const f = routerFixture(t, 'A');
    f.flags.fill = () => f.orders.length === 0 ? '0.1' : mode === 'zero' ? '0' : '0.01';
    f.flags.onPlace = () => {};
    let refused = '';
    if (mode === 'sync') f.flags.beforeSend = async () => {
      if (f.orders.length) {
        refused = f.a.book.state.job!.pending!.text;
        throw new OrderRejected('同步拒绝');
      }
    };
    await executePairBatch(f.a.runtime);
    assert.ok(f.a.book.state.job!.autoResume, mode);
    const previous = f.a.book.state.job!.genericRepair!.hedged;
    const owned = structuredClone(f.a.book.state.ownedBySymbol);
    const o = f.orders[1];
    const trade = { order_id: o?.id, symbol: o?.symbol, qty: '0.01', transaction_id: '555' };
    if (o) {
      const read = f.b.runtime.reads.begin()!;
      read.watch.capture([orderFrame(o)], false);
      if (mode !== 'zero') read.watch.capture([trade, trade], true);
      read.finish();
      assert.ok(f.a.book.state.job!.autoResume);
    }
    f.restart();
    const read = f.b.runtime.reads.begin()!;
    if (o) read.watch.capture([{ ...trade, transaction_id: mode === 'same' ? '555' : '556' }], true);
    else read.watch.capture([{ client_order_id: refused, order_id: '6666', state: 'FILLED', executed_qty: '0.1' }], false);
    read.finish();
    assert.equal(f.a.book.state.job!.genericRepair?.hedged, previous);
    assert.deepEqual(f.a.book.state.ownedBySymbol, owned);
    if (mode === 'same') {
      assert.ok(f.a.book.state.job!.autoResume);
      continue;
    }
    assert.equal(f.a.book.state.job!.autoResume, undefined, mode);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state), null);
    assert.equal(f.orders.length, o ? 2 : 1);
    const quality = hedgeQuality(f.a.book.recentExecutions(10_000), f.a.book.state.bindingVersion, 0)!;
    assert.equal(quality.unverified, 1, mode);
    assert.equal(quality.priced, 0);
  }
});

test('别组先读到无客户号逐笔，确认同一受理号后只能阻止核零，异号不影响补差', async t => {
  for (const same of [true, false]) {
    const f = routerFixture(t, 'A');
    f.flags.onPlace = o => {
      if (o.filled !== '0') return;
      o.status = 'FAIL';
      const r = f.b.runtime.reads.begin()!;
      r.watch.capture([{ order_id: same ? o.id : '88888', symbol: o.symbol, qty: '0.01', transaction_id: '123' }], true);
      r.finish();
      assert.equal(f.a.book.state.pendingId, null);
    };
    await executePairBatch(f.a.runtime);
    const job = f.a.book.state.job!;
    if (same) {
      assert.equal(job.genericRepair?.shrinkNext, undefined);
      assert.equal(job.pending?.text, f.orders[1]!.text);
      assert.equal(f.a.book.currentExecutions(10).length, 1);
      f.restart();
      await f.recover();
      assert.equal(f.orders.length, 2);
    } else assert.equal(job.genericRepair?.shrinkNext, true);
  }
});

test('对冲受理号返回前的分页逐笔、矛盾终态和缺字段逐笔只可阻止少报，重启不发新单', async t => {
  for (const mode of ['page', 'fok', 'other', 'reject', 'busy', 'cancel', 'qty', 'id', 'echo'] as const) {
    const f = routerFixture(t, 'A');
    if (mode === 'fok') f.a.book.update(s => { s.job!.plan.mode = 'fok'; });
    const page = mode === 'page' || mode === 'other' || mode === 'fok';
    f.flags.fill = o => f.orders.length === 0 ? o.qty : page ? '0' : '0.01';
    f.flags.detail = o => orderFrame(o);
    if (page) f.flags.beforeSend = async () => {
      if (f.orders.length !== 1) return;
      const o = f.a.book.state.job!.pending!;
      const row = { symbol: o.symbol, user_id: uid, exchange_type: o.venue, order_id: mode === 'other' ? '911' : '11',
        transaction_id: '125', qty: '0.01', side: o.side, price: o.price, create_time: String(f.a.runtime.now()) };
      const api = createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json([row]), undefined, uid);
      await api.historyPage!('trades', o.venue, 1, o.symbol, raw => f.a.runtime.reads.routerVeto(raw, true, true));
      assert.equal(f.a.book.evidence.pendingId, null);
      assert.equal(f.a.book.evidence.pendingAliases?.length, 1);
    };
    f.flags.onPlace = o => {
      if (page || f.orders.length !== 2) return;
      const target = mode === 'busy' || mode === 'cancel' ? f.b : f.a;
      const fact = { user_id: uid, symbol: o.symbol, order_id: o.id, transaction_id: '125',
        qty: '0.01', side: o.side, price: o.price, create_time: String(o.at) };
      if (mode === 'id' || mode === 'qty') {
        capturePush(target.book, [fact, { ...fact, transaction_id: mode === 'id' ? 126 : '126',
          qty: mode === 'qty' ? 0.01 : '0.01' }], true);
      } else {
        const row = { ...orderFrame(o), state: mode === 'reject' ? 'REJECT' : mode === 'busy' ? 'FAIL' : 'CANCELLED',
          executed_qty: '0', executed_avg_price: null, ...(mode === 'busy' && { reason: routerReason }) };
        if (target === f.a) capturePush(target.book, mode === 'echo' ? orderFrame(o) : row, false);
        else {
          const read = target.runtime.reads.begin()!;
          read.watch.capture([row], false);
          read.finish();
          assert.equal(f.a.book.state.pendingRouterOutcome === 'busy', false);
        }
      }
    };
    await executePairBatch(f.a.runtime);
    const o = f.orders[1]!;
    if (mode === 'echo' || mode === 'other') {
      assert.equal(f.a.book.state.job!.pending, null, mode);
      assert.equal(f.a.book.currentMakerExecution('text', o.text)?.filled, o.filled, mode);
      continue;
    }
    assert.equal(f.a.book.state.job!.pending?.text, o.text, mode);
    assert.equal(f.a.book.currentMakerExecution('text', o.text), undefined);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    if (autoResumeAt(f.a.book.state) !== null) await f.recover();
    assert.equal(f.orders.length, 2, mode);
    assert.equal(f.a.book.state.job!.pending?.text, o.text, mode);
  }
});

test('已结部成收到时间晚于撤单的逐笔，即使总量更小也不续发，较早和等时回声不撤权', async t => {
  for (const delta of [-100, 0, 100]) {
    const f = routerFixture(t, 'A');
    f.flags.fill = o => f.orders.length ? '0.02' : o.qty;
    await executePairBatch(f.a.runtime);
    const o = f.orders[1]!;
    const send = (offset: number) => {
      const read = f.b.runtime.reads.begin()!;
      read.watch.capture([{ order_id: o.id, transaction_id: '125', qty: '0.01', price: o.average,
        user_id: uid, side: o.side, symbol: o.symbol, exchange_type: o.venue, create_time: String(o.at + offset) }], true);
      read.finish();
    };
    // 首次见到该逐笔，只能由撤单时间上限识别，不能借助同号改时间的检查。
    f.restart();
    send(delta);
    assert.equal(f.a.book.state.job!.genericRepair!.hedged, '0.02');
    assert.equal(f.a.book.hedgeDisputed(o.text), delta > 0);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state) === null, delta > 0);
    assert.equal(f.orders.length, 2);
  }
});

test('部成先见的逐笔跨重启核对已知量价与时间，终态同累计不同均价也撤下统计', async t => {
  for (const mode of ['echo', 'price', 'time', 'average'] as const) {
    const f = routerFixture(t, 'A');
    f.flags.fill = o => f.orders.length ? '0.02' : o.qty;
    const trade = (o: Order) => ({ symbol: o.symbol, user_id: uid, order_id: o.id, transaction_id: '125',
      qty: o.filled, side: o.side, price: o.average, create_time: String(o.at) });
    f.flags.onPlace = o => {
      if (f.orders.length === 2) f.b.runtime.reads.routerVeto(trade(o), true);
    };
    await executePairBatch(f.a.runtime);
    const o = f.orders[1]!;
    assert.equal(f.a.book.currentMakerExecution('text', o.text)!.filled, '0.02');
    f.restart();
    const read = f.b.runtime.reads.begin()!;
    if (mode === 'average') read.watch.capture([{ ...orderFrame(o), executed_avg_price: '100.02' }], false);
    else read.watch.capture([{ ...trade(o), ...(mode === 'price' && { price: '100.02' }),
      ...(mode === 'time' && { create_time: String(o.at - 1) }) }], true);
    read.finish();
    assert.equal(!!f.a.book.state.job!.autoResume, mode === 'echo', mode);
    assert.equal(f.a.book.hedgeDisputed(o.text), mode !== 'echo');
    assert.equal(f.a.book.currentMakerExecution('text', o.text)!.average, o.average);
    if (mode !== 'echo') {
      const quality = hedgeQuality(f.a.book.recentExecutions(10_000), f.a.book.state.bindingVersion, 0)!;
      assert.equal(quality.unverified, 1);
      assert.equal(quality.priced, 0);
    }
  }
});

test('全成回报末笔较小可以核实，明确累计量与全成矛盾不得用末笔掩盖', async t => {
  for (const bad of [false, true]) {
    const f = routerFixture(t, 'A');
    f.flags.fill = o => o.qty;
    f.flags.onPlace = o => {
      if (f.orders.length === 2) capturePush(f.a.book, { ...orderFrame(o),
        executed_qty: bad ? '0.01' : undefined, last_executed_qty: bad ? o.qty : '0.01' }, false);
    };
    await executePairBatch(f.a.runtime);
    assert.equal(!!f.a.book.state.job!.pending, bad);
    assert.equal(f.a.book.state.job!.status, bad ? 'review' : 'running');
    assert.equal(f.a.book.currentExecutions(10).length, bad ? 1 : 2);
  }
});

test('已手动撤权后才收到矛盾成交仍撤下对冲统计，任务与原单保持不变', async t => {
  const f = routerFixture(t, 'A');
  await executePairBatch(f.a.runtime);
  await f.recover();
  await f.recover();
  const { book, runtime } = f.a;
  const q = () => hedgeQuality(f.a.book.recentExecutions(10_000), f.a.book.state.bindingVersion, 0)!;
  assert.equal(q().filled, 1);
  const read = runtime.reads.begin()!;
  book.update(s => { delete s.job!.autoResume; });
  const saved = structuredClone(book.state.job);
  const old = f.orders[1]!;
  const fill = { ...orderFrame(old), state: 'FILLED', executed_qty: old.qty, executed_avg_price: '99.99' };
  read.watch.capture([fill], false);
  read.finish();
  assert.equal(q().unverified, 1);
  const rev = book.revision;
  f.b.runtime.reads.routerVeto(fill, false);
  assert.equal(book.revision, rev);
  assert.deepEqual(book.state.job, saved);
  f.restart();
  assert.deepEqual([q().filled, q().priced, q().unverified], [0, 0, 1]);
});

test('同绑定另一组合读取全户历史，撤销迟到反证对应的自动补差，不能给原单增加成交或授权', async t => {
  for (const mode of ['trade', 'order', 'during', 'closing', 'foreign', 'other', 'duplicate'] as const) {
    const f = routerFixture(t, 'A');
    await executePairBatch(f.a.runtime);
    f.restart();
    if (mode === 'closing') { await f.recover(); await f.recover(); }
    const original = f.orders[1]!;
    const book = f.a.book, peer = f.b.book;
    const before = structuredClone(peer.state.job);
    const grant = book.state.job!.autoResume!;
    const read = f.b.runtime.reads.begin()!;
    const pending = mode === 'during' || mode === 'closing' ? f.recover() : undefined;
    if (pending) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(f.orders.length, mode === 'closing' ? 4 : 2);
      assert.ok(book.state.job!.genericRepair?.routerRejects);
    }
    const row = { ...orderFrame(original), state: 'FILLED', executed_qty: original.qty, executed_avg_price: '99.99' };
    if (mode === 'trade') read.watch.capture([{ order_id: original.id, symbol: original.symbol,
      qty: '0.01', transaction_id: '123' }], true);
    else if (mode === 'other') read.watch.capture([{ ...row, text: undefined, symbol: y, exchange_type: 'BYBIT' }], false);
    else if (mode === 'duplicate') read.watch.capture([{ ...orderFrame(original), reason: routerReason }], false);
    else read.watch.capture([{ ...row, ...(mode === 'foreign' && { user_id: '99999' }) }], false);
    read.watch.openOrdersDone();
    read.historyDone();
    read.finish();
    await pending;
    assert.deepEqual(peer.state.job, before);
    assert.equal(book.currentMakerExecution('text', original.text)!.filled, '0');
    if (mode === 'foreign' || mode === 'other' || mode === 'duplicate') {
      assert.deepEqual(book.state.job!.autoResume, grant);
      await f.recover();
      assert.equal(f.orders[2]?.qty, '0.05');
    } else {
      assert.equal(book.state.job!.autoResume, undefined, mode);
      assert.equal(book.state.job!.status, 'review', mode);
      f.restart();
      assert.equal(autoResumeAt(f.a.book.state), null, mode);
      assert.equal(f.orders.length, mode === 'closing' ? 4 : 2, mode);
    }
  }
});

test('同绑定其他组合的全户读取、分页与推送只能否决，读取结束和释放后不保留跨组屏障', async t => {
  for (const mode of ['state', 'page', 'push', 'pending', 'unbound'] as const) {
    const f = routerFixture(t, 'A');
    await executePairBatch(f.a.runtime);
    const { book } = f.a, sibling = f.b.runtime.reads;
    if (mode === 'unbound') {
      f.b.book.update(s => { s.bindingVersion = 'old-binding'; });
      const read = sibling.begin()!;
      assert.equal(hasPrivateRead(book), false);
      read.finish();
      continue;
    }
    const original = f.orders[1]!;
    const row = { ...orderFrame(original), state: 'FILLED', executed_qty: original.qty, executed_avg_price: '99.99' };
    const api = createClient({ key: 'fixture', secret: 'fixture' },
      async url => Response.json(String(url).includes('history_orders') ? [row] : []), undefined, uid);
    if (mode === 'state') {
      const read = sibling.begin()!;
      assert.ok(hasPrivateRead(book));
      read.watch.openOrdersDone();
      assert.ok(hasPrivateRead(book));
      await api.history(read.watch);
      read.historyDone();
      assert.equal(hasPrivateRead(book), false);
      read.finish();
    } else if (mode === 'page') {
      await api.historyPage!('orders', original.venue, 1, original.symbol, raw => sibling.routerVeto(raw, false, true));
    } else if (mode === 'pending') {
      f.flags.hidden = true;
      await f.recover();
      const pending = f.orders[2]!;
      const before = book.state.pendingId;
      sibling.routerVeto({ ...orderFrame(pending), state: 'FAIL', reason: routerReason,
        executed_qty: '0', executed_avg_price: null }, false);
      assert.equal(book.state.pendingId, before);
      assert.equal(book.state.pendingRouterOutcome, undefined);
      assert.equal(book.state.job!.genericRepair?.shrinkNext, undefined);
      sibling.routerVeto(orderFrame(pending), false);
      assert.ok(book.state.pendingPositive);
      assert.equal(book.state.pendingId, before);
      assert.equal(book.currentMakerExecution('text', pending.text), undefined);
      continue;
    } else sibling.routerVeto(row, false);
    assert.equal(book.state.job!.autoResume, undefined, mode);
    assert.equal(hasPrivateRead(book), false);
    assert.equal(book.currentMakerExecution('text', original.text)?.filled, '0');
    assert.equal(f.orders.length, 2);
  }
});

test('首轮两腿已全成，核仓期间同绑定历史给出反证或仍在途时禁止启动下一批', async t => {
  for (const mode of ['before', 'after', 'clean'] as const) {
    const f = routerFixture(t, 'A');
    f.flags.fill = o => o.qty;
    const { runtime, book } = f.a;
    let read: ReturnType<typeof f.b.runtime.reads.begin>;
    const finish = () => {
      if (mode !== 'clean') read!.watch.capture([{ ...orderFrame(f.orders[1]!), state: 'CANCELLED',
        executed_qty: '0', executed_avg_price: null }], false);
      read!.finish();
    };
    f.flags.changeAccount = () => {
      if (read || f.orders.length !== 2 || book.state.job!.pending) return;
      read = f.b.runtime.reads.begin();
      if (mode !== 'after') finish();
    };
    const result = await executePairBatch(runtime);
    assert.ok(read);
    if (mode === 'clean') {
      assert.ok(result.retryAfterMs);
      assert.equal(book.state.job!.status, 'running');
      assert.equal(book.state.job!.genericRepair, undefined);
      continue;
    }
    assert.equal(result.retryAfterMs, undefined);
    assert.equal(book.state.job!.status, 'review');
    assert.equal(book.state.job!.nextAt, null);
    assert.ok(book.state.job!.genericRepair?.first);
    if (mode === 'after') finish();
    assert.equal(book.state.job!.autoResume, undefined);
    assert.equal(book.currentMakerExecution('text', f.orders[1]!.text)?.filled, '0.1');
    assert.ok(book.hedgeDisputed(f.orders[1]!.text));
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state), null);
    assert.equal(f.a.book.state.job!.status, 'review');
    assert.equal(f.orders.length, 2);
  }
});

test('路由补齐最后一片后，等并行历史核清才能结束本批，核仓中又开始读取也保留反证索引', async t => {
  for (const mode of ['clean', 'early', 'pending', 'account', 'pending-account'] as const) {
    const f = routerFixture(t, 'A');
    const { runtime, book } = f.a;
    await executePairBatch(runtime);
    await f.recover();
    f.flags.hidden = mode.startsWith('pending');
    await f.recover();
    assert.equal(f.orders.length, 4);
    assert.equal(Boolean(book.state.job!.pending), f.flags.hidden);
    f.flags.hidden = false;
    const o = f.orders[1]!;
    const quality = () => hedgeQuality(f.a.book.recentExecutions(10_000), f.a.book.state.bindingVersion, 0)!;
    const before = quality();
    if (!mode.startsWith('pending')) assert.equal(before.filled, 1);
    const original = book.currentMakerExecution('text', o.text);
    const fill = { ...orderFrame(o), state: 'FILLED', executed_qty: o.qty, executed_avg_price: '99.99' };
    let read: ReturnType<typeof runtime.reads.begin>;
    let accounts = 0;
    f.flags.changeAccount = () => {
      accounts++;
      if (mode.endsWith('account')) read ??= runtime.reads.begin();
    };
    if (mode.endsWith('account')) {
      await f.recover();
      assert.equal(accounts, 1);
      assert.equal(book.state.job!.status, 'review');
      assert.ok(book.state.job!.genericRepair?.routerRejects);
      read!.watch.capture([fill], false);
      read!.finish();
    } else {
      read = runtime.reads.begin()!;
      const resolving = f.recover();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(accounts, 0);
      assert.ok(book.state.job!.genericRepair?.routerRejects);
      if (mode !== 'clean') read.watch.capture([fill], false);
      read.finish();
      await resolving;
    }
    assert.equal(f.orders.length, 4);
    if (mode === 'clean') {
      assert.equal(accounts, 1);
      assert.equal(book.state.job!.status, 'running');
      assert.equal(book.state.job!.genericRepair, undefined);
    } else {
      assert.equal(book.state.job!.status, 'review', mode);
      assert.equal(book.state.job!.autoResume, undefined, mode);
      assert.ok(book.state.job!.genericRepair?.routerRejects, mode);
    }
    for (const restart of [false, true]) {
      if (restart) f.restart();
      const q = quality();
      assert.deepEqual([q.batches, q.filled, q.priced, q.unverified],
        mode === 'clean' ? [1, 1, 1, 0] : [1, 0, 0, 1], mode + (restart ? ' 重启' : ' 缓存'));
      assert.deepEqual(f.a.book.currentMakerExecution('text', o.text), original, '统计冲突不改原单');
    }
  }
});

test('路由拒单和已成交对冲复用同合约受理号均不入账，重启保持原号待核', async t => {
  for (const mode of ['partial', 'full', 'duplicate-fill'] as const) {
    const f = routerFixture(t, 'A');
    f.flags.fill = o => {
      if (f.orders.length === 1) return mode === 'partial' ? '0.02' : '0';
      if (f.orders.length === (mode === 'partial' ? 2 : 3) && mode !== 'duplicate-fill') return '0';
      return o.qty;
    };
    const count = mode === 'partial' ? 3 : 4;
    f.flags.onPlace = o => {
      if (o.filled === '0') o.status = 'FAIL';
      if (f.orders.length === count) o.id = f.orders.at(-2)!.id;
    };
    await executePairBatch(f.a.runtime);
    if (mode !== 'partial') await f.recover();
    f.restart();
    await f.recover();
    const book = f.a.book;
    assert.equal(book.state.pendingConflict, true, mode);
    assert.equal(book.state.job!.pending?.text, f.orders.at(-1)!.text);
    assert.equal(book.state.job!.genericRepair!.hedged, mode === 'partial' ? '0.02' : '0.05');
    assert.equal(book.currentExecutions(10).length, count - 1);
    assert.equal(autoResumeAt(book.state), null);
  }
});

test('路由缩量临发明确未受理时撤权交接，恢复后不得放回原量', async t => {
  const f = routerFixture(t);
  await executePairBatch(f.a.runtime);
  f.flags.beforeSend = async () => { throw new OrderRejected('临发时盘口已被撤销'); };
  await f.recover();
  assert.equal(f.a.book.state.job!.pending, null);
  assert.equal(f.a.book.state.job!.autoResume, undefined);
  assert.equal(f.a.book.state.hedgeReference, undefined);
  assert.match(f.a.book.state.job!.message, /停止自动恢复/);
  f.restart();
  markRestart(f.a.book, f.a.runtime.now());
  assert.equal(autoResumeAt(f.a.book.state), null);
  assert.equal(f.orders.length, 2);
});

test('路由拒单遇最小量、名义额、余额、权限、身份或预算不足不缩量，不另开原量', async t => {
  for (const mode of ['min', 'notional', 'stale', 'depth', 'step', 'balance', 'leverage', 'uid', 'quota', 'expired',
    'revoked', 'id', 'scope', 'target', 'slices', 'last-slice', 'close-limit', 'position', 'preflight'] as const) {
    const f = routerFixture(t, 'B', mode === 'close-limit');
    const { book, runtime } = f.a;
    await executePairBatch(runtime);
    const adjust = f.flags.changeQuote;
    f.flags.changeQuote = q => {
      adjust(q);
      if (mode === 'min') q.rule!.min = '0.06';
      if (mode === 'notional') q.rule!.minNotional = '6';
      if (mode === 'depth') q.asks[0]![1] = '0.001';
      if (mode === 'step') q.rule!.step = '0.03';
    };
    if (mode === 'stale') f.flags.stale = true;
    if (mode === 'position') f.positions[x] = '-6';
    if (mode === 'quota') f.flags.blocked = true;
    if (mode === 'balance') f.flags.changeAccount = a => { a.available = '0'; };
    if (mode === 'leverage') f.flags.changeAccount = a => { a.leverageBySymbol![hit] = '2'; };
    if (mode === 'uid') f.flags.changeAccount = a => { a.uid = '123'; };
    if (mode === 'expired') await runtime.pause(86_400_000);
    if (mode === 'preflight') f.flags.beforeSend = async () => { book.update(s => { delete s.job!.autoResume; }); };
    book.update(s => {
      const b = s.job!.genericRepair!;
      if (mode === 'revoked') delete s.job!.autoResume!.generic;
      if (mode === 'id') b.routerRejects![0]!.id = '999';
      if (mode === 'scope') b.binding = 'other';
      if (mode === 'target') b.target = '0.11';
      if (mode === 'slices') b.slices = MAX_GENERIC_REPAIR_SLICES;
      if (mode === 'last-slice') b.slices = MAX_GENERIC_REPAIR_SLICES - 1;
      if (mode === 'close-limit') b.reductions = 2;
    });
    await f.recover();
    assert.equal(f.orders.length, 2, mode);
    assert.equal(book.state.job!.genericRepair!.hedged, '0', mode);
    if (['id', 'scope', 'target', 'slices', 'last-slice', 'expired', 'close-limit', 'preflight'].includes(mode)) {
      assert.equal(book.state.job!.autoResume, undefined, mode);
    }
  }
});

test('首轮双 FOK 原量受理后才允许按路由拒单修复，首腿和无恢复授权的 IOC 无缩量', async t => {
  for (const mode of ['fok', 'first', 'single'] as const) {
    const f = routerFixture(t, 'A');
    const { runtime, book } = f.a;
    if (mode === 'fok') book.update(s => { s.job!.plan.mode = 'fok'; });
    if (mode === 'single') book.update(s => { s.job!.plan.qty = '0.1'; grantAutoResume(s.job!); });
    if (mode === 'first') f.flags.fill = () => '0';
    await executePairBatch(runtime);
    if (mode === 'fok') {
      await f.recover();
      assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['FOK', '0.1'], ['FOK', '0.1'], ['IOC', '0.05']]);
      assert.equal(book.currentExecutions(10)[1]!.hedgeReferencePx, '99.99');
    } else {
      assert.equal(book.state.job!.genericRepair, undefined);
      assert.equal(f.orders.length, mode === 'first' ? 1 : 2);
      if (mode === 'single') assert.equal(autoResumeAt(book.state), null);
    }
  }
});

test('双 FOK 首轮对冲保存决策时买一，盘口一档不一致时不补造参考价', async t => {
  for (const reliable of [true, false]) {
    const f = fixture(t);
    f.generic('A');
    f.a.book.update(s => { s.job!.plan.mode = 'fok'; });
    if (!reliable) f.flags.changeQuote = q => { if (q.symbol === x) q.bids[0]![0] = '99.98'; };
    await executePairBatch(f.a.runtime);
    const orders = f.a.book.currentExecutions(10);
    assert.equal(orders.length, 2, f.a.book.state.job!.message);
    assert.match(orders[1]!.text, /^cx-h-/);
    assert.equal(orders[1]!.hedgeReferencePx, reliable ? '99.99' : undefined);
    assert.equal(orders[0]!.hedgeReferencePx, undefined);
    assert.ok(f.orders.every(o => !Object.hasOwn(o, 'hedgeReferencePx')));
  }
});

test('通用分批 A/B 挂单部分对冲后重启，按原批仅补差额并续跑，平仓只减', async t => {
  for (const maker of ['A', 'B'] as const) for (const close of [false, true]) {
    const f = fixture(t);
    f.generic(maker, close);
    f.flags.fill = o => f.orders.length === 1 && o.text.startsWith('cx-i-') ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    assert.equal(f.orders.length, 2, f.a.book.state.job?.message);
    assert.equal(f.a.book.state.job?.genericRepair?.hedged, '3');
    f.restart();
    if (!close) {
      f.flags.changeAccount = a => { a.available = '200'; };
      f.flags.changeQuote = q => {
        const done = q.symbol === (maker === 'A' ? hit : x);
        q.capacity = done ? '0' : maker === 'A' ? '700' : '701.47';
        q.bids[0][1] = q.asks[0][1] = done ? '0.1' : '7';
        q.rule!.maxLimit = '7';
        // The Gate leg also has ten shares owned by the other group.
        q.rule!.tiers[0].max = q.symbol === hit ? '2601.47' : '1600';
      };
      f.a.runtime.priceRisk = p => {
        assert.deepEqual([p.next, p.nextB], maker === 'A' ? ['0', '7'] : ['7', '0']);
        assert.equal(p.requiredMargin, maker === 'A' ? '142.44895' : '142.816205');
      };
    }
    await f.recover();
    assert.equal(f.orders.length, 3, f.a.book.state.job?.message);
    const o = f.orders[2]!;
    assert.deepEqual([o.symbol, o.qty, o.reduceOnly, o.tif], [maker === 'A' ? x : hit, '7', close, 'IOC']);
    assert.equal(f.a.book.state.job?.done, '10');
    assert.equal(f.a.book.state.job?.batches, 1);
    await f.recover();
    assert.equal(f.a.book.state.job?.status, 'running', f.a.book.state.job?.message);
    assert.equal(f.orders.length, 3);
    assert.equal(f.flags.quota, close ? 0 : 2);
    assert.deepEqual(f.purposes, close ? [] : [undefined, 'hedge'], '新批次按新开仓受熔断限制，补差额按对冲放行');
    if (!close) assert.deepEqual(f.reservations[1], maker === 'A' ? [700, '142.44895'] : [701.47, '142.816205']);
    assert.equal(ownedQtyFor(f.b.book.state, hit), '10');
  }
});

test('重启后补七股仍须核实两腿报价、配比、实际杠杆、全户档位和增量保护条件', async t => {
  for (const maker of ['A', 'B'] as const) {
    const f = fixture(t);
    f.generic(maker);
    f.flags.fill = o => f.orders.length === 1 && o.text.startsWith('cx-i-') ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    f.restart();
    const leg = maker === 'A' ? x : hit, lead = maker === 'A' ? hit : x;
    const available = maker === 'A' ? '142.44894' : '142.816204';
    const cases: [string, (q: Quote) => void, (a: Account) => void][] = [
      ['缺腿标记过期', q => { if (q.symbol === leg) q.markAt -= 12_000; }, () => {}],
      ['首腿标记过期', q => { if (q.symbol === lead) q.markAt -= 12_000; }, () => {}],
      ['盘口不同步', q => { if (q.symbol === lead) q.at -= 2001; }, () => {}],
      ['缺腿容量过期', q => { if (q.symbol === leg) q.capacityAt -= 6000; }, () => {}],
      ['首腿步长已变', q => { if (q.symbol === lead) q.rule!.step = '3'; }, () => {}],
      ['容量不足', q => { if (q.symbol === leg) q.capacity = maker === 'A' ? '699.99' : '701.46'; }, () => {}],
      ['保护价内深度不足', q => { if (q.symbol === leg) q.bids[0][1] = q.asks[0][1] = '0.09'; }, () => {}],
      ['增量超档', q => { if (q.symbol === leg) q.rule!.tiers[0].max = maker === 'A' ? '1599.99' : '2601.46'; }, () => {}],
      ['档位杠杆', q => { if (q.symbol === leg) q.rule!.tiers[0].leverage = '4'; }, () => {}],
      ['增量保证金不足', () => {}, a => { a.available = available; }],
      ['首腿杠杆变化', () => {}, a => { a.leverageBySymbol![lead] = '4'; }],
      ['缺腿杠杆变化', () => {}, a => { a.leverageBySymbol![leg] = '4'; }],
      ['持仓杠杆上限收紧', () => {}, a => { a.positionMaxLeverageBySymbol = { [leg]: '4' }; }],
      ['首腿实仓上限收紧', () => {}, a => { a.positionMaxLeverageBySymbol = { [lead]: '4' }; }],
      ['折算率无效', () => {}, a => { a.assetPrices = { USDT: '0' }; }],
    ];
    for (const [problem, changeQuote, changeAccount] of cases) {
      f.flags.changeQuote = changeQuote;
      f.flags.changeAccount = changeAccount;
      await assert.rejects(repairGenericResidual(f.a.runtime, () => {}, false, 3), problem);
      assert.equal(f.orders.length, 2, problem);
      assert.equal(f.reservations.length, 1, problem);
      assert.equal(f.a.book.state.job?.genericRepair?.hedged, '3', problem);
    }
  }
});

test('KORU 仅按七股缺口预留，卖出保护价低于标记价不低估名义，额度否决不得发送', async t => {
  const f = fixture(t), { book, runtime } = f.a;
  t.mock.method(Date, 'now', runtime.now);
  const pair = legacyKoruPair('BINANCE');
  const api = runtime.client(), account = await api.account();
  // 原有三股配对仓，增仓七股已成，按发单前原仓核验本批缺口。
  const identities: Record<string, [string, string]> = {
    [pair.legA.symbol]: ['71', String(runtime.now() - 2000)],
    [pair.legB.symbol]: ['72', String(runtime.now() - 2000)],
  };
  const snapshot = (positions: Account['positions']) => withPositionEvidence({ ...account, positions: { ...positions },
    positionsBySymbol: undefined, peerPositionsBySymbol: undefined }, identities);
  const before = await snapshot({ ...flat(), GATE: '3', BINANCE: '-3' });
  const gate: Order = { venue: 'GATE', side: 'BUY', reduceOnly: false, tif: 'FOK',
    text: 'koru-f-45600000-0000-4000-8000-000000000001', id: '73', qty: '7', price: '100.01',
    filled: '7', average: '100.01', terminal: true, status: 'FILLED', at: runtime.now() };
  book.update(s => {
    delete s.adl;
    delete s.ownedBySymbol;
    s.activePair = pair;
    s.owned = { ...before.positions };
    s.job = makeJob(pair, runtime.now());
    s.job.plan.mode = 'fok';
    s.job.plan.slice = gate.qty;
    s.job.startOwned = '3';
    grantAutoResume(s.job);
    recordKoruBasis(s, gate, before);
    applyKoruFill(s, 'GATE', gate.side, new D(gate.filled));
    advanceKoruFok(s.job, s.owned, gate, new D(gate.filled), runtime.now());
    s.job.lastOrders = [gate];
    s.job.status = 'review';
  });
  const after = { ...flat(), GATE: '10', BINANCE: '-3' };
  assert.deepEqual(book.state.owned, after);
  runtime.client = () => ({ ...api, account: async () => snapshot(after) });
  const quotes = await runtime.market.read('BINANCE', true);
  runtime.market.read = async () => ({ gate: { ...quotes.gate, symbol: pair.legA.symbol },
    short: { ...quotes.short, symbol: pair.legB.symbol } });
  let args: unknown[] | undefined;
  await runAutoResume({ runtime, lock: async () => {}, checkLock() {},
    guardL205(...values) { args = values; throw new Error('no quota'); } });
  assert.deepEqual(args, ['BINANCE', 700, true, undefined, '142.44895', 'hedge'], book.state.job?.message);
  assert.equal(f.orders.length, 0);
  assert.equal(book.state.job?.pending, null);
});

test('通用残腿补齐受额度否决后只减本批实多，回退 A 进度，不改同合约其他组份额', async t => {
  const f = fixture(t);
  f.generic();
  f.flags.fill = o => f.orders.length === 1 && o.text.startsWith('cx-i-') ? '3' : o.qty;
  await executePairBatch(f.a.runtime);
  f.flags.blocked = true;
  for (let i = 0; i < 4; i++) await f.recover();
  const o = f.orders.at(-1)!;
  assert.deepEqual([o.symbol, o.side, o.qty, o.reduceOnly], [hit, 'SELL', '7', true]);
  assert.equal(f.positions[hit], '19');
  assert.equal(f.a.book.state.job!.done, '3');
  assert.equal(f.orders.length, 3);
});

test('通用残腿保护回执丢失只查原号，未核、授权撤销、外仓和过期盘口均不补发', async t => {
  for (const problem of ['lost', 'revoked', 'external', 'stale', 'old-grant'] as const) {
    const f = fixture(t);
    f.generic();
    if (problem === 'old-grant') f.a.book.update(s => { delete s.job!.autoResume!.generic; });
    f.flags.fill = o => f.orders.length === 1 && o.text.startsWith('cx-i-') ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    if (problem === 'lost') f.flags.hidden = true;
    if (problem === 'revoked') f.a.book.update(s => { s.job!.genericRepair!.until--; });
    if (problem === 'external') f.positions[hit] = '29';
    if (problem === 'stale') f.flags.stale = true;
    await f.recover();
    if (problem === 'revoked' || problem === 'old-grant') {
      assert.equal(f.a.book.state.job?.autoResume, undefined);
      assert.equal(f.orders.length, 2);
      continue;
    }
    f.restart();
    for (let i = 0; i < 5; i++) await f.recover();
    if (problem === 'lost') {
      const last = f.orders.at(-1)!;
      assert.equal(f.a.book.state.job!.pending?.text, last.text);
      assert.ok(f.lookups.slice(-5).every(v => v === last.text));
      f.flags.hidden = false;
      await f.recover();
      assert.equal(f.a.book.state.job?.done, '10');
    }
    assert.equal(f.orders.length, problem === 'lost' ? 3 : 2);
  }
});

async function repricingFixture(t: TestContext, zeroFills: number, pair = left, maker: 'A' | 'B' = 'A') {
  const f = fixture(t, pair);
  f.generic(maker);
  const { runtime, book } = f.a;
  const ws = { uid, alive: true, close() {}, request: () => undefined };
  let update: ((venue: LegSpec['venue']) => void) | undefined;
  let data = await runtime.market.readPair!(pair, true);
  const prices = {
    track(_feed: Runtime['market'], _plan: Job['plan'], m: typeof data) {
      assert.equal(m.gate.symbol, pair.legA.symbol);
      assert.equal(m.short.symbol, pair.legB.symbol);
      data = m;
    },
    snapshot: (plan: Job['plan']) => plan.action === 'close'
      ? { gate: { ...data.gate, ask: '100.05', asks: [['100.05', '200']] },
          short: { ...data.short, bid: '99.95', bids: [['99.95', '200']] } }
      : { gate: { ...data.gate, bid: '99.50' }, short: data.short },
    onUpdate(fn: typeof update) { update = fn; return () => { update = undefined; }; },
  } as unknown as NonNullable<Runtime['link']>['prices'];
  runtime.prepareMaker = async () => {
    runtime.link ??= { ws, prices, job: book.state.job!.id, binding: book.state.bindingVersion,
      version: 0, reconnects: 0, lastGroup: [], close() {} };
  };
  const client = runtime.client, sent: string[] = [];
  runtime.client = guard => {
    const api = client(guard), place = api.place;
    api.place = async (intent, watch, socket) => {
      assert.equal(socket, ws);
      sent.push(intent.tif!);
      return place(intent, watch, socket);
    };
    return api;
  };
  f.flags.fill = o => f.orders.length < zeroFills ? '0' : o.qty;
  f.flags.onPlace = o => {
    if (f.orders.length <= zeroFills) {
      Object.assign(o, { status: 'OPEN', terminal: false });
      update!('GATE');
    }
  };
  let cancelled = 0;
  runtime.cancelMaker = async (intent, id) => {
    assert.equal(id, f.orders.at(-1)!.id);
    assert.equal(intent.text, f.orders.at(-1)!.text);
    assert.equal(book.evidence.pendingId, id);
    cancelled++;
    Object.assign(f.orders.at(-1)!, { status: 'CANCELLED', terminal: true, makerZero: 'cancel' });
  };
  return { f, runtime, book, sent, get update() { return update; }, get cancelled() { return cancelled; },
    get tracked() { return data; } };
}

for (const isAster of [false, true]) test((isAster ? '已挂 Bybit 时 Aster ' : '已挂 Gate 时主盘') +
  '规则冲突即撤查原号，空快照或没有下一帧也不能等到超时', async t => {
  const pair: PairConfig = isAster ? magma : { ...lighterPair, legA: { venue: 'GATE', symbol: 'GATE_FUTURE_TRUMP_USDT', side: 'LONG' },
    legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_TRUMP_USDC', side: 'SHORT' } };
  for (const update of [false, true]) {
    const setup = await repricingFixture(t, 1, pair);
    const { runtime, f, book } = setup;
    let revoked = false, cancelledAt = 0;
    const cancel = runtime.cancelMaker;
    runtime.cancelMaker = async (...args) => { cancelledAt = runtime.now(); return cancel(...args); };
    if (isAster) {
      t.mock.method(Date, 'now', () => runtime.now());
      runtime.market = magmaFeed().feed;
      book.update(s => { s.job!.plan.gateLeverage = s.job!.plan.shortLeverage = '2'; });
      f.flags.changeAccount = account => {
        account.leverageBySymbol = { [magma.legA.symbol]: '2', [magma.legB.symbol]: '2' };
      };
    }
    let observed = false;
    runtime.market.isBookCurrent = q => {
      if (revoked && q.venue === pair.legB.venue) observed = true;
      return !observed;
    };
    f.flags.onPlace = o => {
      Object.assign(o, { status: 'OPEN', terminal: false });
      revoked = true;
      runtime.link!.prices.snapshot = () => undefined;
      if (update) {
        setup.update!(pair.legB.venue);
        assert.ok(observed);
      }
    };
    const start = runtime.now();
    await executePairBatch(runtime);
    assert.equal(setup.cancelled, 1, book.state.job?.message);
    assert.ok(cancelledAt - start < 1500, String(cancelledAt - start));
    assert.deepEqual(setup.sent, ['POC']);
    assert.equal(book.state.job!.pending, null);
  }
});

test('通用 Maker 按当前组合订阅，盘口变化只撤已绑原单，核实零成后重挂并经同一连接发 IOC', async t => {
  const setup = await repricingFixture(t, 1);
  const { f, runtime, book, sent } = setup;
  await executePairBatch(runtime);
  assert.equal(setup.cancelled, 1);
  assert.equal(book.state.job!.chaseCount, 1, book.state.job!.message);
  assert.equal(book.state.job!.pending, null);
  assert.equal(book.state.job!.status, 'running');
  assert.equal(setup.update, undefined);
  await executePairBatch(runtime);
  assert.deepEqual(sent, ['POC', 'POC', 'IOC']);
  assert.notEqual(f.orders[0]!.text, f.orders[1]!.text);
  assert.equal(book.state.job!.done, '10');
  assert.equal(book.state.job!.chaseCount, 0);
  assert.equal(setup.update, undefined);
});

test('未确认持续追价的通用 Maker 只允许追价八次，第九张零成撤单撤销授权，重启仍须手动继续', async t => {
  const setup = await repricingFixture(t, 9);
  const { f, runtime, book } = setup;
  const settle = runtime.reads.settle;
  const reports: Job[] = [];
  runtime.reads.settle = async (text, commit) => {
    const result = await settle(text, commit);
    reports.push(structuredClone(book.state.job!));
    return result;
  };
  for (let i = 1; i <= 9; i++) {
    await executePairBatch(runtime);
    assert.equal(book.state.job!.chaseCount, i, book.state.job!.message);
    assert.equal(book.state.job!.status, i === 9 ? 'paused' : 'running');
    assert.equal(!!book.state.job!.autoResume, i < 9);
  }
  assert.equal(setup.cancelled, 9);
  assert.equal(reports[8].status, 'paused');
  assert.equal(reports[8].autoResume, undefined);
  assert.equal(reports[8].pending, null);
  f.restart();
  markRestart(f.a.book, f.a.runtime.now());
  assert.equal(f.a.book.state.job!.autoResume, undefined);
  assert.equal(autoResumeAt(f.a.book.state), null);
  assert.equal(autoResumeAt({ ...f.a.book.state, job: { ...reports[8], autoResume: reports[7].autoResume } }), null);
  assert.equal(f.orders.length, 9);
  f.a.book.update(s => {
    grantAutoResume(s.job!);
    assert.ok(s.job!.autoResume?.generic);
  });
  assert.equal(f.a.book.state.job!.chaseCount, 0);
});

async function continuousFixture(t: TestContext, zeroFills: number) {
  const setup = await repricingFixture(t, zeroFills);
  setup.book.update(s => { s.job!.autoResume!.continuousRepriceUntil = s.job!.validUntil; });
  return setup;
}

function orderFrame(o: Order) {
  return {
    user_id: uid, symbol: o.symbol, order_id: o.id, text: o.text, side: o.side, type: 'LIMIT', time_in_force: o.tif,
    business_type: 'FUTURE', exchange_type: o.venue, attribute: 'COMMON', position_side: 'NONE',
    reduce_only: String(o.reduceOnly), state: o.status, price: o.price, qty: o.qty,
    executed_qty: o.filled, executed_avg_price: o.average, update_time: String(o.at),
  };
}

test('通用首腿已报满成但只有末笔量，重启前后均不得按较少成交的撤单结清', async t => {
  for (const mode of ['maker', 'rpi', 'fok'] as const) {
    const f = fixture(t);
    f.generic('A');
    f.a.book.update(s => { s.job!.plan.mode = mode; });
    f.flags.fill = o => f.orders.length === 0 ? '2' : o.qty;
    f.flags.onPlace = o => {
      if (f.orders.length !== 1) return;
      capturePush(f.a.book, { ...orderFrame(o), state: 'FILLED', executed_qty: undefined, last_executed_qty: '2' }, false);
      o.at++;
    };
    await executePairBatch(f.a.runtime);
    const first = f.orders[0]!;
    assert.equal(f.a.book.state.job!.pending?.text, first.text, mode);
    assert.equal(f.a.book.evidence.pendingFill, '10');
    f.restart();
    await f.recover();
    assert.equal(f.a.book.state.job!.pending?.text, first.text, mode);
    assert.equal(f.a.book.state.job!.done, '0');
    assert.equal(f.a.book.currentExecutions(10).length, 0);
    assert.equal(f.orders.length, 1);
  }
});

async function residualFixture(t: TestContext, maker: 'A' | 'B' = 'A') {
  const setup = await repricingFixture(t, 0, left, maker);
  const { f, runtime, book } = setup;
  f.flags.fill = o => f.orders.length === 1 ? '3' : o.qty;
  await executePairBatch(runtime);
  assert.equal(book.state.job!.genericRepair?.hedged, '3', book.state.job!.message);
  assert.ok(runtime.link?.ws.alive);
  return setup;
}

test('补差和只减回退的完整终态只提前唤醒一次原号复查，成交仍以 REST 核实', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const rollback of [false, true]) for (const maker of ['A', 'B'] as const) {
    const { f, runtime, book } = await residualFixture(t, maker);
    const client = runtime.client, start = runtime.now(), reads: number[] = [];
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.lookup = async (intent, id, watch) => {
        reads.push(runtime.now() - start);
        const order = await lookup(intent, id, watch);
        for (let n = 0; n < 5; n++) runtime.link!.notify?.('order', orderFrame(order!), runtime.now());
        return reads.length === 1 ? null : order;
      };
      return api;
    };
    const outcome = await repairGenericResidual(runtime, () => {}, rollback, 3);
    assert.equal(outcome, rollback ? 'reduced' : 'hedged');
    assert.deepEqual(reads, [0, 0]);
    assert.equal(runtime.link!.notify, undefined);
    assert.equal(runtime.link!.lost, undefined);
    assert.equal(f.orders.length, 3);
    const o = f.orders[2]!;
    assert.deepEqual([o.symbol, o.qty, o.reduceOnly], [rollback === (maker === 'A') ? hit : x, '7', rollback]);
    assert.equal(book.currentExecutions(10).length, 3);
    assert.equal(book.state.job!.pending, null);
    assert.equal(book.state.job!.genericRepair![rollback ? 'reduced' : 'hedged'], rollback ? '7' : '10');
  }
});

test('修复 IOC 遇限频、断线、缺字段及错号不抢查，重复终态与查无不触发重发', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const mode of ['429', 'lost', 'other', 'partial', 'duplicate', 'conflict', 'failed'] as const) {
    const { f, runtime, book } = await residualFixture(t);
    const client = runtime.client, start = runtime.now(), reads: number[] = [];
    runtime.client = guard => {
      const api = client(guard);
      api.readBackoff = () => mode === '429' && reads.length ? 1000 : 0;
      api.lookup = async () => {
        reads.push(runtime.now() - start);
        const row = orderFrame(f.orders[2]!);
        if (mode === 'other') Object.assign(row, { text: 'other', order_id: '999' });
        if (mode === 'conflict') row.order_id = '999';
        if (mode === 'partial') Object.assign(row, { attribute: undefined });
        if (mode === 'lost') runtime.link!.lost?.();
        runtime.link!.notify?.('order', row, runtime.now());
        if (mode === 'failed') throw new Error('offline');
        return null;
      };
      return api;
    };
    await assert.rejects(repairGenericResidual(runtime, () => {}, true, 3));
    assert.deepEqual(reads, [0, mode === 'duplicate' ? 0 : 250, 750], mode);
    assert.equal(book.state.job!.pending?.text, f.orders[2]!.text);
    assert.equal(book.state.job!.genericRepair!.reduced, '0');
    assert.equal(book.evidence.pendingIdentityConflict, mode === 'conflict', mode);
    assert.equal(runtime.link!.notify, undefined);
    assert.equal(runtime.link!.lost, undefined);
    assert.equal(f.orders.length, 3);
  }
});

test('自动只减回退结算等同户私有读取，回号前逐笔和矛盾满成跨重启禁止少记及再减', async t => {
  for (const mode of ['peer', 'trade', 'terminal', 'clean'] as const) {
    const { f, runtime, book } = await residualFixture(t);
    let read: ReturnType<typeof f.b.runtime.reads.begin>;
    f.flags.fill = () => '2';
    f.flags.onPlace = o => {
      if (mode === 'trade') runtime.link!.notify?.('usertrades', { user_id: uid, symbol: o.symbol,
        order_id: o.id, transaction_id: '12', qty: '3', price: o.price, side: o.side, create_time: String(o.at) }, runtime.now());
      else if (mode === 'terminal') capturePush(book, { ...orderFrame(o), state: 'FILLED',
        executed_qty: undefined, last_executed_qty: '2' }, false);
      else read = f.b.runtime.reads.begin();
    };
    const running = repairGenericResidual(runtime, () => {}, true, 3);
    if (mode === 'peer' || mode === 'clean') {
      await new Promise<void>(resolve => setImmediate(resolve));
      const order = f.orders[2]!;
      assert.equal(book.state.job!.pending?.text, order.text);
      read!.watch.capture([{ ...orderFrame(order), executed_qty: mode === 'peer' ? '3' : '2' }], false);
      read!.finish();
    }
    if (mode === 'clean') {
      assert.equal(await running, 'partial_reduced');
      assert.equal(book.state.job!.genericRepair!.reduced, '2');
      continue;
    }
    await assert.rejects(running);
    assert.equal(book.state.job!.pending?.text, f.orders[2]!.text, mode);
    assert.equal(book.state.job!.genericRepair!.reduced, '0');
    assert.equal(book.currentExecutions(10).length, 2);
    f.restart();
    await f.recover();
    assert.equal(f.a.book.state.job!.pending?.text, f.orders[2]!.text, mode);
    assert.equal(f.orders.length, 3);
  }
});

test('自动只减部分成交后迟到逐笔按原号去重，跨重启遇反证撤权且保留已记减量', async t => {
  for (const mode of ['echo', 'other', 'extra', 'price', 'terminal'] as const) {
    const { f, runtime, book } = await residualFixture(t);
    f.flags.fill = () => '2';
    const trade = (o: Order) => ({ user_id: uid, symbol: o.symbol, order_id: o.id, transaction_id: '123',
      qty: '2', price: o.price, side: o.side, create_time: String(o.at) });
    f.flags.onPlace = o => capturePush(book, trade(o), true);
    assert.equal(await repairGenericResidual(runtime, () => {}, true, 3), 'partial_reduced');
    const order = f.orders[2]!;
    f.restart();
    const read = f.b.runtime.reads.begin()!;
    if (mode === 'terminal') read.watch.capture([{ ...orderFrame(order), state: 'FILLED', executed_qty: order.qty }], false);
    else read.watch.capture([{ ...trade(order), ...(mode === 'extra' && { transaction_id: '125' }),
      ...(mode === 'price' && { price: '101' }), ...(mode === 'other' && { symbol: y, qty: '7' }) }], true);
    read.finish();
    const bad = mode !== 'echo' && mode !== 'other';
    assert.equal(f.a.book.hedgeDisputed(order.text), bad, mode);
    assert.equal(f.a.book.state.job!.genericRepair!.reduced, '2');
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state) === null, bad);
    assert.equal(f.orders.length, 3);
  }
});

test('回退单不得复用本批首腿或上一片受理号，跨合约同号与手动平衡不归入回退', async t => {
  for (const mode of ['first', 'previous', 'other'] as const) {
    const { f, runtime, book } = await residualFixture(t);
    const batch = book.state.job!.genericRepair!.batch;
    if (mode === 'previous') {
      f.flags.fill = () => '2';
      assert.equal(await repairGenericResidual(runtime, () => {}, true, 3), 'partial_reduced');
      f.flags.fill = o => o.qty;
    }
    const index = f.orders.length;
    f.flags.onPlace = o => { o.id = f.orders[mode === 'first' ? 0 : mode === 'previous' ? 2 : 1]!.id; };
    const reducing = repairGenericResidual(runtime, () => {}, true, 3);
    if (mode === 'other') {
      assert.equal(await reducing, 'reduced');
      const order = f.orders[index]!;
      const manual = { ...order, id: '800', text: 'cx-br-' + batch };
      book.update(() => {}, undefined, manual);
      assert.ok(book.currentMakerExecution('text', manual.text));
      assert.deepEqual(book.batchHedges(batch).map(o => o.text).sort(), [f.orders[1]!.text, order.text].sort());
      checkLateRouterEvidence(book, { ...orderFrame(manual), state: 'CANCELLED', executed_qty: '0' }, false, runtime.now());
      assert.ok(book.state.job!.autoResume);
      continue;
    }
    await assert.rejects(reducing);
    assert.equal(book.state.job!.pending?.text, f.orders[index]!.text);
    assert.equal(book.evidence.pendingConflict, true);
    assert.equal(book.state.job!.genericRepair!.reduced, mode === 'first' ? '0' : '2');
    assert.equal(book.currentExecutions(10).length, index);
  }
});

test('回退原号同步拒绝后收到反证须撤权，重复回声不改变实际持仓和未决原号', async t => {
  const { f, runtime, book } = await residualFixture(t);
  let refused = '';
  f.flags.beforeSend = async () => {
    refused = book.state.job!.pending!.text;
    throw new OrderRejected('同步拒绝');
  };
  await assert.rejects(repairGenericResidual(runtime, () => {}, true, 3), OrderRejected);
  const owned = book.state.ownedBySymbol;
  assert.match(refused, /^cx-br-/);
  assert.equal(book.state.job!.pending, null);
  assert.equal(runtime.link!.notify, undefined);
  f.restart();
  const row = { text: refused, user_id: uid, symbol: hit, order_id: '123', state: 'FILLED' };
  for (let i = 0; i < 2; i++) f.b.runtime.reads.routerVeto(row, false);
  assert.equal(f.a.book.state.job!.autoResume, undefined);
  assert.equal(f.a.book.hedgeDisputed(f.orders[0]!.text), true);
  assert.deepEqual(f.a.book.state.ownedBySymbol, owned);
  assert.equal(f.a.book.state.job!.pending, null);
  assert.equal(f.orders.length, 2);
});

test('只减回退单仅见满成推送时不记账，重启后按原号查到完整终态才减一次', async t => {
  const { f, runtime, book } = await residualFixture(t);
  f.flags.onPlace = o => {
    runtime.link!.notify?.('order', { ...orderFrame(o), executed_qty: undefined, last_executed_qty: '2' }, runtime.now());
    f.flags.hidden = true;
  };
  await assert.rejects(repairGenericResidual(runtime, () => {}, true, 3));
  const order = f.orders[2]!;
  assert.equal(book.state.job!.pending?.text, order.text);
  assert.equal(book.evidence.pendingFill, '7');
  assert.equal(book.state.job!.genericRepair!.reduced, '0');
  assert.equal(book.currentExecutions(10).length, 2);
  f.restart();
  f.flags.hidden = false;
  f.flags.detail = orderFrame;
  await f.recover();
  assert.equal(f.a.book.state.job!.pending, null);
  assert.equal(f.a.book.currentMakerExecution('text', order.text)?.filled, '7');
  assert.equal(f.a.book.currentExecutions(10).length, 3);
  assert.equal(f.orders.length, 3);
});

test('同户别组先见首腿满成只可否决少报，回号前和回号后都保留原单，异户或异号不串单', async t => {
  for (const mode of ['text', 'alias', 'ack', 'anonymous', 'other', 'uid', 'binding', 'echo'] as const) {
    const f = fixture(t);
    f.generic('A');
    const { runtime, book } = f.a;
    const observe = (o: Order) => {
      const row = { ...orderFrame(o), state: 'FILLED', executed_qty: undefined, last_executed_qty: '2' };
      if (mode === 'alias' || mode === 'anonymous' || mode === 'other') row.text = '';
      if (mode === 'other') row.order_id = '999';
      if (mode === 'uid') row.user_id = '777';
      if (mode === 'echo') row.state = o.status;
      if (mode === 'binding') {
        const retired = { ...f.b.book, state: { ...f.b.book.state, bindingVersion: 'other' } };
        privateReads(retired, runtime.now, undefined, () => [book]).routerVeto(row, false);
      } else if (mode === 'ack') f.b.runtime.reads.routerVeto(row, false);
      else {
        const read = f.b.runtime.reads.begin()!;
        read.watch.capture([row], false);
        read.finish();
      }
    };
    f.flags.fill = o => f.orders.length ? o.qty : '2';
    const after = mode === 'ack' || mode === 'anonymous';
    f.flags.onPlace = o => {
      if (f.orders.length === 1 && !after) {
        observe(o);
        assert.equal(book.state.pendingId, null);
      }
    };
    f.flags.detail = o => {
      if (after && f.orders.length === 1) observe(o);
      return orderFrame(o);
    };
    await executePairBatch(runtime);
    if (['other', 'uid', 'binding', 'echo'].includes(mode)) {
      assert.equal(book.state.job!.pending, null, mode);
      assert.equal(book.currentExecutions(10)[0]?.filled, '2', mode);
      continue;
    }
    assert.equal(book.state.job!.pending?.text, f.orders[0]!.text, mode);
    assert.equal(book.state.pendingFill, '10', mode);
    assert.equal(book.currentExecutions(10).length, 0);
    f.flags.detail = orderFrame;
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    await f.recover();
    assert.equal(f.a.book.state.job!.pending?.text, f.orders[0]!.text);
    assert.equal(f.orders.length, 1);
  }
});

test('首腿已结后收到满成反证，临发前拦住对冲，已发则保留未决，重启不再续发', async t => {
  for (const mode of ['own', 'peer', 'before', 'pending', 'late', 'echo'] as const) {
    const f = fixture(t);
    f.generic('A');
    const { book, runtime } = f.a;
    const send = () => {
      const o = f.orders[0]!;
      const row = mode === 'echo' ? orderFrame(o) : { ...orderFrame(o), state: 'FILLED',
        executed_qty: mode === 'peer' ? '10' : undefined, last_executed_qty: '2' };
      if (mode === 'before') f.b.runtime.reads.routerVeto(row, false);
      else {
        const read = (mode === 'own' ? f.a : f.b).runtime.reads.begin()!;
        read.watch.capture([row], false);
        read.finish();
      }
    };
    f.flags.fill = () => !f.orders.length ? '2' : '1';
    f.flags.changeAccount = () => {
      if (f.orders.length === 1 && (mode === 'own' || mode === 'peer' || mode === 'echo')) send();
    };
    f.flags.beforeSend = async () => { if (f.orders.length && mode === 'before') send(); };
    f.flags.onPlace = () => { if (f.orders.length === 2 && mode === 'pending') f.flags.hidden = true; };
    await executePairBatch(runtime);
    if (mode === 'late' || mode === 'pending') {
      f.restart();
      send();
    }
    const first = f.orders[0]!;
    if (mode === 'echo') {
      assert.equal(f.orders.length, 2);
      assert.ok(f.a.book.state.job!.autoResume);
      continue;
    }
    assert.equal(f.a.book.hedgeDisputed(first.text), true, mode);
    assert.equal(f.a.book.currentMakerExecution('text', first.text)?.filled, '2');
    assert.equal(f.a.book.state.job!.autoResume, undefined, mode);
    assert.equal(f.a.book.state.job!.status, 'review');
    const expected = mode === 'pending' || mode === 'late' ? 2 : 1;
    assert.equal(f.orders.length, expected, mode);
    if (mode === 'pending') assert.equal(f.a.book.state.job!.pending?.text, f.orders[1]!.text);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    assert.equal(autoResumeAt(f.a.book.state), null);
    assert.equal(f.orders.length, expected);
  }
});

test('二腿同量核清不能覆盖本批首腿争议，重启和无在途复查都保留人工核对', async t => {
  for (const mode of ['auto', 'single', 'complete'] as const) {
    const f = fixture(t);
    f.generic('A');
    if (mode !== 'auto') f.a.book.update(s => { delete s.job!.autoResume; s.job!.plan.qty = '10'; });
    f.flags.fill = o => mode === 'complete' ? o.qty : '2';
    f.flags.onPlace = () => { if (f.orders.length === 2) f.flags.hidden = true; };
    await executePairBatch(f.a.runtime);
    const [first, second] = f.orders;
    assert.ok(first && second);
    assert.equal(f.a.book.state.job!.pending?.text, second.text);
    f.b.runtime.reads.routerVeto({ ...orderFrame(first),
      state: mode === 'complete' ? 'CANCELLED' : 'FILLED', executed_qty: mode === 'complete' ? '2' : '10' }, false);
    assert.equal(f.a.book.hedgeDisputed(first.text), true);
    f.flags.hidden = false;
    for (const restart of [false, true]) {
      if (restart || mode === 'single') {
        f.restart();
        markRestart(f.a.book, f.a.runtime.now());
        assert.match(f.a.book.state.job!.message, /首腿.*人工核对/);
      }
      await assert.rejects(reconcileGenericPending(f.a.runtime), /首腿.*人工核对/);
      const { book } = f.a, job = book.state.job!;
      assert.equal(job.pending, null);
      assert.equal(job.status, 'review');
      assert.equal(job.autoResume, undefined);
      assert.match(job.message, /首腿.*人工核对/);
      assert.equal(book.hedgeDisputed(first.text), true);
      assert.equal(book.currentExecutions(10).length, 2);
      if (mode === 'auto') assert.equal(job.genericRepair?.first?.text, first.text);
      assert.equal(autoResumeAt(book.state), null);
      assert.equal(f.orders.length, 2);
    }
  }
});

test('双 FOK 首腿定向回报缺账户或同号错向纳入持久冲突，后到较少成交的终态不能结清', async t => {
  for (const mode of ['missing', 'empty', 'invalid', 'number', 'alias', 'side', 'unknown', 'other-uid'] as const) {
    const f = fixture(t);
    f.generic('A');
    f.a.book.update(s => { s.job!.plan.mode = 'fok'; });
    f.flags.fill = () => '2';
    const unknown = mode === 'unknown' || mode === 'alias';
    f.flags.onPlace = () => { if (unknown) throw new Error('lost'); };
    f.flags.detail = o => ({ ...orderFrame(o), state: 'FILLED', executed_qty: undefined, last_executed_qty: '2',
      ...(mode === 'alias' && { text: undefined }),
      user_id: mode === 'side' ? uid : mode === 'other-uid' ? '888' : mode === 'number' ? 888
        : mode === 'invalid' ? '00' : mode === 'empty' || mode === 'alias' ? '' : undefined,
      side: mode === 'side' ? 'SELL' : o.side });
    await executePairBatch(f.a.runtime);
    const first = f.orders[0]!;
    assert.equal(f.a.book.state.job!.pending?.text, first.text);
    assert.equal(f.a.book.state.pendingId, unknown ? null : first.id);
    assert.equal(f.a.book.state.pendingIdentityConflict, mode !== 'other-uid' && mode !== 'alias', mode);
    f.flags.detail = orderFrame;
    f.restart();
    if (mode === 'other-uid') {
      await reconcileGenericPending(f.a.runtime);
      assert.equal(f.a.book.currentMakerExecution('text', first.text)?.filled, '2');
    } else {
      await assert.rejects(reconcileGenericPending(f.a.runtime));
      assert.equal(f.a.book.state.pendingIdentityConflict, true, mode);
      assert.equal(f.a.book.state.job!.pending?.text, first.text);
      assert.equal(f.a.book.currentExecutions(10).length, 0);
    }
    assert.equal(f.orders.length, 1);
  }
});

test('服务重启首次自动核对二腿仍保留首腿争议，普通待核保留原有提示', async t => {
  for (const disputed of [true, false]) {
    const f = fixture(t);
    const creds = { key: 'fixture-key', secret: 'fixture-secret' };
    saveCredentials(f.dir, creds);
    f.a.book.updateAll(groups => {
      for (const s of Object.values(groups)) {
        s.binding!.fingerprint = digest(JSON.stringify([creds.key, creds.secret]));
        delete s.adl;
      }
    });
    f.generic('A');
    f.flags.fill = () => '2';
    f.flags.onPlace = () => { if (f.orders.length === 2) f.flags.hidden = true; };
    await executePairBatch(f.a.runtime);
    const [first, second] = f.orders;
    assert.ok(first && second);
    if (disputed) f.b.runtime.reads.routerVeto({ ...orderFrame(first), state: 'FILLED', executed_qty: '10' }, false);
    else f.a.book.update(s => { delete s.job!.autoResume; });
    f.b.book.close();
    f.a.book.close();
    let lookups = 0;
    const svc = openCrossEx({
      dir: f.dir, now: f.a.runtime.now, pause: f.a.runtime.pause, market: f.a.runtime.market,
      assertWriter() {}, holdLocks: async () => ({ release() {} }),
      clientFactory: () => ({
        account: async () => f.account(), history: async () => ({ orders: [], trades: [] }),
        async lookup(intent) {
          assert.equal(intent.text, second.text);
          lookups++;
          return disputed ? second : null;
        },
        async place() { assert.fail('不得发新单'); },
        async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
      }),
    });
    try {
      if (disputed) assert.match(svc.readonlyState().job!.message, /首腿.*人工核对/);
      await svc.tick();
      const job = svc.readonlyState().job!;
      assert.ok(lookups > 0);
      assert.equal(job.status, 'review');
      assert.equal(job.autoResume, undefined);
      if (disputed) {
        assert.equal(job.pending, null);
        assert.match(job.message, /首腿.*人工核对/);
      } else {
        assert.equal(job.pending?.text, second.text);
        assert.match(job.message, /重启后未能结清/);
      }
    } finally { svc.close(); }
  }
});

function byTextHistory(rows: Record<string, unknown>[], urls: URL[]) {
  return createClient({ key: 'fixture', secret: 'fixture' }, async input => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.pathname.includes('/orders/')) {
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
    }
    assert.ok(url.pathname.endsWith('/history_orders'));
    return Response.json(rows);
  }, undefined, uid);
}

test('详情查无后定向历史严核首腿账户，丢回执、同行和重启后少报均按原号处理', async t => {
  for (const mode of ['empty', 'missing', 'lost', 'alias', 'other-id', 'sibling', 'foreign', 'own'] as const) {
    const f = fixture(t);
    f.generic('A');
    const { book, runtime } = f.a;
    book.update(s => { s.job!.plan.mode = 'fok'; });
    f.flags.fill = () => '2';
    const lost = ['lost', 'alias', 'other-id', 'sibling'].includes(mode);
    const alias = mode === 'alias' || mode === 'other-id';
    f.flags.onPlace = () => { if (lost) throw new Error('lost'); };
    const urls: URL[] = [];
    const client = runtime.client;
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup.bind(api);
      api.lookup = async (intent, id, watch) => {
        if (intent.text !== f.orders[0]?.text) return lookup(intent, id, watch);
        const row = orderFrame(f.orders[0]!);
        const bad = { ...row, state: 'FILLED', executed_qty: undefined, last_executed_qty: '2',
          user_id: mode === 'foreign' ? '888' : mode === 'missing' ? undefined : '',
          ...(alias && { text: undefined }), ...(mode === 'other-id' && { order_id: '999' }) };
        return byTextHistory(mode === 'own' ? [row] : mode === 'sibling' ? [bad, row] : [bad], urls)
          .lookup(intent, id, watch);
      };
      return api;
    };
    await executePairBatch(runtime);
    const first = f.orders[0]!;
    assert.ok(urls[0]!.pathname.endsWith('/orders/' + (lost ? first.text : first.id)));
    assert.ok(urls[1]!.pathname.endsWith('/history_orders'));
    assert.equal(urls[1]!.search, '?text=' + first.text + (lost ? '' : '&order_id=' + first.id));
    if (mode === 'own') {
      assert.equal(book.currentMakerExecution('text', first.text)?.filled, '2');
      assert.equal(f.orders.length, 2);
      continue;
    }
    assert.equal(book.state.job!.pending?.text, first.text);
    assert.equal(book.state.pendingId, lost && mode !== 'sibling' ? null : first.id);
    assert.equal(book.state.pendingFill, mode === 'sibling' ? '2' : '0', mode);
    assert.equal(book.state.pendingIdentityConflict, !alias && mode !== 'foreign', mode);
    if (alias) {
      const [candidate] = book.state.pendingAliases!;
      assert.deepEqual(candidate, { conflict: true, identityConflict: true, orderId: mode === 'alias' ? first.id : '999' });
    }
    f.restart();
    f.flags.detail = orderFrame;
    if (mode === 'foreign' || mode === 'other-id') {
      await reconcileGenericPending(f.a.runtime);
      assert.equal(f.a.book.currentMakerExecution('text', first.text)?.filled, '2');
    } else {
      await assert.rejects(reconcileGenericPending(f.a.runtime));
      assert.equal(f.a.book.state.pendingIdentityConflict, true);
      assert.equal(f.a.book.state.pendingConflict, true);
      assert.equal(f.a.book.currentExecutions(10).length, 0);
    }
    assert.equal(f.orders.length, 1);
  }
});

function directedFixture(t: TestContext, prefix: 'm' | 'r' | 'f' | 'i' | 'h' | 'br') {
  const f = fixture(t);
  f.generic('A');
  const batch = '11111111-2222-3333-4444-555555555555';
  const child = prefix === 'i' || prefix === 'h' || prefix === 'br';
  const intent: Intent = {
    text: 'cx-' + prefix + '-' + batch + (child ? '-0123456789abcdef' : ''),
    tif: prefix === 'm' ? 'POC' : prefix === 'r' ? 'RPI' : prefix === 'f' || prefix === 'h' ? 'FOK' : 'IOC',
    symbol: hit, venue: 'GATE', side: prefix === 'br' ? 'SELL' : 'BUY', reduceOnly: prefix === 'br',
    qty: '10', price: '100',
  };
  f.a.book.update(s => { s.job!.pending = intent; s.pendingAt = f.a.runtime.now(); s.inBatch = true; });
  const row = orderFrame({ ...intent, id: '77', at: f.a.runtime.now(), filled: '10',
    average: '100', status: 'FILLED', terminal: true });
  return { f, intent, row, watch: watchEvidence(f.a.book)! };
}

test('通用三种首腿和自动子单的定向详情与历史统一核户，坏 UID 不记量也不能认零', async t => {
  for (const prefix of ['i', 'h', 'br', 'm', 'r', 'f'] as const) for (const history of [false, true]) {
    const { f, intent, row, watch } = directedFixture(t, prefix);
    const invalid = history ? undefined : '00';
    const zero = prefix === 'br' || prefix === 'h';
    const bad = { ...row, user_id: invalid,
      ...(zero && { state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' }) };
    const read = (data: Record<string, unknown>) => history ? byTextHistory([data], [])
      : createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json(data), undefined, uid);
    const match = await read(row).lookup(intent, row.order_id);
    assert.equal(match?.filled, '10');
    await assert.rejects(read(bad).lookup(intent, null, watch), OrderEvidence);
    assert.equal(watch.orderId, null);
    assert.equal(f.a.book.state.pendingFill, '0');
    assert.equal(f.a.book.state.pendingPositive, false);
    assert.equal(f.a.book.state.pendingIdentityConflict, true, prefix);
    f.restart();
    assert.equal(f.a.book.state.pendingConflict, true);
    assert.equal(f.a.book.state.pendingIdentityConflict, true);
  }
});

test('通用双 FOK 查无归档的定向历史保留坏身份反证，不授予受理号', async t => {
  for (const prefix of ['f', 'h'] as const) {
    const { f, intent, row, watch } = directedFixture(t, prefix);
    const urls: URL[] = [];
    const client = byTextHistory([{ ...row, user_id: 456 }], urls);
    await assert.rejects(client.proveMissing(intent, Date.now() - 180_000, watch), OrderEvidence);
    assert.equal(urls.length, 2);
    assert.equal(urls[1]!.searchParams.get('text'), intent.text);
    assert.equal(urls[1]!.searchParams.has('order_id'), false);
    assert.equal(watch.orderId, null);
    assert.equal(f.a.book.state.pendingFill, '0');
    f.restart();
    assert.equal(f.a.book.state.pendingIdentityConflict, true);
    assert.equal(f.a.book.state.pendingConflict, true);
  }
});

test('通用回执和非定向投影允许省略账户，显式坏身份不得认领，同号异合约与异户仍隔离', async t => {
  const { f, intent, row, watch } = directedFixture(t, 'm');
  const client = createClient({ key: 'fixture', secret: 'fixture' },
    async () => Response.json({ text: intent.text, order_id: row.order_id }), () => {}, uid);
  assert.equal(await client.place(intent, watch), row.order_id);
  await client.cancel!(intent, row.order_id, watch);
  assert.equal(watch.orderId, row.order_id);
  for (const echo of [{ text: intent.text, order_id: row.order_id },
    { ...row, user_id: '999' }, { ...row, text: 'other', symbol: 'GATE_FUTURE_BTC_USDT', user_id: '' }]) {
    capturePush(f.a.book, echo, false);
  }
  assert.equal(f.a.book.state.pendingConflict, false);
  assert.equal(f.a.book.state.pendingFill, '0');
  capturePush(f.a.book, { ...row, user_id: ' ' }, false);
  assert.equal(f.a.book.state.pendingIdentityConflict, true);
  assert.equal(f.a.book.state.pendingFill, '0');
});

test('迟到首腿反证区分无效身份与有效异户，同号跨合约不影响本批', async t => {
  const f = fixture(t);
  f.generic('A');
  f.flags.fill = () => f.orders.length ? '1' : '2';
  await executePairBatch(f.a.runtime);
  const first = f.orders[0]!;
  const row = { ...orderFrame(first), state: 'FILLED', executed_qty: first.qty };
  f.b.runtime.reads.routerVeto([{ ...row, user_id: '999' },
    { ...row, text: '', user_id: '00', symbol: 'GATE_FUTURE_BTC_USDT' }], false);
  assert.equal(f.a.book.hedgeDisputed(first.text), false);
  assert.ok(f.a.book.state.job!.autoResume);
  f.b.runtime.reads.routerVeto({ ...row, user_id: '00' }, false);
  assert.equal(f.a.book.hedgeDisputed(first.text), true);
  assert.equal(f.a.book.state.job!.autoResume, undefined);
});

test('普通挂单推送与原号查单出现 REJECT 和 FAIL 两种零成终态，重启后仍待核且不重挂', async t => {
  for (const push of ['REJECT', 'FAIL'] as const) {
    const f = fixture(t);
    f.generic('A');
    f.flags.fill = () => '0';
    const row = (o: Order, state: string) => ({ ...orderFrame(o), state, executed_avg_price: '0',
      reason: state === 'REJECT' ? 'ORDER_POC_IMMEDIATE' : '' });
    f.flags.onPlace = o => capturePush(f.a.book, row(o, push), false);
    f.flags.detail = o => row(o, push === 'FAIL' ? 'REJECT' : 'FAIL');
    await executePairBatch(f.a.runtime);
    const first = f.orders[0]!;
    assert.deepEqual(f.lookups, [first.text]);
    for (const restart of [false, true]) {
      if (restart) {
        f.restart();
        markRestart(f.a.book, f.a.runtime.now());
        await f.recover();
      }
      const { book } = f.a;
      assert.equal(book.state.pendingId, first.id);
      assert.equal(book.state.pendingConflict, true);
      assert.equal(book.state.job!.pending?.text, first.text);
      assert.equal(book.state.job!.status, 'review');
      assert.equal(book.currentExecutions(10).length, 0);
      assert.equal(autoResumeAt(book.state), null);
      assert.equal(f.orders.length, 1);
    }
  }
});

test('通用挂单回号前后遇同号异合约仍可按原号撤余，同客户号及身份不明继续阻断', async t => {
  for (const mode of ['before', 'after', 'rpi', 'same-text', 'unknown', 'same', 'mismatch', 'detail'] as const) {
    const setup = await repricingFixture(t, 1);
    const { f, runtime, book } = setup;
    if (mode === 'rpi') book.update(s => { s.job!.plan.mode = 'rpi'; });
    const row = (o: Order) => ({ ...orderFrame(o), text: mode === 'same-text' ? o.text : 'other',
      symbol: mode === 'unknown' ? '' : mode === 'same' ? hit : 'GATE_FUTURE_BTC_USDT',
      exchange_type: mode === 'mismatch' ? 'BYBIT' : 'GATE' });
    const onPlace = f.flags.onPlace;
    f.flags.onPlace = o => {
      onPlace(o);
      if (f.orders.length === 1 && mode !== 'after' && mode !== 'detail') {
        capturePush(book, row(o), false);
      }
    };
    f.flags.detail = o => {
      if (mode === 'after') capturePush(book, row(o), false);
      if (mode === 'detail') return row(o);
    };
    await executePairBatch(runtime);
    const allowed = ['before', 'after', 'rpi'].includes(mode);
    if (allowed) {
      assert.equal(setup.cancelled, 1, mode);
      assert.equal(book.currentExecutions(10)[0]?.status, 'CANCELLED', mode);
    } else {
      assert.equal(setup.cancelled, 0, mode);
      assert.equal(book.state.job!.pending?.text, f.orders[0]!.text, mode);
      assert.equal(book.evidence.pendingIdentityConflict, true, mode);
    }
  }
});

test('单批首腿未授权自动恢复也核对本组与同户迟到满成，关账后不追溯', async t => {
  for (const mode of ['pending', 'own', 'peer', 'closed'] as const) {
    const f = fixture(t);
    f.generic('A');
    const { book, runtime } = f.a;
    book.update(s => { s.job!.plan.qty = '10'; delete s.job!.autoResume; });
    const send = (first: Order) => {
      const read = (mode === 'own' ? f.a : f.b).runtime.reads.begin()!;
      read.watch.capture([{ ...orderFrame(first), state: 'FILLED', executed_qty: undefined, last_executed_qty: '2' }], false);
      read.finish();
    };
    f.flags.fill = o => f.orders.length ? o.qty : '2';
    f.flags.onPlace = o => { if (mode === 'pending' && f.orders.length === 1) send(o); };
    f.flags.changeAccount = () => {
      if ((mode === 'own' || mode === 'peer') && f.orders.length === 1) send(f.orders[0]!);
    };
    await executePairBatch(runtime);
    const first = f.orders[0]!;
    if (mode === 'closed') {
      send(first);
      assert.equal(book.hedgeDisputed(first.text), false);
      assert.equal(f.orders.length, 2);
      continue;
    }
    assert.equal(f.orders.length, 1, mode);
    assert.equal(book.state.job!.status, 'review');
    if (mode === 'pending') assert.equal(book.state.job!.pending?.text, first.text);
    else assert.equal(book.hedgeDisputed(first.text), true);
  }
});

test('首腿正常回声与重复逐笔不会撤权，同批跨组累计超量阻止首轮对冲，关账清理', async t => {
  for (const auto of [true, false]) for (const extra of [true, false]) {
    const f = fixture(t);
    f.generic('A');
    const { book, runtime } = f.a;
    if (!auto) book.update(s => { s.job!.plan.qty = '10'; delete s.job!.autoResume; });
    const trade = (o: Order, id: string) => ({ order_id: o.id, transaction_id: id, symbol: o.symbol,
      price: o.price, qty: '1', create_time: String(o.at), user_id: uid, side: o.side });
    f.flags.fill = o => f.orders.length ? o.qty : '2';
    f.flags.onPlace = o => { if (f.orders.length === 1) capturePush(book, trade(o, '100'), true); };
    f.flags.changeAccount = () => {
      if (f.orders.length !== 1) return;
      const first = f.orders[0]!;
      f.b.runtime.reads.routerVeto([trade(first, '100'), trade(first, '101'), trade(first, '101')], true);
      const read = runtime.reads.begin()!;
      read.watch.capture([orderFrame(first), { order_id: first.id, symbol: first.symbol, update_time: String(first.at + 1) }], false);
      if (extra) read.watch.capture([trade(first, '102')], true);
      read.finish();
    };
    await executePairBatch(runtime);
    const first = f.orders[0]!;
    assert.equal(book.currentMakerExecution('text', first.text)?.filled, '2');
    assert.equal(book.hedgeDisputed(first.text), extra, 'auto=' + auto);
    assert.equal(f.orders.length, extra ? 1 : 2, 'auto=' + auto);
    if (!extra) assert.equal(book.state.hedgeVeto, undefined);
  }
});

test('单批首腿跨批隔离，下一批在途或首腿已结时收到上一批异量终态不影响当批', async t => {
  for (const auto of [true, false]) {
    const f = fixture(t);
    f.generic('A');
    const { book, runtime } = f.a;
    if (!auto) book.update(s => { delete s.job!.autoResume; });
    await executePairBatch(runtime);
    assert.equal(f.orders.length, 2);
    assert.equal(book.state.hedgeVeto, undefined);
    const prior = f.orders[0]!;
    const send = () => f.b.runtime.reads.routerVeto([{ ...orderFrame(prior), state: 'CANCELLED', executed_qty: '2' }], false);
    f.flags.onPlace = send;
    f.flags.changeAccount = () => { if (f.orders.length === 3) send(); };
    await runtime.pause(1000);
    await executePairBatch(runtime);
    assert.equal(f.orders.length, 4, 'auto=' + auto);
    assert.equal(book.hedgeDisputed(prior.text), false);
    assert.equal(book.hedgeDisputed(f.orders[2]!.text), false);
    assert.equal(book.state.hedgeVeto, undefined);
  }
});

test('通用六所双向挂单，IOC 终态在查单途中先到，按原号提前核实且每腿仅记一次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const pairs: PairConfig[] = [
    { ...left, legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_FIGHT_USDT', side: 'LONG' },
      legB: { venue: 'GATE', symbol: 'GATE_FUTURE_FIGHT_USDT', side: 'SHORT' } },
    { ...left, legA: { venue: 'OKX', symbol: 'OKX_FUTURE_ETH_USDT', side: 'LONG' } },
    { ...lighterPair, legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_TRUMP_USDC', side: 'SHORT' } },
  ];
  for (const pair of pairs) for (const maker of ['A', 'B'] as const) {
    const { f, runtime, book, sent } = await repricingFixture(t, 0, pair, maker);
    const client = runtime.client, start = runtime.now();
    let checks = 0;
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.lookup = async (intent, id, watch) => {
        const order = await lookup(intent, id, watch);
        if (intent.tif !== 'IOC') return order;
        assert.equal(id, f.orders[1]!.id);
        if (++checks === 1) {
          for (let n = 0; n < 5; n++) runtime.link!.notify!('order', orderFrame(order!), runtime.now());
          return null;
        }
        return order;
      };
      return api;
    };
    await executePairBatch(runtime);
    assert.equal(book.state.job!.status, 'running', book.state.job!.message);
    assert.equal(runtime.now(), start, pair.legA.venue);
    assert.equal(checks, 2);
    assert.deepEqual(sent, ['POC', 'IOC']);
    assert.equal(book.state.job!.done, '10');
    assert.equal(book.state.job!.lastOrders.length, 2);
  }
});

test('IOC 查单只提前一次，限频、断线、无关或残缺帧、查询失败仍退避，查无或身份冲突不重发', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const mode of ['silent', 'limited', 'lost', 'other', 'incomplete', 'failed', 'repeat', 'conflict'] as const) {
    const { f, runtime, book } = await repricingFixture(t, 0);
    const client = runtime.client, start = runtime.now(), reads: number[] = [];
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.readBackoff = () => mode === 'limited' ? 200 : 0;
      api.lookup = async (intent, id, watch) => {
        if (intent.tif !== 'IOC') return lookup(intent, id, watch);
        reads.push(runtime.now() - start);
        if (mode === 'lost') runtime.link!.lost!();
        const row = orderFrame(f.orders[1]!);
        if (mode === 'other') Object.assign(row, { text: 'other', order_id: '88' });
        if (mode === 'conflict') row.order_id = '99';
        if (mode === 'incomplete') row.attribute = '';
        if (mode !== 'silent') runtime.link!.notify!('order', row, runtime.now());
        if (mode === 'failed') throw new Error('offline');
        return mode === 'conflict' ? lookup(intent, id, watch) : null;
      };
      return api;
    };
    await executePairBatch(runtime);
    assert.deepEqual(reads, mode === 'conflict' ? [0] : [0, mode === 'repeat' ? 0 : 250, 750], mode);
    assert.equal(book.state.job!.status, 'review', mode);
    assert.equal(book.state.job!.pending!.text, f.orders[1]!.text, mode);
    assert.equal(book.state.job!.genericRepair!.hedged, '0');
    assert.equal(f.orders.length, 2);
  }
});

test('持续追价先撤已验证的活单，核零后扣除已挂时长，遇限频或无授权不抢跑', async t => {
  for (const mode of ['short', 'long', 'limited', 'old'] as const) {
    const setup = await continuousFixture(t, 1);
    const { f, runtime, book } = setup;
    if (mode === 'old') book.update(s => { delete s.job!.autoResume!.continuousRepriceUntil; });
    f.flags.onPlace = o => Object.assign(o, { status: 'OPEN', terminal: false });
    const advance = runtime.pause, start = runtime.now(), client = runtime.client;
    const timeline: string[] = [];
    let limitedUntil = 0;
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.readBackoff = () => Math.max(0, limitedUntil - runtime.now());
      api.lookup = async (...args) => {
        timeline.push(runtime.now() < limitedUntil ? 'limited-lookup' : 'lookup');
        return lookup(...args);
      };
      return api;
    };
    const cancel = runtime.cancelMaker;
    runtime.cancelMaker = async (...args) => {
      timeline.push('cancel');
      await cancel(...args);
      if (mode === 'limited') limitedUntil = runtime.now() + 1100;
    };
    runtime.pause = async ms => {
      if (ms !== 500) return advance(ms);
      await advance(mode === 'short' ? 120 : 500);
      setup.update!('GATE');
    };
    await executePairBatch(runtime);
    assert.deepEqual(timeline, ['lookup', 'cancel', 'lookup'], mode);
    assert.equal(book.state.job!.nextAt, start + (mode === 'limited' ? 1600 : mode === 'old' ? 1000 : 500), mode);
    assert.equal(book.state.job!.pending, null);
    assert.equal(setup.cancelled, 1);
  }
});

test('挂单满成推送先查原号，未核清仍撤余，撤单后的终态推送唤醒一次并保留查单屏障', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const mode of ['full', 'unknown', 'cancel', 'partial'] as const) {
    const setup = await continuousFixture(t, mode === 'cancel' ? 1 : 0);
    const { f, runtime, book } = setup;
    const client = runtime.client, advance = runtime.pause;
    const calls: string[] = [];
    let count = 0;
    if (mode !== 'cancel') {
      f.flags.fill = o => mode === 'partial' && o.tif === 'POC' ? '4' : o.qty;
      f.flags.onPlace = o => {
        if (o.tif !== 'POC') return;
        const row = orderFrame(o);
        if (mode === 'partial') row.state = 'PARTIALLY_FILLED';
        runtime.link!.notify!('order', row, runtime.now());
      };
    }
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.lookup = async (intent, id, watch) => {
        if (intent.tif !== 'POC') return lookup(intent, id, watch);
        calls.push('read');
        count++;
        if (mode === 'unknown' && count === 1) return null;
        if (mode === 'cancel' && count === 2) return { ...f.orders[0]!, terminal: false, status: 'OPEN' };
        return lookup(intent, id, watch);
      };
      return api;
    };
    const cancel = runtime.cancelMaker;
    runtime.cancelMaker = async (...args) => {
      calls.push('cancel');
      if (mode === 'cancel') await cancel(...args);
    };
    let pendingSleep = false;
    runtime.pause = async ms => {
      if (mode !== 'cancel' || pendingSleep) return advance(ms);
      pendingSleep = true;
      assert.equal(ms, 250);
      runtime.link!.notify!('order', orderFrame(f.orders[0]!), runtime.now());
      await new Promise<void>(resolve => setImmediate(resolve));
      if (count < 3) await advance(ms);
    };
    const before = runtime.now();
    await executePairBatch(runtime);
    assert.equal(book.state.job!.status, 'running', mode + ' ' + book.state.job!.message);
    if (mode === 'cancel') {
      assert.equal(pendingSleep, true);
      assert.deepEqual(calls, ['read', 'cancel', 'read', 'read']);
      assert.equal(runtime.now(), before, '原号核零无需等满 250ms');
      assert.equal(f.orders.length, 1);
    } else {
      assert.deepEqual(calls, mode === 'full' ? ['read'] : mode === 'partial' ? ['cancel', 'read'] : ['read', 'cancel', 'read']);
      assert.equal(f.orders.length, 2);
      assert.equal(f.orders[1]!.qty, mode === 'partial' ? '4' : '10');
    }
  }
});

test('CX-POS-REPAIR 并行取价失败仍保留新开首腿首次核仓证据，核仓同时失败不能补造', async t => {
  for (const mode of ['same', 'lost', 'offline']) {
    const { f, runtime, book } = await repricingFixture(t, 0, left, 'B');
    book.update(s => {
      setOwnedSymbol(s, hit, '0');
      setOwnedSymbol(s, x, '0');
      s.job!.startOwned = '0';
    });
    f.positions[hit] = '10';
    f.positions[x] = '0';
    const read = runtime.market.readPair!;
    runtime.market.readPair = async (...args) => {
      if (f.orders.length) throw new Error('取价失败');
      return read(...args);
    };
    f.flags.changeAccount = () => { if (f.orders.length && mode === 'offline') throw new Error('核仓中断'); };
    await executePairBatch(runtime);
    assert.equal(f.orders.length, 1);
    assert.equal(!!book.state.job?.genericRepair?.positions?.b, mode !== 'offline', book.state.job?.message);
    f.flags.changeAccount = () => {};
    f.restart();
    if (mode === 'lost') f.flags.changeAccount = (_account, identities) => { identities[x] = ['', '']; };
    await f.recover();
    assert.equal(f.orders.length, mode === 'same' ? 2 : 1, f.a.book.state.job?.message);
    if (mode !== 'same') assert.equal(f.a.book.state.job?.autoResume, undefined);
  }
});

test('CX-POS-REPAIR 临发丢失持仓身份禁止首轮、自动补差和只减回退且重启不重发', async t => {
  for (const phase of ['initial', 'hedge', 'rollback']) {
    const f = fixture(t);
    f.generic();
    const { runtime, book } = f.a;
    const client = runtime.client;
    let last: Account | undefined;
    runtime.client = guard => {
      const api = client(guard && (() => {
        try { guard(); } catch { throw new OrderRejected('CrossEx 临发校验失效，委托未发送'); }
      })), read = api.account;
      api.account = async (...args) => last = await read(...args);
      return api;
    };
    f.flags.fill = o => f.orders.length === 1 ? '0' : o.qty;
    const drop = async () => { if (f.orders.length) delete last!.positionVersion; };
    if (phase === 'initial') f.flags.beforeSend = drop;
    await executePairBatch(runtime);
    const sent = phase === 'initial' ? 1 : 2;
    if (phase !== 'initial') {
      f.flags.beforeSend = drop;
      await assert.rejects(repairGenericResidual(runtime, () => {}, phase === 'rollback', 3));
    }
    assert.equal(f.orders.length, sent, phase);
    assert.equal(book.state.job?.pending, null);
    assert.equal(book.state.job?.autoResume, undefined);
    assert.match(book.state.job!.message, /持仓身份/);
    assert.equal(book.state.job?.genericRepair?.hedged, '0');
    assert.equal(book.state.job?.genericRepair?.reduced, '0');
    f.restart();
    assert.equal(autoResumeAt(f.a.book.state), null);
    assert.equal(f.orders.length, sent);
  }
});

test('成交后并行核仓和取价，等待两路，过慢补读，账户更新须重核且不能覆盖较低余额', async t => {
  for (const mode of ['normal', 'slow', 'account', 'quote', 'update', 'low', 'changed', 'again'] as const) {
    const { f, runtime, book } = await repricingFixture(t, 0);
    const read = runtime.market.readPair!, advance = runtime.pause;
    let markets = 0, accounts = 0, overlap = false;
    runtime.market.readPair = async (...args) => {
      if (++markets !== 2) return read(...args);
      await new Promise<void>(resolve => setImmediate(resolve));
      overlap = accounts === 2 && f.orders.length === 1;
      if (mode === 'quote') throw new Error('no quotes');
      if (mode === 'slow') await advance(2100);
      if (['update', 'low', 'changed', 'again'].includes(mode)) runtime.link!.notify!('asset', {}, runtime.now());
      return read(...args);
    };
    f.flags.changeAccount = (a, identities) => {
      accounts++;
      if (mode === 'account' && accounts === 2) throw new Error('no account');
      if (mode === 'low' && accounts === 2) a.available = '0';
      if (mode === 'changed' && accounts === 3) identities[hit] = ['991', '1600000000000'];
      if (mode === 'again' && accounts === 3) runtime.link!.notify!('position', {}, runtime.now());
    };
    await executePairBatch(runtime);
    assert.equal(overlap, true, mode);
    assert.equal(markets, mode === 'slow' ? 3 : 2, mode);
    const ok = ['normal', 'slow', 'update'].includes(mode);
    if (mode === 'update') assert.equal(accounts, 4);
    assert.equal(book.state.job!.status, ok ? 'running' : 'review', mode + ' ' + book.state.job!.message);
    assert.equal(f.orders.length, ok ? 2 : 1);
    if (!ok) assert.equal(book.state.job!.genericRepair!.first!.filled, '10');
  }
});

test('对冲行情在途出现外部挂单、逐笔或失联必须重核，无流及 FOK 保持先取价后核仓', async t => {
  for (const mode of ['order', 'usertrades', 'lost', 'silent-loss', 'no-stream', 'fok', 'quote-refresh', 'limited'] as const) {
    const serial = mode === 'no-stream' || mode === 'fok';
    const f = serial ? fixture(t) : (await repricingFixture(t, 0)).f;
    const { runtime, book } = f.a;
    const read = runtime.market.readPair!, advance = runtime.pause;
    if (serial) f.generic();
    if (mode === 'fok') book.update(s => { s.job!.plan.mode = 'fok'; });
    let markets = 0, accounts = 0, changed = false, beforeAccount = -1;
    runtime.market.readPair = async (...args) => {
      const n = ++markets;
      if (n === 1) return read(...args);
      if (mode === 'quote-refresh' && n === 2) {
        await advance(2100);
        return read(...args);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      beforeAccount = accounts;
      changed = true;
      const row = { ...orderFrame(f.orders[0]!), text: 'external', order_id: '993', state: 'OPEN', executed_qty: '0' };
      if (mode === 'limited') runtime.link!.notify!('asset', {}, runtime.now());
      else if (mode === 'order' || mode === 'usertrades') runtime.link!.notify!(mode, row, runtime.now());
      else if (mode === 'lost') runtime.link!.lost!();
      else if (runtime.link) Object.assign(runtime.link.ws, { alive: false });
      return read(...args);
    };
    if (mode === 'limited') {
      const client = runtime.client;
      runtime.client = guard => Object.assign(client(guard), { readBackoff: () => changed ? 1000 : 0 });
    }
    f.flags.changeAccount = a => {
      accounts++;
      if (changed) a.openOrders.push({ ...f.orders[0]!, id: '993', text: 'external', terminal: false,
        status: 'OPEN', filled: '0', average: null });
    };
    await executePairBatch(runtime);
    assert.equal(beforeAccount, mode === 'no-stream' || mode === 'fok' ? 1 : 2, mode);
    assert.equal(f.orders.length, 1, mode);
    assert.equal(book.state.job!.status, 'review', mode);
    assert.equal(accounts, mode === 'limited' || mode === 'quote-refresh' ? beforeAccount : beforeAccount + 1, mode);
    assert.equal(book.state.job!.genericRepair!.first!.filled, '10');
  }
});

test('无流、FOK 或失联时，慢行情补读之后再核仓，外单、旧低余额和限频均能否决', async t => {
  for (const mode of ['no-stream', 'fok', 'lost', 'slow-recheck', 'clean', 'low', 'limited'] as const) {
    const loseStream = mode === 'lost' || mode === 'slow-recheck';
    const f = loseStream ? (await repricingFixture(t, 0)).f : fixture(t);
    const { runtime, book } = f.a;
    if (!loseStream) f.generic();
    if (mode === 'fok') book.update(s => { s.job!.plan.mode = 'fok'; });
    const read = runtime.market.readPair!, advance = runtime.pause;
    let markets = 0, accounts = 0, refreshed = false;
    runtime.market.readPair = async (...args) => {
      if (++markets === 2) {
        if (loseStream) runtime.link!.lost!();
        if (mode !== 'slow-recheck') await advance(2100);
      } else if (markets === 3) {
        refreshed = true;
      }
      return read(...args);
    };
    if (mode === 'limited') {
      const client = runtime.client;
      runtime.client = guard => Object.assign(client(guard), { readBackoff: () => refreshed ? 1000 : 0 });
    }
    f.flags.changeAccount = a => {
      accounts++;
      if (mode === 'low' && accounts === 2) a.available = '0';
      if (mode === 'slow-recheck' && accounts === 3) void advance(2100);
      if (refreshed && (loseStream || mode === 'no-stream' || mode === 'fok')) {
        a.openOrders.push({ ...f.orders[0]!, id: '993', text: 'external', terminal: false,
          status: 'OPEN', filled: '0', average: null });
      }
    };
    await executePairBatch(runtime);
    assert.equal(markets, 3, mode);
    assert.equal(f.orders.length, mode === 'clean' ? 2 : 1, mode);
    assert.equal(accounts, mode === 'limited' ? 2 : mode === 'clean' || mode === 'slow-recheck' ? 4 : 3, mode);
    assert.equal(book.state.job!.status, mode === 'clean' ? 'running' : 'review', mode);
    if (mode !== 'clean') assert.equal(book.state.job!.genericRepair!.first!.filled, '10', mode);
  }
});

test('撤单核零推送先到、REST 返回旧活单时仅按原号查证，不用推送放行或覆盖异常', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_001_000 });
  for (const mode of ['late', 'missing', 'wrong', 'regression', 'disconnect'] as const) {
    const setup = await continuousFixture(t, 1);
    const { f, runtime, book } = setup;
    const cancel = runtime.cancelMaker, client = runtime.client;
    let stale: Order, reads = 0;
    runtime.cancelMaker = async (...args) => {
      stale = { ...f.orders[0]! };
      await cancel(...args);
      await runtime.pause(30);
      const final = f.orders[0]!;
      final.at = runtime.now();
      runtime.link!.notify!('order', orderFrame(final), runtime.now());
      if (mode === 'disconnect') runtime.link!.lost!();
    };
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.lookup = async (intent, id, watch) => {
        reads++;
        if (reads === 2) {
          const report = pushedOrder(orderFrame(stale), watch!);
          if (mode === 'wrong') report.text = 'other-order';
          if (mode === 'regression') { report.filled = '2'; report.average = intent.price; }
          return report;
        }
        if (reads > 2 && mode === 'missing') return null;
        return lookup(intent, id, watch);
      };
      return api;
    };
    await executePairBatch(runtime);
    assert.equal(f.orders.length, 1, mode);
    const job = book.state.job!;
    if (mode === 'late') {
      assert.equal(job.status, 'running', job.message);
      assert.equal(reads, 3);
      assert.equal(job.chaseCount, 0);
      assert.equal(setup.cancelled, 1);
    } else {
      assert.equal(job.status, 'review', mode);
      assert.equal(job.pending!.text, f.orders[0]!.text);
      assert.equal(job.nextAt, null);
    }
  }
});

test('同号满成先查遇累计倒挂或畸形响应仍保护撤余，身份冲突不撤，全部保留原号', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_001_000 });
  for (const { mode, during } of ['regressed', 'malformed', 'identity', 'cancel-failed'].flatMap(mode =>
    [true, false].map(during => ({ mode, during })))) {
    const { f, runtime, book } = await continuousFixture(t, 0);
    const client = runtime.client, calls: string[] = [];
    const notify = (o: Order) => runtime.link!.notify!('order', orderFrame(o), runtime.now());
    if (!during) f.flags.onPlace = notify;
    runtime.client = guard => {
      const api = client(guard);
      api.lookup = async (_intent, id, watch) => {
        calls.push('lookup-' + id);
        if (during) notify(f.orders[0]!);
        if (mode === 'identity') watch!.record([{ identityConflict: true, conflict: true }]);
        if (mode !== 'regressed') throw new OrderEvidence();
        return { ...f.orders[0]!, status: 'PARTIALLY_FILLED', terminal: false, at: runtime.now() + 1, filled: '4' };
      };
      return api;
    };
    runtime.cancelMaker = async (_intent, id) => {
      calls.push('cancel-' + id);
      if (mode === 'cancel-failed') throw new Error('offline');
    };
    await executePairBatch(runtime);
    assert.deepEqual(calls, mode === 'identity' ? ['lookup-10'] : ['lookup-10', 'cancel-10'],
      mode + (during ? ' during lookup' : ' before lookup'));
    assert.equal(book.state.job!.status, 'review');
    assert.equal(book.state.job!.pending!.text, f.orders[0]!.text);
    assert.equal(book.state.job!.done, '0');
    assert.equal(f.orders.length, 1);
  }
});

test('活单等待期间持仓和满成同轮先查不撤，重复零成只唤醒一次且不穿透限频', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_001_000 });
  for (const mode of ['filled', 'cancel', 'limited'] as const) {
    const setup = await continuousFixture(t, 0);
    const { f, runtime, book } = setup;
    const client = runtime.client, start = runtime.now(), advance = runtime.pause, checks: number[] = [];
    f.flags.fill = o => mode === 'filled' ? o.qty : '0';
    let frame = false;
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.readBackoff = () => mode === 'limited' && frame ? Math.max(0, start + 450 - runtime.now()) : 0;
      api.lookup = async (...args) => {
        const order = await lookup(...args);
        if (args[0].tif === 'IOC') return order;
        checks.push(runtime.now() - start);
        if (checks.length === 1 || (mode !== 'filled' && checks.length === 2)) {
          return { ...order!, status: 'OPEN', terminal: false, filled: '0', average: null };
        }
        return order;
      };
      return api;
    };
    runtime.pause = async ms => {
      if (frame) return advance(ms);
      frame = true;
      await advance(10);
      if (mode === 'filled') runtime.link!.notify!('position', {}, runtime.now());
      for (let n = 0; n < 4; n++) runtime.link!.notify!('order', orderFrame(f.orders[0]!), runtime.now());
      await new Promise<void>(resolve => setImmediate(resolve));
      if (checks.length === 1) await advance(ms - 10);
    };
    await executePairBatch(runtime);
    assert.deepEqual(checks, mode === 'filled' ? [0, 10] : mode === 'limited' ? [0, 500, 1000] : [0, 10, 510], mode);
    assert.equal(setup.cancelled, 0);
    assert.equal(f.orders.length, mode === 'filled' ? 2 : 1);
    assert.equal(book.state.job!.status, mode === 'filled' ? 'running' : 'paused');
  }
});

test('IOC 满成推送只容忍更早的空活单，更晚的成交倒挂保留原号待核', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_001_000 });
  for (const skew of [-1, 1]) {
    const { f, runtime, book } = await repricingFixture(t, 0);
    const client = runtime.client;
    let checks = 0;
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup;
      api.lookup = async (...args) => {
        const order = await lookup(...args);
        if (args[0].tif !== 'IOC' || ++checks > 1) return order;
        runtime.link!.notify!('order', orderFrame(order!), runtime.now());
        return { ...order!, at: order!.at + skew, status: 'OPEN', terminal: false, filled: '0', average: null };
      };
      return api;
    };
    await executePairBatch(runtime);
    const job = book.state.job!;
    assert.equal(f.orders.length, 2);
    assert.equal(checks, skew < 0 ? 2 : 1);
    assert.equal(job.status, skew < 0 ? 'running' : 'review', job.message);
    assert.equal(job.batches, skew < 0 ? 1 : 0);
    assert.equal(job.pending?.text, skew < 0 ? undefined : f.orders[1]!.text);
  }
});

test('原号核零后同轮自动复核只读一次账户，保留杠杆否决和下一批独立核仓', async t => {
  for (const mode of ['clean', 'leverage', 'revoke'] as const) {
    const { f, runtime, book } = await continuousFixture(t, 1);
    const cancel = runtime.cancelMaker;
    runtime.cancelMaker = async (...args) => { await cancel(...args); f.flags.hidden = true; };
    await executePairBatch(runtime);
    assert.equal(book.state.job!.pending!.text, f.orders[0]!.text);
    f.flags.hidden = false;
    let reads = 0;
    f.flags.changeAccount = a => {
      reads++;
      if (mode === 'leverage') a.leverageBySymbol![hit] = '3';
      if (mode === 'revoke') book.update(s => { delete s.job!.autoResume; });
    };
    await f.recover();
    const job = book.state.job!;
    assert.equal(reads, 1, mode);
    assert.equal(job.status, mode === 'clean' ? 'running' : 'paused', job.message);
    assert.equal(job.chaseCount, 1);
    assert.equal(job.pending, null);
    assert.equal(f.orders.length, 1);
    if (mode === 'clean') {
      assert.equal(job.nextAt, runtime.now() + job.plan.intervalSec * 1000);
      await runtime.pause(job.plan.intervalSec * 1000);
      f.flags.changeAccount = a => { reads++; a.openBlocked = '外部风险'; };
      await executePairBatch(runtime);
      assert.equal(reads, 2);
      assert.equal(f.orders.length, 1);
      assert.equal(book.state.job!.status, 'paused');
    }
  }
});

test('普通 Maker 分批开仓连续核零 24 次后部分成交，只按实际成交对冲一次', async t => {
  const setup = await continuousFixture(t, 24);
  const { f, runtime, book } = setup;
  const until = book.state.job!.validUntil;
  for (let i = 1; i <= 24; i++) {
    await executePairBatch(runtime);
    const j = book.state.job!;
    assert.equal(j.status, 'running', j.message);
    assert.equal(j.nextAt, runtime.now() + 500);
    assert.equal(j.autoResume?.continuousRepriceUntil, until);
    assert.equal(j.validUntil, until);
    assert.equal(j.chaseCount, 0);
    assert.equal(j.pending, null);
    assert.equal(j.genericRepair, undefined);
    assert.equal(j.done, '0');
    assert.equal(j.batches, 0);
    assert.equal(setup.cancelled, i);
    assert.equal(f.orders.length, i);
    assert.equal(f.flags.quota, i);
    await runtime.pause(500);
  }
  f.flags.fill = o => o.tif === 'POC' ? '3' : o.qty;
  await executePairBatch(runtime);
  assert.equal(f.orders.length, 26, book.state.job!.message);
  assert.equal(new Set(f.orders.map(o => o.text)).size, 26);
  assert.deepEqual(f.orders.slice(-2).map(o => [o.tif, o.qty, o.filled]), [['POC', '10', '3'], ['IOC', '3', '3']]);
  assert.equal(book.state.job!.done, '3');
  assert.equal(book.state.job!.batches, 1);
  assert.equal(book.state.job!.status, 'running');
  assert.equal(book.state.job!.nextAt, runtime.now() + 1000);
  assert.deepEqual(f.positions, { [hit]: '19', [x]: '-9', [y]: '-10' });
});

async function closingRepriceFixture(t: TestContext, zeroFills: number, single: boolean, maker: 'A' | 'B' = 'A') {
  const setup = await repricingFixture(t, zeroFills, left, maker);
  setup.f.generic(maker, true);
  setup.book.update(s => {
    const j = s.job!;
    if (single) {
      j.plan.slice = j.plan.qty;
      grantAutoResume(j);
      j.singleCloseRepriceUntil = j.validUntil;
    } else j.autoResume!.continuousRepriceUntil = j.validUntil;
  });
  return setup;
}

test('普通 Maker 单批与分批只减平仓均可连续核零 24 次，部成只对冲实成量且不动共享仓', async t => {
  for (const single of [false, true]) for (const maker of ['A', 'B'] as const) {
    const setup = await closingRepriceFixture(t, 24, single, maker);
    const { f, runtime, book } = setup;
    const until = book.state.job!.validUntil;
    for (let i = 1; i <= 24; i++) {
      await executePairBatch(runtime);
      const j = book.state.job!;
      assert.equal(setup.tracked.gate.at, runtime.now());
      assert.equal(setup.tracked.short.at, runtime.now());
      assert.equal(j.status, 'running', j.message);
      assert.equal(j.chaseCount, 0, j.message);
      assert.equal(j.nextAt, runtime.now() + 500);
      assert.equal(j.validUntil, until);
      assert.equal(j.pending, null);
      assert.equal(j.genericRepair, undefined);
      assert.equal(j.done, '0');
      assert.equal(j.batches, 0);
      assert.equal(setup.cancelled, i);
      assert.equal(f.orders.length, i);
      await runtime.pause(500);
    }
    f.flags.fill = o => o.tif === 'POC' ? '3' : o.qty;
    await executePairBatch(runtime);
    assert.equal(f.orders.length, 26, book.state.job!.message);
    assert.equal(new Set(f.orders.map(o => o.text)).size, 26);
    assert.ok(f.orders.every(o => o.reduceOnly));
    assert.deepEqual(f.orders.slice(-2).map(o => [o.tif, o.qty, o.filled, o.side]), [
      ['POC', single ? '20' : '10', '3', maker === 'A' ? 'SELL' : 'BUY'],
      ['IOC', '3', '3', maker === 'A' ? 'BUY' : 'SELL'],
    ]);
    assert.equal(book.state.job!.done, '3');
    assert.equal(book.state.job!.batches, 1);
    assert.equal(book.state.job!.status, 'running');
    assert.deepEqual(f.positions, { [hit]: '27', [x]: '-17', [y]: '-10' });
    f.flags.fill = o => o.qty;
    await runtime.pause(1000);
    await executePairBatch(runtime);
    assert.equal(f.orders[26]!.qty, single ? '17' : '10');
    assert.equal(book.state.job!.status, single ? 'completed' : 'running');
    if (single) assert.deepEqual(f.positions, { [hit]: '10', [x]: '0', [y]: '-10' });
  }
});

test('共享仓第九张只减核零刚提交就收到同号成交，批尾和实仓复查均不能解除待核', async t => {
  const { f, runtime, book } = await closingRepriceFixture(t, 9, false, 'B');
  const settle = runtime.reads.settle;
  runtime.reads.settle = (text, commit) => settle(text, () => {
    const value = commit();
    if (f.orders.length === 9) {
      const o = f.orders.at(-1)!;
      assert.equal(book.state.job!.pending, null);
      assert.ok(checkLateMakerClosePush(book, { user_id: uid, text, order_id: o.id, symbol: o.symbol, qty: '1' }, true, runtime.now()));
      runtime.stopMaker?.();
    }
    return value;
  });
  for (let i = 0; i < 9; i++) {
    await executePairBatch(runtime);
    await runtime.pause(500);
  }
  assert.equal(book.state.closeReview, f.orders[8]!.text);
  assert.equal(book.state.job!.status, 'review');
  await reconcileGenericPending(runtime);
  assert.equal(book.state.job!.status, 'review');
  assert.equal(book.state.job!.autoResume, undefined);
  assert.equal(book.state.job!.done, '0');
  assert.equal(book.state.job!.nextAt, null);
  assert.equal(f.orders.length, 9);
  assert.deepEqual(f.positions, { [hit]: '30', [x]: '-20', [y]: '-10' });
});

test('先停止再收到旧单迟到成交，新挂单按原号恢复为零也不得解除旧单待核', async t => {
  const { f, runtime, book } = await closingRepriceFixture(t, 2, false);
  await executePairBatch(runtime);
  await runtime.pause(500);
  const first = f.orders[0]!;
  f.flags.onPlace = o => {
    Object.assign(o, { status: 'OPEN', terminal: false });
    book.update(s => { s.job!.stopRequested = true; s.job!.status = 'stopped'; delete s.job!.autoResume; });
    checkLateMakerClosePush(book, { user_id: uid, text: first.text, qty: '1' }, true, runtime.now());
    runtime.stopMaker?.();
    f.flags.hidden = true;
  };
  await executePairBatch(runtime);
  assert.equal(book.state.job!.pending?.text, f.orders[1]!.text);
  f.flags.hidden = false;
  await reconcileGenericPending(runtime);
  assert.equal(book.state.job!.pending, null);
  assert.equal(book.state.job!.status, 'review');
  assert.equal(book.state.closeReview, first.text);
  assert.equal(f.orders.length, 2);
});

test('单批只减平仓的原号明确触价拒单不会按正常撤单重挂或自动恢复', async t => {
  const { f, runtime, book } = await closingRepriceFixture(t, 1, true);
  f.flags.onPlace = o => { Object.assign(o, { status: 'REJECT', makerZero: 'touch' }); };
  await executePairBatch(runtime);
  const j = book.state.job!;
  assert.equal(j.lastOrders[0]!.makerZero, 'touch');
  assert.equal(j.status, 'paused', j.message);
  assert.match(j.message, /REJECT.*暂停/);
  assert.equal(j.nextAt, null);
  assert.equal(j.singleCloseRepriceUntil, undefined);
  assert.equal(j.autoResume, undefined);
  assert.equal(f.orders.length, 1);
});

test('只减平仓持续追价遇未决、撤单不明、失联、暂停、仓位变化或到期不得直接重挂', async t => {
  for (const reason of ['unknown', 'uncertain', 'disconnect', 'pause', 'position', 'expiry'] as const) {
    const { f, runtime, book } = await closingRepriceFixture(t, 1, true);
    const cancel = runtime.cancelMaker!;
    runtime.cancelMaker = async (intent, id) => {
      await cancel(intent, id);
      if (reason === 'unknown') f.flags.hidden = true;
      if (reason === 'uncertain') throw new Error('cancel reply lost');
      if (reason === 'disconnect') runtime.link!.lost!();
      if (reason === 'pause') runtime.stopMaker!();
    };
    await executePairBatch(runtime);
    if (reason === 'position' || reason === 'expiry') {
      assert.equal(book.state.job!.status, 'running');
      if (reason === 'position') f.positions[hit] = '29';
      await runtime.pause(reason === 'expiry' ? 86_400_000 : 500);
      await executePairBatch(runtime);
    }
    const j = book.state.job!;
    assert.equal(j.status, reason === 'unknown' ? 'review' : 'paused', reason + ' ' + j.message);
    assert.equal(j.pending?.text, reason === 'unknown' ? f.orders[0]!.text : undefined);
    assert.equal(j.singleCloseRepriceUntil, undefined);
    assert.equal(j.autoResume, undefined);
    assert.equal(j.nextAt, null);
    assert.equal(j.done, '0');
    assert.equal(f.orders.length, 1);
  }
});

test('持续追价仅豁免完整撤单证据，原号未核、失联、手停及额度或期限变化都不直接重挂', async t => {
  for (const reason of ['unknown', 'uncertain', 'missing-reason', 'disconnect', 'pause', 'stop', 'quota', 'expiry'] as const) {
    const { f, runtime, book } = await continuousFixture(t, 1);
    const cancel = runtime.cancelMaker!;
    runtime.cancelMaker = async (intent, id) => {
      await cancel(intent, id);
      if (reason === 'unknown') f.flags.hidden = true;
      if (reason === 'uncertain') throw new Error('cancel reply lost');
      if (reason === 'missing-reason') delete f.orders[0]!.makerZero;
      if (reason === 'disconnect') runtime.link!.lost!();
      if (reason === 'pause') runtime.stopMaker!();
      if (reason === 'stop') book.update(s => { s.job!.stopRequested = true; delete s.job!.autoResume; });
    };
    await executePairBatch(runtime);
    if (reason === 'quota' || reason === 'expiry') {
      assert.equal(book.state.job!.status, 'running');
      f.flags.blocked = reason === 'quota';
      await runtime.pause(reason === 'expiry' ? 86_400_000 : 500);
      await executePairBatch(runtime);
      assert.match(book.state.job!.message, reason === 'quota' ? /no quota/ : /24 小时/);
    }
    const j = book.state.job!;
    assert.equal(j.status, reason === 'unknown' ? 'review' : reason === 'stop' ? 'stopped' : 'paused', reason);
    assert.equal(j.nextAt, null, reason);
    assert.equal(j.pending?.text, reason === 'unknown' ? f.orders[0]!.text : undefined, reason);
    if (reason === 'uncertain' || reason === 'missing-reason' || reason === 'disconnect') assert.equal(j.chaseCount, 1, reason);
    assert.doesNotMatch(j.message, /连续追价已达上限/, reason);
    assert.equal(f.orders.length, 1, reason);
    assert.equal(j.done, '0', reason);
  }
});

test('持续追价授权只适用本次确认和正常原号撤单，重启保留有效授权及异常追价上限', async t => {
  for (const reason of ['restart', 'stale', 'uncertain', 'missing-receipt', 'disconnect', 'rpi', 'single', 'close', 'old-close', 'uncertain-close'] as const) {
    const { f, runtime, book } = await continuousFixture(t, 1);
    if (reason.endsWith('close')) f.generic('A', true);
    book.update(s => {
      const job = s.job!;
      job.chaseCount = 8;
      job.autoResume!.continuousRepriceUntil = job.validUntil - (reason === 'stale' ? 1 : 0);
      if (reason === 'old-close') delete job.autoResume!.continuousRepriceUntil;
      if (reason === 'rpi') job.plan.mode = 'rpi';
      if (reason === 'single') job.plan.slice = job.plan.qty;
    });
    const cancel = runtime.cancelMaker!;
    runtime.cancelMaker = async (intent, id) => {
      await cancel(intent, id);
      if (reason === 'uncertain' || reason === 'uncertain-close') throw new Error('cancel reply lost');
      if (reason === 'missing-receipt') delete f.orders[0]!.makerZero;
      if (reason === 'disconnect') runtime.link!.lost!();
    };
    if (reason === 'close') {
      const placed = f.flags.onPlace;
      f.flags.onPlace = o => { placed(o); runtime.link!.notify!('position', {}, runtime.now()); };
    }
    await executePairBatch(runtime);
    const eligible = reason === 'restart' || reason === 'close';
    assert.equal(book.state.job!.status, eligible ? 'running' : 'paused', reason + ' ' + book.state.job!.message);
    assert.equal(book.state.job!.chaseCount, eligible ? 0 : 9, reason);
    if (!eligible) {
      assert.equal(book.state.job!.autoResume, undefined, reason);
      assert.equal(autoResumeAt(book.state), null, reason);
    }
    assert.equal(f.orders.length, 1, reason);
    f.restart();
    markRestart(f.a.book, f.a.runtime.now());
    const saved = f.a.book.state.job!;
    assert.equal(saved.autoResume?.continuousRepriceUntil, eligible ? saved.validUntil : undefined, reason);
    assert.equal(autoResumeAt(f.a.book.state) !== null, eligible, reason);
  }
});

test('持续追价中途重启，恢复只按原号核对，不能把缺少收据的撤单当正常追价', async t => {
  const { f, runtime, book } = await continuousFixture(t, 1);
  book.update(s => { s.job!.chaseCount = 8; });
  const cancel = runtime.cancelMaker;
  runtime.cancelMaker = async (intent, id) => {
    await cancel(intent, id);
    f.flags.hidden = true;
  };
  await executePairBatch(runtime);
  assert.equal(book.state.job!.pending?.text, f.orders[0]!.text);
  f.restart();
  markRestart(f.a.book, f.a.runtime.now());
  f.flags.hidden = false;
  await reconcileGenericPending(f.a.runtime);
  const j = f.a.book.state.job!;
  assert.equal(j.pending, null);
  assert.equal(j.status, 'paused');
  assert.equal(j.chaseCount, 9);
  assert.equal(j.autoResume, undefined);
  assert.equal(autoResumeAt(f.a.book.state), null);
  assert.equal(f.orders.length, 1);
  assert.ok(f.lookups.every(text => text === f.orders[0]!.text));
});
