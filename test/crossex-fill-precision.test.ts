import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify } from '../src/crossex/client.ts';
import {
  lateEvidence, partialCancelMatchesTrades, peerVeto, progressVerdict, reportVerdict, retainProgress,
  settledReport, tradeAmountConflict, truncation,
} from '../src/crossex/evidence-facts.ts';
import { identifyObservations, mergeObservations } from '../src/crossex/evidence-merge.ts';
import { emptyEvidence, type PendingEvidence } from '../src/crossex/ledger.ts';
import type { Intent, Observation, Order } from '../src/crossex/types.ts';

const at = 1_800_000_100_000, batch = '12345678-1234-1234-1234-123456789abc';
const base: Order = {
  venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'BUY', qty: '5', price: '',
  tif: 'IOC', orderType: 'MARKET', text: 'cx-i-' + batch + '-0123456789abcdef', id: '71',
  reduceOnly: true, filled: '5', terminal: true, status: 'FILLED', at, fillTick: '0.0000100',
  average: '3.85494', executedAmount: '19.27474',
};
function push(intent: Intent, state: PendingEvidence, ...rows: Observation[]) {
  return mergeObservations(state, intent, identifyObservations(state.pendingId, rows), {
    slot: 'pending', aliases: [], siblingAliases: [], readDelta: 0, provisional: false,
    checkingConflict: false, genericRepair: true,
  }) ?? state;
}
function terminal({ id: orderId, filled, average, status, executedAmount }: Order): Observation {
  return { orderId, at, filled, orderAvg: average!, orderAmount: executedAmount,
    hedgeTerminal: { filled, status, average: average!, executedAmount } };
}
const first = { orderId: '71', tradeId: '11', at, filled: '4', tradePrice: '3.85495', verifiedTrade: true as const };
const last = { ...first, tradeId: '12', filled: '1', tradePrice: '3.85494' };
const trades = { 'trade-11': first, 'trade-12': last };

test('CX-FILL-SCALE 两组模拟成交在订单、逐笔、精确回声与迟到回报的不同顺序下只核原额', () => {
  for (const [average, executedAmount, x, y, exact] of [
    ['3.85494', '19.27474', '3.85495', '3.85494', '3.854948'],
    ['3.84231', '19.21157', '3.84231', '3.84233', '3.842314'],
    ['3.8423', '19.21154', '3.84231', '3.84230', '3.842308'],
  ]) {
    const order = { ...base, average, executedAmount }, fine = { ...order, average: exact };
    const a = { ...first, tradePrice: x }, b = { ...last, tradePrice: y };
    for (const [one, two] of [[order, fine], [fine, order]]) {
      const o = terminal(one), echo = terminal(two);
      for (const rows of [[a, b, o, echo], [o, a, echo, b], [o, echo, b, a], [b, o, a, a]]) {
        const state = rows.reduce((s, row) => push(order, s, row), emptyEvidence());
        assert.equal(state.pendingConflict, false);
        assert.equal(reportVerdict(two, order, state, false), undefined);
        assert.equal(push(order, state, { ...a, tradePrice: y }).pendingConflict, true);
        assert.equal(push(order, state, { ...a, filled: '3' }).pendingConflict, true);
        assert.equal(push(order, state, { ...a, orderId: '72' }).pendingConflict, true);
      }
      const veto = { batch, trades: { [one.text]: { 'trade-11': a } } };
      assert.notEqual(lateEvidence(one, b, undefined, true, undefined, veto), true);
      assert.equal(lateEvidence(one, { ...b, filled: '2' }, undefined, true, undefined, veto), true);
      assert.equal(lateEvidence(one, { ...b, tradePrice: x }, undefined, true, undefined, veto), true);
    }
  }
});

