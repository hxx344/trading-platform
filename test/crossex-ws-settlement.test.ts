import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { D } from '../src/crossex/guards.ts';
import { type Row, type Sim, uid, symbol, result, exchange, bookTicker, usdcCash, usdcDebt, poolRows, liveOverlap } from './crossex-ws-fixture.ts';

function pushTrade(f: Sim, o: Row, price = o.executed_avg_price, attribute = 'COMMON') {
  f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
    transaction_id: '902', qty: o.qty, price, create_time: o.update_time, attribute });
}

// 仅首批空腿不推送仓位，使服务走批末 REST 核仓。两腿已经入账后才送达逐笔。
function iocTradeAtSettlement(f: Sim, price?: string) {
  let delivered = false;
  const { onIoc, skipPosition } = f.flags;
  f.flags.onIoc = o => {
    f.flags.onIoc = onIoc;
    f.flags.skipPosition = true;
    f.fill(o, o.qty);
    f.flags.skipPosition = skipPosition;
    f.hooks.beforeAccount = async () => {
      if (delivered || f.ledger().job?.done !== o.qty) return;
      delivered = true;
      pushTrade(f, o, price);
    };
  };
  return () => delivered;
}

test('CX-AMOUNT-KORU 分批市价对冲入账前已见矛盾逐笔时不推进进度，重启保留原号', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t, undefined, { autoResume: false });
  await f.start({ qty: '300', slice: '200', intervalSec: 5 });
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    pushTrade(f, o, '8');
  };
  await f.service.tick();
  for (const restart of [false, true]) {
    if (restart) {
      f.restart();
      t.mock.timers.tick(5000);
      await f.service.tick();
    }
    const s = f.ledger();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), ['200', '200']);
    assert.equal(s.job?.done, '0');
    assert.equal(s.job?.ioc?.text, f.orders[1].text);
    assert.equal(s.iocEvidence?.pendingConflict, true);
    assert.equal(s.iocEvidence?.pendingIdentityConflict, false);
    assert.equal(s.owned.GATE, '200');
    assert.equal(s.owned.BINANCE, '0');
  }
});

test('CX-AMOUNT-KORU 分批核仓时同号逐笔与市价对冲均价一致，按剩余量完成', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t, undefined, { autoResume: false });
  await f.start({ qty: '300', slice: '200', intervalSec: 5 });
  const delivered = iocTradeAtSettlement(f);
  await f.service.tick();
  const first = f.ledger().job!;
  assert.ok(delivered(), first.message);
  assert.equal(first.done, '200');
  assert.equal(first.status, 'running', first.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['200', '200']);
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  const last = f.ledger().job!;
  assert.equal(last.status, 'completed', last.message);
  assert.equal(last.done, '300');
  assert.deepEqual(f.orders.map(o => o.qty), ['200', '200', '100', '100']);
});

