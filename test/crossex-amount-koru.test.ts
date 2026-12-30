import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { grantAutoResume } from '../src/crossex/auto-resume.ts';
import { createClient, pushedOrder } from '../src/crossex/client.ts';
import { privateReads, rememberEvidence } from '../src/crossex/evidence.ts';
import { executeBatch, markRestart, type Runtime } from '../src/crossex/execution.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { recoverMaker } from '../src/crossex/rpi.ts';
import { exchange } from './crossex-ws-fixture.ts';

const uid = '42', gate = 'GATE_FUTURE_KORU_USDT', short = 'BINANCE_FUTURE_KORU_USDT';

// Gate 确认后空腿买一降至 9.98。按 10 的均价应等待 9.99，错误采用 9.97 会立即卖出。
type Echo = { stage: 'pending' | 'guard'; average: string; amount?: string; projected?: boolean; omitQty?: boolean;
  time?: 'missing' | 'invalid'; progress?: string };
type Delivery = 'quote' | 'guard' | 'early-amount' | Echo;
async function fok(t: TestContext, average: string, traded = '10', amount?: string, delivery?: Delivery) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-amount-koru-'));
  let at = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => t.mock.timers.reset());
  const now = () => at;
  const open = () => openLedger(dir, () => {}, undefined, now);
  let book = open();
  book.update(s => {
    s.binding = { uid, fingerprint: 'fixture' };
    s.job = {
      id: 'koru', status: 'running', message: '', done: '0', batches: 0, nextAt: at, createdAt: at,
      updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
      plan: { action: 'open', mode: 'fok', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 5,
        spreadBps: '-10', slippageBps: '10', capital: '100000', gateLeverage: '10', shortLeverage: '10',
        feeBps: '5', dividend: '0' },
    };
    grantAutoResume(s.job);
  });
  const reads = privateReads(book, now);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const sends: string[] = [], orders = new Map<string, Record<string, unknown>>();
  let parsedAverage: string | null | undefined;
  function echo(stage: Echo['stage']) {
    if (typeof delivery !== 'object' || delivery.stage !== stage) return;
    const intent = stage === 'pending' ? book.state.job!.pending! : book.state.hedgeVeto!.koruGate!;
    const raw = { ...orders.get('1'), exchange_type: 'GATE', business_type: 'FUTURE', attribute: 'COMMON',
      executed_avg_price: delivery.average, ...(delivery.amount && { executed_amount: delivery.amount }) };
    const parsed = pushedOrder(raw, { uid, intent, orderId: '1', record() {} });
    parsedAverage = parsed.average;
    const read = reads.begin()!;
    try {
      if (delivery.omitQty) read.watch.capture({ ...raw, executed_qty: undefined, last_executed_qty: '4',
        ...(delivery.time === 'missing' && { update_time: undefined }) }, false);
      else if (delivery.time) read.watch.capture({ ...raw, update_time: delivery.time === 'missing' ? undefined : 'invalid',
        ...(delivery.progress && { state: 'PARTIALLY_FILLED', executed_qty: delivery.progress }) }, false);
      else if (delivery.projected) rememberEvidence(read.watch, [parsed]);
      else read.watch.capture(raw, false);
    } finally { read.finish(); }
  }
  function observe(id: string, text: string, qty: string, transaction_id: string) {
    const read = reads.begin()!;
    try {
      read.watch.capture({ user_id: uid, order_id: id, text, side: 'BUY', symbol: gate,
        transaction_id, qty, price: '10', create_time: String(at) }, true);
    } finally { read.finish(); }
  }
  const fake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split('/crossex/')[1];
    if (path === 'accounts') return Response.json({
      user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
      margin_balance: '100000', available_margin: '100000', initial_margin: '0', maintenance_margin: '0',
      initial_margin_rate: '0', maintenance_margin_rate: '0',
    });
    if (path === 'positions/leverage') return Response.json({
      [gate]: '10', [short]: '10', OKX_FUTURE_KORU_USDT: '10',
    });
    if (path === 'positions') return Response.json([...orders.values()].filter(o => o.executed_qty !== '0').map(o => ({
      user_id: uid, symbol: o.symbol, position_side: 'NONE', margin_mode: 'CROSS', leverage: '10',
      position_qty: o.side === 'BUY' ? '10' : '-10', position_id: o.order_id,
      create_time: o.update_time, update_time: o.update_time,
    })));
    if (['open_orders', 'history_orders', 'history_trades'].includes(path)) return Response.json([]);
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sends.push([body.side, body.qty, body.price].join(' '));
      const id = String(sends.length);
      const zero = body.side === 'BUY' && average === '0';
      if (body.side === 'BUY' && !zero) observe(id, body.text, traded, '333');
      const order = { ...body, user_id: uid, order_id: id, state: zero ? 'CANCELLED' : 'FILLED', executed_qty: zero ? '0' : body.qty,
        executed_avg_price: body.side === 'BUY' ? average : body.price, update_time: String(at) };
      if (delivery === 'early-amount' && body.side === 'BUY') {
        const read = reads.begin()!;
        try { read.watch.capture({ ...order, executed_amount: amount }, false); } finally { read.finish(); }
      } else if (body.side === 'BUY' && amount !== undefined) order.executed_amount = amount;
      orders.set(id, order);
      if (body.side === 'BUY') echo('pending');
      return Response.json({ text: body.text, order_id: id });
    }
    const order = orders.get(path.slice('orders/'.length));
    return order ? Response.json(order) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
  };
  function quote(venue: 'GATE' | 'BINANCE'): Quote {
    const bid = venue === 'GATE' ? '9.99' : sends.length ? '9.98' : '10.01';
    const ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at, bid, ask, bids: [[bid, '1000']], asks: [[ask, '1000']], mark: '10', markAt: at,
      capacity: null, capacityAt: at, capacityError: null, funding: '0', nextFunding: at + 90000, ruleAt: at, error: null,
      rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  }
  let delivered = false;
  function supplement(stage: Delivery) {
    if (delivery === stage && !delivered && book.state.job?.pendingHedge) {
      delivered = true;
      observe('1', String(orders.get('1')!.text), '6', '334');
    }
  }
  const runtime = (): Runtime => ({
    book, now, reads, stopping: () => false, async pause(ms) { at += ms; }, async cancelMaker() { assert.fail(); },
    market: { async read() {
      supplement('quote');
      return { gate: quote('GATE'), short: quote('BINANCE') };
    } },
    client: guard => createClient({ key: 'fixture', secret: 'fixture' }, fake, () => {
      if (book.state.job?.pending?.side === 'SELL') {
        supplement('guard');
        echo('guard');
      }
      guard!();
    }, uid),
  });
  await executeBatch(runtime());
  if (typeof delivery === 'object') assert.equal(parsedAverage, delivery.average, book.state.job!.message);
  if (delivery === 'quote' || delivery === 'guard') assert.ok(delivered);
  book.close();
  book = open();
  markRestart(book, at);
  return { sends, book, first: orders.get('1')! };
}

