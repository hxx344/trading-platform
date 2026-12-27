import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type Ledger } from '../src/crossex/ledger.ts';
import { pairKey } from '../src/crossex/pair.ts';
import { type Row, symbol, result, exchange, zeroUsdc, usdcCash, usdcDebt, poolRows } from './crossex-ws-fixture.ts';

for (const extra of [false, true]) test('ADL 跨批推送立即暂停，签名历史和原号核查后，保护单发出前已落库且重复推送不重发，附属资产 ' + extra, async t => {
  const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
  await f.start({ qty: '20' });
  await f.tick();
  await f.service.pollAdl();
  const state = await f.state();
  await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true, bindingVersion: state.bindingVersion,
    revision: state.revision, config: { adl: true, pair: pairKey(state.ownedPair!), positionVersion: state.account!.positionVersion } }, 'session');
  await delay(15);
  const at = String(Date.now());
  const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '822', text: '', side: 'SELL', qty: '4.0',
    executed_qty: '4', executed_avg_price: '9.98', state: 'FILLED', update_time: at, create_time: at };
  f.orders.push(adl);
  f.qty.GATE = '6';
  let persisted: Ledger | undefined;
  f.flags.onIoc = o => { persisted = f.ledger(); f.fill(o, o.qty); };
  if (extra) {
    f.hooks.restAssets = row => [row, zeroUsdc];
    f.push('asset', zeroUsdc);
  }
  f.push('order', adl);
  if (extra) f.push('asset', zeroUsdc);
  assert.equal(f.ledger().job?.status, 'paused');
  await f.service.pollAdl();
  const result = await f.tick();
  assert.equal(result.adl?.incident?.status, 'done', JSON.stringify(result.adl));
  assert.equal(persisted?.owned.GATE, '6');
  assert.equal(persisted?.owned.BINANCE, '-10');
  assert.equal(persisted?.rebalance?.pending?.intent.text, f.orders.at(-1)?.text);
  assert.equal(persisted?.rebalance?.pending?.adlOrderId, '822');
  assert.equal(f.orders.at(-1)?.reduce_only, 'true');
  assert.deepEqual(f.qty, { GATE: '6', BINANCE: '-6', OKX: '0' });
  assert.ok(f.rest.includes('GET orders/822'));
  await f.service.pollAdl();
  await f.tick();
  assert.equal(f.rest.filter(x => x === 'POST orders').length, 1);
});

test('ADL 完成开仓后独立只读订单流断线回退、重连与停用，旧推送无效', async t => {
  let offset = 0;
  const f = await exchange(t, undefined, { now: () => Date.now() + offset });
  await f.start({ qty: '10' });
  await f.tick(); await f.service.pollAdl();
  const toggle = async (adl: boolean) => {
    const s = await f.state();
    assert.equal(s.job?.status, 'completed');
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: s.bindingVersion, revision: s.revision,
      config: { adl, pair: pairKey(s.ownedPair!), positionVersion: s.account!.positionVersion } }, 'session');
    await delay(10);
  };
  await toggle(true);
  assert.equal((await f.state()).adl?.stream, 'live');
  assert.equal((await f.state()).adl?.exposure?.qty, '0');
  const previousId = f.ids.GATE;
  f.ids.GATE = '987';
  assert.equal((await f.state()).adl?.exposure, undefined);
  f.ids.GATE = previousId;
  assert.equal(f.adlSockets.length, 1);
  const ws = f.adlSockets[0]!;
  const late = ws.onmessage!;
  ws.close(1006);
  await f.service.pollAdl();
  assert.equal((await f.state()).adl?.stream, 'fallback');
  assert.equal(f.adlSockets.length, 1);
  offset = 3100;
  await f.service.pollAdl();
  assert.equal((await f.state()).adl?.stream, 'live');
  assert.equal(f.adlSockets.length, 2);
  await toggle(false);
  assert.equal(f.adlSockets[1]!.readyState, 3);
  await toggle(true);
  const at = String(Date.now() + offset);
  const payload = { ...f.orders[0]!, attribute: 'ADL', order_id: '912', text: '', side: 'SELL', qty: '4',
    executed_qty: '4', executed_avg_price: '10', state: 'FILLED', update_time: at, create_time: at };
  const frame = { channel: 'order', event: 'subscribe', payload };
  late({ data: JSON.stringify({ ...frame, result }) });
  assert.equal(f.ledger().adl?.incident, undefined);
  f.adlSockets[2]!.push(frame);
  assert.equal(f.ledger().adl?.incident?.status, 'checking');
  assert.equal(f.orders.length, 2);
  await f.service.pollAdl();
  await f.tick(); // 私有推送缺少原单佐证，不能只凭推送发单。
  assert.equal(f.ledger().adl?.incident?.status, 'review');
  assert.equal(f.orders.length, 2);
  assert.equal(f.adlSockets[2]!.readyState, 3);
});

