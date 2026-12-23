import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { uid, plan, symbol, result, Socket, exchange, bookTicker } from './crossex-ws-fixture.ts';

test('KORU 原生一档限制标的、源时间、顺序与连接代次，断线不影响主行情', async t => {
  const { koruTicker } = await import('../src/crossex/koru-ticker.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const sockets: Socket[] = [];
  let signals = 0;
  const ticker = koruTicker(() => {
    const ws = new Socket();
    sockets.push(ws);
    return ws as unknown as WebSocket;
  }, () => signals++);
  ticker.ensure();
  const ws = sockets[0];
  const adverse = () => ticker.adverseAt(plan, '10', 0);
  const bbo = bookTicker('10', '10.01', 3);
  for (const patch of [{ s: 'BTCUSDT' }, { e: 'depthUpdate' }, { u: 0 }, { T: Date.now() - 500 },
    { E: Date.now() + 1000 }, { b: '1e-3' }, { b: '10.02' }, { A: '0' }]) ws.push({ ...bbo, ...patch });
  assert.equal(signals, 0);
  ws.push(bbo);
  assert.equal(adverse(), Date.now());
  assert.equal(ticker.adverseAt({ ...plan, mode: 'rpi' }, '10', 0), undefined);
  assert.equal(ticker.adverseAt({ ...plan, action: 'close' }, '10.02', 0), undefined);
  assert.equal(ticker.adverseAt(plan, '10', Date.now() + 1), undefined);
  ws.push(bookTicker('10.01', '10.02', 2));
  ws.push({ ...bbo, T: Date.now() - 1, u: 4 });
  assert.equal(signals, 1);
  t.mock.timers.tick(500);
  assert.equal(adverse(), undefined);
  const late = ws.onmessage!;
  ws.close();
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 2);
  late({ data: JSON.stringify(bookTicker('9', '10', 6)) });
  assert.equal(adverse(), undefined);
  sockets[1].push(bookTicker('9', '10', 5));
  assert.equal(adverse(), Date.now());
  ticker.close();
  t.mock.timers.tick(60000);
  assert.equal(adverse(), undefined);
  assert.equal(sockets.length, 2);
});

test('KORU 改参后逆价撤单，零成交旧活单晚到须复查再按新计划继续', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  Object.assign(f.flags, { gateBid: '6.9', gateAsk: '6.905', shortBid: '6.904', shortAsk: '6.905' });
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  const params = { qty: '9000', slice: '200', slippageBps: '10' };
  const jobId = await f.start({ ...params, spreadBps: '0', intervalSec: 5 });
  for (let i = 0; i < 8; i++) {
    if (i) { t.mock.timers.tick(5000); f.publish('GATE'); f.publish('BINANCE'); }
    await f.service.tick();
  }
  await f.pause(jobId);
  const before = await f.state(), offset = f.orders.length;
  assert.equal(before.job?.done, '1600');
  assert.equal(before.job?.startOwned, '1000');
  const control = (action: string, revision: number, fields = {}) => f.service.command('control', {
    action, requestId: randomUUID(), jobId, confirm: true, mode: 'maker', uid, remaining: '7400', revision, ...fields,
  }, 'session');
  await control('edit-plan', before.revision, { ...params, bindingVersion: before.bindingVersion, spreadBps: '1', intervalSec: 1 });
  const saved = await f.state();
  assert.equal(saved.job?.status, 'paused');
  assert.equal(f.orders.length, offset);
  await control('resume', saved.revision);

  let reads = 0;
  const events: string[] = [];
  f.flags.onMaker = o => {
    if (f.orders.length > offset + 1) { events.push('repost'); f.fill(o, o.qty); return; }
    f.push('order', o);
    const open = { ...o };
    setImmediate(() => {
      t.mock.timers.tick(30);
      // 对冲买一等于挂价。旧门槛允许保留，新门槛要求立即撤余。
      f.tickers.at(-1)!.push(bookTicker(o.price, '6.905'));
    });
    f.flags.onCancel = row => {
      f.cancel(row);
      t.mock.timers.tick(1);
      f.publish('BINANCE');
      f.hooks.lookupReply = current => {
        if (current.text !== open.text) return current;
        if (++reads === 1) { events.push('old'); return open; }
        events.push('terminal');
        f.hooks.beforePositions = async () => { events.push('positions'); };
        return current;
      };
    };
  };
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(f.orders[offset].price, '6.901');
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(events.slice(0, 4), ['old', 'terminal', 'positions', 'repost']);
  assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.qty, o.state]), [
    ['LIMIT', '200', 'CANCELLED'], ['LIMIT', '200', 'FILLED'], ['MARKET', '200', 'FILLED'],
  ]);
  assert.equal(s.job?.done, '1800');
  assert.equal(s.owned.GATE, '2800');
  assert.deepEqual(s.owned, f.qty);
});