test('CX-AMOUNT-TERMINAL Gate 仅给末笔量的满成原始回报按委托满量核对，不能按末笔量或争议均价开空', async t => {
  for (const stage of ['pending', 'guard'] as const) for (const echo of [
    { average: '10' }, { average: '10', amount: '100', time: 'missing' }, { average: '9.97' },
  ] as const) await t.test(stage + JSON.stringify(echo), async t => {
    const { sends, book, first } = await fok(t, '9.97', '4', undefined, { stage, omitQty: true, ...echo });
    const disputed = echo.average === '10';
    assert.deepEqual(sends, disputed ? ['BUY 10 10.01'] : ['BUY 10 10.01', 'SELL 10 9.971'], book.state.job!.message);
    assert.equal(book.state.owned.BINANCE, disputed ? '0' : '-10');
    if (disputed) {
      assert.equal(book.state.job!.status, 'review');
      if (stage === 'pending') {
        assert.equal(book.state.job!.pending?.text, first.text);
        assert.equal(book.state.owned.GATE, '0');
        assert.deepEqual(book.currentExecutions(3), []);
      } else assert.equal(book.hedgeDisputed(String(first.text)), true);
    }
  });
});

test('CX-AMOUNT-UNTIMED Gate 同量矛盾均价缺失或带错时间，核单前及临发前都不得按争议价卖出', async t => {
  for (const stage of ['pending', 'guard'] as const) for (const time of ['missing', 'invalid'] as const) {
    await t.test(stage + ' ' + time, async t => {
      const { sends, book, first } = await fok(t, '9.97', '4', undefined, { stage, average: '10', time });
      const j = book.state.job!;
      assert.deepEqual(sends, ['BUY 10 10.01'], j.message);
      assert.equal(j.status, 'review');
      assert.equal(book.state.owned.BINANCE, '0');
      assert.equal(book.state.owned.GATE, stage === 'pending' ? '0' : '10');
      assert.deepEqual(book.currentExecutions(3).map(o => o.text), stage === 'pending' ? [] : [first.text]);
      if (stage === 'pending') {
        assert.equal(j.pending?.text, first.text);
        assert.equal(book.evidence.pendingConflict, true);
        assert.equal(book.evidence.pendingIdentityConflict, false);
      } else {
        assert.equal(book.hedgeDisputed(String(first.text)), true);
        assert.equal(j.autoResume, undefined);
      }
    });
  }
});

