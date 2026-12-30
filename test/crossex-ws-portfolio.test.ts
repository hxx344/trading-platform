import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { D } from '../src/crossex/guards.ts';
import { type Row, uid, symbol, result, exchange, bookTicker, usdcCash, usdcDebt, poolRows, liveOverlap } from './crossex-ws-fixture.ts';

// Replay the same portfolio update on both sides of the original-ID barrier.
// Neither the initial fill nor the subsequent market hedge may be credited twice.
const settledUpdates = ['partial', 'filled-on-cancel', 'full', 'final-read', 'both', 'already-done', 'missing-cancel',
  'position-echo', 'both-positions', 'single', 'single-echo', 'single-direct', 'repeat'];
for (const event of [...settledUpdates, 'low-first', 'new-debt', 'foreign', 'changed-id', 'unmatched', 'filtered', 'new-order',
  'expired', 'stop', 'offline', 'churn', 'echo-id', 'echo-risk', 'single-low', 'single-cost', 'single-partial-low',
  'lookup-changed', 'concurrent-order', 'position-replaced']) {
  test('KORU 分批配平后资产更新 ' + event, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const single = event.startsWith('single');
    const full = single || ['full', 'already-done', 'missing-cancel'].includes(event);
    const filled = full || event === 'filled-on-cancel' ? '200' : '199.5';
    const id = await f.start({ qty: event === 'already-done' ? '400' : '300', slice: '200', intervalSec: 5 });
    if (event === 'already-done') {
      await f.service.tick();
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const offset = f.orders.length;
    let endReads = 0, beforeHedge = 0, stopped: Promise<unknown> | undefined;
    if (event === 'both-positions' || event === 'position-replaced') f.flags.skipPosition = true;
    if (single) {
      f.flags.skipPosition = true;
      if (event === 'single' || event === 'single-echo') f.hooks.restAssets = row => endReads === 1 ? [] : [row];
    } else {
      f.flags.initial = '20';
      f.hooks.restAssets = poolRows;
    }
    const lookups: string[] = [];
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      if (event === 'missing-cancel') {
        f.push('order', o);
        setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
      } else f.fill(o, full ? o.qty : '199.5');
      f.hooks.beforeAccount = async () => {
        if (f.orders[offset + 1]?.state !== 'FILLED') {
          if (!full && !drain() && !beforeHedge++) f.push('asset', usdcCash);
          return;
        }
        endReads++;
        t.mock.timers.tick(10);
        if (single) {
          if (event === 'single' || event === 'single-echo') {
            if (endReads === 2 || (endReads > 2 && event === 'single-echo')) f.push('asset', f.asset());
          } else if (endReads === 1 || event === 'single-direct') {
            f.push('asset', event === 'single-cost' ? { ...f.asset(), futures_initial_margin: '99999' } :
              { ...f.asset(), price: event === 'single-partial-low' ? undefined : '1', available_balance: event.endsWith('low') ? '1' : '90000' });
          }
        } else if (event === 'churn') f.push('asset', { ...usdcCash, price: String(1 + endReads / 1000) });
        else if (event === 'repeat') f.push('asset', usdcCash);
        else if (event === 'final-read' ? endReads === 2 : endReads === 1 || (event === 'both' && endReads === 3)) {
          f.push('asset', event === 'new-debt' ? { ...usdcDebt, liability: '11', balance: '-11', available_balance: '-11', equity: '-11' } : usdcCash);
        }
        if (event === 'low-first') f.flags.margin = endReads === 1 ? '1' : '100000';
        if (endReads === 1) {
          const pos = f.position('GATE');
          if (event === 'position-echo') f.push('position', pos);
          if (event === 'both-positions' || event === 'position-replaced') {
            f.push('position', pos);
            f.push('position', f.position('BINANCE'));
          }
          if (event === 'echo-id') f.push('position', { ...pos, position_id: '999' });
          if (event === 'echo-risk') f.push('position', { ...pos, max_leverage: '2' });
          if (event === 'concurrent-order') f.push('order', { ...o, order_id: '998', text: 'external' });
          if (event === 'lookup-changed') f.hooks.lookupReply = row => ({ ...row, executed_qty: '1' });
        }
        if (endReads === 2) {
          if (event === 'changed-id') f.ids.GATE = '999';
          if (event === 'position-replaced') f.ids.BINANCE = '999';
          if (event === 'unmatched') f.qty.BINANCE = '-219.5';
          if (event === 'filtered') f.hooks.openHeaders = { 'x-pagination-total': '1' };
          if (event === 'new-order') f.push('order', { ...o, order_id: '993', text: 'external' });
          if (event === 'foreign') f.hooks.openOrders = () => [{ ...o, state: 'OPEN', text: 'external', order_id: '991',
            executed_qty: '0', executed_avg_price: '0' }];
          if (event === 'stop') stopped = f.stop(id);
          if (event === 'expired') t.mock.timers.tick(86_400_000);
          if (event === 'offline') throw new Error('private-test-data');
        }
      };
    };
    if (event === 'filled-on-cancel' || event === 'missing-cancel') f.flags.onCancel = o => f.fill(o, o.qty);
    if (event === 'missing-cancel') f.hooks.cancelReply = () => ({
      result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '',
    });
    f.hooks.onLookup = o => { if (endReads) lookups.push(o.exchange_type); };
    await f.service.tick();
    await stopped;
    const s = f.ledger(), first = s.job!;
    const note = JSON.stringify([first.message, first.pushChecks, endReads, lookups]);
    assert.doesNotMatch(note, /private-test-data|fictional/);
    assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.executed_qty]), [['LIMIT', filled], ['MARKET', filled]], note);
    const done = event === 'already-done' ? '400' : filled;
    assert.equal(first.done, done, note);
    assert.equal(first.pending, null);
    assert.equal(first.ioc, null);
    assert.ok(endReads >= 1 && endReads <= 4, note);
    if (!settledUpdates.includes(event)) {
      assert.match(first.status, /^(paused|stopped|review)$/, note);
      if (event === 'stop') assert.doesNotMatch(note, /单一 USDT|当前模式不使用多条资产记录/);
      if (!['echo-id', 'echo-risk', 'concurrent-order'].includes(event)) assert.ok(endReads >= 2, note);
      if (event === 'churn') assert.equal(endReads, 3, note);
      if (event === 'low-first' || single) assert.match(note, /保证金|可用|余额/);
      if (event === 'new-debt') assert.match(note, /liability/);
      if (event === 'lookup-changed') assert.match(note, /原单与已核实的成交不符/);
      t.mock.timers.tick(6000);
      await f.service.tick();
      assert.equal(f.orders.length, offset + 2, note);
      return;
    }
    assert.deepEqual(s.owned, f.qty);
    assert.equal(s.inBatch, false, note);
    if (event !== 'missing-cancel') assert.deepEqual(lookups.sort(), ['BINANCE', 'GATE'], note);
    assert.ok(endReads >= 2, note);
    if (event === 'both' || event === 'repeat') assert.equal(endReads, 4, note);
    if (event === 'final-read' || event === 'single' || event === 'single-echo') assert.equal(endReads, 3, note);
    if (event === 'already-done') {
      assert.equal(first.status, 'completed', note);
      assert.equal(first.nextAt, null);
      return;
    }
    assert.equal(first.status, 'running', note);
    assert.equal(first.nextAt, Date.now() + 5000, note);
    f.flags.onMaker = o => f.fill(o, o.qty);
    f.hooks.beforeAccount = async () => {};
    t.mock.timers.tick(4999);
    await f.service.tick();
    assert.equal(f.orders.length, offset + 2);
    t.mock.timers.tick(1);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const left = new D(300).minus(filled).toFixed();
    const last = f.ledger().job!;
    assert.deepEqual(f.orders.slice(offset + 2).map(o => [o.type, o.qty]), [['LIMIT', left], ['MARKET', left]], last.message);
    assert.equal(last.done, '300');
    assert.equal(last.status, 'completed');
  });
}

