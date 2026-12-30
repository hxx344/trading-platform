import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { executionPrices } from '../src/crossex/maker-market.ts';
import { type Row, uid, plan, symbol, result, Socket, exchange } from './crossex-ws-fixture.ts';

test('CrossEx 已结清委托在 open_orders 短暂滞留（非终态与终态）经有界重试收敛，矛盾终态零重试阻断', async t => {
  // 1) 复现生产事故：Gate BUY POC 10/10 + Binance 市价 10/10 均已终态结清，settleAccountBeforeExit 读 open_orders 连续 2 次滞留非终态旧单，第 3 次清零后正常完成。
  {
    const f = await exchange(t);
    f.flags.skipPosition = true;
    let postSettleReads = 0;
    f.hooks.openOrders = active => {
      const gate = f.orders.find(o => o.exchange_type === 'GATE');
      const bn = f.orders.find(o => o.exchange_type === 'BINANCE');
      if (gate?.state === 'FILLED' && bn?.state === 'FILLED') {
        postSettleReads++;
        if (postSettleReads <= 2) {
          return [{
            ...gate,
            state: postSettleReads === 1 ? 'OPEN' : 'PARTIALLY_FILLED',
            executed_qty: postSettleReads === 1 ? '0' : '5',
            executed_avg_price: postSettleReads === 1 ? '0' : gate.price,
            update_time: String(Number(gate.update_time) - (3 - postSettleReads)),
          }];
        }
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.job?.done, '10');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(postSettleReads, 3);
  }

  // 2) open_orders 滞留终态完全一致的已结清委托（触发 TerminalOpenOrdersError），有界重试后清零收敛。
  {
    const f = await exchange(t);
    f.flags.skipPosition = true;
    let postSettleReads = 0;
    f.hooks.openOrders = active => {
      const gate = f.orders.find(o => o.exchange_type === 'GATE');
      const bn = f.orders.find(o => o.exchange_type === 'BINANCE');
      if (gate?.state === 'FILLED' && bn?.state === 'FILLED') {
        postSettleReads++;
        if (postSettleReads <= 2) return [{ ...gate }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(postSettleReads, 3);
  }

  // 3) open_orders 返回与已结清终态矛盾的终态记录（FILLED 却报 CANCELLED），零重试直接进待核对。
  {
    const f = await exchange(t);
    f.flags.skipPosition = true;
    let postSettleReads = 0;
    f.hooks.openOrders = active => {
      const gate = f.orders.find(o => o.exchange_type === 'GATE');
      const bn = f.orders.find(o => o.exchange_type === 'BINANCE');
      if (gate?.state === 'FILLED' && bn?.state === 'FILLED') {
        postSettleReads++;
        return [{ ...gate, state: 'CANCELLED' }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'review');
    assert.match(s.job?.message ?? '', /账户、盘口或委托暂时无法核实/);
    assert.equal(postSettleReads, 1);
  }
});

test('CrossEx 已结清委托持续滞留 open_orders 耗尽 5 次重试后 fail-closed 进入待核对', async t => {
  const f = await exchange(t);
  f.flags.skipPosition = true;
  let postSettleReads = 0;
  f.hooks.openOrders = active => {
    const gate = f.orders.find(o => o.exchange_type === 'GATE');
    const bn = f.orders.find(o => o.exchange_type === 'BINANCE');
    if (gate?.state === 'FILLED' && bn?.state === 'FILLED') {
      postSettleReads++;
      return [{ ...gate, state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
    }
    return active;
  };
  await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'review');
  assert.match(s.job?.message ?? '', /已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓/);
  assert.equal(postSettleReads, 5);
});

test('CrossEx open_orders 出现外部委托或字段/进度/时间戳被篡改的滞留单时零重试立即进入待核对', async t => {
  const cases: Array<{ name: string; mutate: (gate: Row) => Row }> = [
    { name: 'foreign-order', mutate: g => ({ ...g, order_id: '999999', text: 'manual-order-1', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }) },
    { name: 'price-mismatch', mutate: g => ({ ...g, price: '9.98', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }) },
    { name: 'side-mismatch', mutate: g => ({ ...g, side: 'SELL', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }) },
    { name: 'tif-mismatch', mutate: g => ({ ...g, time_in_force: 'RPI', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }) },
    { name: 'newer-timestamp', mutate: g => ({ ...g, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(g.update_time) + 1) }) },
    { name: 'avg-mismatch-on-full-fill', mutate: g => ({ ...g, state: 'OPEN', executed_qty: g.qty, executed_avg_price: '9.98' }) },
    { name: 'unverified-attribute', mutate: g => ({ ...g, attribute: 'SPECIAL', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }) },
  ];
  for (const tc of cases) {
    const f = await exchange(t);
    f.flags.skipPosition = true;
    let postSettleReads = 0;
    f.hooks.openOrders = active => {
      const gate = f.orders.find(o => o.exchange_type === 'GATE');
      const bn = f.orders.find(o => o.exchange_type === 'BINANCE');
      if (gate?.state === 'FILLED' && bn?.state === 'FILLED') {
        postSettleReads++;
        return [tc.mutate(gate)];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'review', tc.name);
    assert.match(s.job?.message ?? '', /存在本任务以外或身份不明的 KORU 挂单/, tc.name);
    assert.equal(postSettleReads, 1, `${tc.name} must not retry`);
  }
});

test('CrossEx 批内追价 nextTrack 活单+滞留共存经 liveAccountWithRetry 收敛不污染跟踪风控，耗尽重试 fail-closed', async t => {
  // 1) maker1 0 成交追价撤单，maker2 驻留至 2000ms 真实触发 nextTrack(liveAccountWithRetry)：
  //    前 2 次 nextTrack 读到 [maker2, maker1(stale)] 且同时注入 openBlocked（若误调 checkRest/refresh 会永久置 blockedByRead 并中断）；
  //    第 3 次返回干净 [maker2] 后继续在途并正常成交完成。
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let nextTrackStaleCalls = 0;
    let nextTrackCleanCalls = 0;
    let maker2: Row | undefined;
    f.flags.onCancel = o => f.cancel(o);
    f.flags.onMaker = o => {
      gateCount++;
      f.push('order', o);
      if (gateCount === 1) {
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 40);
      } else {
        maker2 = o;
      }
    };
    f.hooks.beforeAccount = async () => {
      const gates = f.orders.filter(o => o.exchange_type === 'GATE');
      if (gates.length === 2 && gates[0].state === 'CANCELLED' && gates[1].state === 'OPEN') {
        // 前两次与滞留 open_orders 同步返回 openBlocked，验证滞留读绝不触发 checkRest/refresh 污染 blockedByRead。
        f.flags.trackRisk = nextTrackStaleCalls < 2 ? 'blocked' : '';
      } else {
        f.flags.trackRisk = '';
      }
    };
    f.hooks.openOrders = active => {
      const gates = f.orders.filter(o => o.exchange_type === 'GATE');
      if (gates.length === 2 && gates[0].state === 'CANCELLED' && gates[1].state === 'OPEN') {
        assert.equal(active.length, 1, 'nextTrack must run while maker2 is live');
        assert.equal(active[0].order_id, gates[1].order_id);
        if (nextTrackStaleCalls < 2) {
          nextTrackStaleCalls++;
          return [...active, { ...gates[0], state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
        }
        nextTrackCleanCalls++;
        setTimeout(() => { if (maker2?.state === 'OPEN') f.fill(maker2, maker2.qty); }, 20);
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60 });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.job?.done, '10');
    assert.equal(nextTrackStaleCalls, 2);
    assert.equal(nextTrackCleanCalls, 1);
  }

  // 2) nextTrack(liveAccountWithRetry) 遇到持续滞留的 [maker2, maker1(stale)]，5 次耗尽后 fail-closed 进入 review。
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let nextTrackExhaustCalls = 0;
    f.flags.onCancel = o => f.cancel(o);
    f.flags.onMaker = o => {
      gateCount++;
      f.push('order', o);
      if (gateCount === 1) {
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 40);
      }
    };
    f.hooks.openOrders = active => {
      const gates = f.orders.filter(o => o.exchange_type === 'GATE');
      if (gates.length === 2 && gates[0].state === 'CANCELLED' && gates[1].state === 'OPEN') {
        assert.equal(active.length, 1, 'nextTrack exhaust must observe live maker2');
        assert.equal(active[0].order_id, gates[1].order_id);
        nextTrackExhaustCalls++;
        return [...active, { ...gates[0], state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60 });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'review');
    assert.match(s.job?.message ?? '', /已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓/);
    assert.equal(nextTrackExhaustCalls, 5);
  }
});

test('CrossEx 活单部分成交 readPositions 遇 [activeMaker, staleIoc] 共存及全成 terminalPush 暂留期间 FILLED 终态滞留收敛', async t => {
  // 1) OKX 模式 + skipPosition 强制每次 hedge() 走 readPositions：maker1 在途部分成交 3->6->10，
  //    第 2 次 readPositions 时 maker1 仍在途（active.length === 1），open_orders 夹带已结清 ioc1(stale) 经 2 次重试收敛。
  {
    const f = await exchange(t);
    f.flags.skipPosition = true;
    let readPositionsCoexist = 0;
    let secondFillSent = false;
    let thirdFillSent = false;
    let gateOrder: Row | undefined;
    f.flags.onMaker = o => {
      gateOrder = o;
      f.fill(o, '3');
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      const iocs = f.orders.filter(r => r.exchange_type === 'OKX');
      if (iocs.length === 1 && !secondFillSent) {
        secondFillSent = true;
        setTimeout(() => f.fill(gateOrder!, '6'), 20);
      } else if (iocs.length === 2 && !thirdFillSent) {
        thirdFillSent = true;
        setTimeout(() => f.fill(gateOrder!, gateOrder!.qty), 20);
      }
    };
    f.hooks.openOrders = active => {
      const iocs = f.orders.filter(o => o.exchange_type === 'OKX' && o.state === 'FILLED');
      if (gateOrder && gateOrder.state === 'PARTIALLY_FILLED' && gateOrder.executed_qty === '6' && iocs.length === 1) {
        assert.equal(active.length, 1, 'readPositions must see live partial maker');
        assert.equal(active[0].order_id, gateOrder.order_id);
        if (readPositionsCoexist < 2) {
          readPositionsCoexist++;
          return [...active, { ...iocs[0], state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
        }
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'OKX', qty: '10', slice: '10', intervalSec: 60 });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.job?.done, '10');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '0', OKX: '-10' });
    assert.equal(readPositionsCoexist, 2);
  }

  // 2) 常驻 WS 收到全成 terminalPush 暂留 job.pending 期间（覆盖 Binance creditOnly 与 OKX retain 两条路径），
  //    hedge() 回退 readPositions 遇 open_orders 滞留该单 FILLED 终态（TerminalOpenOrdersError）经重试收敛并完成对冲；
  //    若返回矛盾终态 CANCELLED 则零重试阻断。
  for (const short of ['BINANCE', 'OKX'] as const) {
    const f = await exchange(t);
    f.flags.skipAsset = f.flags.skipPosition = true;
    if (short === 'BINANCE') {
      f.flags.margin = '22';
      f.flags.onMaker = o => {
        f.fill(o, o.qty);
        f.flags.margin = '11';
        f.push('asset', { ...f.asset(), available_balance: '11' });
      };
    }
    let retainedTerminalStale = 0;
    f.hooks.openOrders = active => {
      const gate = f.orders.find(o => o.exchange_type === 'GATE' && o.state === 'FILLED');
      const hedges = f.orders.filter(o => o.exchange_type === short);
      if (gate && hedges.length === 0 && retainedTerminalStale < 2) {
        retainedTerminalStale++;
        return [{ ...gate }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short, qty: '10', slice: '10', intervalSec: 60 });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'completed', `${short}: ${s.job?.message}`);
    assert.equal(s.job?.done, '10', short);
    assert.deepEqual(s.owned, short === 'BINANCE' ? { GATE: '10', BINANCE: '-10', OKX: '0' } : { GATE: '10', BINANCE: '0', OKX: '-10' }, short);
    assert.equal(retainedTerminalStale, 2, short);
  }

  // 3) 全成 terminalPush 暂留期间 open_orders 返回矛盾终态 CANCELLED，零重试立即阻断。
  {
    const f = await exchange(t);
    f.flags.skipPosition = true;
    let contradictoryReads = 0;
    f.hooks.openOrders = active => {
      const gate = f.orders.find(o => o.exchange_type === 'GATE' && o.state === 'FILLED');
      const hedges = f.orders.filter(o => o.exchange_type === 'OKX');
      if (gate && hedges.length === 0) {
        contradictoryReads++;
        return [{ ...gate, state: 'CANCELLED' }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'OKX', qty: '10', slice: '10', intervalSec: 60 });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'review');
    assert.equal(contradictoryReads, 1);
  }
});

test('P1-2 CrossEx WS non-USDT and borrowing asset frames degrade to REST margin without disabling stream or breaking closing', async t => {
  // 1. 开仓期间收到 GT/BTC 及借币 asset 推送：不置 streamDisabled，0ms 不利撤单与 waitForRequote 均保持存活，对冲回退 REST 账户检查并正常完成
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let dropAt = 0;
    let cancelAt = 0;
    f.hooks.onCancelSend = at => { if (!cancelAt) cancelAt = at; };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        // 推送非 USDT 币种（GT）及带借币字段的 USDT 资产帧 -> 仅放弃 WS 保证金快判，不置 streamDisabled
        f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: Date.now(), payload: { ...f.asset(), coin: 'GT' } });
        f.ws.push({
          channel: 'asset', event: 'subscribe', time_ms: Date.now(),
          payload: { ...f.asset(), borrowing_initial_margin: '5', liability: '5' },
        });
        // 触发 0ms 深度不足撤单，进入 waitForRequote；期间再推 BTC 资产帧不应误触发暂停
        setTimeout(() => {
          dropAt = performance.now();
          f.flags.depth = '0.1';
          f.publish('BINANCE');
          setTimeout(() => {
            f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: Date.now(), payload: { ...f.asset(), coin: 'BTC' } });
            setTimeout(() => {
              f.flags.depth = '10000';
              f.publish('GATE');
              f.publish('BINANCE');
            }, 80);
          }, 80);
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.ok(cancelAt > 0 && cancelAt - dropAt < 100, `expected 0ms adverse withdraw after GT asset frame, got ${cancelAt - dropAt}ms`);
    assert.ok(f.reads.at(-1)!.includes('accounts'), 'asset 降级后对冲必须回退 REST accounts 校验');
  }

  // 2. 只减平仓期间收到 GT 与畸形 asset 推送：直接忽略，不打断平仓流程
  {
    const f = await exchange(t);
    await f.start({ mode: 'maker', action: 'open', qty: '10', slice: '10', intervalSec: 60 });
    assert.equal((await f.tick()).job?.status, 'completed');

    f.flags.onMaker = o => {
      f.push('order', o);
      f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: Date.now(), payload: { ...f.asset(), coin: 'GT' } });
      f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: Date.now(), payload: { ...f.asset(), equity: 'not-a-number' } });
      setTimeout(() => f.fill(o, o.qty), 20);
    };
    await f.start({ mode: 'maker', action: 'close', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  }
});

