import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyAdlRestart, createAdlMonitor } from '../src/crossex/adl.ts';
import { grantAutoResume, runAutoResume } from '../src/crossex/auto-resume.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import type { Runtime } from '../src/crossex/execution.ts';
import { executePairBatch } from '../src/crossex/generic-exec.ts';
import { D } from '../src/crossex/guards.ts';
import { digest, flat, ledgerStore, openLedger, type Book } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { ownedQtyFor, pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { portfolioClient } from '../src/crossex/portfolio-account.ts';
import { adlPeerOwned, portfolioAdlHistory, registerPortfolioAdl } from '../src/crossex/portfolio-adl.ts';
import type { Account, AdlOrder, CrossExClient, Job, LegSpec, Order, PairConfig } from '../src/crossex/types.ts';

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

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-portfolio-adl-'));
  let time = 1_800_000_000_000, writer = true;
  const now = () => time;
  const assertWriter = () => { if (!writer) throw new Error('lost writer'); };
  const positions: Record<string, string> = { [hit]: '16', [x]: '-6', [y]: '-10' };
  const orders: Order[] = [], events: AdlOrder[] = [], lookups: string[] = [];
  const flags = { hidden: false, blocked: false, stale: false, changeDetail: false, fail: false, invalidStep: false,
    onPlace: (_o: Order) => {}, fill: (o: Order): string => o.qty, quota: 0 };
  const quote = (leg: LegSpec): Quote => ({
    venue: leg.venue, symbol: leg.symbol, at: flags.stale ? time - 6001 : time, mark: '100', markAt: time,
    ask: '100.01', bid: '99.99', asks: [['100.01', '200']], bids: [['99.99', '200']], funding: null,
    nextFunding: null, ruleAt: time, capacityAt: time, capacity: null, capacityError: null, error: null,
    rule: { tick: '0.01', min: '0.1', step: flags.invalidStep && leg.symbol === hit ? '3' : '0.1',
      minNotional: '5', maxLimit: '1000', maxMarket: '1000', defaultLeverage: '5', supportRpi: true,
      tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }] },
  });
  const account = (): Account => ({
    at: time, uid, positions: flat(), positionsBySymbol: { ...positions }, openOrders: [], risks: {},
    initialMargin: '10', equity: '100000', available: '90000', openBlocked: null,
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, leverageBySymbol: { [hit]: '5', [x]: '5', [y]: '5' },
  });
  function connect(init: boolean) {
    const root = ledgerStore();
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
      const readPair = async () => ({ gate: quote(pair.legA), short: quote(pair.legB) });
      const runtime: Runtime = {
        book, reads: privateReads(book), now, market: { read: readPair, readPair },
        pause: async ms => { time += ms; }, stopping: () => false, cancelMaker: async () => { assert.fail(); },
        checkL205BeforeOpen() { flags.quota++; if (flags.blocked) throw new Error('no quota'); },
        client(guard) {
          const raw: CrossExClient = {
            account: async () => account(),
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
            async lookup(intent) { lookups.push(intent.text); return flags.hidden ? null : orders.find(o => o.text === intent.text) ?? null; },
            async history() { return { orders: [], trades: [] }; },
            async proveMissing() { assert.fail('查无不得归档保护单'); }, async setLeverage() { assert.fail(); },
          };
          return portfolioClient(raw, { self: () => book.state, peers: () => [peer.state],
            availableDebit: () => '0', observe() {} });
        },
      };
      const monitor = createAdlMonitor(runtime, () => interrupts.push(id), () => { flags.fail = true; }, () => {});
      return { runtime, monitor, book };
    }
    return { a: engine('primary', a, b), b: engine(secondary, b, a), interrupts,
      close() { b.close(); a.close(); } };
  }
  let session = connect(true);
  t.after(() => { session.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get a() { return session.a; }, get b() { return session.b; }, get interrupts() { return session.interrupts; },
    orders, events, positions, flags, lookups, writer(ok: boolean) { writer = ok; },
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
  await f.b.monitor.poll();
  assert.equal(f.b.monitor.delay(), Infinity);
  assert.equal(f.a.book.state.portfolioAdl!.events.length, 1);
  assert.equal(f.orders.length, 2);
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

test('通用分批 A/B 挂单部分对冲后重启，按原批仅补差额并续跑，平仓只减', async t => {
  for (const maker of ['A', 'B'] as const) for (const close of [false, true]) {
    const f = fixture(t);
    f.generic(maker, close);
    f.flags.fill = o => o.text.startsWith('cx-i-') ? '3' : o.qty;
    await executePairBatch(f.a.runtime);
    assert.equal(f.orders.length, 2, f.a.book.state.job?.message);
    assert.equal(f.a.book.state.job?.genericRepair?.hedged, '3');
    f.restart();
    await f.recover();
    assert.equal(f.orders.length, 3, f.a.book.state.job?.message);
    const o = f.orders[2]!;
    assert.deepEqual([o.symbol, o.qty, o.reduceOnly, o.tif], [maker === 'A' ? x : hit, '7', close, 'FOK']);
    assert.equal(f.a.book.state.job?.done, '10');
    assert.equal(f.a.book.state.job?.batches, 1);
    await f.recover();
    assert.equal(f.a.book.state.job?.status, 'running', f.a.book.state.job?.message);
    assert.equal(f.orders.length, 3);
    assert.equal(f.flags.quota, close ? 0 : 2);
    assert.equal(ownedQtyFor(f.b.book.state, hit), '10');
  }
});

test('通用残腿补齐受额度否决后只减本批实多，回退 A 进度，不改同合约其他组份额', async t => {
  const f = fixture(t);
  f.generic();
  f.flags.fill = o => o.text.startsWith('cx-i-') ? '3' : o.qty;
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
    f.flags.fill = o => o.text.startsWith('cx-i-') ? '3' : o.qty;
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

test('通用 Maker 按当前组合订阅，盘口变化只撤已绑原单，核实零成后重挂并经同一连接发 IOC', async t => {
  const f = fixture(t);
  f.generic();
  const { runtime, book } = f.a;
  const ws = { uid, alive: true, close() {}, request: () => undefined };
  let update: ((venue: 'GATE') => void) | undefined;
  const data = await runtime.market.readPair!(left, true);
  const prices = {
    read: async () => data,
    snapshot: () => ({ gate: { ...data.gate, bid: '99.50' }, short: data.short }),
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
  f.flags.fill = o => f.orders.length === 0 ? '0' : o.qty;
  f.flags.onPlace = o => {
    if (f.orders.length === 1) {
      Object.assign(o, { status: 'OPEN', terminal: false });
      update!('GATE');
    }
  };
  let cancelled = 0;
  runtime.cancelMaker = async (intent, id) => {
    assert.equal(id, f.orders[0]!.id);
    assert.equal(intent.text, f.orders[0]!.text);
    assert.equal(book.evidence.pendingId, id);
    cancelled++;
    Object.assign(f.orders[0]!, { status: 'CANCELLED', terminal: true, makerZero: 'cancel' });
  };
  await executePairBatch(runtime);
  assert.equal(cancelled, 1);
  assert.equal(book.state.job!.chaseCount, 1, book.state.job!.message);
  assert.equal(book.state.job!.pending, null);
  assert.equal(book.state.job!.status, 'running');
  assert.equal(update, undefined);
  await executePairBatch(runtime);
  assert.deepEqual(sent, ['POC', 'POC', 'IOC']);
  assert.notEqual(f.orders[0]!.text, f.orders[1]!.text);
  assert.equal(book.state.job!.done, '10');
  assert.equal(book.state.job!.chaseCount, 0);
  assert.equal(update, undefined);
});