for (const stage of ['repost', 'single-repost', 'single-quote', 'quote', 'quote-debt', 'quote-low']) {
  test('KORU 分批重挂核仓与取价期间资产更新 ' + stage, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    await f.start({ qty: '20', slice: '10', intervalSec: 5 });
    if (!stage.startsWith('single-')) {
      f.flags.initial = '20';
      f.hooks.restAssets = poolRows;
    }
    let pushed = false;
    const asset = () => {
      pushed = true;
      f.push('asset', stage === 'single-quote' ? { ...f.asset(), available_balance: '90000' } : stage === 'quote-debt'
        ? { ...usdcDebt, liability: '12', balance: '-12', available_balance: '-12', equity: '-12' } : usdcCash);
    };
    f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      f.hooks.beforeAccount = async () => {
        if (stage === 'single-repost') {
          pushed = true;
          f.push('asset', { ...f.asset(), available_balance: '90000' });
          return;
        }
        f.hooks.beforeAccount = async () => {
          if (stage === 'quote-low') f.flags.margin = '1';
          f.hooks.beforeAccount = async () => { f.flags.margin = '100000'; };
        };
        if (stage === 'repost') return asset();
        await new Promise<void>(resolve => setImmediate(resolve));
        t.mock.timers.tick(1100);
        f.hooks.onDepthRead = () => { f.hooks.onDepthRead = () => {}; asset(); };
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.ok(pushed, j.message);
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '4'], j.message);
    assert.equal(j.done, '4');
    if (stage === 'quote-debt' || stage === 'quote-low') {
      assert.match(j.status, /paused|review/, j.message);
      assert.match(j.message, stage === 'quote-debt' ? /liability/ : /保证金|余额/);
      return;
    }
    assert.equal(j.status, 'running', j.message);
    assert.equal(j.nextAt, Date.now() + 5000);
    assert.match(JSON.stringify(j.pushChecks), /复查通过/);
    f.hooks.beforeAccount = async () => {};
    t.mock.timers.tick(4999);
    await f.service.tick();
    assert.equal(f.orders.length, 2);
    t.mock.timers.tick(1);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '4', '10', '10'], f.ledger().job!.message);
  });
}

