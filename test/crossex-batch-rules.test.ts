import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterRepairDelay, hasRepairBudget, recordRollback, rejectBatchIntent, reserveBatchIntent, settleBatchOrder } from '../src/crossex/batch-budget.ts';
import { batchBelongsTo, matchesBatchLead, netProgress, repairExposure } from '../src/crossex/batch-rules.ts';
import { D } from '../src/crossex/guards.ts';
import { autoResumeAt } from '../src/crossex/auto-resume.ts';
import { isPairCleanlyMatched, type GenericRepair } from '../src/crossex/generic-exec.ts';
import { emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';
import { pairKey } from '../src/crossex/pair.ts';
import type { Order, PairConfig } from '../src/crossex/types.ts';

const at = 1_800_000_000_000, until = at + 86_400_000;
const pair: PairConfig = {
  id: 'custom', ratioMode: 'qty', ratio: '2',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
};
const batch = '01234567-89ab-cdef-0123-456789abcdef';
const first: Order = {
  ...pair.legB, side: 'SELL', text: 'cx-r-' + batch, id: 'first', terminal: true, status: 'FILLED',
  qty: '10', filled: '10', price: '100', average: '100', at, tif: 'RPI', reduceOnly: false,
};
const child: Order = {
  ...first, ...pair.legA, side: 'BUY', id: 'child', text: 'cx-i-' + batch + '-0123456789abcdef',
  qty: '5', filled: '2', status: 'CANCELLED', tif: 'IOC',
};

function residual(): Ledger {
  const genericRepair: GenericRepair = {
    batch, first, until, binding: 'v1', pair: pairKey(pair), beforeA: '0', beforeB: '0', beforeDone: '0',
    maxA: '5', maxB: '10', target: '5', hedged: '2', reduced: '0', reductions: 0, priorReductions: 2,
  };
  return {
    ...emptyEvidence(), binding: { uid: '123', fingerprint: 'fixture' }, bindingVersion: 'v1',
    owned: flat(), ownedBySymbol: { [pair.legA.symbol]: '2', [pair.legB.symbol]: '-10' },
    activePair: pair, inBatch: false, pendingAt: null, notice: null, leverage: null,
    job: {
      id: 'job', status: 'review', message: '', done: '2', batches: 1, nextAt: null, createdAt: at,
      updatedAt: at, validUntil: until, pending: null, lastOrders: [child, first], genericRepair,
      plan: { pair, mode: 'rpi', makerLeg: 'B', action: 'open', short: 'BINANCE', qty: '20', slice: '5',
        intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '150000',
        gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
      autoResume: { generic: true, until, done: '2', attempts: 39, residual: '2/-10', residualAt: at },
    },
  };
}

test('原号、缺口与任务累计次数分开退避，旧账本缺少局部次数从零开始', () => {
  const s = residual(), job = s.job!, repair = job.genericRepair!;
  assert.equal(autoResumeAt(s), at);
  repair.residualChecks = 6;
  assert.equal(autoResumeAt(s), at + 4000);
  job.pending = child;
  assert.equal(autoResumeAt(s), at);
  repair.pendingChecks = 6;
  assert.equal(autoResumeAt(s), at + 5000);
  assert.equal(job.autoResume!.attempts, 39);
});

test('配平按持仓方向和配比核实，名义配比还须核清原批次和本单余量', () => {
  const s = residual(), repair = s.job!.genericRepair!;
  assert.equal(isPairCleanlyMatched(s, pair), false);
  s.ownedBySymbol![pair.legB.symbol] = '-4';
  assert.equal(isPairCleanlyMatched(s, pair), true);
  const notional: PairConfig = { ...pair, ratioMode: 'notional' };
  assert.equal(isPairCleanlyMatched(s, notional), false);
  repair.reduced = '6';
  assert.equal(isPairCleanlyMatched(s, notional), false);
  assert.equal(isPairCleanlyMatched(s, notional, { ...child, qty: '2' }), true);
  s.ownedBySymbol![pair.legB.symbol] = '4';
  assert.equal(isPairCleanlyMatched(s, pair), false);
});

test('调度和修复共同核对绑定、到期、首腿方向和原批号，实仓与净进度还须能由成交还原', () => {
  const s = residual(), job = s.job!, repair = job.genericRepair!;
  assert.equal(batchBelongsTo(s, job, repair), true);
  assert.equal(batchBelongsTo(s, job, { ...repair, binding: 'v2' }), false);
  assert.equal(batchBelongsTo(s, job, { ...repair, until: until + 1 }), false);
  assert.equal(matchesBatchLead(job.plan, repair, first, pair.legB), true);
  for (const other of [{ ...first, text: 'cx-m-' + batch }, { ...first, text: first.text + '-late' },
    { ...first, id: '' }, { ...first, side: 'BUY' as const }, { ...first, reduceOnly: true },
    { ...first, symbol: pair.legA.symbol }, { ...first, terminal: false }]) {
    assert.equal(matchesBatchLead(job.plan, repair, other, pair.legB), false);
    assert.equal(repairExposure(s, job, repair, other, pair), undefined);
  }
  assert.equal(repairExposure(s, job, repair, first, pair)?.target?.toFixed(), '5');
  assert.equal(repairExposure(s, job, { ...repair, reduced: '1' }, first, pair), undefined);
  assert.equal(repairExposure(s, { ...job, done: '1' }, repair, first, pair), undefined);
});

test('只减预扣限本原号退款，首轮与旧平仓补差无预扣标记时不能抵扣，分片仍计次', () => {
  const s = residual(), job = s.job!, repair = job.genericRepair!;
  job.plan.action = 'close';
  const closing: Order = { ...child, reduceOnly: true, side: 'SELL', qty: '3', filled: '1' };
  reserveBatchIntent(job, closing, { reduction: true });
  assert.equal(repair.pendingReduction, closing.text);
  rejectBatchIntent(s, { ...closing, text: closing.text.slice(0, -1) + '0' }, at);
  assert.equal(repair.reductions, 1);
  assert.equal(repair.pendingReduction, closing.text);
  rejectBatchIntent(s, closing, at);
  assert.equal(repair.reductions, 0);
  assert.equal(repair.reductionRefusals, 1);
  reserveBatchIntent(job, closing, { reduction: true });
  settleBatchOrder(s, closing, at, new D(closing.filled), false);
  assert.equal(repair.reductions, 0);
  assert.equal(repair.pendingReduction, undefined);
  assert.equal(repair.reductionRefusals, undefined);
  assert.equal(repair.slices, 1);
  repair.reductions = 2;
  settleBatchOrder(s, { ...closing, text: closing.text.slice(0, -1) + '1' }, at, new D('1'), false);
  assert.equal(repair.reductions, 2);
  assert.equal(repair.slices, 2);
  assert.equal(repair.hedged, '4');
  assert.equal(hasRepairBudget({ ...repair, reductionRefusals: 3 }, false, false, 3), false);
  assert.throws(() => hasRepairBudget({ ...repair, slices: 6 }, false, false, 3), /分片次数已达上限/);
});

test('单批首腿保留迟到反证索引，缺少修复上下文或只有手动原号时不能认作自动回退', () => {
  const single = residual();
  delete single.job!.genericRepair;
  settleBatchOrder(single, first, at, new D(first.filled), false);
  assert.deepEqual(single.hedgeVeto, { batch });
  assert.equal(single.job!.genericRepair, undefined);
  const rollback = { ...first, text: 'cx-br-' + batch + '-fedcba9876543210', side: 'BUY' as const, reduceOnly: true };
  assert.equal(settleBatchOrder(single, rollback, at, new D(rollback.filled), false).rollback, false);

  const s = residual(), repair = s.job!.genericRepair!;
  const manual = { ...rollback, text: 'cx-br-' + batch, filled: '0', status: 'CANCELLED' };
  assert.equal(settleBatchOrder(s, manual, at, new D(0), false).rollback, false);
  assert.equal(s.job!.genericRepair, repair);
  assert.equal(repair.reduced, '0');
  const legacy = { ...child, text: 'cx-h-' + batch + '-legacy' };
  assert.equal(settleBatchOrder(s, legacy, at, new D(legacy.filled), false).rollback, false);
  assert.equal(repair.hedged, '4');
});

test('旧回减子单部分成交退预扣，净进度超过起点且配平才清熔断，冷却仍保留', () => {
  const s = residual(), job = s.job!, repair = job.genericRepair!, auto = job.autoResume!;
  repair.reductions = 1;
  const rollback: Order = { ...first, id: 'rollback', text: 'cx-br-' + batch + '-fedcba9876543210',
    side: 'BUY', qty: '6', filled: '4', status: 'CANCELLED', reduceOnly: true, tif: 'IOC' };
  settleBatchOrder(s, rollback, at, new D('4'), false);
  assert.equal(repair.reductions, 0);
  assert.equal(repair.slices, 1);
  assert.equal(repair.reduced, '4');
  s.ownedBySymbol![pair.legB.symbol] = '-6';
  recordRollback(s, pair, rollback, repair, at);
  assert.equal(auto.reduces, 3);
  assert.equal(afterRepairDelay('partial_reduced', auto.reduces), 250);
  s.ownedBySymbol![pair.legB.symbol] = '-4';
  recordRollback(s, pair, rollback, repair, at + 250);
  assert.equal(auto.reduces, 0);
  assert.equal(auto.lastReductionAt, at + 250);
  assert.equal(afterRepairDelay('reduced', auto.reduces), 15_000);
  assert.equal(netProgress(job, child, new D('2'), false), '4');
  assert.equal(netProgress(job, { ...child, text: 'cx-br-manual' }, new D('2'), false), '0');
});
