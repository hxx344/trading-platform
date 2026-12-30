import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferPendingHedge } from '../src/crossex/execution.ts';
import { D } from '../src/crossex/guards.ts';
import { advanceKoruFok, applyKoruFill, clearMatchedKoruRepair } from '../src/crossex/koru-settlement.ts';
import { emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';
import { applyMakerTerminalDraft } from '../src/crossex/rpi.ts';
import type { Job, Order } from '../src/crossex/types.ts';

const batch = '12345678-1234-1234-1234-123456789abc', at = 1_800_000_000_000;
const gate: Order = {
  text: 'koru-f-' + batch, id: '81', venue: 'GATE', side: 'BUY', qty: '10',
  price: '11', tif: 'FOK', reduceOnly: false, status: 'FILLED', filled: '10', average: '10', terminal: true, at,
};

function state(mode: Job['plan']['mode']): Ledger {
  return {
    ...emptyEvidence(), owned: flat(), ownedBySymbol: {}, inBatch: true, pendingAt: at,
    binding: { uid: '611', fingerprint: 'test' }, bindingVersion: 'v1', leverage: null, notice: null,
    job: {
      id: 'job', message: '', done: '0', batches: 0, status: 'running', nextAt: null,
      createdAt: at, updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
      plan: {
        mode, action: 'open', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 5,
        spreadBps: '10', slippageBps: '10', capital: '1000', gateLeverage: '5', shortLeverage: '5',
        feeBps: '5', dividend: '0',
      },
    },
  };
}

test('KORU 同批已记 6 股后收到满成 10 股，只增加 4 股。二腿超过余量时两份归属均不动', () => {
  for (const mode of ['maker', 'rpi'] as const) {
    const s = state(mode), job = s.job!;
    const maker: Order = { ...gate, text: (mode === 'maker' ? 'koru-m-' : 'koru-r-') + batch, tif: mode === 'maker' ? 'POC' : 'RPI' };
    job.makerFilled = job.done = '6';
    s.owned.GATE = '6';
    s.owned.BINANCE = '-6';
    s.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '6', BINANCE_FUTURE_KORU_USDT: '-6' };
    job.pending = maker;
    applyMakerTerminalDraft(s, 'pending', maker, at);
    assert.equal(s.owned.GATE, '10');
    assert.equal(s.ownedBySymbol.GATE_FUTURE_KORU_USDT, '10');
    assert.equal(job.done, '6');
    assert.equal(job.batches, 1);
    assert.equal(job.pending, null);
    const hedge: Order = { ...gate, id: '82', text: 'koru-i-' + batch + '-0123456789abcdef',
      venue: 'BINANCE', side: 'SELL', tif: 'IOC', orderType: 'MARKET', price: '', qty: '4', filled: '4' };
    job.ioc = hedge;
    s.iocEvidence = emptyEvidence();
    const before = structuredClone(s);
    assert.throws(() => applyMakerTerminalDraft(s, 'ioc', { ...hedge, qty: '5', filled: '5' }, at), /超出未配对数量/);
    assert.deepEqual(s, before);
    applyMakerTerminalDraft(s, 'ioc', hedge, at);
    assert.equal(s.owned.BINANCE, '-10');
    assert.equal(s.ownedBySymbol.BINANCE_FUTURE_KORU_USDT, '-10');
    assert.equal(job.done, '10');
    assert.equal(job.batches, 1);
    assert.equal(job.ioc, null);
    assert.equal(s.iocEvidence, undefined);
  }
});

test('KORU 双 FOK 回退首腿不推进股数，原批次仅在补齐剩余量后完成', () => {
  const s = state('fok'), job = s.job!;
  applyKoruFill(s, 'GATE', 'BUY', new D(gate.filled));
  advanceKoruFok(job, s.owned, gate, new D(gate.filled), at);
  job.lastOrders = [gate];
  assert.equal(job.pendingHedge?.batchId, batch);
  const saved = job.pendingHedge;
  delete job.pendingHedge;
  job.pendingHedge = inferPendingHedge(s, at);
  assert.deepEqual(job.pendingHedge, saved);
  const reduce: Order = { ...gate, text: 'koru-br-' + batch, side: 'SELL', reduceOnly: true, qty: '3', filled: '3' };
  applyKoruFill(s, 'GATE', reduce.side, new D(reduce.filled));
  advanceKoruFok(job, s.owned, reduce, new D(reduce.filled), at);
  assert.equal(job.pendingHedge?.gateFilled, '7');
  assert.equal(job.done, '0');
  assert.equal(job.batches, 0);
  const balance: Order = { ...gate, text: 'koru-bh-' + batch, venue: 'BINANCE', side: 'SELL', qty: '7', filled: '7' };
  applyKoruFill(s, 'BINANCE', balance.side, new D(balance.filled));
  advanceKoruFok(job, s.owned, balance, new D(balance.filled), at);
  assert.equal(job.pendingHedge, null);
  assert.equal(job.done, '7');
  assert.equal(job.batches, 1);
  assert.deepEqual(s.owned, { GATE: '7', BINANCE: '-7', OKX: '0' });
});

