import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { D } from '../src/crossex/guards.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { conflict } from '../src/crossex/ledger.ts';
import { type Row, symbol, result, exchange } from './crossex-ws-fixture.ts';

for (const mode of ['maker', 'rpi'] as const) {
  test('#245 CrossEx ' + mode + ' 重报价后意图已落盘，WS 临发与 REST 回退跨批界均不发送', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (const rest of [false, true]) {
      let reservations = 0, released = 0, repriced = false, pendingText: string | undefined;
      const f = await exchange(t, undefined, {
        checkL205(input) {
          if (!input.reserve) return;
          if (++reservations === 2) {
            f.flags.shortBid = '10.04';
            f.publish('BINANCE');
            repriced = true;
          }
          return () => { released++; };
        },
      });
      f.flags.onMaker = o => {
        f.push('order', o);
        if (f.orders.length === 1) t.mock.timers.tick(179_900);
        else f.fill(o, o.qty);
      };
      f.flags.onCancel = o => {
        f.cancel(o);
        f.publish('GATE');
        f.publish('BINANCE');
        // 私有流在临发检查前读取缓冲区。非空时同一意图改走 REST 发送守卫。
        Object.defineProperty(f.ws, 'bufferedAmount', { get() {
          pendingText = f.service.readonlyState().job?.pending?.text;
          t.mock.timers.tick(rest ? 101 : 100);
          return rest ? 1 : 0;
        } });
      };
      await f.start({ mode });
      const s = await f.tick();
      assert.ok(repriced && pendingText && pendingText !== f.orders[0].text, s.job?.message);
      assert.equal(reservations, 3);
      assert.equal(released, reservations);
      assert.equal(f.dispatched.length, 1);
      assert.ok(!f.rest.includes('POST orders'));
      assert.equal(s.job?.pending, null);
      assert.equal(s.job?.done, '0');
    }
  });

  test('#245 CrossEx WS ' + mode + ' 普通续挂只占用剩余 100ms，撤单期间的末笔成交照常对冲', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const start = Date.now(), placed: number[] = [], cancelled: number[] = [];
    const f = await exchange(t, undefined, { pause: async ms => { if (placed.length > 1) t.mock.timers.tick(ms); } });
    f.flags.onMaker = o => {
      placed.push(Date.now() - start);
      f.push('order', o);
      if (placed.length === 1) t.mock.timers.tick(179_900);
    };
    f.flags.onCancel = o => {
      cancelled.push(Date.now() - start);
      if (placed.length === 2 && mode === 'maker') f.fill(o, '2');
      f.cancel(o);
      f.publish('GATE');
      f.publish('BINANCE');
    };
    await f.start({ mode });
    const s = await f.tick();
    assert.deepEqual(placed, [0, 179_900], s.job?.message);
    assert.deepEqual(cancelled, [179_900, 180_000]);
    assert.equal(s.job?.pending, null);
    assert.deepEqual(f.orders.filter(o => o.time_in_force === 'IOC').map(o => o.qty), mode === 'maker' ? ['2'] : []);
    assert.equal(s.job?.done, mode === 'maker' ? '2' : '0', s.job?.message);
  });
}

test('CrossEx WS 普通 Maker 并列买一保排位，外部买价超过后只多报一档', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateBid = '9.99';
  f.flags.gateAsk = '10';
  f.flags.onMaker = o => {
    if (f.orders.length === 1) {
      f.push('order', o);
      f.flags.gateBid = o.price;
      f.publish('GATE');
      f.flags.shortBid = '10.05';
      f.publish('BINANCE');
      setTimeout(() => {
        t.mock.timers.tick(320);
        f.publish('BINANCE');
        f.flags.gateBid = '9.994';
        f.publish('GATE');
        t.mock.timers.tick(160);
        f.publish('GATE');
      }, 30);
    } else f.fill(o, o.qty);
  };
  await f.start();
  const state = await f.tick();
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.deepEqual(f.orders.map(o => [o.exchange_type, o.price, o.qty]), [
    ['GATE', '9.991', '10'], ['GATE', '9.995', '10'], ['BINANCE', undefined, '10'],
  ]);
  assert.equal(f.flags.cancels, 1);
});

