import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D } from '../src/crossex/guards.ts';
import { conflict } from '../src/crossex/ledger.ts';
import { type Row, uid, symbol, result, exchange, zeroUsdc, usdcCash, usdcDebt, poolRows, liveOverlap } from './crossex-ws-fixture.ts';

const priorFaults = ['next-live', 'reconnected', 'old-error', 'terminal-error', 'trade-error', 'trade-changed',
  'trade-reconnected', 'hedge-trade-changed'];
const priorRepeats = ['old-safe', 'trade-safe', 'hedge-trade-safe'];
for (const fault of ['list-back', 'list-average', 'push-average', 'trade-clock', 'repeated-fill', 'after-settle', 'after-hedge',
  'ioc-error', 'ioc-changed', 'ioc-bad-id', 'idle', 'next-bad-time', 'reconnected-bad-time',
  ...priorFaults, ...priorRepeats, 'clean']) {
  test('KORU 部成复查保留逐量反证并核实补单后才可续挂 ' + fault, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let checkedIoc = false;
    let priorOpen: Row;
    let priorTrade: Row;
    function recordTrade(o: Row) {
      priorTrade = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '501', price: o.executed_avg_price, qty: '1', create_time: o.update_time };
      f.push('usertrades', priorTrade);
    }
    let liveAtSignal = false, cancelledAtSignal = false;
    f.flags.onMaker = o => {
      if (o !== f.orders[0]) {
        if (priorFaults.includes(fault) || priorRepeats.includes(fault)) {
          setTimeout(() => {
            liveAtSignal = o.state === 'OPEN';
            if (fault.includes('trade-')) {
              f.push('usertrades', fault.endsWith('-safe') ? priorTrade :
                fault === 'trade-error' ? { ...priorTrade, error: 'bad' } : { ...priorTrade, qty: '2' });
            } else if (fault.endsWith('-error')) {
              f.push('order', { ...(fault === 'terminal-error' ? f.orders[0] : priorOpen), error: 'bad' });
            } else {
              f.push('order', fault === 'old-safe' ? priorOpen :
                { ...priorOpen, update_time: String(Number(priorOpen.update_time) + 1) });
            }
            // The signal can precede the first verified live lookup. Give
            // the cancellation a turn before simulating another match.
            setTimeout(() => { if (o.state === 'OPEN') f.fill(o, o.qty); }, 200);
          }, 50);
        } else f.fill(o, o.qty);
        return;
      }
      const open = { ...o };
      priorOpen = open;
      f.fill(o, '194.5');
      if (fault.startsWith('trade-') && fault !== 'trade-clock') recordTrade(o);
      if (fault === 'push-average') f.push('order', { ...o, executed_avg_price: '7' });
      if (fault === 'trade-clock' || fault === 'repeated-fill') {
        t.mock.timers.tick(2);
        o.update_time = String(Date.now());
        if (fault === 'trade-clock') f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text,
          symbol: o.symbol, side: o.side, transaction_id: '501', price: o.price, qty: '1', create_time: o.update_time });
        else f.push('order', o);
        f.push('order', { ...open, update_time: String(Date.now() - 1) });
      }
      t.mock.timers.tick(1);
      f.hooks.openOrders = active => !active.length ? active :
        fault === 'list-back' ? [{ ...open, update_time: String(Date.now()) }] :
        fault === 'list-average' ? [{ ...o, executed_avg_price: '7' }] : active;
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        f.hooks.beforeAccount = async () => {
          if (fault === 'after-settle') {
            f.hooks.beforeAccount = async () => {};
            f.push('order', { ...open, update_time: String(Number(open.update_time) + 1) });
          }
        };
        f.push('asset', usdcCash);
      };
      f.hooks.lookupReply = row => {
        if (row !== f.orders[1]) return row;
        if (fault === 'after-hedge') f.push('order', { ...open, update_time: String(Number(open.update_time) + 1) });
        checkedIoc = true;
        return fault === 'ioc-changed' ? { ...row, state: 'CANCELLED', executed_qty: '194.4' } : row;
      };
    };
    f.flags.onCancel = o => {
      t.mock.timers.tick(2);
      f.cancel(o);
      if (liveAtSignal && o !== f.orders[0]) cancelledAtSignal = true;
    };
    f.flags.onIoc = o => {
      if (fault === 'ioc-error') o.error = 'bad';
      if (fault === 'ioc-bad-id') {
        f.flags.skipPosition = true;
        f.hooks.restPosition = row => row.symbol === symbol('BINANCE') ? { ...row, position_id: 'bogus', create_time: '0' } : row;
      }
      f.fill(o, o.qty);
      if (fault.startsWith('hedge-trade-') && o === f.orders[1]) recordTrade(o);
      t.mock.timers.tick(1);
      f.publish('BINANCE');
    };
    await f.service.tick();
    const job = f.ledger().job!;
    const sent = f.dispatched.map(o => o.qty);
    if (['clean', 'idle', ...priorFaults, ...priorRepeats].includes(fault) || fault.endsWith('-bad-time')) {
      assert.deepEqual(sent, ['200', '194.5'], job.message);
      assert.equal(job.done, '194.5');
      assert.equal(checkedIoc, true);
      assert.equal(job.status, 'running', job.message);
      assert.equal(job.nextAt, Date.now() + 5000);
      t.mock.timers.tick(4999);
      if (fault === 'idle') f.push('order', { ...priorOpen!, update_time: String(Number(priorOpen!.update_time) + 1) });
      if (fault.includes('reconnected')) f.ws.close(1006);
      if (fault.endsWith('-bad-time')) f.hooks.restPosition = row => ({ ...row, update_time: '' });
      await f.service.tick();
      assert.equal(f.dispatched.length, 2);
      t.mock.timers.tick(1);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      const next = f.ledger().job!;
      if (fault === 'idle' || fault.endsWith('-bad-time')) {
        assert.equal(f.dispatched.length, 2);
        assert.notEqual(next.status, 'running');
        if (fault.endsWith('-bad-time')) assert.match(next.message, /交易所时间/);
      } else if (priorFaults.includes(fault)) {
        assert.equal(liveAtSignal, true);
        assert.equal(cancelledAtSignal, true, next.message);
        assert.equal(next.done, '194.5');
        assert.notEqual(next.status, 'running');
        assert.deepEqual(f.dispatched.map(o => o.qty), ['200', '194.5', '200']);
      } else {
        assert.equal(next.done, '394.5', next.message);
        if (priorRepeats.includes(fault)) assert.equal(liveAtSignal, true);
        if (fault === 'clean') {
          t.mock.timers.tick(5000);
          f.publish('GATE'); f.publish('BINANCE');
          await f.service.tick();
          assert.deepEqual(f.dispatched.map(o => o.qty), ['200', '194.5', '200', '200', '5.5', '5.5']);
          assert.equal(f.ledger().job!.status, 'completed');
        }
      }
    } else if (fault.startsWith('ioc-') || fault === 'after-hedge') {
      assert.deepEqual(sent, ['200', '194.5'], job.message);
      assert.notEqual(job.status, 'running');
      if (fault === 'ioc-changed') assert.equal(checkedIoc, true);
    } else {
      assert.deepEqual(sent, ['200'], job.message);
      assert.equal(job.status, 'review');
      if (fault === 'after-settle') assert.equal(job.pendingHedge?.gateFilled, '194.5');
      else {
        assert.equal(job.pending?.text, f.orders[0].text);
        assert.equal(f.ledger().pendingConflict, true);
      }
    }
  });
}