test('CrossEx 开仓 401.6 → 601.6 股，Gate 满成同毫秒的中间仓位迟到应核仓且只对冲一次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '401.6', slice: '401.6' });
  assert.equal((await f.tick()).job?.status, 'completed');
  t.mock.timers.tick(1000);
  await f.start({ qty: '1000', slice: '200' });
  f.flags.skipPosition = true;
  let before = 0;
  f.flags.onIoc = o => {
    assert.equal(f.ledger().owned.GATE, '601.6');
    before = f.rest.length;
    f.fill(o, o.qty);
    f.push('position', { ...f.position('GATE'), position_qty: '501.6', position_value: '5016' });
    f.push('position', { ...f.position('GATE'), position_qty: '551.6', position_value: '5516' });
    f.push('position', f.position('GATE'));
    f.push('position', f.position('BINANCE'));
  };
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job.done, '200');
  assert.deepEqual(s.owned, { GATE: '601.6', BINANCE: '-601.6', OKX: '0' });
  assert.deepEqual(f.orders.map(o => o.qty), ['401.6', '401.6', '200', '200']);
  assert.ok(f.rest.slice(before).includes('GET positions'));
  t.mock.timers.tick(1100);
  f.publish('GATE');
  f.publish('BINANCE');
  f.flags.skipPosition = false;
  f.flags.onIoc = o => f.fill(o, o.qty);
  assert.equal((await f.tick()).job?.done, '400');
  assert.equal(f.orders.length, 6);
});

