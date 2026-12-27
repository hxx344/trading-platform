import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { executionPrices } from '../src/crossex/maker-market.ts';
import { type Plan } from '../src/crossex/types.ts';
import { plan, symbol, result, Socket, exchange } from './crossex-ws-fixture.ts';

test('KORU 分批开仓在深度不足、断盘、账户超时或临发换盘后自动重读，释放配额且只发剩余量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['thin', 'offline', 'read', 'move', 'rpi', 'capacity', 'okx']) {
    let advance: (() => void) | undefined;
    let reserved = 0;
    const f = await exchange(t, undefined, { checkL205(input) {
      if (!input.reserve) return;
      reserved++;
      advance?.();
      return () => { reserved--; };
    } });
    const short = cause === 'okx' ? 'OKX' : 'BINANCE';
    await f.start({ qty: '20', mode: cause === 'rpi' ? 'rpi' : 'maker', short });
    await f.service.tick();
    assert.equal(f.ledger().job!.done, '10');
    t.mock.timers.tick(1200);
    if (cause === 'thin' || cause === 'rpi' || cause === 'okx') f.flags.depth = '1';
    if (cause === 'offline') f.flags.depthOffline = true;
    if (cause === 'read') f.hooks.beforeAccount = async () => { throw new Error('offline'); };
    if (cause === 'capacity') f.flags.capacityFail = true;
    if (cause === 'move') advance = () => { f.flags.shortBid = '10.03'; f.publish('BINANCE'); };
    if (cause !== 'offline') { f.publish('GATE'); f.publish(short); }
    await f.service.tick();
    const waiting = f.ledger();
    assert.match(waiting.job!.message, /自动复查/, cause + waiting.job!.message);
    assert.equal(waiting.inBatch, false);
    assert.equal(waiting.job!.pending, null);
    assert.equal(f.orders.length, 2);
    assert.equal(reserved, 0);
    advance = undefined;
    f.flags.depth = '10000';
    f.flags.depthOffline = false;
    f.flags.capacityFail = false;
    f.hooks.beforeAccount = async () => {};
    t.mock.timers.tick(1000);
    f.publish('GATE'); f.publish(short);
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'completed', f.ledger().job!.message);
    assert.equal(f.orders.length, 4);
    assert.equal(f.qty.GATE, '20');
    assert.equal(f.qty[short], '-20');
    assert.equal(reserved, 0);
  }
});

test('KORU 分批开仓账户超时不掩盖已读到的持仓专属档位、方向或全仓矛盾', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['tier', 'isolated', 'side']) {
    const f = await exchange(t);
    await f.start({ qty: '20' });
    await f.service.tick();
    assert.equal(f.ledger().job!.done, '10');
    t.mock.timers.tick(1100);
    f.publish('GATE'); f.publish('BINANCE');
    f.hooks.beforeAccount = async () => { throw new Error('offline'); };
    if (cause === 'tier') f.flags.trackRisk = 'tier';
    else f.hooks.restPosition = row => cause === 'isolated' ? { ...row, isolated_margin: '1' } : { ...row, position_side: 'INVALID' };
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'paused', cause + f.ledger().job!.message);
    f.flags.trackRisk = '';
    f.hooks.beforeAccount = async () => {};
    f.hooks.restPosition = row => row;
    t.mock.timers.tick(2000);
    await f.service.tick();
    assert.equal(f.orders.length, 2);
  }
});

test('KORU 分批开仓部分成交后保护刷新收到无效容量不复用旧快照', async t => {
  for (const status of [200, 403]) {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      if (f.orders.length > 1) return f.fill(o, o.qty);
      f.fill(o, '4');
      setTimeout(() => {
        f.hooks.capacityFailure = new Response('invalid', { status });
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 40);
    };
    await f.start({ qty: '20' });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.match(s.job!.message, /容量/);
    assert.equal(s.job!.done, '4');
    assert.equal(f.orders.length, 2);
  }
});