test('CrossEx WS 低挂错过首波限价卖单，静盘追价后才在下一波配对', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateBid = '9.99';
  f.flags.gateAsk = '10';
  const start = Date.now();
  const waves: [number, string, string][] = [];
  function offer(o: Row, at: number) {
    t.mock.timers.tick(start + at - Date.now());
    const taken = new D(o.price).gte('9.999') ? o.qty : '0';
    waves.push([Date.now() - start, o.price, taken]);
    if (taken !== '0') f.fill(o, taken);
  }
  f.flags.onMaker = o => {
    if (f.orders.length === 1) {
      f.push('order', o);
      offer(o, 100);
      setTimeout(() => {
        t.mock.timers.tick(1110);
        f.publish('GATE');
        f.publish('BINANCE');
      }, 30);
      setTimeout(() => t.mock.timers.tick(200), 230);
    } else offer(o, 1550);
  };
  await f.start();
  const state = await f.tick();
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.deepEqual(waves, [[100, '9.991', '0'], [1550, '9.999', '10']]);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual([state.job?.done, Date.now() - start], ['10', 1550]);
});

test('CrossEx WS favorable chase ignores sub-150ms flicker and chases sustained move after dwell+debounce', async t => {
  // 1. 瞬时 1-tick 抖动在 150ms 内回落 -> 0 撤单 0 重挂
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.02';
    f.flags.shortAsk = '10.03';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.05';
        f.publish('BINANCE');
        setTimeout(() => {
          f.flags.shortBid = '10.02';
          f.publish('BINANCE');
          setTimeout(() => f.fill(o, o.qty), 200);
        }, 40);
      }, 320);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(f.flags.cancels, 0);
    assert.equal(f.orders.length, 2);
  }
  // 2. 持续有利偏移满足最小驻留与防抖 -> 撤单核实并以更高挂单价重挂（零额外 REST account）
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.02';
    f.flags.shortAsk = '10.03';
    let placedAt = 0, cancelElapsed = 0, restAccountsBefore = 0, gateCount = 0;
    f.flags.onCancel = o => {
      cancelElapsed = performance.now() - placedAt;
      f.cancel(o);
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        placedAt = performance.now();
        f.push('order', o);
        restAccountsBefore = f.rest.filter(r => r === 'GET accounts').length;
        setTimeout(() => {
          f.flags.shortBid = '10.06';
          f.publish('BINANCE');
        }, 50);
      } else {
        assert.ok(Number(o.price) > Number(f.orders[0].price), '有利追价应抬高开仓买单挂价');
        assert.equal(f.rest.filter(r => r === 'GET accounts').length, restAccountsBefore);
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.ok(cancelElapsed >= 250 && cancelElapsed < 2500, '追价须遵守最小驻留与防抖: ' + cancelElapsed + 'ms');
  }
});

test('CrossEx WS partial fill + adverse chase reposts remainder in-batch, enforces intervalSec between batches, and pairs 1:N', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  f.flags.shortAsk = '10.06';
  let gateCount = 0, restAccountsAfterFill = 0;
  let parallelRefresh = false;
  f.flags.onCancel = o => {
    f.cancel(o);
    const start = f.rest.length;
    f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await new Promise<void>(resolve => setImmediate(resolve));
      parallelRefresh = f.rest.slice(start).includes('GET rule/open_capacity');
    };
  };
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.fill(o, '4');
    } else {
      assert.equal(o.qty, '6');
      assert.notEqual(o.text, f.orders[0].text);
      assert.ok(f.rest.filter(r => r === 'GET accounts').length > restAccountsAfterFill, '部分成交后重挂前必做 REST 核仓');
      f.fill(o, '6');
    }
  };
  f.flags.onIoc = ioc => {
    f.fill(ioc, ioc.qty);
    if (ioc.qty === '4') {
      restAccountsAfterFill = f.rest.filter(r => r === 'GET accounts').length;
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 20);
    }
  };
  await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 60 });
  const beforeTick = Date.now();
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job?.done, '10');
  assert.equal(gateCount, 2);
  assert.ok(parallelRefresh, '核仓还在等待时应已开始强刷余量');
  assert.ok(s.job!.nextAt! - beforeTick >= 55_000, '满批后仍应遵守批间 60s intervalSec');
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  const analysis = analyzeCrossExHistory(s.job!.lastOrders, []);
  assert.equal(analysis.pairs.length, 2);
  assert.equal(analysis.unmatched.length, 0);
});

