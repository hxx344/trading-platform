import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { D } from '../src/crossex/guards.ts';
import { flat } from '../src/crossex/ledger.ts';
import { uid, symbol, result, exchange } from './crossex-ws-fixture.ts';

for (const risk of ['slow-asset', 'slow-position', 'same-ms-asset', 'same-position-size', 'rest-position-id', 'thin-before-maker'] as const) {
  test(`CrossEx WS risk fence ${risk}`, async t => {
    const f = await exchange(t);
    const closing = risk === 'same-position-size' || risk === 'rest-position-id';
    if (closing) {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    await f.start({ action: closing ? 'close' : 'open' });
    if (risk === 'thin-before-maker') f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await delay(5);
      f.flags.depth = '0.1';
      f.publish('BINANCE');
    };
    f.flags.onMaker = o => {
      const at = Date.now();
      if (risk === 'same-ms-asset') {
        f.ws.push({ channel: 'asset', event: 'subscribe', payload: f.asset(), time_ms: at });
        f.flags.skipAsset = f.flags.blocked = true;
      }
      if (risk === 'slow-asset') {
        f.prices.close();
        f.flags.skipAsset = true;
        let done!: () => void;
        const afterRest = new Promise<void>(r => { done = r; });
        f.hooks.afterAccount = done;
        f.hooks.beforeDepth = async () => {
          await afterRest;
          await delay(5);
          f.push('asset', { ...f.asset(), available_balance: '0' });
        };
      }
      if (risk === 'slow-position') {
        f.prices.close(); // Exercise the original pre-send REST fallback.
        f.flags.skipPosition = true;
        f.hooks.beforeAccount = async () => {
          f.hooks.beforeAccount = async () => {};
          await delay(5);
          f.qty.OKX = '-5';
          f.push('position', f.position('OKX'));
        };
      }
      if (closing) {
        f.ids.BINANCE = '111';
        if (risk === 'same-position-size') f.push('position', f.position('BINANCE'));
        else { f.prices.close(); f.flags.skipPosition = true; }
      }
      f.fill(o, o.qty, at);
    };
    const s = await f.tick();
    assert.equal(f.dispatched.length, closing ? 3 : risk === 'thin-before-maker' ? 0 : 1, s.job?.message);
    assert.equal(s.job?.status, risk === 'thin-before-maker' ? 'paused' : 'review');
    if (risk !== 'thin-before-maker') assert.equal(f.ledger().owned.GATE, closing ? '0' : '10');
  });
}

for (const kind of ['no-code', 'network-error', 'mixed-error', 'RPI-denied'] as const) {
  test(`CrossEx WS acknowledgement ${kind} cannot discard an unknown intent`, async t => {
    const f = await exchange(t);
    const label = 'TRADE_RPI_USER_NOT_SUPPORT';
    f.hooks.reply = { result: kind === 'RPI-denied' ? { code: '100005', label } : {
      label: 'TRADE_ORDER_TICK_SIZE_ERROR',
      ...(kind === 'network-error' ? { code: '100007' } : {}),
      ...(kind === 'mixed-error' ? { code: '100005', order_id: '100', executed_qty: '2' } : {}),
    } };
    await f.start({ mode: 'rpi' });
    const s = await f.tick();
    assert.equal(f.dispatched.length, 1);
    assert.equal(f.rest.filter(v => v.startsWith('POST')).length, 0);
    if (kind === 'RPI-denied') {
      assert.equal(s.job?.status, 'paused');
      assert.match(s.job!.message, /RPI 做市权限/);
      assert.equal(f.ledger().job?.pending, null);
    } else {
      assert.equal(s.job?.status, 'review');
      assert.equal(f.ledger().job?.pending?.text, f.dispatched[0].text);
      if (kind === 'mixed-error') assert.equal(f.ledger().pendingConflict, true);
    }
  });
}

