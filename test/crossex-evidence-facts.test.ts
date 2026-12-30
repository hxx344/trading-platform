import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rememberEvidence } from '../src/crossex/evidence.ts';
import { hasSubmissionEvidence, lateEvidence, MAX_ALIASES, partialCancelMatchesTrades, peerVeto, reportVerdict, tradeAmountConflict } from '../src/crossex/evidence-facts.ts';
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

test('CX-AMOUNT-REORDER 无时标均价反证有界去重，超限停核且不覆盖旧进度或授权跨时钟结算', () => {
  const rows = Array.from({ length: MAX_ALIASES }, (_, i) => ({ orderId, filled: String((i + 1) / 1000), orderAvg: '10' }));
  const seen = merge(emptyEvidence(), rows)!;
  assert.equal(Object.keys(seen.pendingAverages!).length, MAX_ALIASES);
  assert.equal(seen.pendingConflict, false);
  assert.equal(seen.pendingOrderUpdate, 0);
  assert.equal(seen.pendingOrderFill, '0');
  assert.equal(seen.pendingOrderAvg, null);
  assert.equal(seen.pendingPartialUnsafe, true);
  assert.equal(merge(seen, rows), undefined);
  const precise = merge(seen, [{ ...rows[0], orderAvg: '10.000000001' }])!;
  assert.equal(precise.pendingAverages![rows[0].filled], '10.000000001');
  assert.equal(seen.pendingAverages![rows[0].filled], '10');
  assert.equal(precise.pendingConflict, false);
  const overflow = merge(precise, [{ orderId, filled: '9', orderAvg: '10' }])!;
  assert.equal(overflow.pendingConflict, true);
  assert.equal(overflow.pendingMakerRecheck, undefined);
  assert.deepEqual(overflow.pendingAverages, precise.pendingAverages);
});

test('CX-AMOUNT-REORDER 旧账本原有最新均价进入反证，缺失均价的后续进度不能覆盖它', () => {
  const old = { ...emptyEvidence(), pendingId: orderId, pendingOrderAvg: '10', pendingOrderFill: '4',
    pendingOrderUpdate: at, pendingFill: '4', pendingUpdate: at, pendingPositive: true, orderEvidence: true };
  const newer = merge(old, [{ orderId, at: at + 1, filled: '6' }])!;
  assert.equal(newer.pendingConflict, false);
  assert.equal(newer.pendingOrderAvg, null);
  const disputed = merge(newer, [{ orderId, filled: '4', orderAvg: '9' }])!;
  assert.equal(disputed.pendingConflict, true);
  assert.equal(disputed.pendingOrderFill, '6');
  assert.equal(disputed.pendingOrderUpdate, at + 1);
});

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

test('通用原号按交易单位核算加权均价，允许微小舍入，低价合约和高精度已报金额仍能识别冲突', () => {
  const trades = [
    { orderId, tradeId: '1', filled: '1', tradePrice: '10', at },
    { orderId, tradeId: '2', filled: '2', tradePrice: '11', at },
  ];
  const order: Order = { ...intent, id: orderId, status: 'CANCELLED', terminal: true,
    filled: '3', average: '10.66666667', executedAmount: '32', at: at + 1 };
  const current = merge(emptyEvidence(), [...trades, ...trades])!;
  assert.equal(reportVerdict(order, intent, current, false), undefined);
  assert.equal(reportVerdict({ ...order, average: '10.66666666' }, intent, current, false), undefined);
  for (const patch of [{ average: '10.66666668' }, { executedAmount: '32.00000000000000000000001' }, { average: null }]) {
    assert.ok(reportVerdict({ ...order, ...patch }, intent, current, false));
  }
  const small = merge(emptyEvidence(), [{ ...trades[0], filled: '3', tradePrice: '0.000000001234567891' }])!;
  const tiny = { ...order, average: '0.0000000012345679', executedAmount: '0.00000000370370367' };
  assert.equal(reportVerdict(tiny, intent, small, false), undefined);
  assert.ok(reportVerdict({ ...tiny, average: '0.000000001' }, intent, small, false));
  assert.ok(reportVerdict({ ...tiny, executedAmount: '0.00000000370370368' }, intent, small, false));
});

test('终态与分笔到达顺序不影响反证，同号补价后才核金额，缺失价格不作全量', () => {
  const trade = { orderId, tradeId: '81', filled: '10', at };
  const terminal = { orderId, filled: '10', orderAvg: '10', at, hedgeTerminal: {
    status: 'FILLED', filled: '10', average: '10', executedAmount: '99',
  } };
  for (const rows of [[trade, terminal], [terminal, trade]]) {
    const incomplete = merge(emptyEvidence(), rows)!;
    assert.equal(incomplete.pendingConflict, false);
    const next = merge(incomplete, [{ ...trade, tradePrice: '10' }])!;
    assert.equal(next.pendingConflict, true);
    assert.equal(next.pendingFill, '10');
    assert.equal(next.pendingIdentityConflict, false);
    assert.equal(next.pendingMakerRecheck, undefined);
    assert.equal(merge(next, [terminal]), undefined);
  }
});