test('CX-FILL-UNITS 所有交易场所和方向按本合约基础量计价，拒绝错额、错价、错步长及拼接证明', () => {
  for (const venue of ['GATE', 'BINANCE', 'OKX', 'BYBIT', 'HYPERLIQUID', 'ASTER', 'LIGHTER'] as const) {
    for (const side of ['BUY', 'SELL'] as const) for (const reduceOnly of [false, true]) {
      for (const tif of ['IOC', 'FOK', 'POC', 'RPI'] as const) {
        const order = { ...base, venue, symbol: venue + '_FUTURE_TEST_USDT', tif, orderType: undefined,
          price: side === 'BUY' ? '3.86' : '3.84', side, reduceOnly };
        assert.equal(tradeAmountConflict(order, trades), false);
        for (const patch of [{ fillTick: undefined }, { fillTick: '0.000001' }, { fillTick: '0.00002' },
          { executedAmount: undefined }, { executedAmount: '19.274740000001' }, { executedAmount: '19274.74' },
          { average: '3.85493' }, { average: '3.85495' }, { filled: '4' }, { price: side === 'BUY' ? '3.85494' : '3.85495' }]) {
          assert.equal(tradeAmountConflict({ ...order, ...patch }, trades), true, JSON.stringify(patch));
        }
      }
    }
  }
  const noAmount = { ...base, executedAmount: undefined };
  const precise = terminal({ ...base, average: '3.854948' });
  for (const row of [peerVeto(terminal(base)), { ...terminal(base), orderId: undefined }, terminal(noAmount)]) {
    assert.equal(push(base, emptyEvidence(), row, first, last, precise).pendingConflict, true);
  }
  assert.equal(tradeAmountConflict(settledReport(noAmount, { batch, amounts: { [base.text]: base.executedAmount! } }), trades), true);
  assert.equal(tradeAmountConflict({ ...base, filled: '0.005', qty: '0.005', executedAmount: '0.01927474' },
    { x: { ...first, filled: '0.004' }, y: { ...last, filled: '0.001' } }), false);
  assert.equal(truncation({ ...base, fillTick: '1', average: '3', executedAmount: '19' }), 0);
});

test('CX-CLOSE-SOURCE 别组、缺原号或缺时间的分段金额只能否决，不能证明同价分笔可互换', () => {
  const progress = { orderId: base.id, at, filled: '2', orderAvg: '3.85495', orderAmount: '7.7099',
    progressAmount: { partial: true as const, filled: '2', amount: '7.7099' } };
  const parts = [{ ...first, filled: '2' }, { ...first, filled: '2', tradeId: '13' }, last];
  for (const source of [peerVeto(progress), { ...progress, orderId: undefined }, { ...progress, at: undefined }, progress]) {
    const current = push(base, emptyEvidence(), ...parts, source, terminal(base));
    assert.equal(current.pendingPepeAmounts?.['2'], progress.orderAmount);
    assert.equal(current.pendingConflict, source !== progress);
    if (source !== progress) assert.ok(reportVerdict(base, base, current, false, { allowConflict: true }));
  }
});