for (const event of ['ordinary', 'low', 'partial-low', 'low-risk', 'mm-full', 'mm-only', 'tier', 'old-time', 'old-next', 'future-time', 'future-next',
  'gate-price', 'short-price', 'gate-adl', 'short-adl']) {
  test('KORU 分批正常满成两腿推送与批末核仓 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    if (event.endsWith('-time')) f.flags.skipPosition = true;
    function trade(o: Row) {
      pushTrade(f, o, event.endsWith('price') ? '8' : o.executed_avg_price, event.endsWith('adl') ? 'ADL' : 'COMMON');
    }
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      if (event.startsWith('gate-')) trade(o);
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (event === 'short-adl') trade(o);
      if (event === 'low-risk') f.push('asset', { ...f.asset(), futures_initial_margin: '99999' });
      if (event === 'mm-full') f.push('asset', { ...f.asset(), futures_maintenance_margin: '99999' });
      if (event === 'mm-only') f.push('asset', { user_id: uid, coin: 'USDT', futures_maintenance_margin: '99999' });
      if (event === 'future-time') f.hooks.restPosition = row => ({ ...row, update_time: String(Date.now() + 60000) });
      if (event === 'low' || event === 'ordinary' || event === 'partial-low') f.push('asset', {
        ...f.asset(), price: event === 'partial-low' ? undefined : '1', available_balance: event === 'ordinary' ? '90000' : '1',
      });
      if (event === 'tier') f.push('position', { ...f.position('BINANCE'), max_leverage: '3' });
      if (event === 'old-time') f.hooks.restPosition = row => ({ ...row, update_time: String(Date.now() - 2000) });
    };
    const delivered = event === 'short-price' && iocTradeAtSettlement(f, '8');
    await f.service.tick();
    const first = f.ledger().job!;
    if (delivered) {
      assert.ok(delivered(), first.message);
      assert.match(first.message, /BINANCE 已结清委托与后续成交推送冲突/);
      assert.equal(f.ledger().owned.BINANCE, '-200');
    }
    const gateOnly = event.startsWith('gate-');
    assert.equal(first.done, gateOnly ? '0' : '200', first.message);
    assert.equal(f.orders.length, gateOnly ? 1 : 2, first.message);
    if (event.endsWith('-next') || event === 'ordinary') assert.equal(first.status, 'running', first.message);
    else assert.match(first.status, /paused|review/, first.message);
    if (event === 'future-next') f.hooks.restPosition = row => ({ ...row, update_time: String(Date.now() + 60000) });
    if (event === 'old-next') f.hooks.restPosition = row => ({ ...row, update_time: String(Number(f.orders[0].update_time) - 2000) });
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const last = f.ledger().job!;
    assert.equal(f.orders.length, event === 'ordinary' ? 4 : gateOnly ? 1 : 2, last.message);
    assert.match(last.status, event === 'ordinary' ? /completed/ : /paused|review/, last.message);
  });
}

for (const event of ['gate-price', 'short-price', 'adl', 'first-trade', 'same-trade', 'changed-trade', 'late-price',
  'short-echo', 'short-bad-echo', 'gate-time', 'short-time', 'lag-caught-up', 'next-time', 'cancel-time', 'cancel-next-time']) {
  test('KORU 分批复查满成后成交与持仓 ' + event, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.flags.skipPosition = true;
    f.hooks.restAssets = poolRows;
    const onCancel = event.startsWith('cancel-');
    const short = event.startsWith('short-');
    const trade = () => {
      const o = f.orders[short ? 1 : 0];
      return { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '831', qty: o.qty, price: o.executed_avg_price, create_time: o.update_time };
    };
    let reads = 0;
    f.flags.onMaker = o => {
      if (onCancel) {
        f.push('order', o);
        setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
      } else f.fill(o, o.qty);
      f.hooks.beforeAccount = async () => {
        if (f.orders[1]?.state !== 'FILLED') return;
        reads++;
        if (reads <= 2) f.push('asset', { ...usdcCash, price: reads === 1 ? '1' : '1.01' });
        if (reads === 2) {
          if (['gate-price', 'short-price'].includes(event)) f.push('usertrades', { ...trade(), price: '8' });
          if (event === 'adl') f.push('usertrades', { ...trade(), attribute: 'ADL' });
          if (['same-trade', 'changed-trade', 'short-echo', 'short-bad-echo'].includes(event)) f.push('usertrades', trade());
        }
      };
    };
    if (onCancel) {
      f.flags.onCancel = o => f.fill(o, o.qty);
      f.hooks.cancelReply = () => ({ result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '' });
    }
    f.hooks.restPosition = row => {
      if (f.orders[1]?.state === 'FILLED' && row.symbol === symbol(short ? 'BINANCE' : 'GATE') &&
          (['gate-time', 'short-time', 'cancel-time'].includes(event) || (event === 'lag-caught-up' && reads <= 3))) {
        return { ...row, update_time: String(Number(trade().create_time) - 2000) };
      }
      return row;
    };
    await f.service.tick();
    const j = f.ledger().job!;
    const note = JSON.stringify([j.message, j.pushChecks, reads]);
    assert.deepEqual(f.orders.map(o => o.qty), ['200', '200'], note);
    assert.equal(j.done, '200', note);
    assert.ok(reads >= 2, note);
    const blocked = ['gate-price', 'short-price', 'adl', 'gate-time', 'short-time', 'cancel-time'].includes(event);
    if (blocked) assert.match(j.status, /review|paused/, note);
    else {
      assert.equal(j.status, 'running', note);
      assert.equal(j.nextAt, Date.now() + 5000, note);
      if (event === 'lag-caught-up') assert.ok(reads >= 4, note);
    }
    f.hooks.beforeAccount = async () => {};
    f.flags.onMaker = o => f.fill(o, o.qty);
    t.mock.timers.tick(4000);
    if (['same-trade', 'first-trade', 'short-echo'].includes(event)) f.push('usertrades', trade());
    if (['late-price', 'changed-trade', 'short-bad-echo'].includes(event)) f.push('usertrades', { ...trade(), price: '8' });
    if (event.endsWith('next-time')) f.hooks.restPosition = row => {
      if (row.symbol === symbol('BINANCE')) {
        if (onCancel) delete row.update_time;
        else row.update_time = String(Number(f.orders[1].update_time) - 2000);
      }
      return row;
    };
    t.mock.timers.tick(1000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const last = f.ledger().job!;
    if (blocked || ['late-price', 'changed-trade', 'short-bad-echo'].includes(event) || event.endsWith('next-time')) {
      assert.equal(f.orders.length, 2, last.message);
      assert.match(last.status, /paused|review/, last.message);
    } else {
      assert.deepEqual(f.orders.map(o => o.qty), ['200', '200', '100', '100'], last.message);
      assert.equal(last.status, 'completed', last.message);
    }
  });
}

