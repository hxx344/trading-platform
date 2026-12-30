import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Row, uid, symbol, result, exchange, bookTicker, zeroUsdc, usdcCash, usdcDebt, poolRows } from './crossex-ws-fixture.ts';

for (const failure of ['network', 'field', 'rest-filled', 'during', 'delayed-debt', 'low', 'expired', 'stop', 'filtered', 'held', 'active']) {
  test('KORU 跨所保证金对冲前补读 ' + failure, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20' });
    f.flags.initial = '20';
    if (failure === 'rest-filled') f.flags.skipPush = 'POC';
    f.hooks.restAssets = poolRows;
    let reads = 0, control: Promise<unknown> | undefined;
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      if (failure === 'active') {
        let lists = 0;
        f.hooks.openOrders = active => ++lists === 2 ? [{ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }] : active;
      }
      if (failure === 'delayed-debt') f.push('asset', usdcDebt);
      if (failure === 'filtered') f.hooks.openHeaders = { 'x-pagination-total': '1' };
      f.hooks.beforeAccount = async () => {
        reads++;
        if (reads === 1 && failure === 'network') throw new Error('offline-private');
        if (reads === 1 && failure === 'during') f.push('asset', usdcCash);
        if (reads === 2 && failure === 'low') f.flags.margin = '0';
        if (reads === 2 && failure === 'expired') t.mock.timers.tick(86_400_000);
        if (reads === 2 && failure === 'stop') control = f.stop(id);
      };
      f.hooks.restAssets = row => {
        if (failure === 'held') return [];
        if (reads !== 1 || ['network', 'during', 'filtered'].includes(failure)) return poolRows(row);
        if (failure === 'delayed-debt') return [row];
        const rows = poolRows(row);
        delete (rows[2] as Partial<Row>).liability;
        return rows;
      };
    };
    await f.service.tick();
    await control;
    const job = f.ledger().job!;
    const ok = ['network', 'field', 'rest-filled', 'during', 'delayed-debt'].includes(failure);
    assert.deepEqual(f.orders.map(o => o.type), ok ? ['LIMIT', 'MARKET'] : ['LIMIT'], job.message);
    assert.equal(job.done, ok ? '10' : '0');
    if (ok) {
      assert.equal(job.status, 'running');
      assert.ok(reads >= 2);
      assert.match(JSON.stringify(job.pushChecks), /对冲前账户补读通过/);
    } else assert.match(job.status, /^(review|paused|stopped)$/);
    if (failure === 'held') {
      assert.ok(reads > 4 && reads <= 10, String(reads));
      assert.ok((job.pushChecks?.length ?? 0) >= 2);
      for (const check of job.pushChecks ?? []) assert.match(check.result, /中止|未通过|停止|立即转入自动补齐/);
    }
    assert.doesNotMatch(JSON.stringify(job.pushChecks), /offline-private|fictional/);
  });
}

for (const event of ['gap', 'push', 'low', 'debt', 'manual', 'new-debt']) {
  test('KORU 跨所保证金自动复查与底线 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20' });
    f.flags.initial = '20';
    f.hooks.restAssets = row => {
      f.hooks.restAssets = poolRows;
      const rows = poolRows(row);
      if (event === 'push') f.push('asset', usdcDebt);
      if (event === 'gap' || event === 'manual') {
        const debt: Partial<Row> = { ...usdcDebt };
        delete debt.liability;
        rows[2] = debt as Row;
      }
      if (event === 'debt') rows[2] = { ...usdcDebt, liability: '11' };
      return rows;
    };
    if (event === 'low') f.flags.margin = '1';
    if (event === 'new-debt') f.flags.onMaker = o => {
      f.fill(o, o.qty);
      f.push('asset', { ...usdcDebt, liability: '11', balance: '-11', available_balance: '-11', equity: '-11' });
    };
    await f.service.tick();
    const first = f.ledger().job!;
    if (event === 'new-debt') {
      assert.equal(first.status, 'review', first.message);
      assert.equal(f.orders.length, 1);
      assert.match(first.message, /USDC.*liability/);
      return;
    }
    assert.equal(f.orders.length, 0, first.message);
    if (event === 'low' || event === 'debt') {
      assert.equal(first.status, 'paused', first.message);
      assert.match(first.message, event === 'low' ? /保证金/ : /USDC.*liability/);
      return;
    }
    assert.equal(first.status, 'running', first.message);
    assert.match(first.message, /自动复查/);
    if (event === 'manual') await f.pause(id);
    t.mock.timers.tick(1200);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, event === 'manual' ? 0 : 2, job.message);
    assert.equal(job.done, event === 'manual' ? '0' : '10');
    if (event !== 'manual') assert.match(job.pushChecks![0].result, /通过/);
  });
}

test('KORU 逐币核仓在 22.22% 遇到多行全零附属资产，批间、重连、下单和对冲均不误停', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  await f.start({ qty: '9000', slice: '200', slippageBps: '10', intervalSec: 5, spreadBps: '0' });
  for (let i = 0; i < 10; i++) {
    await f.service.tick();
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
  }
  assert.equal(f.ledger().job?.done, '2000');
  assert.deepEqual(f.qty, { GATE: '3000', BINANCE: '-3000', OKX: '0' });
  const count = f.orders.length, logins = f.flags.login;
  f.push('asset', zeroUsdc);
  f.ws.close(1006);
  let early = 0, reads = 0, lookups = 0;
  f.hooks.onAssetsSubscribed = () => { early++; f.push('asset', zeroUsdc); };
  f.hooks.onLookup = () => { lookups++; f.push('asset', zeroUsdc); };
  f.hooks.restAssets = row => {
    reads++;
    f.push('asset', zeroUsdc);
    return [zeroUsdc, row, { ...zeroUsdc, coin: 'BTC', price: '80000' }];
  };
  f.flags.onMaker = o => { f.push('asset', zeroUsdc); f.fill(o, o.qty); };
  f.flags.onIoc = o => { f.fill(o, o.qty); f.push('asset', zeroUsdc); };
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(f.flags.login, logins + 1);
  assert.equal(early, 1);
  assert.ok(reads && lookups >= 2);
  assert.equal(job.status, 'running', job.message);
  assert.equal(job.done, '2200');
  assert.deepEqual(f.qty, { GATE: '3200', BINANCE: '-3200', OKX: '0' });
  assert.deepEqual(f.orders.slice(count).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
});

