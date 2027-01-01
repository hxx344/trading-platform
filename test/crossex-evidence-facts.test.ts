import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retainFillEvidence } from '../src/crossex/batch-budget.ts';
import { classify } from '../src/crossex/client.ts';
import { rememberEvidence } from '../src/crossex/evidence.ts';
import { hasSubmissionEvidence, lateEvidence, MAX_ALIASES, partialCancelMatchesTrades, peerVeto, reportVerdict, settledReport, tradeAmountConflict } from '../src/crossex/evidence-facts.ts';
import { identifyObservations, mergeObservations } from '../src/crossex/evidence-merge.ts';
import { emptyEvidence, flat, type Ledger, type PendingEvidence } from '../src/crossex/ledger.ts';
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

test('CX-AMOUNT-TERMINAL 均价只绑定显式累计量或满量，活单与撤余末笔不提供累计量证明', () => {
  for (const state of ['PARTIALLY_FILLED', 'CANCELLED', 'FILLED']) for (const qty of [undefined, state === 'FILLED' ? '10' : '6']) {
    const row = { order_id: orderId, text: intent.text, user_id: '42', symbol: intent.symbol, side: intent.side,
      state, executed_qty: qty, last_executed_qty: '4', executed_avg_price: '9', update_time: String(at) };
    const { seen } = classify({ uid: '42', intent, orderId, record() {} }, [{ row, trade: false }]);
    const evidence = merge(emptyEvidence(), seen)!;
    assert.equal(evidence.pendingAverages?.['4'], undefined);
    assert.deepEqual(evidence.pendingAverages, qty || state === 'FILLED' ? { [qty ?? '10']: '9' } : undefined);
    assert.equal(evidence.pendingOrderAvg, qty ? '9' : null);
    if (!qty) {
      assert.equal(evidence.pendingPartialUnsafe, true);
      assert.equal(evidence.pendingPartialAmounts, undefined);
    }
    assert.equal(evidence.pendingConflict, false);
  }
});

test('CX-AMOUNT-TERMINAL 旧满成终态直接核号和结清都保留表外均价，不能授权或改写结算价', () => {
  const order: Order = { ...intent, id: orderId, filled: '10', average: '0.499999995', status: 'FILLED', terminal: true, at };
  for (const filled of [undefined, '10']) for (const price of ['0.4999999949', '0.4999999951']) {
    const ledger: Ledger = {
      ...emptyEvidence(), owned: flat(), ownedBySymbol: {}, inBatch: true, pendingAt: at - 100,
      binding: { uid: '42', fingerprint: 'fixture' }, bindingVersion: 'old', leverage: null, notice: null, job: null,
      pendingId: orderId, pendingFill: '10', pendingPositive: true, orderEvidence: true,
      pendingAverages: { 10: '0.499999995' }, pendingHedgeTerminal: { status: 'FILLED', filled, average: '0.5' },
    };
    const trade = { orderId, tradeId: '1', filled: '10', tradePrice: price, at };
    const withTrades = { ...ledger, pendingTrades: { 'trade-1': trade } };
    const disputed = price === '0.4999999949';
    assert.equal(merge(ledger, [trade])!.pendingConflict, disputed);
    assert.equal(!!reportVerdict(order, intent, withTrades, false), disputed);
    assert.equal(reportVerdict(order, intent, ledger, false), undefined);
    retainFillEvidence(ledger, order, batch);
    const late = lateEvidence(order, trade, undefined, true, undefined, ledger.hedgeVeto);
    assert.equal(late === true, disputed);
    assert.equal(order.average, '0.499999995');
    assert.equal(ledger.pendingOrderAvg, null);
    assert.equal(ledger.pendingUpdate, 0);
    assert.deepEqual(ledger.owned, flat());
  }
});