test('CrossEx WS 部成撤余核仓慢，补读新盘时推送可用额降为零，绝不按旧余额续挂', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let tightened = false;
  f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setTimeout(() => {
      f.flags.shortBid = '10.01';
      f.publish('BINANCE');
    }, 20);
  };
  f.flags.onCancel = o => {
    f.cancel(o);
    f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(1100);
      f.hooks.onDepthRead = () => {
        f.hooks.onDepthRead = () => {};
        tightened = true;
        f.push('asset', { ...f.asset(), available_balance: '0' });
      };
    };
  };
  await f.start();
  await f.service.tick();
  const s = f.ledger();
  assert.ok(tightened, '必须触发核仓后重新取盘');
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '4']);
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.match(s.job?.message ?? '', /保证金不足/);
  assert.deepEqual(s.owned, { GATE: '4', BINANCE: '-4', OKX: '0' });
});

test('CrossEx WS 并行预取的 REST 盘在滞留重试期间过期，核仓后补读再挂', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let books = 0;
  f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setTimeout(() => {
      f.flags.shortBid = '10.01';
      f.publish('BINANCE');
    }, 20);
  };
  f.flags.onCancel = o => {
    f.cancel(o);
    t.mock.timers.tick(1100);
    f.hooks.onDepthRead = () => { books++; };
    f.hooks.openOrders = () => {
      f.hooks.openOrders = active => active;
      return [{ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
    };
    f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(6100);
      f.flags.shortBid = '9.99';
    };
  };
  await f.start();
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(s.job?.done, '10');
  assert.ok(books >= 2);
  assert.deepEqual(f.orders.filter(o => o.exchange_type === 'GATE').map(o => o.price), ['10.048', '9.989']);
});

test('CrossEx WS hedge takes strict priority over voluntary chase when fill and favorable tick arrive together', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.02';
  f.flags.shortAsk = '10.03';
  const events: string[] = [];
  let gateCount = 0;
  f.hooks.onCancelSend = () => events.push('cancel');
  f.hooks.onPlaceSend = p => { if (p.time_in_force === 'IOC') events.push('hedge-' + p.qty); };
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.06';
        f.publish('BINANCE');
        f.fill(o, '4');
      }, 320);
    } else {
      assert.equal(o.qty, '6');
      f.fill(o, '6');
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(events[0], 'hedge-4', '对冲必须严格早于主动追价撤单: ' + JSON.stringify(events));
});

for (const risk of ['available', 'leverage'] as const) {
  test(`CrossEx WS cross-sub-order ${risk} limit blocks repost even on 0-fill base reuse`, async t => {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        if (risk === 'available') {
          f.flags.asset = '0';
          f.flags.margin = '0';
          f.push('asset', { ...f.asset(), available_balance: '0' });
        } else {
          f.push('position', { ...f.position('GATE'), max_leverage: '1' });
        }
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.equal(f.flags.cancels, 1);
    assert.equal(f.orders.length, 1, '风控触发撤单后不得续挂第 2 单');
    assert.deepEqual(s.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  });
}

test('CrossEx WS cross-sub-order cancel-fill race hedges before repost, tolerates late duplicate, and rejects contradiction', async t => {
  // 1. 撤单竞态成交 4 股 + 对冲结清后重挂 6 股，期间收到第 1 单迟到合法 CANCELLED 副本不误报
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstFinal: Row | undefined;
    f.flags.onCancel = o => {
      f.fill(o, '4');
      o.state = 'CANCELLED';
      o.update_time = String(Date.now());
      firstFinal = { ...o };
      f.push('order', o);
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 20);
      } else {
        assert.equal(o.qty, '6');
        assert.equal(f.orders.filter(x => x.time_in_force === 'IOC' && x.state === 'FILLED').length, 1, '第 1 单对冲必须先结清再重挂第 2 单');
        f.push('order', firstFinal!);
        f.fill(o, '6');
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }
  // 2. 第 1 单 0 成交撤单后，第 2 单挂单期间收到第 1 单矛盾成交帧 -> review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 20);
      } else {
        f.push('order', o);
        setTimeout(() => {
          f.push('order', { ...f.orders[0], state: 'FILLED', executed_qty: '10', executed_avg_price: f.orders[0].price, update_time: String(Date.now()) });
        }, 20);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(gateCount, 2);
  }
});

