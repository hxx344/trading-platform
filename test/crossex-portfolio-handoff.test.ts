import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest, emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, pairKey } from '../src/crossex/pair.ts';
import { conflictAccount, verifyPortfolioHandoff } from '../src/crossex/portfolio-handoff.ts';
import { emptyRebalanceState } from '../src/crossex/portfolio-ledger.ts';
import { verifyHandoffConflict, type Runtime } from '../src/crossex/execution.ts';
import { verifyHandoffRebalanceConflict } from '../src/crossex/rebalance.ts';
import type { Account, EvidenceWatch, Order } from '../src/crossex/types.ts';

function group(short: 'BINANCE' | 'OKX'): Ledger {
  const pair = legacyKoruPair(short);
  const lastOrders: Order[] = [pair.legA, pair.legB].map(l => ({
    venue: l.venue, symbol: l.symbol, text: short + '-' + l.venue, id: short + l.symbol,
    side: l.side === 'LONG' ? 'BUY' : 'SELL', reduceOnly: false, price: '5', qty: '1.01',
    filled: '1.01', terminal: true, status: 'FILLED', at: 9500, average: '5',
  }));
  return {
    ...emptyEvidence(), binding: { uid: '123', fingerprint: 'binding' }, bindingVersion: 'current',
    activePair: pair, leverage: null, notice: null, inBatch: false, pendingAt: null,
    owned: { ...flat(), GATE: '1.01', [short]: '-1.01' },
    job: {
      id: short, lastOrders, status: 'completed', nextAt: null, pending: null, message: '', done: '1.01',
      autoResume: { attempts: 0, until: 90000 },
      batches: 1, createdAt: 5000, updatedAt: 10000, validUntil: 90000,
      plan: { pair, action: 'open', mode: 'fok', short, qty: '1.01', slice: '1.01', intervalSec: 10,
        slippageBps: '5', spreadBps: '-50', capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
    },
  };
}

function fixture() {
  const primary = group('BINANCE'), peer = group('OKX');
  const id = digest(pairKey(peer.activePair!));
  const groups = { primary, [id]: peer };
  const a: Account = { uid: '123', at: 20000, equity: '100', available: '100', initialMargin: '0', leverage: flat(),
    openOrders: [], positions: flat(), risks: {}, openBlocked: null };
  const reads: number[] = [];
  const input = {
    states: () => new Map(Object.entries(groups)),
    now: () => a.at,
    account: async () => { reads.push(a.at); return structuredClone(a); },
    pause: async (ms: number) => { a.at += ms; },
  };
  return { a, groups, primary, peer, id, input, reads };
}

function conflicted(rebalance = false) {
  const f = fixture();
  const { primary, peer, a, input } = f;
  for (const s of [primary, peer]) {
    s.owned.GATE = '10';
    s.owned[s.job!.plan.short] = '-10';
    s.job!.done = s.job!.plan.qty = s.job!.plan.slice = '10';
    for (const o of s.job!.lastOrders) o.qty = o.filled = '10';
  }
  const intent = { ...primary.job!.lastOrders[0], text: 'conflict-original' };
  primary.inBatch = true;
  primary.job!.status = 'review';
  if (rebalance) {
    primary.rebalance = emptyRebalanceState();
    primary.rebalance.pending = { intent, pair: primary.activePair!, targetLeg: 'legA', reason: '调仓', sentAt: 10000,
      orderId: '21', filled: '0', updatedAt: 10000, positive: false, conflict: true, reads: 0, baseOwned: '10', action: 'add' };
  } else {
    primary.job!.pending = intent;
    primary.pendingAt = 10000;
    primary.pendingConflict = true;
  }
  a.at = 130000;
  a.positions = { ...peer.owned };
  a.positionVersion = 'retained';
  a.positionsBySymbol = { GATE_FUTURE_KORU_USDT: '10', OKX_FUTURE_KORU_USDT: '-10' };
  const body = { uid: a.uid, revision: 7, pendingText: intent.text };
  const runtime = {
    book: { state: primary, revision: 7, blocked: false },
    now: input.now, pause: (ms: number) => input.pause(ms),
    conflictAccount: async (watch?: EvidenceWatch) => {
      assert.equal(watch?.intent.text, intent.text);
      return conflictAccount(await input.account(), input.states(), 'primary', input.now());
    },
  } as unknown as Runtime;
  const verify = () => (rebalance ? verifyHandoffRebalanceConflict : verifyHandoffConflict)(runtime, body);
  return { ...f, verify, body };
}

test('委托和调仓冲突交接按原号等待 120 秒，双读全户扣除同向另一组 10 股，不改变另一组归属', async () => {
  for (const rebalance of [false, true]) {
    const { primary, peer, a, reads, verify, body } = conflicted(rebalance);
    const retained = structuredClone(peer);
    a.at--;
    await assert.rejects(verify(), /120 秒/);
    a.at++;
    body.pendingText = 'other';
    await assert.rejects(verify(), /原号/);
    body.pendingText = 'conflict-original';
    body.revision--;
    await assert.rejects(verify(), /账户或任务状态/);
    body.revision++;
    const { change } = await verify();
    assert.deepEqual(reads, [130000, 133000]);
    assert.equal(primary.owned.GATE, '10');
    change(primary);
    assert.deepEqual(primary.owned, flat());
    assert.equal(primary.job!.status, 'stopped');
    assert.deepEqual(peer, retained);
    assert.equal(a.positions.GATE, '10');
  }
});

test('冲突交接保留挂单和身份，第二读换仓、数量差异或另一组出现未决时不清除原号', async () => {
  const { a, input, peer } = conflicted();
  a.openOrders = [peer.job!.lastOrders[0]];
  const view = conflictAccount(a, input.states(), 'primary', a.at);
  assert.deepEqual(view.positions, flat());
  assert.equal(view.openOrders, a.openOrders);
  assert.equal(view.at, a.at);
  assert.equal(view.positionVersion, a.positionVersion);
  const single = input.states();
  for (const id of single.keys()) if (id !== 'primary') single.delete(id);
  assert.equal(conflictAccount(a, single, 'primary', a.at), a);
  single.get('primary')!.owned.GATE = '-10';
  assert.throws(() => conflictAccount(a, input.states(), 'primary', a.at), /归属/);
  for (const rebalance of [false, true]) {
    for (const change of [
      (raw: Account) => { raw.positionVersion = 'replaced'; },
      (raw: Account) => { raw.positions.GATE = raw.positionsBySymbol!.GATE_FUTURE_KORU_USDT = '9.999'; },
      (raw: Account) => { raw.openOrders = a.openOrders; },
      (raw: Account) => { raw.uid = 'other'; },
      (_raw: Account, s: Ledger) => { s.job!.status = 'running'; },
      (_raw: Account, s: Ledger) => { s.pendingConflict = true; },
      (_raw: Account, s: Ledger) => { s.job!.lastOrders[0].text = 'conflict-original'; },
      (_raw: Account, s: Ledger) => { s.rebalance = emptyRebalanceState(); s.rebalance.config.enabled = true; },
      (_raw: Account, s: Ledger) => { s.job!.ioc = s.job!.lastOrders[0]; },
    ]) {
      const f = conflicted(rebalance);
      const before = structuredClone(f.primary);
      f.input.pause = async ms => { f.a.at += ms; change(f.a, f.peer); };
      await assert.rejects(f.verify());
      assert.deepEqual(f.primary, before);
    }
  }
});

test('停止纯待补对冲后允许双读交接残腿并清预留，真实未决、未停、无首腿证据和异组待补仍拦截', async () => {
  function residual() {
    const f = fixture();
    const { primary, peer, a } = f;
    primary.owned.BINANCE = '0';
    primary.inBatch = true;
    primary.reservation = { usd: '3', margin: '1', notionalUsd: 3 };
    const job = primary.job!;
    delete job.autoResume;
    job.lastOrders.pop();
    job.status = 'review';
    job.stopRequested = true;
    job.pendingHedge = { batchId: 'partial', gateFilled: '1.01', gateAvgPrice: '5', hedgedQty: '0',
      startedAt: 10000, attempts: 0, consecutiveRejects: 0, manual: true };
    a.positions = { ...peer.owned };
    return f;
  }
  for (const change of [
    (s: Ledger) => { s.job!.pending = s.job!.lastOrders[0]; },
    (s: Ledger) => { s.job!.ioc = s.job!.lastOrders[0]; },
    (s: Ledger) => { s.job!.lastOrders = []; },
    (s: Ledger) => { s.job!.stopRequested = false; },
    (s: Ledger) => { s.job!.pendingHedge!.hedgedQty = '0.1'; },
  ]) {
    const f = residual();
    change(f.primary);
    await assert.rejects(verifyPortfolioHandoff({ ...f.input, target: 'primary' }));
    assert.deepEqual(f.reads, []);
  }
  const { input, groups, primary, peer, id } = residual();
  await assert.rejects(verifyPortfolioHandoff({ ...input, target: id }));
  const apply = await verifyPortfolioHandoff({ ...input, target: 'primary' });
  assert.ok(primary.reservation);
  apply(groups);
  assert.equal(primary.job!.pendingHedge, null);
  assert.equal(primary.inBatch, false);
  assert.equal(primary.reservation, undefined);
  assert.deepEqual(primary.owned, flat());
  assert.equal(peer.owned.GATE, '1.01');
});

test('共享腿人工交接仅释放指定分仓或双读全空后释放整户，保留原单记录', async () => {
  for (const mode of ['primary', 'peer', 'all']) {
    const { a, groups, primary, peer, id, input, reads } = fixture();
    const target = mode === 'all' ? undefined : mode === 'primary' ? 'primary' : id;
    if (target) a.positions = { ...(target === id ? primary : peer).owned };
    const old = structuredClone(groups);
    const apply = await verifyPortfolioHandoff({ ...input, target });
    assert.deepEqual(groups, old);
    assert.deepEqual(reads, [20000, 23000]);
    apply(groups);
    for (const [key, s] of Object.entries(groups)) {
      if (target && key !== target) assert.deepEqual(s, old[key]);
      else {
        assert.deepEqual(s.owned, flat());
        assert.equal(s.job!.status, 'stopped');
        assert.equal(s.job!.autoResume, undefined);
        assert.deepEqual(s.job!.lastOrders, old[key].job!.lastOrders);
      }
    }
  }
});

test('共享腿交接拒绝任一组未决、冲突、换绑定、运行、原单反证和未满十秒', async () => {
  for (const change of [
    (s: Ledger) => { s.pendingConflict = true; },
    (s: Ledger) => { s.inBatch = true; },
    (s: Ledger) => { s.job!.status = 'running'; },
    (s: Ledger) => { s.job!.status = 'paused'; },
    (s: Ledger) => { s.job!.updatedAt++; },
    (s: Ledger) => { s.job!.lastOrders[0].terminal = false; },
    (s: Ledger) => { s.job!.pending = s.job!.lastOrders[0]; },
    (s: Ledger) => { s.leverage = { venue: 'GATE', target: '5', requestedAt: 3000, requestId: 'lev' }; },
    (s: Ledger) => { s.binding!.uid = '124'; },
    (s: Ledger) => { s.bindingVersion = 'next'; },
    (s: Ledger) => { s.owned.GATE = '-1.01'; },
  ]) {
    const { peer, input, reads } = fixture();
    change(peer);
    await assert.rejects(verifyPortfolioHandoff({ ...input, target: 'primary' }));
    assert.deepEqual(reads, []);
  }
});

test('共享腿交接拒绝第二读换仓、挂单、错户、剩余数量不符、投影、读数过近和交接前账本漂移', async () => {
  for (const change of [
    (a: Account) => { a.positionVersion = 'other'; },
    (a: Account) => { a.uid = '321'; },
    (a: Account) => { a.positions.GATE = '1.0100000000000000001'; },
    (a: Account) => { a.positionsBySymbol = { GATE_FUTURE_KORU_USDT: '0' }; },
    (a: Account) => { a.positionsBySymbol = { GATE_FUTURE_BTC_USDT: '1' }; },
    (a: Account) => { a.openOrders = group('OKX').job!.lastOrders; },
    (a: Account) => { a.peerPositionsBySymbol = {}; },
    (a: Account) => { a.at--; },
  ]) {
    const { a, peer, input, primary } = fixture();
    a.positions = { ...peer.owned };
    await assert.rejects(verifyPortfolioHandoff({ ...input, target: 'primary',
      pause: async ms => { await input.pause(ms); change(a); } }));
    assert.equal(primary.owned.GATE, '1.01');
  }
  const { groups, primary, peer, input, a } = fixture();
  const apply = await verifyPortfolioHandoff(input);
  peer.pendingConflict = true;
  assert.throws(() => apply(groups));
  peer.pendingConflict = false;
  a.at += 6000;
  assert.throws(() => apply(groups));
  assert.equal(primary.owned.GATE, '1.01');
});