for (const event of ['echo-before', 'echo-after', 'echo-price', 'echo-new-fill', 'early-before', 'early-after']) {
  test('KORU 分批复查撤单副本 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, sent = false;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, '199.5');
      const fillTime = o.update_time;
      f.hooks.beforeAccount = async () => {
        t.mock.timers.tick(10);
        if (drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
        if (reads !== (event.endsWith('-after') ? 3 : 2)) return;
        sent = true;
        f.push('order', { ...o, update_time: String(Number(o.update_time) + (event.startsWith('early-') ? -2000 : 1)),
          executed_avg_price: event === 'echo-price' ? '8' : o.executed_avg_price,
          executed_qty: event === 'echo-new-fill' ? '199.6' : o.executed_qty });
        f.hooks.restPosition = row => row.symbol === symbol('GATE') ? { ...row, update_time: fillTime } : row;
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.ok(sent, j.message);
    const safe = event === 'echo-before' || event === 'echo-after';
    const paired = safe || event === 'early-after';
    assert.deepEqual(f.orders.map(o => o.qty), paired ? ['200', '199.5'] : ['200'], j.message);
    assert.equal(j.done, paired ? '199.5' : '0');
    assert.equal(j.status, safe ? 'running' : 'review', j.message);
    if (safe) assert.equal(j.nextAt, Date.now() + 5000);
  });
}

for (const event of ['good', 'before-hedge', 'after-hedge', 'cancelled-price']) {
  test('KORU 分批撤余后补读核实分段成交 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, sent = false;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, '199.5');
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        reads++;
        if (reads === 1 || reads === 3) f.push('asset', usdcCash);
        if (reads === (event === 'after-hedge' ? 3 : 2)) {
          sent = true;
          const trade = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
            transaction_id: '831', price: o.executed_avg_price, qty: '200', create_time: o.update_time };
          if (event === 'good') {
            f.push('usertrades', { ...trade, qty: '199.5' });
            f.push('usertrades', { ...trade, transaction_id: '832', qty: '0.5' });
          } else if (event === 'cancelled-price') f.push('usertrades', { ...trade, qty: '199.5', price: '8' });
          else f.push('usertrades', trade);
        }
      };
    };
    if (event !== 'cancelled-price') f.flags.onCancel = o => f.fill(o, '200');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.ok(sent, job.message);
    const paired = event === 'good' || event === 'after-hedge';
    assert.deepEqual(f.orders.map(o => o.qty), paired ? ['200', '200'] : ['200'], job.message);
    assert.equal(job.done, paired ? '200' : '0');
    assert.equal(job.status, event === 'good' ? 'running' : 'review', job.message);
    if (event !== 'good') {
      t.mock.timers.tick(5000);
      await f.service.tick();
      assert.equal(f.orders.length, paired ? 2 : 1);
    }
  });
}