test('ADL 私有推送先于历史，重复终态幂等，双侧成交或同号累计上调均撤销自动只减', async t => {
  for (const scenario of ['replay', 'opposite', 'changed', 'incomplete']) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '20' });
    await f.tick();
    await f.service.pollAdl();
    const state = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true, bindingVersion: state.bindingVersion,
      revision: state.revision, config: { adl: true, pair: pairKey(state.ownedPair!), positionVersion: state.account!.positionVersion } }, 'session');
    await delay(15);
    const at = String(Date.now());
    const event = { ...f.orders[0]!, attribute: 'ADL', order_id: '824', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.98', state: 'FILLED', update_time: at, create_time: at };
    f.qty.GATE = '6';
    f.push('order', event);
    const second = scenario === 'replay' ? { executed_qty: '4.000' } : scenario === 'opposite'
      ? { order_id: '825', exchange_type: 'BINANCE', symbol: symbol('BINANCE'), side: 'BUY' }
      : scenario === 'changed' ? { qty: '5', executed_qty: '5' } : { order_id: '' };
    f.push('order', { ...event, ...second });
    f.orders.push(event);
    await f.service.pollAdl();
    await f.service.pollAdl();
    await f.service.tick();
    assert.equal(f.rest.filter(v => v === 'POST orders').length, scenario === 'replay' ? 1 : 0, scenario);
    if (scenario !== 'replay') {
      assert.equal(f.ledger().adl?.arm, undefined);
      assert.equal(f.ledger().adl?.incident?.status, 'review');
    }
  }
});

for (const timing of ['账户先返回', '持仓先失败']) {
  test('KORU 逐币核仓权益不足与持仓超时并发，后续干净快照不能放行 ' + timing, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '20' });
    f.flags.equity = '1';
    f.flags.initial = '44000';
    f.flags.margin = '56000';
    f.hooks.restAssets = row => {
      delete row.equity;
      return [{ ...row, balance: '100000', upnl: '-99999' }, zeroUsdc];
    };
    f.hooks.beforeAccount = async () => { if (timing === '持仓先失败') await delay(20); };
    f.hooks.beforePositions = async () => {
      if (timing === '账户先返回') await delay(20);
      throw new Error('test-secret');
    };
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(job.status, 'paused', job.message);
    assert.equal(job.openRetry, undefined);
    assert.match(job.pushChecks![0].reason, /positions 读取超时或连接异常.*margin_balance.*initial_margin.*USDT equity 缺失/);
    assert.doesNotMatch(job.pushChecks![0].reason, /test-secret|44000|99999|56000/);
    f.flags.equity = f.flags.margin = '100000';
    f.flags.initial = '0';
    f.hooks.restAssets = row => [row, zeroUsdc];
    f.hooks.beforePositions = async () => {};
    t.mock.timers.tick(2000);
    await f.service.tick();
    assert.equal(f.orders.length, 0);
  });
}