test('CrossEx 同毫秒中间仓位降级核对仍拒绝原单满成后的矛盾终态', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const kind of ['rest-average', 'rest-state', 'ws-average', 'ioc-average', 'stale-ws-average'] as const) {
    const f = await exchange(t);
    await f.start({ qty: '20', slice: '10' });
    f.flags.skipPosition = true;
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.push('position', { ...f.position('GATE'), position_qty: '5', position_value: '50' });
    };
    let injected = false;
    f.hooks.onLookup = o => {
      if (injected || o.exchange_type !== (kind === 'ioc-average' ? 'BINANCE' : 'GATE')) return;
      injected = true;
      if (kind === 'stale-ws-average') f.push('order', { ...o, executed_avg_price: '9.98', update_time: String(Number(o.update_time) - 1100) });
      else if (kind === 'ws-average') f.push('order', { ...o, executed_avg_price: '9.98' });
      else if (kind === 'rest-state') o.state = 'CANCELLED';
      else o.executed_avg_price = '9.98';
    };
    await f.service.tick();
    const s = f.ledger();
    assert.ok(injected, kind);
    assert.equal(s.job?.status, 'review', kind + ' ' + s.job?.message);
    assert.ok(kind === 'ioc-average' ? s.job.ioc && s.iocEvidence?.pendingConflict : s.job.pending && s.pendingConflict, kind);
    assert.equal(f.orders.length, 2);
  }
});