for (const leg of ['GATE', 'BINANCE'] as const) {
  for (const mode of ['catch-up', 'fresh', 'fresh-after', 'zero', 'two-old', 'future', 'stale-id']) {
    test('KORU 分批普通核仓逐次确认成交时序 ' + leg + '/' + mode, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t, undefined, { autoResume: false });
      await f.start({ qty: '300', slice: '200', intervalSec: 5 });
      f.flags.initial = '20';
      f.flags.skipPosition = true;
      f.hooks.restAssets = poolRows;
      const hedge = leg === 'GATE';
      let reads = 0;
      f.hooks.restPosition = row => {
        if (!f.orders.length || row.symbol !== symbol(leg) || f.orders.length !== (hedge ? 1 : 2)) return row;
        if (++reads > (mode === 'fresh-after' || mode === 'two-old' ? 2 : 1)) return row;
        const reduced = mode === 'fresh' || (mode === 'fresh-after' && reads === 2);
        const filledAt = Number(f.orders[hedge ? 0 : 1].update_time);
        if (reduced) t.mock.timers.tick(10);
        const qty = mode === 'zero' ? 0 : reduced ? 100 : 120;
        return { ...row, position_qty: String(hedge ? qty : -qty),
          update_time: String(filledAt + (reduced || mode === 'future' ? 10 : -100)),
          position_id: mode === 'stale-id' && reads === 1 ? '999' : row.position_id };
      };
      await f.service.tick();
      const j = f.ledger().job!;
      const note = JSON.stringify([reads, j.message, j.pushChecks]);
      const safe = mode === 'catch-up' || mode === 'two-old';
      assert.equal(j.done, safe || !hedge ? '200' : '0', note);
      if (safe) {
        assert.equal(reads, mode === 'catch-up' ? 2 : 3, note);
        assert.equal(j.status, 'running', note);
        assert.equal(j.nextAt, Date.now() + 5000, note);
      } else {
        assert.match(j.status, /paused|review/, note);
        assert.equal(reads, mode === 'fresh-after' || mode === 'stale-id' ? 2 : 1, note);
      }
      f.hooks.restPosition = row => row;
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      assert.deepEqual(f.orders.map(o => o.executed_qty), safe ? ['200', '200', '100', '100'] : hedge ? ['200'] : ['200', '200'], note);
    });
  }
}