for (const kind of ['persistent', 'missing', 'timeout', 'wrong-id', 'late-fill', 'position', 'no-cancel-push', 'in-flight', 'resting', 'venue-cancel'] as const) {
  test('KORU 撤单旧活单与原号复查 ' + kind, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let queries = 0;
    f.flags.onMaker = o => {
      if (f.orders.length > 1) { f.fill(o, o.qty); return; }
      const open = { ...o };
      const adverse = () => {
        t.mock.timers.tick(20);
        f.tickers[0].push(bookTicker('9.97', '9.98'));
      };
      if (kind === 'venue-cancel') {
        // 首份 GET 在途，尚未核到可撤委托。交易所自行结束订单，旧读不得发出首次撤单。
        f.hooks.onLookup = row => {
          f.hooks.onLookup = () => {};
          adverse();
          f.cancel(row);
          f.flags.shortBid = '9.97';
          f.publish('BINANCE');
        };
        f.hooks.lookupReply = row => ++queries === 1 ? open : row;
        return;
      }
      f.push('order', o);
      if (kind === 'resting') {
        // 模拟挂单静置后完成一次跟踪刷新，OPEN 仍带下单时的交易所更新时间。
        setImmediate(() => { t.mock.timers.tick(2500); f.publish('BINANCE'); f.publish('GATE'); });
        f.hooks.beforePositions = async () => {
          f.hooks.beforePositions = async () => {};
          setImmediate(adverse);
        };
      } else if (kind === 'in-flight') {
        // 跟踪查单尚未返回时先撤单。第一份 GET 返回撤单前的快照。
        setImmediate(() => { t.mock.timers.tick(1550); });
        f.hooks.onLookup = () => { f.hooks.onLookup = () => {}; adverse(); };
      } else setImmediate(adverse);
      f.flags.onCancel = row => {
        if (kind === 'no-cancel-push') {
          row.update_time = String(Date.now());
          f.push('order', row);
          row.state = 'CANCELLED';
        } else f.cancel(row);
        f.flags.shortBid = '9.97';
        f.publish('BINANCE');
        f.hooks.lookupReply = current => {
          if (current.text !== open.text) return current;
          if (++queries === 1 || kind === 'persistent' || (kind === 'resting' && queries === 2)) {
            if (kind === 'missing') f.flags.missing = 'POC';
            return kind === 'wrong-id' ? { ...open, order_id: '999999' } : open;
          }
          if (kind === 'timeout' && queries === 2) throw new Error('private lookup failed');
          if (kind === 'position') f.qty.BINANCE = '-1';
          if (kind === 'late-fill') {
            f.qty.GATE = '4';
            Object.assign(current, { executed_qty: '4', executed_avg_price: current.price });
          }
          return current;
        };
      };
    };
    await f.start();
    const startReads = f.rest.length;
    await f.service.tick();
    const s = f.ledger(), rest = f.rest.slice(startReads);
    const detailReads = rest.filter(path => path === 'GET orders/' + f.orders[0].order_id).length;
    assert.ok(detailReads >= 2 && detailReads <= 8, String(detailReads));
    if (kind === 'missing') {
      assert.equal(rest.filter(path => path === 'GET history_orders').length, detailReads - 1);
    }
    assert.equal(f.flags.cancels, kind === 'venue-cancel' ? 0 : 1);
    assert.equal(f.flags.login, 1);
    if (kind === 'in-flight' || kind === 'resting') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.state), ['CANCELLED', 'FILLED', 'FILLED']);
      assert.ok(queries >= (kind === 'resting' ? 3 : 2));
      return;
    }
    assert.equal(f.orders.filter(o => o.type === 'LIMIT').length, 1);
    if (kind === 'persistent' || kind === 'missing' || kind === 'wrong-id') {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(s.job.pending?.text, f.orders[0].text);
      assert.equal(f.orders.length, 1);
    } else if (kind === 'position') {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.orders.length, 1);
    } else {
      assert.equal(s.job?.status, 'paused', s.job?.message);
      assert.match(s.job.message, kind === 'venue-cancel' ? /Gate 挂单跟踪/ : /Gate 撤单复查/);
      assert.equal(s.job.pending, null);
      assert.equal(s.job.done, kind === 'late-fill' ? '4' : '0');
      assert.deepEqual(f.orders.slice(1).map(o => [o.type, o.qty]), kind === 'late-fill' ? [['MARKET', '4']] : []);
      assert.deepEqual(s.owned, f.qty);
    }
  });
}