for (const phase of ['订阅中断', '订阅', '批间', '在途']) {
  test('KORU 逐币核仓同轮首条缺失不覆盖后到负债 ' + phase, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '20' });
    let first = 0, second = 0;
    const report = () => {
      first = Date.now();
      f.push('asset', { ...zeroUsdc, equity: undefined });
      t.mock.timers.tick(10);
      second = Date.now();
      f.push('asset', { ...zeroUsdc, liability: '1.23456789' });
      f.push('asset', zeroUsdc);
    };
    if (phase === '批间') {
      assert.equal((await f.tick()).job!.done, '10');
      report();
      t.mock.timers.tick(1200);
    } else if (phase === '在途') f.flags.onMaker = o => { f.push('order', o); report(); };
    else if (phase === '订阅') f.hooks.onAssetsSubscribed = report;
    else f.hooks.beforeAssetAck = () => { report(); f.ws.close(1006); };
    await f.service.tick();
    const job = f.ledger().job!;
    assert.ok(first && second);
    assert.match(job.status, /^(paused|review)$/, job.message);
    assert.equal(f.orders.length, phase === '批间' ? 2 : phase === '在途' ? 1 : 0);
    const check = job.pushChecks![0];
    assert.match(check.reason, /USDC.*equity 缺失.*USDC.*liability 非零/);
    assert.doesNotMatch(check.reason, /1\.23456789/);
    if (phase === '订阅中断') {
      assert.match(check.reason, /私有通道未就绪/);
      assert.ok(check.reason.includes(new Date(first).toISOString()));
    } else assert.equal(check.at, first);
    assert.ok(check.reason.includes(new Date(second).toISOString()));
  });
}

test('KORU 逐币核仓批间 USDT 负债不能被全零附属帧清除', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '20' });
  assert.equal((await f.tick()).job!.done, '10');
  f.push('asset', { ...f.asset(), liability: '0.000003' });
  f.push('asset', zeroUsdc);
  t.mock.timers.tick(1200);
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.status, 'paused', job.message);
  assert.equal(f.orders.length, 2);
  assert.match(job.pushChecks![0].reason, /asset\.liability 非零.*USDT/);
});

test('KORU 逐币核仓部分成交期间多行全零资产只允许本批余量重挂', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  f.hooks.restAssets = row => [zeroUsdc, row];
  f.flags.onMaker = o => {
    f.fill(o, f.orders.length === 1 ? '4' : o.qty);
    f.push('asset', zeroUsdc);
  };
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
  };
  await f.start({ qty: '20' });
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.status, 'running', job.message);
  assert.equal(job.done, '10');
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [
    ['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6'],
  ]);
});

test('KORU 逐币核仓不允许附属资产的零行抬高 USDT 主行额度', async t => {
  const f = await exchange(t);
  await f.start({ qty: '20' });
  f.hooks.restAssets = row => [zeroUsdc, { ...row, available_balance: '0' }];
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.status, 'paused', job.message);
  assert.equal(f.orders.length, 0);
  assert.match(job.pushChecks![0].reason, /USDT available_balance/);
});

test('KORU 逐币核仓成交与负债推送同时到达，后续干净读数不能重开额度', async t => {
  const f = await exchange(t);
  await f.start({ qty: '20' });
  f.flags.onMaker = o => {
    f.fill(o, '4');
    f.push('asset', { ...zeroUsdc, liability: '0.01' });
    f.push('asset', zeroUsdc);
  };
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.status, 'review', job.message);
  assert.equal(f.flags.cancels, 1);
  assert.equal(f.orders.length, 1, job.message);
  assert.equal(f.qty.GATE, '4');
  assert.equal(f.qty.BINANCE, '0');
  assert.match(JSON.stringify(job.pushChecks), /USDC.*liability 非零/);
});

for (const fault of ['unknown-debt', 'unknown-balance', 'primary-debt', 'primary-equity', 'primary-implied-zero']) {
  test('KORU 逐币核仓部分成交时不得将未知币种或主行反证当作缺字段 ' + fault, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    f.hooks.restAssets = row => [row, zeroUsdc];
    await f.start({ qty: '20' });
    // Abort an unexpected hedge at the fixture boundary so regressions cannot wait on an open order.
    f.flags.onIoc = o => { f.fill(o, o.qty); f.service.preemptInFlight(); };
    f.flags.onMaker = o => {
      f.fill(o, '4');
      const primary = { ...f.asset(), balance: '100000', upnl: '0' };
      f.push('asset', fault === 'unknown-debt' ? { user_id: uid, exchange_type: 'CROSSEX', debt: '1' } :
        fault === 'unknown-balance' ? { user_id: uid, coin: null, balance: '1' } :
        fault === 'primary-implied-zero' ? { ...primary, equity: undefined, upnl: '-100000' } :
        fault === 'primary-debt' ? { ...primary, borrowed: '1' } : { ...primary, upnl: '-1' });
      f.push('asset', zeroUsdc);
      f.push('asset', primary);
    };
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.flags.cancels, 1);
    assert.equal(f.orders.length, 1, job.message);
    assert.equal(job.status, 'review', job.message);
    assert.equal(f.qty.GATE, '4');
    assert.equal(f.qty.BINANCE, '0');
    const reason = job.pushChecks?.[0]?.reason ?? '';
    assert.match(reason, fault.startsWith('unknown') ? /未识别币种/ : /USDT/);
    assert.match(reason, fault === 'unknown-debt' ? /debt 非零/ : fault === 'unknown-balance' ? /balance 非零/ :
      fault === 'primary-debt' ? /borrowed 非零/ : fault === 'primary-implied-zero' ? /equity.*不足/ : /balance.*upnl.*equity/);
  });
}

test('KORU 逐币核仓附属币种风险和同轮行情故障分别记下证据', async t => {
  const f = await exchange(t);
  await f.start({ qty: '20' });
  f.hooks.restAssets = row => [row, { ...zeroUsdc, upnl: '-0.00003' }];
  f.hooks.capacityFailure = new Response('invalid');
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.status, 'paused', job.message);
  assert.equal(f.orders.length, 0);
  assert.match(JSON.stringify(job.pushChecks ?? []), /行情读取失败.*USDC.*upnl 非零/, job.message);
});