test('KORU 分批开仓回退盘口保留容量的原时间、读取错误和规则冲突', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const prices = executionPrices(() => new Socket() as unknown as WebSocket);
  t.after(() => prices.close());
  const p = { ...plan, qty: '20' };
  const feed = { ...f.market, async read(short: Plan['short'], fresh: boolean) {
    t.mock.timers.tick(200);
    f.flags.capacity = '';
    return f.market.read(short, fresh);
  } };
  const before = Date.now();
  f.flags.capacity = '999';
  const result = await prices.read(feed, p, true);
  assert.equal(result.short.capacity, '999');
  assert.equal(result.short.capacityAt, before);
  assert.equal(result.gate.capacityAt, before + 200);
  f.flags.capacity = '1';
  const offline = await prices.read({ ...feed, async read(short, fresh) {
    f.flags.capacityFail = true;
    return feed.read(short, fresh);
  } }, p, false, true);
  assert.equal(offline.short.capacity, '1');
  assert.ok(offline.short.capacityError);
  f.flags.capacityFail = false;
  await assert.rejects(prices.read({ ...feed, async read(short, fresh) {
    f.flags.gateTier = true;
    return feed.read(short, fresh);
  } }, p, false, true), /保护数据不一致/);
  f.flags.maxMarket = 'invalid';
  await assert.rejects(prices.read(feed, p, false, true), /规则或风险档位/);
  f.flags.capacityFail = true;
  await assert.rejects(prices.read(feed, p, false, true), /规则或风险档位/);
});

test('KORU 分批开仓容量 503 时已收紧的档位仍否决 REST 回退和旧盘口缓存', async t => {
  const f = await exchange(t);
  const prices = executionPrices(() => new Socket() as unknown as WebSocket);
  t.after(() => prices.close());
  f.flags.capacityFail = f.flags.gateTier = true;
  let fallback = 0;
  await assert.rejects(prices.read({ ...f.market, async read(short, fresh) {
    fallback++;
    f.flags.capacityFail = f.flags.gateTier = false;
    return f.market.read(short, fresh);
  } }, { ...plan, qty: '20' }, true), /保护数据不一致/);
  assert.equal(fallback, 1);

  for (const tightened of [true, false]) {
    const g = await exchange(t);
    g.flags.gateAsk = '10.10';
    g.flags.shortBid = '10.05';
    g.flags.onMaker = o => {
      if (g.orders.length > 1) return g.fill(o, o.qty);
      g.fill(o, '4');
      setTimeout(() => {
        g.flags.capacityFail = true;
        g.flags.gateTier = tightened;
        g.flags.shortBid = '10.01';
        g.publish('GATE');
        g.publish('BINANCE');
      }, 40);
    };
    await g.start({ qty: '20' });
    await g.service.tick();
    const job = g.ledger().job!;
    assert.equal(job.status, tightened ? 'paused' : 'running', job.message);
    assert.equal(job.done, tightened ? '4' : '10');
    if (tightened) assert.match(job.message, /保护数据不一致/);
    assert.equal(g.orders.length, tightened ? 2 : 4);
  }
});

test('KORU 分批开仓强刷期间 WS 过期，回退 REST 不能冲掉同轮较低容量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [early, later] of [['1', ''], ['1', '9999'], ['9999', '1']]) {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let refresh = 0;
    f.hooks.onCapacity = () => {
      if (!f.flags.cancels) return;
      if (++refresh === 1) t.mock.timers.tick(1100);
      f.flags.capacity = refresh === 1 ? early : later;
    };
    f.flags.onMaker = o => {
      if (f.orders.length > 1) return f.fill(o, o.qty);
      f.fill(o, '4');
      setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 40);
    };
    await f.start({ qty: '20' });
    await f.service.tick();
    const s = f.ledger();
    assert.equal(refresh, 2, s.job!.message);
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.match(s.job!.message, /容量/);
    assert.equal(s.job!.done, '4');
    f.flags.capacity = '';
    t.mock.timers.tick(2000);
    await f.service.tick();
    assert.equal(f.orders.length, 2);
  }
});