for (const fault of ['clock', 'position-churn', 'lagging-rest', 'position-churn-short', 'lagging-rest-short', 'bad-id', 'future-id', 'missing-id', 'natural', 'split-hedge']) {
  test('KORU 部成复查时钟、身份与独立预算 ' + fault, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '400', slice: '200' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      f.flags.skipPosition = fault.endsWith('-id') || fault.startsWith('lagging-rest');
      f.fill(o, '199.5');
      if (fault === 'clock') {
        t.mock.timers.tick(75);
        f.hooks.onLookup = () => {
          t.mock.timers.tick(1800);
          f.publish('GATE'); f.publish('BINANCE');
        };
      }
      if (fault === 'natural') f.cancel(o);
      f.hooks.restPosition = row => {
        if (reads >= 2 && (fault === 'lagging-rest' || (fault === 'lagging-rest-short' && reads <= 3))) return { ...row, position_qty: '100', position_value: '1000' };
        if (fault === 'bad-id') return { ...row, position_id: 'bogus', create_time: '0' };
        if (fault === 'future-id') return { ...row, create_time: String(Date.now() + 990000), update_time: String(Date.now() + 990000) };
        if (fault === 'missing-id' && !f.flags.cancels) return { ...row, position_id: '', create_time: '' };
        return row;
      };
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        if (++reads === 1) {
          f.push('asset', usdcCash);
          if (fault === 'clock') t.mock.timers.tick(4550);
        } else if (fault === 'position-churn' || (fault === 'position-churn-short' && reads <= 3)) f.push('position', f.position('GATE'));
      };
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      if (fault === 'missing-id') f.ids.GATE = '9099';
      if (fault === 'split-hedge') f.flags.maxMarket = '100';
    };
    f.flags.onIoc = o => { f.fill(o, o.qty); t.mock.timers.tick(1); f.publish('BINANCE'); };
    await f.service.tick();
    const job = f.ledger().job!;
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    if (fault === 'natural' || fault === 'split-hedge' || fault.endsWith('-short')) {
      assert.deepEqual(markets, fault === 'split-hedge' ? ['100', '99.5'] : ['199.5'], job.message);
      assert.equal(job.done, '199.5');
      if (fault === 'natural') {
        assert.equal(f.flags.cancels, 0);
        assert.notEqual(job.status, 'running');
      }
    } else {
      assert.deepEqual(markets, [], job.message);
      assert.equal(job.status, 'review');
      if (fault === 'position-churn' || fault === 'lagging-rest') assert.ok(reads > 3 && reads <= 10, String(reads));
    }
  });
}