for (const phase of ['订阅', '批前', '重连', '批间', '批间断线', '在途', '并发', '缺失后冲突', '零行后人工暂停']) {
  test('KORU 逐币核仓不得用后续零行盖过风险 ' + phase, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    const id = await f.start({ qty: '20' });
    const risk = { ...zeroUsdc, liability: '0.000000000000000001' };
    const pushRisk = () => { f.push('asset', risk); f.push('asset', zeroUsdc); };
    const between = phase.startsWith('批间') || phase === '重连' || phase === '零行后人工暂停';
    if (between) {
      assert.equal((await f.tick()).job?.done, '10');
      t.mock.timers.tick(1200);
      f.publish('GATE'); f.publish('BINANCE');
    }
    if (phase === '零行后人工暂停') {
      f.push('asset', zeroUsdc);
      await f.pause(id);
    } else if (phase.startsWith('批间')) {
      pushRisk();
      if (phase === '批间断线') f.ws.close(1006);
    } else if (phase === '重连') {
      f.ws.close(1006);
      f.hooks.onLookup = pushRisk;
    } else if (phase === '订阅') f.hooks.onAssetsSubscribed = pushRisk;
    else if (phase === '在途') f.flags.onMaker = o => { f.push('order', o); pushRisk(); };
    else {
      if (phase === '并发') f.hooks.beforePositions = async () => { throw new Error('private-test-data'); };
      if (phase === '缺失后冲突') {
        const partial = { ...zeroUsdc };
        delete partial.equity;
        f.hooks.restAssets = row => [row, partial];
        await f.service.tick();
        assert.match(f.ledger().job!.message, /自动复查/);
        assert.equal(f.orders.length, 0);
        t.mock.timers.tick(1200);
        f.publish('GATE'); f.publish('BINANCE');
      }
      f.hooks.restAssets = row => [row, risk];
    }
    await f.service.tick();
    f.hooks.beforePositions = async () => {};
    f.hooks.restAssets = row => [row, zeroUsdc];
    t.mock.timers.tick(5000);
    await f.service.tick();
    const job = f.ledger().job!;
    assert.match(job.status, /^(paused|review)$/, job.message);
    assert.equal(job.done, between ? '10' : '0');
    assert.equal(f.orders.length, between ? 2 : phase === '在途' ? 1 : 0, job.message);
    if (phase === '在途') assert.equal(f.orders[0].state, 'CANCELLED');
    if (phase === '零行后人工暂停') return;
    const history = JSON.stringify(job.pushChecks ?? []);
    assert.match(history, /USDC.*liability 非零/, job.message + history);
    assert.doesNotMatch(history, /000000000000000001|private-test-data|fictional-secret/);
    if (phase === '缺失后冲突') assert.match(history, /USDC equity 缺失/);
    if (phase === '并发') assert.match(history, /positions 读取超时或连接异常/);
    f.restart();
    assert.deepEqual(f.ledger().job!.pushChecks, job.pushChecks);
  });
}