for (const extra of [false, true]) test('ADL 先于第一笔 Maker 成交回报时，原挂单查撤仍可用且不新增对冲，附属资产 ' + extra, async t => {
  const f = await exchange(t);
  await f.start({ qty: '20' });
  if (extra) f.hooks.restAssets = row => [zeroUsdc, row];
  f.flags.onMaker = original => {
    const at = String(Date.now());
    const adl = { ...original, attribute: 'ADL', order_id: '901', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.98', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    if (extra) f.push('asset', zeroUsdc);
    f.push('order', adl);
    if (extra) f.push('asset', zeroUsdc);
    f.fill(original, '4');
    f.qty.GATE = '0';
  };
  await f.service.tick();
  const ledger = f.ledger();
  assert.equal(ledger.adl?.event?.id, '901');
  assert.notEqual(ledger.job?.status, 'running');
  assert.equal(f.orders.filter(o => o.attribute === 'COMMON').length, 1);
  assert.ok(f.flags.cancels || f.rest.some(x => x.startsWith('DELETE orders/')));
});

for (const trigger of ['pause', 'stop', 'kill', 'adl'] as const) {
  test('KORU 跨所保证金批内零成交触发 ' + trigger + '，批末核仓保留多币种审计不误报单一 USDT', async t => {
    const f = await exchange(t);
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    let pendingCtrl: Promise<unknown> | undefined;
    f.flags.onMaker = o => {
      f.push('order', o);
      if (trigger === 'pause') pendingCtrl = f.pause(id);
      else if (trigger === 'stop') pendingCtrl = f.stop(id);
      else if (trigger === 'kill') f.service.preemptInFlight();
      else {
        const at = String(Date.now());
        f.orders.push({ ...o, attribute: 'ADL', order_id: '', text: '', side: 'SELL', qty: '4',
          executed_qty: '4', executed_avg_price: '9.98', state: 'FILLED', update_time: at, create_time: at });
        pendingCtrl = f.service.pollAdl();
      }
    };
    await f.service.tick();
    await pendingCtrl;
    const s = f.ledger(), job = s.job!;
    assert.equal(job.status, trigger === 'stop' || trigger === 'kill' ? 'stopped' : 'paused', job.message);
    assert.equal(s.inBatch, false, job.message);
    assert.equal(job.pending, null);
    assert.equal(job.ioc, undefined);
    assert.equal(job.autoResume, undefined);
    assert.deepEqual(s.owned, f.qty);
    assert.doesNotMatch(job.message, /单一 USDT|当前模式不使用多条资产记录/);
    const orderCount = f.orders.length;
    await f.service.tick();
    assert.equal(f.orders.length, orderCount);
    if (trigger === 'pause') {
      f.flags.onMaker = o => f.fill(o, o.qty);
      await f.resume(id, '400');
      await f.service.tick();
      assert.equal(f.ledger().job!.done, '200', f.ledger().job!.message);
      assert.equal(f.ledger().job!.status, 'running');
    }
  });
}

for (const scenario of [
  { action: 'pause' as const, kind: 'partial' as const },
  { action: 'stop' as const, kind: 'partial' as const },
  { action: 'pause' as const, kind: 'full-plan' as const },
  { action: 'stop' as const, kind: 'full-plan' as const },
]) {
  test(`KORU 跨所保证金成交并发 ${scenario.action} (${scenario.kind})，对冲核仓与批末核仓均正常完成`, async t => {
    if (scenario.kind === 'full-plan') t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    const id = await f.start({ qty: scenario.kind === 'full-plan' ? '200' : '400', slice: '100', intervalSec: 5 });
    if (scenario.kind === 'full-plan') {
      await f.service.tick();
      assert.equal(f.ledger().job!.done, '100');
      t.mock.timers.tick(5000);
      f.publish('GATE');
      f.publish('BINANCE');
    }
    const baseCount = f.orders.length;
    let pendingCtrl: Promise<unknown> | undefined;
    let statusDuringHedge = '';
    f.flags.onMaker = o => {
      f.fill(o, scenario.kind === 'partial' ? '60' : o.qty);
      pendingCtrl = scenario.action === 'pause' ? f.pause(id) : f.stop(id);
    };
    f.flags.onIoc = o => {
      statusDuringHedge = f.ledger().job!.status;
      f.fill(o, o.qty);
    };
    await f.service.tick();
    await pendingCtrl;
    const s = f.ledger(), job = s.job!;
    assert.equal(statusDuringHedge, scenario.action === 'pause' ? 'paused' : 'stopped');
    const expectedFill = scenario.kind === 'partial' ? '60' : '100';
    assert.deepEqual(f.orders.slice(baseCount).map(o => [o.type, o.executed_qty]), [['LIMIT', expectedFill], ['MARKET', expectedFill]]);
    assert.equal(job.status, scenario.kind === 'full-plan' ? 'completed' : scenario.action === 'pause' ? 'paused' : 'stopped', job.message);
    assert.equal(s.inBatch, false, job.message);
    assert.equal(job.pending, null);
    assert.equal(job.ioc, null);
    assert.equal(job.pendingHedge, undefined);
    assert.deepEqual(s.owned, f.qty);
    assert.doesNotMatch(job.message, /单一 USDT|当前模式不使用多条资产记录/);
    await f.service.pollAdl();
    const state = await f.state();
    assert.equal(state.adl?.canArm, true, state.accountError ?? job.message);
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true, bindingVersion: state.bindingVersion,
      revision: state.revision, config: { adl: true, pair: pairKey(state.ownedPair!), positionVersion: state.account!.positionVersion } }, 'session');
    const armed = await f.tick();
    assert.equal(armed.adl?.enabled, true);
    assert.equal(armed.job?.status, job.status);
    assert.equal(armed.job?.stopRequested, job.stopRequested);
    assert.equal(armed.job?.autoResume, undefined);
    assert.equal(f.orders.length, baseCount + 2);
  });
}

