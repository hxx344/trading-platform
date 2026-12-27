import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { D } from '../src/crossex/guards.ts';
import { flat, type Ledger } from '../src/crossex/ledger.ts';
import { type Row, type Sim, uid, symbol, exchange, bookTicker } from './crossex-ws-fixture.ts';

function repeated(f: Sim, step: number) {
  let gate: Row;
  const advance = () => {
    f.publish('BINANCE');
    f.publish('GATE');
    f.fill(gate, String(Number(gate.executed_qty) + step));
  };
  f.flags.onMaker = o => { gate = o; advance(); };
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (gate.executed_qty !== gate.qty) setImmediate(advance);
  };
}

test('CrossEx WS same batch drains sequential increments and retains the original intent through every send', async t => {
  const f = await exchange(t);
  repeated(f, 1);
  const send = f.flags.onIoc;
  const durable: Ledger[] = [];
  f.flags.onIoc = o => { durable.push(f.ledger()); send(o); };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(durable.length, 10);
  for (const [i, l] of durable.entries()) {
    assert.equal(l.job?.pending?.text, f.orders[0].text);
    assert.equal(l.job?.makerFilled, String(i + 1));
    assert.equal(l.job?.done, String(i));
    assert.equal(l.job?.ioc?.text, f.orders[i + 1].text);
    assert.equal(l.job?.ioc?.qty, '1');
  }
  assert.deepEqual(f.reads.flat(), []);
});

// 同一份替身也可在旧版运行。虚拟时钟只代表给定盘口和对手单的到达时间，成交后发送计时用 performance.now。
if (process.env.CROSSEX_WS_BENCH === '1') for (const action of ['open', 'close'] as const) {
  for (const flow of ['wide', 'limit', 'jump']) test(`CrossEx WS KORU paired waves ${action} ${flow}`, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t), closing = action === 'close';
    const params = { qty: '200', slice: '200', spreadBps: '0', intervalSec: 10 };
    if (closing) {
      await f.start(params);
      assert.equal((await f.tick()).job?.status, 'completed');
      t.mock.timers.tick(1000);
    }
    const offset = f.orders.length, start = Date.now();
    Object.assign(f.flags, { gateBid: '6.942', gateAsk: '6.949', shortBid: '6.945', shortAsk: '6.946' });
    let resting: Row | undefined, filledAt: number | undefined;
    f.flags.onMaker = order => { resting = order; f.push('order', order); };
    f.flags.onCancel = order => { resting = undefined; f.cancel(order); };
    await f.start({ action, ...params });
    const running = f.tick();
    const advance = async (at: number, publish = true) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(start + at - Date.now());
      if (publish) { f.publish('GATE'); f.publish('BINANCE'); }
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    function wave(limit: string) {
      if (!resting || filledAt !== undefined) return;
      if (closing ? new D(resting.price).gt(limit) : new D(resting.price).lt(limit)) return;
      assert.ok(closing ? new D(resting.price).lt(f.flags.gateAsk) : new D(resting.price).gt(f.flags.gateBid),
        '200 股对手流只能打到排在外部深度之前的挂单');
      assert.equal(resting.qty, '200');
      filledAt = Date.now() - start;
      f.fill(resting, resting.qty);
    }
    await advance(100);
    assert.ok(resting);
    if (flow === 'jump') {
      await advance(300, false);
      f.flags.shortBid = closing ? '6.950' : '6.940';
      f.flags.shortAsk = closing ? '6.951' : '6.941';
      f.tickers.at(-1)?.push(bookTicker(f.flags.shortBid, f.flags.shortAsk));
      await advance(350, false);
      wave(closing ? '6.948' : '6.943');
      if (filledAt === undefined) {
        f.flags.gateBid = closing ? '6.948' : '6.939';
        f.flags.gateAsk = closing ? '6.952' : '6.943';
        await advance(400);
      }
    }
    const limit = flow === 'limit' ? (closing ? '6.946' : '6.945') : (closing ? '6.951' : '6.940');
    for (const at of [650, 850, 1000, 1250, 1450, 1650]) {
      if (filledAt !== undefined) break;
      await advance(at);
      if (at === 1000 || at === 1650) wave(limit);
    }
    assert.ok(filledAt !== undefined, '给定时限内未成交');
    const state = await running;
    assert.equal(state.job?.status, 'completed', state.job?.message);
    assert.equal(state.job.done, params.qty);
    const trades = f.orders.slice(offset).filter(o => o.state === 'FILLED');
    assert.equal(trades.length, 2);
    assert.equal(trades[1].type, 'MARKET');
    const [gate, bn] = trades.map(o => new D(o.executed_avg_price).times(o.executed_qty));
    const loss = closing ? bn.minus(gate) : gate.minus(bn);
    const cost = loss.plus(gate.times('0.00014')).plus(bn.times('0.000175'));
    t.diagnostic(JSON.stringify({ action, flow, paired: state.job.done, simulatedFillMs: filledAt, cancels: f.flags.cancels,
      spreadLoss: loss.toFixed(), feeInclusiveUSDT: cost.toFixed(5), bps: cost.div(closing ? bn : gate).times(10000).toFixed(2) }));
  });
}