test('same-ms stale cancellation cannot consume the last four shares behind an in-flight IOC', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => f.fill(o, '6', Date.now() - 2);
  f.flags.onIoc = ioc => {
    if (ioc.qty === '6') {
      const gate = f.orders[0];
      const at = String(Number(gate.update_time) + 1);
      f.qty.GATE = '10';
      f.push('usertrades', { user_id: uid, order_id: gate.order_id, text: gate.text, symbol: gate.symbol, side: gate.side,
        transaction_id: '777', qty: '4', price: gate.price, create_time: at });
      f.push('order', { ...gate, state: 'CANCELLED', update_time: at });
      Object.assign(gate, { state: 'FILLED', executed_qty: '10', update_time: at });
    }
    f.fill(ioc, ioc.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  assert.ok(f.rest.includes('GET orders/100'));
  assert.deepEqual(s.owned, f.qty);
});

for (const kind of ['spent-depth', 'wrong-tif', 'zero-cancel', 'large-trade', 'late-duplicate'] as const) {
  test(`CrossEx WS checks next IOC after ${kind}`, async t => {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      if (kind === 'spent-depth') { f.flags.depth = '6'; f.publish('BINANCE'); }
      f.fill(o, '6');
    };
    f.flags.onIoc = ioc => {
      f.fill(ioc, ioc.qty);
      if (ioc.qty !== '6') return;
      setImmediate(() => {
        if (kind === 'wrong-tif') f.push('order', { ...ioc, time_in_force: 'FOK', reduce_only: 'true' });
        if (kind === 'zero-cancel') f.push('order', { ...ioc, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' });
        if (kind === 'large-trade') f.push('usertrades', { ...ioc, price: ioc.price ?? ioc.executed_avg_price, qty: '60', transaction_id: '123', create_time: ioc.update_time });
        if (kind === 'late-duplicate') f.push('order', ioc);
        f.fill(f.orders[0], '10');
      });
    };
    await f.start();
    const s = await f.tick();
    if (kind === 'late-duplicate') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '6']);
      assert.equal(s.job?.done, '6');
      if (kind === 'spent-depth') {
        assert.equal(f.ledger().owned.GATE, '10');
        assert.equal(s.job?.pendingHedge?.gateFilled, '4');
      } else {
        const held = f.ledger();
        assert.equal(held.pendingConflict, true);
        assert.equal(held.pendingFill, '10');
        assert.equal(held.owned.GATE, '6');
        assert.equal(held.job?.pending?.text, f.orders[0].text);
        f.restart();
        assert.equal(f.ledger().pendingConflict, true);
        assert.equal(f.ledger().pendingFill, '10');
      }
    }
  });
}

test('CrossEx WS buffers a trade identified by order ID before the ACK binds it', async t => {
  const f = await exchange(t);
  f.flags.delayedAck = 10;
  f.flags.onMaker = o => {
    f.push('usertrades', { user_id: uid, symbol: o.symbol, order_id: o.order_id, side: o.side, qty: o.qty, price: o.price,
      create_time: String(Date.now()), transaction_id: '828' });
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '10']);
});

test('synchronous WS cancel send failure cannot re-enter withdrawal and immediately resend via REST', async t => {
  const f = await exchange(t);
  f.flags.throwAfter = 'cancel';
  let opened!: () => void;
  const ready = new Promise<void>(resolve => { opened = resolve; });
  f.flags.onMaker = o => { f.push('order', o); opened(); };
  const id = await f.start();
  const running = f.tick();
  await ready;
  await delay(10);
  await f.pause(id);
  const s = await running;
  assert.equal(s.job?.status, 'paused');
  assert.equal(f.flags.cancels, 1);
  assert.ok(f.rest.includes('GET orders/100'));
  assert.equal(f.rest.filter(v => v.startsWith('DELETE')).length, 0);
});

test('unbound WS trade before explicit rejection keeps the original intent for reconciliation', async t => {
  const f = await exchange(t);
  f.hooks.reply = { result: { code: '100005', label: 'TRADE_RPI_USER_NOT_SUPPORT' } };
  f.hooks.beforeReject = p => f.push('usertrades', { user_id: uid, symbol: p.symbol, order_id: '888', side: p.side, qty: '3',
    price: p.price, create_time: String(Date.now()), transaction_id: '959' });
  await f.start({ mode: 'rpi' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  const l = f.ledger();
  assert.equal(l.job?.pending?.text, f.dispatched[0].text);
  assert.ok(l.pendingAliases?.some(a => a.tradeId === '959' && a.filled === '3'));
  assert.equal(f.dispatched.length, 1);
});

for (const changed of [true, false]) test(`settled IOC remembers trades that arrived before text binding, changed=${changed}`, async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => f.fill(o, '6');
  f.flags.onIoc = o => {
    if (o.qty !== '6') { f.fill(o, o.qty); return; }
    const at = Date.now();
    const trade = { user_id: uid, symbol: o.symbol, order_id: o.order_id, side: o.side, qty: '6', price: o.price ?? '10.01',
      transaction_id: '990', create_time: String(at) };
    f.push('usertrades', trade);
    f.fill(o, o.qty, at);
    setImmediate(() => {
      f.push('usertrades', { ...trade, text: o.text, qty: changed ? '5' : '6' });
      f.fill(f.orders[0], '10');
    });
  };
  await f.start();
  const s = await f.tick();
  if (changed) {
    assert.equal(s.job?.status, 'review');
    assert.equal(f.ledger().pendingConflict, true);
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '6']);
  } else {
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  }
});