for (const leg of ['GATE', 'BINANCE'] as const) {
  for (const mode of ['good', 'missing', 'last', 'bad-copy', 'future', 'bad-price', 'adl']) {
    test('KORU 分批应答前无客户端单号的逐笔 ' + leg + '/' + mode, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t, undefined, { autoResume: false });
      await f.start({ qty: '300', slice: '200', intervalSec: 5 });
      if (mode === 'last') {
        await f.service.tick();
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      f.flags.delayedAck = 40;
      const beforeAck = (o: Row) => {
        const row = { user_id: uid, order_id: o.order_id, symbol: o.symbol, side: o.side,
          transaction_id: mode === 'missing' || mode === 'last' ? '' : '771', qty: o.qty,
          price: ['bad-price', 'missing', 'last'].includes(mode) ? '8' : o.price ?? '10',
          create_time: String(Date.now() + (mode === 'future' ? 1001 : 0)) };
        if (mode === 'bad-copy') f.push('usertrades', row);
        f.push('usertrades', { ...row, price: mode === 'bad-copy' ? '' : row.price,
          attribute: mode === 'adl' ? 'ADL' : 'COMMON' });
        f.fill(o, o.qty, Date.now(), o.price ?? '10');
      };
      if (leg === 'GATE') f.flags.onMaker = beforeAck;
      else f.flags.onIoc = beforeAck;
      await f.service.tick();
      const job = f.ledger().job!;
      if (mode === 'good') {
        assert.equal(job.status, 'running', job.message);
        assert.equal(job.done, '200');
        assert.equal(job.nextAt, Date.now() + 5000);
        assert.equal(f.orders.length, 2);
      } else {
        assert.equal(job.status, 'review', job.message);
        const count = (mode === 'last' ? 2 : 0) + (leg === 'GATE' ? 1 : 2);
        assert.equal(f.orders.length, count, job.message);
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
        await f.service.tick();
        assert.equal(f.orders.length, count);
      }
    });
  }
}

for (const mode of ['early', 'early-last', 'disputed', 'disputed-last', 'clean']) {
  test('KORU 分批结清前的撤单回报 ' + mode, { timeout: 7000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async ms => {
      t.mock.timers.tick(Math.min(ms, 300));
      await delay(2);
    } });
    await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    if (mode.endsWith('last')) {
      await f.service.tick();
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const prior = f.orders.length;
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      t.mock.timers.tick(100);
      f.publish('GATE'); f.publish('BINANCE');
      f.tickers.at(-1)!.push(bookTicker('10.01', '10.02'));
    };
    f.flags.onMaker = o => {
      if (f.orders.length > prior + 1) return f.fill(o, o.qty);
      f.push('order', o);
      setImmediate(() => {
        t.mock.timers.tick(2000);
        f.publish('GATE'); f.publish('BINANCE');
        f.tickers.at(-1)!.push(bookTicker(o.price, '10.02'));
      });
    };
    f.flags.onCancel = o => {
      const at = Date.now();
      f.fill(o, '120', at - (mode.startsWith('early') ? 1500 : 0));
      o.state = 'CANCELLED';
      f.push('order', o);
      o.update_time = String(at);
      if (mode.startsWith('disputed')) {
        o.executed_qty = '150';
        f.qty.GATE = String(prior ? 350 : 150);
      } else f.push('order', o);
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.equal(f.flags.cancels, 1, j.message);
    if (mode === 'clean') {
      assert.equal(j.status, 'running', j.message);
      assert.deepEqual(f.orders.map(o => o.executed_qty), ['120', '120', '80', '80']);
      assert.equal(j.done, '200');
      assert.equal(j.nextAt, Date.now() + 5000);
    } else {
      assert.match(j.status, /review|paused/, j.message);
      assert.equal(f.orders.filter(o => o.exchange_type === 'GATE').length, prior / 2 + 1, j.message);
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      assert.equal(f.orders.filter(o => o.exchange_type === 'GATE').length, prior / 2 + 1);
    }
  });
}