test('CrossEx WS waitForRequote recovers when depth returns and vetoes immediately on external position', async t => {
  // 1. 深度暂薄进入 waitForRequote，WS 恢复深度后自动重挂并成交
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.depth = '2';
          f.publish('BINANCE');
          setTimeout(() => {
            f.flags.depth = '1000';
            f.publish('BINANCE');
          }, 120);
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
  }
  // 2. waitForRequote 期间出现第三腿外部仓位 -> 立即阻断重挂并转 review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      f.push('order', o);
      setTimeout(() => {
        f.flags.depth = '2';
        f.publish('BINANCE');
        setTimeout(() => {
          f.qty.OKX = '-3';
          f.push('position', { ...f.position('OKX'), position_qty: '-3', position_value: '30' });
        }, 80);
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(gateCount, 1);
  }
});

test('CrossEx WS Gate POC 明确触价后等待满 5 秒，原号复核、查仓和新报价后只对冲一次', async t => {
  const f = await exchange(t);
  let fourthAt = 0, fifthAt = 0, restStart = 0;
  f.flags.onMaker = o => {
    if (f.orders.length <= 4) {
      Object.assign(o, { state: 'REJECT', reason: 'label: ORDER_POC_IMMEDIATE, message: order price 9.999 while counter price 9.999' });
      f.push('order', o);
      if (f.orders.length === 4) {
        fourthAt = performance.now();
        restStart = f.rest.length;
        f.flags.shortBid = '9.97';
      }
    } else {
      fifthAt = performance.now();
      f.fill(o, o.qty);
    }
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.ok(fourthAt > 0 && fifthAt - fourthAt >= 4990);
  assert.equal(s.job?.done, '10');
  assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC', 'POC', 'POC', 'POC', 'POC', 'IOC']);
  assert.ok(Number(f.orders[4].price) < Number(f.orders[3].price));
  const reads = f.rest.slice(restStart);
  const detail = 'GET orders/' + f.orders[3].order_id;
  assert.equal(reads.filter(r => r === detail).length, 2);
  const after = reads.slice(reads.lastIndexOf(detail) + 1);
  assert.ok(after.includes('GET positions') && after.includes('GET open_orders') && after.includes('GET rule/open_capacity'));
});

for (const leg of ['POC', 'IOC']) test('CrossEx WS 断线前 ' + leg + ' 已报 FAIL，REST 不得用相反终态放行续单', async t => {
  const f = await exchange(t);
  const failed = (o: Row) => {
    f.push('order', { ...o, state: 'FAIL', reason: 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR' });
    f.ws.close(1006);
    if (leg === 'POC') o.state = 'CANCELLED';
    else f.fill(o, o.qty);
  };
  if (leg === 'POC') f.flags.onMaker = o => { if (f.flags.login === 1) failed(o); else f.fill(o, o.qty); };
  else f.flags.onIoc = failed;
  await f.start({ qty: '20', slice: '10' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.equal(leg === 'POC' ? s.pendingConflict : s.iocConflict, true);
  assert.equal((leg === 'POC' ? s.job.pending : s.job.ioc)?.text, f.orders.at(-1)!.text);
  assert.equal(f.flags.login, 1);
  assert.equal(f.orders.length, leg === 'POC' ? 1 : 2);
});

test('CrossEx WS 触价和风控拒单证据相互矛盾时保留原号，不重挂', async t => {
  for (const wsFirst of [true, false]) {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      const post = 'label: ORDER_POC_IMMEDIATE, message: order price 9.999 while counter price 9.999';
      const risk = 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR';
      o.state = 'REJECT';
      o.reason = wsFirst ? risk : post;
      f.push('order', { ...o, reason: wsFirst ? post : risk });
    };
    await f.start();
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(s.job.pending?.text, f.orders[0].text);
    assert.equal(s.pendingConflict, true);
    assert.equal(f.dispatched.length, 1);
  }
});

test('CrossEx WS entry Post-Only bounce retries up to 3 times, pauses on 4th, and pauses immediately after 2s', async t => {
  // 1. 连续 3 次入场触价撤单后第 4 次成功成交
  {
    const f = await exchange(t);
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount <= 3) setTimeout(() => f.cancel(o), 5);
      else f.fill(o, o.qty);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 4);
  }
  // 2. 连续 4 次入场触价撤单 -> paused（不进入 review）
  {
    const f = await exchange(t);
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      setTimeout(() => f.cancel(o), 5);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job!.message, /连续触价撤单/);
    assert.equal(gateCount, 4);
  }
  // 3. 挂单驻留超过 2s 后被外部撤销 -> 首撤立即 paused，不视作入场反弹重试
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      f.push('order', o);
      setTimeout(() => {
        t.mock.timers.tick(2500);
        f.cancel(o);
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job!.message, /提前结束/);
    assert.equal(gateCount, 1);
  }
});

test('CrossEx WS concurrent pause interrupts waitForRequote immediately without waiting 15s', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  const jobId = await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  f.flags.onMaker = o => {
    f.push('order', o);
    setTimeout(() => {
      f.flags.depth = '2';
      f.publish('BINANCE');
      setTimeout(() => { void f.pause(jobId); }, 80);
    }, 20);
  };
  const started = performance.now();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(f.orders.length, 1);
  assert.ok(performance.now() - started < 2000, 'pause 必须立即打断 15s waitForRequote');
});