for (const scenario of ['third-leg', 'unowned-short', 'trade-only-old-asset', 'tracking-asset', 'maintenance', 'changed-leverage', 'limit-without-asset'] as const) {
  test(`WS private evidence overrides stale REST in ${scenario}`, async t => {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      if (scenario === 'tracking-asset') {
        f.push('order', o);
        f.hooks.beforeAccount = async () => {
          f.hooks.beforeAccount = async () => {};
          await delay(5);
          f.push('asset', { ...f.asset(), available_balance: '0' });
        };
        return;
      }
      if (scenario === 'trade-only-old-asset') {
        const time_ms = Date.now();
        f.ws.push({ channel: 'asset', event: 'subscribe', payload: f.asset(), time_ms });
        f.flags.skipAsset = f.flags.blocked = true;
        f.flags.skipPush = 'POC';
        f.fill(o, o.qty, time_ms);
        return;
      }
      if (scenario === 'maintenance') {
        f.fill(o, o.qty);
        f.push('asset', { ...f.asset(), futures_maintenance_margin: '100000' });
        return;
      }
      if (scenario === 'limit-without-asset' || scenario === 'changed-leverage') {
        f.flags.skipAsset = true;
        f.fill(o, o.qty);
        f.push('position', { ...f.position('BINANCE'), ...(scenario === 'changed-leverage' ? { leverage: '5' } : { max_leverage: '1' }) });
        return;
      }
      f.prices.close(); // When the book is missing the pre-send REST guard remains mandatory.
      f.flags.skipPosition = true;
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        await delay(5);
        f.push('position', { ...f.position(scenario === 'third-leg' ? 'OKX' : 'BINANCE'), position_qty: '-5', position_value: '50' });
      };
      f.fill(o, o.qty);
    };
    await f.start();
    const s = await f.tick();
    assert.equal(f.dispatched.length, 1);
    if (scenario === 'tracking-asset') {
      assert.equal(f.flags.cancels, 1);
      assert.ok(f.rest.filter(v => v === 'GET accounts').length < 10);
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.ledger().owned.GATE, '10');
    }
  });
}

test('CX-KORU-GUARD 已持仓的平仓预检缺号时不发首腿，也不等私推补证', async t => {
  const f = await exchange(t);
  await f.start();
  assert.equal((await f.tick()).job?.status, 'completed');
  f.hooks.omitId = true;
  await f.start({ action: 'close' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.match(s.job.message, /持仓编号/);
  assert.equal(f.dispatched.length, 2);
  assert.equal(f.orders.length, 2);
  assert.deepEqual(s.owned, f.qty);
  assert.equal(s.owned.BINANCE, '-10');
});

test('CrossEx WS fills missing identity fields once and blocks a subsequent same-size replacement', async t => {
  const f = await exchange(t);
  await f.start();
  assert.equal((await f.tick()).job?.status, 'completed');
  // 空仓首次成交绑定身份，平仓预检必须仍能读到原号，之后才注入同量换仓。
  await f.start({ action: 'close' });
  f.flags.onMaker = o => {
    f.push('position', f.position('BINANCE'));
    f.push('position', { ...f.position('BINANCE'), position_id: '111' });
    f.fill(o, o.qty);
  };
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.match(s.job.message, /BINANCE 持仓编号或创建时间已变化/);
  assert.equal(f.dispatched.length, 3);
  assert.equal(f.orders.length, 3);
  assert.equal(s.owned.BINANCE, '-10');
});

for (const source of ['asset', 'leverage', 'invalid-position'] as const) {
  test(`CrossEx WS ${source} veto predating tracking survives a stale REST refresh and a fill during withdrawal`, async t => {
    const f = await exchange(t);
    let tracks = 0;
    f.flags.onMaker = o => {
      f.push('order', o);
      const at = Date.now() - 300;
      if (source === 'asset') f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at, payload: { ...f.asset(), available_balance: '0' } });
      else f.push('position', { ...f.position('BINANCE'), update_time: String(at), max_leverage: '1' });
      if (source === 'invalid-position') {
        f.push('position', { ...f.position('BINANCE'), update_time: String(at + 10), position_value: '10' });
        f.push('position', { ...f.position('BINANCE'), update_time: String(at + 20) });
      }
      f.flags.skipAsset = true;
      f.hooks.beforeAccount = async () => {
        // A second tracking pass without withdrawal would be quoting on the
        // stale REST budget. Make this failure bounded, even on a slow machine.
        if (++tracks === 2 && o.state === 'OPEN') f.fill(o, o.qty);
      };
    };
    f.flags.onCancel = o => { f.fill(o, '4'); f.cancel(o); };
    await f.start();
    const s = await f.tick();
    assert.equal(f.flags.cancels, 1);
    assert.equal(s.job?.status, 'review');
    assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC']);
    assert.equal(s.owned.GATE, '4');
    assert.equal(s.job?.pendingHedge?.gateFilled, '4');
  });
}