for (const offset of [0, 1, -1]) {
  test('KORU 分批同量撤单不能推迟已确认的部分成交 ' + offset, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    let failOnce = true;
    f.flags.onMaker = o => {
      if (f.orders.length !== 1) return f.fill(o, o.qty);
      f.qty.GATE = '4';
      const at = Date.now();
      Object.assign(o, { state: 'PARTIALLY_FILLED', executed_qty: '4', executed_avg_price: o.price, update_time: String(at) });
      f.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900091', price: o.price, qty: '4', create_time: String(at + offset),
      });
      f.hooks.detailResponse = () => {
        if (failOnce) { failOnce = false; return new Response('offline', { status: 503 }); }
        return undefined;
      };
    };
    f.flags.onCancel = o => {
      Object.assign(o, { state: 'CANCELLED', update_time: String(Date.now()) });
      f.push('order', o);
    };
    await f.start({ qty: '20', slice: '10', intervalSec: 5 });
    await f.service.tick();
    const j = f.ledger().job!;
    assert.equal(failOnce, false);
    assert.equal(j.status, 'running', j.message);
    assert.equal(j.done, '10');
    assert.deepEqual(f.orders.map(o => o.executed_qty), ['4', '4', '6', '6']);
  });
}

for (const mode of ['partial', 'full', 'cancel-filled', 'partial-quantity', 'partial-pushed', 'full-quantity', 'partial-stale',
  'full-stale', 'partial-stale-short', 'full-stale-short', 'partial-reduced', 'full-reduced', 'partial-low', 'full-low', 'partial-id', 'full-id', 'partial-expired', 'full-expired']) {
  test('KORU 分批对冲前补读持仓时间 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.flags.skipPosition = mode !== 'partial-pushed';
    f.hooks.restAssets = poolRows;
    const full = mode.startsWith('full');
    const paired = full || mode === 'cancel-filled' ? '200' : '199.5';
    let reads = 0, positions = 0;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, full ? o.qty : '199.5');
      f.hooks.beforeAccount = async () => {
        if (f.orders[1] || drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
        if (mode.endsWith('low')) f.flags.margin = reads === 2 ? '1' : '100000';
        if (mode.endsWith('expired') && reads === 2) t.mock.timers.tick(10000);
      };
    };
    if (mode === 'cancel-filled') f.flags.onCancel = o => f.fill(o, o.qty);
    f.hooks.restPosition = row => {
      if (row.symbol !== symbol('GATE') || f.orders[1] || drain.busy) return row;
      positions++;
      if (positions === 2 || (positions > 2 && mode.endsWith('stale')) || (positions === 3 && mode.endsWith('stale-short'))) {
        row.update_time = String(Number(f.orders[0].update_time) - 100);
        if (mode.endsWith('quantity') || mode === 'partial-pushed') row.position_qty = '120';
        if (mode.endsWith('reduced')) {
          t.mock.timers.tick(10);
          row.position_qty = '100';
          row.update_time = String(Date.now());
        }
        if (mode.endsWith('id')) row.position_id = '999';
      }
      return row;
    };
    await f.service.tick();
    const j = f.ledger().job!;
    const note = JSON.stringify([reads, positions, j.message, j.pushChecks]);
    // 持续落后时补读有界且不发单，短暂落后恢复后只对冲一次。
    if (mode.endsWith('stale')) assert.ok(positions > 3 && positions <= 10, note);
    else assert.ok(positions >= 2 && positions <= (mode.endsWith('stale-short') ? 4 : 3), note);
    if (['partial-stale-short', 'full-stale-short', 'partial', 'full', 'cancel-filled', 'partial-quantity', 'partial-pushed', 'full-quantity'].includes(mode)) {
      assert.equal(positions, mode.endsWith('stale-short') ? 4 : 3, note);
      assert.deepEqual(f.orders.map(o => o.executed_qty), [paired, paired], note);
      assert.equal(j.status, 'running', note);
      assert.equal(j.done, paired);
      assert.equal(j.nextAt, Date.now() + 5000, note);
    } else {
      assert.equal(j.status, 'review', note);
      assert.equal(j.done, '0', note);
      if (mode.endsWith('reduced')) assert.equal(positions, 2, note);
      assert.equal(f.orders.length, 1, note);
      t.mock.timers.tick(5000);
      await f.service.tick();
      assert.equal(f.orders.length, 1, note);
    }
  });
}