for (const kind of ['empty', 'listed-empty', 'aux-missing', 'aux-debt', 'late-aux', 'field', 'periodic', 'network', 'network-position', 'low-margin', 'uid', 'debt', 'multi', 'mismatch',
  'pause', 'stop', 'kill', 'expired', 'changed', 'foreign', 'late-risk', 'lookup-failure', 'late-debt', 'late-coin', 'late-price', 'late-empty', 'late-equity', 'late-im', 'late-low', 'late-balance-low', 'late-upnl-low', 'late-equity-low', 'late-balance-zero', 'late-gap', 'capacity-error', 'capacity-low', 'periodic-low', 'idle-low', 'network-capacity'] as const) {
  test('KORU 专户核仓复查 跟踪 ' + kind, { timeout: 9000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    await f.start({ qty: '1000', slice: '1000' });
    assert.equal((await f.tick()).job?.status, 'completed');
    const id = await f.start({ qty: '9000', slice: '200', slippageBps: '10', intervalSec: 5, spreadBps: '0' });
    const full = kind === 'listed-empty';
    if (full) {
      for (let i = 0; i < 10; i++) {
        await f.service.tick();
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      assert.equal(f.ledger().job?.done, '2000');
      assert.deepEqual(f.qty, { GATE: '3000', BINANCE: '-3000', OKX: '0' });
    }
    const before = f.orders.length;
    const events: string[] = [];
    const network = kind === 'network' || kind === 'network-position' || kind === 'network-capacity';
    let control: Promise<unknown> | undefined;
    f.flags.onMaker = o => {
      if (f.orders.length > before + 1) { events.push('repost'); f.fill(o, o.qty); return; }
      f.push('order', o);
      setImmediate(() => {
        if (kind === 'capacity-error' || kind === 'network-capacity') f.hooks.capacityFailure = new Response('invalid');
        if (kind === 'capacity-low' || kind === 'periodic-low' || kind === 'idle-low') f.flags.capacity = '5';
        t.mock.timers.tick(kind === 'capacity-error' || kind === 'network-capacity' || kind.endsWith('-low') ? 2600 : 2100);
        f.publish('GATE'); f.publish('BINANCE');
      });
      f.hooks.openOrders = active => {
        if (events.length) { events.push('orders'); return active; }
        events.push('track');
        if (kind === 'low-margin') f.flags.margin = '1';
        if (network) return [];
        if (kind === 'periodic' || kind === 'periodic-low') return active;
        f.tickers.at(-1)!.push(bookTicker('9.97', '9.98'));
        return kind === 'empty' ? [] : [o];
      };
      if (network) {
        f.hooks.beforeAccount = async () => {
          f.hooks.beforeAccount = async () => { events.push('fresh'); };
          events.push('asset');
          throw new Error('private-test-data');
        };
        if (kind === 'network-position') f.hooks.restPosition = row => {
          if (row.symbol !== symbol('GATE')) return row;
          f.hooks.restPosition = r => r;
          return { ...row, position_id: '9090' };
        };
      } else f.hooks.restAssets = row => {
        events.push('asset');
        f.hooks.restAssets = r => { events.push('fresh'); return [r]; };
        if (kind === 'idle-low') {
          f.hooks.restAssets = () => { f.hooks.restAssets = r => [r]; return []; };
          return [row];
        }
        if (kind === 'uid') return [{ ...row, user_id: 'private-test-data' }];
        if (kind === 'multi') return [row, { ...row, coin: 'PRIVATE' }];
        if (kind === 'aux-debt') return [row, { ...zeroUsdc, liability: '0.123456789' }];
        if (kind === 'aux-missing') {
          const partial = { ...zeroUsdc };
          delete partial.balance;
          f.hooks.restAssets = r => { events.push('fresh'); f.push('asset', zeroUsdc); return [r, zeroUsdc]; };
          return [partial, row];
        }
        if (kind === 'mismatch') return [{ ...row, futures_maintenance_margin: '0.123456789' }];
        if (kind === 'field' || kind === 'debt') {
          delete row.futures_initial_margin;
          if (kind === 'debt') row.borrowing_maintenance_margin = '0.123456789';
          return [row];
        }
        return [];
      };
      f.flags.onCancel = row => {
        events.push('cancel');
        f.cancel(row);
        f.flags.shortBid = '9.97';
        f.publish('BINANCE');
      };
      f.hooks.onLookup = row => {
        if (row !== o || !events.includes('asset')) return;
        if (kind === 'capacity-error') f.hooks.capacityFailure = undefined;
        if (kind.endsWith('-low')) f.flags.capacity = '';
        f.flags.margin = '100000';
        if (f.ledger().job?.pending) { events.push('detail'); return; }
        events.push('recheck');
        if (kind === 'pause') control ??= f.pause(id);
        if (kind === 'stop') control ??= f.stop(id);
        if (kind === 'kill') f.service.preemptInFlight();
        if (kind === 'expired') t.mock.timers.tick(86_400_000);
        if (kind === 'changed') f.ids.GATE = '9090';
        if (kind === 'foreign') f.hooks.openOrders = () => [{ ...o, order_id: '888', text: 'foreign', state: 'OPEN' }];
        if (kind === 'late-debt') {
          f.push('asset', { ...f.asset(), equity: undefined });
          f.push('asset', { ...f.asset(), liability: '0.123456789' });
        }
        if (kind === 'late-empty') f.push('asset', { ...f.asset(), equity: undefined, available_balance: '0' });
        if (kind === 'late-equity') f.push('asset', { ...f.asset(), liability: undefined, equity: '0' });
        if (kind === 'late-im') f.push('asset', { ...f.asset(), liability: undefined, futures_initial_margin: '-10' });
        if (kind === 'late-equity-low') f.push('asset', { ...f.asset(), equity: undefined, balance: '100000', upnl: '-99999' });
        if (kind === 'late-balance-low' || kind === 'late-balance-zero' || kind === 'late-upnl-low') {
          const amount = kind === 'late-balance-zero' ? { balance: '0', upnl: '100000' } :
            kind === 'late-upnl-low' ? { upnl: '99999' } : { balance: '1' };
          f.push('asset', { ...f.asset(), available_balance: undefined, ...amount });
          f.push('asset', zeroUsdc);
        }
        if (kind === 'late-low' || kind === 'late-gap') {
          f.push('asset', { ...f.asset(), equity: undefined, available_balance: kind === 'late-low' ? '1' : '100000' });
        }
        if (kind === 'late-aux') {
          f.push('asset', { ...zeroUsdc, coin: 'ETH', balance: '0.123456789' });
          f.push('asset', zeroUsdc);
        }
        if (kind === 'late-coin') f.push('asset', { ...f.asset(), coin: 'PRIVATE' });
        if (kind === 'late-price') f.push('asset', { ...f.asset(), price: '0.123456789' });
        if (kind === 'late-risk') f.hooks.restAssets = r => [{ ...r, liability: '0.123456789' }];
        if (kind === 'lookup-failure') f.hooks.lookupReply = () => { throw new Error('private-test-data'); };
      };
    };
    await f.service.tick();
    await control;
    const s = f.ledger(), job = s.job!, sent = f.orders.slice(before);
    const note = job.message + ' ' + events.join(' ');
    assert.equal(f.flags.cancels, 1, note);
    assert.equal(sent[0].state, 'CANCELLED');
    assert.equal(events.filter(e => e === 'asset').length, 1, note);
    assert.ok(job.pushChecks?.length, note);
    assert.doesNotMatch(JSON.stringify([job.pushChecks, job.message]), /private-test-data|PRIVATE|0\.123456789|fictional-secret|isolated-key/);
    const vetoFields: Record<string, string> = { 'late-coin': 'coin', 'late-aux': 'coin', 'late-debt': 'liability', 'late-price': 'price',
      'late-balance-zero': 'balance', 'late-empty': 'available_balance', 'late-equity': 'equity', 'late-im': 'futures_initial_margin' };
    if (vetoFields[kind]) {
      assert.ok(events.includes('recheck'), note);
      assert.match(job.status, /^(paused|review)$/, note);
      assert.equal(job.done, '0');
      assert.equal(sent.length, 1);
      const field = vetoFields[kind];
      assert.ok(job.pushChecks[0].reason.includes('asset.' + field), note);
      if (kind === 'late-aux') assert.match(job.pushChecks[0].reason, /ETH.*balance 非零/);
      assert.match(job.pushChecks[1].reason, /accounts\.assets/);
      assert.match(job.pushChecks[1].result, /中止/);
      return;
    }
    const { reason, result } = job.pushChecks[0];
    if (kind === 'idle-low') {
      assert.match(job.status, /^(paused|review)$/);
      assert.equal(sent.length, 1);
      assert.match(reason, /容量不足/);
      assert.ok(!events.includes('repost'));
      return;
    }
    if (network) {
      assert.match(reason, /accounts|持仓编号/);
      if (kind === 'network') assert.match(reason, /超时|连接/);
    } else {
      assert.match(reason, ['aux-debt', 'debt', 'multi'].includes(kind) ? /跨所保证金/ : /单一 USDT/);
      assert.match(reason, /accounts\.assets/);
    }
    if (kind === 'field') assert.match(reason, /futures_initial_margin/);
    if (kind === 'uid') assert.match(reason, /user_id/);
    if (kind === 'debt') assert.match(reason, /borrowing_maintenance_margin/);
    if (kind === 'mismatch') assert.match(reason, /futures_maintenance_margin/);
    if (kind === 'aux-debt') assert.match(reason, /USDC liability 非零/);
    if (kind === 'aux-missing') assert.match(reason, /USDC balance 缺失/);
    if (['empty', 'listed-empty', 'aux-missing', 'field', 'periodic', 'network', 'late-gap'].includes(kind)) {
      assert.equal(job.status, 'running', note);
      assert.match(result, /复查通过/);
      const recheck = events.indexOf('recheck');
      assert.ok(events.indexOf('detail') >= 0 && recheck > events.indexOf('detail'), note);
      for (const key of ['orders', 'fresh']) {
        const pos = events.indexOf(key, recheck);
        assert.ok(pos > recheck && pos < events.indexOf('repost'), note);
      }
      assert.deepEqual(sent.map(o => [o.type, o.qty, o.state]), [
        ['LIMIT', '200', 'CANCELLED'], ['LIMIT', '200', 'FILLED'], ['MARKET', '200', 'FILLED'],
      ]);
      assert.equal(job.done, full ? '2200' : '200');
      assert.deepEqual(s.owned, f.qty);
      if (full) {
        assert.equal(job.startOwned, '1000');
        assert.deepEqual(f.qty, { GATE: '3200', BINANCE: '-3200', OKX: '0' });
        f.restart();
        assert.deepEqual(f.ledger().job?.pushChecks, job.pushChecks);
        t.mock.timers.tick(5000);
        await f.service.tick();
        assert.equal(f.orders.length - before, 3);
      }
    } else {
      if (kind === 'stop' || kind === 'kill') {
        assert.equal(job.stopRequested, true);
        assert.match(job.status, /^(stopped|review)$/, note);
      } else assert.match(job.status, /^(paused|review)$/, note);
      assert.equal(job.done, '0');
      assert.equal(sent.length, 1, note);
      assert.doesNotMatch(result, /复查通过|未完成/);
      if (['pause', 'stop', 'kill', 'expired', 'changed', 'foreign', 'late-risk', 'lookup-failure'].includes(kind)) {
        assert.ok(events.includes('recheck'), note);
      }
      if (kind === 'pause' || kind === 'stop') assert.ok(control);
      if (kind === 'late-risk') assert.match(result, /liability/);
      if (kind === 'capacity-error' || kind === 'network-capacity') assert.match(result, /容量响应无效/);
      if (kind === 'capacity-low' || kind === 'periodic-low') assert.match(result, /容量不足/);
      if (kind === 'changed') assert.match(result, /持仓编号/);
      if (kind === 'foreign') assert.match(result, /挂单/);
      if (kind === 'expired') assert.match(result, /24 小时|时限|授权/);
      if (['low-margin', 'late-low', 'late-balance-low', 'late-upnl-low', 'late-equity-low'].includes(kind)) assert.match(result, /保证金|可用|余额/);
    }
  });
}

for (const stage of ['before', 'before-conflict', 'repost', 'repost-lag-conflict', 'repost-lag-terminal-conflict',
  'repost-lag-budget', 'finish', 'finish-conflict'] as const) {
  test('KORU 专户核仓复查 ' + stage, { timeout: 9000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const preflight = stage.startsWith('before'), repost = stage.startsWith('repost'), hard = stage.endsWith('-conflict');
    const low = stage === 'repost-lag-budget';
    if (repost) {
      f.flags.gateAsk = '10.10';
      f.flags.shortBid = '10.05';
      f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
      f.flags.onIoc = o => {
        f.fill(o, o.qty);
        if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
      };
    } else if (!preflight) f.flags.skipPosition = true;
    await f.start({ qty: '20' });
    const events: string[] = [];
    if (stage.startsWith('repost-lag-')) f.hooks.openOrders = active => {
      if (!f.flags.cancels) return active;
      if (low) f.flags.margin = '1';
      f.hooks.openOrders = rows => {
        f.flags.margin = '100000';
        f.hooks.openOrders = orders => orders;
        return rows;
      };
      return [stage === 'repost-lag-terminal-conflict' ? f.orders[0] : { ...f.orders[0], state: 'PARTIALLY_FILLED' }];
    };
    f.hooks.restAssets = row => {
      if (!preflight && (repost ? !f.flags.cancels : f.orders[1]?.state !== 'FILLED')) return [row];
      f.hooks.restAssets = r => { events.push('fresh'); return [r]; };
      events.push('bad');
      if (low) {
        // Let the clean follow-up read start after the first REST baseline.
        t.mock.timers.tick(150);
        return [row];
      }
      return hard ? [{ ...row, liability: '0.123456789' }] : [];
    };
    f.hooks.onLookup = o => { if (events.length) events.push(o.exchange_type); };
    f.hooks.onPlaceSend = () => { if (events.length) events.push('place'); };
    await f.service.tick();
    if (preflight && !hard) {
      const waiting = f.ledger().job!;
      assert.equal(waiting.status, 'running', waiting.message);
      assert.match(waiting.message, /自动复查/);
      assert.equal(f.orders.length, 0);
      t.mock.timers.tick(1000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
    }
    const { job, owned } = f.ledger();
    assert.ok(job);
    const note = job.message + ' ' + events.join(' ');
    assert.equal(events[0], 'bad', note);
    if (low) {
      assert.equal(f.orders.length, 2, note);
      assert.equal(job.done, '4');
      assert.deepEqual(owned, f.qty);
      assert.match(job.status, /^(paused|review)$/, note);
      assert.match(job.message, /保证金|可用|余额/);
      return;
    }
    assert.ok(job.pushChecks?.length, note);
    const { reason, result } = job.pushChecks[0];
    assert.match(reason, /accounts\.assets/);
    assert.doesNotMatch(JSON.stringify([reason, result, job.message]), /0\.123456789/);
    assert.deepEqual(owned, f.qty);
    if (hard) {
      assert.match(reason, /liability/);
      assert.match(job.status, /^(paused|review)$/, note);
      assert.doesNotMatch(result, /复查通过/);
      t.mock.timers.tick(2000);
      await f.service.tick();
      assert.equal(f.orders.length, preflight ? 0 : 2);
      return;
    }
    assert.equal(job.status, 'running', note);
    assert.equal(job.done, '10', note);
    assert.match(result, /复查通过/);
    const fresh = events.indexOf('fresh');
    assert.ok(fresh > 0, note);
    if (!preflight) for (const key of ['GATE', 'BINANCE']) {
      assert.ok(events.indexOf(key) > 0 && events.indexOf(key) < fresh, note);
    }
    if (preflight || repost) assert.ok(events.indexOf('place') > fresh, note);
    assert.deepEqual(f.orders.map(o => [o.type, o.qty]), repost
      ? [['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6']]
      : [['LIMIT', '10'], ['MARKET', '10']]);
  });
}

for (const phase of ['重挂', '批末']) {
  for (const kind of ['clears', 'external', 'filtered', 'pagination', 'changed']) {
    test('KORU 空闲核仓中断复查 ' + phase + ' ' + kind, async t => {
      const f = await exchange(t);
      const repost = phase === '重挂';
      if (repost) {
        f.flags.gateAsk = '10.10';
        f.flags.shortBid = '10.05';
        f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
        f.flags.onIoc = o => {
          f.fill(o, o.qty);
          if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
        };
      } else f.flags.skipPosition = true;
      await f.start({ qty: '20' });
      const events: string[] = [];
      f.hooks.beforeAccount = async () => {
        if (repost ? !f.flags.cancels : f.orders[1]?.state !== 'FILLED') return;
        events.push('offline');
        f.hooks.beforeAccount = async () => { events.push('fresh'); };
        f.hooks.onLookup = o => events.push(o.exchange_type);
        f.hooks.openOrders = rows => {
          f.hooks.openOrders = v => v;
          if (kind === 'pagination') f.hooks.openHeaders = { 'x-pagination-total': '1' };
          if (kind === 'changed') f.ids.GATE = '99999';
          if (kind === 'external' || kind === 'filtered') return [{ ...f.orders[0], text: 'foreign', order_id: '9999',
            state: 'OPEN', executed_qty: '0', executed_avg_price: '0',
            symbol: kind === 'filtered' ? 'GATE_FUTURE_EWY_USDT' : symbol('GATE') }];
          return rows;
        };
        throw new Error('private-test-data');
      };
      await f.service.tick();
      const job = f.ledger().job!;
      const note = job.message + ' ' + events.join(' ');
      assert.deepEqual(events.slice(0, 4), ['offline', 'GATE', 'BINANCE', 'fresh'], note);
      const check = job.pushChecks?.[0];
      assert.ok(check, note);
      assert.match(check.reason, /accounts.*超时/);
      assert.doesNotMatch(JSON.stringify(check), /private-test-data/);
      if (kind === 'clears') {
        assert.match(check.result, /复查通过/);
        assert.equal(job.status, 'running', note);
        assert.equal(job.done, '10');
        assert.equal(f.orders.length, repost ? 4 : 2);
      } else {
        assert.match(check.result, kind === 'changed' ? /持仓编号/ : /挂单/);
        assert.match(job.status, /^(paused|review)$/, note);
        assert.equal(job.done, repost ? '4' : '10');
        assert.equal(f.orders.length, 2);
      }
    });
  }
}

for (const kind of ['push', 'push-stale', 'rest', 'missing-id', 'filtered']) {
  test('KORU 批间完整资产也不能覆盖未核实推送或身份变化 ' + kind, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '20' });
    await f.service.tick();
    assert.equal(f.ledger().job?.done, '10');
    if (kind === 'rest') f.ids.GATE = '76543';
    else if (kind === 'missing-id') f.hooks.omitId = true;
    else if (kind === 'filtered') f.hooks.openHeaders = { 'x-pagination-total': '1' };
    else f.push('position', { ...f.position('GATE'), position_id: '76543' });
    if (kind === 'push-stale') f.flags.depthOffline = true;
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(1000);
      f.publish('GATE');
      if (!f.flags.depthOffline) f.publish('BINANCE');
      await f.service.tick();
      f.flags.depthOffline = false;
    }
    const job = f.ledger().job!;
    assert.equal(job.status, 'paused', job.message);
    assert.match(job.message, kind === 'rest' || kind === 'missing-id' ? /持仓编号/ : kind === 'filtered' ? /分页/ : /推送/);
    assert.equal(job.done, '10');
    assert.equal(f.orders.length, 2);
  });
}