test('CrossEx WS per-sub-order L205 quota reserves, releases on cancel/fill, and pauses cleanly on refusal', async t => {
  // 1. 两次子单各自独立预留与释放
  {
    let reserves = 0, releases = 0, gateCount = 0;
    const f = await exchange(t, undefined, {
      checkL205: input => {
        if (!input.reserve) return;
        reserves++;
        return () => { releases++; };
      },
    });
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(reserves, 2);
    assert.equal(releases, 2);
  }
  // 2. 第 2 子单被 L205 拒放 -> 平滑暂停（不转 review）
  {
    let reserves = 0, releases = 0;
    const f = await exchange(t, undefined, {
      checkL205: input => {
        if (!input.reserve) return;
        reserves++;
        if (reserves === 2) throw conflict('同账户开仓配额已占满');
        return () => { releases++; };
      },
    });
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job!.message, /配额已占满/);
    assert.equal(reserves, 2);
    assert.equal(releases, 1);
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx WS sub-order gap crash recovery (inBatch=true, pending=null) reconciles to paused without auto-placing', async t => {
  const f = await exchange(t);
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  f.mutateLedger(l => {
    l.inBatch = true;
    l.job!.pending = null;
    l.job!.ioc = null;
  });
  f.restart();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(f.ledger().inBatch, false);
  assert.equal(f.orders.length, 0);
});

test('KORU 分批开仓部分成交后临发换盘超过三次仍在原批内恢复，不重复对冲', async t => {
  let holds = 0, checks = 0;
  const f = await exchange(t, undefined, { checkL205(input) {
    if (!input.reserve) return;
    holds++;
    checks++;
    if (checks >= 2 && checks <= 5) f.publish('BINANCE');
    return () => { holds--; };
  } });
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let first = true;
  f.flags.onMaker = o => {
    if (!first) return f.fill(o, o.qty);
    first = false;
    f.fill(o, '4');
    setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 40);
  };
  await f.start({ qty: '20' });
  await f.service.tick();
  const state = f.ledger();
  assert.equal(state.job!.status, 'running', state.job!.message);
  assert.equal(state.job!.done, '10');
  assert.equal(holds, 0);
  assert.equal(checks, 6);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '4', '6', '6']);
});

test('CrossEx WS sub-order pre-send book tick seamlessly reprices in-batch and genuine WS rejection pauses cleanly', async t => {
  // 1. 续单临发前公网盘口更新（prices.guard 触发）：自动按最新盘口重算并继续批内重挂，不暂停不进 review
  {
    let l205Calls = 0;
    let fRef: Awaited<ReturnType<typeof exchange>> | undefined;
    const f = await exchange(t, undefined, {
      checkL205: input => {
        if (!input.reserve) return;
        l205Calls++;
        // 子单 #2 刚算完价准备发单时插入一帧公网盘口更新，触发 nextGuard 临发盘口变化
        if (l205Calls === 2 && fRef) {
          fRef.flags.shortBid = '10.04';
          fRef.publish('BINANCE');
        }
        return () => {};
      },
    });
    fRef = f;
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 30);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.equal(l205Calls, 3);
    const gateOrders = f.orders.filter(o => o.exchange_type === 'GATE');
    assert.equal(gateOrders.length, 2);
    assert.ok(Number(gateOrders[1].price) > 10.01, 'sub-order #2 should reprice to 10.04-based target');
  }
  // 2. 子单 #1 部分成交并对冲完成后，子单 #2 收到交易所明确 WS 拒单（100002）：双腿齐平且未发单，应干净进入 paused 而非 review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.fill(o, '4');
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
          // 下一次 Gate POC place_order 返回明确拒单（不影响对冲 IOC）
          f.flags.denied = 'POC';
        }, 40);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.equal(f.ledger().inBatch, false);
    assert.equal(s.job?.done, '4');
    assert.equal(f.qty.GATE, '4');
    assert.equal(f.qty.BINANCE, '-4');
  }
});