for (const mode of ['first', 'second', 'strict', 'twice', 'uncaught', 'fresh', 'fresh-after', 'extra', 'replaced', 'low', 'missing-time']) {
  test('KORU 分批资产更新与持仓延迟重叠 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.flags.skipPosition = true;
    f.hooks.restAssets = poolRows;
    let reads = 0, before = 0, positions = 0;
    const filled = mode === 'strict' ? '199.5' : '200';
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, filled);
      f.hooks.beforeAccount = async () => {
        if (f.orders[1]?.state !== 'FILLED') {
          if (mode === 'strict' && !drain() && !before++) f.push('asset', usdcCash);
          return;
        }
        if (++reads <= (mode === 'fresh-after' ? 1 : 2)) f.push('asset', { ...usdcCash, price: reads === 1 ? '1' : '1.01' });
        if (mode === 'low') f.flags.margin = reads === 1 ? '1' : '100000';
      };
    };
    f.hooks.restPosition = row => {
      if (row.symbol !== symbol('BINANCE') || f.orders[1]?.state !== 'FILLED') return row;
      positions++;
      if (mode === 'replaced' && positions > 1) return { ...row, position_id: '999' };
      if (mode === 'fresh-after' && positions === 2) {
        t.mock.timers.tick(10);
        return { ...row, position_qty: '-100', update_time: String(Date.now()) };
      }
      if (mode === 'uncaught' || (mode === 'second' ? positions === 2 : positions <= (mode === 'twice' ? 2 : 1))) {
        row.position_qty = mode === 'extra' ? '-201' : '-120';
        row.update_time = String(Date.now() - (mode === 'fresh' ? 0 : 100));
        if (mode === 'missing-time') delete row.update_time;
      }
      return row;
    };
    await f.service.tick();
    const j = f.ledger().job!;
    const note = JSON.stringify([reads, positions, j.message, j.pushChecks]);
    assert.equal(j.done, filled, note);
    assert.deepEqual(f.orders.map(o => o.executed_qty), [filled, filled], note);
    // A risk pause also verifies the account at exit. It grants no retry.
    assert.ok(positions > 0 && positions <= (mode === 'low' ? 5 : 4), note);
    assert.ok((j.pushChecks ?? []).filter(c => c.result.includes('补读完整专户')).length <= 2, note);
    const safe = ['first', 'second', 'strict', 'twice'].includes(mode);
    if (safe) {
      assert.equal(j.status, 'running', note);
      assert.ok(positions >= 3, note);
      assert.equal(j.nextAt, Date.now() + 5000);
    } else {
      assert.match(j.status, /paused|review/, note);
      if (mode === 'uncaught') assert.equal(positions, 3, note);
      if (mode === 'fresh-after') assert.equal(positions, 2, note);
      if (mode === 'low') assert.match(note, /保证金|可用/);
      if (['fresh', 'extra', 'missing-time'].includes(mode)) assert.equal(positions, 1, note);
    }
    f.hooks.beforeAccount = async () => {};
    f.hooks.restPosition = row => row;
    f.flags.onMaker = o => f.fill(o, o.qty);
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const left = new D(300).minus(filled).toFixed();
    assert.deepEqual(f.orders.slice(2).map(o => o.qty), safe ? [left, left] : [], f.ledger().job!.message);
  });
}