test('CX-CLOSE-MIXED 本组同值回报单独补来源且幂等，不拼接别组字段或清除旧争议', () => {
  const own = { orderId: base.id, at, filled: '2', orderAvg: '3.85495', orderAmount: '7.7099',
    progressAmount: { partial: true as const, filled: '2', amount: '7.7099' } };
  const peer = peerVeto(own);
  const parts = [{ ...first, filled: '2' }, { ...first, filled: '2', tradeId: '13' }, last];
  for (const rows of [[peer, own], [own, peer]]) {
    const seen = rows.reduce((s, row) => push(base, s, row), emptyEvidence());
    assert.deepEqual(seen.pendingProgressProofs?.['2'], { id: base.id, average: own.orderAvg, amount: own.orderAmount });
    assert.equal(push(base, seen, own), seen);
    assert.equal(push(base, emptyEvidence(), ...rows, ...parts, terminal(base)).pendingConflict, false);
    assert.equal(push(base, seen, ...parts, terminal(base)).pendingConflict, false);
  }
  for (const incomplete of [{ ...peer, orderAvg: undefined }, { ...peer, progressAmount: undefined }]) {
    const seen = push(base, emptyEvidence(), incomplete, own, ...parts, terminal(base));
    assert.equal(seen.pendingConflict, false);
    assert.equal(seen.pendingProgressProofs?.['2']?.id, base.id);
  }
  const prior = push(base, emptyEvidence(), peer);
  for (const row of [peer, { ...own, orderAvg: undefined }, { ...own, progressAmount: undefined },
    { ...own, at: undefined }, { ...own, partialUnsafe: true as const }, { ...own, orderId: '999' }]) {
    assert.equal(push(base, prior, row).pendingProgressProofs?.['2'], undefined);
  }
  const blocked = push(base, prior, ...parts, terminal(base));
  assert.equal(blocked.pendingConflict, true);
  assert.equal(push(base, blocked, own).pendingConflict, true);
  const changed = push(base, prior, { ...own, progressAmount: { ...own.progressAmount, amount: '7.71' } });
  assert.equal(changed.pendingProgressProofs?.['2'], undefined);
  assert.equal(changed.pendingConflict, true);
  const veto = { batch, progressAmounts: { [base.text]: { '2': own.orderAmount } },
    progressAverages: { [base.text]: { '2': own.orderAvg } } };
  const value = lateEvidence(base, own, 'PARTIALLY_FILLED', false, undefined, veto);
  assert.ok(typeof value === 'object' && value.progressProof);
  retainProgress(veto, base, value);
  assert.equal(lateEvidence(base, own, 'PARTIALLY_FILLED', false, undefined, JSON.parse(JSON.stringify(veto))), false);
  assert.equal(lateEvidence(base, { ...own, progressAmount: { ...own.progressAmount, amount: '7.71' } },
    'PARTIALLY_FILLED', false, undefined, veto), true);
});

test('CX-CLOSE-PROGRESS 只减市价全成且有分段原额时只允许同毫秒、同量同价互换', () => {
  const x = { qty: '2', price: '3.85495', at }, y = { qty: '1', price: '3.85494', at };
  const prices = { '2': x.price }, amounts = { '2': '7.7099' };
  const report = { ...base, progressProofs: { '2': { id: base.id, average: x.price, amount: amounts['2'] } } };
  for (const rows of [[x, { ...x }, y], [y, { ...x }, x]]) {
    assert.equal(progressVerdict(report, rows, prices, amounts), undefined);
    assert.equal(progressVerdict(base, rows, prices, amounts), 'missing');
    assert.equal(progressVerdict(report, rows, prices), 'missing');
    assert.equal(progressVerdict({ ...report, progressProofs: { '2': { ...report.progressProofs['2'], amount: '7.70991' } } },
      rows, prices, { '2': '7.70991' }), 'conflict');
    for (const patch of [{ reduceOnly: false }, { status: 'PARTIALLY_FILLED' }, { qty: '6' },
      { id: '72' }, { fillTick: undefined }, { fillTick: '0' }, { fillTick: 'bad' }]) {
      assert.equal(progressVerdict({ ...report, ...patch }, rows, prices, amounts), 'missing');
    }
  }
  const different = { ...x, price: y.price };
  for (const rows of [[x, different, y], [different, y, x], [x, { ...x, qty: '1' }, y, { ...y }]]) {
    assert.equal(progressVerdict(report, rows, prices, amounts), 'missing');
  }
});