test('CX-AMOUNT-UNTIMED Gate 无时间同量回声与真实增量仍按查单均价对冲', async t => {
  for (const echo of [{ average: '9.97' }, { average: '9.970000001' }, { average: '10', progress: '4' }]) {
    await t.test(JSON.stringify(echo), async t => {
      const { sends, book, first } = await fok(t, '9.97', '4', undefined, { stage: 'pending', time: 'missing', ...echo });
      assert.deepEqual(sends, ['BUY 10 10.01', 'SELL 10 9.971'], book.state.job!.message);
      assert.equal(book.hedgeDisputed(String(first.text)), false);
      assert.equal(book.state.owned.BINANCE, '-10');
      assert.equal(book.currentExecutions(3).find(o => o.text === first.text)?.average, '9.97');
    });
  }
});

test('CX-AMOUNT-UNTIMED 快速 Maker 无时间同量矛盾推送不能靠原号补读后发出 IOC', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => {
    f.push('order', { ...o, state: 'FILLED', executed_qty: o.qty, executed_avg_price: '9.98', update_time: undefined });
    f.fill(o, o.qty, Date.now(), '9.97');
  };
  await f.start();
  const state = await f.tick();
  assert.deepEqual(f.orders.map(o => o.side), ['BUY'], state.job?.message);
  assert.equal(state.owned.BINANCE, '0');
  f.restart();
  assert.equal(f.ledger().job?.pending?.text, f.orders[0].text);
  assert.equal(f.ledger().pendingConflict, true);
  assert.equal(f.ledger().pendingMakerRecheck, undefined);
});