test('KORU 分批开仓核仓补读不覆盖同轮余额或持仓档位，纯超时可恢复', async t => {
  for (const cause of ['margin', 'tier', 'shortMaker', 'offline']) {
    const f = await exchange(t);
    const shortMaker = cause === 'shortMaker';
    const lowBalance = shortMaker || cause === 'margin';
    let reads = 0, failed = 0;
    const idle = () => shortMaker ? f.orders.length === 2 : !!f.flags.cancels;
    f.hooks.beforeAccount = async () => {
      if (!idle()) return;
      f.flags.margin = ++reads === 1 && lowBalance ? '0.01' : '100000';
      if (!lowBalance && reads === 1) {
        failed++;
        throw new Error('offline');
      }
    };
    f.hooks.beforePositions = async () => {
      if (!idle() || failed || !lowBalance) return;
      failed++;
      await delay(5);
      throw new Error('offline');
    };
    f.hooks.restPosition = row => {
      if (cause === 'tier' && idle() && reads === 1 && row.symbol === symbol('BINANCE')) {
        return Object.assign(row, { risk_limits: [{ symbol: row.symbol, tiers: [{
          tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '80', leverage_max: '25',
          maintenance_rate: '0.01', quick_cal_amount: '0',
        }] }] });
      }
      return row;
    };
    if (!shortMaker) {
      f.flags.gateAsk = '10.10';
      f.flags.shortBid = '10.05';
      f.flags.onMaker = o => {
        if (f.orders.length > 1) return f.fill(o, o.qty);
        f.fill(o, '4');
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 40);
      };
    }
    await f.start({ qty: '20', ...(shortMaker ? { makerLeg: 'B' as const } : {}) });
    await f.service.tick();
    const s = f.ledger();
    const note = cause + ' ' + s.job!.message;
    assert.equal(failed, 1, note);
    if (cause === 'offline') {
      assert.ok(reads >= 2, note);
      assert.equal(s.job!.status, 'running', note);
      assert.equal(s.job!.done, '10', note);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '4', '6', '6']);
      continue;
    }
    assert.equal(reads, 1, note);
    assert.equal(s.job!.status, 'review', note);
    assert.equal(s.job!.done, shortMaker ? '10' : '4', note);
    f.flags.margin = '100000';
    await f.service.tick();
    assert.equal(f.orders.length, 2, note);
  }
});

test('KORU 分批开仓复查遇专户新推送、容量不足或急停不能重挂', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['push', 'capacity', 'preempt']) {
    const f = await exchange(t);
    await f.start({ qty: '20' });
    f.flags.depth = '1';
    await f.service.tick();
    assert.match(f.ledger().job!.message, /自动复查/);
    if (cause === 'push') f.push('position', { ...f.position('GATE'), position_qty: '5' });
    if (cause === 'capacity') f.flags.capacity = '5';
    if (cause === 'preempt') f.service.preemptInFlight();
    f.flags.depth = '10000';
    t.mock.timers.tick(1100);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    assert.equal(f.ledger().job!.status, cause === 'preempt' ? 'stopped' : 'paused', cause + f.ledger().job!.message);
    assert.equal(f.dispatched.length, 0);
  }
});

test('KORU 分批开仓深度与风险混合失败、行情 403、容量格式错误等不因行情随后恢复而发单', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['margin', 'offline', 'denied', 'bad-json', 'rule', 'position', 'leverage', 'capacity', 'tier', 'partialFunds']) {
    const f = await exchange(t);
    await f.start({ qty: '20', mode: 'fok' });
    if (cause === 'margin') { f.flags.depth = '1'; f.flags.margin = '0.01'; }
    if (cause === 'offline') { f.flags.depthOffline = true; f.flags.capacity = '1'; }
    if (cause === 'denied') f.hooks.depthFailure = new Response('denied', { status: 403 });
    if (cause === 'bad-json') f.hooks.capacityFailure = new Response('broken');
    if (cause === 'partialFunds') {
      f.flags.margin = '0.01';
      f.hooks.beforePositions = async () => { throw new Error('offline'); };
    }
    if (['rule', 'position', 'leverage', 'capacity', 'tier'].includes(cause)) {
      if (cause === 'capacity') f.flags.capacity = '1';
      if (cause === 'tier') f.flags.gateTier = true;
      if (cause === 'rule') f.flags.maxMarket = 'invalid';
      if (cause === 'position') f.qty.GATE = '5';
      if (cause === 'leverage') f.flags.trackRisk = 'leverage';
      f.hooks.beforeAccount = async () => { throw new Error('offline'); };
    }
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'paused', cause + f.ledger().job!.message);
    f.flags.depth = f.flags.margin = '10000';
    f.flags.maxMarket = '1000';
    f.qty.GATE = '0';
    f.flags.trackRisk = '';
    f.flags.gateTier = false;
    f.hooks.beforePositions = async () => {};
    f.flags.depthOffline = false;
    f.flags.capacity = '';
    f.hooks.beforeAccount = async () => {};
    f.hooks.depthFailure = f.hooks.capacityFailure = undefined;
    t.mock.timers.tick(2000);
    await f.service.tick();
    assert.equal(f.dispatched.length, 0);
  }
});