test('CX-FILL-PROGRESS 同毫秒分段先证明整笔数量，显式金额和其他精度可否决，歧义保留待核', () => {
  const rows = [{ qty: '3', price: '3.85495', at }, { qty: '1', price: '3.85494', at },
    { qty: '1', price: '3.85495', at: at + 1 }];
  for (const order of [rows, [...rows].reverse()]) {
    assert.equal(progressVerdict(base, order, { '3': '3.85495', '4': '3.85494' }, { '4': '15.41979' }), undefined);
    assert.equal(progressVerdict(base, order, { '4': '3.85495' }), 'conflict');
    assert.equal(progressVerdict(base, order, { '4': '3.85494' }, { '4': '15.41979001' }), 'conflict');
    assert.equal(progressVerdict(base, order, { '4': '3.85494' }, {}, { '4': ['3.854949'] }), 'conflict');
    assert.equal(progressVerdict(base, order, { '2': '3.85495' }), 'missing');
  }
  const progress = { user_id: '42', symbol: base.symbol, text: base.text, order_id: base.id, side: base.side,
    state: 'PARTIALLY_FILLED', executed_qty: '4.00', executed_avg_price: '3.8549500', executed_amount: '15.419800', update_time: String(at) };
  const parse = (row: typeof progress) => classify({ uid: '42', intent: base, orderId: base.id, record() {} }, [{ row, trade: false }]).seen[0];
  const current = push(base, emptyEvidence(), parse(progress), first, last, terminal(base));
  assert.equal(current.pendingConflict, false);
  assert.equal(push(base, current, parse({ ...progress, executed_amount: '15.41981' })).pendingConflict, true);
  const wrong = parse({ ...progress, executed_amount: '15.41982' });
  assert.equal(lateEvidence(base, wrong, 'PARTIALLY_FILLED', false, undefined,
    { batch, trades: { [base.text]: trades } }), true);
});

test('CX-FILL-STRICT 补回终额在两笔之前、之间或之后都精确否决微小错额，重启不借额证明均价', () => {
  const order = { ...base, average: '3.854948', executedAmount: undefined };
  const echo = terminal({ ...order, executedAmount: base.executedAmount });
  for (const changed of [false, true]) {
    const a = { ...first, filled: changed ? '4.0001' : '4' };
    const b = { ...last, filled: changed ? '0.9999' : '1' };
    for (const [x, y] of [[a, b], [b, a]]) for (const rows of [[echo, x, y], [x, echo, y], [x, y, echo]]) {
      let veto: NonNullable<import('../src/crossex/ledger.ts').Ledger['hedgeVeto']> = { batch };
      let conflict = false;
      for (const row of rows) {
        const result = lateEvidence(order, row, row === echo ? 'FILLED' : undefined, row !== echo, undefined, veto);
        if (result === true) { conflict = true; break; }
        if (!result) continue;
        if (result.key) ((veto.trades ??= {})[order.text] ??= {})[result.key] = result.next;
        if (result.executedAmount) (veto.amounts ??= {})[order.text] = result.executedAmount;
        veto = JSON.parse(JSON.stringify(veto));
      }
      assert.equal(conflict, changed);
    }
    const old = { batch, amounts: { [order.text]: base.executedAmount! } };
    const before = push(order, emptyEvidence(), echo);
    delete before.pendingHedgeTerminal!.pepeOrderId;
    before.pendingTrades = { 'trade-11': a, 'trade-12': b };
    assert.equal(!!reportVerdict(order, order, before, false), changed);
    assert.equal(tradeAmountConflict(settledReport(order, old), { a, b }), changed);
    assert.equal(tradeAmountConflict(settledReport({ ...order, average: '3.85494' }, old), { a, b }), true);
  }
});