if (process.env.CROSSEX_WS_BENCH === '1') test('CrossEx WS 700k paired opening replay', async t => {
  // 同一条可成交卖流，不推断更高限价的卖单也能在低价成交。批间隔用虚拟时钟，发单延迟用真实时钟。
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateBid = '9.997';
  f.flags.gateAsk = '10.001';
  f.flags.shortBid = '10';
  f.flags.asset = f.flags.margin = f.flags.equity = '300000';
  const start = Date.now();
  f.flags.onMaker = o => {
    assert.ok(new D(o.price).gte('9.998') && new D(o.price).lte('10'));
    assert.equal(o.qty, '500');
    f.fill(o, o.qty);
  };
  await f.start({ qty: '70000', slice: '500', intervalSec: 60, spreadBps: '0', capital: '300000' });
  for (let i = 0; i < 140; i++) {
    if (i) {
      t.mock.timers.tick(60_000);
      f.publish('BINANCE');
      f.publish('GATE');
    }
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.done, String(500 * (i + 1)), s.job?.message);
    assert.equal(s.owned.BINANCE, String(-500 * (i + 1)));
    assert.equal(s.job?.status, i === 139 ? 'completed' : 'running', s.job?.message);
  }
  assert.equal(f.elapsed.length, 140);
  assert.equal(f.flags.cancels, 0);
  const cost = f.orders.reduce((sum, o) => sum.plus(new D(o.executed_avg_price).times(o.executed_qty).times(o.side === 'BUY' ? 1 : -1)), new D(0));
  const sorted = f.elapsed.toSorted((a, b) => a - b);
  t.diagnostic(JSON.stringify({ batches: sorted.length, simulatedIntervalSeconds: (Date.now() - start) / 1000, spreadCost: cost.toFixed(),
    hedgeP95: sorted[Math.ceil(sorted.length * .95) - 1].toFixed(2) }));
});

