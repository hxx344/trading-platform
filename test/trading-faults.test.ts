import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { bybitUpdate } from '../src/crossex/bybit-book.ts';
import { bindAccounts, createHarness, openIntent, previewAndConfirm, SESSION, settle, START, type Harness } from './harness.ts';
import { tradingFaults as fault } from './helpers/trading-faults.ts';

function scenario(name: string, run: (h: Harness) => Promise<void>) {
  test('交易故障组合 ' + name, async () => {
    const h = createHarness();
    try { bindAccounts(h.ex); await run(h); }
    finally { h.binance.releaseHung(); h.dispose(); }
  });
}

scenario('发单超时、短暂查无、同账户并发与接管后只核对原单', async h => {
  fault.timeout(h);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  const first = h.ex.jobView(jobId).legs[0].operation!;
  assert.equal(first.state, 'unknown');
  assert.ok(first.clientOrderId);
  fault.lateVisibility(h);
  await h.ex.tick();
  assert.equal(h.ex.jobView(jobId).locked, true);
  await assert.rejects(h.ex.preview(openIntent(), SESSION), { code: 'symbol_locked' });
  h.binance.releaseHung();
  assert.equal(fault.takeover(h), true);
  const view = await settle(h, jobId);
  assert.equal(view.legs[0].operation?.clientOrderId, first.clientOrderId);
  assert.equal(view.status, 'completed');
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 1]);
});

scenario('撤单前部分成交由人工接管，重启不能抹掉敞口', async h => {
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tick();
  fault.fillBeforeCancel(h, jobId, '0.3');
  h.ex.requestStop(jobId, randomUUID(), SESSION);
  assert.equal((await settle(h, jobId)).status, 'attention');
  assert.equal(fault.takeover(h), true);
  const view = await settle(h, jobId);
  assert.equal(view.legs[0].operation?.filledQuantity, '0.3');
  assert.ok(view.locked);
  assert.equal(h.bybit.calls.place, 0);
});

scenario('第二腿拒绝，重启后不能重发或放行冲突任务', async h => {
  fault.failedHedge(h);
  const { jobId } = await previewAndConfirm(h);
  assert.equal((await settle(h, jobId)).status, 'attention');
  assert.equal(fault.takeover(h), true);
  await h.ex.tick();
  assert.equal(h.ex.jobView(jobId).legs[1].operation?.state, 'rejected');
  await assert.rejects(h.ex.preview(openIntent(), SESSION), { code: 'symbol_locked' });
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 1]);
});

for (const cause of ['过期盘口', '落盘中断']) scenario(cause + ' 时首腿不得到达交易所', async h => {
  const { jobId } = await previewAndConfirm(h);
  if (cause === '过期盘口') fault.ageBook(h);
  else {
    fault.interruptSending(h);
    await h.ex.tickJobs();
    assert.equal(h.ex.jobView(jobId).legs[0].operation?.state, 'prepared');
    assert.equal(fault.takeover(h), true);
  }
  assert.equal((await settle(h, jobId)).status, 'failed');
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [0, 0]);
});

test('交易故障组合 WS 乱序与重放不得改写最新成交参考盘口', () => {
  const { bybitFrame: frame } = fault;
  const base = bybitUpdate(frame('snapshot', 50, START, [['99', '1']], [['101', '1']]), 'BTWUSDT', undefined, START)!;
  const next = bybitUpdate(frame('delta', 51, START + 1, [['99', '2']], []), 'BTWUSDT', base, START + 1)!;
  for (const seq of [50, 51]) {
    const late = frame('delta', seq, START + 2, [['99', '7']], []);
    assert.equal(bybitUpdate(late, 'BTWUSDT', next, START + 2), null);
    assert.deepEqual(next.book.bids, [['99', '2']]);
  }
});