test('CrossEx 跨批迟到的上一批中间仓位，须有同身份的更新 REST 实仓和已结清原单', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '200' });
  const at = Date.now();
  assert.equal((await f.tick()).job?.status, 'running');
  t.mock.timers.tick(1100);
  f.publish('GATE');
  f.publish('BINANCE');
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    f.push('position', { ...f.position('BINANCE'), position_qty: '-100', position_value: '1000', update_time: String(at) });
  };
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job.done, '400');
  assert.deepEqual(s.owned, { GATE: '400', BINANCE: '-400', OKX: '0' });
  assert.equal(f.orders.length, 4);
});

test('CrossEx 成交时序按每腿的最后成交增量核验，Binance 已结清后仅容忍同毫秒的中间数量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [offset, skew] of [[0, 0], [1, 0], [0, -10], [1, -10]] as const) {
    const f = await exchange(t);
    await f.start({ mode: 'rpi' });
    f.flags.skipPosition = true;
    let injected = false;
    f.flags.onIoc = o => {
      f.fill(o, o.qty, Date.now() + skew);
      f.hooks.beforePositions = async () => {
        const s = f.ledger();
        if (injected || s.job?.ioc || s.job?.pending || s.job?.done !== '10') return;
        injected = true;
        f.push('position', { ...f.position('BINANCE'), position_qty: '-4', position_value: '40',
          update_time: String(Number(o.update_time) + offset) });
      };
    };
    await f.service.tick();
    assert.ok(injected);
    const s = f.ledger();
    assert.equal(s.job?.status, offset ? 'review' : 'completed', s.job?.message);
    assert.equal(f.orders.length, 2);
    assert.equal(s.owned.BINANCE, '-10');
  }
});