for (const kind of ['clears', 'identity', 'hedge', 'pause', 'pagination', 'push'] as const) {
  for (const partial of [false, true]) test('KORU 专户核仓复查 批间 ' + kind + (partial ? ' positions 中断' : ''), async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20' });
    await f.service.tick();
    assert.equal(f.ledger().job?.done, '10');
    const next = async () => {
      t.mock.timers.tick(1000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
    };
    if (kind === 'push') f.push('position', { ...f.position('GATE'), position_id: '76543' });
    f.flags.trackRisk = 'missing-asset';
    if (partial) f.hooks.beforePositions = async () => {
      f.hooks.beforePositions = async () => {};
      throw new Error('private-test-data');
    };
    await next();
    const pending = f.ledger().job!;
    if (kind === 'push') {
      assert.equal(pending.status, 'paused', pending.message);
      assert.match(pending.message, /推送/);
      f.flags.trackRisk = '';
      await next();
      assert.equal(f.orders.length, 2);
      return;
    }
    assert.equal(pending.status, 'running', pending.message);
    assert.match(pending.pushChecks?.[0].reason ?? '', /accounts\.assets/);
    assert.equal(f.orders.length, 2);
    f.flags.trackRisk = '';
    if (kind === 'identity') f.ids.GATE = '76543';
    if (kind === 'pagination') f.hooks.openHeaders = { 'x-pagination-total': '1', 'x-pagination-offset': '1' };
    if (kind === 'pause') await f.pause(id);
    const reads: string[] = [];
    f.hooks.lookupReply = row => {
      reads.push(row.exchange_type);
      return kind === 'hedge' && row === f.orders[1] ? { ...row, executed_qty: '1' } : row;
    };
    f.hooks.beforeAccount = async () => { reads.push('accounts'); };
    await next();
    const { job, owned } = f.ledger();
    assert.ok(job);
    assert.deepEqual(owned, f.qty);
    const record = job.pushChecks?.find(c => c.reason.includes('accounts.assets'));
    assert.ok(record);
    if (kind === 'clears') {
      assert.deepEqual(reads.slice(0, 2).sort(), ['BINANCE', 'GATE']);
      assert.equal(reads[2], 'accounts');
      assert.match(record.result, /复查通过/);
      assert.equal(job.status, 'completed', job.message);
      assert.equal(job.done, '20');
      assert.equal(f.orders.length, 4);
    } else {
      assert.equal(job.status, 'paused', job.message);
      assert.equal(job.done, '10');
      assert.equal(f.orders.length, 2);
      assert.doesNotMatch(record.result, /复查通过|未完成/);
      if (kind === 'identity') assert.match(record.result, /持仓编号/);
      if (kind === 'hedge') assert.ok(reads.includes('BINANCE'));
      if (kind === 'pagination') assert.match(job.message, /分页/);
    }
  });
}