test('CX-FILL-SEQUENCE 多段金额不能倒退或持平，早晚两序与首次补终额均核全序列', () => {
  const order = { ...base, average: '3.854948', executedAmount: undefined };
  const raw = (filled: string, average: string, executedAmount: string, full = false) => classify({
    uid: '42', intent: order, orderId: order.id, record() {},
  }, [{ trade: false, row: {
    user_id: '42', symbol: order.symbol, text: order.text, order_id: order.id, side: order.side,
    state: full ? 'FILLED' : 'PARTIALLY_FILLED', executed_qty: filled, executed_avg_price: average,
    executed_amount: executedAmount, update_time: String(at - 5 + Number(filled)),
  } }]).seen[0];
  const full = raw('5', order.average, '19.27474', true), three = raw('3', '5', '15');
  const four = raw('4', '5', '20');
  function late(rows: Observation[]) {
    const veto: NonNullable<import('../src/crossex/ledger.ts').Ledger['hedgeVeto']> = { batch };
    for (const row of rows) {
      const verdict = lateEvidence(order, row, row.hedgeTerminal?.status ?? 'PARTIALLY_FILLED', false, undefined, veto);
      if (verdict === true) return true;
      if (verdict) {
        retainProgress(veto, order, verdict);
        if (verdict.executedAmount !== undefined) (veto.amounts ??= {})[order.text] = verdict.executedAmount;
      }
    }
    return false;
  }
  for (const [a, b] of [[three, raw('4', '3', '12')], [three, raw('4', '3.75', '15')], [four, full]]) {
    for (const rows of [[a, b], [b, a]]) {
      assert.equal(late(rows), true);
      assert.equal(push(order, emptyEvidence(), ...rows).pendingConflict, true);
    }
  }
  assert.equal(late([raw('5', order.average, '10000', true)]), true);
  const good = raw('4', '4', '16');
  for (const rows of [[full, good, three], [three, full, good], [good, three, full]]) {
    assert.equal(late(rows), false);
    assert.equal(push(order, emptyEvidence(), ...rows).pendingConflict, false);
  }
  const buy = { ...order, orderType: undefined, price: '5' };
  const sell = { ...buy, side: 'SELL' as const, price: '2' };
  for (const [intent, a, b] of [[buy, raw('3', '1', '3'), good], [sell, three, good]] as const) {
    assert.equal(push(intent, emptyEvidence(), a, b).pendingConflict, true);
  }
});

test('CX-FILL-GRID 无累计额的逐笔和跨毫秒撤余也必须逐笔验证价格步长与限价', () => {
  const order = { ...base, qty: '7', average: '3.854948', executedAmount: undefined,
    orderType: undefined, price: '3.86', status: 'CANCELLED' };
  const a = { ...first, tradePrice: '3.854949' }, b = { ...last, tradePrice: '3.854944', at: at + 1 };
  const state = push(order, emptyEvidence(), terminal(order), a, b);
  assert.equal(state.pendingConflict, true);
  assert.equal(partialCancelMatchesTrades(order, { ...state, pendingConflict: false }, at), false);
  assert.equal(tradeAmountConflict(order, trades), false);
  assert.equal(tradeAmountConflict({ ...order, price: '3.85494' }, trades), true);
});

test('CX-FILL-LATE 已结后无逐笔时迟到的部分进度也须核对同一行量价额与终额', () => {
  const segment = (amount: string, average: string): Observation => ({
    orderId: base.id, at: at - 1, filled: '4', orderAvg: average,
    progressAmount: { partial: true, filled: '4', amount },
  });
  for (const row of [segment('10000', '3.85495'), segment('20', '5'), segment('19.27474', '4.818685')]) {
    assert.equal(lateEvidence(base, row, 'PARTIALLY_FILLED', false, undefined, { batch }), true);
    assert.equal(push(base, emptyEvidence(), row, terminal(base)).pendingConflict, true);
  }
  assert.notEqual(lateEvidence(base, segment('15.4198', '3.85495'), 'PARTIALLY_FILLED', false, undefined, { batch }), true);
});

test('CX-FILL-MISSING 同毫秒分段无法唯一归属时保留末笔与进度待核，金额实错仍作反证', () => {
  const a = { ...first, filled: '3' }, b = { ...last }, c = { ...first, tradeId: '13', filled: '1' };
  const partial = { orderId: base.id, at, filled: '1', orderAvg: '3.85495',
    progressAmount: { filled: '1', amount: '3.85495', partial: true as const } };
  const rows = { 'trade-11': a, 'trade-12': b };
  const veto = { batch, trades: { [base.text]: rows }, progressAverages: { [base.text]: { '1': '3.85495' } } };
  const late = lateEvidence(base, c, undefined, true, undefined, veto);
  assert.ok(typeof late === 'object' && late.key === 'trade-13' && late.missingProgress);
  const early = lateEvidence(base, partial, 'PARTIALLY_FILLED', false, undefined,
    { batch, trades: { [base.text]: { ...rows, 'trade-13': c } } });
  assert.ok(typeof early === 'object' && early.progress?.filled === '1' && early.missingProgress);
  assert.equal(lateEvidence(base, { ...c, tradePrice: '3.85496' }, undefined, true, undefined, veto), true);
  assert.equal(push(base, emptyEvidence(), partial, a, b, c, terminal(base)).pendingConflict, true);
});