test('CX-AMOUNT-LEGACY 旧库直接结算也交接可精确还原的中间均价，无时标金额与损坏记录不能补证', () => {
  const terminal: Order = { ...intent, id: orderId, filled: '5', average: '9.8', status: 'CANCELLED', terminal: true, at };
  const ledger: Ledger = {
    ...emptyEvidence(), owned: flat(), ownedBySymbol: {}, inBatch: true, pendingAt: at - 100,
    binding: { uid: '42', fingerprint: 'fixture' }, bindingVersion: 'old', leverage: null, notice: null, job: null,
    pendingId: orderId, pendingFill: '5', pendingUpdate: at, pendingOrderUpdate: at, pendingNonTradeUpdate: at,
    pendingOrderFill: '5', pendingOrderAvg: '9.8', pendingPositive: true, orderEvidence: true,
    pendingPartialAmounts: {
      '1': '10', '2': { amount: '20', firstAt: at, lastAt: at - 1 },
      '3': { amount: '31', firstAt: at - 1, lastAt: at - 1 },
      '4': { amount: '40', firstAt: at - 2, lastAt: at - 1 },
      '5': { amount: '49', firstAt: at, lastAt: at },
    },
  };
  const old = structuredClone(ledger);
  assert.equal(reportVerdict(terminal, intent, ledger, false), undefined);
  assert.equal(partialCancelMatchesTrades(terminal, ledger, at - 100), false);
  retainFillEvidence(ledger, terminal, batch);
  assert.deepEqual(ledger.hedgeVeto?.progressAverages?.[intent.text], { '4': '10' });
  assert.deepEqual({ ...ledger, hedgeVeto: undefined }, { ...old, hedgeVeto: undefined });
  const echo = { orderId, filled: '4', orderAvg: '9.8', at: at - 1 };
  assert.equal(lateEvidence(terminal, echo, 'PARTIALLY_FILLED', false, undefined, ledger.hedgeVeto), true);
  assert.equal(lateEvidence(terminal, { ...echo, orderAvg: '10' }, 'PARTIALLY_FILLED', false, undefined, ledger.hedgeVeto), false);
});

test('CX-AMOUNT-ROUND-CHAIN 无新回报时原号结算和逐笔也逐项核对均价，重复精度不写盘', () => {
  const a = { orderId, filled: '5', orderAvg: '0.5' };
  const b = { ...a, orderAvg: '0.499999995' };
  const order: Order = { ...intent, id: orderId, filled: '5', average: b.orderAvg, status: 'CANCELLED', terminal: true, at };
  for (const rows of [[a, b], [b, a]]) {
    const seen = merge(emptyEvidence(), rows)!;
    assert.equal(seen.pendingConflict, false);
    assert.equal(merge(seen, [...rows, ...rows]), undefined);
    assert.equal(reportVerdict(order, intent, seen, false), undefined);
    assert.deepEqual(reportVerdict({ ...order, average: '0.4999999949' }, intent, seen, false),
      { detail: '同一累计成交量的均价冲突', amountConflict: true });
    for (const price of ['0.4999999949', '0.4999999951']) {
      const trades = merge(seen, [{ orderId, tradeId: '1', filled: '5', tradePrice: price, at }])!;
      const verdict = reportVerdict(order, intent, trades, false);
      assert.equal(!!verdict, price === '0.4999999949');
    }
  }
});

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

test('CX-PEPE-STOP-PENDING 中途明示金额从在途交接到已结，重复幂等，异额不能被第三次回声覆盖', () => {
  const hedge: Intent = { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'BUY',
    text: 'cx-i-' + batch + '-123456789abcdeff', orderType: 'MARKET', tif: 'IOC', price: '', qty: '50000', reduceOnly: false };
  const order: Order = { ...hedge, id: orderId, filled: '50000', average: '0.003895', executedAmount: '194.7962326',
    at, status: 'FILLED', terminal: true };
  const observe = (old: PendingEvidence, executed_amount?: string) => {
    const row = { order_id: orderId, text: hedge.text, user_id: '42', symbol: hedge.symbol, side: hedge.side,
      state: 'PARTIALLY_FILLED', executed_qty: '37674', executed_avg_price: '0.0038959', executed_amount, update_time: String(at) };
    const { seen } = classify({ uid: '42', intent: hedge, orderId, record() {} }, [{ row, trade: false }]);
    return mergeObservations(old, hedge, identifyObservations(old.pendingId, seen), context);
  };
  const value = '146.7741366', first = observe(emptyEvidence(), value)!;
  assert.deepEqual(first.pendingPepeAmounts, { '37674': value });
  assert.equal(observe(first, value), undefined);
  assert.equal(observe(emptyEvidence())!.pendingPepeAmounts, undefined);
  const second = observe(first, '147')!;
  assert.deepEqual(first.pendingPepeAmounts, { '37674': value });
  assert.equal(observe(second, value), undefined);
  for (const pending of [first, second, observe(emptyEvidence(), 'bad')!]) {
    const ledger: Ledger = { ...pending, owned: flat(), ownedBySymbol: {}, inBatch: true, pendingAt: at - 100,
      binding: { uid: '42', fingerprint: 'fixture' }, bindingVersion: 'old', leverage: null, notice: null, job: null };
    retainFillEvidence(ledger, order, batch);
    Object.assign(ledger, emptyEvidence());
    assert.equal(ledger.pendingPepeAmounts, undefined);
    assert.deepEqual(ledger.hedgeVeto?.progressAmounts?.[order.text], { '37674': pending === first ? value : null });
  }
});