test('CX-KORU-RECONNECT 批间重连换仓或缺号须撤权，旧号回流重启不续批，同仓正常完成', async t => {
  for (const scene of ['换仓', '缺号', '账户超时同时换仓', '同仓']) await t.test(scene, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '20', slice: '10' });
    await f.service.tick();
    const first = f.ledger();
    const basis = first.job!.autoResume?.koruBasis;
    assert.ok(basis?.gate && basis.short);
    assert.equal(first.job!.done, '10');
    assert.equal(first.inBatch, false);
    assert.equal(f.dispatched.length, 2);
    const gate = f.ids.GATE;
    const timeout = scene === '账户超时同时换仓';
    if (timeout) f.hooks.beforeAccount = async () => { throw new Error('fixture-timeout'); };
    else f.ws.close(1006);
    if (scene === '换仓' || timeout) f.ids.GATE = '76543';
    if (scene === '缺号') f.hooks.omitId = true;
    t.mock.timers.tick(1200);
    await f.service.tick();
    const reconnected = f.ledger();
    assert.equal(f.flags.login, timeout ? 1 : 2);
    if (scene === '同仓') {
      assert.equal(reconnected.job!.status, 'completed', reconnected.job!.message);
      assert.equal(reconnected.job!.done, '20');
      assert.equal(f.dispatched.length, 4);
      assert.deepEqual(reconnected.owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
      return;
    }
    assert.match(reconnected.job!.message, timeout ? /同期持仓编号或创建时间不符/ : /重连后 GATE 持仓编号或创建时间/);
    assert.equal(f.dispatched.length, 2);
    f.ids.GATE = gate;
    f.hooks.omitId = false;
    f.hooks.beforeAccount = async () => {};
    f.restart();
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(5000);
      await f.service.tick();
    }
    assert.equal(f.dispatched.length, 2, f.ledger().job!.message);
    assert.equal(f.orders.length, 2);
    for (const { job, owned } of [reconnected, f.ledger()]) {
      assert.equal(job!.status, 'paused', job!.message);
      assert.equal(job!.done, '10');
      assert.equal(job!.autoResume, undefined);
      assert.equal(job!.nextAt, null);
      assert.deepEqual(job!.koruPlanBasis, basis);
      assert.deepEqual(job!.lastOrders, first.job!.lastOrders);
      assert.deepEqual(owned, first.owned);
    }
  });
});