test('CrossEx 同毫秒中间仓位不能掩盖新回退、同量换仓、原单外的委托或实仓不符', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const kind of ['newer', 'backwards', 'id', 'created', 'unmatched', 'foreign', 'rest-id'] as const) {
    const f = await exchange(t);
    const jobId = await f.start({ qty: '30', slice: '10' });
    assert.equal((await f.tick()).job?.done, '10');
    t.mock.timers.tick(1100);
    f.publish('GATE');
    f.publish('BINANCE');
    f.flags.skipPosition = true;
    let reads = 0;
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      const p = f.position('GATE');
      if (kind === 'backwards') f.push('position', p);
      f.push('position', { ...p, position_qty: '15', position_value: '150',
        update_time: String(Date.now() + (kind === 'newer' ? 1 : 0)),
        position_id: kind === 'id' ? '987' : p.position_id,
        create_time: kind === 'created' ? String(Date.now() - 10) : p.create_time });
      f.push('position', p);
      f.push('position', f.position('BINANCE'));
      if (kind === 'foreign') f.push('order', { ...o, order_id: '999', text: 'other' });
      if (kind === 'unmatched') f.qty.GATE = '15';
      if (kind === 'rest-id') f.ids.GATE = '991';
      f.hooks.beforePositions = async () => { reads++; };
    };
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.status, 'review', kind + ' ' + s.job?.message);
    if (kind === 'unmatched') assert.equal(reads, 3);
    else assert.match(s.job.message, kind === 'foreign' ? /无法归属的委托/ :
      kind === 'newer' ? /GATE 持仓数量落后/ : kind === 'backwards' ? /GATE 持仓数量较上次推送回退/ : /GATE 持仓编号或创建时间/, kind);
    assert.equal(f.orders.length, 4);
    assert.equal(s.job.done, '20');
    if (kind === 'unmatched') {
      const reconcile = () => f.service.command('control', { requestId: randomUUID(), confirm: true, jobId, action: 'reconcile' }, 'session');
      await assert.rejects(reconcile());
      assert.equal(f.ledger().job?.status, 'review');
      f.qty.GATE = '20';
      await reconcile();
      assert.equal(f.ledger().job?.status, 'paused');
      assert.equal(f.orders.length, 4);
    }
  }
});

async function twoRpiSlices(t: TestContext) {
  const f = await exchange(t);
  await f.start({ mode: 'rpi', qty: '40', slice: '10' });
  for (let i = 1; i <= 2; i++) {
    assert.equal((await f.tick()).job?.done, String(i * 10));
    t.mock.timers.tick(1100);
    f.publish('GATE');
    f.publish('BINANCE');
  }
  return f;
}

test('CX-KORU-PUSH-TIME 跨批前持仓快照丢失交易所时间时暂停且不发下一腿', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await twoRpiSlices(t);
  f.hooks.restPosition = p => ({ ...p, update_time: '' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.match(s.job.message, /交易所时间/);
  assert.equal(f.orders.length, 4);
  assert.equal(f.dispatched.length, 4);
  assert.equal(s.job.done, '20');
  assert.equal(s.owned.BINANCE, '-20');
  assert.deepEqual(s.owned, f.qty);
});

test('CrossEx 跨批迟到帧缺乏来源时间、身份、成交区间证明或收紧档位时不能放行对冲', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const kind of ['missing-time', 'equal-time', 'newer', 'id', 'outside', 'invalid', 'limit'] as const) {
    const f = await twoRpiSlices(t);
    const at = Date.now() - 1100;
    if (kind === 'equal-time') f.hooks.restPosition = p => ({ ...p, update_time: String(at) });
    f.flags.skipPosition = true;
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      const p = f.position('BINANCE');
      f.push('position', { ...p, position_qty: kind === 'outside' ? '-10' : '-15', position_value: kind === 'outside' ? '100' : '150',
        position_id: kind === 'id' ? '987' : p.position_id,
        update_time: kind === 'missing-time' ? '' : String(at + (kind === 'newer' ? 1 : 0)),
        max_leverage: kind === 'limit' ? '1' : kind === 'invalid' ? 'bad' : '25' });
    };
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', kind + ' ' + s.job?.message);
    assert.equal(f.orders.length, 5, kind);
    assert.equal(s.job.done, '20', kind);
    assert.equal(s.owned.BINANCE, '-20', kind);
  }
});