test('CX-PEPE-AVG 满成市价对冲只按独立累计金额兼容七位截短，逐笔、终态两序仍否决真实冲突', () => {
  const hedge: Intent = { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'BUY',
    text: 'cx-i-' + batch + '-123456789abcdeff', orderType: 'MARKET', tif: 'IOC', price: '', qty: '50000', reduceOnly: false };
  // 每组是与脱敏委托总量和金额相符的模拟两档成交，不代替交易所逐笔。
  for (const [average, executedAmount, top, nextPrice] of [
    ['0.0038296', '191.4843108', '43108', '0.0038297'],
    ['0.003801', '190.0506346', '6346', '0.0038011'],
    ['0.0038169', '190.8487268', '37268', '0.003817'],
  ] as const) {
    const filled = hedge.qty;
    const order: Order = { ...hedge, id: orderId, status: 'FILLED', terminal: true, filled, average, executedAmount, at };
    const terminal: Observation = { orderId, at, filled, orderAvg: average, hedgeTerminal: { status: 'FILLED', filled, average, executedAmount } };
    const a = { orderId, tradeId: '1', filled: String(50000 - Number(top)), tradePrice: average, at };
    const b = { orderId, tradeId: '2', filled: top, tradePrice: nextPrice, at };
    const append = (old: PendingEvidence, rows: Observation[]) => mergeObservations(old, hedge,
      identifyObservations(old.pendingId, rows), { ...context, genericRepair: true }) ?? old;
    for (const rows of [[terminal, a, b], [a, b, terminal], [b, terminal, a], [a, terminal, a, b]]) {
      const current = rows.reduce((e, row) => append(e, [row]), emptyEvidence());
      assert.equal(current.pendingConflict, false);
      assert.equal(reportVerdict(order, hedge, current, false), undefined);
      assert.equal(append(current, [{ ...a, tradePrice: nextPrice }]).pendingConflict, true);
      assert.equal(append(current, [{ ...b, filled: '1' }]).pendingConflict, true);
      assert.equal(append(current, [{ ...b, orderId: '91' }]).pendingConflict, true);
      assert.equal(append(current, [{ ...b, tradeId: '99' }]).pendingConflict, true);
      assert.equal(append(current, [{ ...terminal, orderAvg: nextPrice,
        hedgeTerminal: { ...terminal.hedgeTerminal!, average: nextPrice } }]).pendingConflict, true);
      assert.ok(reportVerdict(order, hedge, { ...current, pendingConflict: true }, false));
      for (const patch of [{ executedAmount: undefined }, { executedAmount: executedAmount + '01' }, { executedAmount: '0.1' },
        { average: nextPrice }, { venue: 'OKX' }, { symbol: 'BINANCE_FUTURE_OTHER_USDT' }, { text: 'cx-m-' + batch },
        { orderType: 'LIMIT' }, { status: 'CANCELLED' }, { qty: '50001' }, { preciseAverage: nextPrice }, { averageChecks: [nextPrice] }] as const) {
        assert.equal(tradeAmountConflict({ ...order, ...patch }, current.pendingTrades), true, JSON.stringify(patch));
      }
    }
    const short = { ...a, filled: '49999', tradePrice: '0.01' };
    assert.equal(tradeAmountConflict(order, { short }), true);
    assert.equal(tradeAmountConflict({ ...order, average: '0.0038296', executedAmount: '191.48' },
      { regular: { ...a, filled, tradePrice: '0.00382960000001' } }), false, '正常舍入保持原规则');
  }
});