for (const fault of ['reduction', 'payload-error', 'result-error', 'outer-error', 'bad-fill', 'rest-bad-fill', 'rest-valid', 'id-only']) {
  test('KORU 部成复查拒绝撤单反证及被旧实仓掩盖的减仓 ' + fault, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '400', slice: '200' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      f.flags.skipPosition = fault === 'reduction';
      f.flags.restIoc = fault.startsWith('rest-');
      f.fill(o, '199.5');
      const at = Date.now(), stale = f.position('GATE');
      f.hooks.restPosition = row => fault === 'reduction' && row.symbol === symbol('GATE') && reads <= 3 ? stale : row;
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
        if (reads === 2 && fault === 'reduction') {
          f.qty.GATE = '0.1';
          f.push('position', { ...f.position('GATE'), update_time: String(at + 1) });
        }
      };
    };
    f.flags.onCancel = o => {
      t.mock.timers.tick(2);
      f.cancel(o);
      if (fault === 'rest-bad-fill') f.hooks.restCancelReply = Response.json({ ...o, executed_qty: '199.4' });
    };
    f.hooks.cancelReply = o => {
      if (fault === 'payload-error') return { payload: { ...o, error: 'rejected' } };
      if (fault === 'result-error') return { result: { code: '100000', error: 'rejected' } };
      if (fault === 'outer-error') return { error: 'rejected' };
      if (fault === 'bad-fill') return { payload: { ...o, executed_qty: '199.4' } };
      if (fault === 'id-only') return { payload: o.order_id };
    };
    await f.service.tick();
    const job = f.ledger().job!;
    const valid = fault === 'rest-valid' || fault === 'id-only';
    assert.deepEqual(f.orders.map(o => o.qty), valid ? ['200', '199.5'] : ['200'], job.message);
    assert.equal(job.status, valid ? 'running' : 'review', job.message);
    if (fault.startsWith('rest-')) assert.ok(f.rest.includes('DELETE orders/100'));
    if (fault === 'reduction') assert.equal(f.qty.GATE, '0.1');
  });
}

