import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasSubmissionEvidence, lateEvidence, partialCancelMatchesTrades, peerVeto, reportVerdict } from '../src/crossex/evidence-facts.ts';
import { identifyObservations, mergeObservations } from '../src/crossex/evidence-merge.ts';
import { emptyEvidence, type PendingEvidence } from '../src/crossex/ledger.ts';
import type { Intent, Observation, Order } from '../src/crossex/types.ts';

const at = 1_800_000_000_000, orderId = '71';
const batch = '12345678-1234-1234-1234-123456789abc';
const intent: Intent = {
  text: 'cx-m-' + batch, venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT',
  side: 'BUY', qty: '10', price: '12', tif: 'POC', reduceOnly: false,
};
const context: Parameters<typeof mergeObservations>[3] = {
  slot: 'pending', aliases: [], siblingAliases: [], readDelta: 0, provisional: false,
  checkingConflict: false, genericRepair: false,
};
function merge(old: PendingEvidence, rows: Observation[], options: Partial<typeof context> = {}) {
  return mergeObservations(old, intent, identifyObservations(old.pendingId, rows), { ...context, ...options });
}

test('受理号首次绑定时合并同号候选和并行逐笔，重复回声没有新写入，改量保留旧值并否决', () => {
  const early = { orderId, tradeId: '1', filled: '2', tradePrice: '10', at };
  const concurrent = { orderId, tradeId: '2', filled: '3', tradePrice: '10', at };
  const old = merge(emptyEvidence(), [], { aliases: [early, early, { ...early, orderId: '72' }] })!;
  assert.equal(old.pendingId, null);
  assert.equal(old.pendingAliases?.length, 2);
  const before = structuredClone(old);
  const rows = [{ orderId, filled: '4', orderAvg: '10', at }];
  const merged = merge(old, rows, { siblingAliases: [concurrent, early] })!;
  assert.deepEqual(old, before);
  assert.equal(merged.pendingId, orderId);
  assert.deepEqual(merged.pendingAliases, []);
  assert.equal(merged.pendingFill, '5');
  assert.equal(merged.pendingConflict, false);
  assert.equal(merge(merged, [...rows, early, concurrent]), undefined);
  const higher = merge(merged, [{ orderId, filled: '7', orderAvg: '10', at: at + 1 }])!;
  assert.equal(higher.pendingFill, '7');
  const changed = merge(higher, [{ ...early, filled: '3' }])!;
  assert.equal(changed.pendingConflict, true);
  assert.equal(changed.pendingIdentityConflict, false);
  assert.equal(changed.pendingTrades['trade-1'].filled, '2');
  assert.equal(higher.pendingConflict, false);
});

test('并行多号不能任选其一，同户反证不能认领受理号、提供逐笔证明或授权缩量', () => {
  const ambiguous = merge(emptyEvidence(), [{ orderId, filled: '6' }, { orderId: '72', filled: '2' }])!;
  assert.equal(ambiguous.pendingId, null);
  assert.equal(ambiguous.pendingFill, '0');
  assert.equal(ambiguous.pendingIdentityConflict, true);
  assert.equal(ambiguous.pendingPositive, true);
  assert.ok(hasSubmissionEvidence(ambiguous));
  const veto = peerVeto({ orderId, verifiedTrade: true, routerOutcome: 'busy', tradeId: '1', filled: '3' });
  assert.deepEqual(veto, { vetoId: orderId, tradeId: '1', filled: '3' });
  const seen = merge(emptyEvidence(), [veto], { genericRepair: true })!;
  assert.equal(seen.pendingId, null);
  assert.equal(seen.pendingFill, '3');
  assert.equal(seen.pendingRouterOutcome, undefined);
  assert.equal(merge(seen, [{ orderId: '72' }])?.pendingIdentityConflict, true);
  assert.equal(merge(seen, [{ orderId }])?.pendingConflict, false);
});

test('仅独立挂单回报冲突保留复核来源，其他反证和复核中再冲突均不能恢复该来源', () => {
  const conflict = { conflict: true, makerReportConflict: true };
  const first = merge(emptyEvidence(), [conflict])!;
  assert.deepEqual(first.pendingMakerRecheck, {});
  const rechecked = merge(first, [conflict], { checkingConflict: true })!;
  assert.equal(rechecked.pendingMakerRecheck, undefined);
  assert.equal(rechecked.pendingConflict, true);
  const other = merge(first, [{ conflict: true }])!;
  assert.equal(other.pendingMakerRecheck, undefined);
  assert.equal(merge(other, [conflict, { orderId }])!.pendingMakerRecheck, undefined);
  assert.equal(merge(emptyEvidence(), [conflict], { slot: 'ioc' })!.pendingMakerRecheck, undefined);
});

test('部分撤单时差 1 毫秒还须核实每段量价，迟到新编号、改价或遗漏证明均不能放行', () => {
  const early: Observation = { orderId, tradeId: '1', filled: '1', tradePrice: '9', at, verifiedTrade: true };
  const last: Observation = { orderId, tradeId: '2', filled: '2', tradePrice: '12', at: at + 6, verifiedTrade: true };
  const terminal: Order = {
    ...intent, id: orderId, status: 'CANCELLED', filled: '3', average: '11', terminal: true,
    at: at + 5, executedAmount: '33',
  };
  const current = merge(emptyEvidence(), [
    last, { orderId, filled: '3', orderAvg: '11', at: terminal.at }, early, { orderId, filled: '1', orderAvg: '9', at },
  ])!;
  assert.equal(reportVerdict(terminal, intent, current, false), 'check-cancel');
  assert.ok(partialCancelMatchesTrades(terminal, current, at));
  assert.equal(partialCancelMatchesTrades({ ...terminal, executedAmount: '34' }, current, at), false);
  assert.equal(partialCancelMatchesTrades(terminal, { ...current, pendingReads: 1 }, at), false);
  const crossed = { ...current, pendingTrades: { ...current.pendingTrades, 'trade-1': { ...early, at: last.at } } };
  assert.equal(partialCancelMatchesTrades(terminal, crossed, at), false);
  const veto = { batch, trades: { [intent.text]: { 'trade-2': { filled: '2', tradePrice: '12', at: last.at } } } };
  assert.equal(lateEvidence(terminal, last, undefined, true, undefined, veto), false);
  for (const patch of [{ tradeId: '3' }, { tradePrice: '11' }, { verifiedTrade: undefined }]) {
    assert.equal(lateEvidence(terminal, { ...last, ...patch }, undefined, true, undefined, veto), true);
  }
});