for (const action of ['open', 'close'] as const) test('KORU 原生一档先撤、撤中成交立即市价对冲且只重挂剩余 ' + action, async t => {
  const f = await exchange(t);
  const close = action === 'close';
  if (close) {
    await f.start({ mode: 'rpi' });
    assert.equal((await f.tick()).job?.status, 'completed');
    assert.equal(f.tickers.length, 0);
  }
  let quotes = 0;
  const before = f.orders.length;
  f.flags.onMaker = o => {
    if (++quotes > 1) { f.fill(o, o.qty); return; }
    f.push('order', o);
    setTimeout(() => {
      const ticker = f.tickers[0];
      ticker.push(close ? bookTicker('9.999', '10') : bookTicker('10.01', '10.02'));
      if (close) return;
      ticker.push(bookTicker('9.97', '9.98', 2));
    }, 30);
  };
  f.flags.onCancel = o => {
    // No CrossEx price move before the cancel request. Match 4 during cancellation.
    f.fill(o, '4');
    f.cancel(o);
    f.flags.shortBid = close ? '10.01' : '9.97';
    f.publish('BINANCE');
  };
  await f.start({ action });
  const state = await f.tick();
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(f.orders.slice(before).map(o => [o.type, o.qty, o.reduce_only]), [
    ['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6'],
  ].map(row => [...row, String(close)]));
  assert.equal(state.job?.done, '10');
  assert.deepEqual(state.owned, f.qty);
});

for (const timing of ['before-send', 'before-ack', 'before-ack-partial', 'tracking', 'tracking-partial'] as const) test('KORU 原生逆价 ' + timing, { timeout: 9000 }, async t => {
  const partial = timing.endsWith('partial'), beforeAck = timing.startsWith('before-ack');
  if (!timing.startsWith('tracking')) t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start();
  const adverse = () => f.tickers[0].push(bookTicker('9.97', '9.98'));
  if (timing === 'before-send') {
    f.hooks.beforeAccount = async () => {
      if (!f.tickers.length) return;
      f.hooks.beforeAccount = async () => {};
      adverse();
    };
    const waiting = await f.tick();
    assert.equal(waiting.job?.status, 'running', waiting.job?.message);
    assert.equal(f.orders.length, 0);
    t.mock.timers.tick(1000);
    f.flags.shortBid = '9.97';
    f.publish('BINANCE');
    assert.equal((await f.tick()).job?.status, 'completed');
    return;
  }
  let expired = false, release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  if (beforeAck) f.flags.delayedAck = 90;
  f.flags.onMaker = o => {
    if (o.qty === '6') { f.fill(o, o.qty); return; }
    f.push('order', o);
    if (beforeAck) {
      f.flags.delayedAck = 0;
      if (partial) f.fill(o, '4');
      adverse();
      t.mock.timers.tick(510);
    } else {
      f.hooks.beforePositions = async () => {
        f.hooks.beforePositions = async () => {};
        await Promise.resolve();
        f.publish('GATE'); f.publish('BINANCE');
        adverse();
        const timer = setTimeout(() => { expired = true; release(); }, 1800);
        await hold;
        clearTimeout(timer);
      };
    }
  };
  f.flags.onCancel = o => {
    if (!partial) { f.fill(o, o.qty); return; }
    if (!beforeAck) f.fill(o, '4');
    f.cancel(o);
    f.flags.shortBid = '9.97';
    f.publish('BINANCE');
  };
  f.flags.onIoc = o => { f.fill(o, o.qty); setImmediate(release); };
  const state = await f.tick();
  assert.equal(expired, false);
  assert.equal(f.flags.cancels, 1);
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), partial
    ? [['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6']]
    : [['LIMIT', '10'], ['MARKET', '10']]);
});