test('CX-AMOUNT-FLOOR 缺价及缺量只核已知金额下限，允许均价与金额各自的合法截断', () => {
  for (const second of [{}, { filled: '1' }]) {
    const trades = { a: { filled: '1', tradePrice: '1.00000000999' }, b: second };
    assert.equal(tradeAmountConflict({ filled: '2', average: '0.5', executedAmount: '1' }, trades), false);
    trades.a.tradePrice = '1.00000001';
    assert.equal(tradeAmountConflict({ filled: '2', average: '0.5', executedAmount: '1' }, trades), true);
    assert.equal(tradeAmountConflict({ filled: '2', average: '0.5' }, trades), false);
    trades.a.tradePrice = '1.00000002';
    assert.equal(tradeAmountConflict({ filled: '2', average: '0.5' }, trades), true);
    trades.a.tradePrice = '0.00000000200000002';
    assert.equal(tradeAmountConflict({ filled: '2', average: '0.000000001' }, trades), false);
    trades.a.tradePrice = '0.0000000020000002';
    assert.equal(tradeAmountConflict({ filled: '2', average: '0.000000001' }, trades), true);
  }
});

test('旧账本的完整逐笔仍约束当前原号，跨组证据只能否决，不认领受理号或升级为跨时钟证明', () => {
  const trade = { orderId, tradeId: '81', filled: '10', tradePrice: '10', verifiedTrade: true, at } as const;
  const order: Order = { ...intent, id: orderId, terminal: true, at, status: 'FILLED', filled: '10', average: '9' };
  const prior = { ...emptyEvidence(), pendingId: orderId, pendingFill: '10', pendingTrades: { 'trade-81': trade } };
  assert.ok(reportVerdict(order, intent, prior, false));
  assert.equal(reportVerdict({ ...order, average: '10' }, intent, prior, false), undefined);
  const known = { ...prior, pendingHedgeTerminal: { status: 'FILLED', filled: '10', average: '10', executedAmount: '99' } };
  assert.ok(reportVerdict({ ...order, average: '10', executedAmount: undefined }, intent, known, false));
  const replayed = merge(known, [{ orderId, at, filled: '10', orderAvg: '10', hedgeTerminal: known.pendingHedgeTerminal }]);
  assert.equal(replayed?.pendingConflict, true);
  const excess = { ...prior, pendingTrades: { ...prior.pendingTrades, 'trade-82': { ...trade, tradeId: '82', filled: '0.00001' } } };
  assert.ok(reportVerdict({ ...order, average: '10' }, intent, excess, false));
  const numeric = { ...prior, pendingHedgeTerminal: { ...known.pendingHedgeTerminal, executedAmount: '100' } };
  assert.equal(reportVerdict({ ...order, average: '10', executedAmount: '100.00' }, intent, numeric, false), undefined);
  const peer = merge(emptyEvidence(), [peerVeto(trade)])!;
  assert.equal(peer.pendingId, null);
  assert.equal(peer.pendingTrades['trade-81'].verifiedTrade, undefined);
  const bound = merge(peer, [{ orderId, at, filled: '10', orderAvg: '9',
    hedgeTerminal: { status: 'FILLED', filled: '10', average: '9' } }])!;
  assert.equal(bound.pendingConflict, true);
  assert.equal(bound.pendingId, orderId);
  assert.equal(bound.pendingFill, '10');
});

test('迟到同号回声重查旧账本已齐逐笔，新增金额、缺项补价和超量都不能洗掉争议', () => {
  const order: Order = { ...intent, id: orderId, terminal: true, at, status: 'FILLED', filled: '10', average: '9' };
  const trade = { orderId, tradeId: '81', filled: '10', at, tradePrice: '10' };
  const veto = { batch, trades: { [intent.text]: { 'trade-81': trade } } };
  assert.equal(lateEvidence(order, trade, undefined, true, undefined, veto), true);
  const matching = { ...order, average: '10' };
  assert.equal(lateEvidence(matching, trade, undefined, true, undefined, veto), false);
  assert.equal(lateEvidence(matching, { hedgeTerminal: { status: 'FILLED', executedAmount: '99' } },
    'FILLED', false, undefined, veto), true);
  assert.equal(lateEvidence(matching, { ...trade, tradeId: '82', filled: '0.00001' }, undefined, true, undefined, veto), true);
  const incomplete = { batch, trades: { [intent.text]: { 'trade-81': { filled: '10' } } } };
  assert.equal(lateEvidence(order, trade, undefined, true, undefined, incomplete), true);
});

test('仅通用批次正成交终态向核单投影状态，零成交、活单与旧 KORU 不从投影认定终态', () => {
  const order: Order = { ...intent, id: orderId, terminal: true, at, status: 'FILLED', filled: '10', average: '9' };
  const rows: Array<{ state?: string }> = [];
  rememberEvidence({ uid: '1001', record() {}, openOrdersDone() {}, capture(data, trade) {
    if (!trade && Array.isArray(data)) rows.push(...data);
  } }, [order, { ...order, status: 'CANCELLED', filled: '0', average: null },
    { ...order, terminal: false, status: 'PARTIALLY_FILLED', filled: '1' },
    { ...order, text: 'koru-m-' + batch }, { ...order, text: 'cx-i-' + batch + '-123456789abcdef0', tif: 'IOC' }]);
  assert.deepEqual(rows.map(row => row.state), ['FILLED', undefined, undefined, undefined, 'FILLED']);
});