test('KORU 只按预扣原号结算，核零退一次，人工平衡与最小量零头不触发冷却', () => {
  const reduce: Order = { ...gate, text: 'koru-br-' + batch, side: 'SELL', reduceOnly: true };
  for (const kind of ['zero', 'manual', 'dust', 'partial']) {
    const s = state('fok'), job = s.job!;
    job.autoResume = {
      until: job.validUntil, done: '0', attempts: 4, tries: 3, reduces: 2, residual: '10/0', residualAt: at - 3000,
      koruBasis: { action: 'open', pair: 'koru', job: job.id, binding: 'v1', until: job.validUntil,
        text: gate.text, before: '0', done: '0', filled: '10', id: gate.id, gateAt: at },
    };
    if (kind !== 'manual') job.autoResume.koruReduction = {
      batch: gate.text, text: reduce.text, reason: kind === 'dust' ? 'dust' : 'exhausted',
    };
    s.owned.GATE = '10';
    const filled = kind === 'zero' ? '0' : kind === 'partial' ? '3' : '10';
    const order = { ...reduce, filled, status: filled === '10' ? 'FILLED' : 'CANCELLED' };
    applyKoruFill(s, 'GATE', order.side, new D(filled));
    job.lastOrders = [order];
    advanceKoruFok(job, s.owned, order, new D(filled), at);
    assert.equal(job.autoResume?.koruReduction, undefined);
    assert.equal(job.autoResume?.lastReductionAt, kind === 'partial' ? at : undefined);
    if (kind !== 'manual') {
      assert.equal(job.autoResume!.reduces, kind === 'zero' ? 1 : 2);
      assert.equal(job.autoResume!.tries, kind === 'zero' ? 4 : 3);
    }
    if (kind === 'zero') {
      advanceKoruFok(job, s.owned, order, new D(0), at + 1);
    }
    s.inBatch = false;
    clearMatchedKoruRepair(s);
    if (kind === 'manual' || kind === 'zero') {
      assert.equal(job.autoResume, undefined);
      assert.equal(job.status, 'review');
      assert.equal(job.nextAt, null);
      assert.match(job.message, /只减.*预扣.*人工核对/);
      assert.equal(s.owned.GATE, kind === 'zero' ? '10' : '0');
      continue;
    }
    assert.equal(job.status, 'running');
    assert.equal(job.autoResume!.nextAt, undefined);
    assert.equal(job.autoResume!.reduces, 2);
    assert.deepEqual(job.autoResume!.koruBasis!.bookedReduction, {
      batch: gate.text, text: reduce.text, reason: kind === 'dust' ? 'dust' : 'exhausted', at, reduces: 2,
    });
    if (kind === 'partial') {
      assert.equal(s.owned.GATE, '7');
      assert.equal(job.autoResume!.residual, '10/0');
      assert.equal(job.autoResume!.tries, 3);
    } else {
      assert.equal(s.owned.GATE, '0');
      assert.equal(job.autoResume!.residual, undefined);
      assert.equal(job.autoResume!.tries, 0);
    }
  }
});

test('KORU 只减入账后须逐项核对原号、批次、次数与冷却，旧时间不能替代本笔结算', () => {
  const s = state('fok'), job = s.job!;
  const reduce = { ...gate, id: '82', text: 'koru-br-' + batch, side: 'SELL', reduceOnly: true } as const;
  job.autoResume = {
    until: job.validUntil, done: '0', attempts: 4, tries: 3, reduces: 2, residual: '10/0', residualAt: at - 3000,
    koruBasis: { action: 'open', pair: 'koru', job: job.id, binding: 'v1', until: job.validUntil,
      text: gate.text, before: '0', done: '0', filled: '10', id: gate.id, gateAt: at },
    koruReduction: { batch: gate.text, text: reduce.text, reason: 'exhausted' },
  };
  job.lastOrders = [reduce];
  advanceKoruFok(job, s.owned, reduce, new D('10'), at);
  s.inBatch = false;
  for (const fault of ['text', 'batch', 'reduces', 'time', 'missing', 'stale']) {
    const copy = structuredClone(s), auto = copy.job!.autoResume!, booked = auto.koruBasis!.bookedReduction!;
    if (fault === 'text') booked.text += '-old';
    if (fault === 'batch') booked.batch += '-old';
    if (fault === 'reduces') auto.reduces = 1;
    if (fault === 'time') auto.lastReductionAt = at - 30_000;
    if (fault === 'missing') delete auto.lastReductionAt;
    if (fault === 'stale') auto.koruReduction = { text: reduce.text, batch: gate.text, reason: 'dust' };
    clearMatchedKoruRepair(copy, at + 29_999);
    assert.equal(copy.job!.autoResume, undefined, fault);
    assert.equal(copy.job!.status, 'review', fault);
  }
  clearMatchedKoruRepair(s, at);
  assert.equal(job.autoResume!.nextAt, at + 30_000);
});