test('CrossEx WS tight margin 0-2s deducts unfrozen Gate orderIM: 0ms risk cancel on mark jump & chase downgrade to hold', async t => {
  // 1. 路径 A：挂单前 available=21.5（扣掉 Gate orderIM≈10.15 后真实剩余≈11.35）；0-2s 内空腿 mark 跳至 10.8 需≈18.9，
  //    处于 (11.35, 21.5) 区间：若不扣冻结 IM 会误判 hold；修正后必须 0ms 立即撤单并暂停
  {
    const f = await exchange(t);
    f.flags.margin = '21.5';
    f.flags.asset = '21.5';
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.01';
    let jumpAt = 0, cancelAt = 0;
    f.hooks.onCancelSend = at => { if (jumpAt && !cancelAt) cancelAt = at; };
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        jumpAt = performance.now();
        f.prices.push({ event: 'update', channel: 'mark_price', time_ms: Date.now(), result: { s: symbol('BINANCE'), mp: '10.8' } });
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', spreadBps: '10', slippageBps: '5', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.ok(cancelAt > 0 && cancelAt - jumpAt < 150, `expected 0ms risk cancel, got ${cancelAt - jumpAt}ms`);
    assert.equal(f.flags.cancels, 1);
  }
  // 2. 路径 B：available=21.0（扣掉 orderIM≈10.15 后≈10.85），t=320ms 空腿买一抬至 10.20 使追价增量需求≈12.43 ∈ (10.85, 21.0)；
  //    必须安全降级为 hold 不撤安全挂单，并在随后成交完成
  {
    const f = await exchange(t);
    f.flags.margin = '21.0';
    f.flags.asset = '21.0';
    f.flags.gateAsk = '10.30';
    f.flags.shortBid = '10.01';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.20';
        f.publish('BINANCE');
      }, 320);
      setTimeout(() => {
        assert.equal(f.flags.cancels, 0, 'tight-margin chase should downgrade to hold instead of cancelling');
        f.fill(o, o.qty);
      }, 600);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', spreadBps: '10', slippageBps: '5', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(f.flags.cancels, 0);
    assert.equal(f.orders.filter(o => o.exchange_type === 'GATE').length, 1);
  }
});

test('CrossEx WS high-frequency public WS pushes do not short-circuit sleepBatch 250ms repost throttle', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  const gateSendTimes: number[] = [];
  f.hooks.onPlaceSend = (payload, at) => {
    if (payload.symbol.startsWith('GATE_')) gateSendTimes.push(at);
  };
  let flood: ReturnType<typeof setInterval> | undefined;
  t.after(() => { if (flood) clearInterval(flood); });
  let gateCount = 0;
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
        // 撤单后持续每 15ms 推送公网盘口，验证 sleepBatch 不会被行情帧提前唤醒
        flood = setInterval(() => { f.publish('BINANCE'); f.publish('GATE'); }, 15);
      }, 20);
    } else {
      if (flood) { clearInterval(flood); flood = undefined; }
      f.fill(o, o.qty);
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(gateSendTimes.length, 2);
  assert.ok(gateSendTimes[1] - gateSendTimes[0] >= 220, `repost gap was ${gateSendTimes[1] - gateSendTimes[0]}ms (<250ms throttle)`);
});