if (process.env.CROSSEX_WS_BENCH === '1') test('CrossEx WS receive to Binance send latency', async t => {
  const commits: number[] | undefined = process.env.CROSSEX_WS_PROFILE === '1' ? [] : undefined;
  if (commits) {
    // Test-local observation only. Execute every real FULL commit and record
    // its wall time without changing the synchronization or transaction mode.
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (sql !== 'COMMIT') return exec.call(this, sql);
      const from = performance.now();
      try { return exec.call(this, sql); }
      finally { commits.push(performance.now() - from); }
    });
  }
  for (const lag of [0, 20, 40, -1, -2]) {
    const samples: number[] = [], writes: number[] = [], counts: number[] = [];
    for (const mode of ['maker', 'rpi'] as const) {
      const f = await exchange(t, commits);
      f.flags.lag = Math.max(0, lag);
      if (lag === -1) {
        f.flags.slow = true;
        f.flags.skipPush = mode === 'maker' ? 'POC' : 'RPI';
        f.flags.skipPosition = true;
      }
      const count = lag < 0 ? 1 : lag ? 10 : 20;
      for (let i = 0; i < (lag ? 2 : 3) * (commits ? 3 : 1); i++) {
        for (const action of ['open', 'close'] as const) {
          repeated(f, 1);
          if (lag === -1) f.flags.onMaker = o => { f.prices.close(); f.fill(o, o.qty); };
          if (lag === -2) {
            f.flags.slow = true;
            f.flags.onMaker = o => {
              f.push('order', o);
              f.hooks.beforeAccount = async () => {
                f.hooks.beforeAccount = async () => {};
                // All sibling requests from the same periodic poll are in
                // flight before measuring work caused by the new fill.
                await Promise.resolve();
                f.publish('GATE'); f.publish('BINANCE');
                f.fill(o, o.qty);
              };
            };
          }
          await f.start({ mode, action, qty: String(count), slice: String(count) });
          const before = f.elapsed.length;
          const s = await f.tick();
          assert.equal(s.job?.status, 'completed', s.job?.message);
          assert.equal(f.elapsed.length - before, count);
          assert.deepEqual(s.owned, f.qty);
        }
      }
      if (lag !== -1) assert.deepEqual(f.reads.flat(), []);
      else for (const paths of f.reads) {
        assert.ok(paths.some(p => p.startsWith('orders/')));
        assert.ok(paths.includes('accounts') && paths.some(p => p.endsWith('/depth')));
      }
      assert.equal(new Set(f.orders.map(o => o.text)).size, f.orders.length);
      assert.equal(f.orders.filter(o => o.time_in_force === 'IOC' && o.qty === '1').length, f.elapsed.length);
      samples.push(...f.elapsed);
      writes.push(...f.writeTimes);
      counts.push(...f.writeCounts);
    }
    if (commits) {
      assert.equal(writes.length, samples.length);
      const tail = samples.indexOf(Math.max(...samples));
      const other = samples.map((v, i) => v - writes[i]);
      const stats = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b);
        return [.5, .95].map(p => sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
      };
      t.diagnostic(JSON.stringify({ lag, commits: stats(counts), commitMs: stats(writes),
        otherMs: stats(other), slowestCommitMs: writes[tail].toFixed(2) }));
    }
    samples.sort((a, b) => a - b);
    const percentile = (p: number) => samples[Math.ceil(p * samples.length) - 1].toFixed(2);
    t.diagnostic(JSON.stringify({ lag, samples: samples.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) }));
  }
});

test('WS reuses login across time slices and replaces a lost connection with a new baseline', async t => {
  const f = await exchange(t);
  const texts: string[] = [];
  f.flags.onMaker = o => { texts.push(o.text); f.fill(o, o.qty); };
  await f.start({ qty: '15', slice: '5' });
  assert.equal((await f.tick()).job?.done, '5');
  await delay(1010);
  f.publish('GATE'); f.publish('BINANCE');
  assert.equal((await f.tick()).job?.done, '10');
  assert.equal(f.flags.login, 1);
  const old = f.ws;
  old.close(1006);
  await delay(1010);
  assert.equal((await f.tick()).job?.status, 'completed');
  assert.equal(f.flags.login, 2);
  assert.ok(f.rest.includes('GET orders/102') && f.rest.includes('GET orders/103'));
  assert.equal(new Set(texts).size, 3);
  assert.deepEqual(f.reads, [[], [], []]);
  assert.equal(f.ws.readyState, 3);
});