for (const conflict of [false, true]) {
  test('KORU 跨所保证金人工继续后首次核仓暂缺，按账本核清上批原单 ' + conflict, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20' });
    f.hooks.restAssets = poolRows;
    await f.service.tick();
    assert.equal(f.ledger().job?.done, '10');
    await f.pause(id);
    f.restart();
    await f.resume(id, '10');
    f.hooks.restAssets = () => { f.hooks.restAssets = poolRows; return []; };
    await f.service.tick();
    assert.match(f.ledger().job!.message, /自动复查/);
    const seen: string[] = [];
    f.hooks.lookupReply = o => {
      seen.push(o.exchange_type);
      return conflict && o === f.orders[1] ? { ...o, executed_qty: '1' } : o;
    };
    t.mock.timers.tick(1200);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.deepEqual(seen.slice(0, 2).sort(), ['BINANCE', 'GATE'], job.message);
    assert.equal(job.status, conflict ? 'paused' : 'completed', job.message);
    assert.equal(job.done, conflict ? '10' : '20');
    assert.equal(f.orders.length, conflict ? 2 : 4);
    if (conflict) {
      assert.equal(job.autoResume, undefined);
      assert.equal(job.nextAt, null);
      assert.doesNotMatch(JSON.stringify(job.pushChecks), /尚未完成/);
    }
  });
}

for (const done of ['0', '10']) {
  test('KORU 继续后自动复查必须核对最近的零成交原号 ' + done, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '30' });
    if (done === '10') {
      await f.service.tick();
      t.mock.timers.tick(1200);
      f.publish('GATE'); f.publish('BINANCE');
    }
    let pause: Promise<unknown> | undefined;
    f.flags.onMaker = o => { f.push('order', o); pause = f.pause(id); };
    await f.service.tick();
    await pause;
    const last = f.orders.at(-1)!;
    const count = f.orders.length;
    assert.equal(last.state, 'CANCELLED');
    assert.equal(f.ledger().job!.done, done);
    f.restart();
    await f.resume(id, done === '0' ? '30' : '20');
    f.flags.onMaker = o => f.fill(o, o.qty);
    f.hooks.restAssets = () => { f.hooks.restAssets = r => [r]; return []; };
    await f.service.tick();
    assert.match(f.ledger().job!.message, /自动复查/);
    let checked = false;
    f.hooks.lookupReply = o => {
      if (o !== last) return o;
      checked = true;
      return { ...o, state: 'OPEN' };
    };
    t.mock.timers.tick(1200);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    assert.ok(checked, f.ledger().job!.message);
    assert.equal(f.ledger().job!.status, 'paused');
    assert.equal(f.orders.length, count);
    assert.equal(f.ledger().job!.done, done);
    if (done === '10') {
      assert.equal(f.ledger().job!.autoResume, undefined);
      assert.equal(f.ledger().job!.koruPlanBasis?.text, last.text);
      assert.equal(f.ledger().job!.koruPlanBasis?.filled, '0');
    }
  });
}

test('CX-KORU-BETWEEN 手动继续后原号复查被拒须撤权，执行账与待查原号不符仍待核', async t => {
  for (const mismatch of [false, true]) await t.test(mismatch ? '原号不符' : '原号一致', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20' });
    await f.service.tick();
    const first = f.ledger();
    assert.equal(first.job!.done, '10');
    assert.equal(first.inBatch, false);
    await f.pause(id);
    if (mismatch) f.mutateLedger(s => { s.job!.lastOrders.find(o => o.venue === 'BINANCE')!.id = '999'; });
    f.restart();
    await f.resume(id, '10');
    f.hooks.restAssets = () => { f.hooks.restAssets = poolRows; return []; };
    await f.service.tick();
    assert.match(f.ledger().job!.message, /自动复查/);
    f.hooks.lookupReply = o => o === f.orders[0] ? { ...o, executed_qty: '1' } : o;
    t.mock.timers.tick(1200);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const rejected = f.ledger();
    assert.equal(rejected.job!.status, mismatch ? 'review' : 'paused', rejected.job!.message);
    assert.equal(rejected.job!.autoResume, undefined);
    assert.equal(rejected.job!.nextAt, null);
    assert.equal(rejected.job!.done, '10');
    assert.deepEqual(rejected.owned, first.owned);
    assert.equal(f.orders.length, 2);
    f.hooks.lookupReply = o => o;
    f.restart();
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(5000);
      await f.service.tick();
    }
    assert.equal(f.dispatched.length, 2);
    assert.equal(f.ledger().job!.done, '10');
    assert.deepEqual(f.ledger().owned, first.owned);
  });
});