for (const when of ['before-full', 'after-full', 'during-check']) {
  test('KORU 分批整单逐笔不能跨越更早的累计成交 ' + when, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      t.mock.timers.tick(50);
      const trade = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '777', price: o.price, qty: o.qty, create_time: String(Date.now()) };
      if (when === 'before-full') f.push('usertrades', trade);
      f.fill(o, o.qty);
      if (when !== 'before-full') f.push('usertrades', trade);
      const earlier = { ...o, executed_qty: '20', state: 'PARTIALLY_FILLED', update_time: String(Date.now() - 30) };
      if (when !== 'during-check') f.push('order', earlier);
      f.hooks.beforeAccount = async () => {
        if (++reads === 1) f.push('asset', usdcCash);
        if (when === 'during-check' && reads === 2) f.push('order', earlier);
      };
    };
    await f.service.tick();
    const job = f.ledger().job!;
    if (when === 'during-check') assert.ok(reads >= 2, job.message);
    assert.equal(job.status, 'review', job.message);
    assert.equal(job.done, '0');
    assert.equal(f.orders.length, 1);
  });
}

for (const mode of ['caught', 'behind', 'changed']) {
  test('KORU 分批撤余后原号查询追赶已见撤单 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, lookups = 0, cancels = 0;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, '199.5');
      f.hooks.beforeAccount = async () => {
        t.mock.timers.tick(10);
        if (drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
      };
    };
    f.flags.onCancel = o => {
      cancels++;
      f.cancel(o);
      const update_time = String(Number(o.update_time) + 1);
      f.push('order', { ...o, update_time });
      f.hooks.lookupReply = r => {
        if (r !== o || ++lookups === 1 || mode === 'behind') return r;
        return { ...o, update_time, executed_avg_price: mode === 'changed' ? '8' : o.executed_avg_price };
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.equal(cancels, 1, j.message);
    assert.ok(lookups >= 2, j.message);
    const safe = mode === 'caught';
    assert.deepEqual(f.orders.map(o => o.qty), safe ? ['200', '199.5'] : ['200'], j.message);
    assert.equal(j.status, safe ? 'running' : 'review', j.message);
    if (safe) assert.equal(j.nextAt, Date.now() + 5000);
  });
}

for (const mode of ['good', 'bad-price', 'bad-id']) {
  test('KORU 分批未撤余的部分成交对冲前逐笔核验 ' + mode, { timeout: 10000 }, async t => {
    const f = await exchange(t);
    f.flags.gateAsk = '10.1';
    f.flags.shortBid = '10.05';
    await f.start({ qty: '20', slice: '10', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    f.flags.onMaker = o => {
      f.fill(o, '4');
      f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: mode === 'bad-id' ? '' : '777', price: mode === 'bad-price' ? '8' : o.executed_avg_price,
        qty: '4', create_time: o.update_time });
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        f.push('asset', usdcCash);
      };
    };
    await f.service.tick();
    const job = f.ledger().job!;
    const safe = mode === 'good';
    assert.equal(job.status, safe ? 'running' : 'review', job.message);
    assert.equal(job.done, safe ? '4' : '0', job.message);
    assert.deepEqual(f.orders.map(o => o.qty), safe ? ['10', '4'] : ['10'], job.message);
  });
}