for (const staleKind of ['zero-cancel', 'filled'] as const) {
  test('KORU 跨所保证金暂停收尾遇挂单列表滞留终态单，保留风险快照有界重读后干净暂停：' + staleKind, async t => {
    const f = await exchange(t);
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    let paused: Promise<unknown> | undefined;
    let staleReturned = false;
    let makerRow: Row | undefined;
    f.flags.onMaker = o => {
      makerRow = o;
      if (staleKind === 'filled') f.fill(o, o.qty);
      else f.push('order', o);
      paused = f.pause(id);
    };
    f.hooks.openOrders = active => {
      const targetState = staleKind === 'filled' ? 'FILLED' : 'CANCELLED';
      if (makerRow && makerRow.state === targetState && f.ledger().job?.status === 'paused' && !staleReturned) {
        staleReturned = true;
        return [{ ...makerRow }];
      }
      return active;
    };
    await f.service.tick();
    await paused;
    const s = f.ledger(), job = s.job!;
    assert.equal(staleReturned, true);
    assert.equal(job.status, 'paused', job.message);
    assert.equal(s.inBatch, false, job.message);
    assert.equal(job.done, staleKind === 'filled' ? '200' : '0');
    assert.deepEqual(s.owned, f.qty);
    assert.doesNotMatch(job.message, /单一 USDT|挂单滞留时缺少专户风险快照|挂单滞留且缺少可核实的专户风险快照/);
  });
}