test('CX-FILL-BOUND 单行累计额与均价、限价或逐笔网格矛盾，缺笔与精确均价先到也要拦截', () => {
  const limit = { ...base, orderType: undefined, price: '3.86' };
  for (const bad of [{ ...limit, executedAmount: '10000' }, { ...limit, price: '3.85494' }]) {
    for (const rows of [[], [first]]) {
      const state = push(bad, emptyEvidence(), ...rows, terminal(bad));
      assert.equal(state.pendingConflict, true);
      assert.ok(reportVerdict(bad, bad, state, false));
    }
  }
  const fine = { ...limit, average: '3.854948' };
  for (const [a, b] of [[fine, limit], [limit, fine]]) {
    const state = push(limit, emptyEvidence(), terminal(a), terminal(b),
      { ...first, tradePrice: '3.854949' }, { ...last, tradePrice: '3.854944' });
    assert.equal(state.pendingConflict, true);
  }
});

test('CX-FILL-PARTIAL 同号同额活单、撤余两种均价正反序与结清后回声不改变累计量', () => {
  const order = { ...base, orderType: undefined, price: '3.86', qty: '7', status: 'CANCELLED' };
  for (const [x, y] of [['3.85494', '3.854948'], ['3.854948', '3.85494']]) {
    const live = { ...order, terminal: false, status: 'PARTIALLY_FILLED', average: x };
    const cancel = { ...order, average: y, at: at + 1 };
    const partial = (average: string): Observation => ({ orderId: order.id, at, filled: '5', orderAvg: average,
      orderAmount: order.executedAmount, progressAmount: { filled: '5', amount: order.executedAmount!, partial: true } });
    const final = { ...terminal(cancel), at: at + 1 };
    const before = push(order, emptyEvidence(), partial(x));
    assert.equal(reportVerdict({ ...live, average: y }, order, before, false), undefined);
    assert.equal(reportVerdict(cancel, order, before, false), undefined);
    for (const rows of [[partial(x), final], [final, partial(x)], [partial(x), partial(y), final]]) {
      const state = rows.reduce((s, row) => push(order, s, row), push(order, emptyEvidence(), first, last));
      assert.equal(state.pendingConflict, false);
      assert.equal(reportVerdict(cancel, order, state, false), undefined);
    }
    const veto = { batch, trades: { [order.text]: trades } };
    assert.notEqual(lateEvidence(cancel, partial(x), live.status, false, undefined, veto), true);
    for (const bad of [peerVeto(partial(x)), { ...partial(x), at: at + 2 },
      { ...partial(x), progressAmount: undefined }, { ...partial(x), orderAvg: '3.85493' }]) {
      assert.equal(lateEvidence(cancel, bad, live.status, false, undefined, veto), true);
    }
    assert.equal(push(order, before, { ...final, orderAmount: undefined,
      hedgeTerminal: { ...final.hedgeTerminal!, executedAmount: undefined } }).pendingConflict, true);
  }
});

test('CX-FILL-CANCEL 只减 IOC 部分撤余跨一毫秒必须独立精确核额且逐笔完整', () => {
  const order = { ...base, orderType: undefined, price: '3.86', qty: '7', status: 'CANCELLED' };
  const state = push(order, emptyEvidence(), terminal(order), first, { ...last, at: at + 1 });
  assert.equal(partialCancelMatchesTrades(order, state, at), true);
  assert.equal(partialCancelMatchesTrades({ ...order, executedAmount: undefined }, state, at), false);
  assert.equal(partialCancelMatchesTrades(order, { ...state, pendingReads: 1 }, at), false);
  assert.equal(partialCancelMatchesTrades(order, { ...state, pendingTrades: { 'trade-11': first } }, at), false);
});