test('普通 Maker 网络中断后核实撤单末笔、原号对冲及新仓位，按批内余量重挂', async t => {
  const f = await exchange(t);
  const checks: string[] = [];
  f.flags.onMaker = o => {
    if (f.flags.login === 1) f.ws.close(1006);
    else {
      checks.push('send');
      f.fill(o, o.qty);
    }
  };
  f.flags.onCancel = o => { f.fill(o, '2'); f.cancel(o); };
  f.hooks.onLookup = o => { if (f.flags.login === 2) checks.push(o.order_id); };
  f.hooks.beforeAccount = async () => { if (f.flags.login === 2) checks.push('account'); };
  await f.start({ qty: '15', slice: '10' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job?.done, '10');
  assert.equal(f.flags.login, 2);
  assert.deepEqual(checks.slice(0, 3), ['100', '101', 'account']);
  assert.ok(checks.indexOf('send') > checks.indexOf('account'));
  assert.deepEqual(f.orders.map(o => [o.time_in_force, o.qty]), [['POC', '10'], ['IOC', '2'], ['POC', '8'], ['IOC', '8']]);
  assert.equal(new Set(f.orders.map(o => o.text)).size, 4);
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
});

test('普通 Maker 心跳超时仅在核清余单后重连，第二次断线不再续挂', async t => {
  const f = await exchange(t);
  f.flags.dropPong = true;
  f.flags.onMaker = o => {
    if (f.flags.login === 1) f.push('order', o);
    else f.ws.close(1006);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.match(s.job.message, /重连上限/);
  assert.equal(f.flags.login, 2);
  assert.deepEqual(f.orders.map(o => o.state), ['CANCELLED', 'CANCELLED']);
});

test('普通 Maker 重连期间原单、账户或任务异常绝不放行下一张', async t => {
  for (const what of ['missing', 'mismatch', 'position', 'open', 'margin', 'manual', 'kill', 'stop', 'conflict', 'risk', 'writer']) {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      if (f.flags.login > 1) { f.fill(o, o.qty); return; }
      if (what === 'risk') f.push('asset', { ...f.asset(), available_balance: '0' });
      f.ws.close(1006);
    };
    let acted = false;
    const id = await f.start();
    let pause: Promise<unknown> | undefined;
    f.hooks.onLookup = o => {
      if (f.flags.login !== 2 || acted) return;
      acted = true;
      if (what === 'missing') throw new Error('offline');
      if (what === 'mismatch') Object.assign(o, { executed_qty: '1', executed_avg_price: o.price });
      if (what === 'position') f.qty.GATE = '1';
      if (what === 'open') f.hooks.openOrders = () => [{ ...o, order_id: '901', text: 'external', state: 'OPEN' }];
      if (what === 'margin') f.flags.margin = '0';
      if (what === 'manual') pause = f.pause(id);
      if (what === 'kill') f.service.preemptInFlight();
      if (what === 'stop') f.service.beginStop();
      if (what === 'conflict') f.push('order', { ...o, state: 'FILLED', executed_qty: o.qty, executed_avg_price: o.price });
      if (what === 'writer') f.flags.writer = false;
    };
    await f.service.tick();
    await pause;
    assert.ok(acted, what);
    assert.equal(f.dispatched.length, 1, what);
    const job = f.ledger().job!;
    assert.equal(job.done, '0', what);
    if (what !== 'writer') {
      assert.equal(job.status, ['missing', 'mismatch', 'position', 'open', 'conflict'].includes(what) ? 'review' : what === 'kill' ? 'stopped' : 'paused',
        what + ' ' + job.message);
    }
    if (what === 'kill') assert.match(job.message, /急停/);
    if (what === 'stop') assert.match(job.message, /停止/);
  }
});

test('普通 Maker 两批之间也保留断线分类，同一任务至多自动重连两次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['network', 'protocol']) {
    const f = await exchange(t);
    await f.start({ qty: '50', slice: '10' });
    let s = await f.tick();
    for (let i = 0; i < (cause === 'network' ? 3 : 1); i++) {
      if (cause === 'network') f.ws.close(1006);
      else f.ws.push({ channel: 'invalid', event: 'subscribe', payload: {} });
      t.mock.timers.tick(1200);
      s = await f.tick();
    }
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job.message, cause === 'network' ? /重连上限/ : /协议/);
    assert.equal(f.flags.login, cause === 'network' ? 3 : 1);
    assert.equal(f.dispatched.length, cause === 'network' ? 6 : 2);
  }
});

test('普通 Maker 批间断线不得丢弃迟到反证或接管同量换仓', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['id', 'created', 'missing', 'late', 'external']) {
    const f = await exchange(t);
    await f.start({ qty: '20', slice: '10' });
    assert.equal((await f.tick()).job!.done, '10');
    if (cause === 'late') f.push('order', { ...f.orders[1], state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' });
    if (cause === 'external') f.push('position', { ...f.position('GATE'), position_qty: '12' });
    f.ws.close(1006);
    if (cause === 'id') f.ids.BINANCE = '901';
    if (cause === 'created') f.hooks.restPosition = row => ({ ...row, create_time: String(Number(row.create_time) + 1) });
    if (cause === 'missing') f.hooks.omitId = true;
    t.mock.timers.tick(1200);
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', cause + ' ' + s.job?.message);
    assert.equal(s.job.done, '10');
    assert.equal(f.dispatched.length, 2);
    assert.equal(f.flags.login, cause === 'late' || cause === 'external' ? 1 : 2);
  }
});