test('KORU 分批开仓仅明确同步触价可重算，鉴权、未知回执、额外字段和风险拒单不重挂', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const kind of ['touch', 'auth', 'unknown', 'extra', 'risk', 'marginPush', 'positionPush', 'maxLeverage']) {
    const f = await exchange(t);
    await f.start({ qty: '20' });
    if (kind === 'marginPush') f.hooks.beforeReject = () => {
      f.push('asset', { ...f.asset(), available_balance: '0' });
    };
    if (kind === 'positionPush') f.hooks.beforeReject = () => {
      f.push('position', { ...f.position('GATE'), position_qty: '5', position_value: '50' });
    };
    if (kind === 'maxLeverage') f.hooks.beforeReject = () => {
      f.push('position', { ...f.position('GATE'), max_leverage: '2' });
    };
    f.hooks.reply = {
      result: { code: kind === 'auth' ? '100002' : kind === 'unknown' ? '100004' : '100001',
        label: kind === 'risk' ? 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR' : 'ORDER_POC_IMMEDIATE' },
      ...(kind === 'extra' ? { error: 'conflict' } : {}),
    };
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job!.status === 'running', kind === 'touch', kind + s.job!.message);
    if (kind === 'positionPush') {
      assert.equal(s.job!.pending?.text, f.dispatched[0].text);
      assert.equal(s.pendingConflict, true);
    }
    assert.equal(f.orders.length, 0);
    assert.equal(f.dispatched.length, 1);
    f.hooks.reply = undefined;
    t.mock.timers.tick(1100);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    assert.equal(f.orders.length, kind === 'touch' ? 2 : 0);
    assert.equal(f.ledger().job!.done, kind === 'touch' ? '10' : '0');
  }
});

for (const mode of ['maker', 'rpi'] as const) for (const short of ['BINANCE', 'OKX'] as const) {
  test(`CrossEx ${mode} WS open, add and reduce ${short} through the production service`, async t => {
    const f = await exchange(t);
    for (const action of ['open', 'open', 'close'] as const) {
      await f.start({ mode, action, short });
      const s = await f.tick();
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.equal(s.job?.done, '10');
      assert.equal(s.owned.GATE, action === 'close' ? '10' : String(10 * f.elapsed.length));
      assert.deepEqual(s.owned, f.qty);
    }
    const tif = mode === 'maker' ? 'POC' : 'RPI';
    const hedgeType = short === 'BINANCE' ? 'MARKET' : 'LIMIT';
    assert.deepEqual(f.orders.map(o => [o.type, o.time_in_force, o.side, o.reduce_only, o.exchange_type]), [
      ['LIMIT', tif, 'BUY', 'false', 'GATE'], [hedgeType, 'IOC', 'SELL', 'false', short],
      ['LIMIT', tif, 'BUY', 'false', 'GATE'], [hedgeType, 'IOC', 'SELL', 'false', short],
      ['LIMIT', tif, 'SELL', 'true', 'GATE'], [hedgeType, 'IOC', 'BUY', 'true', short],
    ]);
    assert.equal('price' in f.dispatched[1], short !== 'BINANCE');
    assert.equal(f.dispatched.length, 6);
    assert.deepEqual(f.reads, [[], [], []]);
    assert.deepEqual(f.rest.filter(p => p.includes('orders/') || p.startsWith('POST')), []);
  });
}