test('CX-KORU-BETWEEN 挂单对冲部分成交撤余再自动补齐，批间换仓或缺号暂停撤权，同仓可续批', async t => {
  for (const scene of ['换仓', '缺号', '同仓']) await t.test(scene, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20', slice: '10' });
    f.flags.onIoc = o => { f.fill(o, '6'); f.cancel(o); };
    await f.service.tick();
    assert.deepEqual(f.ledger().owned, { GATE: '10', BINANCE: '-6', OKX: '0' });
    f.flags.onIoc = o => f.fill(o, o.qty);
    f.restart();
    await f.service.tick();
    t.mock.timers.tick(5000);
    await f.service.tick();
    const settled = f.ledger();
    const basis = settled.job!.autoResume?.koruBasis;
    assert.ok(basis?.gate && basis.short, settled.job!.message);
    assert.equal(settled.job!.status, 'running', settled.job!.message);
    assert.equal(settled.job!.done, '10');
    assert.equal(settled.inBatch, false, settled.job!.message);
    assert.deepEqual(settled.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.orders[2].time_in_force, 'FOK');
    assert.deepEqual(settled.job!.lastOrders.map(o => [o.venue, o.tif, o.status, o.terminal, o.filled]), [
      ['BINANCE', undefined, 'FILLED', true, '4'],
      ['GATE', 'POC', 'FILLED', true, '10'],
      ['BINANCE', 'IOC', 'CANCELLED', true, '6'],
    ]);
    assert.equal(f.orders.length, 3);
    const gate = f.ids.GATE;
    if (scene === '换仓') f.ids.GATE = '76543';
    if (scene === '缺号') f.hooks.omitId = true;
    t.mock.timers.tick(5000);
    await f.service.tick();
    const job = f.ledger().job!;
    if (scene === '同仓') {
      assert.equal(job.status, 'completed', job.message);
      assert.equal(job.done, '20');
      assert.equal(f.orders.length, 5);
      return;
    }
    assert.equal(job.status, 'paused', job.message);
    assert.match(job.message, /持仓编号/);
    assert.equal(job.autoResume, undefined);
    assert.deepEqual(job.koruPlanBasis, basis);
    assert.deepEqual(job.lastOrders, settled.job!.lastOrders);
    assert.equal(f.orders.length, 3);
    f.ids.GATE = gate;
    f.hooks.omitId = false;
    f.restart();
    t.mock.timers.tick(5000);
    await f.service.tick();
    assert.equal(f.orders.length, 3);
    await f.resume(id, '10');
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'completed', f.ledger().job!.message);
    assert.equal(f.orders.length, 5);
  });
});

test('CX-KORU-BETWEEN 已核完批后换仓暂停并撤权，重启和手动继续不能认领新仓', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const id = await f.start({ qty: '20' });
  await f.service.tick();
  const first = f.ledger();
  const basis = first.job!.autoResume?.koruBasis;
  assert.ok(basis?.gate && basis.short);
  assert.equal(first.inBatch, false);
  assert.deepEqual(first.job!.lastOrders.map(o => [o.venue, o.terminal, o.filled]),
    [['GATE', true, '10'], ['BINANCE', true, '10']]);
  const verifyPause = () => {
    const { job, owned, inBatch } = f.ledger();
    assert.equal(job!.status, 'paused', job!.message);
    assert.match(job!.message, /持仓编号/);
    assert.equal(job!.nextAt, null);
    assert.equal(job!.autoResume, undefined);
    assert.deepEqual(job!.koruPlanBasis, basis);
    assert.equal(inBatch, false);
    assert.equal(job!.done, '10');
    assert.deepEqual(job!.lastOrders, first.job!.lastOrders);
    assert.deepEqual(owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.orders.length, 2);
  };
  f.ids.GATE = '76543';
  t.mock.timers.tick(1000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  verifyPause();
  assert.match(f.ledger().job!.pushChecks?.[0].result ?? '', /未通过/);
  f.restart();
  t.mock.timers.tick(4000);
  await f.service.tick();
  verifyPause();
  await f.resume(id, '10');
  await f.service.tick();
  verifyPause();
});