test('KORU 分批配平后资产更新连续十二批，跨过最近二十张原单后仍按间隔只做余量', { timeout: 20000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '2300', slice: '200', intervalSec: 5 });
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  let progress = new D(0);
  for (let n = 0; n < 12; n++) {
    const offset = f.orders.length;
    if (n) {
      t.mock.timers.tick(4999);
      await f.service.tick();
      assert.equal(f.orders.length, offset);
      t.mock.timers.tick(1);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const qty = n === 11 ? '103' : n % 2 ? '200' : '199.5';
    let before = 0, after = 0;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, qty);
      f.hooks.beforeAccount = async () => {
        if (f.orders[offset + 1]?.state === 'FILLED') {
          after++;
          if (after === 1 || after === 3) f.push('asset', usdcCash);
          f.push('position', f.position('GATE'));
          f.push('position', f.position('BINANCE'));
        } else if (!drain() && ++before === 1) f.push('asset', usdcCash);
      };
    };
    await f.service.tick();
    f.hooks.beforeAccount = async () => {};
    const s = f.ledger(), j = s.job!;
    progress = progress.plus(qty);
    assert.equal(j.done, progress.toFixed(), j.message);
    assert.equal(j.status, n === 11 ? 'completed' : 'running', j.message);
    assert.equal(j.nextAt, n === 11 ? null : Date.now() + 5000);
    assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.qty]), [['LIMIT', n === 11 ? '103' : '200'], ['MARKET', qty]]);
    assert.deepEqual(s.owned, { GATE: j.done, BINANCE: '-' + j.done, OKX: '0' });
    assert.deepEqual(s.owned, f.qty);
  }
  assert.equal(progress.toFixed(), '2300');
});

test('KORU 跨所保证金 32.26% 人工继续，USDC 分所负债和重连仅续一批并按实仓对冲', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  const id = await f.start({ qty: '9000', slice: '200', slippageBps: '10', intervalSec: 5, spreadBps: '0' });
  await f.pause(id);
  f.qty.GATE = '3904.2';
  f.qty.BINANCE = '-3904.2';
  f.mutateLedger(s => { s.job!.done = '2904.2'; s.owned = { ...f.qty }; });
  f.restart();
  const count = f.orders.length;
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  f.hooks.onAssetsSubscribed = () => f.push('asset', usdcDebt);
  await f.service.tick();
  assert.equal(f.ledger().job?.status, 'paused');
  assert.equal(f.orders.length, count);
  await f.resume(id, '6095.8');
  const seen: string[][] = [];
  f.flags.onIoc = o => { seen.push([...f.reads.at(-1)!]); f.fill(o, o.qty); };
  await f.service.tick();
  const first = f.ledger().job!;
  assert.equal(first.status, 'running', first.message);
  assert.equal(first.done, '3104.2');
  assert.deepEqual(f.orders.slice(count).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
  f.push('asset', usdcCash);
  f.ws.close(1006);
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  const next = f.ledger().job!;
  assert.equal(next.done, '3304.2', next.message);
  assert.deepEqual(f.qty, { GATE: '4304.2', BINANCE: '-4304.2', OKX: '0' });
  assert.equal(seen.length, 2);
  for (const reads of seen) for (const path of ['accounts', 'open_orders', 'positions']) assert.ok(reads.includes(path), reads.join(','));
});