test('KORU 跨所保证金未绑原号即暂停且首次查单失败，撤单备用查单保留多币种审计并防御撤单', async t => {
  const f = await exchange(t);
  f.flags.initial = '20';
  f.flags.noAck = 'POC';
  f.hooks.restAssets = poolRows;
  const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
  let paused: Promise<unknown> | undefined;
  let detailCalls = 0;
  let fallbackAccountWhilePaused = false;
  f.flags.onMaker = () => {
    paused = f.pause(id);
  };
  f.hooks.detailResponse = () => {
    detailCalls++;
    if (detailCalls === 1) return new Response('unavailable', { status: 503 });
    return undefined;
  };
  f.hooks.beforeAccount = async () => {
    if (detailCalls === 1 && f.ledger().job?.status === 'paused') fallbackAccountWhilePaused = true;
  };
  await f.service.tick();
  await paused;
  const s = f.ledger(), job = s.job!;
  assert.ok(detailCalls >= 2);
  assert.equal(fallbackAccountWhilePaused, true);
  assert.ok(f.flags.cancels >= 1 || f.rest.some(x => x.startsWith('DELETE orders/')));
  assert.equal(job.status, 'paused', job.message);
  assert.equal(s.inBatch, false, job.message);
  assert.equal(job.pending, null);
  assert.doesNotMatch(job.message, /单一 USDT|当前模式不使用多条资产记录|撤单备用查询/);
});

test('KORU 跨所保证金批内等待盘口及跟踪核仓滞留重读跨越暂停，均不误报单一 USDT', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // 1) 批内 wait-market 等待重挂期间暂停
  {
    const f = await exchange(t, undefined, {
      pause: async () => { await new Promise<void>(resolve => setImmediate(resolve)); },
    });
    f.flags.initial = '20';
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.hooks.restAssets = poolRows;
    const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    let paused: Promise<unknown> | undefined;
    let enteredWaitMarket = false;
    f.flags.onMaker = o => {
      f.fill(o, '40');
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      setImmediate(() => {
        f.flags.depth = '0.1';
        f.publish('BINANCE');
      });
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      t.mock.timers.tick(300);
      f.publish('GATE');
      f.publish('BINANCE');
    };
    const running = f.service.tick();
    for (let i = 0; i < 60 && !paused; i++) {
      await delay(10);
      if (f.ledger().job?.message.includes('等待盘口深度或价差恢复后自动重挂')) {
        enteredWaitMarket = true;
        paused = f.pause(id);
      }
    }
    paused ??= f.pause(id);
    await running;
    await paused;
    const s = f.ledger(), job = s.job!;
    assert.equal(enteredWaitMarket, true, job.message);
    assert.equal(f.flags.cancels, 1);
    assert.equal(job.status, 'paused', job.message);
    assert.equal(s.inBatch, false, job.message);
    assert.equal(job.done, '40');
    assert.deepEqual(s.owned, f.qty);
    assert.doesNotMatch(job.message, /单一 USDT|当前模式不使用多条资产记录|提前结束/);
  }
  // 2) 跟踪核仓遇滞留单重读期间跨越暂停
  {
    const f = await exchange(t, undefined, {
      pause: async () => { await new Promise<void>(resolve => setImmediate(resolve)); },
    });
    f.flags.initial = '20';
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.hooks.restAssets = poolRows;
    const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    let paused: Promise<unknown> | undefined;
    let firstMaker: Row | undefined;
    let secondMaker: Row | undefined;
    let injectedStale = false;
    let pausedOpenOrderReads = 0;
    f.flags.onMaker = o => {
      if (!firstMaker) {
        firstMaker = o;
        f.fill(o, '40');
        return;
      }
      secondMaker = o;
      f.push('order', o);
      setImmediate(() => { t.mock.timers.tick(2100); f.publish('GATE'); f.publish('BINANCE'); });
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      if (o === firstMaker) {
        f.flags.shortBid = '10.05';
        f.publish('BINANCE');
      }
    };
    f.hooks.openOrders = active => {
      if (secondMaker && secondMaker.state === 'OPEN' && firstMaker && !injectedStale) {
        injectedStale = true;
        paused = f.pause(id);
        return [...active, { ...firstMaker }];
      }
      if (injectedStale && f.ledger().job?.status === 'paused') {
        pausedOpenOrderReads++;
      }
      return active;
    };
    await f.service.tick();
    await paused;
    const s = f.ledger(), job = s.job!;
    assert.equal(injectedStale, true, JSON.stringify({ second: secondMaker?.state, status: job.status, msg: job.message, orders: f.orders.length }));
    assert.ok(pausedOpenOrderReads >= 2, String(pausedOpenOrderReads));
    assert.equal(job.status, 'paused', job.message);
    assert.equal(s.inBatch, false, job.message);
    assert.equal(job.done, '40');
    assert.deepEqual(s.owned, f.qty);
    assert.doesNotMatch(job.message, /单一 USDT|当前模式不使用多条资产记录|提前结束/);
  }
});