for (const change of ['cash', 'debt', 'upnl', 'available-upnl', 'before-hedge', 'negative']) {
  test('KORU 全户折算风险不能被同量旧价或后来的好价覆盖 ' + change, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const hedge = change === 'before-hedge';
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    await f.start({ qty: '20' });
    const adverse = () => {
      if (change === 'negative') f.push('asset', { ...usdcCash, coin: 'BTC', balance: '-1', available_balance: '-1',
        equity: '0', upnl: '0', liability: undefined, price: '100000' });
      else if (change === 'upnl') f.push('asset', { ...poolRows(f.asset())[1], upnl: '-99979', equity: undefined });
      else if (change === 'available-upnl') f.push('asset', { ...poolRows(f.asset())[1], upnl: '-99979', balance: undefined, equity: undefined });
      else if (change === 'debt') f.push('asset', { ...usdcDebt, price: '5' });
      else f.push('asset', { ...usdcCash, price: '0.1' });
      f.push('asset', change === 'debt' ? usdcDebt : usdcCash);
    };
    if (hedge) {
      f.flags.onMaker = o => { f.fill(o, o.qty); f.flags.margin = '21'; adverse(); };
    } else {
      await f.service.tick();
      assert.equal(f.ledger().job?.done, '10');
      f.flags.margin = '45';
      adverse();
      t.mock.timers.tick(1200);
      f.publish('GATE'); f.publish('BINANCE');
    }
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, hedge ? 1 : 2, job.message);
    assert.match(job.status, /^(paused|review)$/);
    assert.match(job.message, change === 'negative' ? /BTC.*liability/ : /保证金|额度/);
  });
}

for (const matched of [true, false]) {
  test('KORU 跨所保证金无合约盈亏的资产漏报 upnl，负债一致 ' + matched, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    await f.start({ qty: '20' });
    await f.service.tick();
    assert.equal(f.ledger().job!.done, '10');
    f.push('asset', { ...usdcDebt, equity: undefined, upnl: undefined, liability: matched ? '10' : '1' });
    f.push('asset', usdcDebt);
    t.mock.timers.tick(1500);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, matched ? 4 : 2, job.message);
    assert.equal(job.done, matched ? '20' : '10');
    assert.equal(job.status, matched ? 'completed' : 'paused');
    if (matched) assert.match(JSON.stringify(job.pushChecks), /upnl.*核实/);
    else assert.match(job.message, /USDC.*liability/);
  });
}

for (const when of ['early-zero', 'late-loss', 'late-zero', 'early-gap']) {
  test('KORU 跨所保证金首读与跨批推送 ' + when, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    const zero = { ...zeroUsdc, exchange_type: 'GATE' };
    await f.start({ qty: '20' });
    if (when.startsWith('early')) f.hooks.onAssetsSubscribed = () =>
      f.push('asset', when === 'early-zero' ? zero : { ...usdcCash, equity: undefined });
    else f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.push('asset', when === 'late-zero' ? zero : { ...poolRows(f.asset())[1], upnl: '-99979', equity: '1' });
    };
    await f.service.tick();
    if (when === 'early-gap') {
      assert.equal(f.orders.length, 2);
      const record = f.ledger().job!.pushChecks?.find(c => c.reason.includes('equity 缺失'));
      assert.match(record?.result ?? '', /核实/);
      return;
    }
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, when === 'early-zero' ? 0 : 2, job.message);
    assert.match(job.message, /保证金|资产推送/);
  });
}