test('CrossEx WS spread-or-depth withdraws in 0ms even when needsProtection is true', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let dropAt = 0, cancelAt = 0;
  f.hooks.onCancelSend = at => { if (dropAt && !cancelAt) cancelAt = at; };
  f.flags.onMaker = o => {
    f.push('order', o);
    setTimeout(() => {
      // 推进时间超过 2500ms 使 needsProtection(plan) 为 true，并拉长后续 REST 账户读取确保撤单未等 REST
      t.mock.timers.tick(2600);
      f.hooks.beforeAccount = () => delay(250);
      f.flags.depth = '0.1';
      dropAt = performance.now();
      f.publish('GATE');
      f.publish('BINANCE');
      setTimeout(() => {
        f.flags.depth = '10000';
        f.publish('BINANCE');
      }, 120);
    }, 20);
  };
  let filled = false;
  const origOnMaker = f.flags.onMaker;
  f.flags.onMaker = o => {
    if (!filled && f.orders.filter(x => x.exchange_type === 'GATE').length === 1) origOnMaker(o);
    else { filled = true; f.fill(o, o.qty); }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.ok(cancelAt > 0 && cancelAt - dropAt < 80, `expected 0ms depth withdraw, got ${cancelAt - dropAt}ms`);
});

test('CrossEx WS waitForRequote throttles REST fallback on single-leg WS flood and exits fast on streamDisabled', async t => {
  // 1. 单腿高频推送 + 另一腿超过 750ms 未推：waitForRequote 不得产生 REST 风暴，盘口恢复后正常完成
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let restDuringWait = 0;
    let counting = false;
    let gateCount = 0;
    let flood: ReturnType<typeof setInterval> | undefined;
    t.after(() => { if (flood) clearInterval(flood); });
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.depth = '0.1';
          f.publish('BINANCE');
          // 推进 850ms 让 GATE snapshot 超过 750ms 阈值，同时高频推送 BINANCE（每 20ms 一帧，共 ~12 帧）
          setTimeout(() => {
            t.mock.timers.tick(850);
            const startRest = f.rest.length;
            counting = true;
            let ticks = 0;
            flood = setInterval(() => {
              ticks++;
              f.publish('BINANCE');
              if (ticks >= 10) {
                clearInterval(flood!);
                flood = undefined;
                if (counting) { restDuringWait = f.rest.length - startRest; counting = false; }
                f.flags.depth = '10000';
                f.publish('GATE');
                f.publish('BINANCE');
              }
            }, 20);
          }, 300);
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.ok(restDuringWait <= 6, `expected bounded REST calls during single-leg flood, got ${restDuringWait}`);
  }
  // 2. waitForRequote 期间私有流遇到非冲突解析失败（streamDisabled=true，socket 未断）：应立即退出暂停，不等 15s
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let disabledAt = 0;
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.depth = '0.1';
        f.publish('BINANCE');
        setTimeout(() => {
          disabledAt = performance.now();
          // 非冲突私有仓位畸形帧触发 position() 结构校验失败 -> invalidate(true) 置 streamDisabled=true 但不触发 lost()
          f.ws.push({ channel: 'position', event: 'subscribe', time_ms: Date.now(), payload: { ...f.position('BINANCE'), position_id: 'bad' } });
        }, 320);
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    const exitMs = performance.now() - disabledAt;
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.ok(disabledAt > 0 && exitMs < 1000, `expected fast exit on streamDisabled, took ${exitMs}ms`);
  }
});

test('CrossEx WS nextGuard account snapshot expiry reprices cleanly instead of review', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let l205Calls = 0;
  let fRef: Awaited<ReturnType<typeof exchange>> | undefined;
  const f = await exchange(t, undefined, {
    checkL205: input => {
      if (!input.reserve) return;
      l205Calls++;
      // 子单 #2 临发前推进时钟 6500ms 使 readyAccount.at 过期（无持仓冲突）
      if (l205Calls === 2 && fRef) {
        t.mock.timers.tick(6500);
        fRef.publish('GATE');
        fRef.publish('BINANCE');
      }
      return () => {};
    },
  });
  fRef = f;
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let gateCount = 0;
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 20);
    } else {
      f.fill(o, o.qty);
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.notEqual(s.job?.status, 'review', s.job?.message);
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(gateCount, 2);
});