for (const failure of ['broken-pool', 'outside-pos', 'uncovered-debt'] as const) {
  test('KORU 跨所保证金暂停收尾遇真实异常必须 fail-closed 转待核对：' + failure, async t => {
    const f = await exchange(t);
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    let paused: Promise<unknown> | undefined;
    let inExit = false;
    f.flags.onMaker = o => {
      f.push('order', o);
      inExit = true;
      paused = f.pause(id);
    };
    f.hooks.beforeAccount = async () => {
      if (!inExit) return;
      if (failure === 'broken-pool') {
        f.hooks.restAssets = row => [
          { ...usdcCash },
          { ...row, balance: '99980', upnl: '1', equity: '99981', available_balance: '99980',
            futures_initial_margin: '18', futures_maintenance_margin: '1' },
          { ...usdcDebt, borrowing_initial_margin: '0', borrowing_maintenance_margin: '0' },
        ];
      } else if (failure === 'uncovered-debt') {
        f.push('asset', { ...usdcDebt, balance: '-15', available_balance: '-15', equity: '-15', liability: '15' });
      }
    };
    if (failure === 'outside-pos') {
      // 模拟 positions 返回额外未跟踪非零仓位（通过改写 GATE 0 仓路径：先让 batch 有一次部分成交再于收尾注入外部合约）
      f.flags.onMaker = o => {
        f.fill(o, '40');
        inExit = true;
        paused = f.pause(id);
      };
      f.hooks.restPosition = row => (inExit && f.orders.length >= 2 && row.symbol === symbol('GATE')
        ? { ...row, symbol: 'GATE_FUTURE_BTC_USDT', position_qty: '1' }
        : row);
    }
    await f.service.tick();
    await paused;
    const s = f.ledger(), job = s.job!;
    assert.equal(job.status, 'review', job.message);
    assert.equal(s.inBatch, true, job.message);
    assert.doesNotMatch(job.message, /单一 USDT|当前模式不使用多条资产记录/);
    if (failure === 'broken-pool') assert.match(job.message, /跨所保证金.*liability 非零但缺少借款保证金/);
    if (failure === 'outside-pos') assert.match(job.message, /外部仓位|positions\.position_qty/);
    if (failure === 'uncovered-debt') assert.match(job.message, /liability/);
  });
}

test('隔离回归：多币种 review 态分批任务执行人工核对不误启 auditMaker，杠杆变化仍可核清待决单', async t => {
  const f = await exchange(t);
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  const id = await f.start({ qty: '400', slice: '200', intervalSec: 5 });
  // 制造未决单挂起进入 review，且此时交易所杠杆变化为 5x（与计划 10x 不同）
  f.flags.onMaker = o => {
    f.cancel(o);
  };
  f.flags.throwAfter = 'POC';
  f.flags.missing = 'POC';
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'review');
  assert.equal(f.ledger().inBatch, true);
  assert.ok(f.ledger().job!.pending);
  f.flags.throwAfter = '';
  f.flags.missing = '';
  f.flags.trackRisk = 'leverage';
  await f.service.command('control', { requestId: randomUUID(), confirm: true, jobId: id, action: 'reconcile' }, 'session');
  const s = f.ledger(), job = s.job!;
  assert.equal(job.id, id);
  assert.equal(job.status, 'paused', job.message);
  assert.equal(s.inBatch, false);
  assert.equal(job.pending, null);
});