for (const event of ['first', 'second', 'split', 'paired', 'duplicate', 'changed', 'excess', 'wrong-id', 'missing',
  'future', 'future-delay', 'missing-id', 'only-no-id', 'damaged-copy', 'price', 'error', 'low', 'identity', 'stop', 'disconnect',
  'conflict', 'timeout', 'unknown', 'paired-over', 'paired-before', 'late-cost', 'late-clean',
  'early-order', 'sliced', 'sliced-cost', 'late-missing-cost', 'next-bad', 'next-good',
  'paired-split-conflict', 'paired-split-ok', 'paired-price', 'next-order-bad', 'next-order-good',
  'next-first-bad', 'next-first-good']) {
  test('KORU 满成逐笔与资金补读并发 ' + event, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, event === 'timeout' ? {
      pause: async ms => { if (ms === 50) t.mock.timers.tick(10_000); },
    } : {});
    const id = await f.start({ qty: '9000', slice: '200', intervalSec: 5, spreadBps: '0', slippageBps: '10' });
    if (event === 'first') {
      await f.pause(id);
      f.qty.GATE = '4103.7';
      f.qty.BINANCE = '-4103.7';
      f.mutateLedger(s => { s.job!.startOwned = '1000'; s.job!.done = '3103.7'; s.owned = { ...f.qty }; });
      f.restart();
      await f.resume(id, '5896.3');
    }
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    if (event === 'early-order') f.hooks.beforeAccount = async () => { t.mock.timers.tick(100); };
    let reads = 0, stop: Promise<unknown> | undefined;
    function full(o: Row) {
      if (event.startsWith('sliced')) {
        f.flags.maxMarket = '100';
        f.flags.depth = '100';
        t.mock.timers.tick(2600);
        f.publish('BINANCE');
      }
      f.fill(o, o.qty, Date.now() - (event === 'early-order' ? 1050 : 0),
        event === 'paired-price' ? new D(o.price).minus('0.001').toFixed() : undefined);
      const trade = {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side, transaction_id: '900002',
        qty: event === 'paired' || event === 'paired-before' || event === 'paired-price' ? '130' :
          event === 'split' || event.startsWith('late-') || event.startsWith('next-') || event.startsWith('paired-split') ||
          event === 'sliced-cost' ? '80' : o.qty,
        price: o.executed_avg_price, create_time: String(Date.now()),
      };
      f.hooks.beforeAccount = async () => {
        reads++;
        if (reads === 1) f.push('asset', usdcCash);
        if (reads === (event === 'second' ? 2 : 1)) {
          if (event === 'wrong-id') trade.order_id = '88888';
          if (event === 'missing') trade.price = '';
          if (event === 'only-no-id') trade.transaction_id = '';
          if (event === 'paired-before') trade.create_time = String(Date.now() - 2);
          if (event.startsWith('paired-split')) {
            if (event === 'paired-split-ok') trade.qty = '70';
            trade.create_time = String(Date.now() - 1);
          }
          if (event === 'price') trade.price = new D(trade.price).minus('0.001').toFixed();
          if (event.startsWith('future')) trade.create_time = String(Date.now() + 1001);
          if (!event.startsWith('next-first')) f.push('usertrades', event === 'error' ? { ...trade, error: 'bad' } : trade);
          if (event.startsWith('paired-split')) f.push('usertrades', { ...trade, transaction_id: '900003',
            create_time: o.update_time, qty: event === 'paired-split-ok' ? '130' : '120' });
          if (event === 'future-delay') t.mock.timers.tick(10);
          if (event === 'missing-id') f.push('usertrades', { ...trade, transaction_id: '', qty: '0.1' });
          if (event === 'damaged-copy') f.push('usertrades', { ...trade, price: '' });
          if (event === 'duplicate') f.push('usertrades', trade);
          if (event === 'split' || event.startsWith('next-order')) f.push('usertrades', { ...trade, transaction_id: '900003', qty: '120' });
          if (event === 'excess') f.push('usertrades', { ...trade, transaction_id: '900003', qty: '0.1' });
        }
        if (reads === 2) {
          if (event === 'changed') f.push('usertrades', { ...trade, qty: '199' });
          if (event === 'conflict') f.push('order', { ...o, state: 'CANCELLED' });
          if (event === 'low') f.flags.margin = '0';
          if (event === 'stop') stop = f.stop(id);
          if (event === 'disconnect') f.ws.close(1006);
          if (event === 'unknown') { f.flags.throwAfter = 'IOC'; f.flags.missing = 'IOC'; }
        }
      };
      f.hooks.restPosition = row => event === 'identity' && row.symbol === o.symbol
        ? { ...row, position_id: '999' } : row;
    }
    f.flags.onMaker = o => event.startsWith('paired') ? f.fill(o, '70') : full(o);
    f.flags.onIoc = o => {
      if (event.startsWith('late-') || event === 'sliced-cost') {
        const g = f.orders[0];
        f.push('usertrades', { user_id: uid, order_id: g.order_id, text: g.text, symbol: g.symbol, side: g.side,
          transaction_id: event === 'late-missing-cost' ? '' : '900003', qty: '120', create_time: g.update_time,
          price: event === 'late-cost' || event === 'sliced-cost' ? new D(g.executed_avg_price).minus('0.001').toFixed() : g.executed_avg_price });
      }
      f.fill(o, o.qty);
      if (event.startsWith('sliced')) {
        t.mock.timers.tick(1);
        f.publish('BINANCE');
      }
      if (event.startsWith('paired') && o.qty === '70') {
        t.mock.timers.tick(1);
        full(f.orders[0]);
        f.publish('BINANCE');
      }
    };
    await f.service.tick();
    await stop;
    const s = f.ledger(), j = s.job!;
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    assert.equal(f.dispatched.filter(o => o.type === 'LIMIT').length, 1);
    if (event.startsWith('next-')) {
      assert.equal(j.status, 'running', j.message);
      assert.deepEqual(markets, ['200']);
      const g = f.orders[0];
      f.flags.onMaker = next => {
        if (event.startsWith('next-order')) {
          f.push('order', { ...g, state: 'PARTIALLY_FILLED', executed_qty: event === 'next-order-good' ? '80' : '70' });
        } else f.push('usertrades', { user_id: uid, order_id: g.order_id, text: g.text, symbol: g.symbol, side: g.side,
          transaction_id: '900003', qty: event.startsWith('next-first') ? '200' : '120', create_time: g.update_time,
          price: event.endsWith('-bad') ? new D(g.executed_avg_price).minus('0.001').toFixed() : g.executed_avg_price });
        if (event.endsWith('-good')) f.fill(next, next.qty);
        else setTimeout(() => { if (next.state === 'OPEN') f.fill(next, next.qty); }, 200);
      };
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      const after = f.ledger().job!;
      assert.equal(after.done, event.endsWith('-good') ? '400' : '200', after.message);
      if (event.endsWith('-bad')) {
        assert.notEqual(after.status, 'running');
        assert.equal(f.orders[2].state, 'CANCELLED');
        assert.equal(f.dispatched.length, 3);
      }
    } else if (['first', 'second', 'split', 'paired', 'paired-split-ok', 'duplicate', 'late-clean', 'sliced'].includes(event)) {
      assert.equal(j.status, 'running', j.message);
      assert.equal(j.done, event === 'first' ? '3303.7' : '200');
      assert.equal(j.batches, 1);
      assert.deepEqual(markets, event.startsWith('paired') ? ['70', '130'] : event === 'sliced' ? ['100', '100'] : ['200']);
      const target = event === 'first' ? '4303.7' : '200';
      assert.deepEqual(s.owned, { GATE: target, BINANCE: '-' + target, OKX: '0' });
      assert.ok(!j.pending && !j.ioc && !j.pendingHedge && !s.pendingConflict);
      assert.match(JSON.stringify(j.pushChecks), /满成逐笔/);
      assert.equal(j.nextAt, Date.now() + 5000);
      t.mock.timers.tick(4999);
      await f.service.tick();
      assert.equal(f.dispatched.length, markets.length + 1);
      if (event === 'first') {
        t.mock.timers.tick(1);
        f.publish('GATE'); f.publish('BINANCE');
        f.flags.onMaker = o => f.fill(o, o.qty);
        await f.service.tick();
        assert.equal(f.ledger().job!.done, '3503.7');
        assert.deepEqual(f.dispatched.slice(2).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
      }
    } else if (event.endsWith('-cost')) {
      assert.equal(j.status, 'review', j.message);
      const sent = event === 'sliced-cost' ? '100' : '200';
      assert.deepEqual(markets, [sent]);
      assert.equal(j.done, sent);
      assert.ok(j.pending && s.pendingConflict);
    } else if (event.startsWith('paired-')) {
      assert.equal(j.status, 'review', j.message);
      assert.deepEqual(markets, ['70']);
      assert.equal(j.done, '70');
    } else {
      assert.equal(j.status, 'review', j.message);
      assert.equal(j.done, '0');
      assert.deepEqual(markets, event === 'unknown' ? ['200'] : [], j.message);
      if (event === 'timeout') assert.match(j.message, /十秒即时对冲窗口/);
      if (event === 'unknown') {
        assert.ok(j.ioc);
        await f.service.tick();
        assert.equal(f.dispatched.length, 2);
      }
    }
  });
}