test('CrossEx WS in-batch auto-chasing covers OKX IOC short leg and close-direction chasing', async t => {
  // 1. OKX 限价 IOC 空腿：部分成交对冲后有利追价并完成剩余量
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.01';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.fill(o, '4');
        setTimeout(() => {
          f.flags.shortBid = '10.06';
          f.publish('OKX');
        }, 340);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', short: 'OKX', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    const gateOrders = f.orders.filter(o => o.exchange_type === 'GATE');
    assert.equal(gateOrders[1].qty, '6');
    assert.ok(Number(gateOrders[1].price) > Number(gateOrders[0].price));
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '0', OKX: '-10' });
  }
  // 2. 平仓方向（action: close）：先建 10 股对冲仓，再平仓批内不利 0ms 撤单 + 有利追价 + 部分成交续追平齐
  {
    const f = await exchange(t);
    await f.start({ mode: 'maker', action: 'open', qty: '10', slice: '10', intervalSec: 60 });
    const opened = await f.tick();
    assert.equal(opened.job?.status, 'completed', opened.job?.message);
    assert.deepEqual(opened.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });

    f.flags.gateBid = '9.90';
    f.flags.gateAsk = '9.91';
    f.flags.shortBid = '9.98';
    f.flags.shortAsk = '10.00';
    let closeGateCount = 0;
    f.flags.onMaker = o => {
      closeGateCount++;
      if (closeGateCount === 1) {
        f.push('order', o);
        // 平仓不利方向：空腿卖一上涨 -> 0ms 立即撤单
        setTimeout(() => {
          f.flags.shortBid = '10.03';
          f.flags.shortAsk = '10.05';
          f.publish('BINANCE');
        }, 20);
      } else if (closeGateCount === 2) {
        f.fill(o, '4');
        // 平仓有利方向：空腿卖一下跌 -> 过 300ms 驻留后追价下移卖单
        setTimeout(() => {
          f.flags.shortBid = '9.94';
          f.flags.shortAsk = '9.96';
          f.publish('BINANCE');
        }, 340);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', action: 'close', qty: '10', slice: '10', intervalSec: 60 });
    const closed = await f.tick();
    assert.equal(closed.job?.status, 'completed', closed.job?.message);
    assert.equal(closeGateCount, 3);
    const closeGates = f.orders.filter(o => o.exchange_type === 'GATE' && o.side === 'SELL');
    assert.equal(closeGates.length, 3);
    assert.ok(Number(closeGates[1].price) > Number(closeGates[0].price), 'adverse repost should move sell price higher');
    assert.ok(Number(closeGates[2].price) < Number(closeGates[1].price), 'favorable close chase should move sell price lower');
    assert.equal(closeGates[2].qty, '6');
    assert.deepEqual(closed.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  }
});

if (process.env.CROSSEX_WS_BENCH === '1') test('CrossEx WS auto-chasing adverse cancel & repost latency benchmark', async t => {
  const cancelLatencies: number[] = [], repostLatencies: number[] = [];
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let adverseAt = 0, cancelDoneAt = 0;
  f.hooks.onCancelSend = at => {
    if (adverseAt) { cancelLatencies.push(at - adverseAt); adverseAt = 0; }
  };
  f.hooks.onPlaceSend = (payload, at) => {
    if (payload.symbol.startsWith('GATE_') && cancelDoneAt) {
      repostLatencies.push(at - cancelDoneAt);
      cancelDoneAt = 0;
    }
  };
  for (let i = 0; i < 8; i++) {
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onCancel = o => {
      f.cancel(o);
      cancelDoneAt = performance.now();
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        // 驻留 260ms 绕过 250ms 重挂最小间隔，测量纯撤单确认到新单发出的延迟。
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          adverseAt = performance.now();
          f.publish('BINANCE');
        }, 260);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: i % 2 === 0 ? 'maker' : 'rpi', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
  }
  const pct = (arr: number[], p: number) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.ceil(p * s.length) - 1];
  };
  assert.equal(cancelLatencies.length, 8);
  assert.equal(repostLatencies.length, 8);
  t.diagnostic('auto-chase benchmark ms: ' + JSON.stringify({
    cancelP50: pct(cancelLatencies, 0.5).toFixed(2),
    cancelP95: pct(cancelLatencies, 0.95).toFixed(2),
    repostP50: pct(repostLatencies, 0.5).toFixed(2),
    repostP95: pct(repostLatencies, 0.95).toFixed(2),
  }));
  assert.ok(pct(cancelLatencies, 0.95) < 50, 'adverse cancel P95 exceeded 50ms');
  assert.ok(pct(repostLatencies, 0.95) < 100, 'repost P95 exceeded 100ms');
});