test('P1-3 CrossEx WS late pre-base position frame during sub-order #2 is silently ignored while newer or wrong-id regression triggers review', async t => {
  // 1. 子单 #1 成交 0->4 后撤余，子单 #2 启动（base.at > t1）后收到 t1 的迟到 GATE position_qty=2 -> 静默忽略并正常完成
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstFillAt = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        firstFillAt = Date.now();
        f.fill(o, '4', firstFillAt);
        setTimeout(() => {
          f.flags.shortBid = '10.00';
          f.publish('BINANCE');
        }, 40);
      } else {
        // 确保 base.at 严格晚于 firstFillAt
        f.push('order', o);
        f.ws.push({
          channel: 'position', event: 'subscribe', time_ms: Date.now(),
          payload: { ...f.position('GATE'), position_qty: '2', position_value: '20', update_time: String(firstFillAt - 10) },
        });
        setTimeout(() => f.fill(o, o.qty), 20);
      }
    };
    f.hooks.beforeAccount = async () => { await delay(15); };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.job?.done, '10');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }

  // 2. 子单 #2 期间收到新时间戳（update_time >= base.at）的仓位回退 position_qty=2 -> 真实外部减仓，必须触发 review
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
          f.flags.shortBid = '10.00';
          f.publish('BINANCE');
        }, 40);
      } else {
        f.push('order', o);
        f.ws.push({
          channel: 'position', event: 'subscribe', time_ms: Date.now(),
          payload: { ...f.position('GATE'), position_qty: '2', position_value: '20', update_time: String(Date.now() + 20) },
        });
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
  }

  // 3. 子单 #2 期间收到旧时间戳但 position_id 冲突的帧 -> 持仓身份冲突，必须触发 review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstFillAt = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        firstFillAt = Date.now();
        f.fill(o, '4', firstFillAt);
        setTimeout(() => {
          f.flags.shortBid = '10.00';
          f.publish('BINANCE');
        }, 40);
      } else {
        f.push('order', o);
        f.ws.push({
          channel: 'position', event: 'subscribe', time_ms: Date.now(),
          payload: { ...f.position('GATE'), position_id: '99999', position_qty: '2', position_value: '20', update_time: String(firstFillAt - 10) },
        });
      }
    };
    f.hooks.beforeAccount = async () => { await delay(15); };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
  }
});