for (const age of [5999, 6000]) test(`CrossEx risk source clock at ${age} ms is independent of REST and later duplicates`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.onMaker = o => {
    const old = Date.now();
    f.push('asset', { ...f.asset(), available_balance: '0' });
    t.mock.timers.tick(age);
    f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: old, payload: f.asset() });
    f.flags.skipAsset = true;
    f.publish('BINANCE');
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.owned.GATE, '10');
  assert.equal(f.dispatched.length, age === 5999 ? 1 : 2, s.job?.message);
  assert.equal(s.owned.BINANCE, age === 5999 ? '0' : '-10');
});

test('later arrival of an older asset update cannot restore a blocked budget', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => {
    const at = Date.now();
    f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at, payload: { ...f.asset(), available_balance: '0' } });
    f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at - 1, payload: f.asset() });
    f.flags.skipAsset = true;
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(s.job?.pendingHedge?.gateFilled, '10');
  assert.equal(f.dispatched.length, 1);
});

for (const frame of ['contradictory', 'stale-position', 'stale-asset', 'zero-limit', 'valid-position', 'valid-asset'] as const) {
  test(`CrossEx WS newer ${frame} frame must qualify before relaxing the risk limit`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.onMaker = o => {
      f.flags.skipAsset = true;
      f.fill(o, o.qty);
      const at = Date.now() - (frame.startsWith('stale') ? 2000 : 20);
      if (frame.endsWith('asset')) {
        f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at, payload: { ...f.asset(), available_balance: '0' } });
        f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at + 10, payload: f.asset() });
      } else if (frame === 'zero-limit') {
        f.push('position', { ...f.position('BINANCE'), max_leverage: '0' });
      } else {
        f.push('position', { ...f.position('BINANCE'), update_time: String(at), max_leverage: '1' });
        f.push('position', { ...f.position('BINANCE'), update_time: String(at + 10),
          position_value: frame === 'contradictory' ? '10' : '0' });
      }
    };
    await f.start();
    const s = await f.tick();
    assert.equal(s.owned.GATE, '10');
    if (frame.startsWith('valid')) {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.equal(f.dispatched.length, 2);
      assert.equal(s.owned.BINANCE, '-10');
    } else {
      assert.equal(f.dispatched.length, 1);
      assert.equal(s.owned.BINANCE, '0');
      assert.equal(s.job?.status, 'review');
      assert.equal(f.ledger().job?.pendingHedge?.gateFilled, '10');
    }
  });
}

test('CrossEx WS Binance MARKET hedge completes through adverse slippage while OKX LIMIT/IOC still blocks', async t => {
  for (const short of ['BINANCE', 'OKX'] as const) {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      const at = Date.now();
      f.prices.push({
        event: 'update', channel: short === 'OKX' ? 'order_book_5' : 'order_book_20',
        result: { s: symbol(short), ts: at, b: [['9.90', '100']], a: [['9.91', '100']] },
      });
      f.fill(o, o.qty, at);
    };
    await f.start({ mode: 'rpi', short, slippageBps: '5', spreadBps: '1' });
    const s = await f.tick();
    if (short === 'BINANCE') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.equal(f.dispatched.length, 2);
      assert.equal(f.dispatched[1].type, 'MARKET');
      assert.equal('price' in f.dispatched[1], false);
      assert.equal(f.dispatched[1].time_in_force, 'IOC');
      assert.deepEqual(f.reads, [[]]);
      assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.dispatched.length, 1);
      assert.equal(s.job?.pendingHedge?.gateFilled, '10');
    }
  }
});

for (const echo of ['zero', 'avg', 'ref', 'negative'] as const) {
  test(`CrossEx WS Binance MARKET order push price echo=${echo}`, async t => {
    const f = await exchange(t);
    f.flags.onIoc = o => {
      const at = Date.now();
      f.qty.BINANCE = new D(f.qty.BINANCE).minus(o.qty).toFixed();
      Object.assign(o, {
        state: 'FILLED', executed_qty: o.qty, executed_avg_price: '9.90', update_time: String(at),
        price: echo === 'zero' ? '0' : echo === 'avg' ? '9.90' : echo === 'ref' ? '9.50' : '-9.50',
      });
      f.push('order', o);
      f.push('position', f.position('BINANCE'));
      f.push('asset', f.asset());
    };
    await f.start({ mode: 'maker', short: 'BINANCE' });
    const s = await f.tick();
    if (echo === 'negative') {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.ledger().iocEvidence?.pendingConflict, true);
    } else {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.reads, [[]]);
      assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
      const bn = s.job?.lastOrders.find(o => o.venue === 'BINANCE');
      assert.equal(bn?.orderType, 'MARKET');
      assert.equal(bn?.price, '');
      assert.equal(bn?.average, '9.9');
    }
  });
}

