import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest, emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, pairKey } from '../src/crossex/pair.ts';
import { verifyPortfolioHandoff } from '../src/crossex/portfolio-handoff.ts';
import type { Account, Order } from '../src/crossex/types.ts';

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