test('P1-4 & P2-2 CrossEx WS forces protection refresh after fill, deducts batch capacityUsed across sub-orders, and preserves cached protection on transient error', async t => {
  // 1. 子单 #1 成交 4 股后 2500ms 内触发子单 #2：强制刷新 open_capacity，发现剩余容量降至 50 (<60) 立即暂停且不发子单 #2
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.capacity = '105';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      assert.equal(gateCount, 1, '容量不足时绝不得发出第 2 张子单');
      f.fill(o, '4');
      f.flags.capacity = '50';
      setTimeout(() => {
        f.flags.shortBid = '10.00';
        f.publish('BINANCE');
      }, 40);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job?.message ?? '', /容量不足/);
    assert.equal(gateCount, 1);
    assert.equal(s.owned.GATE, '4');
    assert.equal(s.owned.BINANCE, '-4');
    const capCalls = f.rest.filter(r => r === 'GET rule/open_capacity').length;
    assert.ok(capCalls >= 2, `子单 #1 成交后必须强制重拉 open_capacity，实际调用 ${capCalls} 次`);
  }

  // 1b. 子单 #1 成交 6 股后子单 #2 刷新 open_capacity 瞬时 503 失败：P2-2 保留旧缓存（capacityAt 未前移），
  //     P1-4 批级 shortCapacityUsed 持续扣除已耗 6 股容量，价差微涨使剩余 4 股超限 -> 拦截并暂停，绝不发超容量子单 #2
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    // 10 股 @ 10.05 = 100.5 <= 100.6（子单 #1 可发）；成交 6 股消耗 6*10.05 = 60.3；
    // 随后 shortBid 升至 10.10（4 股需 40.4；60.3 + 40.4 = 100.7 > 100.6），同时 open_capacity 503 失败保留旧 100.6 缓存
    f.flags.capacity = '100.6';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      assert.equal(gateCount, 1, '批级已耗容量扣除后超限不得发子单 #2');
      f.fill(o, '6');
      f.flags.capacityFail = true;
      setTimeout(() => {
        f.flags.shortBid = '10.10';
        f.flags.gateAsk = '10.15';
        f.publish('GATE');
        f.publish('BINANCE');
      }, 40);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job?.message ?? '', /容量不足/);
    assert.equal(gateCount, 1);
    assert.equal(s.owned.GATE, '6');
    assert.equal(s.owned.BINANCE, '-6');
  }

  // 2. P2-2 单元测试：executionPrices.read 在 feed.protection() 瞬时失败时保留仍在硬 TTL 内的既有 protection，不回落 feed.read；过期后才回退
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    let pubWs!: Socket;
    const prices = executionPrices(url => {
      if (url.startsWith('wss://fstream.binance.com/')) return new Socket() as unknown as WebSocket;
      pubWs = new Socket();
      queueMicrotask(() => pubWs.onopen?.());
      return pubWs as unknown as WebSocket;
    });
    t.after(() => prices.close());
    await delay(5);
    const pushPublic = (at: number) => {
      for (const v of ['GATE', 'BINANCE'] as const) {
        pubWs.push({
          event: 'update', channel: 'order_book_20',
          result: { s: symbol(v), ts: at, b: [[v === 'GATE' ? '9.99' : '10.05', '1000']], a: [[v === 'GATE' ? '10.00' : '10.06', '1000']] },
        });
        pubWs.push({ event: 'update', channel: 'mark_price', time_ms: at, result: { s: symbol(v), mp: '10' } });
      }
    };
    const mkQuote = (venue: 'GATE' | 'BINANCE', at: number) => ({
      bookSpec: venue === 'GATE' ? { value: '1', at } : undefined,
      venue, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0,
      funding: null, nextFunding: null, capacity: '500', capacityAt: at, capacityError: null, error: null,
      ruleAt: at,
      rule: {
        min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '10', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
        supportRpi: true,
      },
    });
    let protectionCalls = 0;
    let readCalls = 0;
    let failProtection = false;
    const feed = {
      async protection() {
        protectionCalls++;
        if (failProtection) throw new Error('transient 503');
        const at = Date.now();
        return { gate: mkQuote('GATE', at), short: mkQuote('BINANCE', at) };
      },
      async read() {
        readCalls++;
        const at = Date.now();
        return {
          gate: { ...mkQuote('GATE', at), at, bid: '9.99', ask: '10.00', bids: [['9.99', '1000'] as [string, string]], asks: [['10.00', '1000'] as [string, string]], mark: '10', markAt: at },
          short: { ...mkQuote('BINANCE', at), at, bid: '10.05', ask: '10.06', bids: [['10.05', '1000'] as [string, string]], asks: [['10.06', '1000'] as [string, string]], mark: '10', markAt: at },
        };
      },
    };
    pushPublic(Date.now());
    const initial = await prices.read(feed, plan, true);
    assert.equal(initial.short.capacity, '500');
    assert.equal(protectionCalls, 1);
    assert.equal(readCalls, 0);

    // 推进 3000ms（超 2500ms 刷新窗，未满 6000ms 硬超时）且 feed.protection() 失败：必须保留原 protection，不调用 feed.read()
    t.mock.timers.tick(3000);
    pushPublic(Date.now());
    failProtection = true;
    const cached = await prices.read(feed, plan, false, true);
    assert.equal(protectionCalls, 2);
    assert.equal(readCalls, 0, '瞬时 protection 失败时不得覆盖有效缓存而退回 feed.read');
    assert.equal(cached.short.capacity, '500');
    assert.ok(prices.snapshot(plan), 'cached protection 仍在 6s 硬有效期内，snapshot 必须可用');

    // 推进至 6100ms 超过 6000ms 容量硬超时：此时才回退 feed.read()
    t.mock.timers.tick(3100);
    pushPublic(Date.now());
    assert.equal(prices.snapshot(plan), undefined);
    await prices.read(feed, plan, false);
    assert.equal(readCalls, 1, '超过 6s 硬超时后必须回退 feed.read');

    t.mock.timers.tick(1100);
    const before = protectionCalls;
    const cold = await prices.read(feed, plan, true);
    assert.equal(protectionCalls, before, '下一批 WS 过期时整盘读取已含规则与容量，不串行重复读取');
    assert.equal(readCalls, 2);
    assert.equal(cold.short.capacityAt, Date.now());
    assert.equal(cold.gate.at, Date.now());
    failProtection = false;
    pushPublic(Date.now());
    await prices.read(feed, plan, true);
    assert.equal(protectionCalls, before + 1, '新鲜 WS 仍只刷新保护信息');
    assert.equal(readCalls, 2);
    t.mock.timers.tick(1100);
    await prices.read(feed, { ...plan, mode: 'rpi' }, true);
    assert.equal(protectionCalls, before + 2, 'RPI 保持原读取顺序');
    assert.equal(readCalls, 3);
  }
});