test('KORU 跨所保证金部分成交后只补对应数量，资产更新与主动撤单并发', async t => {
  const f = await exchange(t);
  f.flags.initial = '20';
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  f.hooks.restAssets = poolRows;
  f.flags.onMaker = o => {
    f.push('asset', usdcDebt);
    f.fill(o, f.orders.length === 1 ? '4' : o.qty);
  };
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
  };
  await f.start({ qty: '20' });
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.done, '10', job.message);
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6']]);
});

test('KORU 部成复查 199.5 股遇旧 OPEN 与核仓期间资产更新，核清后仅补一次，下一批仍按余量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  await f.service.tick();
  const id = await f.start({ qty: '9000', slice: '200', slippageBps: '10', intervalSec: 5, spreadBps: '0' });
  await f.pause(id);
  f.qty.GATE = '3904.2';
  f.qty.BINANCE = '-3904.2';
  f.mutateLedger(s => { s.job!.done = '2904.2'; s.owned = { ...f.qty }; });
  f.restart();
  const count = f.orders.length;
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  f.hooks.onAssetsSubscribed = () => f.push('asset', usdcDebt);
  await f.resume(id, '6095.8');
  const trace: string[] = [];
  f.flags.onMaker = o => {
    if (f.orders.length > count + 1) { f.fill(o, o.qty); return; }
    const old = { ...o, update_time: String(Date.now() - 1) };
    f.fill(o, '199.5');
    f.push('order', old);
    f.hooks.beforeAccount = async () => {
      if (!trace.includes('update')) { trace.push('update'); f.push('asset', usdcCash); }
      else trace.push('account');
    };
    f.hooks.onLookup = row => { if (row === o && row.state === 'CANCELLED') trace.push('terminal'); };
  };
  f.flags.onIoc = o => {
    trace.push('market');
    const s = f.ledger();
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.ioc!.text, o.text);
    f.fill(o, o.qty);
  };
  await f.service.tick();
  const first = f.ledger().job!;
  assert.equal(first.status, 'running', first.message);
  assert.equal(first.done, '3103.7');
  assert.deepEqual(f.qty, { GATE: '4103.7', BINANCE: '-4103.7', OKX: '0' });
  assert.deepEqual(f.orders.slice(count).map(o => [o.type, o.qty, o.state]),
    [['LIMIT', '200', 'CANCELLED'], ['MARKET', '199.5', 'FILLED']]);
  assert.match(trace.join(','), /^update,terminal,terminal,account,market/);
  assert.match(JSON.stringify(first.pushChecks), /部分成交复查通过/);
  assert.match(JSON.stringify(first.pushChecks), /较早的同号委托推送/);
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  f.flags.onIoc = o => f.fill(o, o.qty);
  await f.service.tick();
  assert.equal(f.ledger().job!.done, '3303.7');
  assert.deepEqual(f.orders.slice(count + 2).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
});