test('CrossEx WS Binance MARKET hedge enforces cumulative batch open capacity across increments', async t => {
  const f = await exchange(t);
  f.flags.capacity = '105';
  f.flags.onMaker = o => f.fill(o, '6');
  f.flags.onIoc = ioc => {
    const at = Date.now();
    f.qty.BINANCE = new D(f.qty.BINANCE).minus(ioc.qty).toFixed();
    Object.assign(ioc, { state: 'FILLED', executed_qty: ioc.qty, executed_avg_price: '11', update_time: String(at) });
    f.push('order', ioc);
    f.push('position', f.position('BINANCE'));
    f.push('asset', f.asset());
    if (ioc.qty === '6') setImmediate(() => f.fill(f.orders[0], '10'));
  };
  await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.match(s.job!.message, /开仓容量不足/);
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '6']]);
  assert.equal(s.job?.done, '6');
  assert.equal(s.job?.pendingHedge?.gateFilled, '4');
});

async function shrinkingMarket(t: import('node:test').TestContext, depth: string) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.onMaker = o => {
    f.push('order', o);
    setTimeout(() => {
      f.flags.maxMarket = '6';
      f.flags.depth = depth;
      t.mock.timers.tick(2600);
      f.publish('GATE');
      f.publish('BINANCE');
    }, 20);
  };
  f.flags.onCancel = o => {
    // 改限额触发的跟踪读取仍为空仓，随后撤余才满成。两片沿用同一帧深度。
    t.mock.timers.tick(1);
    f.fill(o, '10');
  };
  await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
  return f;
}

test('CX-KORU-PRIVATE 限额缩量后撤余满成，首片临发同毫秒读到减仓不得对冲', async t => {
  const f = await shrinkingMarket(t, '10');
  let readAt = 0;
  f.hooks.beforePlace = async intent => {
    if (intent.tif !== 'IOC') return;
    f.qty.GATE = '7';
    readAt = (await f.state()).account!.at;
  };
  const s = await f.tick();
  assert.equal(readAt, Number(f.orders[0].update_time));
  assert.deepEqual(f.orders.map(o => [o.type, o.executed_qty]), [['LIMIT', '10']]);
  assert.equal(f.dispatched.length, 1);
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.equal(f.ledger().job?.autoResume, undefined);
  assert.equal(s.owned.GATE, '10');
  assert.equal(s.owned.BINANCE, '0');
});

for (const depth of ['10', '8'] as const) {
  test(`CrossEx WS dynamic maxMarket shrink splits Binance MARKET hedge on same frame depth=${depth}`, async t => {
    const f = await shrinkingMarket(t, depth);
    const s = await f.tick();
    if (depth === '10') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '6'], ['MARKET', '4']]);
      assert.equal(f.dispatched.length, 3);
      assert.equal(f.rest.filter(v => v.startsWith('POST')).length, 0);
      assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '6']]);
      assert.equal(f.dispatched.length, 2);
      assert.equal(s.job?.done, '6');
      assert.equal(s.job?.pendingHedge?.gateFilled, '4');
    }
  });
}

for (const mode of ['maker', 'rpi'] as const) {
  test(`CrossEx ${mode} sends Binance before releasing Gate position and asset on open, add and reduce`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    const intents: string[] = [];
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      f.push('order', o);
    };
    f.flags.onIoc = o => {
      intents.push(f.ledger().job!.ioc!.text);
      f.fill(o, o.qty);
      // No account push exists until the real WS write has entered send().
      setImmediate(() => {
        f.push('position', f.position('GATE'));
        f.push('position', f.position('BINANCE'));
        f.push('asset', f.asset());
      });
    };
    for (const action of ['open', 'open', 'close', 'close'] as const) {
      await f.start({ mode, action });
      const s = await f.tick();
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(s.owned, f.qty);
    }
    assert.deepEqual(f.reads, [[], [], [], []]);
    assert.equal(new Set(intents).size, 4);
    assert.deepEqual(f.orders.filter(o => o.type === 'MARKET').map(o => [o.text, o.side, o.reduce_only]),
      intents.map((text, i) => [text, i < 2 ? 'SELL' : 'BUY', i < 2 ? 'false' : 'true']));
    assert.equal(f.rest.filter(r => r.startsWith('POST')).length, 0);
  });
}