test('CX-AMOUNT-REORDER 快速 Maker 与 RPI 重启后仍按较细均价核对部分成交及撤余逐笔', async t => {
  for (const mode of ['maker', 'rpi'] as const) for (const state of ['PARTIALLY_FILLED', 'CANCELLED']) {
    for (const price of ['9.97', '9.970000001']) await t.test([mode, state, price].join(' '), async t => {
      const dir = mkdtempSync(join(tmpdir(), 'cx-amount-precision-')), at = Date.now();
      const open = () => openLedger(dir, () => {});
      let book = open();
      t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
      const text = (mode === 'maker' ? 'koru-m-' : 'koru-r-') + '11111111-1111-4111-8111-111111111111';
      const tif = mode === 'maker' ? 'POC' : 'RPI';
      book.update(s => {
        s.binding = { uid, fingerprint: 'fixture' };
        s.inBatch = true;
        s.pendingAt = at - 5;
        s.job = {
          id: 'maker', status: 'review', message: '', done: '0', batches: 0, nextAt: null, createdAt: at,
          updatedAt: at, validUntil: at + 86_400_000, lastOrders: [], makerFilled: '0',
          pending: { venue: 'GATE', side: 'BUY', text, tif, reduceOnly: false, qty: '10', price: '10' },
          plan: { action: 'open', mode, short: 'BINANCE', qty: '20', slice: '10', intervalSec: 5, spreadBps: '1',
            slippageBps: '10', capital: '100000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0' },
        };
      });
      const row = { user_id: uid, order_id: '1', text, symbol: gate, exchange_type: 'GATE', business_type: 'FUTURE',
        side: 'BUY', qty: '10', type: 'LIMIT', price: '10', reduce_only: 'false', time_in_force: tif,
        position_side: 'NONE', position_mode: 'SINGLE', attribute: 'COMMON', executed_qty: '4',
        state: 'PARTIALLY_FILLED', executed_avg_price: '9.970000001', update_time: String(at - 1) };
      const read = privateReads(book).begin()!;
      try {
        read.watch.capture(row, false);
        read.watch.capture({ user_id: uid, order_id: '1', text, symbol: gate, side: 'BUY',
          transaction_id: '333', qty: '4', price, create_time: String(at - 1) }, true);
      } finally { read.finish(); }
      book.close();
      book = open();
      let cancelled = false;
      const api = createClient({ key: 'fixture', secret: 'fixture' }, async (url, init) => {
        if (!String(url).includes('/orders/1')) throw new Error('仅查原号');
        assert.equal(init?.method, 'GET');
        return Response.json({ ...row, state: cancelled ? 'CANCELLED' : state, executed_avg_price: '9.97', update_time: String(at) });
      }, undefined, uid);
      const result = recoverMaker({ book, client: () => api, reads: privateReads(book), now: () => at, stopping: () => false,
        market: { async read() { assert.fail(); } }, async pause() {}, async cancelMaker() { cancelled = true; } });
      const disputed = price === '9.97';
      if (disputed) await assert.rejects(result, /逐笔|冲突/);
      else assert.equal((await result)[0].order.average, '9.97');
      assert.equal(book.state.owned.GATE, disputed ? '0' : '4');
      assert.equal(book.evidence.pendingConflict, disputed);
      assert.equal(book.state.job!.pending?.text, disputed ? text : undefined);
      assert.equal(book.currentExecutions(3).length, disputed ? 0 : 1);
    });
  }
});

test('CX-AMOUNT-AVG Gate 临发前同号终态均价冲突，省略累计金额也不按 9.971 卖出', async t => {
  for (const echo of [
    { average: '10' }, { average: '10', amount: '100' }, { average: '10', projected: true },
    { average: '9.97' }, { average: '9.970000001' },
  ]) await t.test(JSON.stringify(echo), async t => {
    const { sends, book, first } = await fok(t, '9.97', '4', undefined, { stage: 'guard', ...echo });
    const disputed = echo.average === '10';
    assert.deepEqual(sends, disputed ? ['BUY 10 10.01'] : ['BUY 10 10.01', 'SELL 10 9.971'], book.state.job!.message);
    assert.equal(book.hedgeDisputed(String(first.text)), disputed);
    assert.equal(book.state.owned.GATE, '10');
    assert.equal(book.state.owned.BINANCE, disputed ? '0' : '-10');
    assert.equal(book.currentExecutions(3).length, sends.length);
    if (disputed) {
      assert.equal(book.state.job!.status, 'review');
      assert.equal(book.state.job!.autoResume, undefined);
    }
  });
});