for (const scenario of ['partial', 'tail', 'during-read', 'full', 'second', 'twice', 'old-partial', 'old-repeat', 'held', 'low', 'early-low', 'foreign',
  'filtered', 'id', 'expired', 'stop', 'miss', 'dispute', 'recheck-conflict', 'unknown', 'dirty', 'newer', 'old-conflict', 'no-ack', 'stream-lost']) {
  test('KORU 部成复查撤余、按原号核对净差和临发保护 ' + scenario, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '400', slice: '200' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, control: Promise<unknown> | undefined;
    function race() {
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        reads++;
        if (reads === 1) {
          f.push('asset', usdcCash);
          if (scenario === 'during-read') f.fill(f.orders[0], '199.9');
          if (scenario === 'early-low') f.flags.margin = '0';
        }
        if (reads === 2) {
          if (scenario === 'low') f.flags.margin = '0';
          if (scenario === 'early-low') f.flags.margin = '100000';
          if (scenario === 'expired') t.mock.timers.tick(10_000);
          if (scenario === 'stop') control = f.stop(id);
          if (scenario === 'stream-lost') f.ws.close(1006);
        }
      };
      f.hooks.restAssets = row => scenario === 'held' || (scenario === 'twice' && reads === 2) ? [] : poolRows(row);
    }
    f.flags.onMaker = o => {
      const old = { ...o, update_time: String(Date.now() + (scenario === 'newer' ? 1 : -1)) };
      f.fill(o, scenario === 'second' ? '70' : '199.5');
      if (scenario !== 'second') race();
      if (scenario === 'old-partial') f.push('order', { ...o, update_time: old.update_time });
      if (scenario === 'old-repeat' || scenario === 'old-conflict') {
        f.push('order', old);
        f.push('order', { ...o, executed_qty: '20', update_time: old.update_time });
        if (scenario === 'old-conflict') f.push('order', { ...old, update_time: String(Date.now() + 1) });
      }
      if (scenario === 'dirty' || scenario === 'newer') f.push('order', scenario === 'dirty' ? { ...old, error: 'bad' } : old);
    };
    f.flags.onCancel = o => {
      if (scenario === 'full') f.fill(o, '200');
      else {
        if (scenario === 'tail') f.fill(o, '199.9');
        f.cancel(o);
      }
      if (scenario === 'id') f.ids.GATE = '999';
      if (scenario === 'filtered') f.hooks.openHeaders = { 'x-pagination-total': '1' };
      if (scenario === 'foreign') f.hooks.openOrders = () => [{ ...o, order_id: '999', text: 'external', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
      if (scenario === 'miss') f.flags.missing = 'POC';
      if (scenario === 'no-ack') f.hooks.cancelReply = () => ({ result: { code: '100004' }, payload: '' });
      if (scenario === 'dispute' || scenario === 'recheck-conflict') {
        f.hooks.lookupReply = row => Boolean(f.ledger().job!.pending) === (scenario === 'dispute')
          ? { ...row, executed_qty: '199.6' } : row;
      }
      if (scenario === 'unknown') { f.flags.throwAfter = 'IOC'; f.flags.missing = 'IOC'; }
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (scenario === 'second' && o.qty === '70') {
        race();
        f.fill(f.orders[0], '199.5');
        t.mock.timers.tick(1);
        f.publish('BINANCE');
      }
    };
    await f.service.tick();
    await control;
    const job = f.ledger().job!;
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    const success = ['partial', 'tail', 'during-read', 'full', 'second', 'twice', 'old-partial', 'old-repeat'].includes(scenario);
    if (success) {
      const total = scenario === 'full' ? '200' : scenario === 'tail' || scenario === 'during-read' ? '199.9' : '199.5';
      assert.equal(job.done, total, job.message);
      assert.equal(job.status, 'running', job.message);
      assert.deepEqual(markets, scenario === 'second' ? ['70', '129.5'] : [total]);
      assert.equal(f.qty.BINANCE, '-' + total);
      assert.match(JSON.stringify(job.pushChecks), /部分成交复查通过/);
      if (scenario.startsWith('old-')) assert.match(JSON.stringify(job.pushChecks), /较早的同号委托推送/);
    } else {
      assert.equal(job.status, 'review', job.message);
      assert.equal(job.done, '0');
      assert.deepEqual(markets, scenario === 'unknown' ? ['199.5'] : []);
      if (['unknown', 'miss', 'dispute', 'newer', 'old-conflict'].includes(scenario)) {
        const original = job[scenario === 'unknown' ? 'ioc' : 'pending'];
        assert.equal(original?.text, f.orders.at(-1)!.text);
        if (scenario === 'dispute') assert.equal(f.ledger().pendingConflict, true);
        await f.service.tick();
        assert.equal(f.dispatched.length, scenario === 'unknown' ? 2 : 1);
      } else assert.equal(job.pendingHedge?.gateFilled, '199.5', job.message);
      if (scenario === 'held') assert.ok(reads > 3 && reads <= 10, String(reads));
      if (scenario === 'recheck-conflict') assert.match(job.message, /原单与已核实的成交不符/);
    }
  });
}