for (const timing of ['before-ack', 'before-ack-old', 'during-lookup', 'during-lookup-old'] as const) {
  test('KORU 原生逆价首次撤单前收到同毫秒撤单推送 ' + timing, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start();
    f.flags.delayedAck = 60;
    let reads = 0;
    f.flags.onMaker = o => {
      if (f.orders.length > 1) { f.fill(o, o.qty); return; }
      const open = { ...o };
      f.push('order', o);
      if (timing.startsWith('before-ack')) f.cancel(o);
      f.tickers[0].push(bookTicker('9.97', '9.98'));
      f.flags.shortBid = '9.97';
      f.publish('BINANCE');
      f.hooks.lookupReply = row => {
        if (++reads === 1) {
          if (timing.startsWith('during-lookup')) f.cancel(o);
          if (timing.endsWith('-old')) return open;
        }
        return row;
      };
    };
    f.flags.onCancel = () => {};
    await f.service.tick();
    const s = f.ledger();
    assert.equal(f.flags.cancels, 0);
    assert.equal(f.orders.length, 1);
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.equal(s.job.pending, null);
    assert.equal(s.job.done, '0');
    assert.equal(reads, timing.endsWith('-old') ? 2 : 1);
  });
}

for (const kind of [
  'clears', 'persistent', 'foreign', 'foreign-symbol', 'no-push', 'wrong-id', 'wrong-time', 'late-fill', 'missing',
  'position', 'risk', 'missing-asset', 'listed-missing-asset', 'venue-first', 'read-error', 'cancel-error',
  'disconnect', 'pause', 'post-position', 'venue-first-old',
] as const) {
  test('KORU 跟踪核仓撞上零成交撤单 ' + kind, { timeout: 9000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(resolve => setImmediate(resolve)); } });
    const events: string[] = [];
    const venueFirst = kind === 'venue-first' || kind === 'venue-first-old';
    let pause: Promise<unknown> | undefined;
    if (kind === 'clears') {
      await f.start({ qty: '1000', slice: '1000' });
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    const jobId = await f.start({ qty: '9000', slice: '200', slippageBps: '10' });
    if (kind === 'clears') {
      for (let i = 0; i < 8; i++) {
        await f.service.tick();
        t.mock.timers.tick(1000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      assert.equal(f.ledger().job?.done, '1600');
      assert.equal(f.qty.GATE, '2600');
    }
    const offset = f.orders.length;
    f.flags.onMaker = o => {
      if (f.orders.length > offset + 1) { events.push('repost'); f.fill(o, o.qty); return; }
      f.push('order', o);
      const open = { ...o };
      setImmediate(() => { t.mock.timers.tick(2100); f.publish('GATE'); f.publish('BINANCE'); });
      if (kind === 'cancel-error') f.hooks.cancelReply = () => ({ result: { code: '100004' }, payload: '' });
      f.flags.onCancel = row => {
        events.push('cancel');
        if (kind === 'no-push') Object.assign(row, { state: 'CANCELLED', update_time: String(Date.now()) });
        else if (!venueFirst) f.cancel(row);
        f.flags.shortBid = '9.97';
        f.publish('BINANCE');
      };
      f.hooks.openOrders = active => {
        if (!events.length) {
          if (venueFirst) f.cancel(o);
          f.tickers.at(-1)!.push(bookTicker('9.97', '9.98'));
          events.push('list-' + o.state);
          if (kind === 'missing') f.flags.missing = 'POC';
          if (kind === 'risk') f.flags.trackRisk = 'blocked';
          if (kind === 'missing-asset') { f.flags.trackRisk = 'missing-asset'; return []; }
          if (kind === 'listed-missing-asset') f.flags.trackRisk = 'missing-asset';
          if (kind === 'position') f.qty.BINANCE = '-1';
          if (kind === 'disconnect') f.ws.close(1006);
          if (kind === 'read-error') throw new Error('private-test-data');
          if (kind === 'foreign') return [o, { ...o, text: 'foreign', order_id: '9999' }];
          if (kind === 'foreign-symbol') return [o, {
            ...o, symbol: 'GATE_FUTURE_BTC_USDT', text: 'foreign', order_id: '9999', state: 'OPEN',
          }];
          if (kind === 'wrong-id') return [{ ...o, order_id: '9999' }];
          if (kind === 'wrong-time') return [{ ...o, update_time: String(Date.now() - 1) }];
          return [o];
        }
        events.push('account');
        return kind === 'persistent' ? [o] : active;
      };
      if (kind === 'venue-first-old') f.hooks.lookupReply = row =>
        events.filter(e => e === 'detail').length === 1 ? open : row;
      f.hooks.onLookup = row => {
        if (row !== o || !events.length) return;
        events.push('detail');
        if (kind === 'pause') pause ??= f.pause(jobId);
        if (kind === 'post-position') f.qty.BINANCE = '-1';
        if (kind === 'late-fill') {
          f.qty.GATE = '4';
          Object.assign(row, { executed_qty: '4', executed_avg_price: row.price });
        }
      };
    };
    await f.service.tick();
    await pause;
    const state = f.ledger(), orders = f.orders.slice(offset);
    if (venueFirst) {
      assert.deepEqual(events.slice(0, 2), ['list-CANCELLED', 'detail']);
      assert.equal(f.flags.cancels, 0);
    } else {
      assert.deepEqual(events.slice(0, 2), ['cancel', 'list-CANCELLED']);
      assert.equal(f.flags.cancels, 1);
    }
    if (kind === 'clears') {
      assert.equal(state.job?.status, 'running', state.job?.message);
      assert.deepEqual(events.slice(2, 5), ['detail', 'account', 'repost']);
      assert.deepEqual(orders.map(o => [o.type, o.qty, o.state]), [
        ['LIMIT', '200', 'CANCELLED'], ['LIMIT', '200', 'FILLED'], ['MARKET', '200', 'FILLED'],
      ]);
      assert.equal(state.job.done, '1800');
      assert.deepEqual(state.owned, f.qty);
      return;
    }
    assert.equal(orders.filter(o => o.type === 'LIMIT').length, 1);
    const paused = kind === 'late-fill' || kind === 'pause' || kind === 'cancel-error';
    assert.equal(state.job?.status, paused ? 'paused' : 'review', state.job?.message);
    if (kind === 'late-fill') {
      assert.deepEqual(orders.map(o => [o.type, o.executed_qty]), [['LIMIT', '4'], ['MARKET', '4']]);
      assert.deepEqual(state.owned, f.qty);
    } else assert.equal(orders.length, 1);
    if (kind === 'missing') assert.equal(state.job.pending?.text, orders[0].text);
    if (kind === 'wrong-id') assert.equal(state.pendingIdentityConflict, true);
    if (kind === 'cancel-error') assert.match(state.job.message, /撤单回执异常/);
    if (kind === 'post-position') assert.deepEqual(events.slice(2, 4), ['detail', 'account']);
    if (kind === 'persistent') assert.equal(events.filter(e => e === 'account').length, 5);
    if (kind === 'foreign' || kind === 'foreign-symbol' || kind === 'no-push') {
      assert.match(state.job.message, /挂单列表/);
      assert.ok(!events.includes('account'));
    }
    if (kind === 'risk') assert.match(state.job.message, /保证金|风险/);
    if (kind === 'missing-asset' || kind === 'listed-missing-asset') {
      assert.match(state.job.message, /单一 USDT/);
      const check = state.job.pushChecks?.[0];
      assert.ok(check);
      assert.match(check.reason, /accounts\.assets/);
      assert.doesNotMatch(check.result, /复查通过/);
      const reads = events.filter(e => e === 'account').length;
      assert.ok(reads > 0 && reads <= 5, JSON.stringify(events));
    }
    if (kind === 'position') assert.match(state.job.message, /持仓不符|持仓与|无法由本批/);
    if (kind === 'read-error') {
      assert.match(state.job.message, /读取/);
      assert.doesNotMatch(state.job.message, /private-test-data/);
    }
  });
}