test('CX-AMOUNT-AVG Gate 先报同量不同均价后查单，核清前留原号且禁止入账', async t => {
  const { sends, book, first } = await fok(t, '9.97', '4', undefined, { stage: 'pending', average: '10' });
  assert.deepEqual(sends, ['BUY 10 10.01'], book.state.job!.message);
  assert.equal(book.state.job!.pending?.text, first.text);
  assert.equal(book.evidence.pendingConflict, true);
  assert.equal(book.evidence.pendingIdentityConflict, false);
  assert.deepEqual(book.currentExecutions(3), []);
  assert.equal(book.state.owned.GATE, '0');
});

test('CX-AMOUNT-AVG Gate 原号核零的零均价不构成成交或均价冲突', async t => {
  const { sends, book } = await fok(t, '0', '0', '0');
  assert.deepEqual(sends, ['BUY 10 10.01'], book.state.job!.message);
  assert.equal(book.evidence.pendingConflict, false);
  assert.equal(book.evidence.pendingPositive, false);
  assert.ok(!book.state.job!.pendingHedge);
  assert.deepEqual(book.currentExecutions(3).map(o => [o.filled, o.average]), [['0', null]]);
});

test('CX-AMOUNT-AVG 快速 Maker 冲突后即使配平也不能凭缺证或争议金额自动续批', async t => {
  for (const patch of [{ business_type: '' }, { executed_amount: '98' }]) {
    const f = await exchange(t);
    f.flags.onIoc = o => {
      const gate = f.orders[0];
      f.push('order', { ...gate, executed_avg_price: '9.98', update_time: String(Number(gate.update_time) - 10), ...patch });
      f.fill(o, o.qty);
    };
    await f.start({ qty: '20', slice: '10' });
    await f.tick();
    f.restart();
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(s.autoRecovering, false);
    assert.equal(f.ledger().pendingConflict, true);
    assert.equal(f.ledger().pendingMakerRecheck, undefined);
    assert.equal(f.orders.length, 2);
  }
});

test('CX-AMOUNT-KORU 双 FOK 完整逐笔与 Gate 均价矛盾不按争议价反向卖出，重启保留原号', async t => {
  const { sends, book, first } = await fok(t, '9.97');
  assert.deepEqual(sends, ['BUY 10 ' + first.price], book.state.job!.message);
  assert.equal(book.state.job!.pending?.text, first.text);
  assert.equal(book.state.job!.status, 'review');
  assert.ok(!book.state.job!.pendingHedge);
  assert.equal(book.evidence.pendingId, '1');
  assert.equal(book.evidence.pendingConflict, true);
  assert.equal(book.evidence.pendingIdentityConflict, false);
  assert.deepEqual(book.currentExecutions(3), []);
  assert.equal(book.state.owned.GATE, '0');
  assert.equal(book.state.owned.BINANCE, '0');
});

test('CX-AMOUNT-KORU Gate 核清后才补齐逐笔，冲突阻止临发且重启不再恢复', async t => {
  for (const delivery of ['quote', 'guard'] as const) await t.test(delivery, async t => {
    const { sends, book, first } = await fok(t, '9.97', '4', undefined, delivery);
    assert.deepEqual(sends, ['BUY 10 ' + first.price], book.state.job!.message);
    assert.equal(book.state.job!.status, 'review');
    assert.equal(book.state.job!.autoResume, undefined);
    assert.equal(book.state.owned.GATE, '10');
    assert.equal(book.state.owned.BINANCE, '0');
    assert.equal(book.hedgeDisputed(String(first.text)), true);
    assert.deepEqual(book.currentExecutions(3).map(o => o.text), [first.text]);
  });
});