test('two authenticated increments drain once without any position or asset, even when the tail precedes the first hedge fill', async t => {
  const f = await exchange(t);
  f.flags.skipPosition = f.flags.skipAsset = true;
  f.flags.onMaker = o => f.fill(o, '6');
  const progress: string[][] = [];
  f.flags.onIoc = o => {
    const job = f.ledger().job!;
    progress.push([job.makerFilled!, job.done, job.ioc!.qty]);
    if (o.qty === '6') {
      const gate = f.orders[0];
      f.fill(gate, '10', Number(gate.update_time));
      f.push('order', gate);
      const fact = { ...gate, qty: '4', transaction_id: '4001', create_time: gate.update_time };
      f.push('usertrades', fact); f.push('usertrades', fact);
    }
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(progress, [['6', '0', '6'], ['10', '6', '4']]);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  assert.deepEqual(f.reads.flat(), []);
  assert.deepEqual(s.owned, f.qty);
});

for (const scenario of ['two-fills', 'late-error', 'trade-first'] as const) {
  test(`CrossEx Binance pre-empts a blocked account poll and drains it before settlement: ${scenario}`, async t => {
    const f = await exchange(t);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let timedOut = false, checkedPending = false;
    let timer: ReturnType<typeof setTimeout>;
    t.after(() => clearTimeout(timer));
    f.flags.skipAsset = f.flags.skipPosition = true;
    f.flags.onMaker = o => {
      f.push('order', o);
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        await Promise.resolve();
        f.publish('GATE'); f.publish('BINANCE');
        if (scenario === 'trade-first') {
          f.push('usertrades', { ...o, transaction_id: '321', qty: '10', create_time: String(Date.now()) });
          setTimeout(() => f.fill(o, '10'), 5);
        } else f.fill(o, scenario === 'two-fills' ? '6' : '10');
        timer = setTimeout(() => { timedOut = true; release(); }, 1800);
        await held;
        clearTimeout(timer);
        checkedPending = f.ledger().job?.pending?.text === o.text;
        if (scenario === 'late-error') throw new Error('interrupted account failed');
      };
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (o.qty === '6') setImmediate(() => f.fill(f.orders[0], '10'));
      else setImmediate(release);
    };
    await f.start();
    const s = await f.tick();
    assert.equal(timedOut, false, 'the sends must not wait on the periodic account poll');
    assert.equal(checkedPending, true, 'retain the original identity through the poll');
    assert.equal(s.job?.status, scenario === 'late-error' ? 'review' : 'completed', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), scenario === 'two-fills' ? ['10', '6', '4'] : ['10', '10']);
    assert.deepEqual(f.reads.flat(), []);
    assert.deepEqual(s.owned, f.qty);
  });
}

for (const signal of ['third-leg', 'reduced-short', 'same-size-replacement', 'stale-rest', 'lagged-rest'] as const) {
  test(`asynchronous position verification after Binance send: ${signal}`, async t => {
    const f = await exchange(t);
    const closing = signal === 'same-size-replacement';
    if (closing) {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    f.flags.skipAsset = f.flags.skipPosition = true;
    const reads: number[] = [];
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (closing) f.ids.BINANCE = '1001';
      f.hooks.beforeAccount = async () => {
        reads.push(f.dispatched.length);
        if (signal === 'stale-rest' || signal === 'lagged-rest') {
          f.qty.GATE = signal === 'lagged-rest' && reads.length >= 3 ? '10' : reads.length === 1 ? '0' : '6';
          return;
        }
        f.hooks.beforeAccount = async () => {};
        if (closing) return;
        await delay(2);
        f.push('position', { ...f.position(signal === 'third-leg' ? 'OKX' : 'BINANCE'), position_qty: '-5', position_value: '50' });
      };
    };
    await f.start(closing ? { action: 'close', qty: '5', slice: '5' } : {});
    await f.service.tick();
    const s = f.ledger();
    assert.equal(reads[0], closing ? 4 : 2);
    assert.equal(s.job?.status, signal === 'lagged-rest' ? 'completed' : 'review', s.job?.message);
    assert.equal(f.dispatched.length, closing ? 4 : 2);
    assert.equal(s.owned.GATE, closing ? '5' : '10');
    assert.equal(s.owned.BINANCE, closing ? '-5' : '-10');
    if (signal.endsWith('rest')) assert.equal(reads.length, 3);
    assert.deepEqual(f.reads.flat(), []);
  });
}