for (const stage of ['断线撤核缺号', '重连后缺号', '重连后换号']) test('普通 Maker 批内重连不能以缺失或变化的持仓编号验证原有非零持仓 ' + stage, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '20', slice: '10' });
  assert.equal((await f.tick()).job!.done, '10');
  f.hooks.onLookup = () => {
    if (f.flags.login !== 2) return;
    if (stage === '重连后缺号') f.hooks.omitId = true;
    if (stage === '重连后换号') f.ids.BINANCE = '901';
  };
  f.flags.onMaker = o => {
    if (f.flags.login === 1) {
      if (stage === '断线撤核缺号') f.hooks.omitId = true;
      f.ws.close(1006);
    } else f.fill(o, o.qty);
  };
  t.mock.timers.tick(1200);
  const s = await f.tick();
  assert.ok(['review', 'paused'].includes(s.job!.status), s.job!.message);
  assert.equal(f.flags.login, stage === '断线撤核缺号' ? 1 : 2, s.job!.message);
  assert.match(s.job!.message, /持仓编号/);
  assert.equal(s.job!.done, '10');
  assert.equal(f.orders.length, 3);
});

test('普通 Maker 断线撤单中断连续触价计数，不额外授权新一轮', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => {
    if (f.orders.length === 4) f.ws.close(1006);
    else if (f.orders.length > 5) f.fill(o, o.qty);
    else { o.state = 'REJECT'; o.reason = 'ORDER_POC_IMMEDIATE'; f.push('order', o); }
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(f.flags.login, 2);
  assert.deepEqual(f.orders.map(o => o.state), ['REJECT', 'REJECT', 'REJECT', 'CANCELLED', 'REJECT']);
});

test('普通 Maker 未知关闭、协议失败、未收写回执、查单异常、非适用模式都不能重连发单', async t => {
  for (const [what, message] of [
    ['closed', /原因未确认/], ['protocol', /协议/], ['writing', /写入期间中断/], ['timeout', /回执超时/],
    ['lookup', /原单查询/], ['lost-read', /原单查询/], ['rpi', /网络中断/], ['okx', /网络中断/],
  ] as const) {
    const f = await exchange(t);
    if (what === 'writing' || what === 'timeout') f.flags.noAck = 'POC';
    f.flags.onMaker = o => {
      if (what === 'closed') f.ws.close();
      else if (what === 'protocol') f.ws.push({ channel: 'unknown', event: 'subscribe', payload: o });
      else if (what === 'lookup' || what === 'lost-read') {
        f.hooks.onLookup = () => { f.hooks.onLookup = () => {}; throw new Error('offline'); };
        if (what === 'lost-read') f.ws.close(1006);
      } else if (what !== 'timeout') f.ws.close(1006);
    };
    await f.start({ mode: what === 'rpi' ? 'rpi' : 'maker', short: what === 'okx' ? 'OKX' : 'BINANCE' });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', what + ' ' + s.job?.message);
    assert.match(s.job.message, message, what);
    assert.equal(f.flags.login, 1);
    assert.equal(f.orders.length, 1);
  }
});