test('CX-PEPE-SIX 六位截短仅认满成市价原号、独立金额和精确逐笔，错价错额及缺证仍拦截', () => {
  const hedge: Intent = { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'BUY',
    text: 'cx-i-' + batch + '-123456789abcdeff', orderType: 'MARKET', tif: 'IOC', price: '', qty: '50000', reduceOnly: false };
  const average = '0.003895', executedAmount = '194.7962326', filled = hedge.qty;
  const order: Order = { ...hedge, id: orderId, status: 'FILLED', terminal: true, at, filled, average, executedAmount };
  const terminal = { orderId, at, filled, orderAvg: average, hedgeTerminal: { status: 'FILLED', filled, average, executedAmount } };
  // 脱敏委托的均价与累计额，逐笔按两档模拟。两档都高于委托的六位均价。
  const a = { orderId, tradeId: '1', filled: '37674', tradePrice: '0.0038959', at };
  const b = { orderId, tradeId: '2', filled: '12326', tradePrice: '0.003896', at };
  const trades = { 'trade-1': a, 'trade-2': b };
  const precise = '0.003895924652';
  const echo = { ...terminal, orderAvg: precise, hedgeTerminal: { ...terminal.hedgeTerminal, average: precise } };
  const append = (e: PendingEvidence, row: Observation) => mergeObservations(e, hedge,
    identifyObservations(e.pendingId, [row]), { ...context, genericRepair: true }) ?? e;
  for (const [first, second] of [[terminal, echo], [echo, terminal]]) {
    const initial = [first, a, b].reduce(append, emptyEvidence());
    const settled = { ...order, average: first.orderAvg };
    assert.equal(tradeAmountConflict(settled, { only: { filled, tradePrice: precise + '0001' } }), true);
    assert.equal(reportVerdict({ ...order, average: second.orderAvg }, hedge, initial, false), undefined);
    assert.equal(append(initial, second).pendingConflict, false);
    assert.equal(lateEvidence(settled, second, 'FILLED', false, undefined, { batch, trades: { [order.text]: trades } }), false);
    for (const incorrect of [{ ...second, orderId: '999' }, { ...second, hedgeTerminal: { ...second.hedgeTerminal,
      executedAmount: undefined } }, { ...second, hedgeTerminal: { ...second.hedgeTerminal, executedAmount: '194.79623261' } }]) {
      assert.equal(append(initial, incorrect).pendingConflict, true);
      assert.equal(lateEvidence(settled, incorrect, 'FILLED', false, undefined, { batch }), true);
    }
  }
  for (const rows of [[a, b, terminal], [terminal, b, a], [a, terminal, b, b]]) {
    const current = rows.reduce((e, row) => mergeObservations(e, hedge, identifyObservations(e.pendingId, [row]),
      { ...context, genericRepair: true }) ?? e, emptyEvidence());
    assert.equal(current.pendingConflict, false);
    assert.equal(reportVerdict(order, hedge, current, false), undefined);
  }
  const veto = { batch, trades: { [order.text]: { 'trade-1': a } } };
  assert.deepEqual(lateEvidence(order, b, undefined, true, undefined, veto), {
    batchId: batch, key: 'trade-2', next: { filled: b.filled, tradePrice: b.tradePrice, at },
  });
  for (const patch of [{ average: '0.003896' }, { average: '0.003894' }, { average: '0.0038958' },
    { average: '0.00389' }, { executedAmount: undefined }, { executedAmount: '194.79623261' },
    { preciseAverage: '0.003895924651' }, { averageChecks: ['0.0038958'] }, { qty: '50001' },
    { orderType: 'LIMIT' }, { tif: 'FOK' }, { status: 'CANCELLED' }, { symbol: 'BINANCE_FUTURE_OTHER_USDT' }] as const) {
    assert.equal(tradeAmountConflict({ ...order, ...patch }, trades), true, JSON.stringify(patch));
  }
  assert.equal(tradeAmountConflict(order, { a, b: { ...b, tradePrice: '0.0038959' } }), true);
  assert.equal(tradeAmountConflict(order, { a: { ...a, filled: '49999', tradePrice: '0.0038961' } }), true);
});

