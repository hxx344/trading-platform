import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { autoResumeAt, runAutoResume } from '../src/crossex/auto-resume.ts';
import { batchPositions } from '../src/crossex/batch-positions.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { OrderRejected } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import type { Runtime } from '../src/crossex/execution.ts';
import { digest, emptyEvidence, flat, ledgerStore, openLedger, type Ledger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { ownedQtyFor, pairKey } from '../src/crossex/pair.ts';
import { portfolioRisk, unsettled } from '../src/crossex/portfolio-risk.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { Intent, LegSpec, Order, PairConfig } from '../src/crossex/types.ts';

const start = 1_800_000_000_000;
const pair = (asset: string, venue: 'BINANCE' | 'BYBIT' = 'BINANCE'): PairConfig => ({
  id: 'custom', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_' + asset + '_USDT', side: 'LONG' },
  legB: { venue, symbol: venue + '_FUTURE_' + asset + '_USDT', side: 'SHORT' },
});
const eth = pair('ETH'), shared = pair('ETH', 'BYBIT');
function opening(p: PairConfig): Ledger {
  return {
    ...emptyEvidence(), binding: { uid: '456', fingerprint: 'fake' }, bindingVersion: 'version',
    owned: flat(), inBatch: false, pendingAt: null, notice: null, leverage: null, activePair: p,
    job: { id: randomUUID(), status: 'running', message: '', done: '0', batches: 0, nextAt: start, createdAt: start - 5000,
      updatedAt: start, validUntil: start + 86_400_000, pending: null, lastOrders: [],
      plan: { pair: p, mode: 'maker', action: 'open', short: 'BINANCE', qty: '20', slice: '10',
        intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '150000',
        gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' } },
  };
}
function residual(p = eth, maker: 'A' | 'B' = 'A') {
  const state = opening(p), job = state.job!, batch = randomUUID();
  const a = maker === 'A', lead = a ? p.legA : p.legB;
  const first: Order = { venue: lead.venue, symbol: lead.symbol, side: a ? 'BUY' : 'SELL', qty: '10', price: '100',
    reduceOnly: false, orderType: 'LIMIT', tif: 'POC', text: 'cx-m-' + batch, id: '1', terminal: true, at: start - 4000,
    status: 'FILLED', filled: '10', average: '100' };
  job.status = 'review';
  job.plan.makerLeg = maker;
  job.nextAt = null;
  job.done = a ? '10' : '0';
  job.lastOrders = [first];
  job.genericRepair = { batch, binding: state.bindingVersion, until: job.validUntil, pair: pairKey(p),
    beforeA: '0', beforeB: '0', beforeDone: '0', maxA: '10', maxB: '10', first, target: '10',
    hedged: '0', reduced: '0', reductions: 0, priorReductions: 0 };
  job.autoResume = { attempts: 1, done: job.done, until: job.validUntil, generic: true, tries: 3,
    residual: a ? '10/0' : '0/-10', residualAt: start - 4000 };
  state.ownedBySymbol = { [lead.symbol]: a ? '10' : '-10' };
  return state;
}

test('同户共享腿处于残腿退避时拒绝新杠杆和换凭据，旧杠杆仍可核清，拒绝原号不再派发', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-repair-exclusive-'));
  let clock = start, reads = 0;
  const now = () => clock;
  const credentials = { key: 'fixture-key', secret: 'fixture-secret' };
  saveCredentials(dir, credentials);
  const store = ledgerStore(), owner = residual(), peer = opening(shared);
  owner.binding!.fingerprint = digest(JSON.stringify([credentials.key, credentials.secret]));
  owner.job!.autoResume!.nextAt = start + 30_000;
  peer.binding = owner.binding;
  peer.ownedBySymbol = { [shared.legA.symbol]: '10', [shared.legB.symbol]: '-10' };
  Object.assign(peer.job!, { done: '10', status: 'completed', nextAt: null });
  peer.leverage = { requestId: 'prior-lev', requestedAt: start - 130_000,
    venue: shared.legB.venue, symbol: shared.legB.symbol, target: '7' };
  const root = openLedger(dir, () => {}, undefined, now, undefined, store);
  try {
    root.update(s => Object.assign(s, owner), undefined, owner.job!.genericRepair!.first);
    const child = openLedger(dir, () => {}, undefined, now, undefined, store, digest(pairKey(shared)), shared);
    try { child.update(s => Object.assign(s, peer)); } finally { child.close(); }
  } finally { root.close(); }
  const svc = openCrossEx({
    dir, now, holdLocks: async () => ({ release() {} }), pause: async ms => { clock += ms; },
    assertWriter() {}, market: { read: async () => assert.fail() },
    clientFactory: () => ({
      account: async () => {
        reads++;
        return { uid: '456', at: clock, equity: '10000', available: '9000', initialMargin: '10',
          positions: flat(), positionsBySymbol: { [shared.legA.symbol]: '20', [shared.legB.symbol]: '-10' },
          openOrders: [], risks: {}, openBlocked: null, leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
          leverageBySymbol: { [shared.legA.symbol]: '5', [shared.legB.symbol]: '5' } };
      },
      place: async () => assert.fail(), lookup: async () => assert.fail(),
      history: async () => ({ orders: [], trades: [] }), proveMissing: async () => assert.fail(), setLeverage: async () => assert.fail(),
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  const uid = '456', portfolioKey = pairKey(shared);
  const old = svc.readonlyStateForPair(portfolioKey)!;
  const lev = { confirm: true, requestId: 'new-lev', portfolioKey, uid, venue: 'BYBIT',
    symbol: shared.legB.symbol, expectedLeverage: '5', leverage: '6' };
  const setup = { confirm: true, requestId: 'rotate', bindingVersion: old.bindingVersion, credentials };
  for (const [op, body] of [['leverage', lev], ['setup', setup]] as const) {
    await assert.rejects(svc.command(op, body, 'client'), /处理残腿/);
    assert.equal(svc.status(op, body.requestId, 'client').state, 'rejected');
  }
  assert.equal(reads, 0);
  await svc.command('settle-leverage', { requestId: randomUUID(), confirm: true, uid, portfolioKey,
    revision: old.revision, pendingRequestId: 'prior-lev', observed: '5' }, 'client');
  assert.equal(reads, 2);
  assert.equal(svc.readonlyStateForPair(portfolioKey)!.pendingLeverage, null);
  assert.ok(svc.readonlyStateForPair(pairKey(eth))?.job?.autoResume?.generic);
  const held = svc.readonlyState();
  await svc.command('portfolio', { requestId: randomUUID(), confirm: true, action: 'halt',
    bindingVersion: held.bindingVersion, version: held.portfolio!.version }, 'client');
  assert.equal(svc.readonlyStateForPair(pairKey(eth))?.job?.autoResume, undefined);
  await assert.rejects(svc.command('leverage', lev, 'client'), /处理残腿/);
  await assert.rejects(svc.command('setup', setup, 'client'), /处理残腿/);
  assert.equal(reads, 2);
});

test('核清原号后共享腿新开仓让出自动修复机会，退避期间也不能插入长挂单', () => {
  for (const delay of [0, 250]) {
    const store = ledgerStore(), risk = portfolioRisk(store, () => start);
    const owner = residual(), peer = opening(shared);
    owner.job!.autoResume!.nextAt = start + delay;
    store.rows.set('primary', { state: owner, revision: 1 });
    store.rows.set('peer', { state: peer, revision: 1 });
    risk.canShare('peer', shared);
    assert.equal(unsettled(owner), false);
    assert.equal(risk.enter('peer', peer), false, '共享腿不能趁自动修复退避抢先挂单');
    assert.equal(risk.enter('independent', opening(pair('BTC'))), true);
    assert.equal(risk.enter('primary', owner), true);
    assert.equal(risk.enter('peer', peer), false);
    assert.equal(risk.enter('peer', peer, true), false, '保护性暂停也要等待当前执行者');
    risk.leave('primary');
    // 已配平后，即使仍在只减后的冷却期，也不再限制另一组。
    owner.ownedBySymbol![eth.legA.symbol] = '0';
    owner.job!.genericRepair!.reduced = '10';
    assert.equal(risk.enter('peer', peer), true);
  }
});

test('两组共享残腿互斥但不互等，已有执行者、核单、ADL 和平仓保留原优先级', () => {
  const store = ledgerStore(), risk = portfolioRisk(store, () => start);
  const owner = residual(), peer = residual(shared);
  store.rows.set('primary', { state: owner, revision: 1 });
  store.rows.set('peer', { state: peer, revision: 1 });
  assert.equal(risk.enter('peer', peer), true);
  assert.equal(risk.enter('primary', owner), false);
  risk.leave('peer');
  assert.equal(risk.enter('primary', owner), true);
  risk.leave('primary');
  const close = opening(shared);
  close.job!.plan.action = 'close';
  const adl = opening(shared);
  adl.adl = { seen: [], incident: { status: 'checking', symbol: shared.legA.symbol, qty: '1', at: start, message: '' } };
  const pending = opening(shared);
  pending.inBatch = true;
  pending.job!.pending = peer.job!.genericRepair!.first!;
  const stopping = opening(shared);
  stopping.job!.stopRequested = true;
  const blocked = opening(shared);
  for (const next of [close, adl, stopping, blocked, pending]) {
    store.blocked.set('peer', () => next === blocked);
    store.rows.set('peer', { state: next, revision: 2 });
    assert.equal(risk.enter('peer', next), true);
    assert.equal(risk.enter('primary', owner), false);
    risk.leave('peer');
  }
  assert.equal(risk.enter('primary', owner), false, '未核清的在途委托优先');
  assert.equal(risk.enter('primary', owner, true), false, '保护性暂停不越过未决委托');
});

test('共享腿残腿退避期间 ADL 写入失败的运行组可落盘暂停，重启不续跑', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-halted-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = () => start;
  const credentials = { key: 'fixture-key', secret: 'fixture-secret' };
  saveCredentials(dir, credentials);
  const store = ledgerStore(), owner = residual(), peer = opening(shared);
  owner.binding!.fingerprint = digest(JSON.stringify([credentials.key, credentials.secret]));
  owner.job!.autoResume!.nextAt = start + 30_000;
  peer.binding = owner.binding;
  peer.ownedBySymbol = { [shared.legA.symbol]: '10', [shared.legB.symbol]: '-10' };
  peer.job!.done = '10';
  peer.job!.autoResume = { attempts: 0, generic: true, until: peer.job!.validUntil };
  const root = openLedger(dir, () => {}, undefined, now, undefined, store);
  try {
    root.update(s => Object.assign(s, owner), undefined, owner.job!.genericRepair!.first);
    const child = openLedger(dir, () => {}, undefined, now, undefined, store, digest(pairKey(shared)), shared);
    try { child.update(s => Object.assign(s, peer)); } finally { child.close(); }
  } finally { root.close(); }

  let failWrite = false, writesFailed = 0, sent = 0;
  const options: ServiceOptions = {
    dir, now, holdLocks: async () => ({ release() {} }),
    assertWriter() {
      if (!failWrite) return;
      failWrite = false;
      writesFailed++;
      throw new Error('模拟 ADL 写入失败');
    },
    market: { read: async () => assert.fail() },
    clientFactory: () => ({
      account: async () => ({ uid: '456', at: start, equity: '10000', available: '9000', initialMargin: '10',
        positions: flat(), positionsBySymbol: { [shared.legA.symbol]: '20', [shared.legB.symbol]: '-10' },
        openOrders: [], risks: {}, openBlocked: null, leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
        leverageBySymbol: { [shared.legA.symbol]: '5', [shared.legB.symbol]: '5' } }),
      adlRank: async () => null,
      adlOrders: async (_from, _to, symbols) => {
        if (!symbols?.includes(shared.legB.symbol)) return [];
        failWrite = true;
        return [{ id: '91', symbol: shared.legB.symbol, side: 'BUY', filled: '1', created: start - 10, at: start }];
      },
      place: async () => { sent++; return '99'; }, lookup: async () => null,
      history: async () => ({ orders: [], trades: [] }), proveMissing: async () => assert.fail(), setLeverage: async () => assert.fail(),
    }),
  };
  let svc = openCrossEx(options);
  const group = () => svc.readonlyStateForPair(pairKey(shared))!;
  try {
    await svc.tick();
    assert.equal(group().job?.status, 'running', group().job?.message);
    await svc.pollAdl();
    assert.equal(writesFailed, 1);
    assert.equal(group().ledgerBlocked, true);
    assert.equal(group().job?.status, 'running');
    await svc.tick();
    const protection = () => ({ blocked: group().ledgerBlocked, status: group().job?.status, authorized: !!group().job?.autoResume });
    const recovered = protection();
    assert.equal(svc.readonlyStateForPair(pairKey(eth))!.job?.autoResume?.nextAt, start + 30_000);
    svc.close();
    svc = openCrossEx(options);
    await svc.tick();
    const paused = { blocked: false, status: 'paused', authorized: false };
    assert.deepEqual([recovered, protection()], [paused, paused]);
    assert.equal(sent, 0);
  } finally { svc.close(); }
});

test('撤权、过期、批次归属不符或已停的残腿不阻塞共享腿新开仓', () => {
  const store = ledgerStore(), risk = portfolioRisk(store, () => start);
  const peer = opening(shared);
  const changes: ((s: Ledger) => void)[] = [
    s => { delete s.job!.autoResume; }, s => { s.job!.stopRequested = true; },
    s => { s.job!.validUntil = s.job!.autoResume!.until = s.job!.genericRepair!.until = start; },
    s => { s.job!.genericRepair!.binding = 'old'; }, s => { s.job!.genericRepair!.pair = pairKey(shared); },
    s => { s.job!.genericRepair!.first!.text = 'cx-m-' + randomUUID(); },
    s => { s.job!.genericRepair!.first!.terminal = false; },
  ];
  for (const change of changes) {
    const owner = residual();
    change(owner);
    store.rows.set('primary', { state: owner, revision: 1 });
    assert.equal(risk.enter('peer', peer), true, String(change));
    risk.leave('peer');
  }
});

const ordinary: Intent = { text: 'cx-m-' + randomUUID(), venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT',
  side: 'BUY', qty: '1', price: '10', orderType: 'LIMIT', tif: 'POC', reduceOnly: false };

async function rollbackReplay(t: TestContext, concurrency: 1 | 3, stale = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-rollback-'));
  let time = start, queued = 0, guards = 0;
  const now = () => time;
  const store = ledgerStore(), risk = portfolioRisk(store, now);
  const book = openLedger(dir, () => {}, undefined, now, undefined, store);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const state = residual(eth, concurrency === 1 ? 'A' : 'B');
  if (concurrency === 1) state.portfolio = { version: 1, saved: [], limits: { concurrency, maxPairUsd: '0', maxTotalUsd: '0' } };
  const positions = { ...state.ownedBySymbol };
  const account = () => withPositionEvidence({ uid: '456', at: time, equity: '10000', available: '9000', initialMargin: '10',
    positions: flat(), positionsBySymbol: { ...positions }, openOrders: [], risks: {}, openBlocked: null,
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' } });
  const repair = state.job!.genericRepair!;
  repair.positions = batchPositions(await account(), state.job!, repair.batch, state.bindingVersion);
  book.update(s => Object.assign(s, state), undefined, repair.first);
  const orders: Order[] = [];
  const quote = (leg: LegSpec): Quote => ({
    venue: leg.venue, symbol: leg.symbol, at: time, mark: '100', markAt: time,
    ask: '100.01', bid: '99.99', asks: [['100.01', '200']], bids: [['99.99', '200']], funding: null,
    nextFunding: null, ruleAt: time, capacityAt: time, capacity: null, capacityError: null, error: null,
    rule: { tick: '0.01', min: '0.1', step: '0.1', minNotional: '5', maxLimit: '1000', maxMarket: '1000',
      defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }] },
  });
  const runtime: Runtime = {
    book, now, reads: privateReads(book, now), pause: async ms => { time += ms; },
    stopping: () => false, cancelMaker: async () => assert.fail(),
    market: { read: async () => ({ gate: quote(eth.legA), short: quote(eth.legB) }) },
    client: guard => ({
      account,
      async place(intent) {
        const waiting = risk.dispatch('primary', intent, () => false);
        if (waiting) {
          queued++;
          time += 6001;
          risk.leave('busy0');
          await waiting;
        }
        risk.guardOrder('primary', book.state, intent);
        if (stale) time += 6001;
        guards++;
        try { guard!(); } catch { throw new OrderRejected('临发复核未通过'); }
        orders.push({ ...intent, id: '2', at: time, terminal: true, status: 'FILLED', filled: intent.qty, average: intent.price });
        positions[intent.symbol!] = '0';
        return '2';
      },
      lookup: async intent => orders.find(o => o.text === intent.text) ?? null,
      history: async () => ({ orders, trades: [] }), proveMissing: async () => assert.fail(), setLeverage: async () => assert.fail(),
    }),
  };
  const busy = Array.from({ length: concurrency }, (_, i) => 'busy' + i);
  for (let i = 0; i < 4 && book.state.job?.autoResume && !orders.length; i++) {
    time = Math.max(time, autoResumeAt(book.state)!);
    for (const id of busy) assert.equal(risk.dispatch(id, ordinary, () => false), undefined);
    assert.equal(risk.enter('primary', book.state), true);
    await runAutoResume({ runtime, lock: async () => {}, checkLock() {}, guardL205() {} });
    risk.leave('primary');
    for (const id of busy) risk.leave(id);
  }
  const job = book.state.job!;
  return { orders, state: book.state, stats: { queued, guards, sent: orders.length,
    reductions: job.genericRepair!.reductions, authorized: !!job.autoResume } };
}

test('并发 1 和默认 3 的发单名额占满时仍即时只减本批残腿', async t => {
  for (const concurrency of [1, 3] as const) {
    const { orders, state, stats } = await rollbackReplay(t, concurrency);
    assert.deepEqual(stats, { queued: 0, guards: 1, sent: 1, reductions: 1, authorized: true });
    assert.match(orders[0].text, /^cx-br-/);
    assert.equal(orders[0].reduceOnly, true);
    assert.equal(orders[0].symbol, (concurrency === 1 ? eth.legA : eth.legB).symbol);
    assert.equal(ownedQtyFor(state, orders[0].symbol!), '0');
    assert.equal(state.job!.autoResume!.reduces, 1);
    assert.equal(state.job!.autoResume!.nextAt, state.job!.autoResume!.lastReductionAt! + 15_000);
  }
});

test('只减已获优先权时临发仍校验时效，连续三次真实失效仍转人工', async t => {
  const { stats, state } = await rollbackReplay(t, 1, true);
  assert.deepEqual(stats, { queued: 0, guards: 3, sent: 0, reductions: 0, authorized: false });
  assert.match(state.job!.message, /连续.*未获受理/);
  assert.equal(ownedQtyFor(state, eth.legA.symbol), '10');
});

test('只减优先权只属于当前执行组已落盘的本批原号，手动、伪造和撤权仍排队', async () => {
  const store = ledgerStore(), risk = portfolioRisk(store, () => start);
  const owner = residual(), job = owner.job!, repair = job.genericRepair!;
  owner.portfolio = { version: 1, saved: [], limits: { concurrency: 1, maxPairUsd: '0', maxTotalUsd: '0' } };
  const intent: Intent = { ...ordinary, symbol: eth.legA.symbol, side: 'SELL', qty: '10', tif: 'IOC',
    text: 'cx-br-' + repair.batch + '-0123456789abcdef', reduceOnly: true };
  owner.inBatch = true;
  owner.pendingAt = start;
  job.pending = intent;
  repair.reductions = 1;
  store.rows.set('primary', { state: owner, revision: 1 });
  assert.equal(risk.enter('primary', owner), true);
  const changes: ((s: Ledger, i: Intent) => void)[] = [
    (s, i) => { s.job!.pending!.text = i.text = 'cx-br-' + repair.batch; },
    (s, i) => { s.job!.pending!.text = i.text = 'cx-br-' + randomUUID() + '-0123456789abcdef'; },
    (s, i) => { i.text = i.text.slice(0, -1) + '1'; }, (s, i) => { i.qty = '5'; }, (s, i) => { i.price = '20'; },
    (s, i) => { s.job!.pending!.side = i.side = 'BUY'; }, (s, i) => { s.job!.pending!.reduceOnly = i.reduceOnly = false; },
    (s, i) => { s.job!.pending!.symbol = i.symbol = eth.legB.symbol; },
    (s, i) => { s.job!.pending!.tif = i.tif = 'FOK'; }, s => { s.job!.pending = null; },
    s => { s.inBatch = false; }, s => { s.job!.genericRepair!.binding = 'old'; }, s => { delete s.job!.autoResume; },
    s => { s.pendingConflict = true; }, s => { s.job!.stopRequested = true; },
  ];
  for (const change of changes) {
    const s = structuredClone(owner), i = structuredClone(intent);
    change(s, i);
    store.rows.set('primary', { state: s, revision: 2 });
    assert.equal(risk.dispatch('busy', ordinary, () => false), undefined);
    const waiting = risk.dispatch('primary', i, () => false);
    assert.ok(waiting, String(change));
    risk.leave('busy');
    await waiting;
    risk.leave('primary');
    assert.equal(risk.enter('primary', owner), true);
  }
  store.rows.set('primary', { state: owner, revision: 3 });
  assert.equal(risk.dispatch('busy', ordinary, () => false), undefined);
  assert.equal(risk.dispatch('primary', { ...intent }, () => false), undefined);
  const waiting = risk.dispatch('other', intent, () => false);
  assert.ok(waiting);
  risk.leave('busy');
  await waiting;
});