test('WS duplicate trades and same-ms final fill while the previous IOC is in flight cannot double credit', async t => {
  const f = await exchange(t);
  let maker!: Row, first!: Row;
  f.flags.onMaker = o => {
    maker = o;
    f.fill(o, '6');
    first = { ...o };
    f.push('order', o);
  };
  f.flags.onIoc = o => {
    if (o.qty === '6') {
      const trade = { user_id: uid, text: maker.text, symbol: maker.symbol, side: maker.side, order_id: maker.order_id,
        transaction_id: '777', qty: '4', price: maker.price, create_time: first.update_time };
      f.push('usertrades', trade);
      f.push('usertrades', trade);
      f.fill(maker, '10', Number(first.update_time));
      f.push('order', maker);
    }
    f.fill(o, o.qty);
  };
  await f.start({ mode: 'rpi' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  assert.deepEqual(s.owned, f.qty);
  assert.deepEqual(f.reads, [[], []]);
});

for (const kind of ['stale', 'trade-only', 'unbound', 'no-position', 'no-asset', 'late-ack', 'disconnect'] as const) {
  test(`CrossEx WS ${kind} uses only a verified original and never duplicates a hedge`, async t => {
    const f = await exchange(t);
    if (kind === 'trade-only') f.flags.skipPush = 'POC';
    if (kind === 'no-position') f.flags.skipPosition = true;
    if (kind === 'no-asset') f.flags.skipAsset = true;
    if (kind === 'late-ack') f.flags.delayedAck = 30;
    const accountReads: number[] = [];
    f.flags.onMaker = o => {
      f.hooks.beforeAccount = async () => { accountReads.push(f.dispatched.length); };
      f.fill(o, o.qty);
      if (kind === 'disconnect') f.ws.close();
      if (kind === 'stale') f.push('order', { ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) - 100) });
      if (kind === 'unbound') f.push('order', { ...o, text: undefined, time_in_force: undefined });
    };
    await f.start();
    await f.service.tick();
    if (kind === 'no-position' || kind === 'no-asset') {
      assert.deepEqual(f.reads[0], []);
      assert.deepEqual(accountReads, [2], 'reconcile by REST after sending and before completing the batch');
    }
    const s = await f.state();
    assert.equal(s.job?.done, '10', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC', 'IOC']);
    if (kind === 'disconnect') assert.equal(f.rest.filter(x => x === 'POST orders').length, 1);
    else if (!['late-ack', 'no-position', 'no-asset'].includes(kind)) assert.ok(f.reads[0].includes('orders/100'));
    assert.deepEqual(s.owned, f.qty);
  });
}

test('WS cancel uses the exact ID, verifies REST after acknowledgement and hedges a fill racing cancellation', async t => {
  const f = await exchange(t);
  let opened!: () => void;
  const ready = new Promise<void>(r => { opened = r; });
  f.flags.onMaker = o => { f.push('order', o); opened(); };
  f.flags.onCancel = o => { f.fill(o, '4'); f.cancel(o); };
  const id = await f.start();
  const tick = f.tick();
  await ready;
  await delay(10);
  await f.pause(id);
  const s = await tick;
  assert.equal(s.job?.done, '4', s.job?.message);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '4']);
  assert.equal(f.rest.filter(v => v.startsWith('DELETE')).length, 0);
  assert.ok(f.rest.includes('GET orders/100'));
});

test('WS can fall back to REST if the writer has not entered send', async t => {
  const f = await exchange(t);
  f.flags.restIoc = true;
  await f.start();
  assert.equal((await f.tick()).job?.status, 'completed');
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.rest.filter(v => v === 'POST orders').length, 1);
  assert.equal(f.orders[1].time_in_force, 'IOC');
});