test('P2-1 CrossEx WS refuses reusing baseHasOpenOrder baseline across opening sub-orders so sub-order #2 refreshes unfrozen margin', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  // 模拟空挂单可用保证金 30，有 1 张 10 股挂单时交易所冻结 10 IM 使 available_margin=20（若子单 #2 复用 20 则会在 dispatch/tracking 出现双扣或少扣）
  f.flags.margin = '30';
  let gateCount = 0;
  let sawOpenOrderRefresh = false;
  let accountsAtRefresh = 0;
  let accountsBeforeSecond = 0;
  f.hooks.beforeAccount = async () => {
    const open = f.orders.some(o => o.state === 'OPEN' || o.state === 'PARTIALLY_FILLED');
    f.flags.margin = open ? '20' : '30';
    if (open && gateCount === 1 && !sawOpenOrderRefresh) {
      sawOpenOrderRefresh = true;
      accountsAtRefresh = f.rest.filter(r => r === 'GET accounts').length;
      // 等本次 nextTrack 完成 fast.refresh(baseHasOpenOrder=true, available=20) 后触发 0 成交追价撤单
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 60);
    }
  };
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      // 推进时钟 >2s 并刷新公共盘口，等 500ms waitForFill 唤醒后 nextTrack 真正执行 refresh() 采样到 baseHasOpenOrder=true
      setTimeout(() => {
        t.mock.timers.tick(2100);
        f.publish('GATE');
        f.publish('BINANCE');
      }, 40);
    } else {
      accountsBeforeSecond = f.rest.filter(r => r === 'GET accounts').length;
      f.fill(o, o.qty);
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(gateCount, 2);
  assert.equal(sawOpenOrderRefresh, true, '子单 #1 必须先经 nextTrack refresh 采样到 baseHasOpenOrder=true');
  assert.ok(
    accountsBeforeSecond > accountsAtRefresh,
    `baseHasOpenOrder=true 时子单 #2 禁止复用旧基线，须先重读无挂单 REST accounts（refresh=${accountsAtRefresh}, second=${accountsBeforeSecond}）`,
  );
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
});

test('已结清延迟推送（usertrades 偏移/重复终态/同毫秒旧推/client_order_id/空 executed_qty）在 Gate 满成暂留期间不再误报冲突', async t => {
  // 1) 1:1 复现线上事故：Gate 10/10 满成（creditOnly 暂留 pending + pendingTrack 在途）→ Binance 市价对冲结清（job.ioc=null）→
  //    在 Gate pending 仍在暂留窗期间，Binance 延迟到达 create_time=T+5 的 usertrades、update_time=T+50 的重复 FILLED、
  //    以及同毫秒 NEW（executed_qty:'' + client_order_id）和 PARTIALLY_FILLED（4/10），全流程无冲突收敛完成。
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let verifiedRetainedState = false;
    let gateOrder!: Row;
    let bnOrder: Row | undefined;
    let trackStarted = false;
    let releaseTrack!: () => void;
    const trackHold = new Promise<void>(resolve => { releaseTrack = resolve; });
    f.hooks.beforeAccount = async () => {
      if (gateOrder && !trackStarted) {
        trackStarted = true;
        // nextTrack 已发起但尚未回包时让 Gate 全成 10/10，触发 interrupted -> pendingTrack + creditOnly 暂留
        queueMicrotask(() => f.fill(gateOrder, gateOrder.qty));
        await trackHold;
      }
    };
    f.flags.onMaker = o => {
      gateOrder = o;
      f.push('order', o);
      setTimeout(() => {
        t.mock.timers.tick(2100);
        f.publish('GATE');
        f.publish('BINANCE');
      }, 20);
    };
    f.flags.onIoc = o => {
      bnOrder = o;
      f.fill(o, o.qty);
      // 等待 Binance 结清落盘（job.ioc=null），此时 pendingTrack 仍阻塞 Gate pending 暂留窗
      setTimeout(() => {
        const l = f.ledger();
        if (l.job?.pending && l.job.makerFilled === '10' && !l.job.ioc && !verifiedRetainedState) {
          verifiedRetainedState = true;
          const bnAt = Number(o.update_time);
          f.push('usertrades', {
            user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol,
            exchange_type: 'BINANCE', business_type: 'FUTURE', position_side: '', side: o.side,
            transaction_id: '900001', qty: o.qty, price: o.executed_avg_price, create_time: String(bnAt + 5),
          });
          f.push('order', { ...o, update_time: String(bnAt + 50) });
          f.push('order', {
            ...o, state: 'NEW', text: '', client_order_id: o.text,
            executed_qty: '', executed_avg_price: '', update_time: String(bnAt),
          });
          f.push('order', { ...o, state: 'PARTIALLY_FILLED', executed_qty: '4', update_time: String(bnAt) });
        }
        releaseTrack();
      }, 15);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    t.mock.timers.reset();
    assert.ok(bnOrder);
    assert.equal(verifiedRetainedState, true, '必须命中 Gate 10/10 pending 暂留且 Binance 已结清窗口');
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.job?.done, '10');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.ledger().pendingConflict, false);
  }

  // 2) 子单 #1 0 成交撤单结清后，子单 #2 活单期间收到子单 #1 同毫秒 OPEN(executed_qty:'' + client_order_id) 与 +50ms 重复 CANCELLED
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstGate!: Row;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        firstGate = o;
        f.push('order', o);
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
      } else {
        f.push('order', o);
        const t1 = Number(firstGate.update_time);
        f.push('order', { ...firstGate, state: 'OPEN', text: '', client_order_id: firstGate.text, executed_qty: '', executed_avg_price: '', update_time: String(t1) });
        f.push('order', { ...firstGate, state: 'CANCELLED', update_time: String(t1 + 50) });
        setTimeout(() => f.fill(o, o.qty), 20);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(gateCount, 2);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }
});