test('CX-PEPE-SOURCE 双精度不能拼接缺项、跨组或无号回报，严格核额贯穿结清前后', () => {
  const hedge: Intent = { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'BUY',
    text: 'cx-i-' + batch + '-123456789abcdeff', orderType: 'MARKET', tif: 'IOC', price: '', qty: '50000', reduceOnly: false };
  const filled = hedge.qty;
  const terminal = (average?: string, executedAmount?: string): Observation => ({
    orderId, at, filled, orderAvg: average, hedgeTerminal: { status: 'FILLED', filled, average, executedAmount },
  });
  const order = (average: string, executedAmount: string): Order =>
    ({ ...hedge, id: orderId, status: 'FILLED', terminal: true, at, filled, average, executedAmount });
  const append = (e: PendingEvidence, row: Observation) => mergeObservations(e, hedge,
    identifyObservations(e.pendingId, [row]), { ...context, genericRepair: true }) ?? e;
  const amount = '194.795', short = '0.003895', exact = '0.0038959';
  const trade = { orderId, tradeId: '11', at, filled, tradePrice: exact };
  const bad = { ...trade, tradePrice: exact + '0000001' };
  const merged = [terminal(short), terminal(undefined, amount), trade].reduce(append, emptyEvidence());
  assert.equal(merged.pendingConflict, true, '拼接的金额不能佐证同精度截短');
  const noAmount = { ...order(short, amount), executedAmount: undefined };
  assert.ok(reportVerdict(noAmount, hedge, [terminal(undefined, amount), trade].reduce(append, emptyEvidence()), false));
  assert.equal(tradeAmountConflict(settledReport(noAmount, { batch, amounts: { [hedge.text]: amount } }), { trade }), true);
  assert.deepEqual(lateEvidence(order(exact, amount), terminal(short, amount), 'FILLED', false, undefined, { batch }),
    { batchId: batch, strictAmount: true });
  // 已出现严格约束，查单后来缺额也不能放宽。该金额仍不能用于证明新的截短均价。
  const checked = [terminal(exact, amount), terminal(short, amount)].reduce(append, emptyEvidence());
  const omitted = { ...order(exact, amount), executedAmount: undefined };
  assert.equal(reportVerdict(omitted, hedge, append(checked, trade), false), undefined);
  assert.ok(reportVerdict(omitted, hedge, { ...checked, pendingTrades: { bad } }, false));
  const retained: Ledger = { ...checked, owned: flat(), ownedBySymbol: {}, inBatch: true, pendingAt: at - 100,
    binding: { uid: '42', fingerprint: 'fixture' }, bindingVersion: 'old', leverage: null, notice: null, job: null };
  retainFillEvidence(retained, omitted, batch);
  assert.equal(retained.hedgeVeto?.strictAmounts?.[hedge.text], true);
  assert.equal(retained.hedgeVeto?.amounts?.[hedge.text], amount);
  assert.equal(lateEvidence(omitted, bad, undefined, true, undefined, retained.hedgeVeto), true);
  assert.equal(lateEvidence(omitted, { ...bad, filled: '25000', tradePrice: '0.0077918' },
    undefined, true, undefined, retained.hedgeVeto), true);
  assert.notEqual(lateEvidence(omitted, trade, undefined, true, undefined, retained.hedgeVeto), true);
  assert.equal(lateEvidence(omitted, terminal(short, amount), 'FILLED', false, undefined, retained.hedgeVeto), true);
  for (const [first, second] of [[short, exact], [exact, short]]) {
    const one = terminal(first, amount), two = terminal(second, amount);
    for (const invalid of [[terminal(first), terminal(undefined, amount)], [terminal(undefined, amount), terminal(first)],
      [peerVeto(one)], [{ ...one, orderId: undefined }]]) {
      const state = [...invalid, trade].reduce(append, emptyEvidence());
      assert.ok(reportVerdict(order(second, amount), hedge, state, false));
      assert.ok(append(state, two).pendingConflict);
    }
    const firstOnly = append(emptyEvidence(), one);
    const both = append(firstOnly, two);
    assert.equal(both.pendingConflict, false);
    assert.equal(reportVerdict(order(second, amount), hedge, append(firstOnly, trade), false), undefined);
    assert.ok(reportVerdict(order(second, amount), hedge, append(firstOnly, bad), false));
    assert.equal(append(both, bad).pendingConflict, true);
    for (const prior of [both, firstOnly]) {
      const s: Ledger = { ...prior, owned: flat(), ownedBySymbol: {}, inBatch: true, pendingAt: at - 100,
        binding: { uid: '42', fingerprint: 'fixture' }, bindingVersion: 'old', leverage: null, notice: null, job: null };
      const final = order(second, amount);
      retainFillEvidence(s, final, batch);
      assert.equal(tradeAmountConflict(settledReport(final, s.hedgeVeto), { bad }), true);
      assert.equal(lateEvidence(final, bad, undefined, true, undefined, s.hedgeVeto), true);
    }
  }
  const precise = '0.003895924652', total = '194.7962326';
  for (const a of [short, precise, '0.0038959247']) {
    for (const b of [short, precise, '0.0038959247'].filter(n => n !== a)) {
      const c = [short, precise, '0.0038959247'].find(n => n !== a && n !== b)!;
      const s = [terminal(a, total), terminal(b, total), terminal(c, total), { ...trade, tradePrice: precise }]
        .reduce(append, emptyEvidence());
      assert.equal(s.pendingConflict, false, [a, b, c].join(','));
      assert.equal(reportVerdict(order(c, total), hedge, s, false), undefined);
    }
  }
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