for (const kind of ['throw', 'timeout', 'bad-ack', 'wrong-side', 'bad-tif', 'bad-uid', 'other-order', 'short-depth',
  'margin', 'partial', 'reject', 'low-max', 'external-position', 'trade-conflict'] as const) {
  test(`CrossEx WS ${kind} preserves exposure, holds disputed evidence and never resends`, async t => {
    const f = await exchange(t);
    if (kind === 'throw') { f.flags.throwAfter = 'IOC'; f.flags.missing = 'IOC'; }
    if (kind === 'timeout') { f.flags.noAck = 'IOC'; f.flags.missing = 'IOC'; }
    if (kind === 'bad-ack') f.flags.badAck = 'IOC';
    if (kind === 'margin') f.flags.asset = '0';
    if (kind === 'reject') f.flags.denied = 'IOC';
    if (kind === 'partial') f.flags.onIoc = o => { f.fill(o, '3'); f.cancel(o); };
    f.flags.onMaker = o => {
      if (kind === 'short-depth') { f.flags.depth = '0.1'; f.publish('BINANCE'); }
      if (kind === 'bad-uid') { f.flags.missing = 'POC'; f.push('order', { ...o, user_id: '100' }); return; }
      f.fill(o, '10');
      if (kind === 'wrong-side') f.push('order', { ...o, side: 'SELL' });
      if (kind === 'bad-tif') f.push('order', { ...o, time_in_force: 'RPI' });
      if (kind === 'other-order') f.push('order', { ...o, order_id: '999', text: 'other', state: 'OPEN' });
      if (kind === 'external-position') {
        f.qty.OKX = '-5';
        f.push('position', { user_id: uid, symbol: symbol('OKX'), position_qty: '-5' });
      }
      if (kind === 'low-max') {
        f.push('position', { user_id: uid, symbol: symbol('BINANCE'), position_id: '11', create_time: String(Date.now()),
          position_side: 'NONE', margin_mode: 'CROSS', isolated_margin: '0', position_qty: '0', position_value: '0',
          max_leverage: '1', leverage: '10', update_time: String(Date.now()) });
      }
      if (kind === 'trade-conflict') for (const amount of ['4', '6']) f.push('usertrades', {
        user_id: uid, text: o.text, symbol: o.symbol, order_id: o.order_id, transaction_id: '19', side: o.side, qty: amount,
        price: o.price, create_time: o.update_time,
      });
    };
    await f.start();
    const state = await f.tick();
    assert.equal(state.job?.status, 'review', state.job?.message);
    assert.ok(state.job?.pending || state.job?.ioc || state.job?.pendingHedge || state.owned.GATE !== '0');
    const ioc = ['throw', 'timeout', 'bad-ack', 'partial', 'reject'].includes(kind);
    assert.equal(f.dispatched.length, ioc ? 2 : 1);
    assert.equal(f.rest.filter(v => v === 'POST orders').length, 0);
    if (kind === 'partial') {
      assert.equal(state.job?.done, '3');
      assert.equal(state.job?.pendingHedge?.gateFilled, '7');
    }
    if (kind === 'trade-conflict') assert.match(state.job?.pushChecks?.[0].reason ?? '', /逐笔成交证据冲突/);
    if (kind === 'bad-ack' || kind === 'timeout' || kind === 'throw') {
      const original = f.orders[1].text;
      assert.equal(f.ledger().job?.ioc?.text, original);
      f.restart();
      await f.tick();
      assert.equal(f.ledger().job?.ioc?.text, original);
      assert.equal(f.dispatched.length, 2);
      assert.equal(f.rest.filter(v => v === 'POST orders').length, 0);
    }
  });
}

test('a new margin restriction while REST depth is in flight vetoes the IOC', async t => {
  const f = await exchange(t);
  f.flags.slow = true;
  f.flags.onMaker = o => {
    f.prices.close();
    f.fill(o, o.qty);
    setTimeout(() => f.push('asset', { user_id: uid, exchange_type: 'CROSSEX', coin: 'USDT', price: '1', equity: '100',
      futures_initial_margin: '0', futures_maintenance_margin: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0',
      liability: '0', available_balance: '0' }), 10);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.ok(f.reads[0].some(p => p.endsWith('/depth')));
  assert.equal(f.dispatched.length, 1);
  assert.equal(s.job?.pendingHedge?.gateFilled, '10');
});

test('WS lost Gate acknowledgement is reconciled by exact lookup before REST hedging without reposting the maker', async t => {
  const f = await exchange(t);
  f.flags.noAck = 'POC';
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.done, '10', s.job?.message);
  assert.equal(f.dispatched.length, 1);
  assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC', 'IOC']);
  assert.ok(f.reads[0].includes('orders/100'));
  assert.deepEqual(s.owned, f.qty);
});

test('WS fill followed by loss of the writer lease survives restart with no automatic IOC', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => { f.fill(o, o.qty); f.flags.writer = false; };
  await f.start();
  await f.service.tick();
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.ledger().pendingFill, '10');
  f.restart();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(f.dispatched.length, 1);
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '0', OKX: '0' });
});

test('WS irrevocable Gate dust under IOC minimum remains available for manual handoff', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => { f.fill(o, '0.1'); f.cancel(o); };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(s.owned.GATE, '0.1');
  assert.equal(s.job?.pendingHedge?.gateFilled, '0.1');
  assert.equal(f.dispatched.length, 1);
});