for (const outcome of ['rest-confirms', 'rest-denies', 'budget-spent', 'asset-veto'] as const) {
  test(`CrossEx asynchronous hedge budget: ${outcome}`, async t => {
    const f = await exchange(t);
    f.flags.skipAsset = f.flags.skipPosition = true;
    f.flags.margin = '22'; // covers the two initial legs, not an adverse first execution
    const split = outcome === 'budget-spent' || outcome === 'asset-veto';
    f.flags.onMaker = o => {
      f.fill(o, split ? '6' : '10');
      if (!split) {
        // The cap can already include frozen Gate IM. Only an exact post-fill
        // account may resolve whether the conservative reserve counted it twice.
        f.flags.margin = outcome === 'rest-confirms' ? '11' : '9';
        f.push('asset', { ...f.asset(), available_balance: '11' });
      }
    };
    f.flags.onIoc = o => {
      if (!split || o.qty !== '6') { f.fill(o, o.qty); return; }
      f.qty.BINANCE = '-6';
      Object.assign(o, { state: 'FILLED', executed_qty: '6', executed_avg_price: outcome === 'budget-spent' ? '9.5' : '10', update_time: String(Date.now()) });
      f.push('order', o);
      if (outcome === 'asset-veto') f.push('asset', { ...f.asset(), available_balance: '0' });
      else f.flags.margin = '2';
      setImmediate(() => f.fill(f.orders[0], '10'));
    };
    await f.start();
    await f.service.tick();
    const s = f.ledger();
    if (outcome === 'rest-confirms') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '10']);
    } else {
      assert.equal(s.job?.status, 'review');
      assert.equal(s.job?.pendingHedge?.gateFilled, split ? '4' : '10');
      assert.deepEqual(f.orders.map(o => o.qty), split ? ['10', '6'] : ['10']);
    }
    if (outcome !== 'asset-veto') assert.ok(f.reads.at(-1)!.includes('accounts'), 'insufficient reservation requires an exact account');
    if (split) assert.deepEqual(f.reads[0], []);
  });
}

test('OKX retains its pre-send position check when a complete Gate push has no matching account pushes', async t => {
  const f = await exchange(t);
  f.flags.skipAsset = f.flags.skipPosition = true;
  await f.start({ mode: 'rpi', short: 'OKX' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.ok(f.reads[0].includes('accounts'));
  assert.deepEqual(f.orders.map(o => o.type), ['LIMIT', 'LIMIT']);
});

for (const risk of ['empty-margin', 'blocked', 'leverage', 'tier'] as const) {
  test(`CrossEx tracking ${risk} survives withdrawal and a late fill with no account pushes`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    if (risk === 'tier') {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    f.flags.onMaker = o => {
      f.push('order', o);
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        f.flags.trackRisk = risk;
        f.publish('GATE'); f.publish('BINANCE');
      };
    };
    f.flags.onCancel = o => {
      // A subsequent REST read that has not caught up cannot erase the veto.
      f.flags.trackRisk = '';
      f.fill(o, o.qty);
    };
    await f.start({ mode: 'rpi' });
    const s = await f.tick();
    assert.equal(f.flags.cancels, 1);
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(s.job?.pendingHedge?.gateFilled, '10', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.time_in_force), risk === 'tier' ? ['POC', 'IOC', 'RPI'] : ['RPI']);
  });
}

for (const scenario of ['in-flight', 'too-far', 'new-tier', 'late-budget'] as const) {
  test(`CrossEx interrupted positions distinguish the in-flight Binance order: ${scenario}`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    let resume!: () => void;
    const hold = new Promise<void>(r => { resume = r; });
    let expired = false, timeout: ReturnType<typeof setTimeout>;
    t.after(() => clearTimeout(timeout));
    f.flags.onMaker = gate => {
      f.push('order', gate);
      if (scenario === 'late-budget') f.flags.margin = '6.2';
      f.hooks.beforePositions = async () => {
        f.hooks.beforePositions = async () => {};
        await Promise.resolve();
        f.publish('GATE'); f.publish('BINANCE');
        f.fill(gate, '6');
        timeout = setTimeout(() => { expired = true; resume(); }, 1800);
        await hold;
        clearTimeout(timeout);
      };
    };
    f.flags.onIoc = o => {
      if (o.qty !== '6') { f.fill(o, o.qty); return; }
      if (scenario === 'new-tier' || scenario === 'late-budget') {
        f.fill(o, '6');
        if (scenario === 'new-tier') f.flags.trackRisk = 'tier';
        else f.flags.margin = '100000';
        setImmediate(resume);
        setTimeout(() => { if (f.orders[0].executed_qty !== '10') f.fill(f.orders[0], '10'); }, 40);
        return;
      }
      f.qty.BINANCE = scenario === 'too-far' ? '-7' : '-6';
      f.fill(f.orders[0], '10');
      resume();
      setTimeout(() => {
        f.qty.BINANCE = '-6';
        Object.assign(o, { state: 'FILLED', executed_qty: '6', executed_avg_price: '10', update_time: String(Date.now()) });
        f.push('order', o);
      }, 40);
    };
    f.flags.onCancel = o => { if (o.executed_qty !== '10') f.fill(o, '10'); };
    await f.start();
    const s = await f.tick();
    assert.equal(expired, false);
    assert.equal(s.job?.status, scenario === 'in-flight' ? 'completed' : 'review', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), scenario === 'in-flight' ? ['10', '6', '4'] : ['10', '6']);
    if (scenario !== 'in-flight') assert.equal(s.job?.pendingHedge?.gateFilled, '4');
  });
}