test('KORU 双 FOK 完整一致按原均价等价差，逐笔缺量仍按已核实原号对冲', async t => {
  await t.test('一致', async t => {
    const { sends, book } = await fok(t, '10');
    assert.equal(sends.length, 1);
    assert.equal(book.state.owned.GATE, '10');
    assert.equal(book.state.job!.pendingHedge?.gateAvgPrice, '10');
  });
  await t.test('未覆盖', async t => {
    const { sends, book } = await fok(t, '9.97', '4');
    assert.equal(sends[1], 'SELL 10 9.971');
    assert.equal(book.state.owned.BINANCE, '-10');
  });
  await t.test('仅累计金额冲突', async t => {
    const { sends, book } = await fok(t, '10', '10', '99.9');
    assert.equal(sends.length, 1);
    assert.equal(book.evidence.pendingConflict, true);
    assert.equal(book.state.owned.GATE, '0');
  });
  await t.test('早到金额不能由省略金额的原号查单覆盖', async t => {
    const { sends, book } = await fok(t, '10', '10', '99.9', 'early-amount');
    assert.equal(sends.length, 1);
    assert.equal(book.evidence.pendingConflict, true);
    assert.equal(book.state.owned.GATE, '0');
  });
});

test('CX-AMOUNT-AVG 快速 Maker 同量均价矛盾时禁止发 IOC，成交递增时按实际数量对冲', async t => {
  for (const disputed of [true, false]) await t.test(disputed ? '同量改价' : '增量改价', async t => {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      const at = Date.now();
      f.fill(o, '4', at - 1, '9.98');
      if (disputed) {
        o.executed_avg_price = '9.97';
        f.cancel(o);
      } else f.fill(o, o.qty, at, '9.97');
    };
    await f.start();
    const s = await f.tick();
    assert.deepEqual(f.orders.map(o => o.side), disputed ? ['BUY'] : ['BUY', 'SELL'], s.job?.message);
    assert.equal(s.owned.BINANCE, disputed ? '0' : '-10');
    if (disputed) {
      f.restart();
      assert.equal(f.ledger().pendingConflict, true);
      assert.equal(f.ledger().job?.pending?.text, f.orders[0].text);
    }
  });
});

test('CX-AMOUNT-KORU 快速 Maker 满成或活单增量与逐笔均价冲突时不能确认成交或发出 IOC', async t => {
  for (const qty of ['10', '4']) await t.test(qty, async t => {
    const f = await exchange(t);
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (qty !== '10') f.cancel(f.orders[0]);
    };
    f.flags.onMaker = o => {
      const at = Date.now();
      f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '333', qty, price: o.price, create_time: String(at) });
      f.fill(o, qty, at, '9.97');
    };
    await f.start();
    const s = await f.tick();
    assert.deepEqual(f.orders.map(o => o.side), ['BUY'], s.job?.message);
    assert.equal(s.job?.status, 'review');
    assert.equal(s.owned.GATE, '0');
    f.restart();
    assert.equal(f.ledger().pendingConflict, true);
    assert.equal(f.ledger().job!.pending?.text, f.orders[0].text);
  });
});

test('CX-AMOUNT-KORU 快速对冲自身的逐笔冲突保留 IOC 原号，一致时只入账一次', async t => {
  for (const average of ['10.01', '10.02']) await t.test(average, async t => {
    const f = await exchange(t);
    f.flags.onIoc = o => {
      const at = Date.now();
      const row = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '334', qty: o.qty, price: '10.01', create_time: String(at) };
      f.push('usertrades', row);
      f.push('usertrades', row);
      f.fill(o, o.qty, at, average);
    };
    await f.start();
    const s = await f.tick();
    assert.deepEqual(f.orders.map(o => o.side), ['BUY', 'SELL'], s.job?.message);
    const disputed = average !== '10.01';
    assert.equal(s.job?.status, disputed ? 'review' : 'completed', s.job?.message);
    assert.equal(s.owned.GATE, '10');
    assert.equal(s.owned.BINANCE, disputed ? '0' : '-10');
    f.restart();
    if (disputed) {
      assert.equal(f.ledger().iocEvidence?.pendingConflict, true);
      assert.equal(f.ledger().job?.ioc?.text, f.orders[1].text);
    }
    assert.equal(f.orders.length, 2);
  });
});