test('KORU 分批足量撤销的市价单也核对逐笔金额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '300', slice: '200', intervalSec: 5 });
  f.flags.skipPush = 'IOC';
  f.flags.onIoc = o => {
    f.fill(o, o.qty, Date.now(), '8');
    o.state = 'CANCELLED';
    o.executed_avg_price = '10.01';
  };
  await f.service.tick();
  const ledger = f.ledger(), j = ledger.job!;
  assert.equal(j.status, 'review', j.message);
  assert.equal(j.ioc?.text, f.orders[1].text);
  assert.equal(j.done, '0');
  assert.equal(ledger.iocEvidence?.pendingConflict, true);
  assert.equal(ledger.iocEvidence?.pendingIdentityConflict, false);
  assert.equal(ledger.iocEvidence?.pendingOrderAvg, '10.01');
  assert.equal(ledger.iocEvidence?.pendingTrades['trade-' + f.orders[1].order_id].tradePrice, '8');
  assert.match(j.message, /逐笔|均价/);
  f.flags.skipPush = '';
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  assert.equal(f.orders.length, 2);
});

for (const mode of ['cancel-full', 'cancel-missing', 'cancel-partial', 'bad-gate', 'bad-short', 'copy-gate', 'copy-short']) {
  test('KORU 分批撤余和最后一批逐笔冲突 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    const cancel = mode.startsWith('cancel-');
    if (!cancel) {
      await f.service.tick();
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    function badTrade(o: Row) {
      const row = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '821', qty: o.executed_qty, price: o.executed_avg_price, create_time: o.update_time };
      if (mode.startsWith('copy-')) f.push('usertrades', row);
      f.push('usertrades', { ...row, transaction_id: mode.startsWith('bad-') ? '' : row.transaction_id,
        price: mode.startsWith('copy-') ? '' : '8' });
    }
    if (cancel) {
      f.flags.onMaker = o => {
        f.push('order', o);
        setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
      };
      f.flags.onCancel = o => {
        f.fill(o, mode === 'cancel-partial' ? '199.5' : o.qty);
        badTrade(o);
        if (mode === 'cancel-partial') f.cancel(o);
      };
      if (mode === 'cancel-missing') f.hooks.cancelReply = () => ({
        result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '',
      });
    } else if (mode.endsWith('gate')) f.flags.onMaker = o => { f.fill(o, o.qty); badTrade(o); };
    else f.flags.onIoc = o => { f.fill(o, o.qty); badTrade(o); };
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(job.status, 'review', job.message);
    const count = cancel ? 1 : mode.endsWith('gate') ? 3 : 4;
    assert.equal(f.orders.length, count, job.message);
    t.mock.timers.tick(5000);
    await f.service.tick();
    assert.equal(f.orders.length, count);
  });
}

for (const mode of ['same', 'late-position', 'late-strict', 'adl-position', 'late-conflict']) {
  test('KORU 分批单币核仓同时收到持仓回报 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.skipPosition = true;
    let pushed = false, first = true;
    const lookups: string[] = [];
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.hooks.beforeAccount = async () => {
        if (pushed) return;
        if (first && mode === 'late-strict') {
          first = false;
          f.hooks.onLookup = row => { lookups.push(row.exchange_type); };
          f.push('asset', { ...f.asset(), available_balance: '90000' });
          return;
        }
        pushed = true;
        f.push('position', { ...f.position('BINANCE'), attribute: mode === 'adl-position' ? 'ADL' : 'COMMON',
          update_time: String(Date.now() - (mode.startsWith('late-') ? 500 : 0)) });
        f.push('asset', f.asset());
        f.hooks.onLookup = row => { lookups.push(row.exchange_type); };
        if (mode === 'late-conflict') f.hooks.lookupReply = row => ({ ...row, executed_avg_price: '7' });
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.ok(pushed, j.message);
    assert.equal(j.done, '200', j.message);
    if (mode === 'same' || mode === 'late-position' || mode === 'late-strict') {
      assert.equal(j.status, 'running', j.message);
      assert.deepEqual(lookups.sort(), ['BINANCE', 'GATE']);
      assert.equal(j.nextAt, Date.now() + 5000);
    } else {
      assert.match(j.status, /review|paused/, j.message);
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      assert.equal(f.orders.length, 2, j.message);
    }
  });
}