for (const source of ['rest-zero', 'rest-rebound', 'ws', 'late-ws'] as const) {
  test(`CrossEx a ${source} budget used by one fill cannot be spent again on the tail`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    f.flags.onMaker = gate => {
      const time_ms = Date.now();
      f.ws.push({ channel: 'asset', event: 'subscribe', time_ms,
        payload: { ...f.asset(), available_balance: source === 'ws' ? '6.2' : '100000' } });
      if (source.startsWith('rest')) f.flags.margin = '6.2';
      f.fill(gate, '6', time_ms);
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.flags.margin = source === 'rest-zero' ? '0' : '100000';
      if (o.qty === '6') setImmediate(() => {
        if (source === 'late-ws') f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: Number(o.update_time),
          payload: { ...f.asset(), available_balance: '6.2' } });
        f.fill(f.orders[0], '10');
      });
    };
    await f.start();
    const s = await f.tick();
    assert.ok(f.reads[0].includes('accounts'));
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '6']);
    assert.equal(s.job?.pendingHedge?.gateFilled, '4');
  });
}

for (const risk of ['gate-mark', 'held-short', 'gate-tier'] as const) {
  test(`CrossEx reprices the reservation at the latest mark before dispatch: ${risk}`, async t => {
    const f = await exchange(t);
    if (risk === 'held-short') {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    f.flags.gateTier = risk === 'gate-tier';
    f.flags.margin = f.flags.gateTier ? '100000' : '22';
    f.flags.skipPosition = f.flags.skipAsset = true;
    f.flags.onMaker = o => {
      const venue = risk === 'held-short' ? 'BINANCE' : 'GATE';
      const mp = risk === 'gate-tier' ? '13' : risk === 'gate-mark' ? '9.75' : '10.1';
      f.prices.push({ event: 'update', channel: 'mark_price', result: { s: symbol(venue), mp } });
      f.flags.margin = '8';
      f.fill(o, o.qty);
    };
    await f.start();
    await f.service.tick();
    const s = f.ledger();
    assert.deepEqual(f.orders.map(o => o.type), risk === 'held-short' ? ['LIMIT', 'MARKET', 'LIMIT'] : ['LIMIT']);
    assert.ok(f.reads.at(-1)!.includes('accounts'));
    assert.equal(s.job?.pendingHedge?.gateFilled, '10');
  });
}

for (const mode of ['maker', 'rpi'] as const) {
  test(`CrossEx WS ${mode} adverse book move cancels immediately and reposts in-batch with zero extra REST account reads`, async t => {
    const f = await exchange(t);
    f.flags.gateAsk = '10.08';
    f.flags.shortBid = '10.05';
    f.flags.shortAsk = '10.06';
    let restAccountsAtOrder1 = 0, order2Price = '', order1Text = '';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        order1Text = o.text;
        f.push('order', o);
        restAccountsAtOrder1 = f.rest.filter(r => r === 'GET accounts').length;
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.flags.shortAsk = '10.02';
          f.publish('BINANCE');
        }, 20);
      } else {
        order2Price = o.price;
        assert.equal(f.orders[0].state, 'CANCELLED');
        assert.notEqual(o.text, order1Text);
        assert.ok(Number(o.price) < Number(f.orders[0].price));
        assert.equal(f.rest.filter(r => r === 'GET accounts').length, restAccountsAtOrder1, '0 成交追价重挂不得触发额外 REST account 读取');
        f.fill(o, o.qty);
      }
    };
    const started = performance.now();
    await f.start({ mode, qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.ok(order2Price);
    assert.equal(f.flags.cancels, 1);
    assert.ok(performance.now() - started < 3000, '批内追价不应等待 60s intervalSec');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  });
}
