import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { grantAutoResume } from '../src/crossex/auto-resume.ts';
import { createClient } from '../src/crossex/client.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { executeBatch, markRestart, type Runtime } from '../src/crossex/execution.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { exchange } from './crossex-ws-fixture.ts';

const uid = '42', gate = 'GATE_FUTURE_KORU_USDT', short = 'BINANCE_FUTURE_KORU_USDT';

// Gate 确认后空腿买一降至 9.98。按 10 的均价应等待 9.99，错误采用 9.97 会立即卖出。
type Delivery = 'quote' | 'guard' | 'early-amount';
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
    if (path === 'positions') return Response.json([...orders.values()].map(o => ({
      user_id: uid, symbol: o.symbol, position_side: 'NONE', margin_mode: 'CROSS', leverage: '10',
      position_qty: o.side === 'BUY' ? '10' : '-10', position_id: o.order_id,
      create_time: o.update_time, update_time: o.update_time,
    })));
    if (['open_orders', 'history_orders', 'history_trades'].includes(path)) return Response.json([]);
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sends.push([body.side, body.qty, body.price].join(' '));
      const id = String(sends.length);
      if (body.side === 'BUY') observe(id, body.text, traded, '333');
      const order = { ...body, user_id: uid, order_id: id, state: 'FILLED', executed_qty: body.qty,
        executed_avg_price: body.side === 'BUY' ? average : body.price, update_time: String(at) };
      if (delivery === 'early-amount' && body.side === 'BUY') {
        const read = reads.begin()!;
        try { read.watch.capture({ ...order, executed_amount: amount }, false); } finally { read.finish(); }
      } else if (body.side === 'BUY') order.executed_amount = amount;
      orders.set(id, order);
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
      if (book.state.job?.pending?.side === 'SELL') supplement('guard');
      guard!();
    }, uid),
  });
  await executeBatch(runtime());
  if (delivery === 'quote' || delivery === 'guard') assert.ok(delivered);
  book.close();
  book = open();
  markRestart(book, at);
  return { sends, book, first: orders.get('1')! };
}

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