test('CX-KORU-BETWEEN 批间缺号后原仓证据恢复仍须手动确认，重新核对通过才续批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const id = await f.start({ qty: '20' });
  await f.service.tick();
  const basis = f.ledger().job!.autoResume?.koruBasis;
  assert.ok(basis?.gate && basis.short);
  f.hooks.omitId = true;
  t.mock.timers.tick(1000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  const paused = f.ledger().job!;
  assert.equal(paused.status, 'paused', paused.message);
  assert.equal(paused.autoResume, undefined);
  assert.deepEqual(paused.koruPlanBasis, basis);
  f.hooks.omitId = false;
  // 同一进程已经观察到仓号丢失，读回旧号也不能覆盖这次反证。
  await f.resume(id, '10');
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'paused');
  assert.equal(f.ledger().job!.autoResume, undefined);
  assert.equal(f.orders.length, 2);
  // 重启后的首次读取就缺号时没有旧观察代次，持久化的两腿依据仍须否决本次继续。
  f.hooks.omitId = true;
  f.restart();
  await f.resume(id, '10');
  await f.service.tick();
  const missing = f.ledger().job!;
  assert.equal(missing.status, 'paused', missing.message);
  assert.equal(missing.autoResume, undefined);
  assert.deepEqual(missing.koruPlanBasis, basis);
  assert.equal(f.orders.length, 2);
  // 重启后仍需明确授权，首次核仓必须与持久化的两腿原仓相符。
  f.hooks.omitId = false;
  f.restart();
  t.mock.timers.tick(4000);
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'paused');
  assert.equal(f.orders.length, 2);
  await f.resume(id, '10');
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.equal(job!.status, 'completed', job!.message);
  assert.equal(job!.done, '20');
  assert.equal(f.orders.length, 4);
  assert.deepEqual(owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
});

test('CX-KORU-BETWEEN 下一批首腿已成交后临发换仓仍须待核，不能按已结批暂停', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '30' });
  await f.service.tick();
  assert.equal(f.ledger().job!.done, '10');
  let changed = false;
  f.hooks.beforePlace = async intent => {
    if (intent.tif !== 'IOC') return;
    const s = f.ledger();
    assert.equal(s.job!.ioc?.text, intent.text);
    assert.equal(s.owned.GATE, '20');
    f.ids.GATE = '76543';
    await f.state();
    changed = true;
  };
  t.mock.timers.tick(1000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.ok(changed, job!.message);
  assert.equal(job!.status, 'review', job!.message);
  assert.equal(job!.autoResume, undefined);
  assert.deepEqual(owned, { GATE: '20', BINANCE: '-10', OKX: '0' });
  assert.equal(f.orders.length, 3);
  f.ids.GATE = '10';
  f.restart();
  t.mock.timers.tick(4000);
  await f.service.tick();
  assert.equal(f.orders.length, 3);
});

for (const kind of ['open', 'close', 'disconnected', 'unresolved'] as const) test('KORU 原生撤余并行查单失败禁止续挂 ' + kind, { timeout: 12000 }, async t => {
  const f = await exchange(t);
  const close = kind === 'close';
  if (close) {
    await f.start();
    assert.equal((await f.tick()).job?.status, 'completed');
  }
  const offset = f.orders.length;
  let queries = 0, login = 0, timedOut = false, holding = false, interrupted = false;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  f.flags.onMaker = o => {
    if (o.qty !== '10') { f.fill(o, o.qty); return; }
    login = f.flags.login;
    f.push('order', o);
    f.hooks.beforePositions = async () => {
      f.hooks.beforePositions = async () => {};
      await Promise.resolve();
      f.publish('GATE'); f.publish('BINANCE');
      holding = true;
      f.tickers.at(-1)!.push(close ? bookTicker('10.01', '10.02') : bookTicker('9.97', '9.98'));
      const timer = setTimeout(() => { timedOut = true; release(); }, 1800);
      await hold;
      clearTimeout(timer);
      holding = false;
    };
  };
  f.flags.onCancel = o => {
    f.fill(o, '4');
    f.cancel(o);
    f.flags.shortBid = close ? '10.01' : '9.97';
    f.publish('BINANCE');
    f.hooks.onLookup = row => {
      if (row.text !== o.text) return;
      if (++queries === 1) {
        interrupted = holding;
        setImmediate(() => {
          if (kind === 'disconnected') f.ws.close(1006);
          release();
        });
        throw new Error('原号补查超时');
      }
      if (kind === 'unresolved') throw new Error('原号持续不可查');
    };
  };
  await f.start({ action: close ? 'close' : 'open' });
  const state = await f.tick();
  assert.ok(interrupted && !timedOut && queries >= 2, JSON.stringify({ interrupted, timedOut, queries }));
  assert.equal(f.flags.login, login);
  const orders = f.orders.slice(offset);
  if (kind === 'unresolved') {
    assert.equal(state.job?.status, 'review', state.job?.message);
    assert.equal(state.job?.pending?.text, orders[0].text);
    assert.equal(orders.length, 1);
  } else {
    assert.equal(state.job?.status, 'paused', state.job?.message);
    assert.equal(state.job?.done, '4');
    assert.ok(!state.job?.pending && !state.job?.ioc);
    assert.deepEqual(orders.map(o => [o.type, o.qty, o.reduce_only]), [['LIMIT', '10', String(close)], ['MARKET', '4', String(close)]]);
    assert.deepEqual(state.owned, f.qty);
  }
});

test('KORU 原生逆价在开仓重连后仍能撤单，平仓断线不自动续挂', { timeout: 9000 }, async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => {
    if (f.flags.login === 1) { f.ws.close(1006); return; }
    f.push('order', o);
    setTimeout(() => f.tickers.at(-1)!.push(bookTicker('9.97', '9.98')), 35);
  };
  f.flags.onCancel = o => {
    if (f.flags.login === 1) f.cancel(o);
    else f.fill(o, o.qty);
  };
  await f.start();
  const opened = await f.tick();
  assert.equal(opened.job?.status, 'completed', opened.job?.message);
  assert.equal(f.tickers.length, 2);
  assert.deepEqual(f.orders.map(o => o.type), ['LIMIT', 'LIMIT', 'MARKET']);
  f.flags.onMaker = () => { f.ws.close(1006); };
  f.flags.onCancel = o => f.cancel(o);
  await f.start({ action: 'close' });
  const closed = await f.tick();
  assert.equal(closed.job?.status, 'paused', closed.job?.message);
  assert.equal(f.orders.length, 4);
});
